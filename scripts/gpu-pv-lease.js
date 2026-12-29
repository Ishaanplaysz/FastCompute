'use strict';
// Unpackaged v5 lab only. Its simulated accounts and automated viewer are never shipped.
const { startHub } = require('../hub-local/server');
const { LocalPair, check } = require('./gpu-pv-pair');
const { CIPHER, IDENTITY } = require('./gpu-pv-session');
const legal = require('../engine/legal').load();

class Trial extends LocalPair {
  constructor(hub) {
    super(hub, { acceptTerms: { version: legal.termsVersion, ageGroup: 'adult' },
      agreeHost: legal.hostVersion, agreeRules: legal.rulesVersion });
  }

  async book() {
    await this.rent();
    return this.friend.call('desktop.open', { rentalId: this.rentalId });
  }

  async end() {
    const { lease, rentalId } = this;
    check(lease.current() && lease.viewer?.readyState === 1 && !this.ending, 'Lost the viewer before rental end.');
    this.ending = true;
    await this.friend.call('rental.end', { rentalId });
    await Promise.all(this.engines.map(engine => engine.freshSync()));
    check(lease.closed && lease.wire.destroyed && !lease.renter.desktops.size && !lease.renter.sessions.size
      && !lease.host.vms.size && lease.host.hosting[0]?.state === 'ended' && lease.renter.renting[0]?.state === 'ended',
    'The live lease did not revoke viewer access.');
    await this.verifyEnd();
    this.verified = true;
  }
}

async function exerciseLease(connectGuest, exerciseViewer) {
  const hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
  const trial = new Trial(hub);
  try {
    await trial.prepare(connectGuest);
    const screen = await trial.book();
    const digest = await exerciseViewer(screen, () => trial.end());
    check(trial.verified && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), 'Missing screen or revocation evidence.');
    return digest;
  } finally {
    try { await trial.close(); } finally { await hub.close(); }
  }
}

module.exports = { CIPHER, IDENTITY, Trial, exerciseLease };
