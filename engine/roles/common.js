'use strict';
// Small helpers shared by the host and renter roles.
const { isDeepStrictEqual } = require('node:util');
const { secureConnect, readStatus } = require('../net/secure-channel');
const { BLENDER_BACKENDS } = require('../gpu/protocol');
const { oneLine } = require('../util');

const ENDED = new Set(['ended', 'out_of_credit', 'denied', 'requested']); // not running (yet or any more)

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

// A local test hub can also be on another PC. These experiments are loopback-only.
function localGpuPreview({ config, hub }, option) {
  return config?.[option] === true && config.packaged === false && hub?.mode === 'local'
    && ['127.0.0.1', 'localhost', '[::1]'].includes(URL.parse(hub.url)?.hostname);
}

const GPU_PV = 'hyperv-gpu-pv';
const VENUS_LAB = 'venus-lab';
const HCS_GPU = 'hcs-gpu-v1'; // the host's own graphics card inside a PC that Windows itself runs (engine/vm/hcs-pc.js)
const GPU_PV_UNAVAILABLE = 'This PC does not offer a graphics card inside it. Nothing was rented or charged.';

// Standalone job commands predate the mode field. A PC with a GPU always needs an explicit choice.
function requireRemoteJobs({ graphics, graphicsRentalId }, withPc = false) {
  const mode = graphics === undefined ? (withPc ? GPU_PV : 'jobs') : graphics;
  if (graphicsRentalId !== undefined || mode !== 'jobs') throw new Error(GPU_PV_UNAVAILABLE);
  return mode;
}

function guestGraphicsPreview(engine, peer, backend) {
  // A Windows feature check, a job offer and the old untyped preview are not GPU-PV leases.
  return (backend === VENUS_LAB || backend === HCS_GPU) && localGraphicsPeer(engine, peer, backend);
}

// Who can rent a PC with the graphics card in it. friends: one friend, for free. everyone: anyone, who also pays for
// the card (a GPU rental that belongs to that PC, the hub's card_pc). Everyone needs the owner's own yes (cardForAll) and a
// PC that passes strangerSafety(). A hotfix with everyone: false switches it off for all (engine.gpuPcRules, not a setting).
const GPU_PCS = Object.freeze({ friends: true, everyone: true });
// The Ubuntu Desktops that can have the card in them, in the order a host makes them (engine/vm/gpu-image.js).
const GPU_PC_SYSTEMS = Object.freeze(['ubuntu2604', 'ubuntu2610']);
// (the older previews know only Ubuntu 26.04)
const canHaveCard = (os, backend) => (backend === HCS_GPU ? GPU_PC_SYSTEMS : ['ubuntu2604']).includes(os);

// The other PC has a real key that isn't this PC's own. Whose it is comes from the hub: a friend-only offer, or the
// card's own rental.
function gpuPcPeer(engine, peer) {
  const rules = engine.gpuPcRules || GPU_PCS;
  return (rules.friends || rules.everyone) && typeof peer === 'string' && !!peer
    && !!engine.identity?.device?.public && peer !== engine.identity.device.public;
}

function localGraphicsPeer(engine, peer, backend = VENUS_LAB) {
  if (backend === HCS_GPU) return gpuPcPeer(engine, peer);
  // A packaged pair needs an actual desktop lease, not a flag in config.json.
  const desktop = backend === GPU_PV && engine.config?.packaged === true && engine.hub?.mode === 'local'
    && (engine.hostRole?.gpuPv?.desktop === true || engine.renterRole?.gpuPv?.desktop === true);
  return (desktop || localGpuPreview(engine, 'guestGraphics')) && engine.config.loopbackOnly === true
    && !engine.config.fakeVm && engine.config.transport === 'tcp'
    && engine.transportMode === 'tcp' && engine.transport?.bindHost === '127.0.0.1'
    && engine.transport.publicHost === '127.0.0.1' && engine.transport.allowTcp === true
    && URL.parse(engine.hub.url)?.hostname === '127.0.0.1'
    && typeof peer === 'string' && !!peer && peer === engine.config.guestGraphicsPeer
    && !!engine.identity?.device?.public && peer !== engine.identity.device.public;
}

const GRAPHICS_UNAVAILABLE = 'The offline graphics preview needs a trusted, free friend PC with GPU job sharing off.';
const GPU_PC_UNAVAILABLE = "This PC can't give you its graphics card right now.";
const GPU_PC_BUSY = "This PC's graphics card is in use right now.";
const GPU_PC_NO_CARD = 'This PC could not attach its graphics card, so your PC did not start.';
const GPU_PC_ENDED = 'This PC could not give you its graphics card, so your PC was stopped. It cost nothing.';
const GPU_PC_HUNG = "The rented PC made the graphics card stop answering too many times. FastCompute turned the rented PC off, so the host's computer stays safe.";
// engine/roles/drive-guard.js: the first two are for the host, the others for the renter.
const DRIVE_LOW = 'Your PC is almost full, so nobody new can rent it right now. Delete some big files to make room.';
const DRIVE_ENDED_HOST = 'Your PC was almost full, so FastCompute turned off a rented PC to keep your PC safe. Delete some big files to make room.';
const DRIVE_ENDED = "The host's PC is almost full, so your rented PC had to stop. You pay nothing for it now.";
const DRIVE_WAIT = "The host's PC is almost full, so your PC can't start yet. FastCompute keeps trying. You can also pick another PC.";
const graphicsUnavailable = (backend) => (backend === HCS_GPU ? GPU_PC_UNAVAILABLE : GRAPHICS_UNAVAILABLE);

