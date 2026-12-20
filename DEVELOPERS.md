# FastCompute for developers

The technical details: how FastCompute works inside, how credits and the rules work, and how to build and test
each part. The short overview for everyone is in [README.md](README.md); how to make a release is in
[RELEASING.md](RELEASING.md).

## The technical side: hub, mini-PC, storage, GPU, backups and privacy

```mermaid
flowchart LR
    R["Renter's PC"]
    H["Host's PC<br/>runs the renter's private mini-PC"]
    B["Backup host<br/>keeps a locked copy"]
    HUB[("Hub (Supabase)<br/>credits + who rents what")]
    STUN(["Free public STUN servers<br/>(Cloudflare, Google)"])
    TOR{{"Tor (Private mode)<br/>hides both IP addresses"}}
    H -- "I share 8 cores, 16 GB, my prices" --> HUB
    R -- "rent it" --> HUB
    B -- "I can be the backup" --> HUB
    R -. "connection setup, passed on to the host" .-> HUB
    R -. "my internet address?" .-> STUN
    H -. "my internet address?" .-> STUN
    R == "encrypted tunnel: the direct line (default)" ==> H
    R == "encrypted tunnel (Private mode)" ==> TOR
    TOR == "encrypted tunnel" ==> H
    H -. "locked disk copy every 10 min" .-> B
```

* **Hub**: only a bank and a notice board: accounts, credits, offers and rentals (and the short setup messages that
  start a direct line). Your files and your work never go through it. Billing is by actual usage: the host reports
  what the mini-PC really used every minute and the hub moves the credits (+25% to the backup host when you pick a
  backup). Billing starts at Ready or 15 minutes after the host first reports the PC running, whichever is earlier.
  Storage is prepaid per copy for 30 days (hub v15+).
* **Mini-PC**: when you assemble a computer, the host's app starts a small Linux virtual machine (QEMU + Windows
  Hypervisor Platform) just for you. It can't see the host's files or home network. Its internet is **yours**:
  it goes out through a filtering proxy on YOUR PC (and through Tor in private mode, so websites never learn your
  IP). The host's internet is never used, and the host can't see where the traffic goes. The mini-PC has
  internet while your app is connected to it.
* **Systems**: **Terminal** and **Alpine Linux** run the same small Alpine Linux image (`fc-base-v4`), which comes
  with Python, Git, nano, htop, ffmpeg and zip ready. **Ubuntu Linux** comes in three versions, each with XFCE dressed in
  Ubuntu's own look (Yaru theme and icons, the Ubuntu font and wallpaper, a top bar with the clock and a dock on the
  left) and Firefox (2 GB RAM or more): Ubuntu 24.04 (`fc-ubuntu-v4`), Ubuntu 26.04 LTS (`fc-ubuntu2604-v2`) and
  Ubuntu 26.10 (`fc-ubuntu2610-v2`). `engine/vm/ubuntu-image.js` builds them on the host from the official
  Ubuntu cloud images (checked against Ubuntu's `SHA256SUMS`). The screen is a private VNC screen inside the mini-PC
  (127.0.0.1 only); your app reaches it through SSH inside the encrypted tunnel (`desktop.open`). Every PC with the
  app (64-bit Intel or AMD, at least 6 GB free) makes the systems ready once, in the background, as soon as it
  starts, even before it shares: the three Ubuntus one after the other, the newest ones first (`PREP_ORDER` in
  `engine/roles/host.js`; about 3 GB of downloads in total, download + setup take some minutes each; a stuck setup is
  stopped after 12 minutes without progress and tried again, up to 3 times). The progress moves every second with
  real numbers (MB downloaded, then the parts apt installs, see `engine/vm/build-meter.js`), on the Share page (a bar
  for each Ubuntu) and for renters. Renters get an Ubuntu on PCs where it is ready, and on PCs that are getting it
  ready (24.04: hub v12 `desktop_state` "building"; 26.04 and 26.10: hub v13 `desktops`): they watch it, free until
  it starts, and can switch to Alpine (`system` request) or cancel.
  `node scripts\dev.mjs node scripts\build-ubuntu-image.js [--os ubuntu|ubuntu2604|ubuntu2610]` builds one by hand.
  Full Ubuntu 26.04 and 26.10 use GNOME over FreeRDP inside Xvnc. The renter sends the current `fc-desktop`
  to the guest's user cache over SSH so existing images follow screen changes too. In Full Screen the controls
  slide down from the top center without resizing Ubuntu. For a local regression, point `FASTCOMPUTE_IMAGES`
  at an isolated copy of the verified base, light and full images, then run
  `node scripts\dev.mjs node scripts\desktop-fullscreen-smoke.js --out <shots> --restart` (optionally
  `--app <installed resources\app>` or `--os ubuntu2610`). This checks GNOME, Xvnc, FreeRDP and the clock
  and wallpaper in three consecutive captures of the window, including the edges. Leave `--scale` unset
  to check the native monitor bounds; forcing a scale tests the viewport only. `--app` runs the installed
  files under the development Electron runner, not the locked Windows executable.
  Windows is not offered (its license does not allow renting it out).
* **Renter login (sudo)**: the renter is the admin of their own mini-PC. Every rental gets a new password for the
  user `fc`: the renter's app makes it and sets it over SSH (inside the encrypted tunnel) with the guest helper
  `fc-setpass`, so the host never sees it. The app shows it in My stuff (Show / Copy) and in the start window.
  sudoers (`engine/vm/guest/sudoers-fc`): `fc` may run anything with its password; the app's own helpers
  (`fc-unlock`, `fc-lock`, `fc-setpass`, `poweroff`) run without one. Root inside the mini-PC still can't reach the
  host, its network or the host's internet (QEMU `restrict=on`; the only way out is the filtered pipe to the
  renter's PC). PCs shared by older FastCompute versions have no password (no `sudo` there).
* **Start window**: while a mini-PC starts, the renter's app shows its real screen (the host sends the mini-PC's
  serial console through the tunnel, `console` request; from V0.0.1.9 with its live progress every second), with
  the steps, a progress bar and the time left. QEMU's screen log (`serial.log`, on the host's disk) is switched off
  past 32 MB (the renter is root inside the mini-PC, so it could otherwise fill the host's disk; a normal start
  writes well under 1 MB).
