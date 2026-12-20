// AdMob rewarded-ad server-side verification (SSV) for FastCompute.
// Used by the Supabase Edge Function (index.ts, Deno) and by the Node tests (tests/admob-ssv.test.js).
//
// After a rewarded ad, Google calls GET <function url>?ad_network=...&ad_unit=...&...&user_id=...&signature=...&key_id=...
// The signature (ECDSA P-256 with SHA-256, DER encoded, web-safe base64) covers the exact query text before
// "&signature=". Google's public keys: https://www.gstatic.com/admob/reward/verifier-keys.json (they rotate).
// A verified callback for OUR ad unit and reward (see AD_UNITS, REWARD) is passed to the hub (ssv_ad_reward), which
// pays each AdMob transaction at most once, by the same rules as the apps' own claims (5 minutes apart, at most 48 a
// day per account and 96 per internet address, "Still here?", bot strikes).

export const KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Our rewarded ad unit (ca-app-pub-5413014537901773/3943036744) and its reward in the AdMob console (50 "credits").
// Google signs callbacks for EVERY app's ad units, so anyone could point their own ad unit's callback here: only ours pays.
export const AD_UNITS = ['3943036744'];
export const REWARD = { amount: 50, item: 'credits' };

/** Why a signed callback is not for our ad (null when it is): another ad unit, or another reward. */
export function wrongAd(params, { adUnits = AD_UNITS, reward = REWARD } = {}) {
  // Google sends the ad unit's number (the part after the "/"); the full id is accepted too.
  const unit = String(params.ad_unit ?? '').trim().split('/').pop();
  if (!unit || !adUnits.includes(unit)) return 'not our ad unit';
  if (Number(params.reward_amount) !== Number(reward.amount)) return 'wrong reward';
  if (String(params.reward_item ?? '').trim().toLowerCase() !== String(reward.item).toLowerCase()) return 'wrong reward';
  return null;
}

/** The signed text, signature and key id of a callback URL (null when it is not a signed callback). */
export function parseCallback(url) {
  const q = url.indexOf('?');
  if (q < 0) return null;
  // Use the raw text exactly as received: re-encoding it would break the signature.
  const query = url.slice(q + 1).split('#')[0];
  const i = query.indexOf('&signature=');
  if (i < 0) return null;
  const message = query.slice(0, i);
  const rest = query.slice(i + '&signature='.length);
  const k = rest.indexOf('&key_id=');
  if (k < 0) return null;
  const signature = rest.slice(0, k);
  const keyId = rest.slice(k + '&key_id='.length);
  if (!signature || !/^\d{1,20}$/.test(keyId)) return null;
  return { message, signature, keyId, params: Object.fromEntries(new URLSearchParams(message)) };
}

function b64Decode(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Web-safe base64 (with or without padding) to bytes. */
export function b64urlDecode(s) {
  const b = s.replace(/-/g, '+').replace(/_/g, '/');
  return b64Decode(b + '='.repeat((4 - (b.length % 4)) % 4));
}

/** DER ECDSA signature (SEQUENCE of two INTEGERs) to the raw r||s form WebCrypto verifies. */
export function derToP1363(der, size = 32) {
  let p = 0;
  const byte = () => {
    if (p >= der.length) throw new Error('bad signature');
    return der[p++];
  };
  if (byte() !== 0x30) throw new Error('bad signature');
  let len = byte();
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 2) throw new Error('bad signature');
    len = 0;
    for (let j = 0; j < n; j++) len = (len << 8) | byte();
  }
  if (p + len !== der.length) throw new Error('bad signature');
  const out = new Uint8Array(size * 2);
  for (let part = 0; part < 2; part++) {
    if (byte() !== 0x02) throw new Error('bad signature');
    const l = byte();
    if (l < 1 || p + l > der.length) throw new Error('bad signature');
    let v = der.subarray(p, p + l);
    p += l;
    while (v.length > size && v[0] === 0) v = v.subarray(1);
    if (v.length > size) throw new Error('bad signature');
    out.set(v, part * size + (size - v.length));
  }
  if (p !== der.length) throw new Error('bad signature');
  return out;
}

