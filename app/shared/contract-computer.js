'use strict';
// UI <-> engine contract for the "Add to My Computer" page (merged into contract.js).
//
// Parts are rentals used as extra parts of this PC: RAM, CPU, GPU and storage. They live on other computers, so
// Windows never lists them; nothing on this PC depends on them. Work goes to them as packages: the app packs the job
// into ONE compressed file (package 1), which travels P2P inside SSH inside the encrypted tunnel, is opened and
// computed on the host, and the new/changed files come back as ONE file (package 2) that the app checks and unpacks
// into Documents\FastCompute\Results\<package>. The hub only sees sizes and times (log_package), never the files.
//
// ---------------------------------------------------------------------------
// State.computer (engine/packages): always an object while the engine runs
// ---------------------------------------------------------------------------
// {
//   ready: boolean,                          // signed in and running
//   note: string,                            // the "Windows Task Manager can't list them" sentence
//   resultsFolder: string,                   // where result packages go
//   watching: boolean,                       // live graphs are on (see computer.watch)
//   sampleSeconds: number,                   // 3
//   kinds: [{ id: 'ram'|'cpu'|'gpu'|'storage', label, title, unit, amounts: number[], start: number }],
//   tools: [{ id: 'program'|'video'|'zip'|'gpu-render'|'gpu-speed'|'store', label, sub, icon,
//             parts: string[] /* part kinds that can run it */, input: 'files'|'files-or-folder'|'none' }],
//   parts: [{
//     id: string,                            // rental id ('storage' for the storage part: every storage rental together)
//     kind: 'ram'|'cpu'|'gpu'|'storage', name: 'Memory'|'CPU'|'GPU'|'Storage', size: string /* '32 GB', '4 cores' */,
//     host: string, hosts: string[], trust: number|null,
//     state: 'requested'|'declined'|'starting'|'ready'|'offline'|'error'|'ended', message: string,
//     expiresAt: string|null,                // ISO, while a Cash-hours request waits for the host
//     spec: { cores?, ramGb?, diskGb?, gb? },
//     payWith: 'platform'|'cash_hours',
//     rate: number,                          // most it costs per hour: credits, or Cash hours per hour
//     spent: number,                         // credits (or Cash hours) so far
//     startedAt: string|null,                // ISO (up time)
//     live: 'live'|'host'|'waiting'|'none'|'off', liveText: string,
//     graph: { label, unit: 'GB'|'%', max: number, points: number[] /* last 60 samples, oldest first */ },
//     numbers: { cpuPct?, memUsedGb?, memTotalGb?, cores?, usedGb?, quotaGb?, freeGb?, files?, busyPct?, gpuSeconds? },
//     packagesDone: number, packagesRunning: number,
//     tools: string[],                       // tool ids this part can run
//     maxPackageBytes: number,               // biggest package this part can take
//     rentalIds: string[]
//   }],
//   packages: [{                             // newest first
//     id, name, tool, toolLabel, partId, partKind, host,
//     state: 'running'|'done'|'failed'|'offline',
//     steps: [{ id, label, detail, state: 'done'|'active'|'waiting'|'failed' }]
//       RAM/CPU part: packing -> sending -> opening -> computing -> packing-results -> receiving -> unpacking -> saved
//       GPU part:     packing -> sending -> computing -> receiving -> saved
//       storage:      packing -> sending -> stored  (after "Get files back": -> receiving -> unpacking -> saved)
//       detail: e.g. '37 files → 1 package, 12.4 MB' on packing, the package size on sending/receiving
//     progress: number|null,                 // 0..100 for the active step (packing, sending, bringing back, unpacking)
//     message: string, bytes: number /* files before packing */, files: number,
//     packageBytes: { in: number, out: number }   // size of package 1 (sent) and package 2 (came back)
//     resultPath: string|null, startedAt: string, endedAt: string|null, exitCode: number|null,
//     output: string,                        // last ~2000 characters the program printed
//     canRetry: boolean, canFetch: boolean,  // canFetch: a stored package whose files can be brought back
//     inputs: { files: string[], folder: string|null, command: string }
//   }]
// }

const METHODS = {
  'computer.offers': '({ kind: "ram"|"cpu"|"gpu"|"storage", amount }) -> { kind, amount, recommended: [Option], cheapest: Option|null, cheapestId, hostsFound, balance, cashHours }  '
    + 'Option = { optionId, offerIds: string[], hosts: string[], trust, fast, reliability, cpuModel, gpuName, available, spec, copies, perHour: number /* credits */, '
    + 'cashHours: boolean /* every host takes Cash hours */, hoursPerHour: number /* Cash hours used per hour (1 per host) */ }  '
    + '(recommended: most trusted first, then cheapest; balance = my credits, cashHours = my Cash hours)',
  'computer.addPart': '({ kind, amount, offerIds: string[], payWith?: "platform"|"cash_hours", agreeRules? }) -> { partId, rentalIds, state: "starting"|"requested" }  (agreeRules = state.legal.rulesVersion after the rules dialog: needed for ram, cpu and storage, not gpu)  (Cash hours wait for the host to say yes; storage: credits only)',
  'computer.removePart': '({ partId }) -> {}  stops the part (ends its rental(s))',
  'computer.dismissPart': '({ partId }) -> {}  hides a stopped part from the list',
  'computer.watch': '({ on }) -> { watching, seconds }  live graphs while the page is open (on: true renews a 2-minute lease)',
  'computer.pickFiles': '({ tool }) -> { files, folder: null, count, bytes, names, command }  file picker; command = suggested program command',
  'computer.pickFolder': '({ tool }) -> { files: [], folder|null, count, bytes, names, command }  folder picker',
  'computer.send': '({ tool, partId, files?, folder?, command? }) -> { packageId }  packs the files into ONE package and sends it to a part',
  'computer.retry': '({ packageId }) -> { packageId }  sends a failed package again (replaces it in the list); for a stored package: brings it back again',
  'computer.fetch': '({ packageId }) -> { packageId }  brings a stored package back (one file), checks it and opens it into a new result folder',
  'computer.removePackage': '({ packageId }) -> {}  removes a finished package from the list (keeps its result folder)',
  'computer.openResult': '({ packageId }) -> {}  opens the package\'s result folder',
  'computer.openResultsFolder': '() -> {}  opens the folder that holds all result packages',
  'computer.chooseResultsFolder': '() -> { folder|null }  folder picker for where result packages go',
};

const EVENTS = {
  'computer.output': '{ packageId, data }  live text output of a running package',
};

module.exports = { METHODS, EVENTS };
