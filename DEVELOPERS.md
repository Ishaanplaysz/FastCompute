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
  what the mini-PC really used every minute and the hub moves the credits (+15% while a backup host keeps
  a copy). Billing starts at Ready or 15 minutes after the host first reports the PC running, whichever is earlier.
  Storage is prepaid per copy for 30 days (hub v15+).
* **Stop timer** (hub v16): `set_rental_timer` saves an optional UTC deadline on a new whole PC from the
  renting device. `stop_with_pc` links its GPUs and only storage bought with **Keep my data safe** off. Device
  syncs and usage reports enforce the deadline without the renter online. The host learns on its next check;
  metered use is capped at the deadline. A manual Stop ends linked parts in the same transaction. After a
  spending cap, surviving prepaid copies inherit the cutoff. Only copies renewing strictly before their
  cutoff count toward renewal warnings. Both manual and timed stops pay an online storage host its full
  share for the current prepaid period; for an offline host, only unpaid days are refunded.
* **Mini-PC**: when you assemble a computer, the host's app starts a small Linux virtual machine (QEMU + Windows
  Hypervisor Platform) just for you. It can't see the host's files or home network. Its internet is **yours**:
  it goes out through a filtering proxy on YOUR PC (and through Tor in private mode, so websites never learn your
  IP). The host's internet is never used, and the host can't see where the traffic goes. The mini-PC has
  internet while your app is connected to it.
