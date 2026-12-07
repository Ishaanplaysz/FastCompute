#!/usr/bin/env node
'use strict';
// fc - FastCompute from the command line. Talks to the running FastCompute app on this PC.
//
//   fc run <command...>   run <command> on your rented mini-PC with the files in this folder;
//                         output appears here live and new/changed files come back into this folder
//   fc status             your credits and what you rent
//
// Set FC_PROFILE (or pass --profile <name> before the command) to talk to a non-default profile.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
let profile = process.env.FC_PROFILE || 'default';
// --profile is fc's own only until the command after `run` starts: `fc run cargo build --profile release` keeps it for cargo.
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--profile') {
    profile = args[i + 1];
    args.splice(i, 2);
    break;
  }
  if (args[i] !== 'run' && args.slice(0, i).includes('run')) break;
}

function die(msg, code = 1) {
  process.stderr.write(`fc: ${msg}\n`);
  process.exit(code);
}

function control() {
  const root = process.env.FASTCOMPUTE_ROOT || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute');
  const file = path.join(root, 'profiles', profile, 'control.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return die('FastCompute is not running. Open the FastCompute app first.');
  }
}

function request(ctl, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1',
      port: ctl.port,
      path: urlPath,
      method,
      headers: {
        host: `127.0.0.1:${ctl.port}`,
        authorization: `Bearer ${ctl.token}`,
        ...(data && { 'content-type': 'application/json', 'content-length': data.length }),
      },
    }, resolve);
    req.on('error', (e) => reject(new Error(e.code === 'ECONNREFUSED' ? 'FastCompute is not running. Open the FastCompute app first.' : e.message)));
    if (data) req.write(data);
    req.end();
  });
}

async function callEngine(ctl, method, params) {
  const res = await request(ctl, 'POST', '/call', { method, params });
  let text = '';
  for await (const c of res) text += c;
  if (res.statusCode !== 200) throw new Error(`FastCompute said ${res.statusCode}`);
  const j = JSON.parse(text);
  if (j.error) throw new Error(j.error);
  return j.result;
}

// Server-sent events: calls onEvent(name, data) until the returned stop() is called.
async function events(ctl, onEvent) {
  const res = await request(ctl, 'GET', '/events');
  res.setEncoding('utf8');
  let buf = '';
  res.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const name = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (name && data) onEvent(name, JSON.parse(data));
    }
  });
  return () => res.destroy();
}

async function run(ctl, command) {
  if (!command) die('usage: fc run <command...>   e.g.  fc run python3 train.py', 2);
  const cwd = process.cwd();
  let jobId = null;
  const early = [];
  let finished = false;
  let stop = () => {};
  const onState = (data) => {
    const job = data.turbo?.jobs?.find((j) => j.id === jobId);
    if (!job || finished) return;
    if (['done', 'failed'].includes(job.state)) {
      finished = true;
      process.stderr.write(`\nfc: ${job.message}\n`);
      stop();
      process.exit(job.exitCode ?? (job.state === 'done' ? 0 : 1));
    } else if (job.state !== 'running') {
      process.stderr.write(`\rfc: ${job.message} ${job.progress ? `${job.progress}%` : ''}   `);
    }
  };
  stop = await events(ctl, (name, data) => {
    if (name === 'turbo.output') {
      if (!jobId) early.push(data);
      else if (data.jobId === jobId) process.stdout.write(data.data);
    } else if (name === 'state' && jobId) {
      onState(data);
    }
  });
  process.stderr.write(`fc: sending ${path.basename(cwd)} to your mini-PC…\n`);
  const r = await callEngine(ctl, 'turbo.sendJob', { preset: 'custom', command, baseDir: cwd, resultDir: cwd });
  jobId = r.jobId;
  for (const d of early) if (d.jobId === jobId) process.stdout.write(d.data);
}

async function status(ctl) {
  const s = await callEngine(ctl, 'app.getState', {});
  if (!s.user) {
    console.log('Not signed in. Open the FastCompute app and register.');
    return;
  }
  console.log(`${s.user.name || 'You'}: ${s.user.credits} credits`);
  const live = (s.rentals || []).filter((r) => !['ended', 'out_of_credit'].includes(r.state));
  if (!live.length) console.log('Renting nothing right now.');
  for (const r of live) console.log(`  ${r.kind} from ${r.host}: ${r.state} (${r.message})`);
}

(async () => {
  const [cmd, ...rest] = args;
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log('fc run <command...>   run a command on your mini-PC with this folder\nfc status             credits and rentals');
    return;
  }
  const ctl = control();
  if (cmd === 'run') await run(ctl, rest.join(' '));
  else if (cmd === 'status') await status(ctl);
  else die(`unknown command "${cmd}" (try: fc run, fc status)`, 2);
})().catch((e) => die(e.message));
