'use strict';
// One visible operator, one disposable pair. The operator's own hub, offers,
// wallet, OS storage and control server are never used for the local rental.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const legal = require('../engine/legal');
const { oneLine } = require('../engine/util');
const { isRentalId } = require('../engine/storage/host-store');
const { startHub } = require('../hub-local/server');
const { LocalPair, check } = require('./gpu-pv-pair');
const { desktopImages, desktopSize, desktopRequest, desktopRentalId, desktopReceipt,
  launchDesktop, UNVERIFIED } = require('./gpu-pv-worker');

const START = {
  prepare: 'Preparing your free, offline PC...',
  windows: 'Look for a Windows permission request. Choose Yes to continue or No to cancel.',
  check: 'Checking Intel Arc, Hyper-V and disk space before asking to start the PC...',
  confirm: 'In PowerShell, review the VM. Type Y and press Enter to start, or N and Enter to cancel.',
  disks: 'Preparing and checking the private disks. Keep PowerShell open.',
  vm: 'Starting your Hyper-V virtual machine...',
  ubuntu: 'Starting Ubuntu and checking that its apps can use Intel Arc...',
  verify: 'Checking the private connection and Intel Arc results...',
};
const steps = Object.keys(START);
const MISSING_DISKS = 'GPU-PV is unavailable on this PC. The required Ubuntu disks are missing or cannot be opened.';
const HELD = {
  'stop-failed': 'Windows could not stop the virtual machine.',
  'gpu-remove-failed': 'Windows could not detach the GPU from the virtual machine.',
  'vm-remove-failed': 'Windows could not remove the virtual machine.',
  'service-remove-failed': 'Windows could not remove the temporary Hyper-V service.',
  'disk-remove-failed': 'Windows could not delete the temporary disks.',
  'folder-remove-failed': 'Windows could not delete the temporary rental folder.',
  'verify-failed': 'Windows could not verify that all temporary resources were removed.',
};

function failureReport(workerError, startupError) {
  const { failureStage = null, failureErrorId = null, heldStep = null, heldErrorId = null, health } = workerError || {};
  const reason = workerError?.message?.replace(UNVERIFIED, '').trim() || startupError?.message;
  const cause = reason ? oneLine(reason).replace(/\b(?:GNOME|XFCE) (desktop|screen)\b/gi, '$1')
    .replace(/\bGNOME Shell\b/gi, 'The Ubuntu desktop').replace(/\b(?:GNOME|XFCE)\b/gi, 'Ubuntu') : null;
  const details = [cause, failureErrorId && `Windows error: ${failureErrorId}.`,
    HELD[heldStep], heldErrorId && `Windows cleanup error: ${heldErrorId}.`];
  if (health) {
    const { cpu, freeMiB, kills, gpu, system } = health;
    if (freeMiB != null) details.push(freeMiB < 512 ? `Low memory: ${freeMiB} MiB available.` : `Lowest available memory: ${freeMiB} MiB.`);
    if (kills > 0) details.push(`Ubuntu stopped ${kills} ${kills === 1 ? 'program' : 'programs'} for lack of memory.`);
    if (gpu === 'lost') details.push('Ubuntu lost the GPU device.');
    if (system === 'changed') details.push('Ubuntu system files changed.');
    if (system === 'io') details.push('Ubuntu reported disk errors.');
    if (cpu != null) details.push(`Peak CPU use: ${cpu}%.`);
    if (gpu === 'ok') details.push('The GPU device was present.');
  }
  return { failureStage, failureErrorId, cause, heldStep, heldErrorId, health, message: details.filter(Boolean).join(' ') };
}

// Only private candidates redirect LOCALAPPDATA. The worker always uses the
// original Windows known folder, never a path supplied by the renderer.
function templateFolder(root, candidateId, release) {
  const local = release ? path.dirname(root) : path.resolve(root, '..', '..', '..');
  const base = release ? local : path.join(local, 'FastCompute-Candidates', candidateId);
  check(isRentalId(candidateId) && root === path.join(base, 'FastCompute'), 'Unexpected GPU-PV data folder.');
  return path.join(local, 'FastCompute-GpuPv', candidateId);
}

