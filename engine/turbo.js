'use strict';
// Turbo: send heavy work to your rented mini-PC and get the results back.
//   * Send-a-job sheet (UI), the Turbo folder (drop files into a preset folder), Explorer right-click,
//     and `fc run <command>` (bin/fc.js) all end up in TurboCenter.send().
// Each job travels as ONE package each way (engine/packages/remote.js) over the mini-PC's encrypted SSH connection:
// the files are packed into one .tar.gz, the work happens on the mini-PC's private disk, and only new/changed files
// come back as one .tar.gz into "FastCompute Turbo\Done\..." (or the folder `fc run` was started in).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { newId } = require('./util');

const PRESETS = {
  python: { folder: 'Run Python', label: 'Run Python' },
  'video-mp4': { folder: 'Make MP4 video', label: 'Make MP4' },
  zip: { folder: 'Zip files', label: 'Zip' },
  custom: { folder: null, label: 'Command' },
};
const MAX_UPLOAD = 2 * 1024 ** 3;
const MAX_FILES = 3000;
const MAX_LOG = 64 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.idea', '.vs']);
const VIDEO_EXT = /\.(mp4|mov|mkv|avi|webm|wmv|flv|m4v|mpg|mpeg|3gp)$/i;

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const safeName = (s) => String(s).replace(/[^A-Za-z0-9._ ()-]/g, '_').replace(/^\.+/, '_').slice(0, 120) || 'file';

function guessPreset(file) {
  if (/\.py$/i.test(file)) return 'python';
  if (VIDEO_EXT.test(file)) return 'video-mp4';
  return 'zip';
}

function presetCommand(job) {
  switch (job.preset) {
    case 'python':
      return `python3 ${shq(job.main)}`;
    case 'zip':
      return '(zip -qr ../files.zip . && mv ../files.zip ./files.zip) || (tar czf ../files.tar.gz . && mv ../files.tar.gz ./files.tar.gz)';
    case 'video-mp4':
      return 'command -v ffmpeg >/dev/null || { echo "This mini-PC has no video tool (ffmpeg)."; exit 127; }; rc=0; '
        + 'for f in *; do [ -f "$f" ] || continue; ffmpeg -nostdin -hide_banner -loglevel error -y -i "$f" '
        + '-c:v libx264 -preset veryfast -crf 23 -c:a aac "${f%.*}-fast.mp4" && echo "made ${f%.*}-fast.mp4" || rc=1; done; exit $rc';
    default:
      return job.command;
  }
}

