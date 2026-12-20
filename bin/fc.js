#!/usr/bin/env node
'use strict';
// fc - FastCompute from the command line. Talks to the running FastCompute app on this PC.
//
//   fc status             your credits and what you rent
//
// Set FC_PROFILE (or pass --profile <name>) to talk to a non-default profile.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
let profile = process.env.FC_PROFILE || 'default';
const profileAt = args.indexOf('--profile');
if (profileAt >= 0) {
  profile = args[profileAt + 1];
  args.splice(profileAt, 2);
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

// The app's control server: a named pipe (current apps) or a 127.0.0.1 port (older apps).
function request(ctl, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const where = ctl.pipe ? { socketPath: ctl.pipe } : { host: '127.0.0.1', port: ctl.port };
    const req = http.request({
      ...where,
      path: urlPath,
      method,
      headers: {
        host: ctl.pipe ? 'localhost' : `127.0.0.1:${ctl.port}`,
        authorization: `Bearer ${ctl.token}`,
        ...(data && { 'content-type': 'application/json', 'content-length': data.length }),
      },
    }, resolve);
    // ENOENT: the app's pipe is gone (it closed without cleaning up).
    req.on('error', (e) => reject(new Error(['ECONNREFUSED', 'ENOENT'].includes(e.code) ? 'FastCompute is not running. Open the FastCompute app first.' : e.message)));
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
  const [cmd] = args;
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log('fc status             credits and rentals');
    return;
  }
  const ctl = control();
  if (cmd === 'status') await status(ctl);
  else die(`unknown command "${cmd}" (try: fc status)`, 2);
})().catch((e) => die(e.message));
