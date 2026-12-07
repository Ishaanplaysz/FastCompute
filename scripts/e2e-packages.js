'use strict';
// End-to-end check of "Add to My Computer" on one PC: a local hub plus two engines, "alice" (shares a mini-PC,
// her GPU and storage) and "bob" (adds RAM / GPU / storage parts and sends them work packages).
//   node scripts/dev.mjs node scripts/e2e-packages.js [--real-vm] [--keep]
//
// Pretend mode (default): alice's mini-PCs are the in-process test SSH server (engine/roles/fake-minipc.js), extended
// here to really run commands with Git Bash inside a sandbox folder and to speak SFTP, so packages, Python, tar and
// /proc sampling are real. --real-vm boots real QEMU mini-PCs instead (about 30 s each).
// Scratch files go to %LOCALAPPDATA%\FastCompute\dev\e2e-packages (removed at the end unless --keep).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { utils: sshUtils } = require('ssh2');
const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const fakeModule = require('../engine/roles/fake-minipc');
const { termsVersion: TERMS_VERSION, rulesVersion: RULES } = require('../engine/legal').load();
const AGREE = { version: TERMS_VERSION, ageGroup: 'adult' }; // the test person agrees to the Terms
const HOST = require('../engine/legal').load().hostVersion; // the host promise before sharing is turned on

const REAL = process.argv.includes('--real-vm');
const KEEP = process.argv.includes('--keep');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const step = (msg) => console.log(`\n=== [${stamp()}] ${msg}`);
const notes = [];

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

function check(ok, what) {
  if (!ok) throw new Error(`check failed: ${what}`);
  console.log(`  ok: ${what}`);
}

// ---------------------------------------------------------------- a pretend mini-PC that really runs commands

const BASH = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].find((p) => fs.existsSync(p)) || null;
function findPython() {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || /WindowsApps/i.test(dir)) continue; // skip the Microsoft Store stub
    for (const name of ['python.exe', 'python3.exe']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}
