'use strict';
// Disposable host and renter. Neither exposes a control server or uses the user's OS storage.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { GPU_PV } = require('../engine/roles/common');
const { GpuPvLease } = require('./gpu-pv-session');

function check(condition, message) {
  if (!condition) throw new Error(message);
}

class LocalPair {
  constructor(hub, { desktop = false, selection, protector, acceptTerms, agreeHost, agreeRules }) {
    this.hub = hub;
    this.desktop = desktop;
    this.selection = selection;
    this.protector = protector;
    this.acceptTerms = acceptTerms;
    this.agreeHost = agreeHost;
    this.agreeRules = agreeRules;
    this.engines = [];
  }

  async login(name) {
    const engine = new Engine({
      profileName: name, isolatedDisks: true,
      config: { root: this.root, hub: { mode: 'local', url: this.hub.url }, packaged: this.desktop, loopbackOnly: true,
        guestGraphics: !this.desktop, transport: 'tcp', updates: false, hotfix: false },
      bridge: { ...createStandaloneBridge(), protector: this.protector },
    });
    this.engines.push(engine);
    await engine.start();
    await engine.call('auth.signInDev', { name: crypto.randomBytes(16).toString('hex'),
      acceptTerms: this.acceptTerms });
    clearTimeout(engine.hostRole.prepTimer);
    await engine.call('settings.update', { publicName: name });
    await engine.freshSync();
    return engine;
  }

  async prepare(connectGuest) {
    check(!this.root && /^ws:\/\/127\.0\.0\.1:\d+$/.test(this.hub.url), 'The desktop needs a fresh local pair.');
    this.root = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-pv-app-'));
    const owner = this.owner = await this.login('ArcDesk');
    const friend = this.friend = await this.login('ArcPlayer');
    owner.config.guestGraphicsPeer = friend.identity.device.public;
    friend.config.guestGraphicsPeer = owner.identity.device.public;
    this.lease = new GpuPvLease(owner.hostRole, friend.renterRole, connectGuest, { desktop: this.desktop, selection: this.selection });
    check(await owner.hostRole.ensureListener(), 'No private listener.');
    await owner.freshSync();
    const { spec } = this.lease;
    const size = { cores: spec.cores, ramGb: spec.ram_gb, diskGb: spec.disk_gb };
    await owner.call('sharing.update', { kind: 'minipc', enabled: true, shareMode: 'friend', friendName: 'ArcPlayer',
      slots: 1, ...size, agreeHost: this.agreeHost });
    await owner.freshSync();
    const offers = await friend.call('market.list', { kind: 'minipc', need: size });
    check(offers.length === 1 && offers[0].free && offers[0].friendOnly && offers[0].internet === false,
      'Expected one free offline friend PC.');
    this.order = { offerId: offers[0].offerId, ...size, backup: false, os: 'ubuntu2604', edition: this.lease.edition,
      payWith: 'platform', graphics: GPU_PV, expectedFriendOnly: true, expectedApproval: false, agreeRules: this.agreeRules };
  }

  async rent() {
    const { rentalId } = await this.friend.call('rent.minipc', this.order);
    this.rentalId = rentalId;
    const { rentals } = await this.friend.call('app.getState');
    check(rentals.length === 1 && rentals[0].id === rentalId && rentals[0].state === 'active'
      && rentals[0].edition === this.lease.edition && rentals[0].spentCredits === 0 && !rentals[0].internet,
    'Expected an active, offline GPU-PV rental.');
    return rentals[0];
  }

  async verifyEnd() {
    const { rows } = await this.hub.db.query(`select id, state, charged_micro, kind,
      (select count(*) from ledger where rental_id is not null and delta_micro <> 0) as charges from rentals`);
    // Guest startup can fail after binding but before rent() gets the rental ID.
    const bound = this.lease?.binding?.pc;
    const id = this.rentalId ?? bound;
    if (id == null && rows.length === 0) return false;
    const [row] = rows;
    check(id && (bound == null || bound === id) && rows.length === 1 && row?.id === id && row.kind === 'minipc'
      && row.state === 'ended' && row.charged_micro === 0 && row.charges === 0,
    'Could not verify the end of the local PC and zero credit transfers.');
    const { state, charged_micro, charges } = row;
    return { id, state, charged_micro, charges };
  }

  async close(log) {
    this.lease?.cut('cleanup');
    this.ledger = undefined;
    try {
      const id = this.lease?.binding?.pc;
      if (id && !this.verified && this.friend.hub.ready) {
        await this.friend.freshSync();
        if (this.friend.renterRole.renting.some(r => r.rental_id === id && r.state !== 'ended')) {
          await this.friend.call('rental.end', { rentalId: id });
        }
      }
      // Keep the verified row even if stopping an engine or closing the hub later fails.
      if (this.desktop) this.ledger = await this.verifyEnd();
      return this.ledger;
    } finally {
      if (this.desktop) {
        const result = this.ledger ? 'rental ended, 0 credits charged (verified).'
          : this.ledger === false ? 'no booking.' : 'unverified.';
        try { log?.(`GPU-PV local ledger: ${result}`); } catch { /* Diagnostics must not interrupt teardown. */ }
      }
      try {
        await Promise.all(this.engines.map(engine => engine.stop()));
      } finally {
        if (this.root) await fs.rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
      }
    }
  }
}

module.exports = { LocalPair, check };
