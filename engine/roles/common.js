'use strict';
// Small helpers shared by the host and renter roles.
const { secureConnect, readStatus } = require('../net/secure-channel');

const ENDED = new Set(['ended', 'out_of_credit', 'denied', 'requested']); // not running (yet or any more)

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

// "Share a part" shares from older versions (removed in V0.0.1.7) and the hub kind each one runs as.
const PART_KINDS = { ram: 'minipc', cpu: 'minipc', gpu: 'gpu', storage: 'storage' };

// Which share a hosted rental uses: 'pc' (the whole PC) or a part, found from the offer it was rented from.
function shareOfRental(h, offers = []) {
  const o = offers.find((x) => x.id === h.offer_id);
  if (o) return o.share_as || 'pc';
  return h.purpose === 'ram' || h.purpose === 'cpu' ? h.purpose : 'pc';
}

// Hub spec (snake_case) -> UI spec (camelCase)
function uiSpec(s = {}) {
  const out = {};
  if (s.cores != null) out.cores = Number(s.cores);
  if (s.ram_gb != null) out.ramGb = Number(s.ram_gb);
  if (s.disk_gb != null) out.diskGb = Number(s.disk_gb);
  if (s.gb != null) out.gb = Number(s.gb);
  return out;
}

// Turns low-level network errors into words a kid can follow.
function friendly(err) {
  const msg = String(err?.message || err || 'Something went wrong');
  if (/ECONNREFUSED|ECONNRESET|EPIPE|connection closed|socket hang up/i.test(msg)) return 'The host is not reachable right now. Trying again…';
  if (/timed out|did not answer|ETIMEDOUT|TTL expired|host unreachable/i.test(msg)) return 'The host is taking a while to answer. Trying again…';
  if (/wrong computer|identity check/i.test(msg)) return 'Safety check failed: that is not the right host.';
  return msg;
}

// What a renter sees when the only way to a host (no Tor address yet) can't be used.
const P2P_BLOCKED = "Can't reach this PC right now: the fast direct line didn't connect (a router can block it), "
  + "and the host's backup way (Tor) is still starting. Try again in a minute, or rent another PC.";
const P2P_PRIVATE = 'This PC uses the fast direct connection. To reach it, turn off Private mode in Settings '
  + '(the host can then see your IP address).';
const VIA_TOR_NOTE = 'A router blocks the fast direct line to this PC, so FastCompute goes through Tor instead. '
  + 'It works, just a little slower.';

// Opens an encrypted tunnel to another FastCompute computer (contact = { address, pubkey } from the hub)
// and waits for its "ok". Resolves to the encrypted stream. The ways, in order (net/relay.js):
//   1. the direct line, when both PCs have Private mode off (the host publishes p2p: 1): fastest, IPs are seen;
//   2. the private relay, when the host can answer through it (relay: 1): fast, no IP is shown;
//   3. Tor, when the host has an onion address (always with Private mode on; with it off as the backup way, so a router
//      that blocks the direct line doesn't stop the rental), or 127.0.0.1 in tests on one PC.
async function openTunnel(engine, contact, purpose, statusTimeoutMs = 120000) {
  if (!contact?.address || !contact?.pubkey) throw new Error('The host is not online yet.');
  const a = contact.address;
  let socket = null;
  let directFailed = false;
  if (engine.relay?.wantsP2p(purpose, contact)) {
    try {
      socket = await engine.relay.connect({ rental: purpose.rental, peer: contact.pubkey, mode: 'p2p' });
    } catch (e) {
      directFailed = true;
      engine.log(`direct line: ${e.message}${a.onion ? '; using Tor instead' : ''}`);
    }
  } else if (a.p2p === 1 && purpose?.rental && engine.relay?.p2pFailed?.(purpose.rental, contact.pubkey)) {
    directFailed = true; // it failed a moment ago: go the backup way at once
  }
  if (!socket && engine.relay?.wants(purpose, contact)) {
    try {
      socket = await engine.relay.connect({ rental: purpose.rental, peer: contact.pubkey });
    } catch (e) {
      engine.log(`relay: ${e.message}; using ${a.onion ? 'Tor' : 'the next way'} instead`);
    }
  }
  if (!socket) {
    if (!a.onion && !a.tcp) {
      // A host with Private mode off and no Tor address yet: only the direct line (or the relay) reaches it.
      if (a.p2p === 1 && engine.profile?.settings?.privateMode) throw new Error(P2P_PRIVATE);
      if (a.p2p === 1) throw new Error(P2P_BLOCKED);
      throw new Error('The host is not online yet.');
    }
    if (a.onion) await engine.torForConnecting();
    socket = await engine.transport.connect(a);
  }
  socket.on('error', () => {});
  let stream;
  try {
    stream = await secureConnect(socket, {
      identity: { publicKey: engine.identity.device.public, privateKey: engine.identity.devicePrivateKey },
      expectedPeer: contact.pubkey,
      purpose,
      timeoutMs: 120000,
    });
  } catch (e) {
    socket.destroy();
    throw e;
  }
  stream.on('error', (e) => engine.log(`tunnel: ${e.message}`));
  let status;
  try {
    status = await readStatus(stream, statusTimeoutMs);
  } catch (e) {
    stream.destroy();
    throw e;
  }
  if (!status.ok) {
    stream.destroy();
    const err = new Error(status.message || 'The host said no.');
    err.retry = !!status.retry;
    throw err;
  }
  stream.status = status; // what the host said with its "ok" (e.g. framed: 1 for the boot screen)
  const via = socket.remoteAddress;
  stream.via = via === 'relay' ? 'relay' : via === 'p2p' ? 'direct' : a.onion ? 'tor' : 'tcp';
  // Once per host per run: tell the renter the rental works even though a router blocks the direct line.
  if (directFailed && stream.via === 'tor') {
    engine.viaTorNoted = engine.viaTorNoted || new Set();
    if (!engine.viaTorNoted.has(contact.pubkey)) {
      engine.viaTorNoted.add(contact.pubkey);
      engine.toast?.('info', VIA_TOR_NOTE);
    }
  }
  // Once per host per run: which lock and which way this tunnel has (the quantum-safe lock needs FastCompute V0.0.2.0
  // on both PCs).
  engine.tunnelLocks = engine.tunnelLocks || new Map();
  const how = `${stream.pq ? 'quantum-safe (X25519 + ML-KEM-768)' : 'X25519 (the host has an older FastCompute)'}, via ${stream.via}`;
  if (engine.tunnelLocks.get(contact.pubkey) !== how) {
    engine.tunnelLocks.set(contact.pubkey, how);
    engine.log(`tunnel lock: ${how}`);
  }
  return stream;
}

module.exports = { ENDED, PART_KINDS, shareOfRental, round2, uiSpec, friendly, openTunnel };
