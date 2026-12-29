'use strict';
// This lives in the main UI, not the embedded noVNC document. Neither direction survives a screen change.
(function () {
  const { h, ui, setText } = FC;
  const soundConfig = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };
  const micConfig = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000, opus: { frameDuration: 20000 } };
  const release = (media) => media?.getTracks().forEach((track) => track.stop());

  async function play(s) {
    const ctx = s.context;
    let next = 0;
    let timestamp = 0;
    const failed = () => s.stop('Could not play this desktop’s sound.');
    const decoder = s.codec = new AudioDecoder({
      error: failed,
      output(frame) {
        try {
          if (!s.current() || next > ctx.currentTime + 0.10) return;
          if (frame.numberOfChannels !== 2 || frame.sampleRate !== 48000 || frame.numberOfFrames !== 960) return failed();
          const buffer = ctx.createBuffer(2, frame.numberOfFrames, 48000);
          for (let ch = 0; ch < 2; ch++) frame.copyTo(buffer.getChannelData(ch), { planeIndex: ch, format: 'f32-planar' });
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(ctx.destination);
          if (next < ctx.currentTime + 0.002) next = ctx.currentTime + 0.035;
          source.start(next);
          next += buffer.duration;
        } catch {
          failed();
        } finally {
          frame.close();
        }
      },
    });
    decoder.configure(soundConfig);
    s.live();
    while (s.current()) {
      const { data, stopped } = await s.call('read');
      if (!s.current()) break;
      if (stopped) return s.stop();
      if (decoder.decodeQueueSize < 3) decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data }));
      timestamp += 20000;
    }
  }

  async function capture(s) {
    // The main process has confirmed this one enablement, and the guest has a private source ready.
    const media = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: { exact: 1 }, sampleRate: { exact: 48000 }, echoCancellation: true, noiseSuppression: true },
      video: false,
    });
    if (!s.current()) return release(media);
    s.media = media;
    const [track] = media.getAudioTracks();
    if (!track || track.readyState !== 'live' || media.getTracks().length !== 1) throw new Error('No microphone is available.');
    const revoked = () => s.stop('Microphone access ended.');
    track.addEventListener('ended', revoked);
    track.addEventListener('mute', revoked);
    if (navigator.permissions) {
      navigator.permissions.query({ name: 'microphone' }).then((permission) => {
        if (!s.current()) return;
        s.permission = permission;
        permission.onchange = () => { if (permission.state === 'denied') revoked(); };
      }).catch(() => {});
    }
    let pending = 0;
    const encoder = s.codec = new AudioEncoder({
      error: () => s.stop('Could not encode this microphone.'),
      output(packet) {
        if (!s.current() || pending >= 2) return;
        const data = new ArrayBuffer(packet.byteLength);
        packet.copyTo(data);
        pending++;
        s.call('write', data).catch(() => s.stop('Microphone disconnected.')).finally(() => { pending--; });
      },
    });
    encoder.configure(micConfig);
    const reader = s.reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
    s.live();
    while (s.current()) {
      const { value, done } = await reader.read();
      if (done) return revoked();
      try {
        if (s.current() && encoder.encodeQueueSize < 3) encoder.encode(value);
      } finally {
        value.close();
      }
    }
  }

  async function supported(codec, config) {
    try { return (await codec.isConfigSupported(config)).supported === true; } catch { return false; }
  }

  FC.createDesktopAudio = function () {
    if (FC.isMock || window.fcMock) return null;
    const buttons = {
      sound: ui.button('Sound off', { id: 'desktop-sound', size: 'sm' }),
      mic: ui.button('Mic off', { id: 'desktop-mic', size: 'sm' }),
    };
    const controls = h('div', { id: 'desktop-audio', role: 'group', aria: { label: 'Desktop audio' } }, buttons.sound, buttons.mic);
    const note = h('div', { id: 'desktop-audio-note', role: 'status' });
    const streams = {};
    let desktop;
    const request = (params) => FC.call('desktop.audio', params, { quiet: true });

    function render() {
      for (const [kind, button] of Object.entries(buttons)) {
        const stream = streams[kind];
        const mic = kind === 'mic';
        const name = mic ? 'Mic' : 'Sound';
        const unavailable = desktop?.unavailable?.[kind];
        button.disabled = !desktop?.checked || !!unavailable;
        button.title = unavailable || (stream ? (stream.liveNow ? `Mute ${name.toLowerCase()}` : 'Cancel')
          : mic ? 'Ask to share your microphone with Ubuntu' : 'Play sound from Ubuntu on this PC');
        button.setAttribute('aria-pressed', String(!!stream?.liveNow));
        button.setAttribute('aria-busy', String(!!stream && !stream.liveNow));
        ui.setLabel(button, unavailable ? `No ${name.toLowerCase()}` : !stream ? `${name} off`
          : !stream.liveNow ? `${name}…` : mic ? 'Mic live' : 'Sound on');
      }
    }

    function stopAll() {
      streams.mic?.stop();
      streams.sound?.stop();
    }

    function disconnect() {
      desktop = null;
      stopAll();
      setText(note, '');
      render();
    }

    async function connect(id) {
      disconnect();
      if (!id.desktopId) return;
      const here = desktop = { id };
      try {
        const [guest, playback, input] = await Promise.all([
          request({ ...id, action: 'probe' }),
          supported(window.AudioDecoder, soundConfig), supported(window.AudioEncoder, micConfig),
        ]);
        if (here !== desktop) return;
        here.unavailable = {
          sound: !guest.sound ? 'No Ubuntu speaker monitor is available.' :
            !playback || !window.AudioContext ? 'Sound playback is not supported on this PC.' : '',
          mic: !guest.mic ? 'This Ubuntu desktop has no microphone input.' :
            !input || !window.MediaStreamTrackProcessor || !navigator.mediaDevices?.getUserMedia ? 'Microphone input is not supported on this PC.' : '',
        };
      } catch (e) {
        if (here !== desktop) return;
        here.unavailable = { sound: e.message, mic: e.message };
      }
      here.checked = true;
      setText(note, [...new Set(Object.values(here.unavailable).filter(Boolean))].join(' '));
      render();
    }

    async function toggle(kind) {
      if (streams[kind]) return streams[kind].stop();
      if (!desktop || buttons[kind].disabled || document.hidden) return;
      const key = { ...desktop.id, direction: kind, streamId: crypto.randomUUID() };
      const s = streams[kind] = {
        key, current: () => streams[kind] === s,
        call: (action, data) => request({ ...key, action, data }),
        live() { s.liveNow = true; render(); },
        stop(error) {
          if (!s.current()) return;
          delete streams[kind];
          release(s.media);
          if (s.permission) s.permission.onchange = null;
          s.reader?.cancel().catch(() => {});
          if (s.codec && s.codec.state !== 'closed') s.codec.close();
          s.context?.close().catch(() => {});
          if (s.started) s.call('stop').catch(() => {});
          if (error) setText(note, error);
          render();
        },
      };
      setText(note, '');
      render();
      try {
        if (kind === 'sound') {
          s.context = new AudioContext({ latencyHint: 'interactive' });
          await s.context.resume();
          if (!s.current()) return;
        }
        s.started = true;
        const result = await s.call('start');
        if (!s.current()) return;
        if (!result.ready) return s.stop();
        s.connected = true;
        if (kind === 'mic') await capture(s);
        else await play(s);
      } catch (e) {
        if (!s.current()) return;
        const message = e.name === 'NotAllowedError' ? 'Microphone permission was not granted.'
          : e.name === 'OverconstrainedError' ? 'This microphone cannot provide 48 kHz mono audio.'
            : e.message || 'Desktop audio is unavailable.';
        if (s.started && !s.connected) desktop.unavailable[kind] = message;
        s.stop(message);
      }
    }

    for (const [kind, button] of Object.entries(buttons)) button.addEventListener('click', () => toggle(kind));
    FC.on('desktop.audioEnded', (event) => {
      const s = streams[event.direction];
      if (s && event.rentalId === s.key.rentalId && event.desktopId === s.key.desktopId && event.streamId === s.key.streamId) {
        s.stop(event.error);
      }
    });
    window.addEventListener('pagehide', disconnect);
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopAll(); });
    new MutationObserver(stopAll).observe(document.body, { attributes: true, attributeFilter: ['data-tab'] });
    render();
    return { controls, note, connect, disconnect };
  };
})();