function rentalFolder(parent, rentalId) {
  const name = `FastCompute-PV-${desktopRentalId(rentalId).replaceAll('-', '')}`;
  const folder = path.join(parent, name);
  const original = fs.lstatSync(parent, { bigint: true });
  function inspect() {
    const dir = fs.lstatSync(parent, { bigint: true });
    check(dir.isDirectory() && dir.dev === original.dev && dir.ino === original.ino
      && fs.realpathSync.native(parent).toLowerCase() === parent.toLowerCase(), 'The private desktop folder changed.');
    return fs.lstatSync(folder, { throwIfNoEntry: false });
  }
  check(!inspect(), 'The private rental folder already exists.');
  return {
    name,
    absent: () => !inspect(),
    preparedBytes() {
      check(inspect()?.isDirectory(), 'Could not confirm the private rental folder.');
      let bytes = 0;
      for (const file of ['ubuntu.vhdx', 'root.vhdx', 'storage.vhdx']) {
        const disk = fs.lstatSync(path.join(folder, file));
        check(disk.isFile() && disk.nlink === 1 && disk.size > 0, 'Could not confirm the private rental disks.');
        bytes += disk.size;
      }
      return bytes;
    },
  };
}

class GpuPvDesktop {
  constructor(engine, approval, launch = launchDesktop) {
    this.engine = engine;
    this.approval = approval;
    this.launch = launch;
    const { config, hub } = engine;
    this.release = approval.release === true;
    check(approval.candidate.gpuPv && config.packaged === true && !config.fakeVm && engine.bridge.protector
      && (this.release || (config.loopbackOnly === true && config.transport === 'tcp' && hub.mode === 'local'
        && hub.url === `ws://127.0.0.1:${approval.candidate.port}`)), 'GPU-PV requires an approved Windows app.');
    this.images = desktopImages(approval.candidate.gpuPv);
    if (this.images.gnomeRootSha256) this.templates = templateFolder(engine.profile.root, approval.candidate.id, this.release);
    this.features = this.release ? { configurable: true, release: true } : this.templates ? { configurable: true } : {};
    // An interrupted process cannot claim cleanup or automatically try again.
    this.pending = path.join(engine.profile.root, 'gpu-pv-pending');
    this.state = { ...this.features, state: 'idle' };
    if (fs.existsSync(this.pending)) Object.assign(this.state, { state: 'blocked', message: UNVERIFIED });
    else if (this.release && !this.disksPresent()) Object.assign(this.state, { state: 'unavailable', message: MISSING_DISKS });
    if (!this.release) hub.on('status', up => { if (!up) this.revoke(); });
    engine.on('state', () => {
      const active = this.run || this.offer;
      if (active && !this.allowed(active)) this.revoke();
    });
  }

  // Presence is only an availability check. Windows verifies the sealed hashes before boot.
  disksPresent() {
    try {
      return !!this.templates && Object.values(this.images).every(hash => {
        const disk = fs.lstatSync(path.join(this.templates, `FastCompute-PV-${hash}.vhdx`), { throwIfNoEntry: false });
        return disk?.isFile() && disk.nlink === 1 && disk.size > 0;
      });
    } catch (error) {
      this.engine.log(`GPU-PV: could not check the Ubuntu disks (${error.code}).`);
      return false;
    }
  }

  set(state, message, rentalId, completed) {
    this.state = { ...this.features, state, message, rentalId };
    if (this.images.gnomeRootSha256) {
      if (this.offer) this.state.share = this.offer.share;
      if (this.run?.choice && !['idle', 'blocked'].includes(state)) this.state.choice = this.run.choice;
    }
    if (completed !== undefined) this.state.startup = { completed, total: steps.length };
    this.engine.emitState();
  }

