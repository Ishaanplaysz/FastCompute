'use strict';
// The REAL Ubuntu Desktop for "Build your PC" (V0.0.2.1: the renter picks "Desktop or Server?"): GNOME with Ubuntu's own
// look, its apps and snaps, exactly as Ubuntu's installer puts it on a PC, installed unattended from the official
// desktop ISO that https://ubuntu.com/download offers. The owner chose (15 Dec 2026) Ubuntu 26.04 LTS and 26.10:
//   'ubuntu2604-desktop' (fc-ubuntu2604-desktop-v4) and 'ubuntu2610-desktop' (fc-ubuntu2610-desktop-v4).
// (The Servers and the light XFCE desktops are engine/vm/ubuntu-image.js; its systemById() maps ids to builders.)
// Both keep every mini-PC rule of the other images (engine/vm/ubuntu-image.js, base-image.js): the users fc and fcnet,
// the renter's encrypted data disk (fc-unlock, fc-lock), encrypted swap, fc-setpass, fc-seed-apply, fc-init, sudo with
// the rental's password, and no network except the pipe to the renter's own internet (proxy.sh). Only hosts build
// them; renters never download them. Same use as ubuntu-image.js: ensureUbuntuImage({ os, log, onProgress }).
//
// The desktop, step by step:
//   1. the ISO (6.5 GB; resumable, in parallel parts), checked against Ubuntu's SHA256SUMS, whose signature
//      (SHA256SUMS.gpg) is checked with Ubuntu's CD image signing key (pinned below);
//   2. its live kernel and initrd are read out of the ISO (a small ISO 9660 reader below, no 7-Zip);
//   3. QEMU boots them with "autoinstall" and a NoCloud "cidata" disk (guest-ubuntu-desktop/autoinstall.yaml): Ubuntu's
//      own installer installs the default selection on an empty disk, with its security updates, and powers off;
//   4. the installed system starts once, with no screen like a rental, and guest-ubuntu-desktop/provision-desktop.sh
//      adds the FastCompute parts, turns off what a rented PC does not need, checks that GNOME starts and cleans up;
//   5. it is compressed into the images folder, hashed and recorded, like the other images.
// The private screen: GNOME 50 has no X11 session any more (Ubuntu 26.04 has no Xorg) and GNOME Remote Desktop speaks
// only RDP, so guest-ubuntu-desktop/fc-desktop runs the renter's GNOME session headless, GNOME Remote Desktop serves
// it on 127.0.0.1 inside the mini-PC, and an RDP viewer shows it on the same private VNC screen as the XFCE images
// (Xvnc on 127.0.0.1:5901, reached only through SSH as fc): the app's desktop window works unchanged.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const nodeOs = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const paths = require('./paths');
const qemu = require('./qemu');
const { Qmp } = require('./qmp');
const { buildFatImage } = require('./fat');
const { runBuilder, rotateBuildLog, hashFile } = require('./base-image');
const lowrights = require('./lowrights');

const fsp = fs.promises;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (bytes) => Math.round(bytes / 1e6);
const gb = (bytes) => (bytes / 1e9).toFixed(1);

// ------------------------------------------------------------------------------------------------ the systems

// Bump a VERSION whenever its guest changes: existing mini-PCs' root disks are overlays on the old file, so an image
// is never replaced in place.
const VARIANTS = {
  'ubuntu2604-desktop': {
    os: 'ubuntu2604-desktop', VERSION: 'fc-ubuntu2604-desktop-v4', name: 'Ubuntu 26.04 Desktop', kind: 'desktop',
    match: /^Ubuntu 26\.04/, base: 'https://releases.ubuntu.com/26.04',
    // The newest point release on Ubuntu's list (ubuntu-26.04.1-desktop-amd64.iso, 6.48 GB, on 15 Dec 2026).
    isoRe: /^ubuntu-26\.04(?:\.(\d+))?-desktop-amd64\.iso$/,
    // The installer's "Default selection"; 'ubuntu-desktop' is its "Extended selection" (office apps, 1.8 GB more).
    source: 'ubuntu-desktop-minimal',
    // Ubuntu asks for 4 GB of RAM and 25 GB of disk for its desktop. The root disk of a mini-PC is an overlay on the
    // image: only what the renter changes takes space.
    rootSize: '30G', minRamGb: 4, recommendedRamGb: 4, minDiskGb: 25,
  },
  'ubuntu2610-desktop': {
    os: 'ubuntu2610-desktop', VERSION: 'fc-ubuntu2610-desktop-v4', name: 'Ubuntu 26.10 Desktop', kind: 'desktop',
    match: /^Ubuntu 26\.10/, base: 'https://releases.ubuntu.com/26.10',
    // ubuntu-26.10-desktop-amd64.iso (6.62 GB) on 15 Dec 2026; the "-beta-" ISO on the same list never matches.
    isoRe: /^ubuntu-26\.10(?:\.(\d+))?-desktop-amd64\.iso$/,
    source: 'ubuntu-desktop-minimal',
    rootSize: '30G', minRamGb: 4, recommendedRamGb: 4, minDiskGb: 25,
  },
};
const ISO_OSES = Object.keys(VARIANTS);
const variantOf = (os = 'ubuntu2604-desktop') => {
  const v = VARIANTS[os];
  if (!v) throw new Error(`no Ubuntu 26.04 image called "${os}"`);
  return v;
};

const GUEST_DIR = path.join(__dirname, 'guest-ubuntu-desktop');
const UBUNTU_DIR = path.join(__dirname, 'guest-ubuntu');
const SHARED_DIR = path.join(__dirname, 'guest');
const SHARED_FILES = ['fc-unlock', 'fc-lock', 'fc-setpass', 'fc-seed-apply', 'sshd_config', 'proxy.sh', 'sudoers-fc'];
const UBUNTU_FILES = ['fc-swap', 'fc-swap.service', 'fc-init.service'];
const DESKTOP_FILES = ['provision-desktop.sh', 'fc-desktop', 'fc-gnome-session', 'fc-gnome-session.service',
  'sudoers-fc-desktop', '90_fastcompute.gschema.override'];
const INSTALL_FILES = ['fc-build.service', 'grub-fastcompute.cfg'];

const imagePath = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.qcow2`);
const metaPath = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.json`);
const verifiedPath = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.verified.json`);
/** The folder a build works in (its serial.log / install.log is the setup's screen while it builds). */
const workDir = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.build`);
const downloadsDir = paths.downloadsDir;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function lf(dir, name) {
  // Guest files must have LF line endings even if git checked them out with CRLF.
  return fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
}

// ------------------------------------------------------------------------------------------------ HTTPS

/** GET/HEAD url, following up to 5 redirects (never from https to http); resolves with the response. */
function request(url, { method = 'GET', headers = {}, timeoutMs = 60_000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) {
      reject(new Error(`${url}: not an http(s) address`));
      return;
    }
    const req = lib.request(u, { method, headers: { 'user-agent': 'FastCompute', ...headers }, timeout: timeoutMs }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, u);
        if (redirects <= 0) reject(new Error(`${url}: too many redirects`));
        else if (u.protocol === 'https:' && next.protocol !== 'https:') reject(new Error(`${url}: redirected to ${next.protocol}`));
        else request(next.href, { method, headers, timeoutMs, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error(`${url}: timed out`)));
    req.on('error', reject);
    req.end();
  });
}