* **Systems**: **Terminal** and **Alpine Linux** run the same small Alpine Linux image (`fc-base-v4`), which comes
  with Python, Git, nano, htop, ffmpeg and zip ready. **Ubuntu Linux** comes in two versions, each with XFCE dressed in
  Ubuntu's own look (Yaru theme and icons, the Ubuntu font and wallpaper, a top bar with the clock and a dock on the
  left), Firefox and GDebi (2 GB RAM or more): Ubuntu 26.04 LTS (`fc-ubuntu2604-v4`) and Ubuntu 26.10
  (`fc-ubuntu2610-v4`). Ubuntu 24.04 (the plain id `ubuntu`) is not offered any more; a rental that already runs it
  goes on until it ends. The full GNOME desktops (`fc-ubuntu2604-desktop-v4`, `fc-ubuntu2610-desktop-v4`)
  also include GDebi. These desktop images include audio tools. Older overlays keep their original base.
  Server and Alpine do not gain a graphical installer.
  The unattended Desktop installer suppresses the eject prompt, but still needs a completion marker and a clean
  QEMU exit. Each retry moves the old console and download logs to `.previous` in the build folder before booting.
  `engine/vm/ubuntu-image.js` builds the light desktops on the host from the official
  Ubuntu cloud images (checked against Ubuntu's `SHA256SUMS`). The screen is a private VNC screen inside the mini-PC
  (127.0.0.1 only); your app reaches it through SSH inside the encrypted tunnel (`desktop.open`).
  `rental.ping` measures a keepalive round trip on the active desktop or terminal's SSH connection, including
  queues and the guest's reply. It is not a hub ping or an input-to-picture time. Only one probe can be pending;
  an expired reading is unavailable, not zero. The desktop frame uses Chromium's native Base64 encoder for
  noVNC image tiles where supported. It flushes queued movement before keys, sends Ctrl before a click and
  releases held inputs on blur or disconnect. `node scripts\desktop-input-bench.js --click-to-pixel` checks
  packet order and canvas updates on a local RFB fixture, not a rented PC or physical display.
  The viewer's Clipboard button uses that same connection for plain
  text. It never requests local clipboard read permission.
  Only a user action sends text or copies a preview to Windows. The preview is scoped to one viewer connection;
  reopening the dialog takes a fresh snapshot. Legacy VNC links reject text they cannot represent in Latin-1.
  The viewer's Files dialog uses SFTP over this rental's SSH login, not a shared drive or a storage rental.
  `desktop.files` requires the current `desktopId` and lists up to 100 direct, visible regular files in `~/data`.
  After review, Send passes at most 1 MiB per call, never a Windows path. Send and Save use `next` with a transfer
  ID and absolute offset. No chunk crosses a 50 GB (50,000,000,000 byte) part boundary. Uploads assemble in place
  in a hidden file in Ubuntu's Home > data, checking its size at each part. The whole file must fit at the destination.
  Save uses a native dialog and an Internet zone mark on Windows. Unrecognized formats default to `.bin`.
  Only complete files get a new final name, without overwriting. Cancel, close, reconnect or a stalled step stops
  the transfer; cleanup is best effort if the connection breaks. A retry starts over.
* **First start on Windows**: the desktop app waits for the user to confirm a local NTFS folder outside OneDrive
  before starting the engine or local hub. **Continue** uses `FastCompute OS` under the current profile without
  opening a picker. **Browse** changes the parent folder. `app/main/os-storage.js` saves the location and marker ID in the profile;
  a missing or replaced drive pauses startup rather than quietly making new disks. Existing profiles keep their
  old paths. The engine receives `FASTCOMPUTE_OS_STORAGE` for `FastCompute OS\images`, `downloads` (including ISO
  files), `vms`, `vm-backups` and `vm-backups-out`. A successful full build normally removes its temporary ISO.
  Alpine stays with the bundled images. Account settings, keys and the shared files folder do not move.
  Run `node scripts\dev.mjs node scripts\os-storage-smoke.js` for an offline first launch and reconnect test.
* **Windows uninstall**: only the confirmed Inno uninstall step runs the checked app's `--fc-uninstall` path.
  `app/main/uninstall-data.js` checks the install location and build mutex before touching data. Installed
  profiles record their owning program folder in `.fastcompute-install`; other profiles keep their files and
  protect shared paths. The legacy default profile is handled separately from development data.
  A selected OS folder needs a matching record and `.fastcompute-storage` marker. Shared files are separate:
  check the rental index, chunk path and content hash. Never delete a selected parent or use recursive Inno
  rules on a data folder. Keep the managed filenames in sync with the image builders and storage formats.
* **System preparation**:
  Every eligible PC (64-bit Intel or AMD, at least 6 GB free) starts preparing systems in the background after
  setup, even before it shares: both Ubuntus one after the other, 26.04 first (`PREP_ORDER` in
  `engine/roles/host.js`; about 2 GB of downloads in total, download + setup take some minutes each; a stuck setup is
  stopped after 12 minutes without progress and tried again, up to 3 times). The progress moves every second with
  real numbers (MB downloaded, then the parts apt installs, see `engine/vm/build-meter.js`), on the Share page (a bar
  for each Ubuntu) and for renters. Renters get an Ubuntu on PCs where it is ready, and on PCs that are getting it
  ready (hub v13 `desktops`): they watch it, free until
  it starts, and can switch to Alpine (`system` request) or cancel.
  `node scripts\dev.mjs node scripts\build-ubuntu-image.js [--os ubuntu2604|ubuntu2610]` builds one by hand.
  Windows is not offered (its license does not allow renting it out).
* **Full screen**: on full Ubuntu Desktop, GNOME Remote Desktop feeds FreeRDP inside Xvnc. There is no window
  manager on that screen: `fc-desktop` uses `X11::Protocol` to fit the FreeRDP window to Xvnc on map and resize.
  The same listener uses XInput 2.2 raw motion on that private screen, including during a button grab. A
  zero-distance pointer warp updates FreeRDP without waiting for another move or replaying older coordinates.
  The renter sends the current launcher to the guest's user cache over SSH and checks its SHA-256 before running
  it. XFCE (including the Arc preview) does not use this bridge. First login starts GNOME after disk unlock, while
  login finishes. The viewer loads in parallel with `desktop.open`, then requests whole-pixel sizes after 180 ms
  without a resize. The toolbar overlays the desktop instead of taking space from it.
  For a real local test, set `FASTCOMPUTE_IMAGES` to an isolated cache with the verified base, light and full
  images. Run `node scripts\dev.mjs node scripts\desktop-fullscreen-smoke.js --out <shots> --restart` (26.04;
  add `--os ubuntu2610` for 26.10). It compares the active GNOME mode, Xvnc, FreeRDP and the viewer, and checks
  the clock and wallpaper out to the edges in three consecutive Electron window captures. It also checks a
  fullscreen drag in a Wayland app, waiting for each position before sending the next. Keep the test window
  visible: a minimized window can return a valid-looking capture with zero-sized native bounds. Leave `--scale` unset
  to check the actual display bounds; forcing a scale tests the viewport only. `--app <installed resources\app>`
  tests those files with development Electron, not the packaged executable.
  `node scripts\desktop-audio-smoke.js --real-vm --os ubuntu2604 --full` checks stereo, microphone consent,
  the fullscreen live indicator, mute and disconnect with synthetic tones and a silent sink. Omit `--full` for XFCE.
  The dialog response is simulated; this does not check physical audio devices.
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
* **Second lock** (V0.0.3.0, `engine/vm/jail.js`, `scripts/fc-jail.cs`): low rights stop changes, but such a program can
  still read the host's files, look at the screen and start programs. `fc-jail.exe` starts QEMU with a restricted token
  that has an ID of its own for each mini-PC, so it opens only the files named for it (its disks and log, the base
  image and QEMU's folder for reading) and what every Windows account may open. It also gets no privileges, a job of
  one process with a memory limit, no child programs, a hidden desktop of its own, no clipboard, an almost empty
  environment and Windows' process protections (`WORDS` in `jail.js`). Once per run a tiny PC tests this; when that
  works, no mini-PC starts without it, otherwise QEMU has low rights only and the log says so. What stays open:
  folders that every Windows account may read (often other drives), names in the user's folder, and the network.
  GPU PCs and image builds with a graphics card don't use it. Dev copies use
  `%LOCALAPPDATA%\FastCompute\test\fc-jail\fc-jail.exe` (the test `tests/jail.test.js` compiles its own;
  `FASTCOMPUTE_QEMU_JAIL=0` turns it off).
* **Nearly full drive** (`engine/roles/drive-guard.js`): the disks of rented PCs are files that grow on the host's real
  drive. While a PC is shared or a rented PC runs, the host looks at the free room of every drive with such files, at
  least every 20 s. Under 6 to 8 GB free (it depends on the drive's size) no new PC is offered or started there, until
  2 GB more are free. Under 3 to 5 GB it turns off the rented PC whose files grew the most in the last 5 minutes and
  ends its rental like any end by the host (`end_rental`: a paid backup PC takes over), then looks again before it turns
  off another one. A look that fails or hangs changes nothing.
* **Tamper lock** (V0.0.2.1, `app/guard`): the installed app won't open when its files were changed. FastCompute.exe
  checks `resources\app.asar` (the start file and the list of every shipped file) before it runs it; the lock then
  checks every file the app loads or shows, and every file in the background, and only accepts changed files that a
  signed hotfix names. See [RELEASING.md](RELEASING.md#tamper-lock).
* **Private disk**: your files live on a LUKS-encrypted disk inside the mini-PC. The key is made on your PC and
  never leaves it, so the host only ever stores scrambled data.
* **Storage**: uploaded files are cut into chunks, encrypted on your PC (AES-256-GCM) and stored on the available
  hosts. `rent.quoteStorage` shows one or two offers, selected host first. `create_storage_rentals` buys those
  exact copies in one transaction or none. Waiting requests require a fresh review. **Keep my data safe** keeps rented
  storage, not the PC disk, after stopping the PC. Download files before stopping each copy in My stuff.
* **Extra space** ("Give my rented PC more space", `use: 'os'`; its switch is `EXTRA_SPACE` in `engine/extra-space.js`):
  storage on the same host PC as a new mini-PC becomes one more disk inside it, the folder `~/extra-space`. The
  renter's app (`engine/roles/renter-space.js`) asks the host first (tunnel kind `space`; an older host says no, and
  then nothing is paid) and rents the storage. The host (`engine/roles/host-space.js`) checks that it is active, this
  renter's, on this PC and without files, and adds an empty disk. The renter's app locks that disk over SSH
  (`engine/vm/guest/fc-extra`) with a key that only its own vault has. A disk with anything on it is never formatted.
  The space ends with the PC or the storage, is not in the backup and is not for GPU PCs. The hub knows nothing of it.
  Test with a real mini-PC (6 GB of free memory, no other virtual machine):
  `node scripts\dev.mjs node scripts\extra-space-smoke.js --os ubuntu2604` (also `--edition desktop` or `--os alpine`).
* **GPU**: hosts run WebGPU jobs in a locked-down GPU window with no internet, with limits on size and time: the
  built-in fractal and speed test (**Try a GPU** in My stuff) and, since V0.0.2.0, your own programs from inside your
  rented computer. An ordinary rented computer (the mini-PC) has no graphics card of its own (a friend's
  [GPU PC](#gpu-pcs) has one). Inside a mini-PC, the address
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
* **Multiple GPU rentals (V0.0.3.0 development preview)**: use an unpackaged app, a local test hub on loopback
  (for example `FASTCOMPUTE_HUB=local`), and `"multiGpu": true` in the renter's test `config.json`. Assemble the
  PC and GPU offers together. In the PC, download `fcgpu.py` as above. `python3 fcgpu.py devices` lists available
  rentals and prices for free. `python3 fcgpu.py example --device ID` runs a paid example on that card. Without
  `--device`, a job waits for you to try again if the first card is offline; it never switches to a different price.
  Packaged apps and non-loopback hubs only expose the first card.
  In Python, `fcgpu.map(code, jobs, cards=fcgpu.devices())` runs independent jobs (dicts with `workgroups` and
  `buffers`) one at a time per card and returns results in input order. Each card has its own rate. Failed jobs
  are not retried; work already sent may still cost credits. IDs expire when the rental ends or moves. This is
  remote WebGPU compute, not a Vulkan or OpenGL device for Linux apps or games.
* **Extra host cards (Windows development preview)**: on a loopback v16 hub, set `"multiAdapter": true` in
  the unpackaged host's test config. Turn on graphics card sharing, then **Find other cards**. Scanning shares
  nothing. Confirm each extra card separately. Each gets its own WebGPU offer and rental at the main card's
  rate and Bonus hours setting. The helper checks its Windows GPU process against the selected adapter before
  accepting work. A lost card is not replaced by the default card. Extra cards are session-only, not Blender workers.
  Run `scripts\gpu-smoke.js --adapters` under development Electron. With one card the helper test simulates
  primary discovery only; it does not prove a second physical GPU works.
* **Blender render farm (trusted local preview)**: use the unpackaged app, a loopback v16 hub and Blender 5.2.
  Enable `"blenderPreview": true` on each host and renter, plus `"multiGpu": true` on the renter. Hosts opt in
  with **Set up Blender previews** and must pass a test render. In **My stuff**, choose **Blender render farm**
  with ready credit rentals. Select 2-8 consecutive frames and up to one card per host. Review the maximum
  charge before choosing a trusted `.blend` file. It stays local; hosts can see exported geometry, including
  off-camera parts. Each frame needs a perspective camera and at most 8,192 triangles. The next free worker
  gets the next frame. Download the 512 x 512 PNG previews in order. Cancel keeps the rentals; finished work
  may still cost credits. Blender runs on the host, not inside the mini-PC. Do not use this with untrusted peers.
* **GPU PCs (V0.0.3.0)**: a friend's rented Ubuntu PC can use the host's real graphics card, free of charge. See
  [GPU PCs](#gpu-pcs).
* **Windows GPU-PV check (test builds only, GPU PCs don't need it)**: turning on graphics card sharing no longer
  asks about it. **Settings > GPU inside Ubuntu > Check Windows** shows only where the private Intel Arc PC exists
  (`state.gpuPvDesktop`). It only reads: the enabled GPU-PV interfaces of the active displays, the Hyper-V partition
  list and the running Windows VM service. Only names and status leave the main process. `listed: null` means the
  list was not available, not that the card is unsupported. **Set up GPU-PV** can then turn on missing Hyper-V
  features (`app/main/gpu-pv-setup.ps1`, DISM with `/NoRestart`). Cancel changes nothing. The check gives no card to
  any PC.
* **Test graphics card sharing**: `node scripts\dev.mjs node scripts\app-e2e.js --gpu-only` uses two throwaway
  profiles, a loopback hub and one WebGPU job. It never selects Windows setup.
* **Graphics inside Ubuntu (trusted local preview only)**: the [Vulkan experiment](#checking-guest-vulkan)
  now supports a free GPU lease on the **same host** as the Ubuntu 26.04 XFCE mini-PC. It requires the
  dedicated Intel Arc runtime, an unpackaged app, pinned peers and loopback TCP, with internet and backup
  off. It cannot attach a card from another PC. Regular mini-PCs still have no virtual GPU.
* **Backup host**: the host copies your (still locked) private data disk (`~/data`) to a standby host every 10
  minutes (every 4 minutes after a host gave notice). The system disk and running programs are not copied. If the
  host disappears for 2.5 minutes, the standby boots your mini-PC from that copy and your app reconnects by itself.
  Without a standby the rental ends after 15 minutes. The standby rotates every 30 minutes; if nobody else is free,
  the same one stays. The renter pays 15% on top of the PC's price (`_backup_extra`; rentals from before hub v17 keep
  their 25%). The backup host gets 12.5% of that price (`_backup_pay`) and up to +0.25 Bonus hour for every full
  hour it keeps someone's copy while online (each credit the renter paid counts for at most one hour). It starts when
  both PCs named the same copy (`backup_received`) and the backup PC answered a salted SHA-256 question about it. After
  a wrong answer or 5 failed tries the copy doesn't count and another PC is picked (at most 3 times per rental). For a
  backup PC before V0.0.3.0 the host's word is enough. Free, friend-only, GPU PC and Bonus-hours rentals have no
  backup host.
* **Which PC becomes the backup** (hub v17, `_pick_standby`): any online whole-PC share for everyone without
  **Approve each new mini-PC rental**. There is no switch only for backup jobs. PCs at most 25% dearer than the
  price the renter agreed to come first, then the most alike ones. Likeness counts only for owners with at least 2 Trust
  Score for sharing a PC who are not new. Two people who were host and backup for each other 3 times in 24 hours come
  after the others. The backup's price is fixed when it is picked.
* **Price after a move** (hub v17, `_failover`, `_backup_price_limit`, `accept_price`): the renter pays the new PC's
  own price. If that is over the 25% limit, the rental waits for the renter's yes and costs nothing until then. No
  answer within 45 minutes ends it for free. Asking needs V0.0.3.0 on both PCs; otherwise dearer PCs are not picked.
* **Leaving a backup job early** (hub v17, `_note_backup_leave`, `_settle_backup_leaves`, table `backup_leaves`): 3
  Trust Score points, 10 from the third time in a row (`profiles.backup_strikes`). Stopping the share counts at once.
  A PC that goes offline (also an app restart) has 5 minutes to come back. Apps before V0.0.3.0 turn the share off
  for a moment when they start, so they get those 5 minutes too, 3 times a day. A finished turn or a takeover sets
  the count to 0.
* **Rented page** (`app/ui/js/tab-rented.js`, `_rented_json` in `supabase/setup.sql`): every running rental of the
  renter, the host and the backup host. Moves come from the table `rental_switches`. Renter and host see each other's
  ID or username, the parts, the price, the backup host and the moves. Only the renter gets the backup PC's price. A
  backup host gets only the renter's name, the size, the times and its own turn. Nothing from inside the PC is sent.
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

## GPU PCs

New in V0.0.3.0. Someone who rents this PC can get an Ubuntu 26.04 or 26.10 Desktop that uses the host's real graphics card.
This is GPU-PV, Microsoft's own way of sharing a graphics card with a virtual PC: the card stays in Windows, and both
sides share its speed. Windows starts the PC through its Host Compute System (HCS), the way it starts WSL. It is not
a Hyper-V PC made with scripts. What the helper may do and what the risks are:
[SECURITY.md](SECURITY.md#your-graphics-card-in-a-friends-pc).

**Rules.** For one friend (free of charge) or for everyone (they pay the PC and the card, `cardForAll`; from hotfix 1),
without a backup and without approval-first offers. The host shares CPU and RAM (at least 4 GB) and the graphics card
with the same people. Windows lends every card it can share, so all cards count as one set. One GPU PC per host at a
time, and no GPU jobs next to it. If the card can't be given or never worked, the rental ends by itself. Nothing limits
how much of the card is used. `GPU_PCS` in `engine/roles/common.js` is the main switch: a hotfix with `everyone: false`
switches "everyone" off in all apps.

**The parts**

* `scripts/gpu-vm-helper.cs`, built as `fc-gpu-vm.exe`: makes the disks, starts and stops the PCs and watches the
  graphics card. It runs as the Windows service `FastComputeGpu-<SID>` (LocalSystem, starts with Windows, one for each
  Windows user) from `C:\Program Files\FastCompute GPU\`. `<SID>` is the user's Windows ID.
* `engine/vm/gpu-service.js`: checks the helper file, asks Windows for the one Yes and installs or removes the service.
* `engine/vm/gpu-image.js` and `engine/vm/guest-ubuntu-gpu/`: make the GPU-ready Ubuntu on the host.
* `engine/vm/hcs-pc.js`: one GPU PC. It is a `MiniPC` (`engine/vm/minipc.js`) with the same disks, keys and internet
  rules, but the helper starts it instead of QEMU.
* `engine/roles/gpu-pcs.js`: the set-up and its states on the Share page. `engine/roles/host.js` starts
  and ends the rentals. `engine/roles/common.js` holds the rules (`GPU_PCS`, `graphicsLease`).

**How they talk.** The app opens the named pipe `FastCompute.Gpu.<SID>` and sends one JSON object per line: `hello`,
`create`, `stop`, `kill`, `stats`, `list` or `quit`. The helper serves one client at a time. When the connection
closes, that client's PCs end. The PC has no network card. The app reaches it over Hyper-V sockets: 50022 for SSH
(through `fc-gpu-vm.exe relay`, which runs with the user's normal rights and listens on 127.0.0.1) and 50023 to switch
it off. Internet comes from the renter's PC, as in every rented PC.

**Set-up.** The host turns on **Graphics card** on the CPU and RAM card of the Share page and picks everyone, or types a
friend's username. That shares the PC and its card with them (`gpuPcControls` in `app/ui/js/tab-share.js`). Then the
host answers one Windows question with Yes. It names "Windows PowerShell", because Windows' own PowerShell checks and
starts the helper. **Set up GPU-PV for me** in Settings starts the same set-up again. The helper turns on the Windows
features `HypervisorPlatform` and `VirtualMachinePlatform` (Windows may need a restart) and installs itself as the
service. Then the app makes the GPU-ready Ubuntu by itself. The result of the last set-up is in
`C:\Program Files\FastCompute GPU\last-setup.txt`. It needs 64-bit (x64) Windows, build 19044 (Windows 10 21H2) or
newer.

**The GPU-ready Ubuntu.** Each host makes one for each Ubuntu in `GPU_PC_SYSTEMS` (`engine/roles/common.js`), from the
finished full Desktop image of that Ubuntu. 26.04 comes first. 26.10 follows quietly once 6 GB of memory are free, and
renters can pick it when it is ready. The Desktop image is made first if it is missing, and it is never changed. The
app downloads the files in `downloads.json` (about 142 MB, each with a SHA-256), runs `provision.sh` in a QEMU PC (the
Linux side of GPU-PV, Mesa and Intel's compute packages), turns the disk into a VHDX and writes the hashes to
`image.json`. On the test PC this took 7 min 20 s and 9.7 GB, and up to 20 minutes while the PC was busy. Each needs
20 GB free, on top of the Desktop image. The folders are `fc-ubuntu2604-gpu-v2` and `fc-ubuntu2610-gpu-v1` in
`%LOCALAPPDATA%\FastCompute\images`. The Windows graphics driver is not in it: the PC reads the host's own driver
folders, read-only.

**When the card hangs.** Windows restarts a card that stops answering. After more than five hangs within a minute,
Windows itself stops with a blue screen. This happened on the test PC. So while a GPU PC runs, the helper counts: a
restarted part of a card is 1, a restarted whole card is 2. At 3 within 60 seconds, or 6 within 10 minutes, it ends the
PC (`gpu-hang`), and the PC doesn't start again by itself. The hangs of the PC before it count too. A stranger (not a
friend) whose PC was ended this way doesn't get the card here again for 7 days, neither for that PC nor for a new one
(`gpu-pc-hung.json` in the profile folder). Hangs caused by the host's own programs count too. This makes a blue screen
less likely. It can't rule it out. The unit test uses made-up messages. `scripts\gpu-card-smoke.js --hang` makes one
real hang (see below).

**Strangers.** A stranger's PC only gets the card if `strangerSafety()` (`engine/vm/gpu-service.js`) says yes. This
needs Windows 11 22H2 or newer with no update or restart waiting, memory integrity, Windows' block list for bad
drivers, and a graphics driver that is at most a year old. What can't be read counts as no. The check needs no
administrator rights. Its first answer can take some minutes, because Windows Update is slow. A PC that already runs
keeps the card. A stranger's PC also starts without the parts in `STRANGER_WITHOUT` (`engine/vm/hcs-pc.js`), today only
`serial`.

**Build and test the helper.** The installer build compiles it by itself. A development app looks for it in this
folder:

```powershell
$dir = "$env:LOCALAPPDATA\FastCompute\test\gpu-helper"
New-Item -ItemType Directory -Force $dir | Out-Null
& "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /warnaserror /target:exe /platform:x64 `
  /optimize+ /r:System.Web.Extensions.dll /r:System.ServiceProcess.dll /r:System.Core.dll `
  "/out:$dir\fc-gpu-vm.exe" scripts\gpu-vm-helper.cs
& "$dir\fc-gpu-vm.exe" probe  # shows what this Windows can do, changes nothing
```

These tests start no virtual PC and need no administrator rights:

```powershell
node scripts\dev.mjs test tests\gpu-vm-helper.test.js tests\gpu-service.test.js tests\gpu-image.test.js `
  tests\hcs-pc.test.js tests\gpu-pcs.test.js tests\gpu-pcs-ui.test.js
```

Parts of the Linux side can be tested without a card too: see the first lines of the files in
`engine/vm/guest-ubuntu-gpu/test/`.

**Try a real GPU PC** only on a test PC: its card may hang. Turn on **Graphics card** on the CPU and RAM card. To try it
without the service, run `fc-gpu-vm.exe serve --pipe <name> --sid <SID>` in an administrator terminal (`whoami /user`
shows the SID). Then put `hcsGpuPipe` (the name), `hcsGpuHelper` (the exe) and `hcsGpuImage` (the image folder) into
the `config.json` of a test data folder (`FASTCOMPUTE_ROOT`). The app needs all three. One folder counts for 26.04. For
more: `{ "ubuntu2604": "<folder>", "ubuntu2610": "<folder>" }`.

`hcsGpuWithout` in the same file leaves out parts that a bad renter could misuse. `["vendor"]` is the commands that only
the card's maker knows, `["serial"]` is the text of the PC's start. First try without this value, then with it: 3D and
compute programs must work the same. If they do, on cards of each maker, the word can go into `STRANGER_WITHOUT` in
`engine/vm/hcs-pc.js`. Then every stranger's PC starts without that part. So far only an Intel Arc was tried (29 Dec
2026): without `serial` it was as fast (99% in 3D, 97% in compute). Without `vendor` Windows can't lend the card at all
(0x80070032), so that part must stay. If `serial` makes trouble on NVIDIA or AMD cards, take it out again.

One command tries all of this with the real card, on its own pipe and in its own test folder. Windows asks once for
administrator rights. It needs 8 GB of free memory and the GPU image in
`%LOCALAPPDATA%\FastCompute\test\gpu-image\out-v2` (or `--image <folder>`), and no other PC of FastCompute may run:

```powershell
node scripts\dev.mjs node scripts\gpu-card-smoke.js            # says for both parts if they can be left out
node scripts\dev.mjs node scripts\gpu-card-smoke.js --hang     # Stop while the card hangs: the screen can freeze for some seconds
node scripts\dev.mjs node scripts\gpu-card-smoke.js --pretend  # tests only the script: no administrator rights, no PC, no card
```

The image can also be made by hand. Then the finished Ubuntu Desktop image must already be there: only the app
makes it first. `FASTCOMPUTE_GPU_IMAGE_BASE` can name another desktop image file. For 26.10, set
`FASTCOMPUTE_GPU_IMAGE_SYSTEM` to `ubuntu2610` and add `system: 'ubuntu2610'` to the options of `build`.

```powershell
$env:FASTCOMPUTE_GPU_IMAGE_DIR = '<folder for the image>'
node scripts\dev.mjs node -e "require('./engine/vm/gpu-image').build({ onProgress: console.log, log: console.log }).then(console.log)"
```

In the rented PC, `glxinfo -B` must name the real card. `fc-gpu-report` prints as JSON what works and what doesn't.

**Tested so far:** Ubuntu 26.04 and 26.10 on one PC with Windows 11 Enterprise and an Intel Core Ultra 7 165H with
Intel Arc graphics. Stop while the card hangs worked there too: the PC ended after 11 seconds, the screen was back after
5 seconds and Windows went on. Not tested: Windows Home and Pro, NVIDIA, AMD, and a stranger's rental between two PCs.

### The older Hyper-V test

Before GPU PCs, a private test made the PC as a Hyper-V PC with scripts. Its code is still here, but only private
builds made with `--gpu-pv` use it ([how to build one](RELEASING.md#older-gpu-pv-test-builds)). An ordinary build has
none of its scripts, and GPU PCs use none of them.

* **What it does:** a free Ubuntu desktop (GNOME or XFCE) for a renter on the same PC, only with the Intel Arc
  `8086:7d55`. A good run ends with **Stopped. Cleanup verified. 0 credits charged.** and leaves
  `gpu-pv-<rentalId>.json` in the data folder.
* **Code:** `scripts/gpu-pv-app.js`, `gpu-pv-worker.js`, `gpu-pv-pair.js`, `gpu-pv-session.js`, `gpu-pv-test.ps1` and
  `gpu-pv-bridge.cs`. The Linux side is `scripts/gpu-pv-*.py`. Tests: `tests/gpu-pv-*.test.js` and
  `tests/gpu_pv_*_test.py`.
* **Look at this PC without changing it:** `.\scripts\gpu-pv-smoke.ps1`. With `-TestAssignment -WhatIf` it shows what
  a small test PC without a disk would do.
* **Images:** `scripts/gpu-pv-channels.py` (needs the Python package `pyfatfs`) lists the files it needs. It prints
  `FCPV6`, the ID and the hashes of the boot probe, XFCE and GNOME. The templates stay in
  `%LOCALAPPDATA%\FastCompute-GpuPv\<id>` on this PC. Never distribute them.

  ```powershell
  $id = [guid]::NewGuid().ToString()
  python -B scripts\gpu-pv-channels.py --azure-linux <rpm-directory> --ubuntu-gl <nuget-directory> --app-desktop $id --with-gnome
  ```
* **When a test breaks off,** the marker `gpu-pv-pending` stays in the data folder. Don't clear it and don't try again
  before someone has checked the virtual PC, its disks and the temporary Hyper-V registration.
* **Result:** on 23 Dec 2026 one free rental on the same PC passed on the Intel Arc (image version 5). The installed
  app and a second PC were not tested.

## Checking guest Vulkan

Use only a **trusted, disposable offline VM**. Do not replace the installed renderer or offer this configuration
to renters. The original Windows virgl test accelerated OpenGL through ANGLE, but Vulkan used the CPU (lavapipe).
The separate Venus test forwarded Vulkan from Ubuntu to the Windows host's Intel Arc. It required:

* A private, low-integrity WHPX QEMU copy with a test build of the Windows Venus port
  (`cmspam/winq-emu-virglrenderer` at `e80354b8f5a0dedc62374b905a181874682659cc` plus a Win32 event-handle fix).
  The bundled renderer does not provide this path. The lab used `-display egl-headless` with
  `-device virtio-gpu-gl-pci,xres=1600,yres=900,blob=on,hostmem=1G,venus=on`.
* Ubuntu 26.04.1 **light desktop** (XFCE, Xvnc `:1` at 1600x900), Mesa 26.2.4, `mesa-vulkan-drivers`,
  `vulkan-tools`, `x11-utils`, `python3-pil` with XCB, and `fc` in the `render` and `video` groups.

In that guest, as `fc`, run `python3 venus-smoke.py` with a copy of [the script](scripts/venus-smoke.py).
It selects only the virtio Vulkan driver, requires the tested Arc (`8086:7d55`) and compares motion **inside**
the 1280x720 `vkcube` window with default presentation and with `MESA_VK_WSI_DEBUG=sw`. Leave the window
unobstructed. `sw` changes how Mesa presents the pixels to X11, not which GPU renders them. Do not set it globally.

Check the viewer separately. In the lab rental, open the desktop through `desktop.open` and run
`MESA_VK_WSI_DEBUG=sw vkcube --wsi xcb --width 1280 --height 720` in the guest terminal with the same virtio
driver selected. Confirm the log names Venus on the Arc and the cube moves, pauses on Space and resumes on Space.
Press Esc to exit. A device name or a successful offscreen draw alone is not enough: in the Electron/noVNC
viewer the default window stayed black on this setup. This is not a game benchmark or a public rental feature.

## Credits, prices, Trust Score, accounts and rules

Eligible signups get **200 credits** after accepting the Terms. An approved phone ad reward pays 50 credits,
at least 5 minutes apart. The normal platform fee is 50%; eligible Windows 11 Pro-class GPU hosts keep 60%
while the bonus is enabled. Ads pay the account that watched them, with no fee.

* **Prices (hub v17):** each CPU core costs at most 20 credits/hour until the host has used FastCompute on
  seven different days, then 50. RAM is capped at 50 credits/GB-hour for DDR4 and LPDDR4, otherwise 100.
  GPU caps are 500 credits/hour for qualifying NVIDIA cards and 250 otherwise. `_offer_prices` and
  `sharePriceLimits` round down to microcredits per minute. Limits apply to new reservations, not running leases.
  Disk and storage caps are 100 credits/GB-day and 100 credits/GB per copy respectively. Internet is not billed.
  Paid storage (default 2 credits/GB) is prepaid at purchase and renews every 30 days per copy. The hub checks the
  combined cost of upcoming renewals in the last three days. Existing v10-v14 purchases never renew.
* **Ad safety (hub v9, v14):** only the hub decides when an ad pays. 12 ads in a row with almost exactly the same
  time between them, or answering "Still here?" faster than a person can (0.7 seconds), looks like a bot or
  auto-clicker. The 1st strike pauses ads for 6 hours, the 2nd blocks the account for 90 days, the 3rd for good. A
  repeat more than 24 hours after a strike ended is forgiven once (a warning), and strikes are forgotten 30 days after
  the last one ended. Credits already given are kept. Hub v15 limits paid rewards in any 24 hours to 48 per
  account and 96 per IP across accounts. After 3 hours of ads without a 20-minute break the hub asks "Still here?". Apps
  before V0.0.2.0 keep the old rules (at most 35 ads in 3 hours). With AdMob server-side verification on
  (`supabase/functions/admob-ssv`), only Google's signed callbacks pay.
* **Fair credits (hub v14):** the free 200 come once per PC or phone (a SHA-256 code of the device, never its real
  ID) and once per Google account. At most three gifts per internet address (IPv6 home network) in 24 hours.
  Accounts on the same PC or phone can't rent from each other. What new accounts
  (used on fewer than 7 days) earn by sharing waits 24 hours. The renter's app reports how busy its mini-PC's CPU
  was, so a host app that reports much more is listed for a person to check; credits got by cheating are taken
  back (a warning first, then a ban). GPU time that the renter's app did not confirm is added up over 24 hours: after
  more than 6 minutes from at least 3 rentals that person can't start new GPU rentals for a while. Internet data is
  never charged.
* **Bonus hours** are free rental hours: every 500 credits you earn by sharing gives you 1 Bonus hour (ads don't
  count), and backup hosts get up to +0.25 for every full hour on standby (all of it from 1 credit an hour). Spend them on hosts that tick "Let people
  pay with Bonus hours": the host has 10 minutes to say yes, 1 Bonus hour pays for 1 hour of the rental (at least
  15 minutes needed), there is no backup host, and storage can't be paid with them. The host earns Trust Score
  instead of credits: +2 on top of the usual +1 when the rental ran 10+ minutes and the host stayed online until
  the renter was done.
* **Trust Score** starts at 0 and has no maximum. Hosts get +1 when they stay online until the renter is done,
  -5 for going offline during a rental (storage: 0), and lose 0 to 5 for stopping while people use the share
  (storage: at most 1; see "Stop sharing with notice"). Renters get +1 for finishing a job properly. Only rentals
  that ran 10+ minutes count, and gains are capped at 10 a day. Each kind (CPU + RAM, GPU, storage) has its own
  host score; the market lists the most trusted hosts first and shows them under **Recommended**.
* **Rent & Share** has 2 tabs: **Rent** (the market) and **Share your PC**
  (others rent your mini-PC, your GPU and your storage). Each share is its own offer with its own on/off, amounts
  and prices, and the app never gives the same cores, RAM or space out twice. Favorite host aliases are saved
  on this PC per account, not on the hub. Selecting Favorites filters the market, not the checkout steps.
  Check `hub_info.free_sharing` and `hub_info.host_controls`, not just the version. Free offers can be public
  or restricted to the account selected by username. Optional daily hours use the host PC's time zone and
  govern new whole-PC rentals only. **Ask host** bypasses the cart: the hub holds a place for up to ten minutes
  and rechecks eligibility on approval before starting, charging or assigning a backup.
* The **Wallet** (sidebar) shows your credits, your Bonus hours (and how close the next one is), the fee, the
  Trust Score and recent activity. Hub v16 also totals the account's last seven UTC days of sharing credits
  (`sharing_earnings`, not the last 30 history rows). It includes held earnings but excludes reversals,
  gifts, Bonus hours and ads. Ads only play in the phone app.
* **IDs and usernames:** other people see an ID like Host #30BB or Renter #9C2B. In Settings (PC) or Me (phone),
  **Show a username instead of my ID** lets you type a username (3 to 20 letters, numbers or _, unique, not your
  real name; rude names get removed). It is off by default, and turning it off removes it.
* **Accounts:** click your picture to switch between accounts kept on this PC or to **Add another account**.
  Switching needs no new Google sign-in. When an account leaves this PC (switch or sign out), its sharing here
  stops and its rentals started from this PC end (stored files stay; Bonus-hours requests still waiting are
  cancelled); the app asks first if something is running.
  **Sign out** signs out this PC only (the phone and other PCs stay signed in).
* **Delete my account** (bottom of Settings, or Me on the phone): `account.delete` asks the hub first.
  `delete_my_account()` ends the account's rentals and shares and deletes it in one go, or says no and changes
  nothing (a banned account, the owner). Then `wipeAccount` in `engine/engine.js` removes what this PC keeps for the
  account: sign-in, keys, file list, rentals and cart, and `settings.js` removes its favorite hosts (`localStorage`).
  Scrambled email and device codes stay on the hub, so the welcome gift comes only once.
* **Owner and mods:** `admin_set_owner(uuid)` in the SQL Editor sets the one owner. The owner and the mods have a
  MOD badge and a **Mod** page (`app/ui/js/mods.js`, `engine/mods.js`): find a person, ban, stop rentals and shares,
  give or take credits. Only the owner makes mods and picks their rights: `ban`, `stop_rental`, `stop_share`,
  `add_credits`, `remove_credits`. The hub functions `mod_find_user`, `mod_act`, `mod_set_rights` and
  `mod_overview` check the right every time and write a log. Hiding a button in the app is not the protection.
* **My safe files** (My stuff): `files.deleteMany` deletes the files that were picked, or all of them.
  `files.clearFailed` takes only failed uploads and files that are not stored any more off the list.
* **Terms and rules:** the installer and the first sign-in (PC and phone) show the Terms and Privacy Notice
  (`legal/terms.txt`); people say whether they are 18+ or under 18 with a parent's OK. Before every new computer
  (Assemble) the renter clicks **Agree** on the rules (`legal/rules.txt`: nothing illegal, no AI deepfakes, no
  crypto-mining). The hub keeps who agreed to which version and when (`consents` table) and refuses sharing,
  renting and ads until the Terms are agreed. Changing the `Version` line in a file asks everyone again. The host
  promise (`legal/host.txt`) is asked when a share is turned on, so running shares go on. New Terms also need the same
  text in `docs/terms.html` (`tests/support.test.js` compares them) and a line in `TERMS_NEWS` (`app/ui/js/legal.js`).
