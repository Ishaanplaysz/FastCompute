'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { utils: sshUtils } = require('ssh2');
const { newSshKey, loadIdentity, isGoodSshKey } = require('../engine/identity');

// What ssh2 makes when the Ed25519 public key starts with a 0 byte: the byte is dropped (50-byte blob, '=' padding).
const BROKEN = { private: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n', public: `ssh-ed25519 ${'A'.repeat(67)}= x` };

test('a broken key from ssh2 is never handed out', (t) => {
  const real = sshUtils.generateKeyPairSync;
  let calls = 0;
  sshUtils.generateKeyPairSync = (...args) => (++calls === 1 ? BROKEN : real(...args));
  t.after(() => { sshUtils.generateKeyPairSync = real; });
  const k = newSshKey('test');
  assert.equal(calls, 2);
  assert.ok(isGoodSshKey(k));
  assert.match(k.public, / test$/);
});

test('an identity saved with a broken key is repaired', () => {
  const secrets = new Map();
  const profile = { readSecret: (n) => secrets.get(n), writeSecret: (n, v) => secrets.set(n, JSON.parse(JSON.stringify(v))) };
  const first = loadIdentity(profile, 'u1');
  const good = first.fcnetSsh.public;
  secrets.set('identity-u1', { ...secrets.get('identity-u1'), renterSsh: BROKEN });
  const again = loadIdentity(profile, 'u1');
  assert.ok(isGoodSshKey(again.renterSsh));
  assert.notEqual(again.renterSsh.public, BROKEN.public);
  assert.equal(again.fcnetSsh.public, good, 'good keys are kept');
  assert.deepEqual(secrets.get('identity-u1').renterSsh, again.renterSsh, 'the repaired key is saved');
});
