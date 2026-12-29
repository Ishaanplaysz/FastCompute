'use strict';
// Private lab only. Use the exact command printed by gpu-pv-channels.py --renter-view.
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { WorkerBridge } = require('./gpu-pv-worker');

function inputs(args) {
  const [mode, first, probe, second, root] = args;
  if (args.length !== 5 || mode !== '--live' || first !== '--probe' || second !== '--root'
    || !/^[a-f0-9]{64}$/.test(probe) || !/^[a-f0-9]{64}$/.test(root) || probe === root) {
    throw new Error('Use the exact --live --probe <sha256> --root <sha256> command from the v5 builder.');
  }
  return { probe, root };
}

class ViewerBridge extends WorkerBridge {
  constructor(child) {
    super(child, 'FCPV5');
  }

  async finish(digest, failure) {
    this.wire.destroy();
    const [{ code, error }, cut] = await Promise.all([this.finished, this.closed]);
    if (error) throw error;
    const lines = this.report.trim().split(/\r?\n/);
    if (code === 1223) {
      if (lines.includes('Windows permission cancelled. No test ran.')) {
        throw new Error('Windows administrator approval (UAC) cancelled. No test ran.');
      }
      if (lines.includes('Test cancelled. No VM was created.')) {
        throw new Error('VM and temporary Hyper-V service confirmation cancelled. No VM was created.');
      }
      throw new Error('GPU-PV trial cancelled (1223). The launcher did not identify the prompt.');
    }
    if ((code >>> 0) === 0xc000013a) {
      const vm = lines.find(line => line.startsWith('Temporary VM: '));
      throw new Error('PowerShell was interrupted (0xC000013A). Cleanup is unverified. '
        + 'Check the trial VM, disk copies and Hyper-V service ID before retrying.' + (vm ? ` ${vm}` : ''));
    }
    if (code !== 0) {
      const detail = lines.find(line => line.startsWith('Test failed:')) || lines[0] || `Lab exit ${code}`;
      const cleanup = lines.filter(line => line.startsWith('Cleanup verified:'));
      throw new Error([failure?.message, detail, ...cleanup].filter(Boolean).join(' '));
    }
    if (failure) throw failure;
    // Destroying the stream when the renter ends the lease aborts both halves of Duplex.from.
    if (cut && cut.code !== 'ABORT_ERR') throw cut;
    if (!/^[a-f0-9]{64}$/.test(digest) || this.report.length >= 16384
      || lines.filter(line => line.startsWith('FCPV5-CLEAN:')).length !== 1
      || lines.at(-1) !== `FCPV5-CLEAN:${digest}`) {
      throw new Error('No unique cleanup receipt matching the renter screen. GPU-PV proof failed.');
    }
    return lines.slice(0, -1).join('\n');
  }
}

async function main(args) {
  const { probe, root } = inputs(args);
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.electron) {
    throw new Error('Launch this private trial with x64 Node on the authorized Intel Arc Windows host.');
  }
  process.env.NODE_PATH = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'dev', 'node_modules');
  require('node:module')._initPaths();
  const { exerciseLease } = require('./gpu-pv-lease');
  const { exerciseViewer } = require('./gpu-pv-screen');
  await fs.access(require('electron'));
  for (const hash of [probe, root]) {
    const file = await fs.lstat(path.join(process.env.LOCALAPPDATA, 'Temp', `FastCompute-PV-${hash}.vhdx`));
    if (!file.isFile() || file.nlink !== 1) throw new Error('Expected two standalone lab images.');
  }

  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let bridge, digest, failure;
  try {
    digest = await exerciseLease((secret, signal) => {
      console.log('Review Windows approval, then the offline VM and temporary Hyper-V service confirmation.');
      bridge = new ViewerBridge(spawn(ps, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'gpu-pv-test.ps1'),
        '-ProbeSha256', probe, '-RootSha256', root, '-RenterView',
      ], { windowsHide: true, cwd: path.dirname(ps), stdio: ['pipe', 'pipe', 'pipe'] }));
      return bridge.connect(secret, signal);
    }, exerciseViewer);
  } catch (error) {
    if (!bridge) throw error;
    failure = error;
  }
  const report = await bridge.finish(digest, failure);
  console.log(report);
  console.log(`PASS: local free PC, renter input and Arc pixels matched, rental ended with no charge. SHA256=${digest}`);
}

module.exports = { inputs, ViewerBridge };
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error('GPU-PV:', error.message.replace(/ws:\/\/\S+/g, '[private screen]'));
  process.exitCode = 1;
});
