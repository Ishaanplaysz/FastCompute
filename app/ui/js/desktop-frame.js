// Runs inside desktop.html, the only page allowed to open ws://127.0.0.1. Shows a rented Ubuntu PC's screen
// with noVNC. The app (js/desktop.js) says where to connect and gets the news back:
// { type: 'connected' } | { type: 'disconnected', clean } | { type: 'failed', reason }.
import RFB from '../vendor/novnc/core/rfb.js';
import { initLogging } from '../vendor/novnc/core/util/logging.js';

// The app shows its own simple messages.
initLogging('none');

const screen = document.getElementById('screen');
let rfb = null;

function stop() {
  const r = rfb;
  rfb = null;
  if (!r) return;
  try {
    r.disconnect();
  } catch (_) {
    // already closed
  }
}

window.fcDesktop = {
  connect(url, onNews) {
    stop();
    const tell = typeof onNews === 'function' ? onNews : () => {};
    let r;
    try {
      r = new RFB(screen, url, { wsProtocols: ['binary'] });
    } catch (e) {
      tell({ type: 'failed', reason: String((e && e.message) || e) });
      return;
    }
    rfb = r;
    r.scaleViewport = true;
    r.resizeSession = true;
    // It may travel over Tor: medium picture quality, light compression.
    r.qualityLevel = 6;
    r.compressionLevel = 2;
    r.background = '#0b0f14';
    r.addEventListener('connect', () => {
      if (rfb !== r) return;
      tell({ type: 'connected' });
      r.focus();
    });
    r.addEventListener('disconnect', (e) => {
      if (rfb !== r) return;
      rfb = null;
      tell({ type: 'disconnected', clean: !!(e.detail && e.detail.clean) });
    });
    r.addEventListener('securityfailure', (e) => {
      if (rfb === r) tell({ type: 'failed', reason: (e.detail && e.detail.reason) || '' });
    });
  },
  disconnect: stop,
  focus() {
    if (rfb) rfb.focus();
  },
};
