'use strict';
// Google sign-in for a desktop app: opens the browser and receives the answer on a one-time
// 127.0.0.1 address. Protected with PKCE, a random state and a nonce.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest();

function loadGoogleClient(file) {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = json.installed || json.web;
  if (!c || !c.client_id || !c.client_secret) throw new Error('the Google client file is missing client_id/client_secret');
  return {
    clientId: c.client_id,
    clientSecret: c.client_secret,
    authUri: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUri: c.token_uri || 'https://oauth2.googleapis.com/token',
  };
}

function decodeJwtPayload(jwt) {
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
}

// ------------------------------------------------------------------ the page the browser shows at the end
// Same design as the phone app's page. No scripts and nothing loaded from outside (see PAGE_HEADERS).

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// "Ishaan" from Google's given name, or the first word of the full name.
function firstName(givenName, fullName) {
  const given = String(givenName || '').trim();
  if (given) return given.slice(0, 40);
  const first = String(fullName || '').trim().split(/\s+/)[0];
  return first ? first.slice(0, 40) : null;
}

const PAGE_TEXT = {
  ok: { title: "You're signed in!", text: 'You can close this tab now and go back to FastCompute.' },
  finishing: { title: 'Almost done!', text: 'FastCompute is finishing your sign-in. You can close this tab now.' },
  cancelled: { title: 'Sign-in was cancelled', text: 'You can close this tab and try again in FastCompute.' },
  error: { title: 'Something went wrong', text: 'Please close this tab and try again in FastCompute.' },
};

