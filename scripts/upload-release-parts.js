'use strict';
// Uploads a big file to a GitHub release in parts, many at once, then starts the "Join release parts" workflow
// (.github/workflows/join-release-parts.yml), which joins the parts on GitHub, checks the size and SHA-256 and
// attaches the whole file to the release. Use it when one big upload from this PC is too slow (see RELEASING.md).
//
// Usage: node scripts/upload-release-parts.js <file> --repo <owner/name> --release <release id>
//          [--name <asset name>] [--parts 16] [--helper <helper draft id, to resume>] [--ref main]
// Token: GH_TOKEN or GITHUB_TOKEN (needs repo and workflow access). The token is never printed.
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

const UA = 'fastcompute-release-parts';
const WORKFLOW = 'join-release-parts.yml';
const args = process.argv.slice(2);
const opt = (key, def) => {
  const i = args.indexOf(`--${key}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const file = args[0];
const repo = opt('repo');
const target = opt('release');
const name = opt('name', path.basename(file || ''));
const partCount = Number(opt('parts', '16'));
const ref = opt('ref', 'main');
let helperId = opt('helper', null);
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toTimeString().slice(0, 8);
const say = (line) => console.log(`${stamp()} ${line}`);

function request(method, url, { body, headers = {}, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method,
      timeout,
      headers: {
        authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': UA,
        'x-github-api-version': '2022-11-28', ...headers,
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function api(method, p, body) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const r = await request(method, `https://api.github.com${p}`, {
        body, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      });
      if (r.status >= 500 && attempt < 5) throw new Error(`HTTP ${r.status}`);
      if (r.status >= 300) throw Object.assign(new Error(`${method} ${p}: HTTP ${r.status} ${r.body.slice(0, 300)}`), { final: true });
      return r.body ? JSON.parse(r.body) : null;
    } catch (e) {
      if (e.final || attempt >= 5) throw e;
      await sleep(3000 * attempt);
    }
  }
}

function sha256(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function uploadPart(part) {
  return new Promise((resolve) => {
    let finished = false;
    let checkAt = Date.now();
    let sentAtCheck = 0;
    let timer = null;
    part.sent = 0;
    const stream = fs.createReadStream(file, { start: part.start, end: part.end, highWaterMark: 64 * 1024 });
    const done = (r) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      stream.destroy();
      resolve(r);
    };
    const url = `https://uploads.github.com/repos/${repo}/releases/${helperId}/assets?name=${encodeURIComponent(part.name)}`;
    const req = https.request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': UA,
        'content-type': 'application/octet-stream', 'content-length': part.length,
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { data += d; });
      res.on('end', () => done({ status: res.statusCode, body: data }));
      res.on('error', (e) => done({ status: 0, body: e.message }));
    });
    // No answer for 5 minutes (for example after the last byte) counts as a failed try.
    req.setTimeout(300000, () => req.destroy(new Error('no answer for 5 minutes')));
    req.on('error', (e) => done({ status: 0, body: e.message }));
    timer = setInterval(() => {
      if (Date.now() - checkAt < 60000) return;
      if (part.sent - sentAtCheck < 10 * 1024 && part.sent < part.length) req.destroy(new Error('stalled'));
      checkAt = Date.now();
      sentAtCheck = part.sent;
    }, 5000);
    stream.on('data', (chunk) => {
      if (!req.write(chunk, () => { part.sent += chunk.length; })) {
        stream.pause();
        req.once('drain', () => stream.resume());
      }
    });
    stream.on('end', () => req.end());
    stream.on('error', (e) => {
      req.destroy(e);
      done({ status: 0, body: e.message });
    });
  });
}

async function sendPart(part) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      const assets = await api('GET', `/repos/${repo}/releases/${helperId}/assets?per_page=100`);
      const old = assets.find((a) => a.name === part.name);
      if (old && old.state === 'uploaded' && old.size === part.length) {
        part.sent = part.length;
        return;
      }
      if (old) await api('DELETE', `/repos/${repo}/releases/assets/${old.id}`);
      const r = await uploadPart(part);
      if (r.status === 201) {
        part.sent = part.length;
        return;
      }
      say(`${part.name} try ${attempt}: ${r.status ? `HTTP ${r.status}` : 'failed'} ${String(r.body).replace(/\s+/g, ' ').slice(0, 150)}`);
    } catch (e) {
      say(`${part.name} try ${attempt}: ${e.message}`);
    }
    await sleep(10000 * attempt);
  }
  throw new Error(`${part.name} failed 8 times`);
}

