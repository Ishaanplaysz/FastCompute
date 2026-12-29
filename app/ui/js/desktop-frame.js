// Runs inside desktop.html, the only page allowed to open ws://127.0.0.1. Shows a rented Ubuntu PC's screen
// with noVNC. The app (js/desktop.js) says where to connect and gets the news back:
// { type: 'connected' } | { type: 'disconnected', clean } | { type: 'failed', reason } | { type: 'clipboard', text }.
import RFB from '../vendor/novnc/core/rfb.js';
import Base64 from '../vendor/novnc/core/base64.js';
import { releaseCapture } from '../vendor/novnc/core/util/events.js';
import { initLogging } from '../vendor/novnc/core/util/logging.js';

// The app shows its own simple messages.
initLogging('none');

// noVNC 1.7 builds a data URL for every JPEG/PNG tile. Use Chromium's byte-view
// encoder in this frame, leaving noVNC's image queue and non-byte inputs alone.
if (typeof Uint8Array.prototype.toBase64 === 'function') {
  const encode = Base64.encode.bind(Base64);
  Base64.encode = (bytes) => bytes instanceof Uint8Array ? bytes.toBase64() : encode(bytes);
}

const screen = document.getElementById('screen');
let rfb = null;
let resizeTimer;

const NORMAL_QUALITY = 6;
const LOW_DATA_QUALITY = 3;

// Fullscreen removes the toolbar before the window reaches the monitor bounds.
// Keep scaling locally, but send Ubuntu only the settled size.
window.addEventListener('resize', () => {
  const r = rfb;
  if (!r || r.fixedPixels) return;
  r.resizeSession = false;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (rfb === r) r.resizeSession = true;
  }, 180);
});

// noVNC releases keys on blur, but a mouseup in another window can leave a drag active.
window.addEventListener('blur', () => rfb?.releaseMouse());

class DesktopRFB extends RFB {
  // A fixed-size guest can request pixel-exact readback instead of adaptive JPEG tiles.
  _sendEncodings() {
    if (this.fixedPixels) return RFB.messages.clientEncodings(this._sock, [0]); // RFB Raw
    return super._sendEncodings();
  }

  setFastView(on) {
    this.fastView = on;
    this.frameStreak = 0;
    this.qualityLevel = on ? LOW_DATA_QUALITY : NORMAL_QUALITY;
    this._requestRemoteResize();
  }

  // Ask Ubuntu to draw fewer pixels, not the viewer to shrink an already transmitted picture.
  // noVNC also uses _screenSize for local scaling; the canvas must still fill the real window.
  _requestRemoteResize() {
    this.sizingGuest = true;
    try {
      super._requestRemoteResize();
    } finally {
      this.sizingGuest = false;
    }
  }

  _screenSize() {
    // noVNC 1.7 compares the viewport to the integer server reply before flooring it for transmission.
    const { w, h } = super._screenSize();
    const size = { w: Math.floor(w), h: Math.floor(h) };
    if (!this.fastView || !this.sizingGuest) return size;
    const limit = this.fastInput ? 1280 : 960;
    const scale = Math.min(1, limit / size.w, (limit * 9 / 16) / size.h);
    return { w: Math.floor(size.w * scale), h: Math.floor(size.h * scale) };
  }

  // noVNC 1.7 resumes the same framebuffer update as its packets arrive. Time that update,
  // not the gap between pictures (which can just mean the desktop is idle).
  _framebufferUpdate() {
    if (!this._FBU.rects) {
      this.frameStart = performance.now();
      this.frameBytes = 0;
    }
    const queued = this._sock.rQlen();
    const done = super._framebufferUpdate();
    this.frameBytes += queued - this._sock.rQlen();
    if (!done || rfb !== this || this.fastView || this.fixedPixels || this.frameBytes < 24 * 1024) return done;

    // Only change JPEG quality after repeated large updates. Require a faster recovery
    // than the slowdown threshold so the smaller pictures don't immediately switch it back.
    const ms = performance.now() - this.frameStart;
    const saving = this.qualityLevel === LOW_DATA_QUALITY;
    const switchQuality = saving ? ms < 35 : ms >= 90;
    this.frameStreak = switchQuality ? (this.frameStreak || 0) + 1 : 0;
    if (this.frameStreak >= (saving ? 4 : 2)) {
      this.frameStreak = 0;
      this.qualityLevel = saving ? NORMAL_QUALITY : LOW_DATA_QUALITY;
    }
    return done;
  }

