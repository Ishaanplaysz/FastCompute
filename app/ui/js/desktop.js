'use strict';
// Full-window Ubuntu desktop or local GPU preview. The screen itself is shown by desktop.html (noVNC) in a frame:
// that page is the only one allowed to connect to ws://127.0.0.1, the engine's local address for the screen.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  // Match noVNC's whole pixels on scaled displays so the first frame needs no second resize.
  const clampSize = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(num(v, lo))));
  let layer = null;
  let refs = null;
  let session = null;
  // A screen that drops (or can't connect yet) while the PC still runs tries again by itself, up to MAX_TRIES times;
  // a screen that never answers counts as failed after CONNECT_MS (16 Dec 2026: a frozen host left this window on
  // "Connecting…" until the renter pressed Stop).
  const MAX_TRIES = 8;
  const CONNECT_MS = 45000;
  const CLIP_LIMIT = 16000;
  const FILE_CHUNK = 1024 * 1024;
  const FILE_PART = 50_000_000_000;
  const fileSize = (size) => size >= 1e9 ? `${Number((size / 1e9).toFixed(2))} GB` : fmt.bytes(size);
  function fileDetails(size) {
    const parts = Math.ceil(size / FILE_PART);
    return `${fileSize(size)}${parts > 1 ? `, ${parts} parts` : ''}`;
  }
  const plainText = (text) => typeof text === 'string' && text.length <= CLIP_LIMIT && !text.includes('\0');

  function build() {
    layer = document.getElementById('desktop-layer');
    const title = h('div', { class: 'term-title', id: 'desktop-title' });
    const help = h('span', { text: 'Click inside to use it.' });
    const ping = h('span', { id: 'desktop-ping', title: 'Round trip to this mini-PC over SSH' });
    const hint = h('div', { class: 'term-hint' }, help, ' ', ping);
    const status = h('span', { class: 'term-status', id: 'desktop-status' });
    const fast = ui.button('Fast view', { size: 'sm', id: 'desktop-fast', title: 'Use a smaller picture for quicker updates. Turn off for sharper text.' });
    fast.addEventListener('click', () => {
      if (!session || fast.disabled || !viewer()?.setFastView(!session.fast)) return;
      session.fast = !session.fast;
      fast.setAttribute('aria-pressed', String(session.fast));
      viewer().focus();
    });
    const clipboard = ui.button('Clipboard', { kind: 'soft', size: 'sm', id: 'desktop-clipboard' });
    clipboard.addEventListener('click', openClipboard);
    const files = ui.button('Files', { kind: 'soft', size: 'sm', id: 'desktop-files' });
    files.addEventListener('click', openFiles);
    const full = ui.button('Full screen', { kind: 'soft', size: 'sm', id: 'desktop-fullscreen' });
    full.addEventListener('click', toggleFullScreen);
    const hide = ui.button('Hide', { size: 'sm', id: 'desktop-hide', title: 'Go back to Rent and keep this PC running' });
    hide.addEventListener('click', () => {
      if (!session?.rental.privateGpuPv || session.ended) return;
      if (document.fullscreenElement === layer) toggleFullScreen();
      layer.hidden = true;
      FC.goTab('rent', { view: 'market' });
      document.getElementById('pv-open')?.focus();
    });
    const close = ui.button('Close', { kind: 'soft', size: 'sm', icon: 'x', id: 'desktop-close' });
    close.addEventListener('click', () => FC.closeDesktop());
    const coverText = h('p', { class: 'desktop-cover-text', id: 'desktop-cover-text' });
    const coverBar = h('div', { class: 'progress progress-moving desktop-cover-bar' }, h('span', { class: 'progress-fill' }));
    const again = ui.button('Reconnect', { kind: 'primary', id: 'desktop-reconnect' });
    again.addEventListener('click', () => {
      if (!session || session.ended || session.preview) return;
      session.tries = 0;
      connect(session);
    });
    const coverIcon = h('span', { class: 'desktop-cover-icon', aria: { hidden: 'true' } }, FC.icon('desktop', 30));
    const cover = h('div', { class: 'desktop-cover', id: 'desktop-cover', role: 'status', aria: { live: 'polite' } }, coverIcon, coverText, coverBar, again);
    const stage = h('div', { class: 'desktop-stage', id: 'desktop-stage', tabIndex: -1 }, cover);
    const icon = h('span', { class: 'term-icon', aria: { hidden: 'true' } }, FC.icon('desktop', 20));
    const audio = FC.createDesktopAudio?.();
    layer.append(h('div', { class: 'term-bar' }, icon, h('div', { class: 'term-titles' }, title, hint), status,
      audio?.controls, fast, files, clipboard, full, hide, close), ...(audio ? [audio.note] : []), stage);
    refs = { title, hint: help, ping, status, audio, fast, clipboard, files, full, hide, close, cover, coverText, coverBar, again, stage, frame: null, demo: null };
  }

  function setStatus(text, mode) {
    setText(refs.status, text);
    refs.status.dataset.mode = mode;
    const preview = session?.preview;
    const privatePC = session?.rental.privateGpuPv && !session.ended;
    show(refs.hide, privatePC);
    ui.setLabel(refs.close, privatePC ? 'Stop' : 'Close');
    const ready = mode === 'ok' && !preview;
    for (const control of [refs.fast, refs.files, refs.clipboard, refs.ping, refs.audio?.controls, refs.audio?.note]) {
      if (control) show(control, !preview);
    }
    refs.fast.disabled = !ready || !!window.fcMock;
    refs.fast.setAttribute('aria-pressed', String(!!session?.fast));
    refs.clipboard.disabled = !ready;
    refs.files.disabled = !ready || !session?.desktopId;
    setText(refs.hint, privatePC ? 'Hide keeps this PC running. Stop erases its files.'
      : !session || (preview && session.ended) ? '' : 'Click inside to use it.');
  }

  // The message over the screen: busy (moving bar) or a problem (Reconnect button). null hides it.
  function setCover(text, busy) {
    show(refs.cover, !!text);
    setText(refs.coverText, text || '');
    show(refs.coverBar, !!busy);
    show(refs.again, !!text && !busy && !session?.ended);
  }

  async function toggleFullScreen() {
    try {
      if (document.fullscreenElement === layer) await document.exitFullscreen();
      else await layer.requestFullscreen();
    } catch (e) {
      console.warn('Could not change desktop full screen:', e.message);
      FC.toast('warn', 'Full screen is not available right now.');
    }
  }
  document.addEventListener('fullscreenchange', () => {
    if (refs) ui.setLabel(refs.full, document.fullscreenElement === layer ? 'Exit full screen' : 'Full screen');
    if (layer && document.fullscreenElement === layer) {
      // Don't leave focus on the toolbar, even if the screen is still connecting.
      refs.stage.focus({ preventScroll: true });
      viewer()?.focus();
    }
  });

  function viewer() {
    const w = refs.frame && refs.frame.contentWindow;
    return w && w.fcDesktop ? w.fcDesktop : null;
  }

  function openClipboard() {
    const me = session;
    if (!me || me.ended || me.dialog || refs.clipboard.disabled) return;
    // Freeze the preview: a new clipboard event must not change what the person agreed to copy.
    const snapshot = me.clipboard;
    const outgoing = h('textarea', { id: 'clipboard-out', class: 'text-input text-area', rows: 3,
      spellcheck: false, autocomplete: 'off', placeholder: 'Paste here with Ctrl+V or type a message' });
    const incoming = h('textarea', { id: 'clipboard-in', class: 'text-input text-area', rows: 3,
      readOnly: true, spellcheck: false, value: snapshot || '',
      placeholder: snapshot === null ? 'Copy up to 16,000 characters of plain text.' : 'Copy text in Ubuntu, then open Clipboard again.' });
    const status = h('p', { class: 'dialog-note', role: 'status', id: 'clipboard-status' });
    const copy = ui.button('Copy to this PC', { id: 'clipboard-copy', size: 'sm' });
    copy.disabled = !snapshot;
    copy.addEventListener('click', async () => {
      if (!snapshot || me.dialog !== dialog) return;
      const copied = await FC.copyText(incoming.value);
      setText(status, copied ? 'Copied to this PC.' : 'Select the text above and press Ctrl+C.');
    });
    const send = ui.button('Send to Ubuntu', { id: 'clipboard-send', size: 'sm', kind: 'primary' });
    send.addEventListener('click', () => {
      if (me.dialog !== dialog) return;
      const text = outgoing.value;
      if (!text || !plainText(text)) {
        setText(status, 'Enter 1 to 16,000 characters of plain text.');
        return;
      }
      try {
        if (!window.fcMock && !viewer().sendClipboard(text)) {
          setText(status, 'This desktop cannot copy some of these characters. Try simpler text.');
          return;
        }
      } catch (e) {
        console.warn('Could not send clipboard text:', e.message);
        setText(status, 'Could not send text. Check the desktop connection.');
        return;
      }
      me.clipboard = window.fcMock ? text : '';
      dialog.close();
      setText(refs.hint, 'Paste in Ubuntu with Ctrl+V.');
      viewer()?.focus();
    });
    const dialog = me.dialog = FC.dialog({
      title: 'Copy text', container: layer, initialFocus: outgoing,
      body: h('div', { class: 'desktop-clipboard' },
        h('label', { class: 'field-label', htmlFor: outgoing.id, text: 'From this PC' }), outgoing, send,
        h('label', { class: 'field-label', htmlFor: incoming.id, text: 'From Ubuntu' }), incoming, copy,
        status, h('p', { class: 'dialog-note', text: 'Check before copying. Never send passwords or private information.' })),
      onClose() {
        outgoing.value = incoming.value = '';
        me.dialog = null;
      },
    });
  }

  function openFiles() {
    const me = session;
    if (!me || me.ended || me.dialog || refs.files.disabled) return;
    const { desktopId, gen } = me;
    const current = () => session === me && !me.ended && me.gen === gen;
    const call = (action, params) => FC.call('desktop.files', { rentalId: me.rental.id, desktopId, action, ...params }, { quiet: true });
    const picker = h('input', { type: 'file', hidden: true, id: 'desktop-file-picker' });
    const choose = ui.button('Choose file', { size: 'sm', icon: 'upload', id: 'desktop-file-choose' });
    const drop = h('div', { class: 'dropzone', id: 'desktop-file-drop' }, picker, choose,
      h('span', { class: 'drop-hint', text: 'or drop one file here' }));
    const label = h('span', { class: 'file-name', id: 'desktop-file-name' });
    const send = ui.button('Send to Ubuntu', { size: 'sm', kind: 'primary', id: 'desktop-file-send' });
    const preview = h('div', { class: 'field-row', hidden: true }, label, send);
    const refresh = ui.button('Refresh', { size: 'sm', icon: 'refresh', id: 'desktop-file-refresh' });
    const list = h('div', { class: 'file-list', id: 'desktop-file-list' });
    const note = h('p', { class: 'dialog-note' });
    const status = h('p', { class: 'dialog-note', role: 'status', id: 'desktop-file-status' });
    const progress = h('progress', { id: 'desktop-file-progress', hidden: true, max: 1, value: 0, aria: { label: 'File transfer' } });
    const cancel = ui.button('Cancel transfer', { size: 'sm', id: 'desktop-file-cancel' });
    cancel.hidden = true;
    let selected = null;
    let busy = '';
    let transferId;
    let started = false;
    let stopping = null;
    function stop() {
      if (!busy || stopping || !current()) return;
      cancel.disabled = true;
      setText(status, 'Cancelling transfer…');
      stopping = started ? call('cancel', { transferId }).then(() => true, (e) => {
        console.warn('Could not stop file transfer:', e.message);
        return false;
      }) : Promise.resolve(true);
    }
    cancel.addEventListener('click', stop);
    const dialog = me.dialog = FC.dialog({
      title: 'Copy files', container: layer, initialFocus: choose,
      body: h('div', { class: 'form desktop-files' },
        h('span', { class: 'field-label', text: 'From this PC' }), drop,
        h('p', { class: 'dialog-note', text: 'We send parts of up to 50 GB and put the file back together in Home > data. The whole file must fit.' }),
        preview, progress, status, cancel,
        h('div', { class: 'field-row' }, h('span', { class: 'field-label', text: 'Ubuntu: Home > data' }), refresh),
        list, note,
        h('p', { class: 'dialog-note', text: 'Only open files you trust. Stopping the rental deletes files in Ubuntu.' })),
      onClose() {
        selected = null;
        picker.value = '';
        list.replaceChildren();
        me.dialog = null;
        stop();
      },
    });
    const live = () => current() && me.dialog === dialog;
    function review(file, saving = false) {
      show(preview, !!file);
      show(send, !saving);
      setText(label, file ? `${saving ? 'From Ubuntu: ' : ''}${file.name} (${fileDetails(file.size)})` : '');
    }
    function select(files, directory = false) {
      if (!live() || (busy && busy !== 'list')) return;
      picker.value = '';
      selected = files?.length === 1 && !directory && Number.isSafeInteger(files[0].size) && files[0].size >= 0 ? files[0] : null;
      review(selected);
      send.disabled = !!busy || !selected;
      setText(status, selected ? '' : 'Choose just one file, not a folder.');
    }
    choose.addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => select(Array.from(picker.files)));
    drop.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!choose.disabled) drop.classList.add('is-over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('is-over');
      select(e.dataTransfer.files, e.dataTransfer.items?.[0]?.webkitGetAsEntry?.()?.isDirectory);
    });
    async function run(action, file) {
      if (busy || !live()) return;
      busy = action;
      started = false;
      stopping = null;
      transferId = undefined;
      progress.value = 0;
      cancel.disabled = false;
      show(cancel, action !== 'list');
      show(progress, action !== 'list');
      choose.disabled = action !== 'list';
      send.disabled = refresh.disabled = list.inert = true;
      let sent = '';
      try {
        if (action === 'list') setText(status, '');
        if (action !== 'list') {
          const sending = action === 'send';
          if (!sending) review(file, true);
          setText(status, sending ? 'Sending to Ubuntu…' : 'Choose a new name to save this file.');
          const bytes = (start, length) => sending && !window.fcMock ? file.slice(start, start + length).arrayBuffer() : undefined;
          const data = await bytes(0, FILE_CHUNK);
          if (!live() || stopping) return;
          started = true;
          let result = await call(action, { name: file.name, size: file.size, data });
          while (result.transferId && live() && !stopping) {
            transferId = result.transferId;
            const { offset, length, part, parts } = result;
            progress.value = offset / file.size;
            const partText = parts > 1 ? ` · Part ${part} of ${parts}` : '';
            setText(status, `${sending ? 'Sending' : 'Saving'} ${Math.floor(progress.value * 100)}% · ${fileSize(offset)} of ${fileSize(file.size)}${partText}`);
            const more = await bytes(offset, length);
            if (!live() || stopping) return;
            result = await call('next', { transferId, offset, data: more });
          }
          if (!live()) return;
          if (result.transferId) return;
          transferId = undefined;
          stopping = null;
          if (!sending) {
            setText(status, result.saved ? 'Saved to this PC.' : 'Save cancelled.');
            return;
          }
          if (!result.sent) throw new Error('Could not send that file.');
          selected = null;
          show(preview, false);
          show(progress, false);
          show(cancel, false);
          sent = 'Sent to Home > data.';
          setText(status, sent);
        }
        setText(note, 'Checking Ubuntu…');
        started = true;
        const { files, limited } = await call('list');
        if (!live()) return;
        list.replaceChildren(...files.map((entry) => {
          const save = ui.button('Save as…', { size: 'sm', icon: 'download', onClick: () => run('save', entry) });
          save.setAttribute('aria-label', `Save ${entry.name} to this PC`);
          return h('div', { class: 'file' }, h('div', { class: 'file-texts' },
            h('span', { class: 'file-name', text: entry.name }), h('span', { class: 'file-meta', text: fileDetails(entry.size) })), save);
        }));
        setText(note, limited ? 'Only part of this folder is shown. Move older files into a subfolder.' :
          files.length ? '' : 'Put a file in this folder, then press Refresh.');
      } catch (e) {
        if (!live() || stopping) return;
        if (transferId) await call('cancel', { transferId }).catch((err) => console.warn('Could not stop file transfer:', err.message));
        if (action === 'list' || sent) {
          list.replaceChildren();
          setText(note, 'Press Refresh to try again.');
        }
        setText(status, `${sent} ${e.fcHandled ? e.message : 'Could not copy that file. Choose it again.'}`.trim());
      } finally {
        if (stopping) {
          const stopped = await stopping;
          if (live()) setText(status, stopped ? 'Transfer cancelled.' : 'Could not confirm cancellation. Press Refresh to check Ubuntu.');
        }
        busy = '';
        if (action === 'save') review(selected);
        show(progress, false);
        show(cancel, false);
        choose.disabled = refresh.disabled = list.inert = false;
        send.disabled = !selected;
      }
    }
    send.addEventListener('click', () => selected && run('send', selected));
    refresh.addEventListener('click', () => run('list'));
    run('list');
  }

  // Load noVNC during guest startup. Only the current desktop.open can supply its private URL.
  function loadViewer(fresh) {
    const api = viewer();
    if (api) return Promise.resolve(api);
    if (refs.frame) refs.frame.remove();
    const frame = h('iframe', { class: 'desktop-frame', id: 'desktop-frame', title: 'Ubuntu desktop', src: 'desktop.html' });
    refs.frame = frame;
    return new Promise((resolve) => {
      frame.addEventListener('load', () => {
        // The viewer's modules can finish after the frame's load event.
        const until = Date.now() + 10000;
        const look = () => {
          if (!fresh() || refs.frame !== frame) return resolve(null);
          const api = viewer();
          if (api || Date.now() >= until) resolve(api);
          else setTimeout(look, 100);
        };
        look();
      }, { once: true });
      refs.stage.insertBefore(frame, refs.cover);
    });
  }

  // Demo engine (no real PC): a picture of a desktop instead of the real screen.
  function showDemo() {
    if (!refs.demo) {
      refs.demo = h('div', { class: 'desktop-demo', id: 'desktop-demo' },
        h('div', { class: 'desktop-demo-panel' }, h('span', { text: 'Applications' }), h('span', { text: 'Firefox' }), h('span', { text: 'Files' }),
          h('span', { text: new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) })),
        h('div', { class: 'desktop-demo-body' },
          h('div', {},
            h('p', { class: 'desktop-demo-title', text: 'Ubuntu desktop (demo)' }),
            h('p', { class: 'desktop-demo-text', text: 'In the real app you see and use the PC\'s screen here.' }))));
      refs.stage.insertBefore(refs.demo, refs.cover);
    }
    setCover(null);
    setStatus('Connected', 'ok');
  }

  // Busy over the screen; while it shows, the rental's own words come after it (watch: "Reconnecting…", "Unlocking…").
  function waitCover(me, text) {
    me.busyText = text;
    setCover(text, true);
  }

  function stopScreen(me, notify = true) {
    if (!me.preview) refs.audio?.disconnect();
    me.stopPing?.();
    me.stopPing = null;
    me.clipboard = '';
    me.desktopId = null;
    me.dialog?.close();
    viewer()?.disconnect();
    if (!notify) return;
    FC.call(me.rental.privateGpuPv ? 'gpuPv.stop' : 'desktop.close', { rentalId: me.rental.id }, { quiet: !me.rental.privateGpuPv })
      .catch((e) => console.warn('Could not close the desktop connection:', e.message));
  }

  function endScreen(me, { failed = false, stoppedByEngine = false } = {}) {
    me.ended = true;
    me.busyText = null;
    clearTimeout(me.retryTimer);
    clearTimeout(me.slowTimer);
    stopScreen(me, !stoppedByEngine);
    if (me.rental.privateGpuPv) {
      if (layer.hidden) return FC.closeDesktop();
      setCover(failed ? 'Could not open the Intel Arc desktop. Check Rent for details.' : 'Desktop disconnected. Check Rent for the shutdown result.', false);
      setStatus('Disconnected', 'off');
    } else if (me.preview) {
      setCover(failed ? 'Could not open the GPU preview.' : 'The GPU preview has ended.', false);
      setStatus(failed ? 'Not connected' : 'Ended', failed ? 'error' : 'off');
    } else {
      setCover('This PC is not running any more.', false);
      setStatus('Stopped', 'off');
    }
  }

  // Something went wrong while the PC still runs: try again by itself (after 2, 4, 8, then 15 seconds), then show the
  // Reconnect button.
  function problem(me, why) {
    if (session !== me || me.ended) return;
    // The preview link works only once, even if the viewer never finished connecting.
    if (me.preview) return endScreen(me, { failed: !!me.busyText });
    me.gen++;
    clearTimeout(me.retryTimer);
    clearTimeout(me.slowTimer);
    stopScreen(me);
    if (me.tries < MAX_TRIES) {
      me.tries += 1;
      waitCover(me, `${why} Trying again…`);
      setStatus('Reconnecting…', 'busy');
      me.retryTimer = setTimeout(() => {
        if (session === me && !me.ended) connect(me);
      }, Math.min(15000, 1000 * 2 ** me.tries));
      return;
    }
    me.busyText = null;
    setCover(why, false);
    setStatus('Not connected', 'error');
  }

  async function connect(me) {
    const gen = ++me.gen;
    clearTimeout(me.retryTimer);
    clearTimeout(me.slowTimer);
    const fresh = () => session === me && !me.ended && me.gen === gen;
    waitCover(me, me.tries ? 'Reconnecting to your desktop…' : 'Connecting to your desktop…');
    setStatus(me.tries ? 'Reconnecting…' : 'Connecting…', 'busy');
    const box = refs.stage.getBoundingClientRect();
    const width = clampSize(box.width, 800, 3840);
    const height = clampSize(box.height, 600, 2160);
    const loading = window.fcMock ? null : loadViewer(fresh);
    let res;
    try {
      res = me.rental.privateGpuPv
        ? await FC.call('gpuPv.open', { rentalId: me.rental.id })
        : await FC.call('desktop.open', { rentalId: me.rental.id, width, height }, { quiet: true });
      if (me.rental.privateGpuPv && (res?.graphics !== 'hyperv-gpu-pv' || res.fixedPixels !== true)) {
        throw new Error('The private GPU desktop was not available.');
      }
    } catch (e) {
      if (!fresh()) return;
      problem(me, `Could not open the desktop. ${e.message}`);
      return;
    }
    if (!fresh()) return;
    me.desktopId = res?.desktopId;
    me.preview = res?.graphics === 'hyperv-gpu-pv' && res.fixedPixels === true;
    if (me.preview) {
      me.fast = false;
      const title = me.rental.privateGpuPv ? me.rental.privateTitle || 'Ubuntu desktop on Intel Arc' : `Free local GPU preview (${res.width} x ${res.height})`;
      setText(refs.title, title);
      if (refs.frame) refs.frame.title = title;
      waitCover(me, me.rental.privateGpuPv ? 'Connecting to your desktop...' : 'Connecting to the GPU preview…');
      setStatus('Connecting…', 'busy');
    }
    if (window.fcMock) {
      me.busyText = null;
      showDemo();
      return;
    }
    const url = res && typeof res.url === 'string' ? res.url : '';
    if (!url) {
      problem(me, 'Could not open the desktop.');
      return;
    }
    // Count a stuck frame load as well as a stalled VNC handshake.
    me.slowTimer = setTimeout(() => {
      if (!fresh()) return;
      problem(me, 'The desktop did not answer.');
    }, CONNECT_MS);
    const api = await loading;
    if (!fresh()) return;
    if (!api) {
      problem(me, 'Could not load the desktop viewer.');
      return;
    }
    api.connect(url, (news) => {
      if (!fresh() || !news) return;
      if (news.type === 'connected') {
        clearTimeout(me.slowTimer);
        me.tries = 0;
        me.busyText = null;
        if (me.fast) api.setFastView(true);
        setCover(null);
        setStatus('Connected', 'ok');
        if (me.preview) return;
        refs.audio?.connect({ rentalId: me.rental.id, desktopId: me.desktopId });
        if (me.desktopId && !me.stopPing) {
          me.stopPing = FC.watchRentalPing?.(refs.ping, { rentalId: me.rental.id, desktopId: me.desktopId });
        }
      } else if (news.type === 'clipboard' && !me.preview) {
        me.clipboard = plainText(news.text) ? news.text : null;
      } else if (news.type === 'failed') {
        problem(me, `Could not connect to the desktop.${news.reason ? ` ${news.reason}` : ''}`);
      } else if (news.type === 'disconnected') {
        problem(me, 'The desktop was disconnected.');
      }
    }, res.fastInput === true, { fixedPixels: me.preview });
  }

  // Stops the screen when the rented PC stops (or is gone).
  function watch(me) {
    return (s) => {
      if (session !== me || me.ended) return;
      if (me.rental.privateGpuPv) {
        const pc = s.gpuPvDesktop;
        if (pc?.rentalId !== me.rental.id || !['ready', 'open'].includes(pc.state)) {
          endScreen(me, { stoppedByEngine: true });
        }
        return;
      }
      const r = (s.rentals || []).find((x) => x.id === me.rental.id);
      if (r && !['ended', 'out_of_credit', 'error', 'denied'].includes(r.state)) {
        if (me.busyText) setText(refs.coverText, r.message && r.message !== 'Ready' ? `${me.busyText} (${r.message})` : me.busyText);
        return;
      }
      endScreen(me);
    };
  }

  // The private link is single-use. Keep the same iframe and connection while hidden.
  FC.showPrivateDesktop = function (id) {
    if (!session?.rental.privateGpuPv || session.rental.id !== id || session.ended) {
      FC.toast('warn', 'The desktop connection is no longer available. Use Stop to check shutdown.');
      return;
    }
    layer.hidden = false;
    viewer()?.focus();
  };

  FC.openDesktop = function (rental) {
    if (!rental || !FC.requireAccount()) return;
    if (FC.noteComputerOpened && !rental.privateGpuPv) FC.noteComputerOpened(rental.id);
    if (session) FC.closeDesktop();
    if (FC.closeTerminal) FC.closeTerminal();
    if (!layer) build();
    const me = { rental, preview: rental.privateGpuPv === true, gen: 0, ended: false, tries: 0, busyText: null, retryTimer: null, slowTimer: null, clipboard: '', dialog: null };
    me.live = watch(me);
    session = me;
    setText(refs.title, rental.privateTitle || `${FC.osName(rental.os) || 'Ubuntu'} desktop @ ${rental.host || 'Host'}`);
    layer.hidden = false;
    if (FC.live) FC.live.add(me.live);
    connect(me);
  };

  FC.closeDesktop = function () {
    const me = session;
    session = null;
    if (layer && document.fullscreenElement === layer) toggleFullScreen();
    if (layer) layer.hidden = true;
    if (!me) return;
    clearTimeout(me.retryTimer);
    clearTimeout(me.slowTimer);
    if (FC.live) FC.live.delete(me.live);
    if (!me.ended) stopScreen(me);
    setText(refs.title, '');
    setStatus('', 'off');
    setCover(null);
    for (const k of ['frame', 'demo']) {
      if (refs[k]) refs[k].remove();
      refs[k] = null;
    }
  };

  // The desktop belongs to the account that rented the PC: close it when another account takes over.
  if (FC.onAccount) {
    FC.onAccount(() => {
      if (session) FC.closeDesktop();
    });
  }
})();
