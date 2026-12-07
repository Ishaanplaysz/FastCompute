'use strict';
// Builds (or verifies) the mini-PC base image.
//   node scripts/dev.mjs node scripts/build-base-image.js
const { ensureBaseImage, baseImageInfo } = require('../engine/vm/base-image');

const t0 = Date.now();
ensureBaseImage({
  log: (line) => console.log(line),
  onProgress: (pct, text) => console.log(`progress ${pct}% ${text}`),
}).then((file) => {
  const info = baseImageInfo() || {};
  console.log(`base image: ${file}`);
  console.log(`size: ${((info.size || 0) / 2 ** 20).toFixed(1)} MiB, sha256: ${info.sha256}, built: ${info.built} (${info.builtWith})`);
  console.log(`took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