// Recursively lists files under dir (for `fc run`), skipping tool folders.
function listTree(dir) {
  const out = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (out.length > MAX_FILES) throw new Error(`Too many files (more than ${MAX_FILES}).`);
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(full);
      } else if (ent.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

class TurboCenter {
  // getSession() -> a ready MiniPcSession (has .conn) or null; emit(event, data) -> engine events
  constructor({ profile, bridge, getSession, emit, log, onChange }) {
    this.profile = profile;
    this.bridge = bridge;
    this.getSession = getSession;
    this.emitEvent = emit;
    this.log = log;
    this.onChange = onChange;
    this.jobs = [];
    this.watchers = [];
    this.seen = new Set();
  }

  folder() {
    return path.join(os.homedir(), 'FastCompute Turbo');
  }

  state() {
    return this.jobs.map((j) => ({
      id: j.id, name: j.name, preset: j.preset, state: j.state, progress: Math.round(j.progress),
      resultPath: j.resultPath, message: j.message, exitCode: j.exitCode ?? null,
    }));
  }

  set(job, state, progress, message) {
    job.state = state;
    if (progress !== null && progress !== undefined) job.progress = progress;
    if (message !== undefined) job.message = message;
    this.onChange();
  }

  // p = { files?, preset, command?, baseDir?, resultDir? }  (no files = file picker)
  async send(p = {}) {
    const preset = p.preset || 'custom';
    if (!PRESETS[preset]) throw new Error('Pick what Turbo should do with your files.');
    const command = typeof p.command === 'string' ? p.command.trim() : '';
    if (preset === 'custom' && (!command || command.length > 2000)) throw new Error('Type the command to run.');
    let files = Array.isArray(p.files) ? p.files.filter((f) => typeof f === 'string' && f) : [];
    if (!files.length && !p.baseDir) files = (await this.bridge.pickFiles({ title: 'Pick files for Turbo' })) || [];
    const baseDir = p.baseDir ? path.resolve(String(p.baseDir)) : null;
    if (baseDir && !files.length) files = listTree(baseDir);
    if (!files.length && preset !== 'custom') return { jobId: null };
    let total = 0;
    for (const f of files) {
      const st = fs.statSync(f);
      if (!st.isFile()) throw new Error(`${path.basename(f)} is not a file.`);
      total += st.size;
    }
    if (total > MAX_UPLOAD) throw new Error('That is more than 2 GB. Pick fewer files.');
    const main = preset === 'python' ? files.find((f) => /\.py$/i.test(f)) : null;
    if (preset === 'python' && !main) throw new Error('Pick a Python file (.py) to run.');
    let resultDir = null;
    if (p.resultDir) {
      resultDir = path.resolve(String(p.resultDir));
      if (!fs.statSync(resultDir).isDirectory()) throw new Error('The result folder does not exist.');
    }
    const session = this.getSession();
    if (!session) throw new Error('Turbo runs on your mini-PC. Rent a mini-PC first (CPU tab), then try again.');

    const first = files[0] ? path.basename(files[0]) : command.split(/\s+/)[0];
    const job = {
      id: newId(6),
      name: files.length > 1 ? `${first} + ${files.length - 1} more` : first,
      preset, command, files, baseDir, resultDir, total, session,
      state: 'queued', progress: 0, message: 'Waiting…', resultPath: null, exitCode: null, log: '',
      main: null,
    };
    if (main) job.main = baseDir ? path.relative(baseDir, main).split(path.sep).join('/') : safeName(path.basename(main));
    this.jobs.unshift(job);
    this.jobs.splice(30);
    this.onChange();
    this.run(job).catch((e) => {
      this.log(`turbo job ${job.id}: ${e.message}`);
      this.set(job, 'failed', null, e.message);
    });
    return { jobId: job.id };
  }

  output(job, text) {
    job.log = (job.log + text).slice(-MAX_LOG);
    this.emitEvent('turbo.output', { jobId: job.id, data: text });
  }

  async run(job) {
    const conn = job.session.conn;
    if (!conn) throw new Error('Your mini-PC is not connected right now.');
    // One package there, one package back (engine/packages/remote.js): far fewer round trips than file by file.
    const { runPackage } = require('./packages/remote');
    const files = job.files.map((f) => ({
      local: f,
      rel: job.baseDir ? path.relative(job.baseDir, f).split(path.sep).join('/') : safeName(path.basename(f)),
    }));
    const dest = job.resultDir || path.join(this.folder(), 'Done', `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')} ${safeName(job.name)}`);
    const pct = (a, b) => (b > 0 ? (a / b) * 100 : 0);
    const res = await runPackage({
      conn,
      id: `t-${job.id}`,
      tool: job.preset,
      command: presetCommand(job),
      files,
      dest,
      overwrite: !!job.resultDir, // fc run: changed files come back into the folder it was started in
      tempDir: this.profile.path('package-temp', `t-${job.id}`),
      onStep: (step, info) => {
        if (step === 'packing') this.set(job, 'uploading', pct(info.done, info.total), 'Packing your files into 1 package…');
        else if (step === 'sending') this.set(job, 'uploading', pct(info.sent, info.total), 'Sending your package (locked)…');
        else if (step === 'opening' || step === 'computing') this.set(job, 'running', 0, 'Working on it…');
        else if (step === 'packing-results') this.set(job, 'downloading', 0, 'Packing the results…');
        else if (step === 'receiving') this.set(job, 'downloading', pct(info.got, info.total), 'Bringing back the results…');
        else if (step === 'unpacking') this.set(job, 'downloading', pct(info.done, info.total), 'Unpacking the results…');
      },
      onOutput: (text) => this.output(job, text),
    });
    job.exitCode = res.exitCode;
    const got = res.files.length;
    if (!job.resultDir) fs.writeFileSync(path.join(dest, 'output.txt'), job.log);
    job.resultPath = dest;
    if (job.exitCode === 0) this.set(job, 'done', 100, got ? `Done! ${got} file${got > 1 ? 's' : ''} came back.` : 'Done!');
    else this.set(job, 'failed', 100, `It stopped with an error (code ${job.exitCode}). See output.txt.`);
  }

  async openResult(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job?.resultPath) throw new Error('No result yet.');
    await this.bridge.openPath(job.resultPath);
  }

  // ---------------------------------------------------------------- Turbo folder (drop files to start a job)

  ensureFolders() {
    const root = this.folder();
    for (const p of Object.values(PRESETS)) if (p.folder) fs.mkdirSync(path.join(root, p.folder), { recursive: true });
    fs.mkdirSync(path.join(root, 'Done'), { recursive: true });
    const readme = path.join(root, 'How Turbo works.txt');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(readme, [
        'Drop files into one of these folders and FastCompute does the heavy work on your rented mini-PC:',
        '',
        '  Run Python      - runs your .py file (other files you drop with it go along)',
        '  Make MP4 video  - turns videos into small MP4 files',
        '  Zip files       - packs files into one zip',
        '',
        'Results appear in the Done folder. You need a running mini-PC (CPU tab).',
        '',
      ].join('\r\n'));
    }
  }

  watch(enabled) {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    if (!enabled) return;
    this.ensureFolders();
    for (const [preset, p] of Object.entries(PRESETS)) {
      if (!p.folder) continue;
      const dir = path.join(this.folder(), p.folder);
      try {
        const w = fs.watch(dir, (_ev, name) => {
          if (name) this.dropped(preset, path.join(dir, name));
        });
        w.on('error', () => {});
        this.watchers.push(w);
      } catch (e) {
        this.log(`turbo watch ${dir}: ${e.message}`);
      }
    }
  }

  // A file appeared in a preset folder: wait until it stops growing, then start a job with it.
  dropped(preset, file) {
    if (this.seen.has(file)) return;
    this.seen.add(file);
    let last = -1;
    const check = () => {
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        this.seen.delete(file);
        return;
      }
      if (!st.isFile()) {
        this.seen.delete(file);
        return;
      }
      if (st.size !== last) {
        last = st.size;
        setTimeout(check, 2000);
        return;
      }
      const sent = path.join(this.folder(), 'Done', 'Sent');
      fs.mkdirSync(sent, { recursive: true });
      const moved = path.join(sent, `${Date.now()}-${path.basename(file)}`);
      try {
        fs.renameSync(file, moved);
      } catch {
        this.seen.delete(file);
        return;
      }
      this.seen.delete(file);
      this.send({ files: [moved], preset }).catch((e) => this.emitEvent('toast', { kind: 'error', text: `Turbo: ${e.message}` }));
    };
    setTimeout(check, 1000);
  }

  // ---------------------------------------------------------------- Explorer right-click "Compute on FastCompute"

  async setRightClick(enabled, { exe, appArgs = [], profileName = 'default' }) {
    const { spawn } = require('node:child_process');
    const key = 'HKCU\\Software\\Classes\\*\\shell\\FastComputeTurbo';
    const reg = (args) => new Promise((resolve, reject) => {
      const p = spawn('reg.exe', args, { windowsHide: true });
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`reg.exe failed (${code})`))));
    });
    if (!enabled) {
      await reg(['delete', key, '/f']).catch(() => {});
      return;
    }
    const quoted = [exe, ...appArgs].map((a) => `"${a}"`).join(' ');
    await reg(['add', key, '/ve', '/d', 'Compute on FastCompute', '/f']);
    await reg(['add', key, '/v', 'Icon', '/d', exe, '/f']);
    await reg(['add', `${key}\\command`, '/ve', '/d', `${quoted} --profile=${profileName} --turbo-file "%1"`, '/f']);
  }

  close() {
    this.watch(false);
  }
}

module.exports = { TurboCenter, guessPreset, PRESETS };