/** True when signatureB64 (web-safe base64 DER) is a valid signature of message by the SPKI public key. */
export async function verifySignature(message, signatureB64, spki, subtle = globalThis.crypto.subtle) {
  let sig;
  try {
    sig = derToP1363(b64urlDecode(signatureB64));
  } catch {
    return false;
  }
  const key = await subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, new TextEncoder().encode(message));
}

/**
 * Google's verifying keys, cached for ttlMs. An unknown key id (keys rotate) loads them again, at most once a minute.
 */
export function keyStore(fetchFn = (u) => fetch(u), { url = KEYS_URL, ttlMs = 12 * 3600_000, now = () => Date.now() } = {}) {
  let keys = null;
  let loadedAt = 0;
  async function load() {
    const res = await fetchFn(url);
    if (!res.ok) throw new Error(`AdMob keys: HTTP ${res.status}`);
    const json = await res.json();
    const m = new Map();
    for (const k of json.keys || []) {
      if (k && k.keyId != null && typeof k.base64 === 'string') m.set(String(k.keyId), b64Decode(k.base64));
    }
    keys = m;
    loadedAt = now();
  }
  return {
    async get(keyId) {
      if (!keys || now() - loadedAt > ttlMs) await load();
      if (!keys.has(String(keyId)) && now() - loadedAt > 60_000) await load();
      return keys.get(String(keyId)) || null;
    },
  };
}

/** Calls a hub function with the service key (PostgREST: POST {hub}/rest/v1/rpc/{fn}). */
export function hubRpc(hubUrl, serviceKey, fetchFn = (u, o) => fetch(u, o)) {
  return async (fn, args) => {
    const headers = { 'content-type': 'application/json', apikey: serviceKey };
    // Legacy service_role keys are JWTs and go in Authorization too; new sb_secret_ keys only in apikey.
    if (serviceKey.startsWith('eyJ')) headers.authorization = `Bearer ${serviceKey}`;
    const res = await fetchFn(`${hubUrl.replace(/\/+$/, '')}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) });
    if (!res.ok) throw new Error(`hub: HTTP ${res.status}`);
    return res.json();
  };
}

function reply(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Handles one callback. 200: done (paid, or nothing to pay; AdMob stops). 400: not a valid Google callback for our ad
 * unit and reward. 500: the hub could not be reached (AdMob tries again later; each transaction still pays only once).
 */
export async function handle(request, { keys, rpc, log = () => {}, adUnits = AD_UNITS, reward = REWARD }) {
  if (request.method !== 'GET') return reply(405, { error: 'GET only' });
  const parsed = parseCallback(request.url);
  if (!parsed) return reply(400, { error: 'not a signed AdMob callback' });
  let spki;
  try {
    spki = await keys.get(parsed.keyId);
  } catch (e) {
    log(`could not load AdMob keys: ${e.message}`);
    return reply(500, { error: 'keys unavailable' });
  }
  if (!spki || !(await verifySignature(parsed.message, parsed.signature, spki))) {
    log(`refused a callback with a bad signature (key ${parsed.keyId})`);
    return reply(400, { error: 'bad signature' });
  }
  const { transaction_id: tx, user_id: user, ad_unit: adUnit } = parsed.params;
  if (!tx) return reply(400, { error: 'no transaction_id' });
  // AdMob's "Verify URL" test callback has no FastCompute user: nothing to pay, but it worked.
  if (!user || !UUID.test(user)) return reply(200, { status: 'ignored' });
  const wrong = wrongAd(parsed.params, { adUnits, reward });
  if (wrong) {
    log(`refused a callback (${wrong}): ad unit ${adUnit}, reward ${parsed.params.reward_amount} ${parsed.params.reward_item}`);
    return reply(400, { error: wrong });
  }
  try {
    const result = await rpc('ssv_ad_reward', { p_transaction: tx, p_user: user, p_ad_unit: adUnit ?? null });
    return reply(200, { status: (result && result.status) || 'ok' });
  } catch (e) {
    log(`hub call failed: ${e.message}`);
    return reply(500, { error: 'hub unavailable' });
  }
}
