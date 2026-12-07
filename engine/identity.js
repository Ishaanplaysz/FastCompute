'use strict';
// Keys for one signed-in account on this computer:
//  * device key (Ed25519): proves "I am device X" in tunnels; its public half is registered with the hub
//  * renter SSH key: logs into mini-PCs I rent
//  * fcnet SSH key: lets this computer (as a host) open the guest's internet pipe in mini-PCs it runs
const crypto = require('node:crypto');
const { utils: sshUtils } = require('ssh2');

// An OpenSSH Ed25519 public key: "ssh-ed25519 <68 base64 characters> comment".
const SSH_ED25519_PUBLIC = /^ssh-ed25519 [A-Za-z0-9+/]{68}(?: [ -~]{0,100})?$/;

function isGoodSshKey(k) {
  return !!k && typeof k.private === 'string' && SSH_ED25519_PUBLIC.test(String(k.public));
}

// ssh2 drops the first byte of an Ed25519 public key when that byte is 0 (1 key in 256). Such a key works nowhere
// (hosts refuse it with "That is not a valid key."), so it is thrown away and made again.
function newSshKey(comment) {
  for (;;) {
    const k = sshUtils.generateKeyPairSync('ed25519', { comment });
    if (isGoodSshKey(k)) return { private: k.private, public: k.public };
  }
}

function newDeviceKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    public: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
    private: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
}

// Raw 32-byte Ed25519 public key (base64) -> KeyObject
function devicePublicKey(b64) {
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 32) throw new Error('bad device public key');
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

function loadIdentity(profile, userId) {
  const name = `identity-${userId}`;
  let id = profile.readSecret(name);
  if (!id) {
    id = {
      device: newDeviceKey(),
      renterSsh: newSshKey('fastcompute-renter'),
      fcnetSsh: newSshKey('fastcompute-host'),
      deviceId: null,
      deviceAlias: null,
    };
    profile.writeSecret(name, id);
  }
  let repaired = false;
  for (const [key, comment] of [['renterSsh', 'fastcompute-renter'], ['fcnetSsh', 'fastcompute-host']]) {
    if (!isGoodSshKey(id[key])) {
      id[key] = newSshKey(comment); // a broken key from before the fix in newSshKey
      repaired = true;
    }
  }
  if (repaired) profile.writeSecret(name, id);
  return {
    ...id,
    devicePrivateKey: crypto.createPrivateKey(id.device.private),
    save(patch) {
      Object.assign(id, patch);
      Object.assign(this, patch);
      profile.writeSecret(name, id);
    },
  };
}

module.exports = { loadIdentity, devicePublicKey, newDeviceKey, newSshKey, isGoodSshKey, SSH_ED25519_PUBLIC };
