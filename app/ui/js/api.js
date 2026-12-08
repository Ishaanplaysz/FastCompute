'use strict';
// Connects the UI to the engine: window.fc from the preload, or the demo mock (mock-api.js) when there is
// no bridge or the page was opened with ?mock=1. Failed calls show a friendly toast with the error message.
(function () {
  const FC = window.FC;
  const params = new URLSearchParams(location.search);
  const bridge = window.fc;
  const wantMock = params.get('mock') === '1' || !bridge || typeof bridge.call !== 'function';

  function cleanMessage(err) {
    let msg = err && typeof err === 'object' ? err.message : err;
    msg = String(msg || 'Something went wrong');
    // Electron wraps errors thrown in the main process: "Error invoking remote method 'x': Error: real message"
    msg = msg.replace(/^Error invoking remote method '[^']*':\s*/i, '').replace(/^(?:[A-Za-z]*Error:\s*)+/, '');
    if (!msg.trim()) msg = 'Something went wrong';
    return msg.length > 220 ? `${msg.slice(0, 217)}…` : msg;
  }

  FC.isMock = wantMock;
  FC.apiReady = (async () => {
    if (wantMock) {
      await FC.loadScript('js/boot-mock.js'); // demo "Starting your computer" screen (a mock add-on)
      await FC.loadScript('mock-api.js');
      if (!window.fcMock) throw new Error('The demo API did not load');
      FC.api = window.fcMock;
    } else {
      FC.api = bridge;
    }
    return FC.api;
  })();

  // FC.call(method, params, { quiet }) -> result. On failure: toast (unless quiet) and throw an Error
  // whose message is already friendly. Callers may ignore the rejection: it is marked as handled below.
  FC.call = async function (method, callParams, opts) {
    const options = opts || {};
    try {
      return await FC.api.call(method, callParams || {});
    } catch (err) {
      const message = cleanMessage(err);
      if (!options.quiet) FC.toast('error', message);
      const e = new Error(message);
      e.fcHandled = true;
      throw e;
    }
  };

  FC.on = function (event, cb) {
    const off = FC.api.on(event, cb);
    return typeof off === 'function' ? off : () => {};
  };

  // The app's own windows (not the engine): FC.appWindow('openBoot' | 'openComputer' | 'close', args).
  // Resolves false when there are none (the demo in a browser or the preview).
  FC.appWindow = async function (op, args) {
    if (!FC.api || typeof FC.api.window !== 'function') return false;
    await FC.api.window(op, args || {});
    return true;
  };

  window.addEventListener('unhandledrejection', (ev) => {
    if (ev.reason && ev.reason.fcHandled) ev.preventDefault();
  });
})();