async function getBuffer(url, { maxBytes = 1 << 20 } = {}) {
  const res = await request(url, { timeoutMs: 30_000 });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`${url}: HTTP ${res.statusCode}`);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    res.on('data', (d) => {
      n += d.length;
      if (n > maxBytes) res.destroy(new Error(`${url}: too big`));
      else chunks.push(d);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

/**
 * Downloads url to file in `parts` parallel pieces (one TCP stream is slow on some networks; Problem 79), each kept in
 * its own file (file.part.N) and resumed where it stopped, after a failure or the next time (file.part.json). The
 * pieces are then joined into file and hashed on the way: resolves with the file's sha256 (hex).
 * onProgress(fraction, gotBytes, totalBytes, bytesPerSecond, joinedFraction?) about once a second.
 */
async function downloadResumable(url, file, { parts = 4, onProgress = () => {}, log = () => {} } = {}) {
  const head = await request(url, { method: 'HEAD', timeoutMs: 30_000 });
  head.resume();
  if (head.statusCode !== 200) throw new Error(`${url}: HTTP ${head.statusCode}`);
  const total = Number(head.headers['content-length']) || 0;
  const ranges = /bytes/i.test(String(head.headers['accept-ranges'] || '')) && total > 0;
  const stamp = `${head.headers['last-modified'] || ''}|${head.headers.etag || ''}`;
  const stateFile = `${file}.part.json`;
  const n = ranges ? Math.max(1, Math.min(16, parts)) : 1;
  let state = readJson(stateFile);
  if (!state || state.url !== url || state.total !== total || state.stamp !== stamp || !Array.isArray(state.parts) || !ranges) {
    // A new download (or the file changed on the server): start from nothing.
    for (const f of await fsp.readdir(path.dirname(file)).catch(() => [])) {
      if (f.startsWith(`${path.basename(file)}.part.`)) await fsp.rm(path.join(path.dirname(file), f), { force: true });
    }
    const size = Math.ceil(total / n);
    state = { url, total, stamp, parts: Array.from({ length: n }, (_, i) => ({ start: i * size, end: Math.min(total, (i + 1) * size) - 1 })) };
    fs.writeFileSync(stateFile, JSON.stringify(state));
  }
  const partFile = (i) => `${file}.part.${i}`;
  const have = (i) => {
    try {
      return fs.statSync(partFile(i)).size;
    } catch {
      return 0;
    }
  };
  let got = state.parts.reduce((s, p, i) => s + Math.min(have(i), p.end - p.start + 1), 0);
  if (got) log(`resuming the download at ${mb(got)} of ${mb(total)} MB`);
  const t0 = Date.now();
  const got0 = got;
  let lastReport = 0;
  const report = () => {
    if (Date.now() - lastReport < 1000) return;
    lastReport = Date.now();
    const speed = (got - got0) / Math.max(1, (Date.now() - t0) / 1000);
    try { onProgress(total ? got / total : 0, got, total, speed); } catch { /* the caller's problem */ }
  };

  const one = async (i) => {
    const p = state.parts[i];
    const len = p.end - p.start + 1;
    let failures = 0;
    for (;;) {
      if (ranges && have(i) >= len) return;
      const from = p.start + have(i);
      try {
        await new Promise((resolve, reject) => {
          request(url, { headers: ranges ? { range: `bytes=${from}-${p.end}` } : {}, timeoutMs: 60_000 }).then((res) => {
            if (ranges ? res.statusCode !== 206 : res.statusCode !== 200) {
              res.resume();
              reject(Object.assign(new Error(`${url}: HTTP ${res.statusCode}`), { fatal: [403, 404, 410].includes(res.statusCode) }));
              return;
            }
            if (ranges && !String(res.headers['content-range'] || '').startsWith(`bytes ${from}-`)) {
              res.resume();
              reject(new Error(`${url}: the server sent another piece (${res.headers['content-range']})`));
              return;
            }
            const out = fs.createWriteStream(partFile(i), { flags: ranges ? 'a' : 'w' });
            let idle = null;
            const quiet = () => {
              clearTimeout(idle);
              idle = setTimeout(() => res.destroy(new Error('no data for 60 s')), 60_000);
            };
            quiet();
            res.on('data', (d) => {
              got += d.length;
              failures = 0;
              quiet();
              report();
            });
            const fail = (e) => {
              clearTimeout(idle);
              out.end(() => reject(e));
            };
            res.on('error', fail);
            res.on('aborted', () => fail(new Error('the connection was cut')));
            out.on('error', (e) => {
              clearTimeout(idle);
              res.destroy();
              reject(e);
            });
            out.on('finish', () => {
              clearTimeout(idle);
              resolve();
            });
            res.pipe(out);
          }, reject);
        });
        if (!ranges) return;
      } catch (e) {
        if (e.fatal) throw e;
        failures += 1;
        if (failures > 8) throw new Error(`the download stopped working (${e.message}); it goes on from here next time`);
        if (!ranges) got = 0;
        const wait = Math.min(30, 2 ** failures);
        log(`download part ${i + 1}: ${e.message}; again in ${wait} s`);
        await sleep(wait * 1000);
      }
    }
  };
  await Promise.all(state.parts.map((_, i) => one(i)));
  if (ranges && state.parts.some((p, i) => have(i) !== p.end - p.start + 1)) {
    throw new Error('the download pieces do not add up; it starts again next time');
  }

  // Join the pieces, hashing them on the way.
  const h = crypto.createHash('sha256');
  const tmp = `${file}.joining`;
  const out = fs.openSync(tmp, 'w');
  try {
    const buf = Buffer.alloc(4 << 20);
    let done = 0;
    for (let i = 0; i < state.parts.length; i += 1) {
      const fd = fs.openSync(partFile(i), 'r');
      try {
        for (;;) {
          const k = fs.readSync(fd, buf, 0, buf.length, null);
          if (!k) break;
          h.update(buf.subarray(0, k));
          fs.writeSync(out, buf, 0, k);
          done += k;
          if (Date.now() - lastReport >= 1000) {
            lastReport = Date.now();
            try { onProgress(1, total, total, 0, total ? done / total : 1); } catch { /* the caller's problem */ }
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } finally {
    fs.closeSync(out);
  }
  await fsp.rename(tmp, file);
  for (let i = 0; i < state.parts.length; i += 1) await fsp.rm(partFile(i), { force: true });
  await fsp.rm(stateFile, { force: true });
  return h.digest('hex');
}

// ------------------------------------------------------------------------------------------------ OpenPGP signatures

// Ubuntu's signing keys (RSA 4096), the ones https://ubuntu.com/tutorials/how-to-verify-ubuntu names: their public-key
// packets, checked against the fingerprint before every use (keyserver.ubuntu.com, 15 Dec 2026).
const UBUNTU_CDIMAGE_KEY = {
  // "Ubuntu CD Image Automatic Signing Key (2012) <cdimage@ubuntu.com>": SHA256SUMS on releases.ubuntu.com.
  fingerprint: '843938DF228D22F7B3742BC0D94AA3F0EFE21092',
  packet: [
    'BE+tjmgBEAC7pKK78t89DW7mvMoSgiScLfPNF8/TSF380is0hFRL3dOmcXEfNsX26jtv8bdvvtkElB1fPwOntmqSAsrLOuURVQ6G',
    'SxH7IDU5QFfaTIsudtLR5YTlC3ZuOTOb1HWEK26fDRXuIWjhFDXJH3KLv+rSrq0+x7ZtH++CHq5XJWk7VUh/wWcGxZefs7+1HTiv',
    'ymhjXCOwQvqblzZ5MAec9i4QIXxkqX1HY7ryxGVdjj9lApOnoU5EcSYr08cm7xQEgrdDLAZFQxDYBLDuV6E6jKEfAfwZINSEe4Oc',
    'm82vtCF5K0HiwhFU09ky2yogbMuTTi2f8ibN8SbbhZDJlDPd2ZkkpsKNfIALmOiPhHGvXGmtg6FdzRUOSGirSm8tcakpS+d0/IEl',
    'bD453sksxg6s3cTs7Q+PudaccyQ0BqatMnzmfxCVOotT65kVnmz2P+4Q0gRSQ/Zi9Inz+OrzWxtn6/Tdw+FMUwvBccxW1r88k6uV',
    'Lz23jW/8jOuwnUp4JKmZta/U2UZKTyPyrvTYhp/zK332BEnxiRY4ZfQjA4Iwlw00l4pYBDLLc6TFJtLbDv859UCisXa8MtWYWrlM',
    '3YfGFs9k1WemML8u79g2DK8g3VPkD94Q5anqufEGm74K/keOmss8cQoBX9VPFMpS1mFCT+2UdGP0UvMlADct0aFnAwtb9QARAQAB',
  ].join(''),
};
const UBUNTU_CLOUD_IMAGE_KEY = {
  // "UEC Image Automatic Signing Key <cdimage@ubuntu.com>": SHA256SUMS on cloud-images.ubuntu.com.
  fingerprint: 'D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81',
  packet: [
    'BEqwKTUBEAC8V01JGfeYVVlwlcr0dmwF8n+We/lbxwArjR/gZlH7/MJEZnALQHUrDTpD3SkfbsjQgeNt8eS3Jyzoc2r3t2nos4rX',
    'PH4kIzAvtqslz6Ns4ZYjoHVkVC2oV8vYbxER+3/lDjTWVII7omtDVvqH33QlqYZ8+bQbs21lZb2ROJIQCiH0YzaqYR0I2SEykBL8',
    '73V0ygdyW/mCMwniXTLUyGAUV4/28NOzw/6LGvJElJe4UqwQxl/aXtPIJjPka8LA8+nDi5/u6WEgDWgBhLEHvQG1BNdttm3WCjbu',
    '4zS3mNfNBidTamZfOaMJUZVYxhOB5kNQqyR4eYqFK/U+305eLrZ05ocadsmcQWkHQVbgt+g4yyFNl56N5AirkFjVtfArkUJfINGg',
    'J7gkSeyqTJK24f33vsIpPwRQ5eFn7H4PwGc0Piym73YLJnlR94LNEG0ceOJ7u1r+WuaesIj+lKIZsG/rRLf7besaMCCtPcimVgEA',
    'mBoIdpTpdP3aa54w/dvfSwW47mGY14G5PBk/0MDy2Y5HOeXat3RXpGZZFh7zbwSQ93RhYH3bNPNd5lMu3ZRkYX19FWxoLCi5lx4K',
    '3flYhiolZ5i4KxJCoGRobsKjm74Xv2QlvCXYyAk5BnAQCsu5hKZ1sOhQADCcKz1Zbg8JRc3vmelaJ/VFvHTzs4hJTUvOowARAQAB',
  ].join(''),
};

// OpenPGP packets of a binary or ASCII-armored blob: [{ tag, body }].
function pgpPackets(buf) {
  let b = buf;
  if (buf.subarray(0, 64).toString('latin1').includes('-----BEGIN PGP')) {
    const lines = buf.toString('latin1').split(/\r?\n/);
    const from = lines.findIndex((l) => l.trim() === '') + 1;
    b = Buffer.from(lines.slice(from).filter((l) => l && !l.startsWith('=') && !l.startsWith('-----')).join(''), 'base64');
  }
  const out = [];
  let off = 0;
  while (off < b.length) {
    const b0 = b[off];
    if (!(b0 & 0x80)) throw new Error('not an OpenPGP packet');
    let tag;
    let len;
    let hl;
    if (b0 & 0x40) {
      tag = b0 & 0x3f;
      const o1 = b[off + 1];
      if (o1 < 192) {
        len = o1;
        hl = 2;
      } else if (o1 < 224) {
        len = ((o1 - 192) << 8) + b[off + 2] + 192;
        hl = 3;
      } else if (o1 === 255) {
        len = b.readUInt32BE(off + 2);
        hl = 6;
      } else throw new Error('partial OpenPGP packets are not supported here');
    } else {
      tag = (b0 >> 2) & 0x0f;
      const lt = b0 & 3;
      if (lt === 3) throw new Error('indeterminate OpenPGP packet length');
      hl = 1 + [1, 2, 4][lt];
      len = lt === 0 ? b[off + 1] : lt === 1 ? b.readUInt16BE(off + 1) : b.readUInt32BE(off + 1);
    }
    if (off + hl + len > b.length) throw new Error('truncated OpenPGP packet');
    out.push({ tag, body: b.subarray(off + hl, off + hl + len) });
    off += hl + len;
  }
  return out;
}

function mpi(buf, off) {
  const n = Math.ceil(buf.readUInt16BE(off) / 8);
  return { value: buf.subarray(off + 2, off + 2 + n), next: off + 2 + n };
}

/** The pinned RSA key as a Node KeyObject, after checking that the packet really has that fingerprint. */
function pinnedKey(k) {
  const body = Buffer.from(k.packet, 'base64');
  const fpr = crypto.createHash('sha1').update(Buffer.concat([Buffer.from([0x99, body.length >> 8, body.length & 0xff]), body]))
    .digest('hex').toUpperCase();
  if (fpr !== k.fingerprint || body[0] !== 4 || body[5] !== 1) throw new Error('a built-in Ubuntu signing key is damaged');
  const n = mpi(body, 6);
  const e = mpi(body, n.next);
  return { key: crypto.createPublicKey({ key: { kty: 'RSA', n: n.value.toString('base64url'), e: e.value.toString('base64url') }, format: 'jwk' }), bytes: n.value.length };
}

const PGP_HASH = { 8: 'sha256', 9: 'sha384', 10: 'sha512', 11: 'sha224' };

/**
 * True when `signature` (a detached OpenPGP signature such as SHA256SUMS.gpg) holds a valid signature of `data` by the
 * pinned key (v4 RSA, SHA-2); throws otherwise.
 */
function verifyUbuntuSignature(data, signature, key = UBUNTU_CDIMAGE_KEY) {
  const pk = pinnedKey(key);
  const seen = [];
  for (const { tag, body } of pgpPackets(signature)) {
    if (tag !== 2) continue;
    if (body[0] !== 4) {
      seen.push(`version ${body[0]}`);
      continue;
    }
    const [, sigType, pkAlgo, hashAlgo] = body;
    const hashedEnd = 6 + body.readUInt16BE(4);
    const unhashedLen = body.readUInt16BE(hashedEnd);
    const left16 = hashedEnd + 2 + unhashedLen;
    if (pkAlgo !== 1 || !PGP_HASH[hashAlgo] || sigType > 1) {
      seen.push(`type ${sigType}, algorithms ${pkAlgo}/${hashAlgo}`);
      continue;
    }
    // A text signature (type 1) signs the text with CRLF line ends.
    const doc = sigType === 1 ? Buffer.from(data.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1') : data;
    const trailer = Buffer.alloc(6);
    trailer[0] = 4;
    trailer[1] = 0xff;
    trailer.writeUInt32BE(hashedEnd, 2);
    const signed = Buffer.concat([doc, body.subarray(0, hashedEnd), trailer]);
    const digest = crypto.createHash(PGP_HASH[hashAlgo]).update(signed).digest();
    if (digest[0] !== body[left16] || digest[1] !== body[left16 + 1]) {
      seen.push('the data does not match');
      continue;
    }
    const s = mpi(body, left16 + 2).value;
    const sig = Buffer.concat([Buffer.alloc(Math.max(0, pk.bytes - s.length)), s]);
    if (crypto.verify(PGP_HASH[hashAlgo], signed, { key: pk.key, padding: crypto.constants.RSA_PKCS1_PADDING }, sig)) return true;
    seen.push('bad signature');
  }
  throw new Error(`no valid signature by Ubuntu's key ${key.fingerprint} (${seen.join(', ') || 'no signatures'})`);
}

/** Ubuntu's checksum list at base (SHA256SUMS), after checking its signature: Map(file name -> sha256). */
async function signedSums(base, key) {
  const text = await getBuffer(`${base}/SHA256SUMS`);
  const sig = await getBuffer(`${base}/SHA256SUMS.gpg`);
  verifyUbuntuSignature(text, sig, key);
  const sums = new Map();
  for (const line of text.toString('utf8').split('\n')) {
    const m = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim());
    if (m) sums.set(m[2], m[1]);
  }
  return sums;
}

// ------------------------------------------------------------------------------------------------ ISO 9660 reader

/** Reads files out of an ISO 9660 image (Rock Ridge or Joliet names, files over 4 GB), enough for Ubuntu's ISOs. */
class IsoReader {
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, 'r');
    this.block = 2048;
    try {
      let pvd = null;
      let joliet = null;
      for (let s = 16; s < 64; s += 1) {
        const d = this.read(s * 2048, 2048);
        if (d.toString('latin1', 1, 6) !== 'CD001') throw new Error(`${path.basename(file)} is not an ISO 9660 image`);
        if (d[0] === 255) break;
        if (d[0] === 1 && !pvd) pvd = d;
        if (d[0] === 2 && /%\/[@CE]/.test(d.toString('latin1', 88, 91))) joliet = d;
      }
      if (!pvd) throw new Error(`${path.basename(file)} has no primary volume descriptor`);
      this.block = pvd.readUInt16LE(128) || 2048;
      this.label = pvd.toString('latin1', 40, 72).trim();
      this.rootPvd = this.record(pvd, 156, false);
      this.rootJoliet = joliet ? this.record(joliet, 156, true) : null;
      // Rock Ridge: the root's "." record starts its System Use area with "SP".
      const first = this.dir(this.rootPvd, false, true)[0];
      this.rr = !!(first && first.su && first.su.toString('latin1', 0, 2) === 'SP');
    } catch (e) {
      this.close();
      throw e;
    }
  }

  read(pos, len) {
    const b = Buffer.alloc(len);
    for (let got = 0; got < len;) {
      const n = fs.readSync(this.fd, b, got, len - got, pos + got);
      if (!n) throw new Error(`${path.basename(this.file)} ended early`);
      got += n;
    }
    return b;
  }

  record(buf, off, joliet) {
    const len = buf[off];
    const idLen = buf[off + 32];
    const raw = buf.subarray(off + 33, off + 33 + idLen);
    let name;
    if (idLen === 1 && (raw[0] === 0 || raw[0] === 1)) name = raw[0] === 0 ? '.' : '..';
    else if (joliet) {
      name = '';
      for (let i = 0; i + 1 < raw.length; i += 2) name += String.fromCharCode(raw.readUInt16BE(i));
    } else name = raw.toString('latin1');
    name = name.replace(/;\d+$/, '').replace(/\.$/, '');
    const suStart = off + 33 + idLen + (idLen % 2 === 0 ? 1 : 0);
    return {
      name, extent: buf.readUInt32LE(off + 2), size: buf.readUInt32LE(off + 10), flags: buf[off + 25],
      dir: !!(buf[off + 25] & 2), su: suStart < off + len ? buf.subarray(suStart, off + len) : null,
    };
  }

  // The Rock Ridge name in a record's System Use area (following continuation areas), or null.
  rrName(su) {
    let name = null;
    let area = su;
    for (let guard = 0; area && guard < 16; guard += 1) {
      let next = null;
      for (let i = 0; i + 4 <= area.length;) {
        const sig = area.toString('latin1', i, i + 2);
        const len = area[i + 2];
        if (len < 4 || i + len > area.length) break;
        if (sig === 'NM') name = (name || '') + area.toString('utf8', i + 5, i + len);
        else if (sig === 'CE') next = this.read(area.readUInt32LE(i + 4) * this.block + area.readUInt32LE(i + 12), area.readUInt32LE(i + 20));
        else if (sig === 'ST') break;
        i += len;
      }
      area = next;
    }
    return name;
  }

  dir(rec, joliet, raw = false) {
    const out = [];
    const data = this.read(rec.extent * this.block, rec.size);
    for (let off = 0; off < data.length;) {
      const len = data[off];
      if (!len) {
        off = (Math.floor(off / this.block) + 1) * this.block;
        continue;
      }
      const r = this.record(data, off, joliet);
      off += len;
      if (raw) {
        out.push(r);
        continue;
      }
      if (r.name === '.' || r.name === '..') continue;
      if (!joliet && this.rr && r.su) r.name = this.rrName(r.su) || r.name;
      // A file over 4 GB is several records with the same name (flag 0x80: more follow).
      const prev = out[out.length - 1];
      if (prev && prev.more && prev.name === r.name) {
        prev.extents.push({ extent: r.extent, size: r.size });
        prev.size += r.size;
        prev.more = !!(r.flags & 0x80);
      } else out.push({ ...r, extents: [{ extent: r.extent, size: r.size }], more: !!(r.flags & 0x80) });
    }
    return out;
  }

  /** The entry for a path such as '/casper/vmlinuz' (names compared without case), or null. */
  lookup(p) {
    const joliet = !this.rr && !!this.rootJoliet;
    let rec = joliet ? this.rootJoliet : this.rootPvd;
    for (const part of p.split('/').filter(Boolean)) {
      if (!rec.dir) return null;
      const want = part.toLowerCase();
      rec = this.dir(rec, joliet).find((e) => e.name.toLowerCase() === want);
      if (!rec) return null;
    }
    return rec;
  }

  readFile(p, maxBytes = 64 << 20) {
    const e = this.lookup(p);
    if (!e || e.dir) throw new Error(`${p} is not in ${path.basename(this.file)}`);
    if (e.size > maxBytes) throw new Error(`${p} is too big to read into memory`);
    return Buffer.concat((e.extents || [e]).map((x) => this.read(x.extent * this.block, x.size)));
  }

  /** Copies a file out of the ISO; returns its MD5 (Ubuntu lists them in /md5sum.txt). */
  copyFile(p, dest) {
    const e = this.lookup(p);
    if (!e || e.dir) throw new Error(`${p} is not in ${path.basename(this.file)}`);
    const h = crypto.createHash('md5');
    const out = fs.openSync(dest, 'w');
    try {
      const buf = Buffer.alloc(1 << 20);
      for (const x of e.extents || [e]) {
        for (let done = 0; done < x.size;) {
          const k = fs.readSync(this.fd, buf, 0, Math.min(buf.length, x.size - done), x.extent * this.block + done);
          if (!k) throw new Error(`${path.basename(this.file)} ended early`);
          h.update(buf.subarray(0, k));
          fs.writeSync(out, buf, 0, k);
          done += k;
        }
      }
    } finally {
      fs.closeSync(out);
    }
    return h.digest('hex');
  }

  close() {
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }
}

// ------------------------------------------------------------------------------------------------ downloads

// A file checked before (same size and time) needs no 6 GB hash again.
const checkedMarker = (file) => `${file}.verified.json`;
function checkedSha(file) {
  const mark = readJson(checkedMarker(file));
  if (!mark || !fs.existsSync(file)) return null;
  const st = fs.statSync(file);
  return mark.size === st.size && mark.mtimeMs === st.mtimeMs && /^[0-9a-f]{64}$/.test(mark.sha256) ? mark.sha256 : null;
}
function markChecked(file, sha256, extra = {}) {
  const st = fs.statSync(file);
  fs.writeFileSync(checkedMarker(file), JSON.stringify({ sha256, size: st.size, mtimeMs: st.mtimeMs, ...extra }, null, 2));
}

/**
 * The official file `name` (or the newest that matches `pick`) from Ubuntu's signed checksum list at v.base, downloaded
 * once into dir and checked. Without internet, a file checked before is used. Returns { file, name, sha256 }.
 * progress(fraction 0..1, text, detail).
 */
async function ensureOfficialFile({ base, key, dir, name = null, pick = null, log, progress, parts = 4 }) {
  await fsp.mkdir(dir, { recursive: true });
  let sums = null;
  try {
    sums = await signedSums(base, key);
    log(`Ubuntu's checksum list ${base}/SHA256SUMS: signature good (key ${key.fingerprint})`);
  } catch (e) {
    const known = (name ? [name] : fs.readdirSync(dir).filter((n) => pick(n))).filter((n) => checkedSha(path.join(dir, n)));
    if (known.length) {
      const n = known.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
      log(`could not get Ubuntu's checksum list (${e.message}); using ${n}, checked before`);
      return { file: path.join(dir, n), name: n, sha256: checkedSha(path.join(dir, n)) };
    }
    throw new Error(`could not get Ubuntu's checksum list: ${e.message}`);
  }
  let names = name ? [name] : [...sums.keys()].filter((n) => pick(n));
  names = names.filter((n) => sums.has(n)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  if (!names.length) throw new Error(`${name || 'the file'} is not on Ubuntu's list at ${base}`);
  // A file already here that is still on Ubuntu's list is used (no second download for a newer point release).
  for (const n of names) {
    const sha = checkedSha(path.join(dir, n));
    if (sha && sha === sums.get(n)) return { file: path.join(dir, n), name: n, sha256: sha };
  }
  const n = names[0];
  const expected = sums.get(n);
  const file = path.join(dir, n);
  if (fs.existsSync(file) && !fs.existsSync(`${file}.part.json`)) {
    const size = fs.statSync(file).size;
    const sha = await hashFile(file, 'sha256', (f) => progress(f, 'checking the download', `checked ${mb(f * size)} of ${mb(size)} MB`));
    if (sha === expected) {
      markChecked(file, sha, { from: `${base}/SHA256SUMS`, signedBy: key.fingerprint });
      return { file, name: n, sha256: sha };
    }
    log(`${n} here is not the one on Ubuntu's list now; downloading it again`);
    await fsp.rm(file, { force: true });
  }
  log(`downloading ${base}/${n}`);
  const t0 = Date.now();
  const sha = await downloadResumable(`${base}/${n}`, file, {
    parts,
    log,
    onProgress: (f, got, total, speed, joined) => {
      if (joined !== undefined) progress(1, 'checking the download', `checked ${mb(joined * total)} of ${mb(total)} MB`);
      else progress(f, 'downloading Ubuntu', `${mb(got)} of ${mb(total)} MB${speed ? `, ${(speed / 1e6).toFixed(1)} MB/s` : ''}`);
    },
  });
  if (sha !== expected) {
    await fsp.rm(file, { force: true });
    throw new Error(`the Ubuntu download failed its check (sha256 ${sha}); try again`);
  }
  const ms = Date.now() - t0;
  log(`downloaded ${n}: ${mb(fs.statSync(file).size)} MB in ${(ms / 1000).toFixed(0)} s, sha256 good`);
  markChecked(file, sha, { from: `${base}/SHA256SUMS`, signedBy: key.fingerprint, downloadMs: ms });
  return { file, name: n, sha256: sha, downloadMs: ms };
}

/** The newest official desktop ISO of v (see ensureOfficialFile). */
function ensureIso(v, opts) {
  return ensureOfficialFile({ base: v.base, key: UBUNTU_CDIMAGE_KEY, pick: (n) => v.isoRe.test(n), ...opts });
}

// ------------------------------------------------------------------------------------------------ the installer VM

// The live system's console until it reports (non-spinner lines; the live system runs without its own desktop:
// systemd.unit=multi-user.target), then "FCI:live" until Ubuntu's installer (a snap) starts.
const BOOT_LINES = 600;
const BOOT_MS = 90_000;
const SPINNER = /Job .+ running \(|A start job is running/;

/**
 * Boots the ISO's installer (kernel + initrd + "autoinstall") on an empty disk and waits until Ubuntu is installed and
 * the VM has powered off. onStage({ stage, bytes, lines, ms }) about once a second ("starting" until the installer
 * reports; then its step, e.g. "stage-extract", and the bytes on the new disk). Writes the console to serialLog.
 */
async function runInstaller({ accel, work, iso, kernel, initrd, root, cidata, serialLog, memMb, cpus, log, onStage, timeoutMs, stallMs }) {
  await lowrights.prepare({ exe: paths.qemuSystemExe(), dirs: [work], log });
  await rotateBuildLog(serialLog);
  const qmpPort = await qemu.freePort();
  const v = qemu.optValue;
  const args = [
    '-nodefaults', '-no-user-config', '-display', 'none', '-monitor', 'none',
    // A screen for the installer's own window (the live session shows it; nobody sees it, screendump on failures).
    '-vga', 'std',
    '-L', paths.qemuDataDir(),
    '-machine', 'q35', ...qemu.accelArgs(accel), '-smp', String(cpus), '-m', String(memMb), '-no-reboot',
    '-chardev', `file,id=ser0,path=${v(serialLog)}`, '-serial', 'chardev:ser0',
    '-kernel', kernel, '-initrd', initrd,
    // No live desktop session (GNOME, the installer's window): the installer's server installs by itself, with less
    // memory and fewer things running.
    '-append', 'console=tty0 console=ttyS0,115200n8 autoinstall ds=nocloud noprompt systemd.unit=multi-user.target ---',
    '-drive', `file=${v(root)},if=none,id=root,format=qcow2,discard=unmap`,
    '-device', 'virtio-blk-pci,drive=root,serial=fcroot,num-queues=1',
    // Casper still ejects a CD with "noprompt". Keep its live filesystem readable until the VM powers off.
    '-drive', `file=${v(iso)},if=none,id=live,format=raw,readonly=on`,
    '-device', 'virtio-blk-pci,drive=live,serial=fclive,num-queues=1',
    '-drive', `file=${v(cidata)},if=none,id=cidata,format=raw,readonly=on`,
    '-device', 'virtio-blk-pci,drive=cidata,serial=fccidata,num-queues=1',
    // Normal networking while it installs: Ubuntu's security updates.
    '-netdev', 'user,id=n0', '-device', 'virtio-net-pci,netdev=n0',
    '-device', 'virtio-rng-pci',
    '-qmp', `tcp:127.0.0.1:${qmpPort},server=on,wait=off`,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(paths.qemuSystemExe(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { nodeOs.setPriority(child.pid, nodeOs.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* fine */ }
    let stderr = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
    const started = Date.now();
    let offset = 0;
    let pending = '';
    let lines = 0;
    let stage = 'starting';
    let bytes = 0;
    let usedBytes = 0; // (the last non-zero size: the final "late" line says 0)
    let changedBytes = 0;
    let reported = false;
    let changedAt = Date.now();
    let done = false;
    let doneAt = 0;
    let failed = null;
    let settled = false;
    let killing = false;

    const readSerial = () => {
      let fd;
      try {
        fd = fs.openSync(serialLog, 'r');
        const st = fs.fstatSync(fd);
        if (st.size <= offset) return;
        const buf = Buffer.alloc(Math.min(st.size - offset, 4 << 20));
        fs.readSync(fd, buf, 0, buf.length, offset);
        offset += buf.length;
        const all = (pending + buf.toString('utf8')).split(/\r?\n/);
        pending = all.pop().slice(-4000);
        for (const raw of all) {
          const line = raw.trim();
          let m;
          if ((m = /FCI:([A-Za-z0-9_/-]+):(\d+)\s*$/.exec(line))) {
            // A new step, or 4 MB written (or freed) since the last change; slow steady writing counts too.
            if (m[1] !== stage || Math.abs(Number(m[2]) - changedBytes) > 4e6) {
              changedAt = Date.now();
              changedBytes = Number(m[2]);
            }
            stage = m[1];
            bytes = Number(m[2]);
            if (bytes > 0) usedBytes = bytes;
            reported = true;
          } else if (/FCI-DONE$/.test(line)) {
            done = true;
            doneAt = Date.now();
          } else if ((m = /FCI-ERROR:(.*)$/.exec(line))) {
            failed = failed || m[1].trim();
          } else if (line && !SPINNER.test(line)) {
            // (systemd's "A job is running" spinner is no progress: a stuck start prints it for ever)
            lines += 1;
            if (!reported) changedAt = Date.now();
          }
        }
      } catch { /* not there yet */ } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };
    const tail = () => {
      try {
        return fs.readFileSync(serialLog, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !/^FCI:/.test(l.trim())).slice(-30).join('\n');
      } catch {
        return '';
      }
    };
    // On a failure: a picture of the installer's window next to the log, then stop.
    const kill = async (why) => {
      if (killing) return;
      killing = true;
      failed = failed || why;
      try {
        const qmp = await Qmp.connect(qmpPort, { timeoutMs: 3000 });
        await qmp.execute('screendump', { filename: path.join(work, 'installer-screen.png'), format: 'png' }, { timeoutMs: 5000 });
        qmp.close();
      } catch { /* only a help */ }
      try { child.kill(); } catch { /* gone */ }
    };

    const timer = setInterval(() => {
      readSerial();
      try { onStage({ stage, bytes, lines, ms: Date.now() - started, reported }); } catch { /* the caller's problem */ }
      if (killing) return;
      if (failed) kill(failed);
      else if (done && Date.now() - doneAt > 5 * 60_000) kill('the installer did not power off after installing');
      else if (Date.now() - started > timeoutMs) kill(`the installation took longer than ${Math.round(timeoutMs / 60_000)} minutes`);
      // (the security updates first work out what to update for several minutes without writing anything: 6.5 min
      // on a 4-core VM, 15 Dec 2026)
      else if (!done && Date.now() - changedAt > (/unattended_upgrades/.test(stage) ? 2 * stallMs : stallMs)) {
        kill(stage === 'live'
          ? `Ubuntu's installer did not start within ${Math.round(stallMs / 60_000)} minutes (its apps were still getting ready; is this PC short of free memory?)`
          : `the installer did nothing for ${Math.round(stallMs / 60_000)} minutes (at: ${stage})`);
      }
    }, 1000);

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      readSerial();
      if (done && !failed && code === 0) {
        resolve({ ms: Date.now() - started, bytes: usedBytes });
        return;
      }
      const why = failed || `QEMU exited (${code}) before Ubuntu was installed`;
      const shot = fs.existsSync(path.join(work, 'installer-screen.png')) ? ` (the installer's screen: ${path.join(work, 'installer-screen.png')})` : '';
      const e = new Error(`Ubuntu Desktop install failed: ${why}${shot}\n${stderr.trim()}\n--- console ---\n${tail()}`);
      e.quickExit = Date.now() - started < 30_000;
      reject(e);
    });
    log(`installer VM started (pid ${child.pid}, ${accel}, ${cpus} cores, ${memMb} MB)`);
  });
}

// What the installer is doing ("FCI:<step>" from autoinstall.yaml), in words, and where its part of the bar starts
// and ends (0..1; the copy moves with the bytes on the new disk, the others slowly towards their end every second).
const INSTALL_STAGES = [
  [/^(starting|live)$/, 'starting the Ubuntu installer', 0.05, 0.09],
  [/^(configure_apt|apply_autoinstall|load)/, 'preparing the installation', 0.09, 0.10],
  [/^curtin_install$/, 'preparing the disk', 0.10, 0.11],
  [/^stage-partitioning/, 'preparing the disk', 0.10, 0.12],
  [/^stage-extract/, 'copying Ubuntu to the disk', 0.12, 0.80],
  [/^curtin_install\//, 'setting up the keyboard and language', 0.80, 0.82],
  [/^stage-curthooks/, 'setting up the new system', 0.82, 0.88],
  [/^postinstall.*(upgrade|update)/i, 'installing security updates', 0.88, 0.96],
  [/^postinstall/, 'finishing the installation', 0.88, 0.96],
  [/^late$/, 'finishing the installation', 0.96, 0.99],
];

// ------------------------------------------------------------------------------------------------ building

function progressLogger(log, onProgress) {
  let loggedText = '';
  let loggedAt = 0;
  // pct: the whole bar (0..100, one decimal). text: what it does now. extra.step: download | setup | pack | check;
  // extra.detail: the numbers. Logged when the words change, else every 15 s (as engine/vm/ubuntu-image.js).
  return (pct, text, extra = {}) => {
    const p = Math.max(0, Math.min(100, Math.round(Number(pct) * 10) / 10));
    if (text !== loggedText || Date.now() - loggedAt >= 15000) {
      loggedText = text;
      loggedAt = Date.now();
      log(`[${Math.floor(p)}%] ${text}${extra.detail ? ` (${extra.detail})` : ''}`);
    }
    try { onProgress(p, text, { step: extra.step || 'setup', detail: extra.detail || '' }); } catch { /* the caller's problem */ }
  };
}

async function pack(v, root, progress, from, to, log) {
  const out = path.join(paths.imagesDir(), `${v.VERSION}.qcow2.tmp`);
  await fsp.rm(out, { force: true });
  let at = 0;
  // qemu-img -p prints "(45.67/100%)" while it works.
  const onPack = (s) => {
    const all = [...String(s).matchAll(/\(\s*([\d.]+)\/100%\)/g)];
    if (!all.length || Date.now() - at < 1000) return;
    at = Date.now();
    progress(from + (Math.min(100, Number(all[all.length - 1][1])) / 100) * (to - from), `packing ${v.name}`, { step: 'pack' });
  };
  // Packed straight into the images folder (normal rights): a file moved out of the low-rights build folder would keep
  // its low label (engine/vm/ubuntu-image.js).
  try {
    await qemu.qemuImg(['convert', '-p', '-c', '-m', '8', '-W', '-O', 'qcow2', root, out], { timeoutMs: 2 * 60 * 60_000, onStdout: onPack });
  } catch (err) {
    log(`parallel compression failed (${err.message.split('\n')[0]}); retrying sequentially`);
    await fsp.rm(out, { force: true });
    await qemu.qemuImg(['convert', '-p', '-c', '-O', 'qcow2', root, out], { timeoutMs: 3 * 60 * 60_000, onStdout: onPack });
  }
  return out;
}

async function finishImage(v, out, meta, progress, from, to) {
  progress(from, `checking ${v.name}`, { step: 'check' });
  const sha256 = await hashFile(out, 'sha256', (f) => progress(from + f * (to - from), `checking ${v.name}`, { step: 'check' }));
  const size = fs.statSync(out).size;
  const full = { version: v.VERSION, os: v.os, name: v.name, kind: v.kind, sha256, size, built: new Date().toISOString(), ...meta };
  fs.writeFileSync(`${metaPath(v.os)}.tmp`, JSON.stringify(full, null, 2));
  await fsp.rename(out, imagePath(v.os));
  await fsp.rename(`${metaPath(v.os)}.tmp`, metaPath(v.os));
  const st = fs.statSync(imagePath(v.os));
  fs.writeFileSync(verifiedPath(v.os), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  return full;
}

const sha256Of = (...parts) => crypto.createHash('sha256').update(parts.join('\0')).digest('hex');

// A failed installer or setup run is tried again (a fresh disk each time): Ubuntu's servers or a busy PC can make one
// fail. engine/roles/host.js tries the whole build again later too.
const TRIES = 2;
async function tryTwice(what, log, fn) {
  for (let i = 1; ; i += 1) {
    try {
      return await fn(i);
    } catch (e) {
      if (i >= TRIES || e.noSpace) throw e;
      log(`${what} failed (try ${i} of ${TRIES}): ${String(e.message).split('\n')[0]}; trying again`);
      await sleep(10_000);
    }
  }
}

/**
 * The installer's source to use, from the ISO's /casper/install-sources.yaml: `wanted` when this ISO has it, else the
 * one it marks as its default. Returns { id, size } (size: installed bytes, or null).
 */
function pickSource(iso, wanted) {
  let text = '';
  try {
    text = iso.readFile('/casper/install-sources.yaml').toString('utf8');
  } catch {
    return { id: wanted, size: null };
  }
  const blocks = text.split(/\n(?=- )/).map((b) => ({
    id: (/^\s*-?\s*id: (\S+)\s*$/m.exec(b) || [])[1],
    def: /^\s*-?\s*default: true\s*$/m.test(b),
    size: Number((/^ {2}size: (\d+)\s*$/m.exec(b) || [])[1]) || null,
  })).filter((b) => b.id);
  const s = blocks.find((b) => b.id === wanted) || blocks.find((b) => b.def) || { id: wanted, size: null };
  return { id: s.id, size: s.size };
}

function freeBytes(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

/**
 * Throws (in words for the app) when the drives of the downloads and images folders lack the space this build still
 * needs: what is already there (a checked or half-downloaded ISO, a finished installation) does not count again.
 */
function checkSpace(v, dlDir) {
  const work = workDir(v.os);
  const sizeOf = (f) => {
    try {
      return fs.statSync(f).size;
    } catch {
      return 0;
    }
  };
  let source = v.kind === 'desktop' ? 7e9 : 1e9;
  for (const f of fs.existsSync(dlDir) ? fs.readdirSync(dlDir) : []) {
    if ((v.isoRe && v.isoRe.test(f.replace(/\.part\.\d+$/, ''))) || (v.file && f.startsWith(v.file))) source -= sizeOf(path.join(dlDir, f));
  }
  // The pieces are joined into a new file before they are deleted: room for a second copy while that happens.
  source = Math.max(0, source) + (v.kind === 'desktop' ? 7e9 : 1e9);
  const installed = v.kind === 'desktop' && fs.existsSync(path.join(work, 'installed.qcow2')) ? 0 : 7e9;
  // Installed system, its setup and the packed image (desktop: about 6.3 + 1.5 + 4 GB), plus some room.
  const images = v.kind === 'desktop' ? installed + 8e9 : 5e9;
  const need = new Map();
  for (const [dir, bytes] of [[dlDir, source], [paths.imagesDir(), images]]) {
    const root = path.parse(path.resolve(dir)).root.toLowerCase();
    const n = need.get(root) || { dir, bytes: 0 };
    n.bytes += bytes;
    need.set(root, n);
  }
  for (const { dir, bytes } of need.values()) {
    const free = freeBytes(dir);
    if (free !== null && free < bytes) {
      throw Object.assign(new Error(`Not enough free disk space for ${v.name} (needs ${gb(bytes)} GB more on ${path.parse(path.resolve(dir)).root}, ${gb(free)} GB free).`), { noSpace: true });
    }
  }
}

async function buildDesktop(v, log, onProgress, opts) {
  const progress = progressLogger(log, onProgress);
  const t0 = Date.now();
  const times = {};
  const dir = paths.imagesDir();
  const work = workDir(v.os);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.mkdir(work, { recursive: true });
  // Everything but a finished installation (installed.qcow2, reused by the next try) starts again.
  for (const f of await fsp.readdir(work)) {
    if (!/^installed\.(qcow2|json)$/.test(f)) await fsp.rm(path.join(work, f), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  // 1. The ISO (bar 1 .. 25).
  const dlDir = opts.downloadsDir || downloadsDir();
  checkSpace(v, dlDir);
  progress(1, `getting ${v.name}`, { step: 'download' });
  const src = await ensureIso(v, {
    dir: dlDir, log,
    progress: (f, text, detail) => progress(text === 'checking the download' ? 24 + f : 1 + f * 23, text, { step: 'download', detail }),
  });
  times.downloadMs = src.downloadMs || 0;

  // 2. Its kernel and initrd, and the installer's instructions.
  const iso = new IsoReader(src.file);
  let expectBytes;
  let source;
  try {
    const sums = new Map(iso.readFile('/md5sum.txt').toString('utf8').split('\n')
      .map((l) => l.trim().split(/\s+/)).filter((a) => a.length === 2).map(([h, f]) => [f.replace(/^\.\//, '/'), h]));
    for (const f of ['vmlinuz', 'initrd']) {
      const md5 = iso.copyFile(`/casper/${f}`, path.join(work, f));
      if (sums.get(`/casper/${f}`) && sums.get(`/casper/${f}`) !== md5) throw new Error(`/casper/${f} in ${src.name} is damaged`);
    }
    source = pickSource(iso, v.source);
    if (source.id !== v.source) log(`${src.name} has no "${v.source}"; using its default "${source.id}"`);
    // About 9 parts in 10 of the source's size end up on the disk (5.9 of 6.5 GB on 15 Dec 2026).
    expectBytes = Math.round((source.size || 6.5e9) * 0.9);
  } finally {
    iso.close();
  }
  const autoinstall = lf(GUEST_DIR, 'autoinstall.yaml').replace(/^( {4}id: )ubuntu-desktop-minimal$/m, `$1${source.id}`);
  const installFiles = INSTALL_FILES.map((name) => ({ name, data: lf(GUEST_DIR, name) }));
  const installKey = sha256Of(src.sha256, autoinstall, ...installFiles.map((f) => f.data));

  const accel = await qemu.resolveAccel('auto');
  const slow = accel === 'tcg' ? 6 : 1; // without the Windows Hypervisor Platform, everything takes several times longer
  if (accel === 'tcg') log('no hardware acceleration (WHPX): installing Ubuntu Desktop takes hours like this');
  const installed = path.join(work, 'installed.qcow2');
  const prev = readJson(path.join(work, 'installed.json'));
  // 3. Ubuntu's installer (bar 25 .. 62); a finished installation of the same ISO and instructions is reused.
  if (fs.existsSync(installed) && prev && prev.key === installKey) {
    log('Ubuntu is installed already (an earlier try): going on with its setup');
    times.installMs = 0;
  } else {
    await fsp.rm(installed, { force: true });
    await fsp.rm(path.join(work, 'installed.json'), { force: true });
    const disk = path.join(work, 'install.qcow2');
    const cidata = path.join(work, 'cidata.img');
    fs.writeFileSync(cidata, buildFatImage({
      label: 'cidata',
      files: [
        { name: 'meta-data', data: `instance-id: ${v.VERSION}-install\nlocal-hostname: minipc\n` },
        { name: 'user-data', data: autoinstall },
        ...installFiles,
      ],
    }));
    let best = 0;
    const r = await tryTwice('installing Ubuntu', log, async () => {
      await fsp.rm(disk, { force: true });
      await qemu.qemuImg(['create', '-q', '-f', 'qcow2', disk, v.rootSize]);
      let stageAt = Date.now();
      let lastStage = '';
      let extractFrom = null;
      return runInstaller({
        accel, work, iso: src.file, kernel: path.join(work, 'vmlinuz'), initrd: path.join(work, 'initrd'), root: disk, cidata,
        serialLog: path.join(work, 'install.log'), memMb: opts.installMemMb || 4096, cpus: opts.installCpus || 4, log,
        timeoutMs: 180 * 60_000 * slow, stallMs: 20 * 60_000 * slow,
        onStage: ({ stage: reportedStage, bytes, lines, ms, reported }) => {
          // (curtin's "run_curtin_step" comes between its real steps: it says nothing new)
          const stage = /run_curtin_step$/.test(reportedStage) && lastStage ? lastStage : reportedStage;
          if (stage !== lastStage) {
            lastStage = stage;
            stageAt = Date.now();
          }
          const [, text, a, b] = INSTALL_STAGES.find(([re]) => re.test(stage)) || [null, 'installing Ubuntu', 0.80, 0.96];
          let f;
          let detail = '';
          if (!reported) {
            f = Math.min(0.95, Math.max(lines / BOOT_LINES, ms / (BOOT_MS * slow))) * 0.05;
          } else if (/^stage-extract/.test(stage)) {
            if (extractFrom === null) extractFrom = bytes;
            const copied = Math.max(0, bytes - extractFrom);
            f = a + Math.min(1, copied / expectBytes) * (b - a);
            detail = `copied ${gb(Math.min(copied, expectBytes))} of ${gb(expectBytes)} GB`;
          } else {
            f = a + (b - a) * (1 - Math.exp(-(Date.now() - stageAt) / 120_000));
          }
          // The bar never goes back (not even on a second try).
          best = Math.max(best, f);
          progress(25 + best * 37, text, { step: 'setup', detail });
        },
      });
    });
    times.installMs = r.ms;
    log(`Ubuntu installed in ${(r.ms / 60_000).toFixed(1)} min (${gb(r.bytes)} GB on its disk)`);
    await fsp.rename(disk, installed);
    fs.writeFileSync(path.join(work, 'installed.json'), JSON.stringify({ key: installKey, iso: src.name, installedAt: new Date().toISOString(), ms: r.ms }));
  }

  // 4. Its first start, with the FastCompute setup (bar 62 .. 78).
  progress(62, 'starting the new Ubuntu Desktop for its setup', { step: 'setup' });
  const root = path.join(work, 'root.qcow2');
  const fcbuild = path.join(work, 'fcbuild.img');
  fs.writeFileSync(fcbuild, buildFatImage({
    label: 'fcbuild',
    files: [
      ...DESKTOP_FILES.map((name) => ({ name, data: lf(GUEST_DIR, name) })),
      ...UBUNTU_FILES.map((name) => ({ name, data: lf(UBUNTU_DIR, name) })),
      ...SHARED_FILES.map((name) => ({ name, data: lf(SHARED_DIR, name) })),
    ],
  }));
  const setupAt = Date.now();
  let setupBest = 0;
  const result = await tryTwice('setting up Ubuntu', log, async () => {
    // Every try starts again from the freshly installed system.
    await fsp.rm(root, { force: true });
    await qemu.qemuImg(['create', '-q', '-f', 'qcow2', '-b', installed, '-F', 'qcow2', root]);
    return runBuilder({
      accel, root, cidata: fcbuild, serialLog: path.join(work, 'serial.log'), log, memMb: opts.setupMemMb || 3072,
      timeoutMs: 60 * 60_000 * slow, stallMs: 15 * 60_000 * slow, what: `${v.name} image`, steps: [12, 14, 15, 20, 35, 60, 65, 70, 80, 85],
      progress: (pct, text, info) => {
        setupBest = Math.max(setupBest, Math.max(0, Math.min(100, info ? info.raw : (pct - 10) / 0.7)));
        progress(62 + (setupBest / 100) * 16, text, { detail: info?.detail });
      },
    });
  });
  times.setupMs = Date.now() - setupAt;

  // 5. Packed (78 .. 95) and checked (95 .. 99).
  progress(78, `packing ${v.name}`, { step: 'pack' });
  const packAt = Date.now();
  const out = await pack(v, root, progress, 78, 95, log);
  times.packMs = Date.now() - packAt;
  const meta = await finishImage(v, out, {
    builtWith: accel, source: src.name, sourceSha256: src.sha256, signedBy: UBUNTU_CDIMAGE_KEY.fingerprint,
    selection: v.source, packages: result.packages, times: { ...times, totalMs: Date.now() - t0 },
  }, progress, 95, 99);
  for (const f of ['install.log', 'serial.log']) {
    try { fs.copyFileSync(path.join(work, f), path.join(dir, `${v.VERSION}.${f === 'serial.log' ? 'build' : 'install'}.log`)); } catch { /* optional */ }
  }
  await fsp.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (!opts.keepSource) {
    // 6.5 GB less on the host's disk; a later image version downloads it again.
    await fsp.rm(src.file, { force: true });
    await fsp.rm(checkedMarker(src.file), { force: true });
  }
  progress(100, `${v.name} ready (${(meta.size / 2 ** 20).toFixed(0)} MiB)`, { step: 'check' });
  return meta;
}

async function verifyExisting(v, log) {
  const img = imagePath(v.os);
  const meta = readJson(metaPath(v.os));
  if (!fs.existsSync(img) || !meta || !meta.sha256) return false;
  const st = fs.statSync(img);
  const cached = readJson(verifiedPath(v.os));
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.sha256 === meta.sha256) return true;
  log(`verifying ${path.basename(img)}`);
  const sha256 = await hashFile(img, 'sha256');
  if (sha256 !== meta.sha256) throw new Error(`${img} failed verification (sha256 mismatch); delete it and ${path.basename(metaPath(v.os))} to rebuild`);
  fs.writeFileSync(verifiedPath(v.os), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  return true;
}

const inflight = new Map(); // os -> promise

/**
 * Path of a verified image of `os` ('ubuntu2604-desktop' or 'ubuntu2610-desktop'), building it first if needed (one
 * build per image at a time in this process; engine/roles/host.js runs one build at a time on a PC). The same use as
 * engine/vm/ubuntu-image.js ensureUbuntuImage. onProgress(pct 0..100, text, { step: download|setup|pack|check, detail }).
 * opts.downloadsDir: override the selected downloads folder for a test build; opts.keepSource: keep the desktop
 * ISO after a good build (default: deleted, it is 6.5 GB).
 */
function ensureUbuntuImage({ os = 'ubuntu2604-desktop', log = () => {}, onProgress = () => {}, ...opts } = {}) {
  const v = variantOf(os);
  if (!inflight.has(v.os)) {
    inflight.set(v.os, (async () => {
      if (await verifyExisting(v, log)) return imagePath(v.os);
      await buildDesktop(v, log, onProgress, opts);
      return imagePath(v.os);
    })().finally(() => { inflight.delete(v.os); }));
  }
  return inflight.get(v.os);
}

function ubuntuImageReady(os = 'ubuntu2604-desktop') {
  return fs.existsSync(imagePath(os)) && !!(readJson(metaPath(os)) || {}).sha256;
}

/** Free disk space a whole build needs at most (desktop: the ISO while it is joined, installation, setup, result). */
function buildSpaceBytes(os) {
  return variantOf(os).kind === 'desktop' ? 29e9 : 7e9;
}

module.exports = {
  ensureUbuntuImage, ubuntuImageReady, imagePath, metaPath, workDir, VARIANTS, ISO_OSES, variantOf, buildSpaceBytes,
  // building blocks (scripts/build-ubuntu-desktop-image.js, engine/vm/gpu-image.js, tests)
  ensureIso, downloadResumable, verifyUbuntuSignature, IsoReader, UBUNTU_CDIMAGE_KEY, UBUNTU_CLOUD_IMAGE_KEY, request,
};
