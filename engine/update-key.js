'use strict';
// Public half of the key that signs every release's latest.json. The updater only trusts a latest.json whose
// signature (ECDSA P-256, SHA-256, DER, base64 in latest.json.sig) checks out with this key.
const UPDATE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEhZNRXe8bPBPovaCV37RXjBIs622p',
  '1G49MAOdRLacjLwgCPvhWdzJc0SU0RRFLZmBR10xH37iGA8hFnfAlNwEEw==',
  '-----END PUBLIC KEY-----',
  '',
].join('\n');

const DEFAULT_REPO = 'Ishaanplaysz/FastCompute';

module.exports = { UPDATE_PUBLIC_KEY_PEM, DEFAULT_REPO };
