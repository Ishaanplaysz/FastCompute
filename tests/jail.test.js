'use strict';
// The second lock around a rented PC's program (scripts/fc-jail.cs, engine/vm/jail.js). Windows' own cmd.exe stands in
// for QEMU here; QEMU itself is tried in the lock by jail.js on every PC, and by scripts/vm-smoke.js. cmd's "type" lists
// the folder first, which the lock refuses, so "for /f" reads the files.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const jail = require('../engine/vm/jail');
const lowrights = require('../engine/vm/lowrights');

const windows = { skip: process.platform !== 'win32' };
const system = (name) => path.join(process.env.SystemRoot, 'System32', name);
let dir, exe;

test.before(async () => {
  if (windows.skip) return;
  const base = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'test'); // only this user, Windows and administrators
  fs.mkdirSync(base, { recursive: true });
  dir = fs.mkdtempSync(path.join(base, 'jail-'));
  exe = path.join(dir, 'fc-jail.exe');
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
    '/nologo', '/warnaserror', '/target:winexe', '/platform:x64', `/out:${exe}`, path.join(__dirname, '..', 'scripts', 'fc-jail.cs'),
  ], { windowsHide: true });
  for (const name of ['pc1', 'pc2']) {
    fs.mkdirSync(path.join(dir, name));
    await lowrights.prepareFolder(path.join(dir, name));
  }
});
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

function file(name, text = `inside ${name}`) {
  fs.writeFileSync(path.join(dir, name), text);
  return path.join(dir, name);
}

function lock(pc, command, files = {}) {
  const named = Object.entries(files).flatMap(([kind, list]) => list.flatMap((f) => [`--${kind}`, f]));
  return spawn(exe, ['run', '--sid', jail.sidFor(pc), '--sid', jail.READERS, '--dir', path.join(dir, pc), ...named,
    '--', system('cmd.exe'), '/d', '/c', command], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

async function locked(...args) {
  const child = lock(...args);
  let out = '';
  child.stderr.on('data', (d) => { out += d; });
  const [code] = await once(child, 'close');
  return { code, out };
}

const read = (pc, f, files) => locked(pc, `for /f %i in (${f}) do @echo %i`, files);
const grant = (kind, sid, target) => spawnSync(exe, ['grant', `${kind}=${sid}=${target}`], { encoding: 'utf8', windowsHide: true });
const rules = (target, sid) => execFileSync(system('icacls.exe'), [target], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter((l) => l.includes(sid));

test('a locked program opens the files it was given and no others', windows, async () => {
  const disk = file('pc1\\disk.txt');
  const seed = file('pc1\\seed.txt');
  const image = file('image.txt');
  const files = { write: [disk], read: [seed], shared: [image] };
  const unnamed = file('pc1\\unnamed.txt');
  const secret = file('private.txt');
  const other = file('pc2\\disk.txt');
  assert.match((await read('pc2', other, { write: [other] })).out, /^inside/);
  for (const f of [disk, seed, image]) assert.match((await read('pc1', f, files)).out, /^inside/, f);
  for (const f of [unnamed, secret, other]) assert.doesNotMatch((await read('pc1', f, files)).out, /inside/, f);

  await locked('pc1', `echo changed>${disk}`, files);
  assert.equal(fs.readFileSync(disk, 'utf8').trim(), 'changed');
  const added = path.join(dir, 'pc1', 'added.txt');
  for (const f of [seed, image, other, added]) assert.notEqual((await locked('pc1', `echo changed>${f}`, files)).code, 0, f);
  for (const f of [seed, image, other]) assert.match(fs.readFileSync(f, 'utf8'), /^inside /, f);
  assert.equal(fs.existsSync(added), false);
});

test('a locked program starts no other program and learns nothing from the environment', windows, async () => {
  const r = await locked('pc1', `${system('whoami.exe')} & set`);
  assert.doesNotMatch(r.out, new RegExp(`\\\\${process.env.USERNAME}\\r?$`, 'im'));
  assert.match(r.out, /^TEMP=/m);
  assert.doesNotMatch(r.out, /^(USERNAME|USERPROFILE|APPDATA|LOCALAPPDATA|COMPUTERNAME)=/mi);
});

test('a rule goes on one plain file, once, and only for a lock', windows, () => {
  const sid = jail.sidFor('pc1');
  const target = file('rules.txt');
  const before = rules(target, ':(').length;
  assert.equal(grant('read', sid, target).status, 0);
  assert.equal(grant('write', sid, target).status, 0);
  assert.equal(grant('write', sid, target).status, 0);
  assert.equal(rules(target, sid).length, 1);
  assert.equal(rules(target, ':(').length, before + 1, 'the rules it had stay');

  assert.equal(grant('read', 'S-1-1-0', target).status, 97, 'everyone is not a lock');
  assert.equal(rules(target, 'S-1-1-0').length, 0);

  const secret = file('secret.txt');
  const second = path.join(dir, 'pc1', 'second-name.txt');
  fs.linkSync(secret, second);
  const r = grant('write', sid, second);
  assert.equal(r.status, 97);
  assert.match(r.stderr, /is not a plain file/);
  assert.equal(rules(secret, sid).length, 0);
});

test('the locked program ends when FastCompute does', windows, async () => {
  const child = lock('pc1', 'for /l %i in (1,0,2) do @rem');
  const [line] = await once(child.stdout, 'data');
  const { pid } = JSON.parse(/^FCJAIL (\{.*\})/.exec(line)[1]);
  assert.equal(process.kill(pid, 0), true);
  child.stdin.end(); // Windows closes it when FastCompute ends, however that happens
  await once(child, 'close');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a busy PC gets the same lock once more, only a refusal gets a weaker one', async () => {
  const busy = () => Object.assign(new Error('no answer'), { busy: true });
  const refused = () => new Error('access is denied');
  const tries = async (...answers) => {
    const tried = [];
    const words = await jail.strongest(async (w) => {
      tried.push(jail.WORDS.indexOf(w));
      const e = answers.shift();
      if (e) throw e;
    }, () => {}).catch((e) => e.message);
    return { tried, got: jail.WORDS.indexOf(words) };
  };
  assert.deepEqual(await tries(busy(), null), { tried: [0, 0], got: 0 });
  assert.deepEqual(await tries(refused(), null), { tried: [0, 1], got: 1 });
  assert.deepEqual(await tries(busy(), busy(), busy(), busy()), { tried: [0, 0, 1, 2], got: -1 }); // one second try in all
});

test('every rented PC has a lock of its own', () => {
  assert.equal(jail.sidFor('a'), jail.sidFor('a'));
  assert.equal(new Set([jail.sidFor('a'), jail.sidFor('b'), jail.READERS]).size, 3);
  assert.match(jail.sidFor('a'), /^S-1-9(-\d+){7}$/);
});
