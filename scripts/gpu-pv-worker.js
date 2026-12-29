'use strict';
// The worker receives sealed image IDs and bounded resource choices. The one-use key
// goes over the data pipe, not on the command line or in the environment.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { compose, Duplex, Transform } = require('node:stream');
const { finished } = require('node:stream/promises');

const INPUTS = ['gpu-pv-test.ps1', 'gpu-pv-smoke.ps1', 'gpu-pv-bridge.dll', 'gpu-pv-candidate.json'];
const UNVERIFIED = 'GPU-PV cleanup is unverified. Check the temporary VM, disks and Hyper-V service before another test.';
const CHECK_FAILURES = new Map([
  ['host-check-failed', 'Windows could not verify the VM service or the available CPU and memory.'],
  ['gpu-check-failed', 'Windows could not confirm that Hyper-V can share the Intel Arc graphics card.'],
  ['image-check-failed', 'Windows could not verify the Ubuntu image files.'],
  ['space-check-failed', 'Windows could not confirm enough free disk space for this PC.'],
]);
const DISK_FAILURES = new Map([
  ['host-check-failed', CHECK_FAILURES.get('host-check-failed')],
  ['probe-prepare-failed', 'Windows could not prepare and check the temporary boot disk.'],
  ['root-prepare-failed', 'Windows could not prepare and check the Ubuntu system disk.'],
  ['storage-create-failed', 'Windows could not create and check the temporary storage disk.'],
  ['viewer-prepare-failed', 'Windows could not prepare the private connection for Ubuntu.'],
]);
const PREPARATION_FAILURES = new Map([...CHECK_FAILURES, ...DISK_FAILURES]);
const GUEST_FAILURES = new Map([
  ['no-arc', 'Ubuntu could not use the Intel Arc graphics card.'],
  ['probe-failed', 'Ubuntu could not finish checking the Intel Arc device.'],
  ['mount-failed', 'Ubuntu could not set up its temporary disk.'],
  ['runtime-setup-failed', 'Ubuntu could not set up the graphics driver files and tools.'],
  ['machine-id-failed', 'Ubuntu could not create a temporary ID for the GNOME desktop.'],
  ['storage-check-failed', 'Ubuntu could not confirm that the temporary storage disk was blank and safe to use.'],
  ['storage-format-failed', 'Ubuntu could not format the temporary storage disk.'],
  ['storage-mount-failed', 'Ubuntu could not make the storage disk available in the Storage folder.'],
  ['device-access-failed', 'Ubuntu could not give the desktop access to the graphics card.'],
  ['workspace-failed', 'Ubuntu could not open the private desktop folder.'],
  ['config-failed', 'Ubuntu could not verify the PC settings or the private connection settings.'],
  ['devpts-failed', 'Ubuntu could not set up the terminal devices.'],
  ['broker-failed', 'The Ubuntu desktop helper could not start or stopped unexpectedly.'],
  ['isolation-failed', 'Ubuntu could not isolate the desktop from other connections.'],
  ['vsock-failed', 'Ubuntu could not open its private connection to Windows.'],
  ['auth-failed', 'Ubuntu could not accept and verify the private viewer connection.'],
  ['guest-failed', 'The Ubuntu desktop session failed.'],
  ['arc-failed', 'The initial Intel Arc graphics or calculation check failed.'],
  ['display-failed', 'Ubuntu could not open or keep the private screen running.'],
  ['glx-failed', 'Ubuntu could not confirm that OpenGL apps can use Intel Arc.'],
  ['xfce-failed', 'Ubuntu could not start the XFCE desktop.'],
  ['gnome-failed', 'Ubuntu could not show an interactive GNOME desktop on Intel Arc.'],
  ['gnome-setup-failed', 'Ubuntu could not prepare the GNOME desktop settings and services.'],
  ['pipewire-failed', 'PipeWire, the service that carries the Ubuntu screen, did not start or stopped.'],
  ['gnome-shell-failed', 'GNOME Shell could not start its virtual screen or keep it running.'],
  ['gnome-capture-failed', 'Ubuntu could not capture the GNOME screen.'],
  ['gnome-app-failed', 'The Intel Arc test window did not open or closed too soon.'],
  ['gnome-viewer-failed', 'The private viewer could not show and verify the GNOME screen.'],
  ['gnome-input-failed', 'GNOME could not receive mouse or keyboard input.'],
  ['terminal-failed', 'Ubuntu could not open the terminal or verify Intel Arc there.'],
  ['link-failed', 'The private viewer could not connect or stay connected.'],
]);
const WINDOWS_FAILURES = new Map([
  ...PREPARATION_FAILURES,
  ['vm-setup-failed', 'Windows could not set up the virtual PC.'],
  ['gpu-attach-failed', 'Windows could not attach Intel Arc to the virtual PC.'],
  ['viewer-service-failed', 'Windows could not prepare the private viewer service.'],
  ['vm-start-failed', 'Hyper-V could not start the virtual PC.'],
  ['vm-check-failed', 'Windows could not finish checking the virtual PC and its GPU.'],
  ['host-link-failed', 'Windows lost or could not open the private connection to Ubuntu.'],
  ['connect-timeout', 'Windows timed out connecting to the Ubuntu desktop.'],
  ['report-missing', 'The VM stopped without a report from Ubuntu. The cause is unknown.'],
  ['report-invalid', 'Windows could not verify the Ubuntu report. The cause is unknown.'],
  ['key-clear-failed', 'Windows could not confirm that Ubuntu erased the one-use connection key.'],
  ['disconnect-failed', 'Windows could not confirm that the private viewer disconnected safely.'],
  ['cleanup-failed', 'Windows could not finish verifying shutdown and cleanup.'],
]);