const msys = (p) => p.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`).replace(/\\/g, '/');

function makeSandboxMiniPC(scratch) {
  const { FakeMiniPC } = fakeModule;
  const { STATUS_CODE, flagsToString } = sshUtils.sftp;
  const shim = path.join(scratch, 'shim');
  fs.mkdirSync(shim, { recursive: true });
  const python = findPython();
  if (python) fs.writeFileSync(path.join(shim, 'python3'), `#!/bin/sh\nexec "${msys(python)}" "$@"\n`);
  const env = { ...process.env, PATH: `${shim}${path.delimiter}${process.env.PATH}`, CHERE_INVOKING: '1' };
  delete env.NODE_PATH;

  return class SandboxMiniPC extends FakeMiniPC {
    constructor(opts) {
      super(opts);
      this.root = path.join(scratch, `vm-${String(opts.id).slice(0, 8)}`);
      fs.mkdirSync(path.join(this.root, 'home', 'fc', 'data'), { recursive: true });
      this.children = new Set();
    }

    local(remote) {
      const parts = path.posix.normalize(`/${String(remote)}`).split('/').filter(Boolean);
      if (parts.includes('..')) throw new Error('bad path');
      return path.join(this.root, ...parts);
    }

    onClient(client) {
      this.clients.add(client);
      client.on('close', () => this.clients.delete(client));
      client.on('error', () => {});
      client.on('authentication', (ctx) => {
        const k = this.renterKey;
        if (ctx.method === 'publickey' && ctx.username === 'fc' && ctx.key.algo === k.type && ctx.key.data.equals(k.getPublicSSH())) {
          if (ctx.signature && !k.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ctx.reject();
          return ctx.accept();
        }
        return ctx.reject(['publickey']);
      });
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept();
          session.on('exec', (acc, _rej, info) => this.exec(acc(), info.command));
          session.on('sftp', (acc) => this.sftp(acc(), STATUS_CODE, flagsToString));
          session.on('shell', (acc) => this.shell(acc()));
          session.on('pty', (acc) => acc && acc());
        });
      });
    }

    exec(ch, command) {
      if (/fc-unlock/.test(command)) {
        super.exec(ch, command);
        return;
      }
      const mapped = command.split('/home/fc').join(`${msys(this.root)}/home/fc`);
      const child = spawn(BASH, ['-c', mapped], { cwd: path.join(this.root, 'home', 'fc'), env, windowsHide: true });
      this.children.add(child);
      let open = true;
      ch.on('close', () => {
        open = false;
        if (child.exitCode === null) killTree(child);
      });
      child.stdout.on('data', (d) => open && ch.write(d));
      child.stderr.on('data', (d) => open && ch.stderr.write(d));
      child.on('error', (e) => {
        if (open) ch.stderr.write(`${e.message}\n`);
      });
      child.on('close', (code) => {
        this.children.delete(child);
        if (!open) return;
        ch.exit(code === null ? 1 : code);
        ch.end();
      });
    }

    sftp(s, STATUS, toFlags) {
      const handles = new Map();
      let next = 1;
      const H = (n) => {
        const b = Buffer.alloc(4);
        b.writeUInt32BE(n);
        return b;
      };
      const get = (h) => handles.get(h.readUInt32BE(0));
      const fail = (id, e) => s.status(id, e && e.code === 'ENOENT' ? STATUS.NO_SUCH_FILE : STATUS.FAILURE, String((e && e.message) || 'failed'));
      const attrs = (st) => ({ mode: st.mode, uid: 1000, gid: 1000, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
      const guard = (fn) => (id, ...args) => {
        try {
          fn(id, ...args);
        } catch (e) {
          fail(id, e);
        }
      };
      s.on('OPEN', guard((id, name, flags) => {
        const fd = fs.openSync(this.local(name), toFlags(flags) || 'r');
        const n = next++;
        handles.set(n, fd);
        s.handle(id, H(n));
      }));
      s.on('READ', guard((id, h, offset, length) => {
        const buf = Buffer.alloc(length);
        const n = fs.readSync(get(h), buf, 0, length, offset);
        if (!n) s.status(id, STATUS.EOF);
        else s.data(id, buf.subarray(0, n));
      }));
      s.on('WRITE', guard((id, h, offset, data) => {
        fs.writeSync(get(h), data, 0, data.length, offset);
        s.status(id, STATUS.OK);
      }));
      s.on('FSTAT', guard((id, h) => s.attrs(id, attrs(fs.fstatSync(get(h))))));
      s.on('CLOSE', guard((id, h) => {
        fs.closeSync(get(h));
        handles.delete(h.readUInt32BE(0));
        s.status(id, STATUS.OK);
      }));
      for (const ev of ['STAT', 'LSTAT']) s.on(ev, guard((id, p) => s.attrs(id, attrs(fs.statSync(this.local(p))))));
      for (const ev of ['FSETSTAT', 'SETSTAT']) s.on(ev, (id) => s.status(id, STATUS.OK));
      s.on('MKDIR', guard((id, p) => {
        fs.mkdirSync(this.local(p));
        s.status(id, STATUS.OK);
      }));
      s.on('REMOVE', guard((id, p) => {
        fs.unlinkSync(this.local(p));
        s.status(id, STATUS.OK);
      }));
      s.on('REALPATH', guard((id, p) => {
        const abs = path.posix.normalize(`/${p}`);
        s.name(id, [{ filename: abs, longname: abs, attrs: {} }]);
      }));
      s.on('close', () => {
        for (const fd of handles.values()) fs.closeSync(fd);
        handles.clear();
      });
    }

    async stop() {
      for (const c of this.children) killTree(c);
      await super.stop();
    }
  };
}

// Stops a pretend mini-PC's command and everything it started (Git Bash -> python -> bash -> sleep ...).
// Only ever called with child processes this script spawned itself.
function killTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  const r = require('node:child_process').spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  if (r.status !== 0) child.kill();
}

// ---------------------------------------------------------------- the test

