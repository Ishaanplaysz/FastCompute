'use strict';
// node scripts\desktop-audio-smoke.js --self-test
// node scripts\desktop-audio-smoke.js --real-vm [--os ubuntu2604|ubuntu2610] [--full]
// Windows dev dependencies, WHPX and cached base + desktop images (FASTCOMPUTE_IMAGES).
// The default guest is 26.04 XFCE; --full requires a cached 26.04 or 26.10 GNOME image.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');

// Each 20 ms frame contains a whole number of cycles, including across WAV loops.
function pcm(frequencies, frames) {
  const frame = Buffer.alloc(960 * 2 * frequencies.length);
  for (let i = 0; i < 960; i++) {
    frequencies.forEach((hz, ch) => {
      const value = Math.round(14000 * Math.sin(2 * Math.PI * hz * i / 48000));
      frame.writeInt16LE(value, 2 * (i * frequencies.length + ch));
    });
  }
  return Buffer.alloc(frame.length * frames, frame);
}

function fakeMic() {
  const samples = pcm([750], 150);
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(samples.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(96000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

// Phase-independent tone energy in a decoded 48 kHz frame. Also runs in the renderer.
function hasTone(samples, hz) {
  let x = 0, y = 0, energy = 0;
  for (let i = 0; i < samples.length; i++) {
    const phase = 2 * Math.PI * hz * i / 48000;
    x += samples[i] * Math.cos(phase);
    y += samples[i] * Math.sin(phase);
    energy += samples[i] ** 2;
  }
  return energy > 0.000001 * samples.length && x * x + y * y > 0.28 * samples.length * energy;
}

function micMatches(bytes) {
  let matches = 0;
  const frame = new Float32Array(960);
  for (let pos = 0; pos + 1920 <= bytes.length; pos += 1920) {
    for (let i = 0; i < frame.length; i++) frame[i] = bytes.readInt16LE(pos + i * 2) / 32768;
    if (hasTone(frame, 750)) matches++;
  }
  return matches;
}

function selfTest() {
  const wav = fakeMic();
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(micMatches(wav.subarray(44 + 46)), 149);
  assert.equal(micMatches(Buffer.alloc(1920)), 0);
  const stereo = pcm([500, 1000], 1);
  for (const ch of [0, 1]) {
    const samples = Float32Array.from({ length: 960 }, (_, i) => stereo.readInt16LE(4 * i + 2 * ch) / 32768);
    assert.ok(hasTone(samples, ch ? 1000 : 500));
    assert.ok(!hasTone(samples, ch ? 500 : 1000) && !hasTone(samples, 750));
  }
  console.log('PASS: synthetic signals only (no Electron, devices or guest).');
}

// The Node parent owns only this run's profile and WAV. Electron can hold files open until it exits.
function launch() {
  const { values } = parseArgs({ options: {
    'self-test': { type: 'boolean' }, 'real-vm': { type: 'boolean' },
    os: { type: 'string', default: 'ubuntu2604' }, full: { type: 'boolean' },
  } });
  if (values['self-test'] && !values['real-vm']) return selfTest();
  if (!values['real-vm'] || values['self-test'] || !['ubuntu2604', 'ubuntu2610'].includes(values.os)) {
    throw new Error('Use --self-test or --real-vm [--os ubuntu2604|ubuntu2610] [--full].');
  }
  assert.equal(process.platform, 'win32', 'The real desktop smoke needs Windows.');
  process.env.NODE_PATH ||= path.join(process.env.LOCALAPPDATA, 'FastCompute', 'dev', 'node_modules');
  require('node:module')._initPaths();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-audio-viewer-'));
  try {
    fs.writeFileSync(path.join(dir, 'mic.wav'), fakeMic(), { flag: 'wx' });
    const env = { ...process.env, FC_AUDIO_PROFILE: dir, FASTCOMPUTE_PREPARE_IMAGES: '0', FASTCOMPUTE_NO_BROWSER: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [`--user-data-dir=${dir}`, __filename, '--real-vm', `--os=${values.os}`];
    if (values.full) args.push('--full');
    const result = require('node:child_process').spawnSync(require('electron'), args, { env, stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 250 });
  }
}

async function until(check, label, ms = 16000) {
  const end = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await sleep(150);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}`);
}

// Binary stdin/stdout over the rental's existing login. Keep diagnostics out of the sample buffer.
function guest(conn, full) {
  const runtime = full ? '/run/user/$(id -u)' : '"$HOME/.cache/fc-runtime"';
  const env = `set -eu\nexport XDG_RUNTIME_DIR=${runtime}\nexport PULSE_SERVER="unix:$XDG_RUNTIME_DIR/pulse/native"\n`;
  return (command, input) => {
    let timer;
    return new Promise((resolve, reject) => {
      let channel, expired = false;
      timer = setTimeout(() => {
        expired = true;
        reject(new Error('Guest audio command timed out'));
        channel?.close();
      }, 15000);
      conn.exec(env + command, (error, ch) => {
        if (error) return reject(error);
        channel = ch;
        ch.on('error', reject);
        if (expired) return ch.close();
        const chunks = [];
        let stderr = '';
        ch.on('data', (data) => chunks.push(data));
        ch.stderr.on('data', (data) => { stderr = (stderr + data).slice(-500); });
        ch.once('close', (code) => {
          if (code !== 0) reject(new Error(`Guest audio command exited ${code}: ${stderr}`));
          else resolve(Buffer.concat(chunks));
        });
        ch.end(input);
      });
    }).finally(() => clearTimeout(timer));
  };
}

// Observe the real WebCodecs output at playback, not the encoded packets or just the button label.
function instrument(tone) {
  const contexts = [], tracks = [];
  let captures = 0, frames = 0, matches = 0;
  window.AudioContext = class extends AudioContext {
    constructor(options) {
      super({ ...options, sinkId: { type: 'none' } });
      if (this.sinkId?.type !== 'none') throw new Error('Expected a silent audio sink');
      contexts.push(this);
    }
  };
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...args) {
    const b = this.buffer;
    start.apply(this, args);
    if (b?.numberOfChannels === 2 && b.length === 960 && b.sampleRate === 48000) {
      frames++;
      if (tone(b.getChannelData(0), 500) && tone(b.getChannelData(1), 1000)) matches++;
    }
  };
  const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    captures++;
    if (constraints.video !== false || !constraints.audio) throw new Error('Expected audio-only fake capture');
    const media = await get(constraints);
    tracks.push(...media.getTracks());
    return media;
  };
  const el = (id) => document.getElementById(`desktop-${id}`);
  window.audioStatus = () => ({
    screen: el('status')?.innerText, note: el('audio-note')?.innerText,
    enabled: el('mic')?.disabled === false && el('sound')?.disabled === false,
    mic: el('mic')?.innerText, sound: el('sound')?.innerText, captures, frames, matches,
    tracks: tracks.map((t) => t.readyState), contexts: contexts.map((c) => c.state),
  });
}

async function checkAudio(renter, rentalId, run, wav) {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { setUiPermissions } = require('../app/main/protocol');
  const { createDesktopAudio } = require('../app/main/desktop-audio');
  const win = new BrowserWindow({
    width: 1280, height: 840, useContentSize: true, show: false, skipTaskbar: true,
    webPreferences: { preload: path.resolve(__dirname, '..', 'app', 'main', 'preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  function requireFakeAudio() {
    assert.ok(app.commandLine.hasSwitch('use-fake-device-for-media-stream'));
    assert.equal(app.commandLine.getSwitchValue('use-file-for-fake-audio-capture'), wav);
    assert.ok(app.commandLine.hasSwitch('mute-audio') && wc.isAudioMuted());
  }
  let prompts = 0, starts = 0, writes = 0, allowNext = false;
  const audio = createDesktopAudio({
    getWindow: () => win,
    callEngine(method, p) {
      if (p.direction === 'mic' && p.action === 'start') starts++;
      if (p.action === 'write') writes++;
      return renter.call(method, p);
    },
    dialog: { async showMessageBox(parent, options) {
      requireFakeAudio();
      assert.equal(parent, win);
      assert.equal(options.defaultId, 0);
      assert.equal(options.cancelId, 0);
      prompts++;
      const response = allowNext ? 1 : 0;
      allowNext = false;
      return { response };
    } },
  });
  const ended = (event) => {
    audio.ended(event);
    if (!wc.isDestroyed()) wc.send('fc:event', 'desktop.audioEnded', event);
  };
  const js = (code) => wc.executeJavaScript(code, true);
  const click = (id) => js(`document.getElementById('desktop-${id}').click()`);
  let state;
  const check = (test, label, ms) => until(async () => {
    state = await js('audioStatus()');
    return test(state) && state;
  }, label, ms);
  try {
    requireFakeAudio();
    audio.watch(win);
    setUiPermissions(audio.permissions(wc.session), () => wc);
    renter.on('desktop.audioEnded', ended);
    ipcMain.handle('fc:window', () => false);
    ipcMain.handle('fc:call', (event, name, params) => {
      assert.equal(event.sender, wc);
      assert.equal(event.senderFrame, wc.mainFrame);
      if (['desktop.open', 'desktop.close', 'desktop.audio'].includes(name)) return audio.call(event, name, params);
      assert.ok(['app.getState', 'rental.ping', 'market.list', 'wallet.history', 'wallet.overview',
        'hub.info', 'system.info', 'storage.list', 'storage.refresh'].includes(name), `Unexpected call: ${name}`);
      return renter.call(name, params);
    });
    await wc.loadURL('fc://app/index.html');
    win.showInactive();
    const rental = `FC.state.rentals.find(r => r.id === ${JSON.stringify(rentalId)} && r.state === 'active')`;
    await until(() => js(`!!window.FC?.state?.ready && !!${rental}`), 'the active rental in the app');
    await js(`(${instrument})(${hasTone}); FC.openDesktop(${rental})`);
    const initial = await check((s) => s.screen === 'Connected' && (s.enabled || s.note), 'the desktop audio probe', 165000);
    assert.equal(initial.note, '');
    assert.equal(initial.sound, 'Sound off');
    assert.equal(initial.mic, 'Mic off');
    assert.equal(prompts, 0);
    const line = renter.renterRole.desktops.get(rentalId).audio;
    const original = (await run('pactl get-default-source')).toString().trim();
    assert.ok(original);
    const clean = async () => {
      const info = (await run(`pactl get-default-source
pactl list short sources
pactl list short modules
find "$XDG_RUNTIME_DIR" -maxdepth 1 -name 'fc_mic_*'`)).toString();
      return info.split('\n')[0] === original && !info.includes('fc_mic_');
    };
    assert.ok(await clean(), 'Expected a guest without a leftover microphone');
    await click('mic');
    const denied = await check((s) => prompts === 1 && s.mic === 'Mic off', 'microphone cancellation');
    assert.deepEqual([denied.captures, starts, writes, line.streams.size], [0, 0, 0, 0]);
    assert.ok(await clean(), 'Denying consent changed the guest');
    console.log('Denied: no capture attempt, guest microphone or packets.');

    for (let i = 0; i < 2; i++) {
      await click('sound');
      const before = await check((s) => s.sound === 'Sound on' && s.contexts[i] === 'running', 'sound playback');
      await run('timeout 9 pacat --playback --raw --channels=2 --rate=48000 --format=s16le --latency-msec=30', pcm([500, 1000], 125));
      const heard = await check((s) => s.matches >= before.matches + 15, 'decoded 500 Hz left / 1000 Hz right');
      console.log(`Sound ${i + 1}: ${heard.matches - before.matches} matching stereo frames.`);

      allowNext = true;
      const previous = writes;
      await click('mic');
      const live = await check((s) => s.mic === 'Mic live' && s.tracks[i] === 'live' && writes > previous + 2, 'live fake microphone');
      assert.deepEqual([prompts, live.captures, starts], [i + 2, i + 1, i + 1], 'Each enablement needs fresh consent');
      const samples = await run(`mic=$(pactl get-default-source)
case "$mic" in fc_mic_*) ;; *) echo "Not the private microphone" >&2; exit 1 ;; esac
test -p "$XDG_RUNTIME_DIR/$mic"
timeout 7 parec --device="$mic" --raw --rate=48000 --format=s16le --channels=1 --latency-msec=30 | head -c 192000`);
      const matches = micMatches(samples);
      assert.ok(samples.length >= 96000 && matches >= 15, `Missing 750 Hz guest input: ${samples.length} bytes, ${matches} matching frames`);
      assert.equal(line.streams.size, 2);
      console.log(`Mic ${i + 1}: ${matches} matching mono frames in Ubuntu with sound still on.`);

      if (i === 0) {
        await click('fullscreen');
        await until(() => js(`(() => {
          const bar = document.querySelector('#desktop-layer .term-bar');
          return document.fullscreenElement && bar.getBoundingClientRect().bottom <= 1 &&
            getComputedStyle(bar, '::after').content === '"Mic live"' && document.elementFromPoint(innerWidth / 2, 2) === bar;
        })()`), 'live microphone indicator on the hidden fullscreen toolbar');
        await js(`document.getElementById('desktop-mic').focus({ preventScroll: true })`);
        await until(() => js(`(() => {
          const mic = document.getElementById('desktop-mic');
          const r = mic.getBoundingClientRect();
          return r.top >= 0 && mic.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        })()`), 'accessible fullscreen mute control');
        await click('mic');
        await check((s) => s.mic === 'Mic off' && s.tracks[0] === 'ended' && s.sound === 'Sound on' &&
          line.streams.has('sound') && !line.streams.has('mic'), 'microphone mute with sound still live');
        await until(clean, 'microphone mute restoring the default guest input');
        assert.equal(await js(`getComputedStyle(document.querySelector('#desktop-layer .term-bar'), '::after').content`), '""');
        await click('fullscreen');
        await until(() => js('!document.fullscreenElement'), 'leaving fullscreen');
        console.log('Fullscreen: live indicator visible; focused mute button stopped only the microphone.');
        await click('sound');
      } else {
        // Drop noVNC while both streams are live. Don't close the desktop until cleanup is proven.
        await js(`document.getElementById('desktop-frame').contentWindow.fcDesktop.disconnect()`);
      }
      const reason = i ? 'disconnect' : 'mute';
      const stopped = await check((s) => s.tracks[i] === 'ended' && s.contexts[i] === 'closed' &&
        s.mic === 'Mic off' && s.sound === 'Sound off' && !line.streams.size && (i === 0 || line.closed),
      `${reason} releasing both streams`);
      const sent = writes;
      await until(clean, `${reason} restoring the guest source and removing the module and pipe`);
      await sleep(550);
      assert.deepEqual([writes, (await js('audioStatus()')).frames, prompts], [sent, stopped.frames, i + 2], `Audio continued after ${reason}`);
    }
    await js('FC.closeDesktop()');
    await until(() => !renter.renterRole.desktops.has(rentalId), 'desktop closure');
  } catch (error) {
    console.error('Last audio state:', state, { prompts, starts, writes });
    throw error;
  } finally {
    audio.reset();
    renter.off('desktop.audioEnded', ended);
    ipcMain.removeHandler('fc:call');
    ipcMain.removeHandler('fc:window');
    win.destroy();
  }
}

async function main() {
  require('node:module')._initPaths();
  const { app, protocol, net } = require('electron');
  const { registerSchemes, handleProtocol } = require('../app/main/protocol');
  const profile = process.env.FC_AUDIO_PROFILE;
  assert.ok(process.argv.includes('--real-vm') && profile && app.commandLine.getSwitchValue('user-data-dir') === profile,
    'Launch the audio smoke with Node and --real-vm.');
  const wav = path.join(profile, 'mic.wav');
  assert.ok(fs.readFileSync(wav).equals(fakeMic()), 'Expected the generated microphone file');
  app.setPath('userData', profile);
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', wav);
  app.commandLine.appendSwitch('mute-audio');
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.on('window-all-closed', () => {});
  registerSchemes(protocol);

  const { startHub } = require('../hub-local/server');
  const { Engine } = require('../engine/engine');
  const { createStandaloneBridge } = require('../engine/bridge');
  const legal = require('../engine/legal').load();
  const base = require('../engine/vm/base-image');
  const system = process.argv.find((arg) => arg.startsWith('--os=')).slice(5);
  const full = process.argv.includes('--full');
  const spec = { cores: 3, ramGb: full ? 5 : 3, diskGb: 3 };
  const image = require('../engine/vm/ubuntu-image').systemFor(system, 'desktop', spec);
  assert.ok(fs.existsSync(base.imagePath()) && base.baseImageInfo()?.sha256, 'Cached mini-PC base image required');
  assert.ok(image?.real === full && image.ready(), `Cached ${system} ${full ? 'GNOME' : 'XFCE'} image required`);
  assert.ok(!process.env.FASTCOMPUTE_QEMU_LOWRIGHTS && !process.env.FASTCOMPUTE_ALLOW_TCG, 'Use the normal low-rights WHPX configuration');
  assert.ok(os.freemem() > 7 * 2 ** 30, 'Not enough free memory for this smoke');
  await app.whenReady();
  handleProtocol(protocol, net);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-audio-engines-'));
  const engines = [];
  let hub, vm;
  async function login(profileName) {
    const engine = new Engine({
      profileName, bridge: createStandaloneBridge(),
      config: { root, vendorDir: require('../engine/vm/paths').vendorDir(), hub: { mode: 'local', url: hub.url },
        transport: 'tcp', fakeVm: false, updates: false, hotfix: false },
    });
    engines.push(engine);
    await engine.start();
    assert.equal(engine.hub.mode, 'local');
    assert.equal(engine.machine.accel, 'whpx');
    await engine.signInDev(profileName, { version: legal.termsVersion, ageGroup: 'adult' });
    return engine;
  }
  try {
    console.log(`Starting local desktop audio smoke: ${image.id}, generated tones only.`);
    hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
    const host = await login('audiohost');
    const renter = await login('audiorenter');
    await host.call('sharing.update', { ...spec, diskGb: 5, kind: 'minipc', enabled: true, agreeHost: legal.hostVersion });
    await until(() => host.hostRole.ready('minipc'), 'local host', 95000);
    await host.hostRole.ensureUbuntu(image.id);
    await host.freshSync();
    const offer = await until(async () => {
      await renter.freshSync();
      const offers = await renter.call('market.list', { kind: 'minipc' });
      return offers.find((o) => (full ? o.realDesktops : o.desktops)?.[system]?.state === 'ready');
    }, 'cached desktop offer', 45000);
    const { rentalId } = await renter.call('rent.minipc', { ...spec, offerId: offer.offerId, os: system,
      edition: 'desktop', agreeRules: legal.rulesVersion, backup: false });
    try {
      await renter.freshSync();
      const session = await until(() => renter.renterRole.sessions.get(rentalId), 'rental login');
      await renter.call('rental.internet', { rentalId, on: false });
      await session.waitReady(225000);
      assert.equal(session.via, 'tcp');
      assert.ok(renter.renterRole.internetOff(session.rental));
      const entry = host.hostRole.vms.get(rentalId);
      vm = entry.vm;
      assert.ok(vm.running && entry.image === image.id);
      await checkAudio(renter, rentalId, guest(session.conn, full), wav);
    } finally {
      await renter.call('rental.end', { rentalId });
      await host.freshSync();
      await until(() => !vm?.pid && !host.hostRole.vms.size && !host.hostRole.finishing.size, 'VM removal', 95000);
    }
  } finally {
    for (const engine of engines.reverse()) await engine.stop();
    await hub?.close();
    assert.ok(!vm?.pid, 'The test VM did not stop');
    fs.rmSync(root, { recursive: true, maxRetries: 10, retryDelay: 250 });
  }
  console.log('PASS: consent denial, stereo output, microphone input, mute, re-consent and disconnect cleanup.');
}

if (process.versions.electron) {
  const { app } = require('electron');
  main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
} else {
  launch();
}