async function runWorkflow(sha, size) {
  const listRuns = async () => (await api('GET', `/repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`)).workflow_runs;
  const seen = new Set((await listRuns()).map((r) => r.id));
  await api('POST', `/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, {
    ref,
    inputs: {
      parts_release_id: String(helperId), target_release_id: String(target), name, sha256: sha, size: String(size),
    },
  });
  say('Started the "Join release parts" workflow on GitHub.');
  let run = null;
  for (let i = 0; i < 90 && !run; i += 1) {
    await sleep(5000);
    run = (await listRuns()).find((r) => !seen.has(r.id)) || null;
  }
  if (!run) throw new Error('The workflow run did not show up. Check the Actions tab.');
  say(`Workflow run: ${run.html_url}`);
  while (run.status !== 'completed') {
    await sleep(10000);
    run = await api('GET', `/repos/${repo}/actions/runs/${run.id}`);
  }
  if (run.conclusion !== 'success') throw new Error(`The workflow ended with "${run.conclusion}": ${run.html_url}`);
  say('The workflow joined the parts and attached the file.');
}

(async () => {
  if (!file || !repo || !target) {
    console.error('Usage: node scripts/upload-release-parts.js <file> --repo <owner/name> --release <release id> [--parts 16]');
    process.exit(2);
  }
  if (!token) {
    console.error('Set GH_TOKEN (or GITHUB_TOKEN) first.');
    process.exit(2);
  }
  if (!/^\d+$/.test(String(target)) || !/^[A-Za-z0-9._-]+$/.test(name) || !(partCount >= 1 && partCount <= 99)) {
    console.error('Check --release (a number), the file name (letters, numbers, . _ -) and --parts (1 to 99).');
    process.exit(2);
  }
  const size = fs.statSync(file).size;
  const sha = await sha256(file);
  say(`${name}: ${size} bytes, sha256 ${sha}`);

  const release = await api('GET', `/repos/${repo}/releases/${target}`);
  const existing = release.assets.find((a) => a.name === name);
  if (existing && existing.state === 'uploaded' && existing.size === size && existing.digest === `sha256:${sha}`) {
    say(`The release already has this exact file (${existing.browser_download_url}). Nothing to do.`);
    return;
  }

  if (!helperId) {
    const helper = await api('POST', `/repos/${repo}/releases`, {
      tag_name: `upload-parts-${Date.now()}`,
      name: `Upload helper for ${name} (deleted automatically)`,
      body: `Holds the parts of ${name} until the "Join release parts" workflow attaches the whole file to release ${target}.`,
      draft: true,
    });
    helperId = helper.id;
  }
  say(`Helper draft release: ${helperId} (to resume after a problem, add --helper ${helperId})`);

  const partSize = Math.ceil(size / partCount);
  const parts = [];
  for (let i = 0; i * partSize < size; i += 1) {
    const start = i * partSize;
    const end = Math.min(size, start + partSize) - 1;
    parts.push({ name: `${name}.part${String(i + 1).padStart(3, '0')}`, start, end, length: end - start + 1, sent: 0 });
  }

  const t0 = Date.now();
  let lastSent = 0;
  let lastAt = t0;
  const progress = setInterval(() => {
    const sent = parts.reduce((s, p) => s + p.sent, 0);
    const now = Date.now();
    const kbps = Math.round((sent - lastSent) / 1024 / ((now - lastAt) / 1000));
    const doneParts = parts.filter((p) => p.sent === p.length).length;
    say(`${(100 * sent / size).toFixed(1)}% (${(sent / 1048576).toFixed(1)} of ${(size / 1048576).toFixed(1)} MB), ${kbps} KB/s, ${doneParts}/${parts.length} parts done`);
    lastSent = sent;
    lastAt = now;
  }, 15000);
  try {
    await Promise.all(parts.map(sendPart));
  } finally {
    clearInterval(progress);
  }
  const secs = (Date.now() - t0) / 1000;
  say(`All ${parts.length} parts uploaded in ${Math.round(secs)} s (${Math.round(size / 1024 / secs)} KB/s).`);

  await runWorkflow(sha, size);

  const after = await api('GET', `/repos/${repo}/releases/${target}`);
  const asset = after.assets.find((a) => a.name === name);
  if (!asset || asset.state !== 'uploaded' || asset.size !== size || (asset.digest && asset.digest !== `sha256:${sha}`)) {
    throw new Error('The release does not show the right file. Check it on GitHub.');
  }
  say(`Done: ${asset.name}, ${asset.size} bytes, ${asset.digest || 'no digest'}`);
})().catch((e) => {
  say(`Failed: ${e.message}`);
  process.exit(1);
});
