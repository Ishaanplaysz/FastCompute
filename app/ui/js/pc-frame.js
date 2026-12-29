'use strict';
// Keep the main page offline. A private Server uses this frame's loopback permission, not noVNC.
if (location.hash === '#server') {
  let used = false;
  window.fcServerSocket = (url) => {
    const match = typeof url === 'string' && /^ws:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/[A-Za-z0-9_-]{32}$/.exec(url);
    if (used || !match || Number(match[1]) > 65535) throw new Error('Expected a fresh private terminal link.');
    used = true;
    const socket = new WebSocket(url, 'binary');
    socket.binaryType = 'arraybuffer';
    return socket;
  };
} else {
  import('./desktop-frame.js');
}