function freePcRates(prices) {
  return prices?.cpu_core_h === 0 && prices.ram_gb_h === 0 && prices.disk_gb_day === 0;
}

// The renter knows the offer from checkout; only the host gets offer_id on every sync.
// The old { id, epoch } GPU booking is never a PC opt-in, even if it is still on disk.
// everyone: a stranger's PC. It has the offer's price instead of 0 and keeps the card until its notice is over; the
// caller checks the card's own rental.
function graphicsLease(pc, binding, host, renterKey, offer, expectedBackend = VENUS_LAB, pvEdition, everyone = false) {
  const a = host?.address;
  const edition = expectedBackend === GPU_PV && pvEdition === 'server' ? 'server' : 'desktop';
  return (expectedBackend === VENUS_LAB || expectedBackend === GPU_PV || expectedBackend === HCS_GPU)
    && pc?.kind === 'minipc' && pc.purpose === 'minipc' && pc.edition === edition && pc.spec?.ram_gb >= 4
    && ['starting', 'active'].includes(pc.state) && (everyone || !pc.quit_at) && !pc.ended_at && (!pc.stop_at || Date.parse(pc.stop_at) > Date.now())
    && pc.pay_with === 'platform' && (everyone || freePcRates(pc.prices))
    && pc.backup === false && !pc.standby && !pc.has_standby && !pc.backup_charging
    && Number.isSafeInteger(pc.epoch) && pc.epoch > 0 && typeof pc.rental_id === 'string' && !!pc.rental_id
    && typeof offer === 'string' && !!offer && host?.online === true && !!host.alias
    // The two older trials stay on one PC. A friend's PC can be anywhere: the encrypted channel checks both keys.
    && (expectedBackend === HCS_GPU ? !!(a?.onion || a?.p2p || a?.relay || a?.tcp)
      : !a?.onion && !a?.p2p && !a?.relay && typeof a?.tcp === 'string' && /^127\.0\.0\.1:\d{1,5}$/.test(a.tcp))
    && isDeepStrictEqual(binding, {
      backend: expectedBackend, pc: pc.rental_id, epoch: pc.epoch, offer, host: host.alias, hostKey: host.pubkey, renterKey,
    });
}

function blenderPreview(engine) {
  return Number(engine.hubInfo?.hub) >= 16 && localGpuPreview(engine, 'blenderPreview');
}

function farmPreview(engine) {
  return blenderPreview(engine) && localGpuPreview(engine, 'multiGpu');
}

function adapterPreview(engine) {
  return Number(engine.hubInfo?.hub) >= 16 && localGpuPreview(engine, 'multiAdapter');
}

function blenderBackend(engine, card) {
  return card?.kind === 'gpu' && !card.extra_gpu && blenderPreview(engine) && BLENDER_BACKENDS.includes(card.blender) ? card.blender : null;
}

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
  if (/ECONNREFUSED|ECONNRESET|EPIPE|connection (closed|lost)|socket hang up/i.test(msg)) return 'The host is not reachable right now. Trying again…';
  if (/timed out|did not answer|ETIMEDOUT|TTL expired|host unreachable/i.test(msg)) return 'The host is taking a while to answer. Trying again…';
  if (/wrong computer|identity check/i.test(msg)) return 'Safety check failed: that is not the right host.';
  return oneLine(msg);
}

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
  GRAPHICS_UNAVAILABLE,
  GPU_PC_UNAVAILABLE,
  GPU_PC_BUSY,
  GPU_PC_NO_CARD,
  GPU_PC_HUNG,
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
  // engine/roles/drive-guard.js
  DRIVE_ENDED,
  DRIVE_WAIT,
  // engine/roles/host-space.js
  'This PC can not add extra space right now.',
  'This PC has no room for that much extra space. Pick less.',
  'A PC with a graphics card can not have extra space yet.',
  'This PC does not know that storage yet. Try again in a moment.',
  'That storage can not be extra space for this PC.',
  'There are files in that storage, so it can not be extra space.',
  'This PC has extra space already.',
  'This PC could not make the extra space. You get your money back.',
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
  'graphics unavailable': GRAPHICS_UNAVAILABLE,
  'graphics card unavailable': GPU_PC_UNAVAILABLE,
  'unknown request': 'This host has an older FastCompute.',
  'unknown rental': "The host doesn't know this rental yet.",
  'not your rental': 'This rental is not yours.',
  'this computer is only the backup for that rental': 'This PC is only the backup for this rental.',
  'the host has not said yes yet': 'The host has not said yes yet.',
  'the renter has not said yes to the new price yet': 'You have not said yes to the new price yet. You can do that on the Rented page.',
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
  if (engine.config?.loopbackOnly && (a.onion || typeof a.tcp !== 'string' || !/^127\.0\.0\.1:\d+$/.test(a.tcp))) {
    throw new Error('Private test builds can only connect to a host on this PC.');
  }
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
  localGpuPreview, localGraphicsPeer, guestGraphicsPreview, freePcRates, graphicsLease, requireRemoteJobs, GRAPHICS_UNAVAILABLE, GPU_PV, GPU_PV_UNAVAILABLE, VENUS_LAB,
  HCS_GPU, GPU_PCS, GPU_PC_SYSTEMS, canHaveCard, gpuPcPeer, GPU_PC_UNAVAILABLE, GPU_PC_BUSY, GPU_PC_NO_CARD, GPU_PC_ENDED, GPU_PC_HUNG, graphicsUnavailable,
  blenderPreview, blenderBackend, farmPreview, adapterPreview,
  DRIVE_LOW, DRIVE_ENDED, DRIVE_ENDED_HOST, DRIVE_WAIT,
};
