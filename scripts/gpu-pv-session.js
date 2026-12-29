'use strict';
// One dedicated pair of local app engines. Only the trusted launcher can provide
// a guest stream. No command, disk, endpoint or guest key comes from app IPC.
const crypto = require('node:crypto');
const tls = require('node:tls');
const { once } = require('node:events');
const { isDeepStrictEqual: same } = require('node:util');
const { createWebSocketStream } = require('ws');
const { sendStatus } = require('../engine/net/secure-channel');
const { newId } = require('../engine/util');
const { localGraphicsPeer, GPU_PV, GRAPHICS_UNAVAILABLE } = require('../engine/roles/common');

const CIPHER = 'ECDHE-PSK-CHACHA20-POLY1305';
const IDENTITY = 'FastCompute-GPU-PV-v5';
const DESKTOP_IDENTITY = 'FastCompute-GPU-PV-v6';
const PROOF = 'FCPV6:d3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5';
const GREETING = Buffer.from('RFB 003.008\n');
const SPEC = Object.freeze({ cores: 2, ram_gb: 4, disk_gb: 16 });
const FREE = Object.freeze({ cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });

function requireLease(ok) {
  if (!ok) throw new Error(GRAPHICS_UNAVAILABLE);
}

function offline(offer) {
  return offer?.kind === 'minipc' && offer.share_as === 'pc' && offer.friend_only === true
    && offer.internet === false && !offer.require_approval && offer.accept_cash_hours === false
    && same(offer.prices, FREE);
}

// Consume only the authenticated proof. The same TLS record can already
// contain the RFB greeting or the first bytes from the Server terminal.
async function desktopProof(guest, signal, selection) {
  const abort = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const server = selection?.desktop === 'server';
  const display = server ? 'egl-arc:server-pty' : selection?.desktop === 'gnome'
    ? 'motion-3:wayland-arc:gnome-1280x720' : 'motion-3:glxinfo-arc:xfce-1280x720';
  const resources = selection
    ? `:storage-${selection.diskGb}:cores-${selection.cores}:ram-${selection.ramGb}:root-${selection.rootSha256}` : '';
  const proof = Buffer.from(`${PROOF}:${display}${resources}:until-stop\n`);
  // Compare as data arrives: a shorter legacy proof must not stall waiting
  // for a viewer that cannot start until this check succeeds.
  for (const expected of server ? [proof] : [proof, GREETING]) {
    let offset = 0;
    let bytes;
    while (offset < expected.length) {
      abort.throwIfAborted();
      bytes = guest.read(Math.min(expected.length - offset, guest.readableLength || 1));
      if (bytes) {
        if (!bytes.equals(expected.subarray(offset, offset + bytes.length))) {
          throw new Error('Ubuntu did not confirm the Intel Arc calculation, renderer and selected PC resources.');
        }
        offset += bytes.length;
        continue;
      }
      if (guest.destroyed || guest.readableEnded) throw new Error('The GPU PC closed before it was ready.');
      await once(guest, 'readable', { signal: abort });
    }
    if (expected === GREETING) guest.unshift(Buffer.from(GREETING));
  }
}

class GpuPvLease {
  constructor(host, renter, connectGuest, { desktop = false, selection } = {}) {
    this.host = host;
    this.renter = renter;
    this.connectGuest = connectGuest;
    this.desktop = desktop;
    requireLease(!selection || (desktop && ['xfce', 'gnome', 'server'].includes(selection.desktop)));
    this.selection = selection;
    this.edition = selection?.desktop === 'server' ? 'server' : 'desktop';
    this.spec = selection ? Object.freeze({ cores: selection.cores, ram_gb: selection.ramGb, disk_gb: selection.diskGb }) : SPEC;
    this.owner = host.engine.identity;
    this.friend = renter.engine.identity;
    this.url = host.engine.hub.url;
    this.lifetime = new AbortController();
    this.streams = new Set();
    requireLease(!host.gpuPv && !renter.gpuPv && !host.graphicsBusy() && !host.vms.size && !renter.sessions.size
      && typeof connectGuest === 'function' && tls.getCiphers().includes(CIPHER.toLowerCase())
      && host.engine.config.packaged === desktop && renter.engine.config.packaged === desktop);
    host.gpuPv = renter.gpuPv = this;
    if (!this.peers()) {
      host.gpuPv = renter.gpuPv = null;
      throw new Error(GRAPHICS_UNAVAILABLE);
    }
    for (const role of [host, renter]) {
      role.engine.hub.on('status', ready => { if (!ready) this.cut('hub disconnected'); });
    }
  }

