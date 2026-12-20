'use strict';
// The UI <-> engine contract.
//
// The UI calls window.fc.call(method, params) and listens with window.fc.on(event, callback).
// The Electron main process only forwards methods listed in METHODS (the allowlist).
//
// Money values are in credits. Quotes keep micro-credit precision. Bonus hours are free
// rental hours earned by sharing (they pay for time, and the host says yes first). Internally the hub stores
// micro-credits (1 credit = 1,000,000 micro) and milli-hours. In code Bonus hours keep their old name: cashHours,
// acceptCashHours, payWith 'cash_hours', unit 'cash_hours'. People only ever see the words "Bonus hours".
//
// ---------------------------------------------------------------------------
// State (pushed with the 'state' event and returned by 'app.getState')
// ---------------------------------------------------------------------------
// {
//   ready: boolean,                          // engine finished starting
//   app: { version: string, hotfix: number|null },  // this app's version, e.g. '0.0.1.4' (show it as "V0.0.1.4"); hotfix: the
//                                            // important fix in use for this version (show "V0.0.1.9 (hotfix 1)"), null = none
//   hub: { mode: 'local'|'supabase', connected: boolean,
//          status: 'ok'|'connecting'|'down'|'old', // status light: ok = green "Working"; connecting = yellow "Connecting...";
//                                            // down = red "Can't reach FastCompute right now"; old = yellow "FastCompute is
//                                            // being updated. Some things may not work for a few minutes."
//          version: number|null,             // hub version (hub_info)
//          fees: { platform: number|null, gpuPro: number|null } },
//                                            // ^ V0.0.2.1: what the hub keeps of what renters pay (0..1, e.g. 0.5); gpuPro: the
//                                            //   lower fee for graphics cards on Windows 11 Pro (machine.win11Pro), null = off
//   support: { state: 'ok'|'out_of_support', latest: string|null, min: string|null, message: string|null },
//                                            // out_of_support: this version is too old. Show ONLY a blocking popup with message,
//                                            // [Update now] (update.install { when: 'now' }) and Help; nothing else works
//   blocked: null | { kind: 'account'|'ip', message: string },   // banned account / blocked internet connection (ad farming):
//                                            // show only this message, with Sign out, Switch account and Email us
//   rentShareBlocked: null | { message: string, latest: string|null },
//                                            // ^ hub v15 "view only" (hub_info active_min): this version can't rent or share any
//                                            //   more, everything else works. Show a calm banner with [Update] (the update popup);
//                                            //   renting, Add to cart, Assemble, saying yes to a request and turning a share on
//                                            //   are off. Shares that are on say "Paused" (no new renters); rentals that run go on
//   update: { state: 'none'|'checking'|'available'|'downloading'|'ready'|'waiting'|'installing'|'error',
//             version: string|null, notes: string|null, sizeMb: number|null, progress: number /*0..100*/,
//             message: string|null, later: boolean,  // later: the person said Later (show a small "Update" button, no popup)
//             busyHosting: number },         // people using this PC now: updating now stops their PCs (Trust Score -5 each)
//   whatsNew: null | { version: string, notes: string },   // after an update: show once, then whatsNew.seen()
//   hotfixNotice: null | { kind: 'applied'|'rolled-back', number: number, notes: string },
//                                            // "Important notice" once after a hotfix went in by itself (applied: what was fixed)
//                                            // or was taken back out because FastCompute did not run well with it; then hotfix.noticeSeen()
//   notices: [{ id: string, level: 'info'|'warn', text: string }],  // known problems (from GitHub): banner with X (notices.dismiss)
//   user: null | {
//     id: string, name: string, email: string|null,
//     avatar: string|null,                   // data: URL of the Google picture, null = show blank avatar
//     alias: string,                         // anonymous public name, e.g. 'A7F3' (shown as "Host #A7F3")
//     credits: number,                       // 200 free at sign-up (once per PC, hub v14); earn more by sharing or with ads in the phone app
//     cashHours: number,                     // Bonus hours: free rental hours (1 for every 500 credits earned by sharing,
//                                            //   +0.25 for every full hour as a backup host)
//     cashProgress: number, cashHourCredits: number,   // credits earned toward the next Bonus hour / per hour (500)
//     backupMinutes: number,                 // minutes as a backup host toward the next +0.25 Bonus hour (60 needed)
//     trust: number, trustByKind: { renter, minipc, gpu, storage },   // Trust Score (starts at 0, no maximum)
//     fee: number,                           // platform fee: hosts get (1 - fee) of what renters pay (0.5)
//     nextAdAt: string|null,                 // phone app: next ad allowed at
//     heldCredits: number,                   // hub v14: earned by sharing but on hold (new accounts: added 24 hours later)
//     heldNextAt: string|null, heldUntil: string|null,   // when the next / the last held credits are added
//     newAccount: boolean,                   // used FastCompute on fewer than 7 days (its earnings are held)
//     gift: null | { given: boolean, note: 'pc_used'|'rejoined'|'needs_update'|null }
//                                            //   ^ the free 200 credits; not given: this PC already gave them (pc_used),
//                                            //     this Google account had them before (rejoined), or an old app (needs_update)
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
//     diskFreeGb: number,
//     windowsEdition: string|null, windowsBuild: string|null,   // V0.0.2.1: e.g. 'Professional' / 'Core' (Home), '26100'
//     win11Pro: boolean                      // Windows 11 Pro, Enterprise or Education (the hub's gpu_pro fee applies)
//   },
//   sharing: {                               // prices are credits per unit (0 to 100 each; more: "That price is too high. The most is 100 credits."); every share also has
//                                            //   acceptCashHours: boolean (people may pay with Bonus hours; I say yes first)
//                                            // and stoppingAt: string|null (ISO): I gave notice (sharing.stopWithNotice);
//                                            //   the share takes no new renters and turns off by itself then
//     minipc:  { enabled: boolean, cores: number, ramGb: number, diskGb: number,   // (a rented mini-PC always uses the
//                                                                              //  RENTER's own internet, never mine)
//                slots: number,              // "People at the same time" (1 to 4, hub v11): the cores, memory and disk
//                                            //   are split equally between them (whole cores/GB, at least 1 each)
//                prices: { cpuCoreHour: number, ramGbHour: number, diskGbDay: number },
//                used: { cores: number, ramGb: number, diskGb: number }, guests: number,
//                desktop: { state: 'idle'|'building'|'ready'|'error'|'unsupported', progress: number /*0..100, one decimal*/,
//                           text: string, step?: 'download'|'setup'|'pack'|'check', label?: string, detail?: string },
//                                            //   ^ the Ubuntu 24.04 desktop renters can pick (made once, in the background, as
//                                            //   soon as the app opens). While building it changes about every second: label
//                                            //   e.g. "Downloading Ubuntu 24.04", detail e.g. "Downloaded 412 of 598 MB"
//                desktops?: { ubuntu: Desktop, ubuntu2604: Desktop, ubuntu2610: Desktop } },
//                                            //   ^ V0.0.1.9+: all three Ubuntus renters can pick, each shaped like desktop
//                                            //   (desktops.ubuntu = desktop). This PC makes them once, one at a time; one
//                                            //   waiting for its turn may be 'building' with detail "Waiting for its turn".
//                                            //   Missing (older engines): only desktop. V0.0.2.1+: also the Ubuntu
//                                            //   Servers (no desktop), 'ubuntu-server', 'ubuntu2604-server', 'ubuntu2610-server'
//     storage: { enabled: boolean, gb: number, folder: string, prices: { storageGb: number }, usedGb: number },
//                                            //   ^ storageGb: credits per GB per copy for 30 days on hub v15+
//     gpu:     { enabled: boolean, prices: { gpuMinute: number }, busy: boolean },
//                                            // ^ whole-PC shares ("Share your PC", rented on the Rent page)
//     max: {                                 // the most each amount can be right now (other enabled shares subtracted)
//       minipc: { cores, ramGb, diskGb }, storage: { gb }
//     },
//     earnedToday: number, earnedTotal: number
//   },
//   rentals: [{                              // things I rent from others
//     id: string, kind: 'minipc'|'storage'|'gpu',
//     state: 'requested'|'starting'|'booting'|'active'|'failover'|'ended'|'denied'|'out_of_credit'|'error'|'waiting',
//                                            // requested = a Bonus-hours request waiting for the host (10 min)
//                                            // waiting = storage from cart.assemble ("Keep my files") waiting for a storage
//                                            //   host (only on this PC; review and confirm a new quote, or remove it with rental.end)
//     host: string,                          // e.g. 'Host #A7F3'
//     hostName: string|null,                 // the host's username (hub v10+): show it instead of host when set
//     spec: { cores?: number, ramGb?: number, diskGb?: number, gb?: number },
//     backup: boolean,
//     backupHistory?: [{ at: string /*ISO*/, diskReset: boolean }],  // mini-PC host changes unlocked here, newest first
//     usage: { cpuPct?: number, ramGb?: number, diskGb?: number, storedGb?: number, gpuSeconds?: number },
//     spentCredits: number, ratePerHour: number, startedAt: string /*ISO*/, message: string,
//     storageOnStop?: 'keep'|'end'|null,
//     storageRenewsAt?: string|null, storageCost?: number|null, // no renewal on storage purchased before hub v15
//     purpose: 'minipc'|'ram'|'cpu'|'gpu'|'storage', hostTrust: number,
//     payWith: 'platform'|'cash_hours', hoursUsed: number, requestExpiresAt: string|null,
//     os: 'terminal'|'alpine'|'ubuntu'|'ubuntu2604'|'ubuntu2610'|null,
//                                            // mini-PCs: the small Linux (terminal), Alpine (the same small Linux, with
//                                            //   python3, git, nano, curl, htop ready) or an Ubuntu desktop (desktop.open):
//                                            //   ubuntu = Ubuntu 24.04 (starts the fastest), ubuntu2604 = Ubuntu 26.04 LTS
//                                            //   (updates until 2031), ubuntu2610 = Ubuntu 26.10 (the very newest,
//                                            //   updates until about mid-2027). Every os starting with "ubuntu" is a desktop
//                                            //   unless edition is 'server'
//     edition?: 'desktop'|'server'|null,     // V0.0.2.1: Ubuntu PCs only ("Desktop or Server?"): 'server' = no desktop,
//                                            //   just the terminal (no desktop.open), shown as e.g. "Ubuntu 26.04 Server"
//     login?: { username: 'fc', status: 'ready'|'pending'|'unavailable' } | null,
//                                            // mini-PCs (V0.0.1.9+): the login inside the rented PC, a new password for every
//                                            //   rental (for sudo inside it). The password is never in the state: rental.login.
//                                            //   pending = still starting (works once it is ready); unavailable = the host's
//                                            //   PC is from an older app (no password, no sudo). null for storage/GPU
//     computerId: string|null,               // parts built together by cart.assemble share one id: show them as one computer
//     internet?: null | { on: boolean, usedBytes: number, pausedUntil: number|null },
//                                            // mini-PCs: "Internet for this computer" (rental.internet turns it off/on; its
//                                            //   internet is this PC's own). usedBytes = in + out since the app started;
//                                            //   pausedUntil = paused by the 10 GB-an-hour limit until then (ms). null otherwise
//     start: null | { pct: number, step: 'asking'|'disk'|'image'|'booting'|'connecting', text: string,
//                     prep?: { what: 'ubuntu'|'small', pct: number, label: string, detail: string, name?: string } },
//                                            //   ^ only while a mini-PC starts: the progress bar (pct 0..100; image = the host
//                                            //   still makes the Ubuntu desktop, ubuntu only, and prep is the host's own
//                                            //   progress for it: name e.g. "Ubuntu 26.04", label e.g. "Downloading Ubuntu
//                                            //   26.04"); null when ready or stopped
//     quitAt: string|null,                   // the host gave notice: at this time the rental moves or ends
//     moving: boolean,                       // true = the mini-PC moves to another PC by itself then
//     notice: string|null                    // ready-made sentence for the renter, e.g. 'The host is leaving at 14:30. ...'
//   }],
//   hosting: [{                              // things others rent from me
//     id: string, kind: 'minipc'|'storage'|'gpu', state: string, role: 'main'|'standby',
//     renter: string,                        // e.g. 'Renter #9C2B'
//     renterName: string|null,               // the renter's username (hub v10+): show it instead of renter when set
//     spec: object, usage: object, earnedCredits: number,
//     purpose: string, renterTrust: number,
//     payWith: 'platform'|'cash_hours',
//     requestExpiresAt: string|null,         // state 'requested' = a Bonus-hours request waiting for my yes/no
//     shareAs: 'pc'|'ram'|'cpu'|'gpu'|'storage', // 'pc' (Share your PC); the others only for "Share a part" rentals from old versions
//     quitAt: string|null                    // I gave notice: it moves (whole mini-PCs) or ends at this time
//   }],
//   storage: { files: [{ id: string, name: string, size: number /*bytes*/, uploadedAt: string, copies: number }],
//              usedGb: number, quotaGb: number },
//   cart: {                                  // the Rent page cart: parts for ONE computer (kept on this PC per account)
//     items: [{ id: string, kind: 'pc'|'gpu'|'storage', offerId: string|null, host: string|null,
//               cores?: number, ramGb?: number, diskGb?: number, gb?: number,   // pc: cores/ramGb/diskGb; storage: gb
//               perHour: number, oneTime: number, copies?: [{ offerId, host, gb, cost }] }],
//                                            // only one pc item (the brain: cores + RAM + disk from one host's PC);
//                                            // storage offerId null = the storage network picks the hosts (2 copies)
//     revision: number, perHour: number, withBackupPerHour: number, oneTime: number, // storage due now and every 30 days
//     warnings: [{ part: 'pc'|'cpu'|'ram'|'disk'|'gpu'|'storage', level: 'block'|'warn'|'info', text: string }]
//                                            // block = cart.assemble refuses (no PC); warn = "a bit small"; info = just so you know
//   },
//   settings: { startWithWindows: boolean, privateMode: boolean,
//               publicName: string|null }    // "Show a username instead of my ID" (null = off: others see the ID)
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

  'sharing.update': '({ kind: "minipc"|"storage"|"gpu", enabled?, cores?, ramGb?, diskGb?, slots?, gb?, prices?, acceptCashHours?, agreeHost? }) -> State.sharing  (throws a plain-English error when an amount is already shared). '
    + 'slots (minipc): people at the same time, 1 to 4, at most the cores and GB of memory shared ("Each person needs at least 1 core and 1 GB of memory. Pick up to 2 people."). '
    + 'Turning a share ON (enabled: true while it is off) needs agreeHost = state.legal.hostVersion, sent only after the person clicked Agree in the '
    + 'host dialog (legal.get hostTitle/hostText), every time; without it: "Please agree to the host rules first." '
    + 'prices: each 0 to 100 credits (more: "That price is too high. The most is 100 credits."); storage: { storageGb } per GB per copy every 30 days on hub v15+',
  'sharing.stopWithNotice': '({ kind }, minutes: 10|30|60) -> { stoppingAt: string|null, rentals: number, trustChange: number }  '
    + '"Stop sharing" while people use it: they are told now; whole mini-PCs move to another PC by itself at stoppingAt, '
    + 'other rentals end then; the share takes no new renters and turns off by itself. Trust Score: 60 min 0, 30 min -2, '
    + '10 min -4 (stopping right away with sharing.update enabled:false costs -5 per running rental). rentals 0 = nobody was '
    + 'using it, so it turned off at once. Taking it back ("Keep sharing"): sharing.update({ kind, enabled: true })',
  'sharing.chooseFolder': '() -> { folder|null }  folder picker for shared storage',

  'market.list': '({ kind: "all"|"minipc"|"storage"|"gpu", need?, limit? (<=50) }) -> [{ offerId, kind, host, hostName, online, fast, cap, prices, acceptCashHours, trust, trustAll, reliability, internet, gpuName, cpuModel, desktopReady, desktopState, desktopPct, desktops, slots, slotsFree, slotCap, estPerHour }]  most trusted first '
    + '(hostName: the host\'s username or null: show it instead of host when set) '
    + '(storage prices: { storageGb } credits per GB per copy every 30 days on hub v15+) '
    + '(desktopReady: mini-PCs whose host already has the Ubuntu 24.04 desktop ready (starts in about a minute); desktopState (hub v12, else null): '
    + '"building" = that PC is getting Ubuntu ready right now (desktopPct %): Ubuntu can be picked there too, the renter watches it get ready '
    + 'and billing starts at Ready or 15 minutes after the first running report, whichever comes first; other PCs can not start Ubuntu) '
    + '(desktops (V0.0.1.9+): { ubuntu2604?: { state, pct }, ubuntu2610?: { state, pct } } with state "idle"|"building"|"ready"|"error"|'
    + '"unsupported" and pct 0..100 or null: the same rules for Ubuntu 26.04 and 26.10 (pick it when ready or building); a missing key = '
    + 'that host can not run it) '
    + '(servers (V0.0.2.1+, hub v15): { ubuntu?: { state, pct }, ubuntu2604?: ..., ubuntu2610?: ... } the Ubuntu Servers (no desktop) the '
    + 'same way; {} = an older host or hub: no Server there) '
    + '(slots: a PC split into places, hub v11: people at the same time, or null; slotsFree: free places; slotCap: { cores, ramGb, diskGb } the most one person may rent; cap is never more than slotCap; PCs with no free place are not listed) '
    + '(internet: always true for hosts on this version, where mini-PCs use the renter\'s own internet; false only from old host apps)',
  'rent.minipc': '({ offerId?, cores, ramGb, diskGb, backup, payWith?: "platform"|"cash_hours", os?: "terminal"|"ubuntu"|"ubuntu2604"|"ubuntu2610"|"alpine", '
    + 'edition?: "desktop"|"server", useReason?: "ai"|"gaming"|"render"|"general"|null, expectedPrices?, agreeRules }) -> { rentalId, state }  '
    + 'agreeRules = state.legal.rulesVersion, sent only after the person clicked Agree in the rules dialog (every time, before every new PC); '
    + 'without it: "Please agree to the FastCompute rules first." '
    + 'cash_hours -> state "requested" until the host says yes (10 minutes; no backup; needs at least 0.25 Bonus hours). '
    + 'os "ubuntu" = the Ubuntu 24.04 desktop, "ubuntu2604" = Ubuntu 26.04, "ubuntu2610" = Ubuntu 26.10 (each needs ramGb >= 2; whole PCs only; '
    + 'the host may need a few minutes the first time); '
    + 'edition (V0.0.2.1, Ubuntu only; default "desktop"): "server" = that Ubuntu without a desktop, just the terminal (ramGb >= 1 is '
    + 'enough; only on PCs whose market.list servers[os] is ready or building, else "This PC can\'t get Ubuntu Server ready right now. '
    + 'Pick Desktop, or another PC."); useReason ("Why are you renting this?", V0.0.2.1): kept with the rental at the hub (hub v15), '
    + 'null = Skip; '
    + 'os "alpine" = the small Linux with its handy tools (python3, git, nano, curl, htop), opened in the Terminal',
  'rent.quoteStorage': '({ gb, offerId? }) -> { gb, copies: [{ offerId, host, gb, cost }], total }  one or two copies, selected offer first',
  'rent.storage': '({ copies, waitingId?, agreeRules }) -> { rentalIds }  buy all quoted copies or none; credits now and every 30 days',
  'rent.gpu': '({ offerId?, expectedPrices?, payWith?: "platform"|"cash_hours" }) -> { rentalId, state }',
  'cart.add': '({ offerId, kind: "pc"|"gpu"|"storage", cores?, ramGb?, diskGb?, gb?, copies? }) -> State.cart  adds an offer from the Rent page. '
    + 'Only one pc: adding a pc replaces the pc in the cart (ask "Replace the PC in your cart?" first). Amounts must fit what that host has '
    + 'free (plain-English error otherwise; missing amounts get small defaults). storage: offerId may be null = the network picks the hosts',
  'cart.update': '({ id, cores?, ramGb?, diskGb?, gb? }) -> State.cart  changes the amounts of one item (must still fit the host)',
  'cart.remove': '({ id }) -> State.cart',
  'cart.clear': '() -> State.cart',
  'cart.assemble': '({ os: "terminal"|"alpine"|"ubuntu"|"ubuntu2604"|"ubuntu2610", edition?: "desktop"|"server", useReason?: "ai"|"gaming"|"render"|"general"|null, '
    + 'keepFiles: boolean, revision, backup?: boolean, payWith?, agreeRules }) -> { computerId, rentalIds }  '
    + 'rents the cart as ONE computer: the pc (rent.minipc with os, edition and useReason; backup when keepFiles or backup), then the gpu, then the storage; '
    + 'all get state.rentals[].computerId = computerId. Empties the cart. No pc: "Add a PC first. It is the brain of your computer." '
    + 'If a part can not be rented, the parts already started are stopped, the cart stays and the error says what happened. '
    + 'keepFiles: stopping the computer (rental.end on its pc) keeps the storage as its own rental ("Your files"); if no storage host is '
    + 'online, the computer still starts and the storage waits on this PC (state.rentals state "waiting") for fresh approval. '
    + 'agreeRules like rent.minipc',
  'rental.end': '({ rentalId }) -> {}  (a waiting Bonus-hours request is cancelled; as the host: says no). The pc of an assembled '
    + 'computer also stops its gpu and storage (storage stays with keepFiles); a "waiting" storage is just removed',
  'rental.answer': '({ rentalId, accept }) -> { state }  host says yes/no to a Bonus-hours request (earns Trust Score)',
  'rental.bootConsole': '({ rentalId }) -> { found, state, ready, start, os, host, hostName, message, startedAt, screen: "live"|"waiting"|"none", '
    + 'lines: string[], spentCredits: number, storageOnStop?, payWith?, canUseAlpine: boolean, login? }  the "Starting your computer" window (asks about every second): the '
    + 'mini-PC\'s start progress (like state.rentals[].start: while the host gets Ubuntu ready, start.step is "image" and start.prep '
    + '{ what, pct, label, detail, name? } is the host\'s own progress, live every second from hosts V0.0.1.9+) and its screen while it starts '
    + '(the last 400 plain-text lines it printed; untrusted, show as text only). canUseAlpine: an Ubuntu PC still waiting for its host to '
    + 'get Ubuntu ready (or that could not): rental.useAlpine. screen none = this host can not show it (older version) or nothing to show; '
    + 'found false = not one of my mini-PCs (any more). login: like state.rentals[].login (the ready view shows it; without it the window '
    + 'asks rental.login once)',
  'rental.useAlpine': '({ rentalId }) -> { os }  "Use Alpine instead (starts now)": an Ubuntu PC whose host is still getting Ubuntu ready '
    + 'starts the small Linux (Alpine) right away instead; then state.rentals[].os is "alpine". Older hosts: "This host has an older '
    + 'FastCompute, so it can not switch. Cancel and rent Alpine instead."',
  'rental.login': '({ rentalId }) -> { username: "fc", password: string|null, status: "ready"|"pending"|"unavailable" }  the login inside one '
    + 'of my mini-PCs (V0.0.1.9+): a new password for every rental, three groups of 4 lowercase letters/digits joined by "-" (e.g. '
    + '"k7pm-3xqd-9rtw"); it works for sudo inside that PC only. pending = the PC is still starting (it works once it is ready); '
    + 'unavailable = the host\'s PC is from an older app (no password). My stuff and the "Starting your computer" window ask for it '
    + 'only when the person presses Show or Copy',
  'rental.internet': '({ rentalId, on }) -> { on }  "Internet for this computer" in My stuff: turns the internet of one of my mini-PCs '
    + 'off or on (it is this PC\'s own internet; on by default, kept on this PC). state.rentals[].internet shows it',

  'desktop.open': '({ rentalId, width?, height? }) -> { url, width, height, fastInput }  Ubuntu desktops only: starts the desktop and returns a private '
    + 'ws://127.0.0.1:<port>/<secret> address carrying its screen (VNC/RFB, e.g. for noVNC). Size 800x600..3840x2160, default 1600x900. '
    + 'fastInput is true only on a direct connection, never over Tor or the relay.',
  'desktop.close': '({ rentalId }) -> {}  closes the screen address (the desktop keeps running inside the PC)',

  'wallet.history': '() -> { ledger: [{ amount, unit: "credits"|"cash_hours", reason, at, hold: "held"|"released"|"taken_back"|null, holdUntil: string|null }], '
    + 'trust: [{ kind, delta, reason, at }] }  (hub v14: hold "held" = earned by a new account, added at holdUntil; reason "taken_back" = cheating)',

  'terminal.open': '({ rentalId }) -> { termId }',
  'terminal.write': '({ termId, data }) -> {}',
  'terminal.resize': '({ termId, cols, rows }) -> {}',
  'terminal.close': '({ termId }) -> {}',

  'files.upload': '({ paths? }) -> { started }  no paths = file picker',
  'files.download': '({ fileId }) -> { savedTo|null }  save dialog',
  'files.delete': '({ fileId }) -> {}',

  'gpu.runDemo': '({ demo: "fractal"|"speedtest" }) -> { image?: dataURL, text, gpuSeconds, credits }',

  'connect.bridge': '({ rentalId }) -> { host, port, user, sshCommand, keyPath }',
  'connect.openVSCode': '({ rentalId }) -> {}',

  'settings.update': '({ startWithWindows?, privateMode?, publicName? }) -> State.settings  publicName: "Show a username instead of my ID" '
    + '(3-20 letters, numbers or _, not your real name, unique; "" or null turns it off). The hub checks it and its plain-English error is '
    + 'passed on; with a hub older than v10: "This needs a newer hub. Try again later."',
  'settings.enableSpeedBoost': '() -> { ok, rebootNeeded }  turns on Windows Hypervisor Platform (asks for admin)',

  'update.check': '() -> State.update  checks GitHub for a newer FastCompute now (it also checks by itself at start and every 6 hours)',
  'update.install': '({ when: "now"|"when_free" }) -> State.update  downloads it (if needed), checks it was not changed, closes FastCompute and '
    + 'installs it over this version (sign-in, settings and files stay); FastCompute opens again by itself. when_free waits until nobody '
    + 'is using this PC (no Trust Score lost); now stops people\'s PCs first (Trust Score -5 each, like going offline)',
  'update.later': '() -> {}  hides the update popup until the next version (state.update.later = true)',
  'whatsNew.seen': '() -> {}  hides state.whatsNew',
  'hotfix.noticeSeen': '() -> {}  hides state.hotfixNotice (the "Important notice" after a hotfix)',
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
};

module.exports = { METHODS, EVENTS, METHOD_NAMES: Object.keys(METHODS), EVENT_NAMES: Object.keys(EVENTS) };
