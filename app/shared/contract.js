'use strict';
// The UI <-> engine contract.
//
// The UI calls window.fc.call(method, params) and listens with window.fc.on(event, callback).
// The Electron main process only forwards methods listed in METHODS (the allowlist).
//
// All money values the UI sees are in credits (numbers with up to 2 decimals). Money is credits; Bonus hours are free
// rental hours earned by sharing (they pay for time, and the host says yes first). Internally the hub stores
// micro-credits (1 credit = 1,000,000 micro) and milli-hours. In code Bonus hours keep their old name: cashHours,
// acceptCashHours, payWith 'cash_hours', unit 'cash_hours'. People only ever see the words "Bonus hours".
//
// ---------------------------------------------------------------------------
// State (pushed with the 'state' event and returned by 'app.getState')
// ---------------------------------------------------------------------------
// {
//   ready: boolean,                          // engine finished starting
//   app: { version: string },                // this app's version, e.g. '0.0.1.4' (show it as "V0.0.1.4")
//   hub: { mode: 'local'|'supabase', connected: boolean,
//          status: 'ok'|'connecting'|'down'|'old', // status light: ok = green "Working"; connecting = yellow "Connecting...";
//                                            // down = red "Can't reach FastCompute right now"; old = yellow "FastCompute is
//                                            // being updated. Some things may not work for a few minutes."
//          version: number|null },           // hub version (hub_info)
//   support: { state: 'ok'|'out_of_support', latest: string|null, min: string|null, message: string|null },
//                                            // out_of_support: this version is too old. Show ONLY a blocking popup with message,
//                                            // [Update now] (update.install { when: 'now' }) and Help; nothing else works
//   blocked: null | { kind: 'account'|'ip', message: string },   // banned account / blocked internet connection (ad farming):
//                                            // show only this message, with Sign out, Switch account and Email us
//   update: { state: 'none'|'checking'|'available'|'downloading'|'ready'|'waiting'|'installing'|'error',
//             version: string|null, notes: string|null, sizeMb: number|null, progress: number /*0..100*/,
//             message: string|null, later: boolean,  // later: the person said Later (show a small "Update" button, no popup)
//             busyHosting: number },         // people using this PC now: updating now stops their PCs (Trust Score -5 each)
//   whatsNew: null | { version: string, notes: string },   // after an update: show once, then whatsNew.seen()
//   notices: [{ id: string, level: 'info'|'warn', text: string }],  // known problems (from GitHub): banner with X (notices.dismiss)
//   user: null | {
//     id: string, name: string, email: string|null,
//     avatar: string|null,                   // data: URL of the Google picture, null = show blank avatar
//     alias: string,                         // anonymous public name, e.g. 'A7F3' (shown as "Host #A7F3")
//     credits: number,                       // 200 free at sign-up; earn more by sharing or with ads in the phone app
//     cashHours: number,                     // Bonus hours: free rental hours (1 for every 500 credits earned by sharing,
//                                            //   +0.25 for every full hour as a backup host)
//     cashProgress: number, cashHourCredits: number,   // credits earned toward the next Bonus hour / per hour (500)
//     backupMinutes: number,                 // minutes as a backup host toward the next +0.25 Bonus hour (60 needed)
//     trust: number, trustByKind: { renter, minipc, gpu, storage },   // Trust Score (starts at 0, no maximum)
//     fee: number,                           // platform fee: hosts get (1 - fee) of what renters pay (0.5)
//     nextAdAt: string|null                  // phone app: next ad allowed at
//   },
//   legal: { termsVersion: string, rulesVersion: string,   // texts: legal.get
//            hostVersion: string,            // host rules ("Before you share this PC"): agreeHost for sharing.update
//            hostNeeded: boolean,            // sharing from before the host promise waits for it: show the host dialog -> legal.acceptHost
//            termsNeeded: boolean },        // signed in but this account has not agreed to these Terms: ask first (legal.acceptTerms)
//   accounts: [{                             // every account saved on this PC, most recently used first ([] = none)
//     id: string, name: string, email: string|null,
//     avatar: string|null,                   // data: URL or null (blank avatar)
//     current: boolean,                      // the signed-in one (state.user)
//     switching: boolean,                    // true while the app is switching to it
//     stopsRentals: number                   // current account only: rentals from this PC that stop if it leaves
//   }],                                      // (switch, add another account, sign out); stored files stay
//   privacy: {
//     privateMode: boolean,                  // true = hide IP through Tor
//     tor: { state: 'off'|'starting'|'ready'|'error', progress: number /*0..100*/, message: string }
//   },
//   machine: {
//     cpuModel: string, cores: number, ramGb: number,
//     gpuName: string|null, gpuSupported: boolean,
//     accel: 'whpx'|'tcg',                   // whpx = fast mini-PCs, tcg = slow (speed boost not enabled)
//     diskFreeGb: number
//   },
//   sharing: {                               // prices are credits per unit; every share (and part) also has
//                                            //   acceptCashHours: boolean (people may pay with Bonus hours; I say yes first)
//                                            // and stoppingAt: string|null (ISO): I gave notice (sharing.stopWithNotice);
//                                            //   the share takes no new renters and turns off by itself then
//     minipc:  { enabled: boolean, cores: number, ramGb: number, diskGb: number,   // (a rented mini-PC always uses the
//                                                                              //  RENTER's own internet, never mine)
//                prices: { cpuCoreHour: number, ramGbHour: number, diskGbDay: number },
//                used: { cores: number, ramGb: number, diskGb: number }, guests: number,
//                desktop: { state: 'idle'|'building'|'ready'|'error', progress: number, text: string } },
//                                            //   ^ the Ubuntu desktop renters can pick (made once, in the background)
//     storage: { enabled: boolean, gb: number, folder: string, prices: { storageGbDay: number }, usedGb: number },
//     gpu:     { enabled: boolean, prices: { gpuMinute: number }, busy: boolean },
//                                            // ^ whole-PC shares ("Share your PC", rented on the Rent page)
//     parts: {                               // "Share a part": separate offers for "Add to My Computer", own amounts/prices
//       ram:     { enabled, ramGb, prices: { ramGbHour }, used: { ramGb, cores }, guests, status },   // +1 free core per 8 GB
//       cpu:     { enabled, cores, prices: { cpuCoreHour }, used: { cores, ramGb }, guests, status, ramPerCoreGb: 2 },
//       gpu:     { enabled, prices: { gpuMinute }, busy, guests, status },  // GPU on in both tabs: 2 jobs at once each
//       storage: { enabled, gb, prices: { storageGbDay }, usedGb, guests, status }   // same folder as storage above
//     },
//     max: {                                 // the most each amount can be right now (other enabled shares subtracted)
//       minipc: { cores, ramGb, diskGb }, storage: { gb },
//       parts: { ram: { ramGb }, cpu: { cores }, storage: { gb } }
//     },
//     earnedToday: number, earnedTotal: number
//   },
//   rentals: [{                              // things I rent from others
//     id: string, kind: 'minipc'|'storage'|'gpu',
//     state: 'requested'|'starting'|'booting'|'active'|'failover'|'ended'|'denied'|'out_of_credit'|'error',
//                                            // requested = a Bonus-hours request waiting for the host (10 min)
//     host: string,                          // e.g. 'Host #A7F3'
//     spec: { cores?: number, ramGb?: number, diskGb?: number, gb?: number },
//     backup: boolean,
//     usage: { cpuPct?: number, ramGb?: number, diskGb?: number, storedGb?: number, gpuSeconds?: number },
//     spentCredits: number, ratePerHour: number, startedAt: string /*ISO*/, message: string,
//     purpose: 'minipc'|'ram'|'cpu'|'gpu'|'storage', hostTrust: number,
//     payWith: 'platform'|'cash_hours', hoursUsed: number, requestExpiresAt: string|null,
//     os: 'terminal'|'ubuntu'|null,          // mini-PCs: the small Linux (terminal) or the Ubuntu desktop (desktop.open)
//     quitAt: string|null,                   // the host gave notice: at this time the rental moves or ends
//     moving: boolean,                       // true = the mini-PC moves to another PC by itself then
//     notice: string|null                    // ready-made sentence for the renter, e.g. 'The host is leaving at 14:30. ...'
//   }],
//   hosting: [{                              // things others rent from me
//     id: string, kind: 'minipc'|'storage'|'gpu', state: string, role: 'main'|'standby',
//     renter: string,                        // e.g. 'Renter #9C2B'
//     spec: object, usage: object, earnedCredits: number,
//     purpose: string, renterTrust: number,
//     payWith: 'platform'|'cash_hours',
//     requestExpiresAt: string|null,         // state 'requested' = a Bonus-hours request waiting for my yes/no
//     shareAs: 'pc'|'ram'|'cpu'|'gpu'|'storage', // which share it was rented from (whole PC or a part)
//     quitAt: string|null                    // I gave notice: it moves (whole mini-PCs) or ends at this time
//   }],
//   storage: { files: [{ id: string, name: string, size: number /*bytes*/, uploadedAt: string, copies: number }],
//              usedGb: number, quotaGb: number },
//   turbo: {
//     folder: string, folderEnabled: boolean, rightClick: boolean, cliCommand: string,
//     jobs: [{ id: string, name: string, preset: string,
//              state: 'queued'|'renting'|'uploading'|'running'|'downloading'|'done'|'failed',
//              progress: number /*0..100*/, resultPath: string|null, message: string }]
//   },
//   settings: { startWithWindows: boolean, privateMode: boolean }
// }