const PAGE_HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FastCompute</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:"Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,Roboto,sans-serif;color:#e6edf3;background:radial-gradient(900px 520px at 15% -10%,rgba(47,129,247,.22),transparent 60%),radial-gradient(800px 520px at 110% 110%,rgba(63,185,80,.16),transparent 60%),#0b0f14}
.card{width:100%;max-width:440px;padding:40px 32px 28px;border-radius:22px;text-align:center;background:linear-gradient(180deg,rgba(28,34,44,.92),rgba(18,22,29,.92));border:1px solid rgba(240,246,252,.10);box-shadow:0 30px 80px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.04);animation:rise .55s cubic-bezier(.2,.8,.2,1) both}
.brand{display:inline-flex;align-items:center;gap:8px;color:#8b949e;font-size:14px;font-weight:600;margin-bottom:28px}
.badge{position:relative;width:96px;height:96px;margin:0 auto 22px}
.halo{position:absolute;inset:0;border-radius:50%;background:rgba(63,185,80,.25);animation:halo 2.4s ease-out .9s infinite}
.badge svg{position:relative;width:96px;height:96px}
.ring{fill:rgba(63,185,80,.12);stroke:#3fb950;stroke-width:4;stroke-dasharray:283;stroke-dashoffset:283;animation:draw .7s ease-out .15s forwards}
.mark{fill:none;stroke:#3fb950;stroke-width:6;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:91;stroke-dashoffset:91;animation:draw .45s ease-out .75s forwards}
.bad .halo{background:rgba(248,81,73,.22)}.bad .ring{fill:rgba(248,81,73,.10);stroke:#f85149}.bad .mark{stroke:#f85149}
h1{margin:0 0 10px;font-size:27px;line-height:1.2;font-weight:700}
.hello{margin:0 0 6px;font-size:18px;color:#c9d1d9}
p{margin:0;font-size:15px;line-height:1.55;color:#8b949e}
.tip{margin-top:22px;font-size:13px;color:#6e7681}
kbd{display:inline-block;min-width:22px;padding:2px 7px;border-radius:6px;border:1px solid rgba(240,246,252,.16);border-bottom-width:2px;background:rgba(240,246,252,.06);color:#c9d1d9;font:600 12px "Segoe UI",system-ui,sans-serif}
.foot{margin-top:26px;padding-top:18px;border-top:1px solid rgba(240,246,252,.08);font-size:12.5px;color:#6e7681}
@keyframes rise{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:none}}
@keyframes draw{to{stroke-dashoffset:0}}
@keyframes halo{0%{transform:scale(.85);opacity:.9}100%{transform:scale(1.6);opacity:0}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}.ring,.mark{stroke-dashoffset:0}.halo{display:none}}
</style></head><body>`;

const PAGE_BRAND = '<div class="brand"><svg width="20" height="20" viewBox="0 0 64 64" aria-hidden="true"><rect x="2" y="2" width="60" height="60" rx="14" fill="#1f6feb"/><path d="M36.5 10 L17.5 35.5 H30 L26.5 54 L46.5 27.5 H34 Z" fill="#fff"/></svg>FastCompute</div>';
const TICK = 'M30 52 L44 66 L71 37';
const CROSS = 'M34 34 L66 66 M66 34 L34 66';

// kind: 'ok' | 'finishing' | 'cancelled' | 'error'. name is only used on the 'ok' page ("Welcome, Ishaan.").
function signInPage(kind, name = null) {
  const page = PAGE_TEXT[kind] || PAGE_TEXT.error;
  const good = kind === 'ok' || kind === 'finishing';
  const hello = kind === 'ok' && name ? `<p class="hello">Welcome, ${escapeHtml(name)}.</p>` : '';
  return `${PAGE_HEAD}<main class="card ${good ? 'ok' : 'bad'}">${PAGE_BRAND}`
    + `<div class="badge"><div class="halo"></div><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="ring" cx="50" cy="50" r="45"/><path class="mark" d="${good ? TICK : CROSS}"/></svg></div>`
    + `<h1>${page.title}</h1>${hello}<p>${page.text}</p>`
    + '<p class="tip">Tip: press <kbd>Ctrl</kbd> + <kbd>W</kbd> to close this tab.</p>'
    + '<div class="foot">Private by design: other people only see an alias like Host #A7F3.</div></main></body></html>';
}

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  connection: 'close',
};

function sendPage(res, kind, name = null) {
  if (!res || res.writableEnded || res.destroyed) return;
  res.writeHead(200, PAGE_HEADERS);
  res.end(signInPage(kind, name));
}

// finish(result) runs after Google said yes and before the browser page answers (it signs in to FastCompute),
// so the page can say "Welcome, Ishaan." or that something went wrong. If it takes longer than finishWaitMs the
// page says "Almost done!" and sign-in carries on in the app.
async function googleSignIn({ client, openBrowser, finish = null, timeoutMs = 5 * 60 * 1000, finishWaitMs = 20000 }) {
  const verifier = b64url(crypto.randomBytes(48));
  const state = b64url(crypto.randomBytes(24));
  const rawNonce = b64url(crypto.randomBytes(24));
  const hashedNonce = sha256(rawNonce).toString('hex'); // Google gets the hash, Supabase gets the raw nonce

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const redirectUri = `http://127.0.0.1:${server.address().port}`;

  const authUrl = new URL(client.authUri);
  authUrl.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    code_challenge: b64url(sha256(verifier)),
    code_challenge_method: 'S256',
    state,
    nonce: hashedNonce,
    prompt: 'select_account',
  }).toString();

  let pageRes = null; // the browser's request; answered once sign-in has finished
  let timer;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('sign-in timed out')), timeoutMs);
      server.on('request', (req, res) => {
        res.on('error', () => {});
        const url = new URL(req.url, redirectUri);
        if (pageRes || url.pathname !== '/' || (!url.searchParams.has('code') && !url.searchParams.has('error'))) {
          res.writeHead(404, { connection: 'close' });
          res.end();
          return;
        }
        if (url.searchParams.get('state') !== state) {
          sendPage(res, 'error');
          reject(new Error('sign-in failed (state mismatch)'));
          return;
        }
        const error = url.searchParams.get('error');
        if (error) {
          sendPage(res, error === 'access_denied' ? 'cancelled' : 'error');
          reject(new Error(error === 'access_denied' ? 'sign-in was cancelled' : `sign-in failed: ${error}`));
          return;
        }
        pageRes = res;
        resolve(url.searchParams.get('code'));
      });
      Promise.resolve(openBrowser(authUrl.toString())).catch(reject);
    }).finally(() => {
      clearTimeout(timer);
      server.close(); // stops listening; the held browser request stays open
    });

    const res = await fetch(client.tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(30000),
    });
    const tok = await res.json().catch(() => ({}));
    if (!res.ok || !tok.id_token) throw new Error(tok.error_description || tok.error || 'Google sign-in failed');
    const claims = decodeJwtPayload(tok.id_token);
    if (claims.nonce !== hashedNonce) throw new Error('sign-in failed (nonce mismatch)');
    const result = {
      idToken: tok.id_token,
      rawNonce,
      profile: { sub: claims.sub, email: claims.email || null, name: claims.name || '', givenName: claims.given_name || '', picture: claims.picture || null },
    };
    if (!finish) {
      sendPage(pageRes, 'ok', firstName(result.profile.givenName, result.profile.name));
      pageRes = null;
      return result;
    }

    const finishing = Promise.resolve().then(() => finish(result));
    let waitTimer;
    const outcome = await Promise.race([
      finishing.then(() => 'ok', () => 'error'),
      new Promise((resolve) => {
        waitTimer = setTimeout(() => resolve('finishing'), finishWaitMs);
      }),
    ]);
    clearTimeout(waitTimer);
    const done = outcome === 'ok' ? await finishing : null;
    sendPage(pageRes, outcome, firstName(result.profile.givenName, done?.name || result.profile.name));
    pageRes = null;
    return { ...result, finished: await finishing }; // throws if signing in to FastCompute failed
  } catch (e) {
    sendPage(pageRes, 'error');
    throw e;
  } finally {
    server.close();
  }
}
// Downloads a profile picture into a data: URL so the UI never loads remote content.
async function fetchAvatar(url) {
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) return null;
  const big = url.replace(/=s\d+(-c)?$/, '=s192-c');
  const res = await fetch(big, { redirect: 'follow' });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !/^image\/(png|jpeg|webp|gif)/.test(type)) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 1_000_000) return null;
  return `data:${type.split(';')[0]};base64,${buf.toString('base64')}`;
}

module.exports = { loadGoogleClient, googleSignIn, fetchAvatar, decodeJwtPayload, signInPage, firstName, escapeHtml };