  starting(run, step) {
    this.current(run);
    const completed = steps.indexOf(step);
    check(completed >= 0, 'Unexpected GPU desktop startup step.');
    run.lastStartupStep = step;
    this.set('starting', START[step], undefined, completed);
  }

  allowed(run) {
    const e = this.engine;
    // Only an existing local PC may outlive the public hub losing its account snapshot.
    const sameUser = e.hub.userId === run.userId;
    const hubAllowed = e.hub.ready ? sameUser : this.release && (sameUser || (this.run === run && e.hub.userId == null));
    return !e.stopped && !e.blocked && !e.outOfSupport && !e.rentShareBlocked && !e.accountBusy
      && hubAllowed && e.user?.id === run.userId && e.identity === run.identity
      && e.user.terms_version === legal.load().termsVersion && !e.creatingPCs && !e.rentalsToStopHere().length
      && !e.hostRole.kindOn('gpu') && !e.hostRole.kindOn('minipc') && !e.hostRole.graphicsBusy()
      && !e.hostRole.vms.size && !e.hostRole.gpu?.busy;
  }

  current(run) {
    check(this.run === run && !run.closing && this.allowed(run), 'The private GPU PC was cancelled or the account changed.');
  }

  // Stage a one-use offer in this signed-in window only. No hub listing, VM
  // or Windows elevation until the renter confirms.
  share(p) {
    const e = this.engine;
    e.requireUser();
    e.requireRentShare();
    check(this.state.state !== 'unavailable', MISSING_DISKS);
    check(this.images.gnomeRootSha256 && !this.offer && this.state.state === 'idle' && !fs.existsSync(this.pending),
      'A GPU PC is already reserved or cleanup is unverified.');
    const legacy = !this.release && !Object.hasOwn(p, 'desktop');
    check(Object.keys(p).length === (legacy ? 5 : 6) && p.userId === e.user.id && typeof p.agreeHost === 'string',
      'Confirm the resources and host rules in Share your PC.');
    check(legacy || ['gnome', 'server'].includes(p.desktop), 'Select Desktop or Server.');
    const size = desktopSize(p, e.shareMax().minipc);
    const offer = { userId: p.userId, identity: e.identity, agreeHost: legal.checkHost(p.agreeHost),
      share: Object.freeze({ id: randomUUID(), ...size, ...(legacy ? {} : { desktop: p.desktop }) }) };
    check(this.allowed(offer), 'Stop other computers and GPU sharing before hosting a private PC.');
    this.offer = offer;
    this.set('shared', 'Ready for one free rental on this PC. Nothing has started yet.');
    return { shareId: offer.share.id };
  }

  async rent(p) {
    const e = this.engine;
    e.requireUser();
    e.requireRentShare();
    check(this.state.state !== 'unavailable', MISSING_DISKS);
    check(!this.run && this.state.state !== 'blocked' && !fs.existsSync(this.pending), 'The GPU PC is busy or cleanup is unverified.');
    const offer = this.offer;
    const dual = !!this.images.gnomeRootSha256;
    check(p.userId === e.user.id && typeof p.agreeRules === 'string' && (dual
      ? Object.keys(p).length === 4 && offer && this.allowed(offer) && p.shareId === offer.share.id && typeof p.desktop === 'string'
        && (offer.share.desktop === undefined || p.desktop === offer.share.desktop)
      : Object.keys(p).length === 3 && typeof p.agreeHost === 'string'),
      'Confirm the private GPU PC in the Rent tab.');
    const choice = dual ? Object.freeze({ desktop: p.desktop, ...desktopSize(offer.share, e.shareMax().minipc) }) : undefined;
    const options = {
      desktop: true, selection: desktopRequest(this.images, choice), protector: e.bridge.protector,
      acceptTerms: legal.checkTerms({ version: e.user.terms_version, ageGroup: e.user.age_group }),
      agreeHost: legal.checkHost(dual ? offer.agreeHost : p.agreeHost), agreeRules: legal.checkRules(p.agreeRules),
    };
    const run = { userId: p.userId, identity: e.identity, choice };
    check(this.allowed(run), 'Use a signed-in local account and stop other computers and GPU sharing first.');
    this.offer = null;
    this.run = run;
    this.starting(run, 'prepare');
    run.started = this.start(run, options);
    try {
      const rental = await run.started;
      this.current(run);
      const { lease } = run.pair;
      check(lease.current() && lease.ready && run.worker, 'The GPU PC did not start.');
      lease.lifetime.signal.addEventListener('abort', () => {
        if (!run.closing) this.revoke();
      }, { once: true });
      lease.onRenew = () => run.worker.renew();
      lease.onRenew();
      run.lastStartupStep = 'ready';
      this.set('ready', `Ubuntu ${choice?.desktop === 'server' ? 'Server' : 'Desktop'} is ready on Intel Arc. Use Stop when you are done.`, rental.id, steps.length);
      return { rentalId: rental.id };
    } catch (error) {
      await this.end(run, error);
      throw error;
    }
  }