  // Coalesce a direct burst until the next task, without adding a fixed wait. Use
  // noVNC's own timer slot so a button flushes the old mask and disconnect cancels it.
  _handleMouseMove(x, y) {
    if (!this.fastInput && !this.fastView) return super._handleMouseMove(x, y);
    const interval = this.fastInput ? 2 : 8;
    this._mousePos = { x, y };
    if (this._mouseMoveTimer != null) return;
    const elapsed = Date.now() - this._mouseLastMoveTime;
    if (elapsed >= interval || elapsed < 0) this._handleDelayedMouseMove();
    else this._mouseMoveTimer = setTimeout(() => this._handleDelayedMouseMove(), this.fastInput ? 0 : interval - elapsed);
  }

  _handleKeyEvent(...args) {
    // Don't let a key overtake a queued move, particularly during a drag.
    if (this._mouseMoveTimer != null) this._flushMouseMoveTimer(this._mousePos.x, this._mousePos.y);
    super._handleKeyEvent(...args);
  }

  _handleMouseButton(x, y, mask) {
    // noVNC 1.7 delays Windows left Ctrl to detect AltGr. A click needs Ctrl first.
    this._keyboard._interruptAltGrSequence();
    this._mousePos = { x, y };
    super._handleMouseButton(x, y, mask);
  }

  releaseMouse() {
    if (this._canvas && document.captureElement === this._canvas) releaseCapture();
    if (this._mouseButtonMask && this._rfbConnectionState === 'connected') {
      this._handleMouseButton(this._mousePos.x, this._mousePos.y, 0);
    }
  }

  disconnect() {
    // Once noVNC enters 'disconnecting' it no longer sends key or button releases.
    try {
      this.releaseMouse();
      this._keyboard?.ungrab();
    } finally {
      super.disconnect();
    }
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
  connect(url, onNews, fastInput = false, { fixedPixels = false } = {}) {
    stop();
    const tell = typeof onNews === 'function' ? onNews : () => {};
    let r;
    try {
      r = new DesktopRFB(screen, url, { wsProtocols: ['binary'] });
    } catch (e) {
      tell({ type: 'failed', reason: String((e && e.message) || e) });
      return;
    }
    rfb = r;
    r.fastInput = fastInput;
    r.fixedPixels = fixedPixels === true;
    r.scaleViewport = true;
    r.resizeSession = !r.fixedPixels;
    r.qualityLevel = NORMAL_QUALITY;
    r.compressionLevel = 2;
    r.background = '#0b0f14';
    r.addEventListener('connect', () => {
      if (rfb !== r) return;
      tell({ type: 'connected' });
      r.focus();
    });
    r.addEventListener('disconnect', (e) => {
      if (rfb !== r) return;
      r.releaseMouse();
      clearTimeout(resizeTimer);
      rfb = null;
      tell({ type: 'disconnected', clean: !!(e.detail && e.detail.clean) });
    });
    r.addEventListener('clipboard', (e) => {
      if (rfb === r) tell({ type: 'clipboard', text: e.detail.text });
    });
    r.addEventListener('securityfailure', (e) => {
      if (rfb === r) tell({ type: 'failed', reason: (e.detail && e.detail.reason) || '' });
    });
  },
  setFastView(on) {
    if (!rfb || rfb.fixedPixels || rfb._rfbConnectionState !== 'connected') return false;
    rfb.setFastView(on === true);
    return true;
  },
  sendClipboard(text) {
    if (!rfb || rfb._rfbConnectionState !== 'connected' || rfb.viewOnly) throw new Error('The desktop is disconnected.');
    // noVNC 1.7 silently substitutes '?' outside Latin-1 unless text + Notify were negotiated.
    const extended = rfb._clipboardServerCapabilitiesFormats[1] && rfb._clipboardServerCapabilitiesActions[1 << 27];
    if (!extended && /[^\x00-\xff]/.test(text)) return false;
    rfb.clipboardPasteFrom(text);
    return true;
  },
  disconnect: stop,
  focus() {
    if (rfb) rfb.focus();
  },
};
