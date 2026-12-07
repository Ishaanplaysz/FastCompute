'use strict';
// Serves the UI at fc://app/<path> (from app/ui) and vendor files at fc://app/vendor/<pkg>/<path>.
// Used by the main process and by scripts/ui-preview.js.
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const UI_ROOT = path.join(__dirname, '..', 'ui');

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
    return net.fetch(pathToFileURL(file).toString());
  });
}

module.exports = { registerSchemes, handleProtocol, resolveRequest, UI_ROOT };