  peers() {
    const owner = this.host.engine, friend = this.renter.engine;
    return !this.closed && this.host.started && this.renter.started && owner.hub.ready && friend.hub.ready
      && owner.hub.url === this.url && friend.hub.url === this.url
      && owner.identity === this.owner && friend.identity === this.friend
      && localGraphicsPeer(owner, this.friend.device.public, GPU_PV) && localGraphicsPeer(friend, this.owner.device.public, GPU_PV);
  }

  canBook(id) {
    const offers = this.host.engine.sync?.offers;
    const offer = offers?.[0];
    return !this.reserved && this.peers() && !this.host.hosting.length && !this.renter.renting.length
      && offers?.length === 1 && offline(offer) && offer.id === id && offer.active === true
      && this.host.sharing.minipc.enabled && this.host.sharing.minipc.shareMode === 'friend'
      && !this.host.kindOn('gpu') && !this.host.gpu?.busy && !this.host.extraAdapters.size;
  }

  reserve(listing, spec) {
    requireLease(this.canBook(listing.offer_id) && offline(listing) && listing.host === this.owner.deviceAlias
      && same(spec, { ...this.spec, expected_friend_only: true, expected_approval: false }));
    this.reserved = true;
    this.offer = listing.offer_id;
  }

  bind(row, binding) {
    requireLease(this.reserved && !this.binding && this.peers() && binding.offer === this.offer
      && binding.host === this.owner.deviceAlias && row.epoch === 1 && same(row.spec, this.spec)
      && same(row.prices, FREE) && row.charged_micro === 0 && same(row.host?.address, this.host.address)
      && this.renter.graphicsRenterLease(row, binding, GPU_PV));
    this.binding = Object.freeze({ ...binding });
    this.purpose = Object.freeze({ kind: 'pv-view', rental: binding.pc, epoch: binding.epoch, graphics: this.binding,
      ...(this.selection ? { selection: this.selection } : {}) });
  }

  valid() {
    const { host, renter, binding } = this;
    const offers = host.engine.sync?.offers;
    const a = host.hosting[0], b = renter.renting[0];
    if (!binding || !this.peers() || host.hosting.length !== 1 || renter.renting.length !== 1
      || offers?.length !== 1 || !offline(offers[0]) || host.vms.size || renter.sessions.size
      || !same(a.spec, this.spec) || !same(b.spec, this.spec) || !same(a.prices, FREE) || !same(b.prices, FREE)
      || b.charged_micro !== 0 || a.earned_micro !== 0 || !same(a.main?.address, host.address)
      || !same(b.host?.address, host.address) || !host.graphicsHostLease(a, binding, GPU_PV)
      || !renter.graphicsRenterLease(b, binding, GPU_PV)) return false;
    const record = renter.vaultRecord(b);
    return record.os === 'ubuntu2604' && record.edition === this.edition && record.internetOff === true
      && same(record.graphics, binding) && !this.wire?.destroyed;
  }

  current() {
    return performance.now() < this.freshUntil && this.valid();
  }

  onSync() {
    if (this.freshUntil && !this.current()) this.cut('lease changed');
  }

  async refresh() {
    // A response started before the handshake must not authorize the new stream.
    while (this.refreshing) await this.refreshing;
    if (this.closed) return false;
    const roles = [this.host, this.renter];
    const previous = roles.map(role => role.engine.sync);
    const start = performance.now();
    this.refreshing = Promise.all(roles.map(role => role.engine.freshSync()));
    try {
      await this.refreshing;
      // Engine.syncOnce logs failed syncs and leaves its prior snapshot in place.
      if (roles.some((role, i) => role.engine.sync === previous[i]) || !this.valid()
        || performance.now() >= Math.min(this.freshUntil ?? Infinity, start + 5000)) {
        this.cut('lease expired');
        return false;
      }
      this.freshUntil = start + 5000;
      this.onRenew?.();
      return true;
    } catch (error) {
      this.cut('sync failed');
      throw error;
    } finally {
      this.refreshing = null;
    }
  }

  async start() {
    requireLease(this.binding && !this.starting && !this.closed);
    this.starting = true;
    try {
      requireLease(await this.refresh());
      this.timer = setInterval(() => {
        if (!this.current()) return this.cut('lease expired');
        if (!this.refreshing) this.refresh().catch(() => this.cut('sync failed'));
      }, 1000);
      this.secret = crypto.randomBytes(32);
      requireLease(this.secret.some(Boolean));
      this.wire = await this.connectGuest(this.secret, this.lifetime.signal);
      this.watch(this.wire);
      requireLease(await this.refresh());
      // The guest waits only a few seconds for ClientHello. Authenticate now, not
      // when the renter eventually clicks Open desktop.
      if (this.desktop) await this.authenticate(this.binding.pc);
      requireLease(this.current());
      this.ready = true;
      this.renter.emit('changed');
    } catch (error) {
      this.cut('guest unavailable');
      throw error;
    }
  }