* **Many cores**: each virtio disk of a mini-PC has one queue (`num-queues=1`). QEMU's default (one queue per core)
  went over Windows' limit of 64 wait handles with 16 or more cores, and the mini-PC stopped while booting.
* **Low rights** (V0.0.2.0, `engine/vm/lowrights.js`): QEMU runs at Windows' low integrity level. Its file and only
  the mini-PC's own folder (or an image build's folder) are labelled Low, so even if someone broke out of a mini-PC
  into QEMU, it could not change files outside that folder, Windows settings or the host's other programs. Finished
  images are packed straight into the normal images folder (a file moved out of a Low folder keeps its label).
  If a label can't be set, that mini-PC does not start (the host and the renter see a short reason, the log has the
  details): never back to normal rights, and the folders QEMU writes are never relabelled with `/T` (only a folder's
  own label, set while it has none; the disks one by one). The installed app also starts only the QEMU it shipped
  (its SHA-256 in the tamper lock's list, checked before every start and once QEMU runs). Only a dev copy can turn
  low rights off (`FASTCOMPUTE_QEMU_LOWRIGHTS=0`).
* **Tamper lock** (V0.0.2.1, `app/guard`): the installed app won't open when its files were changed. FastCompute.exe
  checks `resources\app.asar` (the start file and the list of every shipped file) before it runs it; the lock then
  checks every file the app loads or shows, and every file in the background, and only accepts changed files that a
  signed hotfix names. See [RELEASING.md](RELEASING.md#tamper-lock).
* **Private disk**: your files live on a LUKS-encrypted disk inside the mini-PC. The key is made on your PC and
  never leaves it, so the host only ever stores scrambled data.
* **Storage**: uploaded files are cut into chunks, encrypted on your PC (AES-256-GCM) and stored on the available
  hosts. `rent.quoteStorage` shows one or two offers, selected host first. `create_storage_rentals` buys those
  exact copies in one transaction or none. Waiting requests require a fresh review. **Keep my files** keeps rented
  storage, not the PC disk, after stopping the PC. Download files before stopping each copy in My stuff.
* **GPU**: hosts run WebGPU jobs in a locked-down GPU window with no internet, with limits on size and time: the
  built-in fractal and speed test (**Try a GPU** in My stuff) and, since V0.0.2.0, your own programs from inside your
  rented computer. A rented computer (the mini-PC) has no graphics card of its own. Inside it, the address
  `gpu.fastcompute.internal` reaches your own FastCompute app through the computer's private link (the same one it
  uses for internet), and the app sends the job, encrypted, to the PC with the rented graphics card.
  `curl gpu.fastcompute.internal` shows which graphics card the computer can use and how. Jobs that cost credits are
  POSTs with the headers `X-FastCompute-GPU: 1` and `Content-Type: application/json` and no `Origin`, so a web page in
  the computer's browser can't start them:
  `curl -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json' gpu.fastcompute.internal/speedtest` runs
  the speed test, and the same with `/fractal -o fractal.png` draws a fractal. For your own programs:
  `curl -O gpu.fastcompute.internal/fcgpu.py`, then `python3 fcgpu.py --help`, or in Python
  `import fcgpu; out = fcgpu.run(code, workgroups=..., buffers=[...])`. It runs WGSL compute programs (WGSL is the
  WebGPU shader language): up to 8 buffers, 32 MB in total and 60 seconds per job. It is for maths-type GPU jobs:
  games, Blender, CUDA, PyTorch and other normal apps don't see a graphics card. You pay only for the GPU-seconds
  your jobs use (like the **Try a GPU** demos), at the host's price per GPU minute. A computer only uses a graphics
  card built into it (in the cart with the PC, then **Assemble**); without one, the address says so. The mini-PC's host
  controls the computer, so the app also runs one job at a time per computer and at most one GPU-hour per hour for each
  of its graphics cards (engine/vm/gpu-api.js). If one renter's jobs freeze the graphics card 3 times in 30 minutes,
  that renter's jobs are refused for 30 minutes.
* **Backup host**: the host copies your (still locked) private disk to a standby host every 10 minutes. If the
  host disappears for 2.5 minutes, the standby boots your mini-PC from that copy and your app reconnects by itself.
  The standby rotates every 30 minutes. Backup hosts earn +25% (in credits) and +0.25 Bonus hour for every full
  hour they keep someone's copy while online.
* **Stop sharing with notice**: a host whose share is in use picks 60, 30 or 10 minutes of notice (or right now).
  The renters are told at once and the share takes no new renters. A whole mini-PC gets a new PC right away, its
  disk is copied there (then every 4 minutes), and when the time is up it moves there by itself and the renter's
  app reconnects. GPU and storage rentals end at that time instead. 45+ minutes of notice costs no Trust Score;
  30 minutes -2, 10 minutes -4, right now -5. Storage is milder: stopping right away costs at most 1 point, any
  notice costs nothing, and a storage host being offline costs nothing. **Keep sharing** takes the notice back.
* **How the PCs connect (V0.0.2.0: faster response time by default)**: Private mode ("Hide my IP" in Settings,
  `settings.privateMode`) is **off** by default. Then a renter and its host connect on the **direct line**: a WebRTC
  link straight from PC to PC (`engine/net/relay.js`, mode `p2p`), held by the app's hidden Chromium window
  (`app/relay`). Free public STUN servers (`stun.cloudflare.com`, `stun.l.google.com`, no account) only tell each PC
  its own internet address, so the link gets through home routers; nothing passes through them. The hub passes the
  offer/answer (`relay_send`, `relay_inbox`; table `relay_signals`, deleted once read and after 10 minutes at the
  latest), and each PC sees the other's IP address (local addresses too: `WebRtcHideLocalIpsWithMdns` is off, so PCs
  on one home network find each other). Every kind of tunnel may use the direct line, also storage and backups
  (`P2P_KINDS`). The direct line needs hub v14 (it passes the offer/answer); with an older hub the app neither offers
  nor tries it (`hubHasLinks`) and Tor carries the tunnels.
