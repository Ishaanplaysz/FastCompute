'use strict';
// What rented storage is for. People pick it before they rent the storage, and it is saved as `use`:
//   'files'  "Keep my own files here": My safe files keeps its locked files there.
//   'os'     "Give my rented PC more space": one more locked disk inside a rented PC on the same host PC (~/extra-space).

// When this is false, the renter sees "Coming soon" (state.extraSpace).
const EXTRA_SPACE = true;

function storageUse(use, on) {
  if (use === undefined || use === null || use === 'files') return 'files';
  if (use !== 'os') throw new Error('Pick what this storage is for.');
  if (!on) throw new Error('More space for your rented PC is coming soon.');
  return 'os';
}

module.exports = { EXTRA_SPACE, storageUse };
