// Runs inside desktop.html, the only page allowed to open ws://127.0.0.1. Shows a rented Ubuntu PC's screen
// with noVNC. The app (js/desktop.js) says where to connect and gets the news back:
// { type: 'connected' } | { type: 'disconnected', clean } | { type: 'failed', reason }.
import RFB from '../vendor/novnc/core/rfb.js';
import { initLogging } from '../vendor/novnc/core/util/logging.js';

// The app shows its own simple messages.
initLogging('none');

const screen = document.getElementById('screen');
let rfb = null;
let resizeTimer;

// Full Screen resizes the frame twice: to the old window without its toolbar, then
// to the monitor. Keep scaling locally but ask Ubuntu to redraw only the final size.
window.addEventListener('resize', () => {
  const r = rfb;
  if (!r) return;
  r.resizeSession = false;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (rfb === r) r.resizeSession = true;
  }, 180);
});

class DesktopRFB extends RFB {
  // noVNC 1.7 compares this with the server's integer size after every resize reply,
  // but rounds down only when sending. A fractional viewport can keep requesting the same resize.
  _screenSize() {
    const { w, h } = super._screenSize();
    return { w: Math.floor(w), h: Math.floor(h) };
  }
}

class FastInputRFB extends DesktopRFB {
  // noVNC 1.7 normally coalesces motion for 17 ms. On a direct link allow up to 500 moves/s, using
  // the same timer as noVNC so it can still flush motion before a click and discard it on disconnect.
  _handleMouseMove(x, y) {
    this._mousePos = { x, y };
    if (this._mouseMoveTimer != null) return;
    const elapsed = Date.now() - this._mouseLastMoveTime;
    if (elapsed >= 2 || elapsed < 0) this._handleDelayedMouseMove();
    else this._mouseMoveTimer = setTimeout(() => this._handleDelayedMouseMove(), 2 - elapsed);
  }
}

function stop() {
  clearTimeout(resizeTimer);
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
  connect(url, onNews, fastInput = false) {
    stop();
    const tell = typeof onNews === 'function' ? onNews : () => {};
    let r;
    try {
      const Viewer = fastInput ? FastInputRFB : DesktopRFB;
      r = new Viewer(screen, url, { wsProtocols: ['binary'] });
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
