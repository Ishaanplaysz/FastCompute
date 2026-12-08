'use strict';
// Uploads a big file to a GitHub release in many small parts at once, then starts the "Join release parts" workflow
// (.github/workflows/join-release-parts.yml), which joins the parts on GitHub, checks the size and SHA-256 and
// attaches the whole file to the release. Use it when one big upload from this PC is too slow (see RELEASING.md):
// one upload stream can be slow while many at once are fast.
//
// Usage: node scripts/upload-release-parts.js <file> --repo <owner/name> --release <release id>
//          [--name <asset name>] [--part-mb 4] [--concurrency 24] [--helper <helper draft id, to resume>] [--ref main]
//          (--parts <count> sets the number of parts instead of --part-mb)
// Token: GH_TOKEN or GITHUB_TOKEN (needs repo and workflow access). The token is never printed.
//
// A pool of uploads takes the parts from one queue, so fast connections take more parts. The last parts get smaller
// and smaller (down to 1/8 of --part-mb), so at the end all uploads finish close together instead of everyone waiting
// for a few big parts. Every try uses a new connection. A part that is much slower than the others is stopped and
// sent again on a new connection (a half-made copy on GitHub is deleted first). The join workflow reads one page of
// 100 assets, so there are at most 100 parts (the parts get bigger for big files).
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

const UA = 'fastcompute-release-parts';
const WORKFLOW = 'join-release-parts.yml';
const MB = 1024 * 1024;
const MAX_PARTS = 100; // the join workflow lists one page of 100 assets
const TAPER = 48; // the last 48 parts shrink step by step from the full part size to 1/8 of it
const JUDGE_AFTER = 15000; // a new connection gets this long before its speed is judged
const MAX_RESTARTS = 5; // slow tries stopped and started again, per part
const MAX_FAILURES = 8; // failed tries, per part
const STALL = 45000; // nothing sent for this long = a failed try

const args = process.argv.slice(2);
const opt = (key, def) => {
  const i = args.indexOf(`--${key}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const file = args[0];
const repo = opt('repo');
const target = opt('release');
const name = opt('name', path.basename(file || ''));
const partsWanted = opt('parts', null);
const partMb = Number(opt('part-mb', '4'));
const concurrency = Number(opt('concurrency', '24'));
const ref = opt('ref', 'main');
let helperId = opt('helper', null);
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toTimeString().slice(0, 8);
const say = (line) => console.log(`${stamp()} ${line}`);
const mb = (bytes) => (bytes / MB).toFixed(1);
const clock = (secs) => {
  const s = Math.max(0, Math.round(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const median = (xs) => {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const short = (text) => String(text).replace(/\s+/g, ' ').slice(0, 150);

const apiAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });

function request(method, url, { body, headers = {}, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method,
      timeout,
      agent: apiAgent,
      headers: {
        authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': UA,
        'x-github-api-version': '2022-11-28', ...headers,
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function api(method, p, body) {
  for (let attempt = 1; ; attempt += 1) {
    let wait = 2000 * attempt;
    try {
      const r = await request(method, `https://api.github.com${p}`, {
        body, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      });
      const limited = (r.status === 403 || r.status === 429) && (r.headers['retry-after'] || /rate limit/i.test(r.body));
      if ((r.status >= 500 || limited) && attempt < 6) {
        if (limited) wait = 1000 * Math.min(120, Number(r.headers['retry-after']) || 60);
        throw new Error(`HTTP ${r.status}`);
      }
      if (r.status >= 300) throw Object.assign(new Error(`${method} ${p}: HTTP ${r.status} ${r.body.slice(0, 300)}`), { final: true });
      return r.body ? JSON.parse(r.body) : null;
    } catch (e) {
      if (e.final || attempt >= 6) throw e;
      await sleep(wait);
    }
  }
}