  async start(run, options) {
    run.hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
    this.current(run);
    run.pair = new LocalPair(run.hub, options);
    await run.pair.prepare((key, signal) => {
      this.current(run);
      signal.throwIfAborted();
      check(!run.worker, 'Only one GPU PC can start.');
      const candidateId = this.approval.candidate.id;
      const rentalId = run.pair.lease.binding.pc;
      if (run.choice) run.folder = rentalFolder(this.templates, rentalId);
      const marker = run.choice ? JSON.stringify({ candidateId, rentalId }) : candidateId;
      fs.writeFileSync(this.pending, marker, { flag: 'wx', flush: true });
      run.marker = marker;
      run.worker = this.launch(this.approval, run.choice, rentalId);
      this.starting(run, 'windows');
      return run.worker.connect(key, signal, step => {
        // The worker asks for the key only after preparing all three disks.
        if (step === 'vm' && run.folder) run.preparedBytes = run.folder.preparedBytes();
        this.starting(run, step);
      });
    });
    this.current(run);
    return run.pair.rent();
  }

  async open(p) {
    const run = this.run;
    check(run && this.state.state === 'ready' && Object.keys(p).length === 1 && p.rentalId === run.pair.rentalId,
      'Open the current GPU PC once from the Rent tab.');
    this.current(run);
    this.set('open', 'Your PC is running. Use Stop to turn it off.', p.rentalId);
    try {
      const screen = await run.pair.friend.call('desktop.open', { rentalId: p.rentalId });
      this.current(run);
      return screen;
    } catch (error) {
      await this.end(run, error);
      throw error;
    }
  }

  async stop(p = {}) {
    if (this.offer) {
      check(!Object.keys(p).length || (Object.keys(p).length === 1 && p.shareId === this.offer.share.id),
        'This private GPU offer is no longer current.');
      this.offer = null;
      this.set('idle', 'Hosting is off. No PC was started.');
      return {};
    }
    if (!this.run) return {};
    check(!Object.keys(p).length || (Object.keys(p).length === 1 && p.rentalId && p.rentalId === this.run.pair?.rentalId),
      'This GPU PC is no longer current.');
    return this.end(this.run);
  }

  revoke() {
    return this.stop().catch(error => this.engine.log(`GPU-PV: ${error.message}`));
  }

  end(run, failure) {
    if (!run.closing) {
      run.closing = true;
      this.set('stopping', this.state.state === 'starting'
        ? 'Stopping startup. If a prompt is still open, choose No. Checking cleanup...'
        : 'Stopping the PC and checking cleanup...');
      run.pair?.lease?.cut('desktop stopped');
      run.done = this.finish(run, failure);
    }
    return run.done;
  }

