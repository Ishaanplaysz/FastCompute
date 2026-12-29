'use strict';
// Dev runs keep dependencies outside the repo (see scripts/dev.mjs). Electron processes ignore NODE_PATH
// at startup, so load it explicitly.
if (process.env.NODE_PATH) require('node:module').Module._initPaths();
// Starts the FastCompute engine.
//  * Inside the app: an Electron utility process. Talks to the main process through process.parentPort:
//      main -> engine  { type: 'init', profile, config } | { type: 'call', id, method, params } | { type: 'stop' }
//      engine -> main  { type: 'event', name, data } | { type: 'result', id, result|error } | { type: 'log', line }
//                      { type: 'started' } | { type: 'fatal', error } | { type: 'stopped' } | bridge requests
//  * Standalone (tests, headless hosting): node engine/main.js [--profile alice] [--hub ws://127.0.0.1:8787]
//      [--transport tcp|tor] [--fake-vm] [--dev-login alice]   (driven through the control server)
const path = require('node:path');
const { parseArgs } = require('node:util');
const { Engine } = require('./engine');
const { createStandaloneBridge, createParentPortBridge } = require('./bridge');
const { startControlServer } = require('./control');
const { readJson } = require('./util');
const { defaultRoot } = require('./profile');
const { mergeConfig } = require('./defaults');
const { EVENT_NAMES } = require('../app/shared/contract');

// %LOCALAPPDATA%\FastCompute\config.json (optional): { hub: { mode, url, anonKey }, googleClientFile, transport }
function loadConfig(overrides = {}) {
  // The sealed private build supplies its whole config, not just defaults for a user file.
  if (overrides.loopbackOnly) return overrides;
  const root = overrides.root || process.env.FASTCOMPUTE_ROOT || defaultRoot();
  const file = readJson(path.join(root, 'config.json'), {});
  const config = { ...mergeConfig(file, overrides), root };
  if (process.env.FASTCOMPUTE_TRANSPORT && !config.transport) config.transport = process.env.FASTCOMPUTE_TRANSPORT;
  return config;
}

// The GPU PC is optional in a normal build. A private candidate exists only to test it.
function attachGpuPv(engine, approval) {
  const { GpuPvDesktop } = require('../scripts/gpu-pv-app');
  try {
    engine.gpuPvDesktop = new GpuPvDesktop(engine, approval);
  } catch (err) {
    if (approval.release !== true) throw err;
    engine.log(`GPU-PV is unavailable: ${err.message}`);
    return;
  }
  engine.emitState();
}

function runInApp() {
  const port = process.parentPort;
  const post = (msg) => port.postMessage(msg);
  const bridge = createParentPortBridge(port);
  let engine = null;
  let control = null;
  const log = (line) => post({ type: 'log', line: String(line) });

  port.on('message', async (e) => {
    const msg = e.data || {};
    if (msg.type === 'init' && !engine) {
      try {
        const gpuPv = globalThis.__fcGpuPv;
        const config = loadConfig(gpuPv?.release === true ? { ...msg.config, root: defaultRoot() } : msg.config || {});
        engine = new Engine({ profileName: msg.profile || 'default', config, bridge, log });
        for (const name of EVENT_NAMES) engine.on(name, (data) => post({ type: 'event', name, data }));
        await engine.start();
        if (gpuPv) attachGpuPv(engine, gpuPv);
        control = startControlServer({ engine, file: engine.profile.path('control.json'), log });
        await control.ready.catch((err) => log(`control server: ${err.message}`));
        post({ type: 'started' });
      } catch (err) {
        post({ type: 'fatal', error: err.message || String(err) });
      }
    } else if (msg.type === 'call') {
      try {
        if (!engine || !engine.ready) throw new Error('FastCompute is still starting. Try again in a moment.');
        const result = await engine.call(msg.method, msg.params || {});
        post({ type: 'result', id: msg.id, result: result ?? null });
      } catch (err) {
        post({ type: 'result', id: msg.id, error: err.message || String(err) });
      }
    } else if (msg.type === 'gpu-adapter-lost') {
      try {
        await engine?.hostRole?.adapterLost(msg.key);
      } catch (err) {
        log(`GPU adapter: ${err.message}`);
      }
    } else if (msg.type === 'relay-port') {
      // The private relay's window (app/relay) sends its MessagePort along (after bridge.relayStart).
      const relayPort = e.ports && e.ports[0];
      if (relayPort && engine?.relay) engine.relay.attachPort(relayPort);
      else relayPort?.close();
    } else if (msg.type === 'stop') {
      try {
        control?.close();
        await engine?.stop();
      } catch (err) {
        log(`stop: ${err.message}`);
      }
      post({ type: 'stopped' });
      setTimeout(() => process.exit(0), 100);
    }
  });
  process.on('uncaughtException', (err) => log(`uncaught: ${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => log(`unhandled: ${err?.stack || err}`));
}

async function runStandalone(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      profile: { type: 'string', default: 'default' },
      hub: { type: 'string' },
      transport: { type: 'string' },
      root: { type: 'string' },
      'fake-vm': { type: 'boolean', default: false },
      'dev-login': { type: 'string' },
      quiet: { type: 'boolean', default: false },
    },
  });
  const log = values.quiet ? () => {} : (line) => console.log(`[${values.profile}] ${line}`);
  const overrides = {};
  if (values.root) overrides.root = values.root;
  if (values.hub) overrides.hub = { mode: 'local', url: values.hub };
  if (values.transport) overrides.transport = values.transport;
  if (values['fake-vm']) overrides.fakeVm = true;
  const engine = new Engine({ profileName: values.profile, config: loadConfig(overrides), bridge: createStandaloneBridge({ log }), log });
  engine.on('toast', (t) => log(`toast ${t.kind}: ${t.text}`));
  await engine.start();
  const control = startControlServer({ engine, file: engine.profile.path('control.json'), log });
  await control.ready;
  if (values['dev-login']) {
    // (local test hub only: a developer starting a test copy agrees to the Terms for this test account)
    await engine.signInDev(values['dev-login'], { version: require('./legal').load().termsVersion, ageGroup: 'adult' });
  }
  const shutdown = async () => {
    control.close();
    await engine.stop().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.parentPort) {
  runInApp();
} else if (require.main === module) {
  runStandalone(process.argv.slice(2)).catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { loadConfig, attachGpuPv };
