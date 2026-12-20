'use strict';
// Serves the UI at fc://app/<path> (from app/ui) and vendor files at fc://app/vendor/<pkg>/<path>.
// Used by the main process and by scripts/ui-preview.js.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const UI_ROOT = path.join(__dirname, '..', 'ui');
// Content types for the files the windows load (the installed app sends checked bytes itself, see handleProtocol).
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function packageRoot(mainEntry) {
  // require.resolve('<pkg>') -> <root>/lib/<file>.js ; go up to the folder holding package.json
  let dir = path.dirname(require.resolve(mainEntry));
  while (!require('node:fs').existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir);
  return dir;
}

let vendorRoots = null;
function getVendorRoots() {
  if (!vendorRoots) {
    vendorRoots = {
      xterm: packageRoot('@xterm/xterm'),
      'xterm-fit': packageRoot('@xterm/addon-fit'),
    };
    // noVNC (desktop viewer for Ubuntu PCs, ES modules). Optional: the rest of the UI works without it.
    try {
      vendorRoots.novnc = packageRoot('@novnc/novnc');
    } catch (_) {
      // not installed: fc://app/vendor/novnc/... answers 404
    }
  }
  return vendorRoots;
}

function registerSchemes(protocol) {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'fc', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

function setUiPermissions(session, mainContents) {
  // The boot window and the embedded desktop viewer share the main window's session.
  function allowed(wc, permission, details) {
    if (!wc || wc.isDestroyed() || details?.isMainFrame !== true) return false;
    const url = wc.getURL();
    if (details.requestingUrl !== url) return false;
    const page = url.split(/[?#]/, 1)[0];
    if (permission === 'clipboard-sanitized-write') return page === 'fc://app/index.html' || page === 'fc://app/boot.html';
    return permission === 'fullscreen' && page === 'fc://app/index.html' && wc === mainContents?.();
  }
  session.setPermissionCheckHandler((wc, permission, origin, details) =>
    (origin === 'fc://app' || origin === 'fc://app/') && allowed(wc, permission, details));
  session.setPermissionRequestHandler((wc, permission, cb, details) => cb(allowed(wc, permission, details)));
}

function resolveRequest(urlString) {
  const url = new URL(urlString);
  if (url.host !== 'app') return null;
  let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
  let base = UI_ROOT;
  const vendor = rel.match(/^vendor\/([^/]+)\/(.+)$/);
  if (vendor) {
    base = getVendorRoots()[vendor[1]];
    rel = vendor[2];
    if (!base) return null;
  }
  const file = path.resolve(base, rel);
  if (file !== base && !file.startsWith(base + path.sep)) return null;
  return file;
}

function handleProtocol(protocol, net) {
  protocol.handle('fc', (request) => {
    const file = resolveRequest(request.url);
    if (!file) return new Response('not found', { status: 404 });
    // The installed app: only files exactly as shipped (or as a signed hotfix has them) reach a window
    // (app/guard/guard.js). The bytes that were checked are the ones sent.
    const guard = globalThis.__fcGuard;
    if (guard) {
      let bytes;
      try {
        bytes = fs.readFileSync(file);
      } catch {
        return new Response('not found', { status: 404 });
      }
      if (!guard.verify(file, bytes)) return new Response('not found', { status: 404 });
      return new Response(bytes, { headers: { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' } });
    }
    return net.fetch(pathToFileURL(file).toString());
  });
}

module.exports = { registerSchemes, handleProtocol, setUiPermissions, resolveRequest, UI_ROOT };
