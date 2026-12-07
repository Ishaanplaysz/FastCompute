'use strict';
// Per-profile folders, settings and encrypted secrets.
// Everything lives in %LOCALAPPDATA%\FastCompute\profiles\<name> (not roaming, not OneDrive).
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('./util');

function defaultRoot() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute');
}

function defaultSettings(machine, profileDir) {
  const cores = machine?.cores || os.cpus().length;
  const ramGb = machine?.ramGb || Math.round(os.totalmem() / 2 ** 30);
  return {
    privateMode: true,
    startWithWindows: false,
    sharing: {
      minipc: {
        enabled: false,
        cores: Math.max(1, Math.floor(cores / 2)),
        ramGb: Math.max(1, Math.floor(ramGb / 4)),
        diskGb: 20,
        internet: true,
        prices: { cpuCoreHour: 1, ramGbHour: 0.5, diskGbDay: 0.2, netGb: 0.5 },
        acceptCashHours: false,
      },
      storage: { enabled: false, gb: 10, folder: path.join(profileDir, 'shared-storage'), prices: { storageGbDay: 0.2 } },
      gpu: { enabled: false, prices: { gpuMinute: 0.1 }, acceptCashHours: false },
      // "Share a part": separate from the whole-PC shares above, with their own amounts and prices.
      // acceptCashHours: people may pay with Cash hours (the host says yes first). Storage takes credits only.
      parts: {
        ram: { enabled: false, ramGb: Math.max(1, Math.min(8, Math.floor(ramGb / 4))), prices: { ramGbHour: 0.5 }, acceptCashHours: false },
        cpu: { enabled: false, cores: Math.max(1, Math.min(2, Math.floor(cores / 4))), prices: { cpuCoreHour: 1 }, acceptCashHours: false },
        gpu: { enabled: false, prices: { gpuMinute: 0.1 }, acceptCashHours: false },
        storage: { enabled: false, gb: 10, prices: { storageGbDay: 0.2 } },
      },
    },
    turbo: { folderEnabled: true, rightClick: false },
  };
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
  for (const share of [sharing.minipc, sharing.gpu, sharing.parts?.ram, sharing.parts?.cpu, sharing.parts?.gpu]) drop(share, CASH_KEYS);
  for (const share of [sharing.storage, sharing.parts?.storage]) drop(share, [...CASH_KEYS, 'acceptCashHours']);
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
  constructor({ name = 'default', root = defaultRoot() } = {}) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) throw new Error('bad profile name');
    this.name = name;
    this.root = root;
    this.dir = path.join(root, 'profiles', name);
    fs.mkdirSync(this.dir, { recursive: true });
    this.secretKey = null;
  }

  path(...parts) {
    return path.join(this.dir, ...parts);
  }

  folder(...parts) {
    const p = this.path(...parts);
    fs.mkdirSync(p, { recursive: true });
    return p;
  }

  loadSettings(machine) {
    const saved = readJson(this.path('settings.json'), {});
    this.settings = deepMerge(defaultSettings(machine, this.dir), saved);
    let changed = dropCashKeys(this.settings.sharing);
    // "Only RAM" on the whole-PC share moved to its own "Share a part" RAM share.
    const mp = this.settings.sharing.minipc;
    if ('ramOnly' in mp) {
      const { ramOnly, ...rest } = mp;
      if (ramOnly) {
        this.settings.sharing.parts.ram = { ...this.settings.sharing.parts.ram, enabled: !!mp.enabled, ramGb: mp.ramGb };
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

  // Secrets are encrypted with a random key. When running inside the app, that key is itself
  // protected by Windows (DPAPI via Electron safeStorage), so other Windows users can't read it.
  async unlockSecrets(protector) {
    const keyFile = this.path('master.key');
    if (fs.existsSync(keyFile)) {
      const stored = readJson(keyFile, null);
      if (stored?.protected && protector) {
        this.secretKey = Buffer.from(await protector.unprotect(stored.data), 'base64');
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

module.exports = { Profile, defaultRoot, deepMerge };