function desktopFailureMessage(stage) {
  if (typeof stage !== 'string') return;
  const exit = /^guest-(exit|signal)-([1-9][0-9]{0,2})$/.exec(stage);
  if (!exit) return WINDOWS_FAILURES.get(stage) ?? GUEST_FAILURES.get(stage);
  const number = Number(exit[2]);
  if (exit[1] === 'exit' && number <= 255) return `The Ubuntu guest exited with code ${number}.`;
  if (exit[1] === 'signal' && number <= 64) return `The Ubuntu guest stopped on signal ${number}.`;
}

const LAST_PROGRESS = {
  windows: 'FastCompute was waiting for Windows permission.',
  check: 'Windows was checking Intel Arc, Hyper-V and disk space.',
  confirm: 'Windows asked for approval, but FastCompute received no further progress.',
  disks: 'Windows was preparing the private disks.',
  vm: 'Windows did not confirm that the VM started.',
  ubuntu: 'Windows started the VM, but FastCompute did not connect to Ubuntu.',
  verify: 'Windows opened the connection to Ubuntu.',
};

function desktopImages(images) {
  const approved = { probeSha256: images.probeSha256, rootSha256: images.rootSha256 };
  if (Object.hasOwn(images, 'gnomeRootSha256')) approved.gnomeRootSha256 = images.gnomeRootSha256;
  const hashes = Object.values(approved);
  if (Object.keys(images).length !== hashes.length || new Set(hashes).size !== hashes.length
    || !hashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('Expected distinct FCPV6 probe and desktop SHA-256 hashes.');
  }
  return Object.freeze(approved);
}

function desktopSize({ cores, ramGb, diskGb }, max) {
  const fits = (n, min, limit) => Number.isSafeInteger(n) && n >= min && n <= limit;
  if (!fits(cores, 2, Math.min(64, max.cores)) || !fits(ramGb, 4, Math.min(256, max.ramGb))
    || !fits(diskGb, 4, Math.min(64, max.diskGb))) {
    throw new Error('Choose at least 2 cores, 4 GB of RAM and 4-64 GB of storage that fit on this PC.');
  }
  return Object.freeze({ cores, ramGb, diskGb });
}