  saveResult(rentalId, ledger, details) {
    check(isRentalId(rentalId) && (!ledger || ledger.id === rentalId), 'Could not match the GPU PC result to its rental.');
    const file = path.join(this.engine.profile.root, `gpu-pv-${rentalId}.json`);
    const result = { candidateId: this.approval.candidate.id, rentalId, checkedAt: new Date().toISOString(),
      choice: this.run.choice, lastStartupStep: this.run.lastStartupStep, ledger, ...details };
    try {
      // Never replace an earlier result or unlock on an interrupted write.
      fs.writeFileSync(file, JSON.stringify(result, null, 2), { flag: 'wx', flush: true, mode: 0o600 });
    } catch (error) {
      throw new Error('Could not save the GPU PC result.', { cause: error });
    }
  }

  async finish(run, failure) {
    // Do not race checkout's failure rollback, or close the hub before checking the ledger.
    await run.started.catch(error => { failure ??= error; });
    const close = async () => {
      try { return await run.pair?.close(this.engine.log); } finally { await run.hub?.close(); }
    };
    const finishWorker = async () => run.worker?.finish();
    let verifiedFree = false, diagnosis, workerError;
    try {
      const [worker, pair] = await Promise.allSettled([finishWorker(), close()]);
      const rentalId = run.pair?.lease?.binding?.pc ?? run.pair?.rentalId;
      const ledger = run.pair?.ledger || null;
      workerError = worker.status === 'rejected' ? worker.reason : null;
      const report = failureReport(workerError, failure);
      diagnosis = report.message;
      const receipt = workerError ? workerError.receipt : worker.value;
      const workerReceipt = run.worker && !report.heldStep && receipt === desktopReceipt(this.images, run.choice, rentalId)
        ? receipt : null;
      const permissionDeclined = workerError?.declined === true && !report.heldStep && !report.failureStage
        && !receipt && !run.preparedBytes;
      let workFolder, folderError;
      if (run.folder) {
        workFolder = { name: run.folder.name, preparedBytes: run.preparedBytes ?? null, absent: null };
        try { workFolder.absent = run.folder.absent(); } catch (error) { folderError = error; }
      }
      if (rentalId != null || run.worker) {
        this.saveResult(rentalId, ledger, { workerReceipt, permissionDeclined, workFolder, ...report });
        verifiedFree = !!ledger && ledger.id === rentalId && ledger.state === 'ended' && ledger.charged_micro === 0 && ledger.charges === 0;
      }
      if (pair.status === 'rejected' || (rentalId != null && !verifiedFree)) {
        throw new Error(verifiedFree ? 'Could not finish closing the local PC.' : 'Could not verify rental cleanup and zero charges.',
          { cause: pair.reason });
      }
      // A confirmed No created nothing, so it has no receipt. The ledger and folder checks still apply.
      if (run.worker && !workerReceipt && !permissionDeclined) throw new Error(UNVERIFIED, { cause: workerError });
      if (run.marker) {
        // Stop or failure can precede disk preparation. Byte counts describe startup, not cleanup.
        if (run.choice && !workFolder?.absent) {
          throw new Error(`Could not verify the private rental folder. ${UNVERIFIED}`, { cause: folderError });
        }
        // Only this call's exclusive write can be undone, including when launch threw synchronously.
        check(fs.readFileSync(this.pending, 'utf8') === run.marker, UNVERIFIED);
        fs.unlinkSync(this.pending);
      } else if (!failure || fs.existsSync(this.pending)) {
        throw new Error(UNVERIFIED, { cause: failure });
      }
    } catch (error) {
      const message = [diagnosis, error.message, verifiedFree && '0 credits charged.', 'Do not start another GPU PC.'].filter(Boolean).join(' ');
      this.set('blocked', message);
      throw new Error(message, { cause: error });
    } finally {
      this.run = null;
    }
    const message = diagnosis
      ? `${diagnosis} ${verifiedFree ? '0 credits charged. ' : ''}You can try again.`
      : 'Stopped. Cleanup verified. 0 credits charged.';
    this.set('idle', message);
    if (workerError) throw new Error(message, { cause: workerError });
    return {};
  }
}

module.exports = { GpuPvDesktop };
