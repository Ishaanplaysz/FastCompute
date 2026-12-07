'use strict';
// FastCompute's app version (shown as "V0.0.1.4"), from package.json. Versions compare part by part (0.0.1.10 > 0.0.1.9).
const APP_VERSION = String(require('../package.json').version);

// '0.0.1.4' or 'V0.0.1.4' -> [0, 0, 1, 4]; anything else -> null.
function versionParts(v) {
  const m = /^[vV]?(\d{1,5}(?:\.\d{1,5}){0,3})$/.exec(String(v ?? '').trim());
  return m ? m[1].split('.').map(Number) : null;
}

// -1 if a is older than b, 0 if the same, 1 if newer. Missing parts count as 0; unreadable versions as 0.
function compareVersions(a, b) {
  const x = versionParts(a) || [0];
  const y = versionParts(b) || [0];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

module.exports = { APP_VERSION, versionParts, compareVersions };