function desktopPackage(dir, { candidate, verify }) {
  const { id: candidateId } = candidate;
  const images = desktopImages(candidate.gpuPv);
  const metadata = JSON.stringify({ candidateId, ...images });
  const combined = createHash('sha256');
  for (const name of INPUTS) {
    const file = path.join(dir, name);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 1048576
      || fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) throw new Error('Invalid GPU-PV package file.');
    const bytes = fs.readFileSync(file);
    if (!verify(file, bytes) || (name === 'gpu-pv-candidate.json' && bytes.toString() !== metadata)) {
      throw new Error('The GPU-PV worker or image approval does not match this private build.');
    }
    // Match BitConverter.ToString in Lock-DesktopInputs, including its hyphens.
    const hash = createHash('sha256').update(bytes).digest('hex');
    combined.update(hash.toUpperCase().match(/../g).join('-'), 'ascii');
  }
  return { candidateId, ...images, inputSha256: combined.digest('hex') };
}

async function expect(wire, sequence, progress) {
  // Pipe reads can split a step or combine several. Never accept extra bytes
  // before releasing the key, or before the guest's TLS handshake.
  let index = 0, offset = 0;
  for await (const chunk of wire.iterator({ destroyOnReturn: false })) {
    for (const byte of chunk) {
      const token = sequence[index];
      if (!token || byte !== token[0].charCodeAt(offset++)) throw new Error('Unexpected GPU-PV bridge response.');
      if (offset === token[0].length) {
        if (token[1]) progress?.(token[1]);
        index++;
        offset = 0;
      }
    }
    if (index === sequence.length) return;
  }
  throw new Error('GPU-PV bridge closed before guest startup.');
}

class WorkerBridge {
  constructor(child, protocol) {
    this.protocol = protocol;
    this.wire = Duplex.from({ readable: child.stdout, writable: child.stdin });
    this.closed = finished(this.wire).then(() => null, error => error);
    this.report = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (this.report.length < 16384) this.report = (this.report + chunk).slice(0, 16384);
    });
    this.finished = new Promise(resolve => {
      let failure;
      const fail = error => {
        failure ??= error;
        this.wire.destroy(error);
      };
      child.once('error', fail);
      child.stderr.once('error', fail);
      child.once('close', code => resolve({ code, error: failure }));
    });
  }

  async connect(secret, lease, progress) {
    const stop = () => this.wire.destroy(new Error('GPU-PV lease ended before guest startup.'));
    const desktop = this.protocol === 'FCPV6';
    const timer = setTimeout(() => this.wire.destroy(new Error('GPU-PV startup timed out.')), this.selection ? 480000 : 300000);
    lease.addEventListener('abort', stop, { once: true });
    try {
      lease.throwIfAborted();
      await expect(this.wire, desktop
        ? [['FCPV6-CHECK\n', 'check'], ['FCPV6-CONFIRM\n', 'confirm'], ['FCPV6-DISKS\n', 'disks'], ['FCPV6-KEY\n', 'vm']]
        : [['FCPV5-KEY\n']], progress);
      lease.throwIfAborted();
      this.keySent = true;
      this.wire.write(secret);
      await expect(this.wire, desktop
        ? [['FCPV6-BOOT\n', 'ubuntu'], ['FCPV6\n', 'verify']]
        : [['FCPV5\n']], progress);
      lease.throwIfAborted();
      return this.wire;
    } catch (error) {
      this.stoppedAtPrompt = this.selection && lease.aborted && !this.keySent
        && (this.step === 'windows' || this.step === 'confirm');
      this.wire.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
      lease.removeEventListener('abort', stop);
    }
  }
}

