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
  return oneLine(msg);
}

// One line of plain text (no control or direction characters), at most `max` characters: for the log and the screen.
const oneLine = (s, max = 300) => String(s).replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
  .replace(/ {2,}/g, ' ').trim().slice(0, max);

// A host is not trusted, so what it answers is shown in the app's own words: a known text (from host.js, this and
// older versions; tests/secure-channel.test.js checks host.js against this list) stays, anything else becomes one of
// these two. The host's own words only go to the log, so a bad host can't put its own message in front of the renter.
const HOST_SAID_NO = "The host's PC said no. Try another PC.";
const HOST_NOT_READY = "Still getting ready on the host's PC…"; // (it said "try again soon")
const HOST_TEXTS = new Set([
  // engine/roles/host.js serve() and switchToSmallLinux()
  'This PC is closing FastCompute. Try again in a moment.',
  'The mini-PC needs your key first.',
  'This mini-PC is being removed.',
  'Your mini-PC is still starting…',
  'Your mini-PC is not started yet.',
  'This host can only switch to the small Linux.',
  'Your mini-PC is not made yet. Try again in a moment.',
  'Ubuntu is already starting, so it can not switch now.',
  'Storage is not available on this host right now.',
  'The GPU is not available on this host right now.',
  // vmEntry()
  'That is not a valid key.',
  'This host does not know that kind of PC.',
  // what the mini-PC is doing (setVm(), and the systems the host gets ready)
  'Getting the mini-PC ready…',
  'Preparing mini-PCs (one time, a few minutes)…',
  'Starting the mini-PC…',
  'Starting the mini-PC from its backup…',
  'Restarting the mini-PC…',
  'Running',
  'The mini-PC keeps stopping.',
  'The mini-PC program on this PC stopped while starting. It tries again by itself, or pick another PC.',
  'This PC could not get Ubuntu ready. Use Alpine instead, or pick another PC.',
  'Mini-PCs need a 64-bit Intel or AMD processor. This PC can still rent computers and share storage.',
]);
// ...and the ones with numbers or an Ubuntu's name in them (nothing else can be in these).
const UBUNTU_WORDS = String.raw`(?:the Ubuntu(?: \d{2}\.\d{2})? desktop|Ubuntu \d{2}\.\d{2}(?: Server| Desktop)?)`;
const HOST_PATTERNS = [
  new RegExp(String.raw`^Getting ${UBUNTU_WORDS} ready \(one time(?:, \d{1,3}%)?\)…$`),
  new RegExp(String.raw`^Not enough free disk space for ${UBUNTU_WORDS} \(needs \d{1,4}(?:\.\d{1,3})? GB\)\.$`),
  /^The Ubuntu desktop needs at least \d{1,3} GB of RAM\.$/,
];

/** A host's answer (its "no", or what its mini-PC is doing) in the app's words. retry: it said "try again soon". */
function hostText(words, retry = false) {
  const t = typeof words === 'string' ? words : '';
  if (HOST_TEXTS.has(t) || HOST_PATTERNS.some((re) => re.test(t))) return t;
  // "Could not get ready: <why its setup failed>. FastCompute tries again by itself later.": without the why
  if (/^Could not get ready: [^]+\. FastCompute tries again by itself later\.$/.test(t)) return 'Could not get ready. FastCompute tries again by itself later.';
  return retry ? HOST_NOT_READY : HOST_SAID_NO;
}

// The host's "no" in the tunnel's first step (host.js authorize(); net/secure-channel.js "host refused: <why>").
const REFUSED = {
  'unknown request': 'This host has an older FastCompute.',
  'unknown rental': "The host doesn't know this rental yet.",
  'not your rental': 'This rental is not yours.',
  'this computer is only the backup for that rental': 'This PC is only the backup for this rental.',
  'the host has not said yes yet': 'The host has not said yes yet.',
  'this rental has ended': 'This rental has ended.',
  'wrong kind of rental': 'This host has a different kind of rental for you.',
  'this rental moved to another host': 'This rental moved to another PC.',
  // a backup host's "no" (host to host)
  'this computer is not the backup host for that rental': 'This PC is not the backup for this rental.',
  'only the main host can send backups': 'Only the main PC can send backups.',
  'this backup is out of date': 'This backup is out of date.',
};
const refusedText = (why) => (Object.prototype.hasOwnProperty.call(REFUSED, why) ? REFUSED[why] : null);

// "host refused: <why>" in the app's words; err.refusal: which "no" it was (e.g. 'unknown request': an older host).
function refusal(engine, e) {
  const m = /^host refused: ([^]*)$/.exec(String(e?.message || ''));
  if (!m) return e;
  const text = refusedText(m[1]);
  if (!text) engine.log(`the host said no: ${oneLine(m[1])}`);
  const err = new Error(text || HOST_SAID_NO);
  if (text) err.refusal = m[1];
  return err;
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
    throw refusal(engine, e);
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
    const err = new Error(hostText(status.message, !!status.retry));
    if (status.message && err.message !== status.message) engine.log(`the host said: ${oneLine(status.message)}`);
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

module.exports = {
  ENDED, PART_KINDS, shareOfRental, round2, uiSpec, friendly, openTunnel, oneLine, hostText, refusedText, HOST_SAID_NO, HOST_NOT_READY,
};
