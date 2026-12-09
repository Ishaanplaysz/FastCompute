'use strict';
// Builds (or checks) an Ubuntu desktop image for "Build your PC" (engine/vm/ubuntu-image.js).
//   node scripts/dev.mjs node scripts/build-ubuntu-image.js [--os ubuntu|ubuntu26]
// (ubuntu = Ubuntu 24.04, ubuntu26 = the newest, Ubuntu 26.04)
const { ensureUbuntuImage } = require('../engine/vm/ubuntu-image');

const at = process.argv.indexOf('--os');
const os = at > 0 ? process.argv[at + 1] : 'ubuntu';
const t0 = Date.now();
ensureUbuntuImage({ os, log: (l) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${l}`) })
  .then((p) => {
    console.log(`DONE ${p}`);
    process.exit(0);
  })
  .catch((e) => {
    console.log(`FAILED ${e.message}`);
    process.exit(1);
  });