function desktopRequest(images, choice) {
  if (!images.gnomeRootSha256 && choice === undefined) return undefined;
  if (!images.gnomeRootSha256 || !['gnome', 'xfce', 'server'].includes(choice?.desktop)) {
    throw new Error('Select Desktop or Server for the matching private build.');
  }
  const rootSha256 = choice.desktop === 'gnome' ? images.gnomeRootSha256 : images.rootSha256;
  const size = desktopSize(choice, { cores: 64, ramGb: 256, diskGb: 64 });
  return Object.freeze({ desktop: choice.desktop, ...size, rootSha256 });
}

function desktopRentalId(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    throw new Error('Expected the private desktop rental ID.');
  }
  return id;
}

function desktopReceipt(images, selection, rentalId) {
  const chosen = desktopRequest(images, selection);
  const suffix = chosen
    ? `${chosen.rootSha256}:${chosen.desktop}:${chosen.cores}:${chosen.ramGb}:${chosen.diskGb}:${desktopRentalId(rentalId)}`
    : images.rootSha256;
  return `FCPV6-CLEAN:${images.probeSha256}:${suffix}\r\n`;
}

function desktopHealth(line) {
  const fields = line.split(':');
  if (fields.length !== 7 || fields[0] !== 'FCPV6-HEALTH') return;
  const [, samples, cpu, freeMiB, kills, gpu, system] = fields;
  const count = value => /^(?:0|[1-9][0-9]{0,5})$/.test(value);
  const optional = (value, max = 999999) => value === 'x' || (count(value) && Number(value) <= max);
  if (!count(samples) || samples === '0' || !optional(cpu, 100) || !optional(freeMiB, 262144)
    || !optional(kills) || !['ok', 'lost', 'x'].includes(gpu) || !['ok', 'changed', 'io', 'x'].includes(system)) return;
  const number = value => value === 'x' ? null : Number(value);
  return { samples: Number(samples), cpu: number(cpu), freeMiB: number(freeMiB), kills: number(kills),
    gpu: gpu === 'x' ? null : gpu, system: system === 'x' ? null : system };
}

const ERROR_SUFFIX = '(?::([A-Za-z0-9.,_-]{1,120}))?$';
const FAILED_LINE = new RegExp('^FCPV6-FAILED:([a-z0-9-]+)' + ERROR_SUFFIX);
const HELD_LINE = new RegExp('^FCPV6-HELD:((?:stop|gpu-remove|vm-remove|service-remove|disk-remove|folder-remove|verify)-failed)' + ERROR_SUFFIX);

function desktopFailure(worker) {
  const lines = worker.report.split('\r\n');
  if (lines.pop() !== '' || !lines.length || lines.length > 3) return;
  const failed = FAILED_LINE.exec(lines[0]);
  if (!failed) return;
  const [, stage, failureErrorId] = failed;
  if (failureErrorId && !WINDOWS_FAILURES.has(stage)) return;
  // Stop can close the progress pipe between Windows steps. Only the separate
  // report pipe can attest to cleanup; no guest status is possible before the key.
  let reason;
  if (worker.keySent) reason = desktopFailureMessage(stage);
  else if (worker.step === 'check') reason = CHECK_FAILURES.get(stage);
  else if (worker.step === 'disks') reason = DISK_FAILURES.get(stage);
  else if (['windows', 'confirm', 'vm'].includes(worker.step)) reason = PREPARATION_FAILURES.get(stage);
  if (!reason) return;
  // Older launchers sent only a diagnosis. It cannot unlock another run.
  const message = lines.length === 1 && !worker.selection ? `${reason} ${UNVERIFIED}` : reason;
  const failure = Object.assign(new Error(message), { failureStage: stage });
  if (failureErrorId) failure.failureErrorId = failureErrorId;
  if (lines.length === 1) return failure;
  if (lines.length === 3) {
    const health = worker.keySent && desktopHealth(lines[1]);
    if (!health) return;
    failure.health = health;
  }
  const cleanup = lines.at(-1);
  // A legacy image-only receipt cannot distinguish two failed attempts on the same image.
  if (worker.selection && `${cleanup}\r\n` === worker.receipt) {
    failure.receipt = worker.receipt;
  } else {
    const held = HELD_LINE.exec(cleanup);
    if (!held) return;
    failure.heldStep = held[1];
    if (held[2]) failure.heldErrorId = held[2];
  }
  return failure;
}