* **Router port opening** (`engine/net/portmap.js`, like torrent apps): STUN alone can't get through a strict router
  (symmetric NAT: a new outside port for every address, common on Indian home routers). So for every direct line each
  PC asks its own router to open that line's UDP port for the other PC, in whichever way the router speaks: PCP
  (RFC 6887), NAT-PMP (RFC 6886) or UPnP IGD (SSDP, then `AddPortMapping` on WANIPConnection/WANPPPConnection). The
  outside address goes into the setup text as an extra candidate (`fcmap1`, tried before the STUN ones); one PC with an
  open port is enough, whatever the other PC's router does. Leases are 2 hours, renewed at half time while the line is
  in use, and closed with the line. The router is found from the default route (`route print`); only the router itself
  (the default gateway) is asked and believed (SSDP answers from other home-network devices are ignored), and a router
  whose own outside address is not a real internet address (behind the provider's CGNAT, 100.64.x) opens nothing. No
  answer within 3 s: the line goes without (most routers answer in milliseconds; "can't" is remembered for 5 minutes).
  Never with Private mode on.
  Many routers have UPnP on; where it is off (Settings of the router), the direct line can still work over IPv6, on one
  home network, or with an easy router on the other side; otherwise Tor takes over. Tests: `tests/portmap.test.js`
  (fake PCP, NAT-PMP and UPnP routers) and `scripts/app-e2e.js --router-port` (a UPnP test router that really forwards
  the port, `scripts/test-router.js`, while Bob's PC acts as if a router dropped everything else).
* **The backup way (Tor)**: in the real app Tor also runs with Private mode off. Once it is ready, the share's listener
  also gets its onion address (`Transport.addOnion`, the same saved key as in Private mode), so a host publishes
  `{ p2p: 1, onion, port }`. If a router blocks the direct line (say a strict NAT or a mobile hotspot on either side),
  the renter goes through Tor by itself after the 25 s link time limit and says so once ("A router blocks the fast
  direct line..."); that PC's direct line is not tried again for 10 minutes (`P2P_FAIL_PAUSE_MS`). Renters with
  Private mode on use the same onion address, so they can rent every host without showing their IP. Only while the
  host's Tor is still starting does a blocked direct line end in "Can't reach this PC right now". playit.gg tunnels
  were looked at and not used: raw TCP tunnels need a paid plan, every host would need a browser sign-in, and its
  terms forbid services that control other people's PCs. Tests (FASTCOMPUTE_TRANSPORT=tcp) run without Tor.
* **Private mode (Tor)**: hosts publish a Tor onion address and renters connect through Tor, so neither side sees the
  other's IP (slower: about 1-2 s per key). A renter with Private mode off can still rent a Private-mode host: Tor
  starts just to reach that PC (`torForConnecting`), and the Rent list marks it "Private: slower". A renter with
  Private mode on only rents hosts it can reach without showing its IP: Tor hosts (or relay hosts, when the relay is
  on). The hub's `list_offers` says how each offer can be reached: `reach: { tor, direct, relay }` (hub v14).
  Updating from an older version turns Private mode off once (`privacyVersion` in `settings.json`). Turning it on or
  off while the app runs moves the share to the other way at once (one Tor for the whole app, `ensureTor`).
* **End-to-end lock**: every connection (direct line, Tor or relay) is end-to-end encrypted and both sides prove who
  they are (X25519 + Ed25519, AES-256-GCM). Since V0.0.2.0 the key exchange also uses ML-KEM-768 (quantum-safe, NIST
  FIPS 203) when both sides have it.
* **The private relay (in V0.0.2.0, but OFF for now: no Cloudflare account yet)**: the same WebRTC links, but through
  a TURN relay (Cloudflare Realtime TURN), so no IP is shown to the other PC: about 0.01-0.1 s per key instead of
  1-2 s on Tor. They use `iceTransportPolicy: 'relay'`, the setup text is cleaned of every address of the PC, the hub
  hands relay passes (12 hours, `relay_ticket`) only to the PCs of a running rental, and the end-to-end lock above
  runs inside, so Cloudflare can't read anything. When it is on, hosts publish `{ relay: 1 }`, and renters use it for
  the terminal, desktop, start screen and GPU jobs (`RELAY_KINDS`; storage and backups stay on the direct line or
  Tor), also when a direct line is blocked. If the relay is off, used up for the month or does not connect, hosts with
  Private mode on are reached through Tor like before. Turn it on with a Cloudflare TURN key in the Supabase SQL
  Editor: `select admin_set_relay('cloudflare', '<TURN key id>', '<TURN key secret>');` (checks the key; stops
  handing out passes after 900 GB a month by default; `admin_relay_status()` shows the use;
  `admin_set_relay('off')` turns it off).

## Credits, prices, Trust Score, accounts and rules

Money is **credits**. You get 200 free when you sign up and 50 for each rewarded ad in the phone app
(one ad every 5 minutes; after 3 hours of ads the app asks "Still here?"). When you rent, the host gets half of what
you pay (the platform fee is 50%). Ads go straight to you, with no fee. (Cash credits were removed in hub v4.)

* **Prices:** hosts pick their own prices. Every price is at most **100 credits** per unit (per core per hour,
  per GB of memory per hour, per GB of disk per day, per GB of internet, per GPU minute and per GB of storage).
  Storage (default 2 credits/GB) is prepaid at purchase and renews every 30 days per copy. The hub checks the
  combined cost of upcoming renewals in the last three days. Existing v10-v14 purchases never renew.
* **Ad safety (hub v9, v14):** only the hub decides when an ad pays. 12 ads in a row with almost exactly the same
  time between them, or answering "Still here?" faster than a person can (0.7 seconds), looks like a bot or
  auto-clicker. The 1st strike pauses ads for 6 hours, the 2nd blocks the account for 90 days, the 3rd for good. A
  repeat more than 24 hours after a strike ended is forgiven once (a warning), and strikes are forgotten 30 days after
  the last one ended. Credits already given are kept. Since V0.0.2.0 (hub v14) there is no limit on how many ads;
  after 3 hours of ads without a 20-minute break the hub asks "Still here?" until the person taps Keep going. Apps
  before V0.0.2.0 keep the old rules (at most 35 ads in 3 hours). With AdMob server-side verification on
  (`supabase/functions/admob-ssv`), only Google's signed callbacks pay.
* **Fair credits (hub v14):** the free 200 come once per PC or phone (a SHA-256 code of the device, never its real
  ID) and once per Google account. Accounts on the same PC or phone can't rent from each other. What new accounts
  (used on fewer than 7 days) earn by sharing waits 24 hours. The renter's app reports how busy its mini-PC's CPU
  was, so a host app that reports much more is listed for a person to check; credits got by cheating are taken
  back (a warning first, then a ban). Internet data is never charged.
* **Bonus hours** are free rental hours: every 500 credits you earn by sharing gives you 1 Bonus hour (ads don't
  count), and backup hosts get +0.25 for every full hour on standby. Spend them on hosts that tick "Let people
  pay with Bonus hours": the host has 10 minutes to say yes, 1 Bonus hour pays for 1 hour of the rental (at least
  15 minutes needed), there is no backup host, and storage can't be paid with them. The host earns Trust Score
  instead of credits: +2 on top of the usual +1 when the rental ran 10+ minutes and the host stayed online until
  the renter was done.
* **Trust Score** starts at 0 and has no maximum. Hosts get +1 when they stay online until the renter is done,
  -5 for going offline during a rental (storage: 0), and lose 0 to 5 for stopping while people use the share
  (storage: at most 1; see "Stop sharing with notice"). Renters get +1 for finishing a job properly. Only rentals
  that ran 10+ minutes count, and gains are capped at 10 a day. Each kind (CPU + RAM, GPU, storage) has its own
  host score; the market lists the most trusted hosts first and shows them under **Recommended**.
* **Rent & Share** has 2 tabs: **Rent** (the market, with **Add to cart** on every offer) and **Share your PC**
  (others rent your mini-PC, your GPU and your storage). Each share is its own offer with its own on/off, amounts
  and prices, and the app never gives the same cores, RAM or space out twice.
* The **Wallet** (sidebar) shows your credits, your Bonus hours (and how close the next one is), the fee, the
  Trust Score and recent activity. Ads only play in the phone app.
* **IDs and usernames:** other people see an ID like Host #30BB or Renter #9C2B. In Settings (PC) or Me (phone),
  **Show a username instead of my ID** lets you type a username (3 to 20 letters, numbers or _, unique, not your
  real name; rude names get removed). It is off by default, and turning it off removes it.
* **Accounts:** click your picture to switch between accounts kept on this PC or to **Add another account**.
  Switching needs no new Google sign-in. When an account leaves this PC (switch or sign out), its sharing here
  stops and its rentals started from this PC end (stored files stay; Bonus-hours requests still waiting are
  cancelled); the app asks first if something is running.
  **Sign out** signs out this PC only (the phone and other PCs stay signed in).
* **Terms and rules:** the installer and the first sign-in (PC and phone) show the Terms and Privacy Notice
  (`legal/terms.txt`); people say whether they are 18+ or under 18 with a parent's OK. Before every new computer
  (Assemble) the renter clicks **Agree** on the rules (`legal/rules.txt`: nothing illegal, no AI deepfakes, no
  crypto-mining). The hub keeps who agreed to which version and when (`consents` table) and refuses sharing,
  renting and ads until the Terms are agreed. Changing the `Version` line in a file asks everyone again.
