'use strict';
// Built-in settings for the public FastCompute network. The Supabase publishable key is meant to be
// public (like a website's API key): the database only lets signed-in users call the FastCompute
// functions, and row-level security protects everything else.
// Override per PC in %LOCALAPPDATA%\FastCompute\config.json, or with FASTCOMPUTE_HUB=local for tests.
const DEFAULTS = {
  hub: {
    mode: 'supabase',
    url: 'https://sdnypykulblmaeqqhjkp.supabase.co',
    anonKey: 'sb_publishable_ls7RQvrIUF85Y-zV9t5zzA_zIXU_Hq0',
  },
};

const LOCAL_HUB = { mode: 'local', url: 'ws://127.0.0.1:8787' };

// defaults < config.json < explicit overrides < FASTCOMPUTE_HUB=local
function mergeConfig(fileConfig = {}, overrides = {}) {
  const config = { ...DEFAULTS, ...fileConfig, ...overrides };
  if (process.env.FASTCOMPUTE_HUB === 'local') config.hub = { ...LOCAL_HUB };
  return config;
}

module.exports = { DEFAULTS, LOCAL_HUB, mergeConfig };