async function main() {
  const devDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute', 'dev', 'e2e-packages');
  const scratch = path.join(devDir, `run-${Date.now()}`);
  fs.mkdirSync(scratch, { recursive: true });
  const results = path.join(scratch, 'Results');
  const realFake = !REAL && !!BASH;
  if (realFake) fakeModule.FakeMiniPC = makeSandboxMiniPC(scratch);
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const mk = (name) => {
    const bridge = createStandaloneBridge({});
    bridge.gpuInfo = async () => ({ supported: true, name: 'Test GPU' });
    bridge.gpuRun = async (job) => ({ text: `pretend ${job.demo} done`, gpuSeconds: 1.5, ...(job.demo === 'fractal' ? { image: PNG } : {}) });
    bridge.openPath = async () => {};
    const e = new Engine({
      profileName: name,
      config: {
        root: path.join(scratch, 'profiles'),
        vendorDir: path.join(defaultRoot(), 'vendor'),
        hub: { mode: 'local', url: hub.url },
        transport: 'tcp',
        fakeVm: !REAL,
        resultsDir: results,
      },
      bridge,
      log: (l) => {
        if (!/^sync:/.test(l)) console.log(`  [${stamp()} ${name}] ${l}`);
      },
    });
    e.on('toast', (t) => console.log(`  [${stamp()} ${name}] toast ${t.kind}: ${t.text}`));
    engines.push(e);
    return e;
  };
  const stopping = new Map(); // engine -> its stop() promise
  const cleanup = async () => {
    // renters first: a host's listener waits for open tunnels to close
    for (const e of engines.slice().reverse()) await (stopping.get(e) || e.stop()).catch(() => {});
    await hub.close().catch(() => {});
    if (!KEEP) {
      try {
        // async rm retries EBUSY (a pretend mini-PC's last command may still be finishing)
        await require('node:fs/promises').rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } catch (e) {
        console.log(`  note: could not delete the scratch folder ${scratch}: ${e.message}`);
      }
    } else console.log(`  kept scratch folder: ${scratch}`);
  };

  try {
    step(`start hub and two engines (${REAL ? 'REAL mini-PCs' : realFake ? 'pretend mini-PCs that run commands with Git Bash' : 'pretend mini-PCs'})`);
    if (!REAL && !BASH) notes.push('Git Bash was not found, so program packages could not run in pretend mode.');
    const alice = mk('alice');
    const bob = mk('bob');
    await alice.start();
    await bob.start();
    await alice.signInDev('alice', AGREE);
    await bob.signInDev('bob', AGREE);
    const computer = () => bob.state().computer;
    const partOf = (id) => computer().parts.find((p) => p.id === id);
    const pkgOf = (id) => computer().packages.find((p) => p.id === id);
    const doneOf = async (id, ms) => waitFor(async () => {
      const p = pkgOf(id);
      return p && p.state !== 'running' && p;
    }, ms, `package ${id}`);
    let out = '';
    bob.on('computer.output', (d) => { out += d.data; });
    check(computer().ready === true && /Task Manager/.test(computer().note), 'bob sees the page state and the Task Manager note');

    step('alice shares a mini-PC, her GPU and storage');
    // Add to My Computer only lists "Share a part" offers.
    await alice.call('sharing.update', { part: 'ram', enabled: true, agreeHost: HOST, ramGb: 2 });
    await alice.call('sharing.update', { part: 'gpu', enabled: true, agreeHost: HOST });
    await alice.call('sharing.update', { part: 'storage', enabled: true, agreeHost: HOST, gb: 6 });
    await waitFor(() => alice.hostRole.ready('minipc') && alice.hostRole.ready('gpu') && alice.hostRole.ready('storage'), REAL ? 20 * 60000 : 30000, 'alice ready to host');

    step('bob looks for a 2 GB RAM part');
    const ramOffers = await waitFor(async () => {
      bob.syncNow();
      const r = await bob.call('computer.offers', { kind: 'ram', amount: 2 });
      return r.recommended.length && r;
    }, 30000, 'a RAM offer');
    const rec = ramOffers.recommended[0];
    console.log(`  recommended: ${rec.hosts.join(' + ')} trust ${rec.trust}, ${JSON.stringify(rec.perHour)} per hour, spec ${JSON.stringify(rec.spec)}`);
    check(typeof rec.perHour === 'number' && rec.perHour > 0 && !('accepts' in rec), 'the offer shows one price in credits');
    check(rec.cashHours === false && rec.hoursPerHour === 1, 'this RAM part does not take Cash hours (off unless the host turns it on)');
    check(ramOffers.balance === bob.state().user.credits && ramOffers.cashHours === 0, `the page shows bob's balance (${ramOffers.balance} credits, ${ramOffers.cashHours} Cash hours)`);
    check(rec.spec.cores === 1 && rec.spec.ramGb === 2 && rec.spec.diskGb === 1, 'a RAM part is 2 GB + 1 core + 1 GB disk');

    step('bob adds the RAM part');
    const added = await bob.call('computer.addPart', { agreeRules: RULES, kind: 'ram', amount: 2, offerIds: rec.offerIds });
    const ramId = added.partId;
    let last = '';
    await waitFor(async () => {
      const p = partOf(ramId);
      const now = p ? `${p.state}: ${p.message}` : 'not visible yet';
      if (now !== last) {
        console.log(`  bob sees: ${now}`);
        last = now;
      }
      if (p && p.state === 'error') throw new Error(p.message);
      return p && p.state === 'ready';
    }, REAL ? 6 * 60000 : 60000, 'the RAM part to be ready');
    const raw = bob.renterRole.renting.find((r) => r.rental_id === ramId);
    check(raw && raw.purpose === 'ram' && raw.pay_with === 'platform', `the hub rental has purpose 'ram' and is paid with credits (got ${raw && raw.purpose}, ${raw && raw.pay_with})`);
    check(Number(raw.spec.cores) === 1 && Number(raw.spec.disk_gb) === 1, 'the hub gave it 1 free core and the smallest disk');
    const ram = partOf(ramId);
    console.log(`  part: ${ram.name} ${ram.size} @ ${ram.host}, up to ${ram.rate} credits/hour, tools ${ram.tools.join(', ')}`);

    step('live graph: bob opens the page');
    await bob.call('computer.watch', { on: true });
    if (REAL || realFake) {
      await waitFor(() => {
        const p = partOf(ramId);
        return p && p.live === 'live' && p.graph.points.length >= 2 && p.numbers.cpuPct !== null;
      }, REAL ? 60000 : 30000, 'live samples from the mini-PC');
      const p = partOf(ramId);
      console.log(`  ${p.graph.label}: ${p.graph.points.join(', ')} ${p.graph.unit} (max ${p.graph.max}); CPU ${p.numbers.cpuPct.toFixed(1)}%; ${p.liveText}`);
      check(p.numbers.memTotalGb > 0, 'memory total came from the mini-PC');
    } else {
      notes.push('Live /proc samples were not checked (no Git Bash).');
    }

    if (REAL || realFake) {
      step('package 1: run a Python program on a whole folder (one package there, one back)');
      const project = path.join(scratch, 'project');
      const longDir = `${'a-long-folder-name/'.repeat(5)}deeper`;
      // one path segment over 100 characters cannot use a plain ustar header, so it needs pax both ways
      const longName = 'a-file-name-that-is-longer-than-one-hundred-characters-so-the-package-needs-a-pax-header-to-hold-it.txt';
      const unicode = REAL ? 'données-é' : 'data';
      for (const [rel, data] of [
        ['main.py', [
          'import os, pathlib',
          'print("hello from the part")',
          'open("result.txt", "w").write(str(6 * 7))',
          'pathlib.Path("out/sub").mkdir(parents=True, exist_ok=True)',
          'open("out/sub/new.txt", "w").write(open("input.csv").read().upper())',
          `open(${JSON.stringify(`${longDir}/note.txt`)}, "a").write("changed")`,
          `open(${JSON.stringify(longName)}, "a").write(" and back")`,
        ].join('\n')],
        ['input.csv', 'a,b\n1,2\n'],
        [`${unicode}/unchanged.txt`, 'this file does not change, so it must not come back'],
        [`${longDir}/note.txt`, 'long path '],
        [longName, 'there'],
      ]) {
        fs.mkdirSync(path.dirname(path.join(project, ...rel.split('/'))), { recursive: true });
        fs.writeFileSync(path.join(project, ...rel.split('/')), data);
      }
      fs.mkdirSync(path.join(project, 'empty-folder'));
      const { packageId } = await bob.call('computer.send', { tool: 'program', partId: ramId, folder: project });
      const seen = [];
      const pkg = await waitFor(async () => {
        const p = pkgOf(packageId);
        const active = p && p.steps.find((s) => s.state === 'active');
        if (active && seen[seen.length - 1] !== active.id) seen.push(active.id);
        return p && p.state !== 'running' && p;
      }, REAL ? 180000 : 60000, 'the program package');
      console.log(`  package ${pkg.state}: ${pkg.message}\n  steps seen: ${seen.join(' -> ')}`);
      console.log(`  steps now: ${pkg.steps.map((s) => `${s.label}${s.detail ? ` (${s.detail})` : ''} [${s.state}]`).join(' | ')}`);
      if (pkg.state !== 'done') throw new Error(`program package ${pkg.state}: ${pkg.message}\n${pkg.output}`);
      const got = fs.readFileSync(path.join(pkg.resultPath, 'result.txt'), 'utf8');
      check(got === '42', `result.txt came back with "${got}"`);
      check(fs.readFileSync(path.join(pkg.resultPath, 'out', 'sub', 'new.txt'), 'utf8').replace(/\r\n/g, '\n') === 'A,B\n1,2\n', 'a new file in new sub-folders came back');
      check(fs.readFileSync(path.join(pkg.resultPath, ...longDir.split('/'), 'note.txt'), 'utf8') === 'long path changed', 'a changed file with a long path came back');
      check(fs.readFileSync(path.join(pkg.resultPath, longName), 'utf8') === 'there and back', `a ${longName.length}-character file name went there and back (pax headers)`);
      check(!fs.existsSync(path.join(pkg.resultPath, unicode)) && !fs.existsSync(path.join(pkg.resultPath, 'input.csv')), 'files that did not change stayed on the part');
      check(pkg.resultPath.startsWith(results), `results went to the Results folder (${path.basename(pkg.resultPath)})`);
      check(/hello from the part/.test(fs.readFileSync(path.join(pkg.resultPath, 'output.txt'), 'utf8')), 'output.txt has what the program printed');
      check(/hello from the part/.test(out), 'live output arrived as computer.output events');
      check(pkg.steps.map((s) => s.id).join(',') === 'packing,sending,opening,computing,packing-results,receiving,unpacking,saved', 'the steps are Packing -> Sending -> Opening -> Computing -> Packing results -> Bringing back -> Unpacking -> Saved');
      check(pkg.steps.every((s) => s.state === 'done'), 'every step is done');
      check(/^5 files \u2192 1 package, /.test(pkg.steps[0].detail) && pkg.packageBytes.in > 0 && pkg.packageBytes.out > 0, `one package each way: ${pkg.steps[0].detail}; back: ${pkg.steps[4].detail}`);
      check(partOf(ramId).packagesDone === 1, 'the part counts 1 package done');
      const tempLeft = fs.existsSync(bob.profile.path('package-temp')) ? fs.readdirSync(bob.profile.path('package-temp')) : [];
      check(!tempLeft.length, 'both temporary packages were deleted on this PC');
      const { execText } = require('../engine/packages');
      const guestLeft = async () => {
        const s = bob.renterRole.sessions.get(ramId);
        const r = await execText(s.conn, 'ls -A /home/fc/data/fc-packages 2>/dev/null; ls -A /home/fc/data | grep "^\\.fc-"; true', 60000);
        return r.out.trim();
      };
      await waitFor(async () => (await guestLeft()) === '', 20000, 'the package files on the part to be deleted');
      check(true, 'the package files and job folder on the part were deleted');

      step('package 2: compress a folder on the RAM part');
      const photos = path.join(scratch, 'photos');
      fs.mkdirSync(path.join(photos, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(photos, 'a.txt'), 'A'.repeat(5000));
      fs.writeFileSync(path.join(photos, 'sub', 'b.txt'), 'B'.repeat(5000));
      const z = await bob.call('computer.send', { tool: 'zip', partId: ramId, folder: photos });
      const zp = await doneOf(z.packageId, REAL ? 120000 : 60000);
      if (zp.state !== 'done') throw new Error(`zip package ${zp.state}: ${zp.message}\n${zp.output}`);
      const archive = fs.readdirSync(zp.resultPath).find((f) => /^photos\.(zip|tar\.gz)$/.test(f));
      check(!!archive, `the archive came back: ${archive} (${fs.statSync(path.join(zp.resultPath, archive)).size} bytes)`);
      if (archive.endsWith('.tar.gz')) notes.push('This pretend mini-PC has no zip program, so Compress used tar.gz (the real mini-PC has zip).');

      step('package 3: a program that fails');
      const bad = await bob.call('computer.send', { tool: 'program', partId: ramId, command: 'echo oops; exit 3' });
      const bp = await doneOf(bad.packageId, 60000);
      console.log(`  ${bp.state}: ${bp.message} | ${bp.steps.map((s) => `${s.id}[${s.state}]`).join(' ')}`);
      check(bp.state === 'failed' && bp.exitCode === 3 && /code 3/.test(bp.message) && bp.canRetry, 'the failure says the exit code and can be retried');
      check(bp.steps.find((s) => s.id === 'computing').state === 'failed' && bp.steps.find((s) => s.id === 'saved').state === 'done', 'Computing is marked failed, the output still came back');
      check(fs.existsSync(path.join(bp.resultPath, 'output.txt')), 'output.txt is kept for a failed program');

      step('Turbo uses the same one-package transfer');
      const tdir = path.join(scratch, 'turbo-job');
      fs.mkdirSync(tdir, { recursive: true });
      fs.writeFileSync(path.join(tdir, 'hello.py'), 'print("turbo says hi")\nopen("result.txt", "w").write(str(6 * 7))\n');
      const tres = path.join(scratch, 'turbo-result');
      fs.mkdirSync(tres, { recursive: true });
      let tout = '';
      bob.on('turbo.output', (d) => { tout += d.data; });
      const { jobId } = await bob.call('turbo.sendJob', { files: [path.join(tdir, 'hello.py')], preset: 'python', resultDir: tres });
      const job = await waitFor(() => {
        const j = bob.state().turbo.jobs.find((x) => x.id === jobId);
        return j && ['done', 'failed'].includes(j.state) && j;
      }, REAL ? 180000 : 60000, 'the Turbo job');
      console.log(`  Turbo job ${job.state}: ${job.message}`);
      check(job.state === 'done' && fs.readFileSync(path.join(tres, 'result.txt'), 'utf8') === '42' && /turbo says hi/.test(tout), 'Turbo result came back and its output streamed');

      step('fc run: results land in the folder it was started in');
      const { startControlServer } = require('../engine/control');
      const ctl = startControlServer({ engine: bob, file: bob.profile.path('control.json') });
      await ctl.ready;
      fs.writeFileSync(path.join(tdir, 'result.txt'), 'old');
      const fcr = await new Promise((resolve) => {
        const p = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'fc.js'), '--profile', 'bob', 'run', 'python3 hello.py && ls -la > listing.txt'], {
          cwd: tdir, env: { ...process.env, FASTCOMPUTE_ROOT: path.join(scratch, 'profiles') }, windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        p.stdout.on('data', (d) => { stdout += d; });
        p.stderr.on('data', (d) => { stderr += d; });
        const timer = setTimeout(() => p.kill(), REAL ? 180000 : 60000);
        p.on('exit', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      ctl.close();
      console.log(`  fc exit ${fcr.status}; stdout: ${fcr.stdout.trim()}; last stderr: ${fcr.stderr.trim().split('\n').slice(-1)[0]}`);
      check(fcr.status === 0 && /turbo says hi/.test(fcr.stdout), 'fc run printed the program output and exited 0');
      check(fs.readFileSync(path.join(tdir, 'result.txt'), 'utf8') === '42' && fs.existsSync(path.join(tdir, 'listing.txt')), 'changed and new files came back into the current folder');
    }

    step('wrong part for a tool');
    const wrong = await bob.call('computer.send', { tool: 'video', partId: ramId, files: [__filename] }).then(() => null, (e) => e.message);
    check(/needs a CPU part/.test(String(wrong)), `video on a RAM part is refused: "${wrong}"`);

    step('bob adds a GPU part with Cash hours (alice says yes) and sends GPU packages');
    await alice.call('sharing.update', { part: 'gpu', acceptCashHours: true });
    await hub.db.query('update profiles set cash_hours_milli = 2000 where id = $1', [bob.user.id]);
    await bob.freshSync();
    const gpuOffers = await waitFor(async () => {
      bob.syncNow();
      const r = await bob.call('computer.offers', { kind: 'gpu', amount: 1 });
      return r.recommended[0]?.cashHours && r;
    }, 30000, 'a GPU offer that takes Cash hours');
    check(gpuOffers.recommended.length > 0 && gpuOffers.cashHours === 2, `GPU offer: ${gpuOffers.recommended[0].hosts[0]} ${gpuOffers.recommended[0].gpuName || ''}, takes Cash hours (bob has ${gpuOffers.cashHours})`);
    const stOfferNo = await bob.call('computer.addPart', { agreeRules: RULES, kind: 'storage', amount: 5, offerIds: ['x'], payWith: 'cash_hours' }).then(() => null, (e) => e.message);
    check(/credits only/.test(String(stOfferNo)), `storage can't be paid with Cash hours: "${stOfferNo}"`);
    const gpu = await bob.call('computer.addPart', { kind: 'gpu', amount: 1, offerIds: gpuOffers.recommended[0].offerIds, payWith: 'cash_hours' });
    check(gpu.state === 'requested', 'the GPU part waits for the host to say yes');
    await bob.freshSync();
    check(partOf(gpu.partId)?.state === 'requested' && partOf(gpu.partId).expiresAt && partOf(gpu.partId).payWith === 'cash_hours',
      `bob sees: ${partOf(gpu.partId)?.state}: ${partOf(gpu.partId)?.message}`);
    const early = await bob.call('computer.send', { tool: 'gpu-speed', partId: gpu.partId }).then(() => null, (e) => e.message);
    check(/not said yes/.test(String(early)), `no packages before the host says yes: "${early}"`);
    await alice.freshSync();
    await alice.call('rental.answer', { rentalId: gpu.partId, accept: true });
    await waitFor(async () => {
      await bob.freshSync();
      return partOf(gpu.partId)?.state === 'ready';
    }, 30000, 'the GPU part');
    check(partOf(gpu.partId).rate === 1, 'a Cash-hours part costs 1 Cash hour per hour');
    const speed = await bob.call('computer.send', { tool: 'gpu-speed', partId: gpu.partId });
    const sp = await doneOf(speed.packageId, 120000);
    if (sp.state !== 'done') throw new Error(`GPU package ${sp.state}: ${sp.message}`);
    check(/pretend speedtest done|TFLOPS|speed/i.test(fs.readFileSync(path.join(sp.resultPath, 'result.txt'), 'utf8')), `GPU speed test came back: "${sp.message}"`);
    const render = await bob.call('computer.send', { tool: 'gpu-render', partId: gpu.partId });
    const rp = await doneOf(render.packageId, 120000);
    if (rp.state !== 'done') throw new Error(`GPU render ${rp.state}: ${rp.message}`);
    const png = fs.readFileSync(path.join(rp.resultPath, 'render.png'));
    check(png.subarray(1, 4).toString() === 'PNG', `render.png saved (${png.length} bytes)`);
    check(Number.isFinite(partOf(gpu.partId).numbers.gpuSeconds) && partOf(gpu.partId).packagesDone === 2, `the GPU part counts 2 packages (${partOf(gpu.partId).numbers.gpuSeconds} GPU-seconds measured by the host)`);

    step('bob adds storage and stores a file');
    const stOffers = await bob.call('computer.offers', { kind: 'storage', amount: 5 });
    check(stOffers.recommended.length > 0, `storage choice: ${stOffers.recommended[0].hosts.join(' + ')} (${stOffers.recommended[0].copies} copy)`);
    const st = await bob.call('computer.addPart', { agreeRules: RULES, kind: 'storage', amount: 5, offerIds: stOffers.recommended[0].offerIds });
    await waitFor(async () => {
      await bob.freshSync();
      return partOf('storage')?.state === 'ready';
    }, 30000, 'the storage part');
    const secretFile = path.join(scratch, 'notes.bin');
    const secret = require('node:crypto').randomBytes(300000);
    fs.writeFileSync(secretFile, secret);
    const secondFile = path.join(scratch, 'diary.txt');
    fs.writeFileSync(secondFile, 'dear diary\n');
    const store = await bob.call('computer.send', { tool: 'store', partId: st.partId, files: [secretFile, secondFile] });
    const stp = await doneOf(store.packageId, 60000);
    console.log(`  ${stp.state}: ${stp.message} | ${stp.steps.map((s) => `${s.label}${s.detail ? ` (${s.detail})` : ''} [${s.state}]`).join(' | ')}`);
    const stored = bob.state().storage.files;
    check(stp.state === 'done' && stored.length === 1 && stored[0].name === 'notes + 1 more.tar.gz', `the 2 files went to storage as ONE package: ${stored.map((f) => f.name).join(', ')}`);
    check(stp.canFetch && partOf('storage').numbers.usedGb > 0 && partOf('storage').numbers.files === 1, `storage part shows ${partOf('storage').numbers.usedGb} GB used of ${partOf('storage').numbers.quotaGb} GB`);
    const back = await bob.call('computer.fetch', { packageId: store.packageId });
    const fp = await waitFor(() => {
      const p = pkgOf(back.packageId);
      return p && p.state !== 'running' && p.steps.some((s) => s.id === 'saved') && p;
    }, 60000, 'the files to come back');
    console.log(`  ${fp.state}: ${fp.message} | ${fp.steps.map((s) => `${s.id}[${s.state}]`).join(' ')}`);
    check(fp.state === 'done' && fs.readFileSync(path.join(fp.resultPath, 'notes.bin')).equals(secret)
      && fs.readFileSync(path.join(fp.resultPath, 'diary.txt'), 'utf8') === 'dear diary\n', 'Get files back brought the package back and opened it');

    step('bob stops the GPU and storage parts');
    await bob.call('computer.removePart', { partId: gpu.partId });
    await bob.call('computer.removePart', { partId: 'storage' });
    await waitFor(async () => {
      await bob.freshSync();
      return partOf(gpu.partId)?.state === 'ended' && partOf('storage')?.state === 'ended';
    }, 30000, 'the parts to stop');
    console.log(`  GPU: ${partOf(gpu.partId).message}  storage: ${partOf('storage').message}`);
    await bob.call('computer.dismissPart', { partId: gpu.partId });
    check(!partOf(gpu.partId), 'a stopped part can be removed from the list');

    if (REAL || realFake) {
      step('disconnect safety: the host goes away while a package runs');
      const long = await bob.call('computer.send', { tool: 'program', partId: ramId, command: 'echo working; sleep 15; echo never' });
      await waitFor(() => pkgOf(long.packageId)?.steps.some((s) => s.id === 'computing' && s.state === 'active'), 60000, 'the long package to start computing');
      const aliceDevice = alice.identity.deviceId;
      stopping.set(alice, alice.stop()); // like closing the app: her mini-PCs stop at once
      await sleep(1000);
      const watchLog = setInterval(() => {
        const s = bob.renterRole.sessions.get(ramId);
        const p = pkgOf(long.packageId);
        console.log(`  [${stamp()}] session ${s ? s.state : 'none'} conn=${s && s.conn ? 'yes' : 'no'}; package ${p && p.state} / ${p && p.message}`);
      }, 3000);
      const lp = await doneOf(long.packageId, 150000).finally(() => clearInterval(watchLog));
      console.log(`  package: ${lp.state}: ${lp.message}`);
      check(lp.state === 'offline' && /went offline/.test(lp.message) && /safe on your PC/.test(lp.message) && lp.canRetry, 'the package says the host went offline and offers Retry');
      // the hub marks a host offline 90 s after its last sign of life; pretend that time has passed
      await hub.db.query("update devices set last_seen = now() - interval '5 minutes' where id = $1", [aliceDevice]);
      await waitFor(async () => {
        await bob.freshSync();
        return partOf(ramId)?.state === 'offline';
      }, 30000, 'the part to show offline');
      console.log(`  part: ${partOf(ramId).state}: ${partOf(ramId).message}`);
      const retry = await bob.call('computer.retry', { packageId: long.packageId }).then(() => null, (e) => e.message);
      check(/offline/.test(String(retry)), `Retry while the host is away says so: "${retry}"`);
      check(bob.state().ready && (await bob.call('app.getState')).user, "bob's app keeps working: nothing depended on the part");
    }

    step('bob stops the RAM part');
    await bob.call('computer.removePart', { partId: ramId });
    await waitFor(async () => {
      await bob.freshSync();
      return partOf(ramId)?.state === 'ended';
    }, 30000, 'the RAM part to stop');
    console.log(`  RAM part: ${partOf(ramId).message}`);

    step('the hub saw package metadata only');
    const cols = await hub.db.query("select column_name from information_schema.columns where table_name = 'package_log' order by ordinal_position").catch(() => ({ rows: [] }));
    if (cols.rows.length) {
      const rows = (await hub.db.query('select tool, state, bytes, seconds from package_log order by id')).rows;
      console.log(`  package_log columns: ${cols.rows.map((r) => r.column_name).join(', ')}`);
      console.log(`  ${rows.length} rows: ${rows.map((r) => `${r.tool}/${r.state}`).join(', ')}`);
      if (!rows.length) notes.push('package_log exists but has no rows (is the log_package function deployed?).');
    } else {
      notes.push('The hub has no package_log table yet, so package logging was not checked.');
    }
    step(`ALL GOOD in ${stamp()}${notes.length ? `\n  notes:\n  - ${notes.join('\n  - ')}` : ''}`);
  } finally {
    await cleanup();
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(`\nFAILED at ${stamp()}: ${e.stack || e.message}`);
  process.exit(1);
});