async function listAssets(releaseId) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const batch = await api('GET', `/repos/${repo}/releases/${releaseId}/assets?per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

async function deleteAsset(id) {
  try {
    await api('DELETE', `/repos/${repo}/releases/assets/${id}`);
  } catch (e) {
    if (!/HTTP 404/.test(e.message)) throw e;
  }
}

async function eachLimit(items, limit, fn) {
  const list = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (list.length) await fn(list.shift());
  }));
}

// Part sizes: full-size parts, then (taper) TAPER parts that shrink step by step to 1/8 of the full size. The full
// size grows when needed to stay within MAX_PARTS. The same size and taper always give the same plan.
function planParts(total, full, taper) {
  if (!taper) {
    const head = Math.max(full, Math.ceil(total / MAX_PARTS));
    return { head, sizes: Array.from({ length: Math.ceil(total / head) }, (_, i) => Math.min(head, total - i * head)) };
  }
  for (let head = full; ; head = Math.ceil(head * 1.05)) {
    const sizes = [];
    let left = total;
    for (let i = 0; i < TAPER && left > 0; i += 1) {
      const s = Math.min(left, Math.round((head / 8) * 8 ** (i / TAPER)));
      sizes.push(s);
      left -= s;
    }
    while (left > 0) {
      const s = Math.min(left, head);
      sizes.push(s);
      left -= s;
    }
    if (sizes.length <= MAX_PARTS) return { head, sizes: sizes.reverse() };
  }
}

// One pass over the file: the SHA-256 of the whole file and of every part.
function hashFile(p, sizes) {
  return new Promise((resolve, reject) => {
    const whole = crypto.createHash('sha256');
    const partShas = [];
    let part = crypto.createHash('sha256');
    let inPart = 0;
    fs.createReadStream(p, { highWaterMark: MB })
      .on('data', (d) => {
        whole.update(d);
        for (let at = 0; at < d.length;) {
          const want = sizes[partShas.length] || Infinity;
          const take = Math.min(d.length - at, want - inPart);
          part.update(d.subarray(at, at + take));
          at += take;
          inPart += take;
          if (inPart === want) {
            partShas.push(part.digest('hex'));
            part = crypto.createHash('sha256');
            inPart = 0;
          }
        }
      })
      .on('end', () => {
        if (inPart > 0) partShas.push(part.digest('hex'));
        resolve({ sha: whole.digest('hex'), partShas });
      })
      .on('error', reject);
  });
}

let size = 0;
let parts = [];
const queue = [];
const active = new Set(); // part tries that are running now
const stats = { wire: 0, restarts: 0, failures: 0, resent: 0, rates: [], times: [] };
let stopping = false;

const assetOk = (asset, part) => asset.state === 'uploaded' && asset.size === part.length
  && (!asset.digest || asset.digest === `sha256:${part.sha}`);

function uploadOnce(part) {
  return new Promise((resolve) => {
    const t = { part, sent: 0, started: Date.now(), lastProgress: Date.now(), samples: [], why: null, slow: false };
    t.samples.push([t.started, 0]);
    let finished = false;
    const stream = fs.createReadStream(file, { start: part.start, end: part.end, highWaterMark: 64 * 1024 });
    const url = `https://uploads.github.com/repos/${repo}/releases/${helperId}/assets?name=${encodeURIComponent(part.name)}`;
    // agent: false = a new connection for every try, so a slow connection is never used again.
    const req = https.request(url, {
      method: 'POST',
      agent: false,
      headers: {
        authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': UA,
        'content-type': 'application/octet-stream', 'content-length': part.length,
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { data += d; });
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: data }));
      res.on('error', (e) => done({ status: 0, body: e.message }));
    });
    function done(r) {
      if (finished) return;
      finished = true;
      active.delete(t);
      stream.destroy();
      req.destroy();
      resolve({ ...r, try: t });
    }
    t.abort = (why) => {
      t.why = why;
      req.destroy(new Error(why));
    };
    // No traffic at all for 90 s (for example no answer after the last byte) counts as a failed try.
    req.setTimeout(90000, () => t.abort('no answer for 90 s'));
    req.on('error', (e) => done({ status: 0, body: e.message }));
    stream.on('data', (chunk) => {
      const more = req.write(chunk, (err) => {
        if (err) return;
        t.sent += chunk.length;
        t.lastProgress = Date.now();
        stats.wire += chunk.length;
      });
      if (!more) {
        stream.pause();
        req.once('drain', () => stream.resume());
      }
    });
    stream.on('end', () => req.end());
    stream.on('error', (e) => {
      req.destroy(e);
      done({ status: 0, body: e.message });
    });
    active.add(t);
  });
}

function partDone(part, t) {
  part.done = true;
  if (!t) return;
  const secs = Math.max(0.5, (Date.now() - t.started) / 1000);
  stats.times.push(secs);
  stats.rates.push(part.length / secs);
}