  async authorize(peer, purpose) {
    if (!this.wire || this.claimed || peer !== this.binding.renterKey || !same(purpose, this.purpose)
      || !this.current() || !await this.refresh()) return 'graphics unavailable';
    return this.host.findRental(this.binding.pc);
  }

  async serve(stream, rental, purpose) {
    // Claim only after secureAccept has proved the peer key, and only once.
    if (!this.wire || this.claimed || !this.current() || rental?.rental_id !== this.binding.pc
      || stream.peer !== this.binding.renterKey || !same(purpose, this.purpose)) {
      stream.destroy();
      return;
    }
    this.claimed = true;
    this.watch(stream);
    if (!await this.refresh() || stream.destroyed) return this.cut('stale tunnel');
    sendStatus(stream, { ok: true, graphics: this.binding });
    stream.pipe(this.wire);
    this.wire.pipe(stream);
  }

  async authenticate(rentalId) {
    const stream = await this.renter.openTunnel(this.renter.renting[0], this.purpose, 8000);
    this.watch(stream);
    requireLease(this.current() && stream.via === 'tcp' && stream.peer === this.binding.hostKey
      && same(stream.status, { ok: true, graphics: this.binding }));
    const guest = this.guest = tls.connect({
      socket: stream, ciphers: CIPHER, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
      secureOptions: crypto.constants.SSL_OP_NO_TICKET | crypto.constants.SSL_OP_NO_RENEGOTIATION,
      pskCallback: () => ({ identity: this.desktop ? DESKTOP_IDENTITY : IDENTITY, psk: this.secret }),
      rejectUnauthorized: true,
      checkServerIdentity: (_, cert) => Object.keys(cert).length ? new Error('Expected a PSK-only guest.') : undefined,
    });
    this.watch(guest);
    await once(guest, 'secureConnect', { signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]) });
    this.secret.fill(0);
    requireLease(guest.authorized && guest.getCipher().name === CIPHER && guest.getProtocol() === 'TLSv1.2');
    if (this.desktop) await desktopProof(guest, this.lifetime.signal, this.selection);
    requireLease(await this.refresh());
    await this.renter.engine.hub.rpc('rental_ready', { p_rental: rentalId, p_epoch: this.binding.epoch });
    requireLease(await this.refresh() && this.host.hosting[0].renter_ready === true);
  }

  async open(rentalId) {
    requireLease(this.ready && !this.opening && rentalId === this.binding.pc && this.current());
    this.opening = true;
    try {
      if (!this.desktop) await this.authenticate(rentalId);
      else requireLease(this.guest?.authorized && await this.refresh());
      const d = await this.renter.desktopListener(rentalId, () => this.current());
      requireLease(this.current());
      const url = `ws://127.0.0.1:${d.port}/${d.token}`;
      if (this.edition === 'server') return { url, graphics: GPU_PV, terminal: true };
      d.desktopId = newId(12);
      return { url, desktopId: d.desktopId,
        graphics: GPU_PV, width: this.desktop ? 1280 : 320, height: this.desktop ? 720 : 200, fixedPixels: true, fastInput: true };
    } catch (error) {
      this.cut('viewer unavailable');
      throw error;
    }
  }

  pipe(id, ws) {
    ws.on('error', () => ws.terminate());
    if (this.viewer || !this.guest?.authorized || id !== this.binding.pc || !this.current()) return ws.terminate();
    this.viewer = ws;
    const viewer = createWebSocketStream(ws);
    this.watch(viewer);
    viewer.pipe(this.guest);
    this.guest.pipe(viewer);
  }

  watch(stream) {
    if (this.closed || stream.destroyed) {
      stream.destroy();
      throw new Error(GRAPHICS_UNAVAILABLE);
    }
    this.streams.add(stream);
    const lost = () => this.cut('disconnected');
    stream.on('error', lost);
    stream.once('close', lost);
    stream.once('end', lost);
  }

  cut(reason) {
    if (this.closed) return;
    this.closed = reason;
    this.ready = false;
    clearInterval(this.timer);
    this.onRenew = null;
    this.lifetime.abort();
    this.secret?.fill(0);
    for (const stream of this.streams) stream.destroy();
    if (this.binding) this.renter.closeDesktop({ rentalId: this.binding.pc });
    this.renter.emit('changed');
  }
}

module.exports = { GpuPvLease, CIPHER, IDENTITY, DESKTOP_IDENTITY, SPEC };
