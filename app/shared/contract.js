'use strict';
// The UI <-> engine contract.
//
// The UI calls window.fc.call(method, params) and listens with window.fc.on(event, callback).
// The Electron main process only forwards methods listed in METHODS (the allowlist).
//
// Money values are in credits. Quotes, Wallet history, held earnings and limits keep micro-credit precision. Bonus hours are free
// rental hours earned by sharing (they pay for time, and the host says yes first). Internally the hub stores
// micro-credits (1 credit = 1,000,000 micro) and milli-hours. In code Bonus hours keep their old name: cashHours,
// acceptCashHours, payWith 'cash_hours', unit 'cash_hours'. People only ever see the words "Bonus hours".
//
// ---------------------------------------------------------------------------
// State (pushed with the 'state' event and returned by 'app.getState')
//   gpuPvDesktop?: { state: 'unavailable'|'idle'|'shared'|'starting'|'ready'|'open'|'stopping'|'blocked', message?, rentalId?,
//     startup?: { completed, total }, configurable?: true, release?: true, share?: { id, desktop?: 'gnome'|'server', cores, ramGb, diskGb },
//     choice?: { desktop: 'gnome'|'server'|'xfce', cores, ramGb, diskGb } }
//   A sealed GPU-PV build runs this free PC on its own local hub. Desktop uses gnome, Server uses server; xfce is internal.
//   A release without the approved Ubuntu disks is unavailable. Blocked means cleanup could not be verified.
//   gpuPc (V0.0.3.0): can someone who rents this PC use its real graphics card inside Ubuntu 26.04 or 26.10 Desktop? off = the card and the
//   PC are not both shared with the same friend (or with everyone, see sharing.minipc.cardForAll); setup = gpuPc.setup is needed (reason: why the last try failed); restart =
//   Windows must restart once; building = percent 0..100; busy = a rented PC has it now; no = not on this PC (reason).
//   cards: every card Windows would lend. It never lends just one of them. Missing = an older engine.
//   who: who can have the card in a rented PC right now: 'friend', 'all' (everyone who rents this PC) or null (nobody).
//   canAll: this version and this hub allow 'all'. While it is false, screens talk only about a friend.
//   safe: is it safe to lend the card to people the owner does not know? text says in plain words why not. null = not asked yet.
// ---------------------------------------------------------------------------
// {
//   ready: boolean,                          // engine finished starting
//   multiGpu: boolean,                       // local development preview only: allow distinct GPUs in one computer
//   extraSpace: boolean,                     // rented storage can also be more space inside a rented PC (use "os"). false = "Coming soon"
//   gpuFarm: boolean,                        // local multi-GPU and Blender previews both on: enable gpu.renderFrames
//   gpuPc: { state: 'off'|'setup'|'restart'|'building'|'ready'|'busy'|'no', percent: number|null, reason: string|null, cards: string[],
//            who: 'all'|'friend'|null, canAll: boolean, safe: { ok: boolean, problem: string|null, text: string|null } | null,
//            windows: { state: 'on'|'setup'|'restart'|'no', reason: string|null } | null },  // see above; windows: the line in Settings
//   discordInvite: string|null,  // "Join our Discord" on Home: https://discord.gg/… or https://discord.com/invite/…, null hides it
//   app: { version: string, hotfix: number|null },  // this app's version, e.g. '0.0.1.4' (show it as "V0.0.1.4"); hotfix: the
//                                            // important fix in use for this version (show "V0.0.1.9 (hotfix 1)"), null = none
//   hub: { mode: 'local'|'supabase', connected: boolean,
//          status: 'ok'|'connecting'|'down'|'old', // status light: ok = green "Working"; connecting = yellow "Connecting...";
//                                            // down = red "Can't reach FastCompute right now"; old = yellow "FastCompute is
//                                            // being updated. Some things may not work for a few minutes."
//          version: number|null,             // hub version (hub_info)
//          usersOnline: number|null,         // distinct accounts seen on PCs in the last 90s including mine; null if unavailable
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
//     warningCredits: number|null, lowCredits: boolean, walletLimit: number|null, walletLeft: number|null,
//                                            // hub v16: defaults to a warning at 50. A null limit is off, zero left stops credit-paid compute.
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
//     gift: null | { given: boolean, note: 'pc_used'|'rejoined'|'needs_update'|'ip_used'|'terms'|null }
//                                            //   ^ the free 200 credits; not given: this PC already gave them (pc_used),
//                                            //     this Google account had them before (rejoined), or an old app (needs_update)
//     role: 'owner'|'mod'|null,              // the MOD badge and the page "Mod" (gold for the owner)
//     rights: ('ban'|'stop_rental'|'stop_share'|'add_credits'|'remove_credits')[],   // what a mod may do (the owner: all). The hub checks it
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
//     privateMode: boolean,                  // off by default; true disables direct links. Tor may run in either mode.
//     tor: { state: 'off'|'starting'|'ready'|'error', progress: number /*0..100*/, message: string }
//   },
//   machine: {
//     cpuModel: string, cores: number, ramGb: number,
//     gpuName: string|null, gpuSupported: boolean,
//     accel: 'whpx'|'tcg'|null,              // whpx = fast mini-PCs, tcg = slow (speed boost not enabled), null = still being checked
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
//                requireApproval: boolean, dailyWindow: { start: string, end: string }|null, // HH:mm, local PC time
//                cardForAll: boolean,        // V0.0.3.0: everyone who rents this PC can have its graphics card inside it (default
//                                            //   false: only the owner chooses that, sharing both to everyone does not)
//                prices: { cpuCoreHour: number, ramGbHour: number, diskGbDay: number },
//                used: { cores: number, ramGb: number, diskGb: number }, guests: number,
//                desktop: { state: 'idle'|'building'|'ready'|'error'|'unsupported', progress: number /*0..100, one decimal*/,
//                           text: string, step?: 'download'|'setup'|'pack'|'check', label?: string, detail?: string },
//                                            //   ^ the Ubuntu 26.04 desktop renters can pick (made once, in the background, as
//                                            //   soon as the app opens). While building it changes about every second: label
//                                            //   e.g. "Downloading Ubuntu 26.04", detail e.g. "Downloaded 412 of 598 MB"
//                desktops?: { ubuntu2604: Desktop, ubuntu2610: Desktop } },
//                                            //   ^ V0.0.1.9+: every Ubuntu renters can pick, each shaped like desktop
//                                            //   (desktops.ubuntu2604 = desktop). This PC makes them once, one at a time; one
//                                            //   waiting for its turn may be 'building' with detail "Waiting for its turn".
//                                            //   Missing (older engines): only desktop. V0.0.2.1+: also the Ubuntu
//                                            //   Servers (no desktop), 'ubuntu2604-server', 'ubuntu2610-server'
//     storage: { enabled: boolean, gb: number, folder: string, prices: { storageGb: number }, usedGb: number },
//                                            //   ^ storageGb: credits per GB per copy for 30 days on hub v15+
//     gpu:     { enabled: boolean, prices: { gpuMinute: number }, busy: boolean, blenderPreview?: { backend, name, checking },
//                extraAdapters?: [{ key: string, name: string }] },  // enabled extra WebGPU cards, only with the local adapter preview
//                                            // ^ whole-PC shares ("Share your PC", rented on the Rent page)
//     freeSharing: boolean, hostControls: boolean, priceLimits: { cpuCoreHour, ramGbHour, diskGbDay, gpuHour, gpuMinute, storageGb, netGb },
//                                            // Each kind may have shareMode: 'paid'|'free'|'friend' and friendName (host only).
//     max: {                                 // the most each amount can be right now (other enabled shares subtracted)
//       minipc: { cores, ramGb, diskGb }, storage: { gb }
//     },
//     earnedToday: number, earnedTotal: number
//   },
//   rentals: [{                              // things I rent from others
//     id: string, kind: 'minipc'|'storage'|'gpu',
//     gpuName?: string, autoReplace?: boolean, gpuReplaced?: boolean,
//     gpuDemo?: { device: string, price: number, payWith: 'platform'|'cash_hours' }|null,
//                                            // ready card rented here; device = g + 24 hex digits, price in credits per GPU-minute
//     blender?: { device: string, backend: 'CUDA'|'ONEAPI', price: number }|null,
//                                            // same device and price, credit-paid card only, local Blender preview only
//     state: 'requested'|'starting'|'booting'|'active'|'failover'|'ended'|'denied'|'out_of_credit'|'error'|'waiting'|'searching',
//                                            // searching = GPU host left; no new job or charge while looking for a match
//                                            // requested = waiting for whole-PC or Bonus-hours approval (10 min)
//                                            // waiting = storage from cart.assemble ("Keep my files") waiting for a storage
//                                            //   host (only on this PC; review and confirm a new quote, or remove it with rental.end)
//     host: string,                          // e.g. 'Host #A7F3'
//     hostName: string|null,                 // the host's username (hub v10+): show it instead of host when set
//     spec: { cores?: number, ramGb?: number, diskGb?: number, gb?: number },
//     backup: boolean,
//     backupHistory?: [{ at: string /*ISO*/, diskReset: boolean }],  // mini-PC host changes unlocked here, newest first
//     usage: { cpuPct?: number, ramGb?: number, diskGb?: number, storedGb?: number, gpuSeconds?: number },
//     spentCredits: number, ratePerHour: number|null, startedAt: string|null /*ISO*/, message: string, // settled credits, up to 6 decimals
//     computerLimit?: number|null, computerLeft?: number|null, storageOnStop?: 'keep'|'end'|null,
//     stopAt?: string|null, canSetTimer?: boolean, // hub v16: scheduled PC stop (ISO), editable on the renting device
//     storageRenewsAt?: string|null, storageCost?: number|null, // no renewal on storage purchased before hub v15
//     use?: 'files'|'os',                    // storage only: my own files (My safe files), or more space inside my rented PC
//     space?: null | { gb: number, state: 'waiting'|'opening'|'ready'|'later'|'error', text: string },
//                                            // mini-PCs: its extra space (a storage rental with use 'os'): the folder
//                                            //   extra-space on it. Gone when the PC or that storage ends, never backed up.
//                                            //   text = one simple sentence. later = it comes when the host starts the PC again
//     purpose: 'minipc'|'ram'|'cpu'|'gpu'|'storage', hostTrust: number,
//     payWith: 'platform'|'cash_hours', hoursUsed: number, requestExpiresAt: string|null,
//     os: 'terminal'|'alpine'|'ubuntu'|'ubuntu2604'|'ubuntu2610'|null,
//                                            // mini-PCs: the small Linux (terminal), Alpine (the same small Linux, with
//                                            //   python3, git, nano, curl, htop ready) or an Ubuntu desktop (desktop.open):
//                                            //   ubuntu2604 = Ubuntu 26.04 LTS (updates until 2031), ubuntu2610 = Ubuntu
//                                            //   26.10 (the very newest, updates until about mid-2027), ubuntu = Ubuntu
//                                            //   24.04 (only a PC rented before V0.0.3.0). Every os starting with "ubuntu"
//                                            //   is a desktop unless edition is 'server'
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
//     spec: object, usage: object, earnedCredits: number, // settled credits, up to 6 decimals
//     purpose: string, renterTrust: number,
//     payWith: 'platform'|'cash_hours',
//     requestExpiresAt: string|null, free?: boolean, // waiting for my yes/no; platform requests may be free
//     shareAs: 'pc'|'ram'|'cpu'|'gpu'|'storage', // 'pc' (Share your PC); the others only for "Share a part" rentals from old versions
//     quitAt: string|null                    // I gave notice: it moves (whole mini-PCs) or ends at this time
//   }],
//   rented: [{                               // the "Rented" page (V0.0.3.0): the running rentals I am part of as the renter, the main
//                                            //   host or the current backup, newest first ([] on a hub before v17). The backup only gets
//                                            //   the size, the public names of the renter and the host, and its own turn: its prices are
//                                            //   null, its pay is '' and its switches are []
//     id: string, role: 'renter'|'host'|'backup', kind: 'minipc'|'storage'|'gpu',
//     name: string,                          // renter only: the system picked on this PC, e.g. 'Ubuntu 26.04 Desktop' ('' = not known)
//     state: 'starting'|'active'|'failover', // a mini-PC is 'active' once the renter's app is in, so 'starting' comes after a move too
//     startedAt: string|null /*ISO*/, readyAt: string|null, // readyAt: since when it runs (a move doesn't change it); null while it moves
//     leavesAt: string|null,                 // its host said that it stops sharing then
//     spec: { cores: number|null, ramMb: number|null, diskGb: number|null, gpuName: string },        // what is rented
//     renter: { name: string, avatar: string }, // the username people chose to show, else 'Renter #9C2B'. avatar: only my own picture
//     host: { name: string, avatar: string, since: string|null, goneSince: string|null, // 'Host #30BB' without a username; since = its main host
//                                            //   since then; goneSince = that PC has not answered since then
//             pc: { cpuModel: string, cores: number|null, ramMb: number|null, gpuName: string, diskGb: number|null } }, // the whole PC
//     pricePerHour: number|null,             // when fully used. For the renter: everything they pay now, so WITH the +15% while the
//                                            //   backup PC has a copy (like rentals[].ratePerHour). For the host: what it earns after the
//                                            //   platform fee. null for storage
//     pay: 'platform'|'cash'|'cash_hours'|'', free: boolean,
//     backup: { on: boolean, why: ''|'free'|'off'|'searching', name: string, avatar: string, since: string|null, until: string|null,
//               ready: boolean, copyAt: string|null, // ready = a copy really arrived there; copyAt = when the newest one did
//               pricePerHour: number|null, over: boolean, // renter only: what it costs after a switch (fixed when that PC became
//                                            //   the backup). over = more than 25% above what I agreed to, so I am asked first
//               extraPerHour: number|null,   // renter only: the part of pricePerHour above that pays for the copy (0 = none yet)
//               extraPct: number|null },     // renter only: what a copy costs on top: 15 (%), or 25 for a PC rented before 15% came
//     storage: null | { price: number|null, renewsAt: string|null }, // storage only: credits for 30 days (null = paid once, for
//                                            //   good) and, for the renter, when the next 30 days are paid
//                                            // (ask, switches and backup.pricePerHour are the price of the PC alone, without the +15%)
//     ask: null | { before: number|null, after: number }, // it moved to a PC that costs a lot more: nothing starts or costs anything
//                                            //   until the renter says yes (rental.acceptPrice) or stops it (rental.end); after 45
//                                            //   minutes without an answer it ends. The host sees it too, with before: null
//     switches: [{ at: string, fromName: string, toName: string, // host changes, oldest first. reason = why the old host left:
//                  reason: 'offline'|'stopped'|'notice'|'', priceBefore: number|null, priceAfter: number|null, // prices: renter only
//                  copyAt: string|null }]  // renter only: when the new PC last got a copy that counted. null = none did, so the
//                                          //   disk may be empty there
//   }],
//   storage: { files: [{ id: string, name: string, size: number /*bytes*/, uploadedAt: string, copies: number, progress?: number, error?: string,
//                        gone?: true /*surely not stored any more*/ }],
//              usedGb: number, quotaGb: number },
//   cart: {                                  // the Rent page cart: parts for ONE computer (kept on this PC per account)
//     items: [{ id: string, kind: 'pc'|'gpu'|'storage', offerId: string|null, host: string|null,
//               cores?: number, ramGb?: number, diskGb?: number, gb?: number,   // pc: cores/ramGb/diskGb; storage: gb
//               gpuName?: string, gpuReplaceable?: boolean, free?: boolean, friendOnly?: boolean,
//               perHour: number, oneTime: number, copies?: [{ offerId, host, gb, cost, friendOnly? }],
//               use?: 'files'|'os' }],         // storage: what it is for (rentals[].use)
//                                            // only one pc item (the brain: cores + RAM + disk from one host's PC);
//                                            // storage offerId null = quote one or two available hosts
//     revision: number, perHour: number, withBackupPerHour: number, oneTime: number, // storage due now and every 30 days
//     warnings: [{ part: 'pc'|'cpu'|'ram'|'disk'|'gpu'|'storage', level: 'block'|'warn'|'info', text: string }]
//                                            // block = cart.assemble refuses (no PC); warn = "a bit small"; info = just so you know
//   },
//   settings: { startWithWindows: boolean, privateMode: boolean, osStorageFolder: string|null,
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
  'account.delete': '() -> { ok: true }  deletes the current account and everything it has, for good, and signs it out (ask first, every time; '
    + 'the app window only, not fc). The hub goes first: when it says no, is offline or is too old, nothing is deleted and the error is one '
    + 'simple sentence. Other accounts on this PC stay',

  'sharing.update': '({ kind: "minipc"|"storage"|"gpu", enabled?, cores?, ramGb?, diskGb?, slots?, gb?, prices?, acceptCashHours?, agreeHost?, shareMode?, friendName?, requireApproval?, dailyWindow?, cardForAll? }) -> State.sharing  (throws a plain-English error when an amount is already shared). '
    + 'With hostControls, minipc accepts requireApproval (default false) and dailyWindow {start,end} in local HH:mm (end exclusive, may cross midnight) or null for any time. New rentals only. '
    + 'cardForAll (minipc, V0.0.3.0): true = everyone who rents this PC can have its graphics card inside it. They pay the price of the PC and the price of the card. true needs state.gpuPc.canAll. '
    + 'While off, choose shareMode paid (public), free (public), or friend with a FastCompute username in friendName. Free and friend offers never spend Bonus hours. '
    + 'slots (minipc): people at the same time, 1 to 4, at most the cores and GB of memory shared ("Each person needs at least 1 core and 1 GB of memory. Pick up to 2 people."). '
    + 'Turning a share ON (enabled: true while it is off) needs agreeHost = state.legal.hostVersion, sent only after the person clicked Agree in the '
    + 'host dialog (legal.get hostTitle/hostText), every time; without it: "Please agree to the host rules first." '
    + 'prices: 0 to State.sharing.priceLimits per unit (GPU: send gpuMinute, display gpuHour); storage: { storageGb } per GB per copy every 30 days on hub v15+',
  'sharing.stopWithNotice': '({ kind }, minutes: 10|30|60) -> { stoppingAt: string|null, rentals: number, trustChange: number }  '
    + '"Stop sharing" while people use it: they are told now; whole mini-PCs move to another PC by itself at stoppingAt, '
    + 'other rentals end then; the share takes no new renters and turns off by itself. Trust Score: 60 min 0, 30 min -2, '
    + '10 min -4 (stopping right away with sharing.update enabled:false costs -5 per running rental). rentals 0 = nobody was '
    + 'using it, so it turned off at once. Taking it back ("Keep sharing"): sharing.update({ kind, enabled: true })',
  'sharing.chooseFolder': '() -> { folder|null }  folder picker for shared storage',

  'market.list': '({ kind: "all"|"minipc"|"storage"|"gpu", need?, limit? (<=50) }) -> [{ offerId, kind, host, hostName, online, fast, cap, prices, free, friendOnly, acceptCashHours, requireApproval?, trust, trustAll, reliability, internet, gpuName, cardInPc?: "ready"|"busy"|null, cardSystems?: ("ubuntu2604"|"ubuntu2610")[], cardHour?: number|null, gpuReplaceable?, cpuModel, desktops, servers, realDesktops, slots, slotsFree, slotCap, estPerHour }]  shared with you first, then most trusted '
    + '(hostName: the host\'s username or null: show it instead of host when set) '
    + '(storage prices: { storageGb } credits per GB per copy every 30 days on hub v15+) '
    + '(desktops (V0.0.1.9+): { ubuntu2604?: { state, pct }, ubuntu2610?: { state, pct } } with state "idle"|"building"|"ready"|"error"|'
    + '"unsupported" and pct 0..100 or null: Ubuntu 26.04 and 26.10 on that PC. "ready" = it starts in about a minute; "building" = that PC '
    + 'is getting it ready right now (pct %): it can be picked there too, the renter watches it get ready and billing starts at Ready or '
    + '15 minutes after the first running report, whichever comes first; any other state or a missing key = that host can not start it) '
    + '(servers (V0.0.2.1+, hub v15): { ubuntu2604?: { state, pct }, ubuntu2610?: ... } the Ubuntu Servers (no desktop) the '
    + 'same way; {} = an older host or hub: no Server there) '
    + '(slots: a PC split into places, hub v11: people at the same time, or null; slotsFree: free places; slotCap: { cores, ramGb, diskGb } the most one person may rent; cap is never more than slotCap; PCs with no free place are not listed) '
    + '(cardInPc (V0.0.3.0, mini-PCs): "ready" = this PC can put its real graphics card inside an Ubuntu Desktop (cardSystems = which ones), "busy" = it can, but the card is in use now, null = it can not. '
    + 'cardHour = what that card costs in credits per hour, on top of the PC: 0 = free, null = no card, or its price is not known while it is in use) '
    + '(internet: normal mini-PCs use the renter\'s own internet; false for the private GPU-PV preview or older hosts)',
  'rent.minipc': '({ offerId?, cores, ramGb, diskGb, backup, payWith?: "platform"|"cash_hours", os?: "terminal"|"ubuntu2604"|"ubuntu2610"|"alpine", '
    + 'edition?: "desktop"|"server", useReason?: "ai"|"gaming"|"render"|"general"|null, computerLimit?, expectedPrices?, expectedCardHour?, expectedFriendOnly?, expectedApproval?, '
    + 'graphics?: false|true|"hyperv-gpu-pv"|"venus-lab"|"hcs-gpu-v1", agreeRules }) -> { rentalId, state }  '
    + 'expectedApproval must match the offer if supplied. Approval-only PCs use direct Rent, not cart or graphics preview. No start, backup reservation or billing before approval. '
    + 'Omit graphics or use false for a PC without a graphics card. true asks for the old local test ("hyperv-gpu-pv"): ordinary PCs say no and nothing is booked. '
    + 'GPU-PV requires a one-use guest connector; "venus-lab" is a separate preview. Both require an unpackaged, trusted loopback pair: one free friend PC, offline Ubuntu 26.04 Desktop, no backup or GPU job rental. graphicsRentalId is rejected. '
    + '"hcs-gpu-v1" (V0.0.3.0) puts the host\'s real graphics card inside the PC: only when its market.list cardInPc is "ready", with an os from its cardSystems, edition "desktop", ramGb >= 4, payWith "platform", no backup and no host approval. '
    + 'A PC that is not free also needs expectedCardHour = the cardHour the person saw. The card is rented with the PC (state.rentals shows them as one) and both cost credits from the moment the card works. '
    + 'That PC keeps its internet. If the host can not give the card, the rental ends by itself and costs nothing. '
    + 'agreeRules = state.legal.rulesVersion, sent only after the person clicked Agree in the rules dialog (every time, before every new PC); '
    + 'without it: "Please agree to the FastCompute rules first." '
    + 'cash_hours -> state "requested" until the host says yes (10 minutes; no backup; needs at least 0.25 Bonus hours). '
    + 'os "ubuntu2604" = the Ubuntu 26.04 desktop, "ubuntu2610" = Ubuntu 26.10 (each needs ramGb >= 2; whole PCs only; '
    + 'the host may need a few minutes the first time); '
    + 'edition (V0.0.2.1, Ubuntu only; default "desktop"): "server" = that Ubuntu without a desktop, just the terminal (ramGb >= 1 is '
    + 'enough; only on PCs whose market.list servers[os] is ready or building, else "This PC can\'t get Ubuntu Server ready right now. '
    + 'Pick Desktop, or another PC."); useReason ("Why are you renting this?", V0.0.2.1): kept with the rental at the hub (hub v15), '
    + 'null = Skip; '
    + 'os "alpine" = the small Linux with its handy tools (python3, git, nano, curl, htop), opened in the Terminal',
  'rent.quoteStorage': '({ gb, offerId?, use?: "files"|"os" }) -> { gb, copies: [{ offerId, host, gb, cost, friendOnly? }], total, friendOnly? }  one or two copies, selected offer first; friend-only offers use a single copy',
  'rent.storage': '({ copies, use?: "files"|"os", waitingId?, agreeRules }) -> { rentalIds }  buy all quoted copies or none; credits now and every 30 days',
  'rent.gpu': '({ offerId?, graphics?: "jobs", expectedPrices?, expectedGpuName?, expectedFriendOnly?, autoReplace?: boolean, payWith?: "platform"|"cash_hours" }) -> { rentalId, state } '
    + 'Standalone short remote jobs only, not a GPU inside a PC. In-PC graphics requests are rejected. '
    + 'Eligible credit rentals on hub v17 default to replacement between jobs at no more than the original rate.',
  'cart.space': '() -> { offer, reason }  "Give my rented PC more space": the storage offer (like market.list) on the same PC as the cart\'s PC, or '
    + '{ offer: null, reason } = why there is none (no PC in the cart, that PC shares no storage, the cart has extra space already)',
  'cart.add': '({ offerId, kind: "pc"|"gpu"|"storage", cores?, ramGb?, diskGb?, gb?, copies?, use?: "files"|"os" }) -> State.cart  adds an offer from the Rent page. '
    + 'Only one pc: adding a pc replaces the pc in the cart (ask "Replace the PC in your cart?" first). Amounts must fit what that host has '
    + 'free (plain-English error otherwise; missing amounts get small defaults). One GPU unless state.multiGpu; never the same offer twice. Adding a GPU is not consent to remote jobs. '
    + 'storage: offerId may be null = the network picks the hosts; use = what it is for ("files" at first; "os" only while state.extraSpace)',
  'cart.update': '({ id, cores?, ramGb?, diskGb?, gb? }) -> State.cart  changes the amounts of one item (must still fit the host)',
  'cart.remove': '({ id }) -> State.cart',
  'cart.clear': '() -> State.cart',
  'cart.assemble': '({ os: "terminal"|"alpine"|"ubuntu2604"|"ubuntu2610", edition?: "desktop"|"server", useReason?: "ai"|"gaming"|"render"|"general"|null, '
    + 'keepFiles: boolean, revision, graphics?: false|true|"hyperv-gpu-pv"|"jobs", computerLimit?, backup?: boolean, autoReplace?: boolean, payWith?, agreeRules }) -> { computerId, rentalIds }  '
    + 'With a graphics card in the cart, leaving graphics out asks for the card inside the PC. Ordinary PCs say no and nothing is booked. Only "jobs" (short jobs, picked by the person) allows checkout. '
    + 'Without GPU offers omit graphics or use false. In-PC requests fail before checking prices or renting any part. '
    + 'Rents the cart as ONE computer: the pc (rent.minipc with os, edition and useReason; paid PC backup when keepFiles or backup), then remote job GPUs, then storage; '
    + 'all get state.rentals[].computerId = computerId. Empties the cart. No pc: "Add a PC first. It is the brain of your computer." '
    + 'If a part can not be rented, the parts already started are stopped, the cart stays and the error says what happened. '
    + 'keepFiles: stopping the computer (rental.end on its pc) keeps the storage as its own rental ("Your files"); if no storage host is '
    + 'online, the computer still starts and the storage waits on this PC (state.rentals state "waiting") for fresh approval. '
    + 'computerLimit is in whole credits; it covers the PC and its GPUs together, never storage. '
    + 'agreeRules like rent.minipc',
  'rental.end': '({ rentalId }) -> {}  (a waiting request is cancelled; as the host: says no). The pc of an assembled '
    + 'computer also stops its GPUs and storage (storage stays with keepFiles); a "waiting" storage is just removed',
  'rental.setTimer': '({ rentalId, stopAt: ISO string or null }) -> { stopAt }  hub v16: set or change a PC stop time, or remove it with null. '
    + 'Stops its GPUs too. Paid storage stays if Keep my data safe was on. The hub ends billing at the deadline even on a late sync.',
  'rental.acceptPrice': '({ id, price }) -> {}  the renter says yes to state.rented[].ask (hub v17). price must be exactly ask.after; '
    + 'the yes counts for this move only. Saying no is rental.end (costs nothing)',
  'rental.answer': '({ rentalId, accept }) -> { state }  host says yes/no to a whole-PC or Bonus-hours request',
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
  'rental.ping': '({ rentalId, termId } | { rentalId, desktopId }) -> { ms: number|null }  Round trip over the existing SSH login to the mini-PC. '
    + 'Pass exactly one open terminal or desktop ID. Null when unavailable, busy, timed out, or the connection changed.',
  'rental.internet': '({ rentalId, on }) -> { on }  "Internet for this computer" in My stuff: turns the internet of one of my mini-PCs '
    + 'off or on (it is this PC\'s own internet; on by default, kept on this PC). state.rentals[].internet shows it',

  'desktop.open': '({ rentalId, width?, height? }) -> { url, desktopId, width, height, fastInput, graphics?: "venus-lab"|"hcs-gpu-v1"|"hyperv-gpu-pv", fixedPixels?: true }  Ubuntu desktops only: starts the desktop and returns a private '
    + 'ws://127.0.0.1:<port>/<secret> address carrying its screen (VNC/RFB, e.g. for noVNC). Size 800x600..3840x2160, default 1600x900. '
    + 'fastInput is true only on a direct connection, never over Tor or the relay. graphics is output only. GPU-PV uses one fixed screen (1280x720 private desktop, 320x200 lab), no file transfer or audio.',
  'desktop.audio': '({ rentalId, desktopId, action: "probe"|"start"|"read"|"write"|"stop", direction?: "sound"|"mic", streamId?, data?: ArrayBuffer }) -> '
    + '{ sound?, mic?, ready?, data?: ArrayBuffer, sent?, stopped? }  Only on this connected screen. Probe checks guest tools without capturing. '
    + 'Start with a new streamId per direction. Read sound or write mic: one raw 20 ms Opus packet at 48 kHz (stereo out, mono in), '
    + 'at most 1275 bytes. Stop on mute or disconnect. The main window asks for microphone permission on every start.',
  'desktop.files': '({ rentalId, desktopId, action: "list"|"send"|"save"|"next"|"cancel", name?, size?, transferId?, offset?, data?: ArrayBuffer }) -> '
    + '{ files?: [{name, size}], limited?, sent?, saved?, transferId?, offset?, length?, part?, parts? }  One file in Ubuntu ~/data on this open desktop. '
    + 'Send takes the first 1 MiB (or less at EOF); Save asks for a new local file. While transferId is returned, pass it and offset to next with '
    + 'exactly length more bytes for Send, no data for Save. Parts are at most 50 GB, assembled in place. No local paths from the caller.',
  'desktop.close': '({ rentalId }) -> {}  closes the screen address (the desktop keeps running inside the PC)',
  'gpuPv.share': '({ userId, agreeHost, desktop: "gnome"|"server", cores, ramGb, diskGb }) -> { shareId }  Stage one free local Desktop or Server offer under CPU and RAM without starting a VM. Older private offers can omit desktop.',
  'gpuPv.rent': '({ userId, shareId, desktop, agreeRules } | { userId, agreeHost, agreeRules }) -> { rentalId }  Main window only. Confirm the staged edition and amounts; the second form is for legacy fixed desktops. Free and offline until Stop or local disconnect.',
  'gpuPv.open': '({ rentalId }) -> desktop.open result | { url, graphics: "hyperv-gpu-pv", terminal: true }  One fixed screen or raw Server terminal. Input: uint32 LE byte count (1-16384) and bytes, or zero then uint16 LE columns and rows. No reconnect or extra services.',
  'gpuPv.stop': '({ shareId? } | { rentalId? }) -> {}  Main window only. Withdraw an offer, cancel startup or stop and check cleanup and zero charges.',
  'gpuPc.setup': '() -> { ok: true, restart?: true } | { ok: false, cancelled: true } | { ok: false, error }  After a click on Set up GPU-PV for me (state.gpuPc). Windows asks for a Yes once. '
    + 'Then this PC makes the Ubuntu for its graphics card by itself (state.gpuPc building). restart: Windows must restart once first; it goes on by itself after that.',
  'gpuPc.build': '() -> { ok: true } | { ok: false, error }  Makes only that Ubuntu again, without asking Windows.',

  'wallet.setLimits': '({ warningCredits, action: "keep"|"start"|"remove", limitCredits? }) -> {}  whole credits, 1 to 1,000,000. Only start sets a fresh allowance.',
  'wallet.earnings': '() -> [{ day: "YYYY-MM-DD", credits }]  hub v16: seven UTC days through today, oldest first. Sharing and backup credits, including holds, excluding reversals.',
  'wallet.history': '() -> { ledger: [{ amount, unit: "credits"|"cash_hours", reason, at, hold: "held"|"released"|"taken_back"|null, holdUntil: string|null }], '
    + 'trust: [{ kind, delta, reason, at }] }  (hub v14: hold "held" = earned by a new account, added at holdUntil; reason "taken_back" = cheating)',

  // The page "Mod" (state.user.role). Never an email address. The hub decides what is allowed and writes every action down.
  'mods.find': '({ who }) -> { users: [{ id, name, avatar, role, rights, banned, banReason, credits: number|null, '
    + 'rentals: [{ id, kind, title, side: "renter"|"host", state }], shares: [{ id, kind, title, state: "on"|"off"|"stopped" }] }] }  '
    + 'who: a user ID, or at least 3 letters of a name (10 people at most)',
  'mods.act': '({ action: "ban"|"unban"|"stop_rental"|"stop_share"|"add_credits"|"remove_credits", userId, reason?, credits?, rentalId?, offerId? }) '
    + '-> { ok: true, repeated }  One click counts once, also when it is asked again after a lost answer (repeated). credits: whole, 1 to 1,000,000',
  'mods.setRights': '({ userId, rights }) -> { ok: true, rights }  owner only. [] = not a mod any more',
  'mods.overview': '() -> { mods: [{ id, name, avatar, rights }], log: [{ at, actorName, action, targetId, targetName, credits: number|null, rights: [..]|null, reason }] }  '
    + 'newest first. A mod gets only their own log lines and no list of mods',

  'terminal.open': '({ rentalId }) -> { termId }',
  'terminal.write': '({ termId, data }) -> {}',
  'terminal.resize': '({ termId, cols, rows }) -> {}',
  'terminal.close': '({ termId }) -> {}',

  'files.upload': '({ paths? }) -> { started }  no paths = file picker',
  'files.download': '({ fileId }) -> { savedTo|null }  save dialog',
  'files.delete': '({ fileId }) -> {}',
  'files.deleteMany': '({ fileIds }) -> { deleted }  several files at once; uploads among them are cancelled',
  'files.clearFailed': '() -> { cleared }  failed uploads and files that are not stored any more; every other file stays',

  'gpu.runDemo': '({ demo: "fractal"|"speedtest", device?, price?, payWith?: "platform"|"cash_hours" }) -> { image?: dataURL, text, gpuSeconds, credits, payWith }  '
    + 'Send all three fields from rental.gpuDemo together. A changed or missing selection fails; omitting all three keeps the legacy automatic choice. '
    + 'Estimated credits, zero for Bonus hours. Wallet shows the actual charge.',
  'gpu.listAdapters': '() -> [{ key, name }]  local adapter preview only; discover secondary WebGPU cards without sharing them (key = a + 16 hex digits)',
  'gpu.shareAdapter': '({ key, enabled: boolean }) -> [{ key, name }]  change an extra card and return the enabled list (sharing.gpu.extraAdapters)',
  'gpu.shareBlender': '({ backend: "auto"|"CUDA"|"ONEAPI"|null }) -> { backend, name, checking }  local development only; test and enable until stopped, null turns off',
  'gpu.renderBlender': '({ device, backend, price, source: "file"|"sample", requestId }) -> { image, text, gpuSeconds, credits }|null  paid local preview at the confirmed price; null if file picker cancelled',
  'gpu.renderFrames': '({ first, last, cards: [{ device, backend, price }], requestId }) -> { frames: [{ frame, device, backend, image, gpuSeconds, credits }], credits, gpuSeconds, stopped: boolean, error: string|null }|null  '
    + 'state.gpuFarm only. Pick 2 to 8 consecutive frames (inclusive, 1 to 250000) and one or more rental.blender quotes, at most one per host and no more than the frame count. '
    + 'Null if the file picker was dismissed. Returns completed PNGs and their totals even on a stop or render error.',
  'gpu.cancelBlender': '({ requestId }) -> { stopped: boolean }  cancel only the matching desktop preview or frame batch, not the GPU rentals',

  'settings.update': '({ startWithWindows?, privateMode?, publicName? }) -> State.settings  publicName: "Show a username instead of my ID" '
    + '(3-20 letters, numbers or _, not your real name, unique; "" or null turns it off). The hub checks it and its plain-English error is '
    + 'passed on; with a hub older than v10: "This needs a newer hub. Try again later."',
  'settings.checkGpuPv': '() -> { cards: [{ name, listed: boolean|null, privateArc: boolean }], partitionQuery: checked|denied|unavailable|failed, '
    + 'hcsRunning: boolean, hcsQuery: checked|denied|unavailable|failed, setup: needed|installed|windows|hardware|firmware|restart|service|unavailable }  '
    + 'Read-only local Windows checks. privateArc identifies the unique active display matching the private driver. '
    + 'listed is null until Hyper-V answers. Neither check proves GPU access inside Ubuntu or a usage cap.',
  'settings.enableGpuPv': '({ confirmed: true }) -> { status, code? }  Main window only. Recheck prerequisites and ask Windows to enable '
    + 'missing Hyper-V features, never restart. Same setup states as checkGpuPv, plus cancelled or failed (DISM exit code). Recheck after setup.',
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
  'desktop.audioEnded': '{ rentalId, desktopId, direction, streamId, error? }  Stop matching local audio immediately. Never carries audio data.',
};

module.exports = { METHODS, EVENTS, METHOD_NAMES: Object.keys(METHODS), EVENT_NAMES: Object.keys(EVENTS) };