async function sendPart(part) {
  let failures = 0;
  let clean = true; // false: GitHub may hold a half-made copy with this name
  while (!stopping) {
    if (!clean) {
      const old = (await listAssets(helperId)).find((a) => a.name === part.name);
      if (old && assetOk(old, part)) {
        partDone(part, null);
        return;
      }
      if (old) await deleteAsset(old.id);
      clean = true;
    }
    const r = await uploadOnce(part);
    const t = r.try;
    let problem = r.status ? `HTTP ${r.status} ${short(r.body)}` : short(r.body);
    if (r.status === 201) {
      let asset = null;
      try {
        asset = JSON.parse(r.body);
      } catch {
        asset = null;
      }
      if (asset && assetOk(asset, part)) {
        partDone(part, t);
        return;
      }
      problem = 'GitHub holds a wrong copy';
    }
    clean = false;
    stats.resent += t.sent;
    if (t.slow) {
      part.restarts += 1;
      stats.restarts += 1;
      say(`${part.name}: ${Math.round(t.slowRate / 1024)} KB/s is much slower than the others, sending it again on a new connection`);
      continue;
    }
    failures += 1;
    stats.failures += 1;
    if (failures >= MAX_FAILURES) throw new Error(`${part.name} failed ${MAX_FAILURES} times (${problem})`);
    let wait = r.status === 422 ? 1 : Math.min(30, 3 * failures);
    if (r.status === 403 || r.status === 429) wait = Math.min(120, Number(r.headers && r.headers['retry-after']) || 60);
    say(`${part.name} try ${failures} failed (${problem}), again in ${wait} s`);
    await sleep(wait * 1000);
  }
}

async function uploadAll(list) {
  queue.push(...list);
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (!stopping && queue.length) {
      const part = queue.shift();
      try {
        await sendPart(part);
      } catch (e) {
        stopping = true;
        throw e;
      }
    }
  }));
}

function rateOf(t, now) {
  const [since, sentThen] = t.samples[0];
  const secs = (now - since) / 1000;
  return secs > 0 ? (t.sent - sentThen) / secs : 0;
}

// Stops tries that are much slower than the others, so they can start again on a new connection.
function judge(now) {
  const running = [...active].filter((t) => !t.why && t.sent < t.part.length);
  if (!running.length) return;
  const settled = running.filter((t) => now - t.started >= 10000).map((t) => rateOf(t, now));
  const typical = median(settled.concat(stats.rates.slice(-12)));
  if (!(typical > 0)) return;
  const usualTime = median(stats.times.slice(-20));
  let budget = Math.max(1, Math.floor(running.length / 8));
  const ranked = running.map((t) => {
    const rate = rateOf(t, now);
    return { t, rate, eta: (t.part.length - t.sent) / Math.max(rate, 1024) };
  }).sort((a, b) => b.eta - a.eta);
  for (const { t, rate, eta } of ranked) {
    if (budget <= 0) break;
    const age = (now - t.started) / 1000;
    if (age * 1000 < JUDGE_AFTER || t.part.restarts >= MAX_RESTARTS) continue;
    const again = t.part.length / typical + 4; // seconds for a new try at the usual speed
    if (eta < again + 10) continue; // starting again would not save much
    const muchSlower = rate < typical / 3;
    const holdsUpTheEnd = queue.length === 0 && eta > 2 * again;
    const overdue = usualTime > 0 && age > 3 * usualTime;
    if (muchSlower || holdsUpTheEnd || overdue) {
      t.slow = true;
      t.slowRate = rate;
      t.abort('slow');
      budget -= 1;
    }
  }
}

function watch(t0, skippedBytes) {
  const wireSamples = [[t0, stats.wire]];
  let lastPrint = t0;
  let lastJudge = t0;
  return setInterval(() => {
    const now = Date.now();
    wireSamples.push([now, stats.wire]);
    while (wireSamples.length > 2 && now - wireSamples[0][0] > 10000) wireSamples.shift();
    for (const t of active) {
      t.samples.push([now, t.sent]);
      while (t.samples.length > 2 && now - t.samples[0][0] > 12000) t.samples.shift();
      if (!t.why && t.sent < t.part.length && now - t.lastProgress > STALL) t.abort(`nothing sent for ${STALL / 1000} s`);
    }
    if (now - lastJudge >= 2000) {
      lastJudge = now;
      judge(now);
    }
    if (now - lastPrint < 3000) return;
    lastPrint = now;
    const [since, wireThen] = wireSamples[0];
    const speed = now > since ? (stats.wire - wireThen) / ((now - since) / 1000) : 0;
    const doneParts = parts.filter((p) => p.done);
    const have = doneParts.reduce((s, p) => s + p.length, 0) + [...active].reduce((s, t) => s + t.sent, 0);
    const average = (have - skippedBytes) / Math.max(1, (now - t0) / 1000);
    const left = speed > 0 ? clock((size - have) / speed) : '?';
    say(`${(100 * have / size).toFixed(1)}% (${mb(have)} of ${mb(size)} MB) | ${(speed / MB).toFixed(2)} MB/s now, `
      + `${(average / MB).toFixed(2)} MB/s average | ${doneParts.length}/${parts.length} parts done, `
      + `${active.size} uploading | about ${left} left`);
  }, 1000);
}

