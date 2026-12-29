'use strict';
// Per-profile folders, settings and encrypted secrets.
// Account data always stays in %LOCALAPPDATA%\FastCompute\profiles\<name>.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MICRO, readJson, writeJson } = require('./util');
const { osStorageDir } = require('./vm/paths');
const DISK_FOLDERS = new Set(['vms', 'vm-backups', 'vm-backups-out']);

function defaultRoot() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute');
}

// Settings files from before V0.0.2.0 have no privacyVersion. Private mode was on by default then, and a chosen "on"
// can't be told apart from that default, so those PCs switch to the new default (off) once.
const PRIVACY_VERSION = 2;

function defaultSettings(machine, profileDir) {
  const cores = machine?.cores || os.cpus().length;
  const ramGb = machine?.ramGb || Math.round(os.totalmem() / 2 ** 30);
  return {
    privateMode: false, // V0.0.2.0: off at the start (faster response time); on = everything through Tor
    privacyVersion: PRIVACY_VERSION,
    startWithWindows: false,
    sharing: {
      minipc: {
        enabled: false,
        cores: Math.max(1, Math.floor(cores / 2)),
        ramGb: Math.max(1, Math.floor(ramGb / 4)),
        diskGb: 20,
        slots: 1, // "People at the same time": the shared amount is split equally between them (hub v11)
        internet: true,
        prices: { cpuCoreHour: 1, ramGbHour: 0.5, diskGbDay: 0.2, netGb: 0.5 },
        acceptCashHours: false,
        requireApproval: false,
        dailyWindow: null,
        cardForAll: false, // everyone who rents this PC can have its graphics card in it (only when the owner chose that)
      },
      // storageGb: credits per GB, paid once when someone stores (no daily charge)
      storage: { enabled: false, gb: 10, folder: path.join(profileDir, 'shared-storage'), prices: { storageGb: 2 } },
      gpu: { enabled: false, prices: { gpuMinute: 0.1 }, acceptCashHours: false },
    },
  };
}

// Retired settings: "Share a part", Turbo and the GPU job percentage.
// Parts that were still switched on are turned off at the hub by the engine after its next sync (retireOldParts).
function dropRemovedKeys(settings) {
  let changed = false;
  const oldParts = [];
  const parts = settings.sharing?.parts;
  if (parts !== undefined) {
    if (parts && typeof parts === 'object') {
      for (const [part, cfg] of Object.entries(parts)) if (cfg?.enabled) oldParts.push(part);
    }
    delete settings.sharing.parts;
    changed = true;
  }
  if ('turbo' in settings) {
    delete settings.turbo;
    changed = true;
  }
  if (settings.sharing?.gpu?.gpuTimePct !== undefined) {
    delete settings.sharing.gpu.gpuTimePct;
    changed = true;
  }
  return { changed, oldParts };
}

// Settings that only Cash credits used (removed in v4). Cash hours stay, but storage never takes them.
const CASH_KEYS = ['accepts', 'cashPrices'];
function dropCashKeys(sharing) {
  let changed = false;
  const drop = (share, keys) => {
    for (const k of keys) {
      if (share && k in share) {
        delete share[k];
        changed = true;
      }
    }
  };
  for (const share of [sharing.minipc, sharing.gpu]) drop(share, CASH_KEYS);
  drop(sharing.storage, [...CASH_KEYS, 'acceptCashHours']);
  return changed;
}

// Legacy absolute limits for old settings and quotes. New offers have tighter limits (see _offer_prices on the hub).
const PRICE_MAX = { cpuCoreHour: 100, ramGbHour: 100, diskGbDay: 100, netGb: 100, gpuMinute: 100, storageGb: 100 };

function sharePriceLimits(machine, user, card = machine?.gpuName) {
  const name = String(card || '').trim();
  const premium = /^(NVIDIA +)?(GeForce +)?RTX *[345]0[89]0( *Ti)?( *Super)?$/i.test(name)
    || /^NVIDIA +(A100|H100|H200|B100|B200)( |$)/i.test(name);
  const gpuHour = premium ? 500 : 250;
  return {
    ...PRICE_MAX,
    cpuCoreHour: (user?.use_days != null ? user.use_days >= 7 : user?.new_account === false) ? 50 : 20,
    ramGbHour: /^(LP)?DDR4$/i.test(String(machine?.ramType || '').trim()) ? 50 : 100,
    gpuHour,
    gpuMinute: Math.floor(gpuHour * MICRO / 60) / MICRO,
  };
}

// Storage used to cost per GB-day (storageGbDay); now it is paid once per GB (storageGb = 10 x the old price, at most
// the cap). Saved prices above the caps are lowered to the cap. Returns true when something changed.
function fixPrices(sharing, saved, limits = PRICE_MAX) {
  let changed = false;
  const st = sharing.storage?.prices;
  if (st && 'storageGbDay' in st) {
    if (saved?.storage?.prices?.storageGb === undefined) {
      st.storageGb = Math.min(PRICE_MAX.storageGb, Math.round((Number(st.storageGbDay) || 0) * 1000) / 100);
    }
    delete st.storageGbDay;
    changed = true;
  }
  for (const share of [sharing.minipc, sharing.gpu, sharing.storage]) {
    const prices = share?.prices;
    if (!prices || typeof prices !== 'object') continue;
    for (const [k, max] of Object.entries(limits)) {
      if (prices[k] === undefined) continue;
      const v = Math.min(max, Math.max(0, Number(prices[k]) || 0));
      if (v !== prices[k]) {
        prices[k] = v;
        changed = true;
      }
    }
  }
  return changed;
}