class DesktopWorker extends WorkerBridge {
  constructor(child, inputs, selection, rentalId) {
    super(child, 'FCPV6');
    this.selection = selection;
    this.receipt = desktopReceipt(inputs, selection, rentalId);
  }

  async connect(secret, lease, progress) {
    this.step = 'windows';
    const wire = await super.connect(secret, lease, step => {
      this.step = step;
      progress?.(step);
    });
    // Frame local writes only. The Windows launcher strips the length before
    // forwarding, so encrypted screen bytes cannot be mistaken for renewals.
    return compose(new Transform({
      transform(chunk, encoding, done) {
        const frame = Buffer.allocUnsafe(4 + chunk.length);
        frame.writeUInt32LE(chunk.length);
        chunk.copy(frame, 4);
        done(null, frame);
      },
    }), wire);
  }

  renew() {
    if (this.wire.writable && !this.wire.writableNeedDrain) this.wire.write(Buffer.alloc(4));
  }

  async finish() {
    this.wire.destroy();
    // BOOT confirms Start-VM returned, not that Ubuntu answered or cleanup succeeded.
    const progress = LAST_PROGRESS[this.step];
    const unverified = progress ? `${progress} No usable failure report arrived. ${UNVERIFIED}` : UNVERIFIED;
    let timer;
    try {
      // UAC can outlive the shutdown deadline. Only the actual launcher exit
      // can confirm that an outstanding approval cannot still start this PC.
      const { code, error } = this.stoppedAtPrompt ? await this.finished : await Promise.race([
        this.finished,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(unverified)), 60000); }),
      ]);
      if (!error && !this.keySent && code === 1223 && (this.report === 'Windows permission cancelled. No test ran.\r\n'
        || this.report === 'Test cancelled. No VM was created.\r\n')) {
        throw Object.assign(new Error(this.report.trim()), { declined: true });
      }
      if (error || (!this.keySent && !this.selection) || code !== 0 || this.report !== this.receipt) {
        if ((code >>> 0) === 0xc000013a) throw new Error(`PowerShell was interrupted. ${unverified}`, { cause: error });
        const failure = !error && code === 1 && desktopFailure(this);
        if (failure) throw failure;
        throw new Error(unverified, { cause: error });
      }
      return this.report;
    } finally {
      clearTimeout(timer);
    }
  }
}

function desktopArgs(inputs, choice, rentalId) {
  const selected = desktopRequest(inputs, choice);
  const args = ['-AppDesktop', '-CandidateId', inputs.candidateId, '-ProbeSha256', inputs.probeSha256,
    '-RootSha256', selected?.rootSha256 ?? inputs.rootSha256, '-InputSha256', inputs.inputSha256];
  if (selected) args.push('-Desktop', selected.desktop, '-Cores', String(selected.cores),
    '-RamGb', String(selected.ramGb), '-StorageGb', String(selected.diskGb), '-RentalId', desktopRentalId(rentalId));
  return args;
}

function launchDesktop(approval, choice, rentalId) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !process.parentPort) {
    throw new Error('Use the private Windows desktop app to start GPU-PV.');
  }
  const inputs = desktopPackage(__dirname, approval);
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(ps, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(__dirname, INPUTS[0]),
    ...desktopArgs(inputs, choice, rentalId),
  ], { cwd: path.dirname(ps), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  return new DesktopWorker(child, inputs, choice, rentalId);
}

module.exports = {
  WorkerBridge, DesktopWorker, desktopImages, desktopSize, desktopRequest, desktopRentalId, desktopPackage, desktopArgs,
  desktopReceipt, desktopFailureMessage, launchDesktop, UNVERIFIED,
};