// Deletes extra or broken files from the helper draft and returns the parts that are not right on GitHub.
async function checkHelper() {
  const byName = new Map(parts.map((p) => [p.name, p]));
  const good = new Set();
  const extra = [];
  for (const a of await listAssets(helperId)) {
    const p = byName.get(a.name);
    if (p && assetOk(a, p)) good.add(p.name);
    else extra.push(a);
  }
  if (extra.length) {
    say(`Deleting ${extra.length} extra or broken files from the helper draft.`);
    await eachLimit(extra, 8, (a) => deleteAsset(a.id));
  }
  return parts.filter((p) => !good.has(p.name));
}

async function runWorkflow(sha) {
  const listRuns = async () => (await api('GET', `/repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`)).workflow_runs;
  const seen = new Set((await listRuns()).map((r) => r.id));
  const t0 = Date.now();
  await api('POST', `/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, {
    ref,
    inputs: {
      parts_release_id: String(helperId), target_release_id: String(target), name, sha256: sha, size: String(size),
    },
  });
  say('Started the "Join release parts" workflow on GitHub.');
  let run = null;
  for (let i = 0; i < 150 && !run; i += 1) {
    await sleep(3000);
    run = (await listRuns()).find((r) => !seen.has(r.id)) || null;
  }
  if (!run) throw new Error('The workflow run did not show up. Check the Actions tab.');
  say(`Workflow run: ${run.html_url}`);
  while (run.status !== 'completed') {
    await sleep(5000);
    run = await api('GET', `/repos/${repo}/actions/runs/${run.id}`);
  }
  if (run.conclusion !== 'success') throw new Error(`The workflow ended with "${run.conclusion}": ${run.html_url}`);
  say(`The workflow joined the parts and attached the file (${Math.round((Date.now() - t0) / 1000)} s).`);
}

(async () => {
  if (!file || !repo || !target) {
    console.error('Usage: node scripts/upload-release-parts.js <file> --repo <owner/name> --release <release id> [--part-mb 4] [--concurrency 24] [--helper <id>]');
    process.exit(2);
  }
  if (!token) {
    console.error('Set GH_TOKEN (or GITHUB_TOKEN) first.');
    process.exit(2);
  }
  const partsCount = partsWanted === null ? null : Number(partsWanted);
  if (!/^\d+$/.test(String(target)) || (helperId !== null && !/^\d+$/.test(String(helperId)))
      || !/^[A-Za-z0-9._-]+$/.test(name) || !(partMb >= 1)
      || (partsCount !== null && !(Number.isInteger(partsCount) && partsCount >= 1 && partsCount <= MAX_PARTS))
      || !(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 64)) {
    console.error(`Check --release and --helper (numbers), the file name (letters, numbers, . _ -), --part-mb (1 or more), --parts (1 to ${MAX_PARTS}) and --concurrency (1 to 64).`);
    process.exit(2);
  }
  const started = Date.now();
  size = fs.statSync(file).size;
  if (!size) throw new Error('The file is empty.');

  let helper = null;
  let helperAssets = [];
  if (helperId) {
    helper = await api('GET', `/repos/${repo}/releases/${helperId}`);
    if (!helper.draft || !String(helper.tag_name).startsWith('upload-parts-') || String(helper.id) === String(target)) {
      helperId = null;
      throw new Error(`Release ${helper.id} is not a helper draft made by this script, so it is not used.`);
    }
    helperAssets = await listAssets(helperId);
  }
  // A helper draft remembers its part plan, so a resumed upload keeps the parts that are already there.
  const oldBody = (helper && helper.body) || '';
  const rememberedBytes = /part-bytes: (\d+)/.exec(oldBody);
  const firstPart = helperAssets.find((a) => a.name === `${name}.part001` && a.state === 'uploaded');
  let full = partsCount ? Math.ceil(size / partsCount) : Math.round(partMb * MB);
  let taper = !partsCount;
  if (rememberedBytes) {
    full = Number(rememberedBytes[1]);
    taper = /part-taper: yes/.test(oldBody);
  } else if (firstPart) {
    full = firstPart.size; // a helper made by the older version of this script: equal parts
    taper = false;
  }
  const plan = planParts(size, full, taper);

  const { sha, partShas } = await hashFile(file, plan.sizes);
  if (partShas.length !== plan.sizes.length) throw new Error('The file changed while it was read.');
  let offset = 0;
  parts = plan.sizes.map((length, i) => {
    const part = {
      name: `${name}.part${String(i + 1).padStart(3, '0')}`, start: offset, end: offset + length - 1, length,
      sha: partShas[i], restarts: 0, done: false, skipped: false,
    };
    offset += length;
    return part;
  });
  say(`${name}: ${mb(size)} MB (${size} bytes), sha256 ${sha}`);
  say(`${parts.length} parts of up to ${mb(Math.max(...plan.sizes))} MB${taper ? ` (the last ones smaller, down to ${mb(parts[parts.length - 1].length)} MB)` : ''}, `
    + `up to ${Math.min(concurrency, parts.length)} at once`);

  const release = await api('GET', `/repos/${repo}/releases/${target}`);
  const existing = release.assets.find((a) => a.name === name);
  if (existing && existing.state === 'uploaded' && existing.size === size && existing.digest === `sha256:${sha}`) {
    say(`The release already has this exact file (${existing.browser_download_url}). Nothing to do.`);
    return;
  }

  const helperBody = `Holds the parts of ${name} until the "Join release parts" workflow attaches the whole file to `
    + `release ${target}.\n\nsize: ${size}\nsha256: ${sha}\npart-bytes: ${plan.head}\npart-taper: ${taper ? 'yes' : 'no'}`;
  if (!helper) {
    helper = await api('POST', `/repos/${repo}/releases`, {
      tag_name: `upload-parts-${Date.now()}`,
      name: `Upload helper for ${name} (deleted automatically)`,
      body: helperBody,
      draft: true,
    });
    helperId = helper.id;
  } else {
    // Parts of another file (same name, new build) are not reused.
    const sameFile = !/sha256: [0-9a-f]{64}/.test(helper.body || '') || (helper.body || '').includes(`sha256: ${sha}`);
    const byName = new Map(parts.map((p) => [p.name, p]));
    const stale = [];
    for (const a of helperAssets) {
      const p = byName.get(a.name);
      if (p && sameFile && assetOk(a, p)) {
        p.done = true;
        p.skipped = true;
      } else {
        stale.push(a);
      }
    }
    if (stale.length) {
      say(`Deleting ${stale.length} unfinished or old parts from the helper draft.`);
      await eachLimit(stale, 8, (a) => deleteAsset(a.id));
    }
    if (helper.body !== helperBody) {
      // A draft keeps its tag only if tag_name is sent again.
      await api('PATCH', `/repos/${repo}/releases/${helperId}`, { tag_name: helper.tag_name, body: helperBody });
    }
    say(`${parts.filter((p) => p.skipped).length} of ${parts.length} parts were already uploaded.`);
  }
  say(`Helper draft release: ${helperId} (to resume after a problem, run the same command with --helper ${helperId})`);

  const skippedBytes = parts.reduce((s, p) => s + (p.skipped ? p.length : 0), 0);
  const t0 = Date.now();
  const timer = watch(t0, skippedBytes);
  try {
    for (let pass = 1; ; pass += 1) {
      await uploadAll(parts.filter((p) => !p.done));
      const bad = await checkHelper();
      if (!bad.length) break;
      if (pass >= 3) throw new Error(`${bad.length} parts are still missing or wrong on GitHub.`);
      say(`${bad.length} parts are missing or wrong on GitHub, sending them again.`);
      for (const p of bad) p.done = false;
    }
  } finally {
    clearInterval(timer);
  }
  const secs = Math.max(0.001, (Date.now() - t0) / 1000);
  const sent = size - skippedBytes;
  say(`Uploaded ${mb(sent)} MB in ${Math.round(secs)} s = ${(sent / MB / secs).toFixed(2)} MB/s `
    + `(${parts.filter((p) => !p.skipped).length} parts; ${stats.restarts} slow tries started again, `
    + `${stats.failures} failed tries, ${mb(stats.resent)} MB sent again).`);

  await runWorkflow(sha);

  const after = await api('GET', `/repos/${repo}/releases/${target}`);
  const asset = after.assets.find((a) => a.name === name);
  if (!asset || asset.state !== 'uploaded' || asset.size !== size || (asset.digest && asset.digest !== `sha256:${sha}`)) {
    throw new Error('The release does not show the right file. Check it on GitHub.');
  }
  say(`Done in ${clock((Date.now() - started) / 1000)}: ${asset.name}, ${asset.size} bytes, ${asset.digest || 'no digest'}`);
})().catch((e) => {
  say(`Failed: ${e.message}`);
  if (helperId) say(`To resume, run the same command again with --helper ${helperId}`);
  process.exit(1);
});