const METHODS = {
  'app.getState': '() -> State',
  'app.openExternal': '({ url }) -> {}  (https only)',

  'auth.signInGoogle': '({ acceptTerms: { version, ageGroup: "adult"|"minor_with_parent" } }) -> { ok }  opens the browser for Google sign-in '
    + '(gives 200 credits the first time). Show the Terms first (legal.get): without acceptTerms for the current version the engine '
    + 'refuses ("Please read and agree to the Terms first."). '
    + 'While signed in it adds another account: the current one stays saved and the new one becomes current',
  'auth.signInDev': '({ name, acceptTerms }) -> { ok }  local test hub only (while signed in: adds and switches, like signInGoogle)',
  'legal.get': '() -> { termsVersion, termsText, rulesVersion, rulesTitle, rulesText, hostVersion, hostTitle, hostText }  plain text (keep line breaks; lines starting with "  - " are bullets)',
  'legal.acceptTerms': '({ version, ageGroup: "adult"|"minor_with_parent" }) -> { ok }  signed in only: for state.legal.termsNeeded (an account that has not agreed to this version)',
  'legal.licenses': '() -> [{ name, version, license, url, note, text }]  open-source parts inside FastCompute (Settings > Licenses); text = full license text',
  'legal.acceptHost': '({ version }) -> { ok }  for state.legal.hostNeeded: sharing that was on before the host promise existed. Show the host '
    + 'dialog (legal.get hostTitle/hostText); version = state.legal.hostVersion after the person clicked Agree. Their sharing starts again',
  'auth.switchAccount': '({ id }) -> { ok }  switches to a saved account. First the current account leaves this PC: '
    + 'its sharing here stops and its rentals from this PC end (not storage); ask first when stopsRentals > 0',
  'auth.forgetAccount': '({ id }) -> {}  removes a saved account that is not the current one from this PC',
  'auth.signOut': '() -> {}  signs the current account out on this PC only (its sharing and rentals here stop, like a switch) '
    + 'and removes it from state.accounts',

  'sharing.update': '({ kind: "minipc"|"storage"|"gpu", enabled?, cores?, ramGb?, diskGb?, gb?, prices?, acceptCashHours?, agreeHost? } | { part: "ram"|"cpu"|"gpu"|"storage", enabled?, ramGb? (ram), cores? (cpu), gb? (storage), prices?, acceptCashHours?, agreeHost? }) -> State.sharing  (throws a plain-English error when an amount is already shared in the other tab). '
    + 'Turning a share ON (enabled: true while it is off) needs agreeHost = state.legal.hostVersion, sent only after the person clicked Agree in the '
    + 'host dialog (legal.get hostTitle/hostText), every time; without it: "Please agree to the host rules first."',
  'sharing.stopWithNotice': '({ kind } | { part }, minutes: 10|30|60) -> { stoppingAt: string|null, rentals: number, trustChange: number }  '
    + '"Stop sharing" while people use it: they are told now; whole mini-PCs move to another PC by itself at stoppingAt, '
    + 'other rentals end then; the share takes no new renters and turns off by itself. Trust Score: 60 min 0, 30 min -2, '
    + '10 min -4 (stopping right away with sharing.update enabled:false costs -5 per running rental). rentals 0 = nobody was '
    + 'using it, so it turned off at once. Taking it back ("Keep sharing"): sharing.update({ kind|part, enabled: true })',
  'sharing.chooseFolder': '() -> { folder|null }  folder picker for shared storage',

  'market.list': '({ kind: "all"|"minipc"|"storage"|"gpu", need?, limit? (<=50) }) -> [{ offerId, kind, host, online, fast, cap, prices, acceptCashHours, trust, trustAll, reliability, internet, gpuName, cpuModel, desktopReady, estPerHour }]  most trusted first '
    + '(desktopReady: mini-PCs whose host already has the Ubuntu desktop ready, so it starts in about a minute) '
    + '(internet: always true for hosts on this version, where mini-PCs use the renter\'s own internet; false only from old host apps)',
  'rent.minipc': '({ offerId?, cores, ramGb, diskGb, backup, payWith?: "platform"|"cash_hours", purpose?: "minipc"|"ram"|"cpu", os?: "terminal"|"ubuntu", agreeRules }) -> { rentalId, state }  '
    + 'agreeRules = state.legal.rulesVersion, sent only after the person clicked Agree in the rules dialog (every time, before every new PC); '
    + 'without it: "Please agree to the FastCompute rules first." '
    + 'cash_hours -> state "requested" until the host says yes (10 minutes; no backup; needs at least 0.25 Bonus hours). '
    + 'os "ubuntu" = the Ubuntu desktop (needs ramGb >= 2; whole PCs only; the host may need a few minutes the first time)',
  'rent.storage': '({ gb, agreeRules }) -> { rentalIds }  (2 copies on 2 hosts; credits only; agreeRules like rent.minipc)',
  'rent.gpu': '({ offerId?, payWith?: "platform"|"cash_hours" }) -> { rentalId, state }',
  'rental.end': '({ rentalId }) -> {}  (a waiting Bonus-hours request is cancelled; as the host: says no)',
  'rental.answer': '({ rentalId, accept }) -> { state }  host says yes/no to a Bonus-hours request (earns Trust Score)',

  'desktop.open': '({ rentalId, width?, height? }) -> { url, width, height }  Ubuntu PCs only: starts the desktop and returns a private '
    + 'ws://127.0.0.1:<port>/<secret> address carrying its screen (VNC/RFB, e.g. for noVNC). Size 800x600..3840x2160, default 1600x900',
  'desktop.close': '({ rentalId }) -> {}  closes the screen address (the desktop keeps running inside the PC)',

  'wallet.history': '() -> { ledger: [{ amount, unit: "credits"|"cash_hours", reason, at }], trust: [{ kind, delta, reason, at }] }',

  'terminal.open': '({ rentalId }) -> { termId }',
  'terminal.write': '({ termId, data }) -> {}',
  'terminal.resize': '({ termId, cols, rows }) -> {}',
  'terminal.close': '({ termId }) -> {}',

  'files.upload': '({ paths? }) -> { started }  no paths = file picker',
  'files.download': '({ fileId }) -> { savedTo|null }  save dialog',
  'files.delete': '({ fileId }) -> {}',

  'gpu.runDemo': '({ demo: "fractal"|"speedtest" }) -> { image?: dataURL, text, gpuSeconds, credits }',

  'turbo.openFolder': '() -> {}',
  'turbo.setFolderEnabled': '({ enabled }) -> {}',
  'turbo.setRightClick': '({ enabled }) -> {}',
  'turbo.sendJob': '({ files?, preset: "python"|"video-mp4"|"zip"|"custom", command?, baseDir?, resultDir? }) -> { jobId }  no files = picker; baseDir keeps sub-folders (fc run); resultDir = where results go (default Turbo\\Done)',
  'turbo.openResult': '({ jobId }) -> {}',

  'connect.bridge': '({ rentalId }) -> { host, port, user, sshCommand, keyPath }',
  'connect.openVSCode': '({ rentalId }) -> {}',

  'settings.update': '({ startWithWindows?, privateMode? }) -> State.settings',
  'settings.enableSpeedBoost': '() -> { ok, rebootNeeded }  turns on Windows Hypervisor Platform (asks for admin)',

  'update.check': '() -> State.update  checks GitHub for a newer FastCompute now (it also checks by itself at start and every 6 hours)',
  'update.install': '({ when: "now"|"when_free" }) -> State.update  downloads it (if needed), checks it was not changed, closes FastCompute and '
    + 'installs it over this version (sign-in, settings and files stay); FastCompute opens again by itself. when_free waits until nobody '
    + 'is using this PC (no Trust Score lost); now stops people\'s PCs first (Trust Score -5 each, like going offline)',
  'update.later': '() -> {}  hides the update popup until the next version (state.update.later = true)',
  'whatsNew.seen': '() -> {}  hides state.whatsNew',
  'notices.dismiss': '({ id }) -> {}  hides one known-problem banner',

  'support.help': '() -> { faq: [{ q, a }], email: "Support.FastCompute@gmail.com" }  questions and answers in simple words',
  'support.reportProblem': '({ text, includeLogs }) -> { ticket: "FC-123456" }  includeLogs: the person ticked "Add the app\'s notes" '
    + '(recent app log lines, no passwords, keys or files). Shows the ticket number to the person',
  'support.reportUser': '({ rentalId, reason: "illegal"|"deepfake"|"mining"|"rude"|"other", text }) -> { ticket }  reports the other side of a '
    + 'rental (a renter reports the host, a host reports the renter). The reporter never learns who it was',
  'support.emailUs': '({ ticket? }) -> {}  opens the mail app to Support.FastCompute@gmail.com (subject with the ticket number and app version)',
};

const EVENTS = {
  state: 'State (full snapshot, debounced)',
  toast: '{ kind: "info"|"success"|"warn"|"error", text }',
  'terminal.data': '{ termId, data }',
  'terminal.exit': '{ termId, code }',
  'turbo.output': '{ jobId, data }  live text output of a running Turbo job',
};

module.exports = { METHODS, EVENTS, METHOD_NAMES: Object.keys(METHODS), EVENT_NAMES: Object.keys(EVENTS) };

// "Add to My Computer" (rented parts + work packages) keeps its own list in contract-computer.js.
{
  const computer = require('./contract-computer');
  Object.assign(METHODS, computer.METHODS);
  Object.assign(EVENTS, computer.EVENTS);
  module.exports.METHOD_NAMES = Object.keys(METHODS);
  module.exports.EVENT_NAMES = Object.keys(EVENTS);
}
