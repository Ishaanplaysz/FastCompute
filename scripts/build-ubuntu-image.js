'use strict';
// Builds (or checks) the Ubuntu desktop image for "Build your PC" (engine/vm/ubuntu-image.js).
//   node scripts/dev.mjs node scripts/build-ubuntu-image.js
const { ensureUbuntuImage } = require('../engine/vm/ubuntu-image');

const t0 = Date.now();
ensureUbuntuImage({ log: (l) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${l}`) })
  .then((p) => {
    console.log(`DONE ${p}`);
    process.exit(0);
  })
  .catch((e) => {
    console.log(`FAILED ${e.message}`);
    process.exit(1);
  });
