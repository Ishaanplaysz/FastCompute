'use strict';
// The PC's Google sign-in flow and the page the browser shows at the end, with a pretend Google.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { googleSignIn, firstName } = require('../engine/google-auth');

async function fakeGoogle(t, claims) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const p = new URLSearchParams(body);
      const payload = { sub: '123', email: 'ishaan@example.com', name: 'Ishaan Nandargi', given_name: 'Ishaan', nonce: server.nonce, ...claims };
      const jwt = ['{"alg":"none"}', JSON.stringify(payload), 'sig'].map((s) => Buffer.from(s).toString('base64url')).join('.');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(p.get('code') === 'good-code' ? { id_token: jwt } : { error: 'invalid_grant' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, client: { clientId: 'id', clientSecret: 'secret', authUri: `${base}/auth`, tokenUri: `${base}/token` } };
}

// A pretend browser: Google answers at once with `query` (code or error) on the app's 127.0.0.1 address.
function browser(google, query) {
  let page;
  const openBrowser = (url) => {
    const u = new URL(url);
    google.server.nonce = u.searchParams.get('nonce');
    const back = new URL(u.searchParams.get('redirect_uri'));
    back.search = new URLSearchParams({ state: u.searchParams.get('state'), ...query }).toString();
    page = fetch(back).then(async (r) => ({ headers: r.headers, html: await r.text() }));
  };
  return { openBrowser, page: () => page };
}

test('signed in: the page waits for FastCompute and greets the person by first name', async (t) => {
  const google = await fakeGoogle(t, {});
  const b = browser(google, { code: 'good-code' });
  let finished = null;
  const r = await googleSignIn({
    client: google.client,
    openBrowser: b.openBrowser,
    finish: async (g) => {
      finished = g.profile;
      return { name: 'Ishaan Nandargi' };
    },
  });
  assert.equal(finished.email, 'ishaan@example.com');
  assert.deepEqual(r.finished, { name: 'Ishaan Nandargi' });
  const { headers, html } = await b.page();
  assert.match(html, /You're signed in!/);
  assert.match(html, /Welcome, Ishaan\./);
  assert.match(html, /close this tab/);
  assert.doesNotMatch(html, /<script|https?:\/\//, 'no scripts and nothing loaded from outside');
  assert.match(headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(headers.get('cache-control'), 'no-store');
});

test('a name with HTML in it is shown as text', async (t) => {
  const google = await fakeGoogle(t, { given_name: '<img src=x onerror=alert(1)>' });
  const b = browser(google, { code: 'good-code' });
  await googleSignIn({ client: google.client, openBrowser: b.openBrowser, finish: async () => ({}) });
  const { html } = await b.page();
  assert.ok(!html.includes('<img'));
  assert.match(html, /Welcome, &lt;img src=x onerror=alert\(1\)&gt;\./);
});

test('cancelled, failed and slow sign-ins', async (t) => {
  const google = await fakeGoogle(t, {});

  let b = browser(google, { error: 'access_denied' });
  await assert.rejects(googleSignIn({ client: google.client, openBrowser: b.openBrowser, finish: async () => ({}) }), /cancelled/);
  assert.match((await b.page()).html, /Sign-in was cancelled/);

  b = browser(google, { code: 'good-code' });
  await assert.rejects(googleSignIn({
    client: google.client, openBrowser: b.openBrowser, finish: async () => { throw new Error('the hub needs an update'); },
  }), /the hub needs an update/);
  assert.match((await b.page()).html, /Something went wrong/);

  b = browser(google, { code: 'bad-code' });
  await assert.rejects(googleSignIn({ client: google.client, openBrowser: b.openBrowser, finish: async () => ({}) }), /invalid_grant/);
  assert.match((await b.page()).html, /Something went wrong/);

  // FastCompute takes longer than the page waits: the page says "Almost done!", sign-in still completes.
  b = browser(google, { code: 'good-code' });
  const r = await googleSignIn({
    client: google.client,
    openBrowser: b.openBrowser,
    finishWaitMs: 50,
    finish: () => new Promise((resolve) => setTimeout(() => resolve({ name: 'Late' }), 300)),
  });
  assert.match((await b.page()).html, /Almost done!/);
  assert.deepEqual(r.finished, { name: 'Late' });

  // A request from another page with the wrong state is refused.
  b = browser(google, { code: 'good-code' });
  const wrongState = (url) => {
    const u = new URL(url);
    const back = new URL(u.searchParams.get('redirect_uri'));
    back.search = `code=good-code&state=${crypto.randomBytes(8).toString('hex')}`;
    fetch(back).catch(() => {});
  };
  await assert.rejects(googleSignIn({ client: google.client, openBrowser: wrongState, finish: async () => ({}) }), /state mismatch/);
});

test('first names', () => {
  assert.equal(firstName('Ishaan', 'Ishaan Nandargi'), 'Ishaan');
  assert.equal(firstName('', '  Ishaan   Nandargi '), 'Ishaan');
  assert.equal(firstName(null, ''), null);
});