function deepMerge(base, patch) {
  if (patch === undefined) return base;
  if (base === null || typeof base !== 'object' || Array.isArray(base) || patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return patch;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(base[k], v);
  return out;
}

class Profile {
  constructor({ name = 'default', root = defaultRoot(), isolatedDisks = false } = {}) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) throw new Error('bad profile name');
    this.name = name;
    this.root = root;
    this.dir = path.join(root, 'profiles', name);
    this.diskDir = isolatedDisks ? this.dir : osStorageDir() || this.dir;
    fs.mkdirSync(this.dir, { recursive: true });
    this.secretKey = null;
  }

  path(...parts) {
    return path.join(DISK_FOLDERS.has(parts[0]) ? this.diskDir : this.dir, ...parts);
  }

  folder(...parts) {
    const p = this.path(...parts);
    fs.mkdirSync(p, { recursive: true });
    return p;
  }

  loadSettings(machine) {
    const saved = readJson(this.path('settings.json'), {});
    this.settings = deepMerge(defaultSettings(machine, this.dir), saved);
    const removed = dropRemovedKeys(this.settings);
    this.oldParts = removed.oldParts; // "Share a part" shares that were still on (names), for the engine's log
    let changed = removed.changed;
    if (dropCashKeys(this.settings.sharing)) changed = true;
    if (fixPrices(this.settings.sharing, saved?.sharing)) changed = true;
    if (Number(saved?.privacyVersion) !== PRIVACY_VERSION) {
      this.switchedToFast = saved?.privateMode === true; // (the engine logs it)
      if (this.switchedToFast) {
        this.settings.privateMode = false;
        changed = true;
      }
      this.settings.privacyVersion = PRIVACY_VERSION;
    }
    // "Only RAM" on the whole-PC share (very old versions) is gone: that share is switched off.
    const mp = this.settings.sharing.minipc;
    if ('ramOnly' in mp) {
      const { ramOnly, ...rest } = mp;
      if (ramOnly) {
        rest.enabled = false;
        rest.cores = defaultSettings(machine, this.dir).sharing.minipc.cores;
      }
      this.settings.sharing.minipc = rest;
      changed = true;
    }
    if (changed) writeJson(this.path('settings.json'), this.settings);
    return this.settings;
  }

  updateSettings(patch) {
    this.settings = deepMerge(this.settings, patch);
    writeJson(this.path('settings.json'), this.settings);
    return this.settings;
  }

  limitSavedPrices(machine, user) {
    if (fixPrices(this.settings.sharing, null, sharePriceLimits(machine, user))) {
      writeJson(this.path('settings.json'), this.settings);
    }
  }

  // Secrets are encrypted with a random key. When running inside the app, that key is itself
  // protected by Windows (DPAPI via Electron safeStorage), so other Windows users can't read it.
  // If Windows can't open the key any more ("unreadable": the PC went off within seconds of the very first start,
  // before Windows saved its own part of the lock, or the folder came from another PC or Windows user), its secrets
  // are never used: FastCompute starts with a new key (sign in again), keeps the old file beside it and sets lostKey.
  // Any other problem (the app was too busy to answer) stops the start, so a passing problem never loses a sign-in.
  async unlockSecrets(protector) {
    const keyFile = this.path('master.key');
    this.lostKey = null;
    if (fs.existsSync(keyFile)) {
      const stored = readJson(keyFile, null);
      if (stored?.protected && protector) {
        try {
          this.secretKey = Buffer.from(await protector.unprotect(stored.data), 'base64');
        } catch (e) {
          if (!/^unreadable\b/.test(e?.message || '')) throw e;
          this.lostKey = e.message;
          this.secretKey = null;
          fs.renameSync(keyFile, this.path(`master.key.unreadable-${Date.now()}`));
        }
      } else if (stored && !stored.protected) {
        this.secretKey = Buffer.from(stored.data, 'base64');
        if (protector) await this.saveKey(protector);
      }
    }
    if (!this.secretKey || this.secretKey.length !== 32) {
      this.secretKey = crypto.randomBytes(32);
      await this.saveKey(protector);
    }
  }

  async saveKey(protector) {
    const raw = this.secretKey.toString('base64');
    writeJson(this.path('master.key'), protector
      ? { protected: true, data: await protector.protect(raw) }
      : { protected: false, data: raw });
  }

  readSecret(name, fallback = null) {
    const file = this.path('secrets', `${name}.bin`);
    if (!fs.existsSync(file)) return fallback;
    try {
      const buf = fs.readFileSync(file);
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.secretKey, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
      return JSON.parse(plain.toString('utf8'));
    } catch {
      return fallback;
    }
  }

  writeSecret(name, value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.secretKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    const file = this.path('secrets', `${name}.bin`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), body]));
    fs.renameSync(tmp, file);
  }

  deleteSecret(name) {
    fs.rmSync(this.path('secrets', `${name}.bin`), { force: true });
  }
}

module.exports = { Profile, defaultRoot, deepMerge, PRICE_MAX, sharePriceLimits };
