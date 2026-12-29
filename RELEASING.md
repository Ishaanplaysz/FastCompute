# Releasing FastCompute

## How versions work

- A **PC** version has four numbers, like `0.0.1.4`. Its GitHub tag is `V` + the version: `V0.0.1.4`.
- Android has its own three-number version. The development pair is PC **V0.0.3.0** and phone **0.3.0**
  (APK code **30000**, hub compatibility **0.0.3.0**). Only a new major PC series can introduce a new phone build.
  PC patches keep the identical APK available; someone who already installed it sees no update.
- The hub serves every version from `min_app` (the first version of the current big Alpha series, see Version numbers)
  up to the newest (`latest_app`). Anything older is out of support: it asks people to update before they can use
  FastCompute.
- So every hub change in `supabase/setup.sql` must only add things. Never remove or rename a function, a
  parameter or a returned field that the previous app uses, and give every new parameter a default.

## Stages

1. **Alpha** (now, from V0.0.1.7): friends and early testers. Things may break and credits may be reset.
   Publish it as a normal release named `FastCompute V<version> (Alpha)`, **not** as a GitHub "pre-release": the
   apps' updater and the website download buttons use `releases/latest`, which skips pre-releases.
2. **Beta**: open to everyone, still free credits only.
3. **Official release** (V1.0.0.0): only when at least **1,000 people** use FastCompute every week. A market
   like this needs enough hosts and renters; with fewer people, renters find no PCs and hosts earn nothing.

Every stage keeps the safety note: we built in as much safety as we could, but FastCompute can not guarantee a
completely safe workspace (see `SECURITY.md` and `legal/terms.txt`).

**Before the official release:** have a parent or guardian and a qualified lawyer read `legal/terms.txt`.

## Version numbers

- Numbers may skip (for example V0.0.2.4 straight to V0.0.2.9): the jump tells people several builds were made and bugs
  were fixed on the way. The app, the hub and the Android versionCode only compare numbers, so a gap is fine.
- The sign-in floor (`min_app`) and the floor for new rentals, sharing and ad rewards (`active_min_app`) are
  separate. Neither is the same as Android's version code. A range cannot exclude one build in the middle.
- **The newest two versions rule (owner's decision, 16 Dec 2026):** only the newest two versions can rent and share
  (`hub_meta.active_min_app` = the second-newest version; `hub_info.active_min`). Older versions down to `min_app`
  are view-only: they still open, sign in, show the wallet, ledger and inbox and can update, but `create_rental`,
  turning a share on (`upsert_offer`) and accepting a rental request (`answer_rental_request`) refuse them with hint
  `too_old_to_rent_share` ("This version of FastCompute (V…) can't rent or share any more. Please update to V… to rent
  and share again."). Their running rentals finish normally and their offers leave the lists. Apps from V0.0.2.1 show
  a banner with an Update button; older apps just show that message when they try. `min_app` stays the hard block
  ("out of support"): 0.0.1.7 from V0.0.2.1 on (the first public Alpha). With every new version, raise
  `active_min_app` to the previous one (at V0.0.2.1: `active_min_app` 0.0.2.0).
- **V0.0.3.0 is stricter (owner's decision, 29 Dec 2026):** only V0.0.3.0 itself can rent and share
  (`active_min_app` 0.0.3.0), and the GitHub release of V0.0.2.1 goes back to a draft once V0.0.3.0 is out. For the
  next version choose again: the previous version in `active_min_app`, or only the newest one.

## V0.0.3.0 development plan

**One milestone, not eight releases.** V0.0.2.2 through V0.0.2.9 are skipped. Carry the work forward, not the
version numbers. V0.0.3.0 came out on 29 Dec 2026. This plan is kept as a record and is not a release announcement:
`release-notes/V0.0.3.0.txt` says what is really in it.

| Area | In the local build or planned for V0.0.3.0 |
| --- | --- |
| Home and desktop | Dark Home with shortcuts and clearer balances, Full screen, explicit Desktop/Server choice on every Ubuntu checkout, faster direct mouse input, Fast view and a live connection ping (not display latency). GDebi on newly built light and full Ubuntu desktops. No desktop packages on Server or Alpine. |
| Spending | Low-credit warning, optional Wallet and per-PC limits, confirmed storage hosts and prices, renewal reminders and updated Terms 0.1.7. Limits need hub v16. A warning is not a cap. |
| Rental controls | Local: favorite hosts and a stop timer for new whole PCs. The hub applies the cutoff on sync or reporting; hosts stop on their next check. Repeat rentals still confirm the system and current price. |
| Host controls | Local: seven days of earnings in Wallet, public or friend-only free sharing, hardware and usage-based price limits, optional daily hours and approval for new whole PCs. Check `free_sharing` and `host_controls` on hub v17. Ratings remain planned. Keep them separate from Trust Score; do not share a Google photo without explicit consent. |
| Files and setup | Local: explicit plain-text copy/paste and single-file transfers in the Ubuntu viewer (choose or drop, confirm, cancel, Save as). Parts are at most 50 GB; the whole file must fit. Test a physical transfer across a part boundary before release. Planned: ready-made AI and Blender PCs and **Add your own parts** (Beta). Custom OS uploads are canceled. |
| Android | Carry forward permission-based updates, viewing rentals and controlling sharing from a phone. Remote starts require explicit authorization on the sharing PC. |
| Rendering | Local development only: select a GPU rental, opt in extra Windows WebGPU cards, and distribute Blender preview frames. Two physical GPUs, NVIDIA/CUDA, separate PCs and an installed build remain unverified. |
| Gaming | Experimental 3D and low-latency streaming with audio and controllers are research, not a regular rental feature. Keep host graphics off for untrusted guests. |
| GPU PCs | Local: a friend's rented Ubuntu PC can use the host's real graphics card. Friends only, free of charge, one at a time. Tested on one PC only. See [what to check](#gpu-pcs). |

Before any public release, check the previous **published** tag and the Android archive, the version rules above,
and the hub migration together. V0.0.3.0 uses `latest_app` 0.0.3.0, `active_min_app` 0.0.3.0 and
`min_app` 0.0.1.7. A draft is not a public upgrade path. Do not deploy these settings as a side effect of testing.

### V0.0.2.1 test history and release checks

The candidate introduced the Ubuntu edition and optional purpose questions, backup history and the tamper lock.
The repeat-rental and Full screen corrections above are **not** retroactive changes to the installer. The
following records describe the original test cycle, not a publishing schedule or instructions to resume it.

- Original V0.0.2.1 checklist (historical):
  - First fix the rest of the hub review of 15 Dec (21:00):
    1. Done (16 Dec): a changed renter app can't skip paying any more: no new mini-PC for 24 hours after 2
       `never_ready` endings, a moved rental gets a fresh 45-minute clock, and a GPU rental ends (`gpu_not_confirmed`)
       when the host's GPU time runs over 3 minutes ahead of what the renter's app confirmed for 2 minutes.
    2. Done (16 Dec): `relay_report` counts at most 10 MB a second per device since its last report (a first report: 5
       minutes); more is lowered, not refused.
    3. Free-credit IP links between strangers on one shared IPv4 address (phone companies, schools): use them only
       for the Trust Score; rentals and offer lists keep PC/phone (and IPv6 /64) links, with their own error message.

    Then run `node scripts\dev.mjs test` and `node scripts\dev.mjs node scripts\rent-many.js --seed 20261215`.
  - Done (16 Dec): storage refunds (owner's choice C): one payment covers 30 days, the host gets 1/30 a day while it
    keeps the copy, unpaid days go back if the host leaves or is away 7 days; then it renews or ends (`storage_unpaid`).
  - The real Ubuntu Desktop must work before V0.0.2.1 is released (the owner's choice: wait for it, don't ship
    without it).
  - The real Ubuntu Desktop passes one full build and boot test on this PC:
    `node scripts\dev.mjs node scripts\build-ubuntu-desktop-image.js --os ubuntu2604-desktop`, then `--os ubuntu2610-desktop`.
    16 Dec: 26.04 PASS 27/27 (run6-2604). 26.10 failed at step 85 (`ln: ... /var/lib/dbus/machine-id`: 26.10 has no
    `/var/lib/dbus`); `provision-desktop.sh` now makes that folder first, test running again.
  - 16 Dec evening (the owner's choice: test tonight, release on 17 Dec in the morning):
    - The owner's rented Ubuntu desktop froze after about 3 minutes, then stayed on "Connecting, please wait". This
      PC's log: the host started getting Ubuntu 26.10 ready (861 MB download, then its setup computer) right next to
      the rented 26.04 desktop, on a PC that also ran test VMs. Fixed in `engine/roles/host.js` (`buildTurn`,
      `rentedBusy`): no Ubuntu setup starts while a rented mini-PC starts or runs on that PC, unless a renter there
      waits for exactly that one (it waits and asks again every minute, like the memory gate). The desktop window
      (`app/ui/js/desktop.js`) tries again by itself (2, 4, 8, then 15 s; 8 tries, then the Reconnect button), counts a
      screen that does not answer for 45 s as failed, and shows what the PC is doing; a dead SSH link now shows after
      1 minute (keepalive 15 s x 4, was 20 s x 6). Tests: boot-console (setup waits), desktop-window (new).
    - Fast mode measured on this PC (`relay-smoke.js --p2p --mb 32 --hold 360`): a key there and back median 1.3 ms
      (95% under 1.9 ms), 53 Mbit/s, 3 minutes of keys plus 3 idle with no drop. Between two homes the internet's own
      delay comes on top.
    - The owner's Desktop shortcut opened a test copy: `hotfix-e2e.js`/`update-e2e.js` sent
      `/MERGETASKS="!desktopicon"`, Node escaped the quotes, so the setup didn't know the task and made the desktop
      icon (on by default). Now `/MERGETASKS=!desktopicon`; the shortcut points at the real install again.
    - 17 Dec morning, before publishing: the owner's console steps; the owner rents an Ubuntu desktop from their other
      PC for 10+ minutes (no freeze, it reconnects); rebuild the installer if anything changed since tonight's tests.
    - MUST FIX on 17 Dec before publishing (fix-backup's finding, 16 Dec): `backupTick` sends the first backup within a
      minute of the mini-PC running (`backupTo !== sb.pubkey`), often while the renter's FIRST unlock is still
      formatting the encrypted data disk. A move to the backup host in those first minutes can then restore a half-made
      disk: "No usable keyslot", and the renter can't unlock (seen once in `e2e-failover --real-vm`; a run that waited
      for a fresh backup passed). Plan: hub `_hosting_json` adds `'renter_ready', r.ready_at is not null or
      coalesce(_ver(r.renter_app) < _ver('0.0.2.1'), true)` (V0.0.2.0 renter apps never call `rental_ready`: keep
      backing them up as before); `host.js` `backupTick` skips while `r.renter_ready === false` (older hubs don't send
      it: as before). Before the first unlock there is nothing of the renter's to save: a move then starts on a fresh
      disk, which the renter's unlock formats. Tests: a hub test for the field, a host test (no backup before ready),
      then `e2e-failover --real-vm`.
    - Also on 17 Dec: internet for every program (fc-netd, installed by the renter's app) was tested on Ubuntu 26.04
      (light desktop), Alpine and a 24.04 spot check, not yet on 26.10, the Servers or the real Ubuntu Desktops; the
      release notes now say "Every program in a rented PC now gets internet", so check those before publishing (or
      change that line). Commit with the new files too (`git add -A`: engine/vm/guest/fc-netd and the new tests are
      untracked; the installer already has fc-netd because it copies the whole folder).
    - Also on 17 Dec, for the owner's "still some delay" in fast mode: stream-proto (Problem_108) measured the guest 1.3
      to 3.8x faster with Windows power throttling (EcoQoS) turned off for QEMU, and FastCompute never turns it off (no
      `SetProcessInformation(ProcessPowerThrottling)` anywhere), so a host whose window is in the background may run its
      renters' mini-PCs slowly. Try it on the host's QEMU (and builder QEMUs stay throttled), measure click-to-picture on
      the owner's two PCs before and after. This is distinct from timing pointer packets in the viewer.
    - Tested on 16 Dec evening with this code: full unit suite 384/384, rent-many 186/186 (`--seed 20261215`), installer
      built (385 MB, tamper self-test OK), `hotfix-e2e --tamper` 16/16, `hotfix-e2e` 21/21, release APK V0.0.2.1
      (versionCode 201, release key). Still to run on 17 Dec: `update-e2e.js` (needs a pretend next version built
      first) and the phone emulator e2e with the release APK.
    - The 26.10 Desktop passed (run8-2610, 27/27) only with a second `provision-desktop.sh` fix made at 21:37, after the
      installer had copied its files (21:22): systemd's status lines (a geoclue spinner) landed in front of
      `FCB:100:done`, so the host never saw it; the setup now turns them off (`kill -55 1`) and prints a blank line
      first. So on 17 Dec: rebuild the installer, re-run `hotfix-e2e --tamper` and `hotfix-e2e` on it, then
      `update-e2e.js`. 26.04 was tested before that change (low risk: status lines off + one blank line); rebuild it
      on 17 Dec if there is time (about 1 hour).
  - Build the installer with everything, then run `hotfix-e2e.js --tamper`, the normal `hotfix-e2e.js` and
    `update-e2e.js` on it, when the PC is quiet (their 15-second stop waits fail on a very busy PC).
  - Phone: the release APK and the emulator e2e, including Google's consent form and the age choice.
  - `docs\privacy.html` and the website FAQ already say what Terms 0.1.5 says (13+, ad consent, "why you rent", the
    free-credit IP address): push them together with the release, not before.
  - Redeploy the `admob-ssv` Supabase function (it now accepts only our ad unit and reward), then set `ads_ssv` to true
    on the live hub.
  - The owner's console steps: the AdMob GDPR message, `app-ads.txt` on the `Ishaanplaysz.github.io` site, the Play
    Console developer website, and email sign-up off in Supabase (see `ADMOB.md`).
  - Release block: `hub_version` 15, `latest_app` 0.0.2.1, `active_min_app` 0.0.2.0, `min_app` 0.0.1.7,
    `gpu_pro_fee` 0.4 (the owner's newest-two-versions rule and Windows 11 Pro GPU bonus, 16 Dec 2026).
    Use the corrected v15 SQL with `create_storage_rentals` and `p_expected_prices` before enabling checkout.
    Do not pair the original v15 SQL or a v16 development release block with the V0.0.2.1 installer.
  - Only a full installer: the control-pipe change (`engine/control.js`) can't go out as a hotfix.
### Graphics and shared parts: scope and evidence

- The owner's GPU plan (15 Dec 2026, for later): rent many graphics cards (13-20) and use them together with the
  processors for 3D renders. They sit in different people's PCs, so they can't plug into one Linux computer over the
  internet. The **render farm** preview exports meshes locally from a trusted Blender file, sends frames to selected
  hosts and returns PNG previews. Linux apps can use a graphics card only in a [GPU PC](#gpu-pcs), on that
  PC's own host.
  The owner picked V0.0.3.0 for the render farm (15 Dec 2026).
- Games inside the rented computer (the owner's question, 15 Dec 2026). Heavy games need two things:
  - a real graphics card inside the computer;
  - a game stream with sound and controller (like Sunshine/Moonlight), over UDP internet and a fast host upload.

  The original options considered on 15 Dec:
  - **Linux mini-PC:** Hyper-V GPU sharing for CUDA and basic 3D. The later Vulkan experiment used QEMU, not GPU-P.
  - **Windows gaming PC:** renting Windows to other people needs special Microsoft licences, and anti-cheat games
    refuse virtual PCs.

  Windows 11 Pro (Hyper-V) remains a research option for V0.0.3.x. The owner's ideas:
  - a lower platform fee for GPU hosts on Windows 11 Pro, once that exists;
  - Windows 11 Home support is research. The DISM trick that turns on Hyper-V on Home is unofficial,
    needs admin and a restart, and can break with big Windows updates, so it is not recommended; decide later.
- GPU and games, the owner's list of 16 Dec 2026 ("add these now"), with what the tests on the dev PC showed
  (details: the session files gpu-test/RESULTS.md and gpu-games/):
  - **V0.0.2.1:** GPU rentals run remote WebGPU compute jobs. The Linux mini-PC does not expose a GPU for apps.
  - **GPU PCs (V0.0.3.0):** a friend's rented Ubuntu PC can use the host's real graphics card
    ([how it works](DEVELOPERS.md#gpu-pcs), [what to check](#gpu-pcs)). Only for friends, only free of charge. Don't
    open it to strangers or charge credits for it before isolation, cleanup and load are tested on more PCs. Nothing
    limits how much of the card is used, so don't promise a limit.
  - **Older Hyper-V test:** one free rental on the same PC passed on 23 Dec 2026 (private v5 trial). GPU PCs replaced
    it. It is only in [private test builds](#older-gpu-pv-test-builds).
  - **Guest graphics (trusted lab only):** Windows QEMU/WHPX with virgl accelerated OpenGL 2.1 / OpenGL ES on
    the host's Intel Arc through ANGLE (about 60 FPS in simple 1280x720 glmark2 scenes). That setup used CPU
    Vulkan (lavapipe). A [separate Windows Venus build](DEVELOPERS.md#checking-guest-vulkan) ran Vulkan compute
    and graphics on the Arc from Ubuntu 26.04.1. All 65,536 compute results and three frame readbacks matched
    native references. The actual 1600x900 Electron/noVNC viewer showed a moving, interactive 1280x720 cube with
    software presentation (`MESA_VK_WSI_DEBUG=sw`); default presentation was black.
  - **V0.0.3.0 3D research, not shipped:** host opt-in, off by default, with a warning. Do not enable either
    renderer for untrusted rentals without an isolation review: Windows Low integrity alone does not prevent host
    file reads. Guest images, driver packaging, fallback and performance on other hosts still need work.
  - **V0.0.3.0 local GPU preview:** two Electron host profiles on **one physical Intel Arc** and a renter on
    the same PC rendered two different Blender 5.2 Cycles oneAPI frames (512 x 512), one per host. Each rental
    settled at its own rate. Cancelling before any frame finished kept both rentals without extra GPU time.
    This is a bounded mesh preview, not general `.blend` rendering or evidence of a multi-card speedup.
    The extra-card helper ran on that Arc with simulated primary discovery and refused a stale adapter ID.
    Before release, verify simultaneous jobs on distinct physical adapters, CUDA on NVIDIA hardware, and
    separate installed PCs. Keep these previews off packaged apps and non-loopback hubs pending isolation review.
  - **A lower platform fee for GPU hosts on Windows 11 Pro:** in V0.0.2.1 (`gpu_pro_fee` 0.4: Pro-class Windows 11
    GPU hosts keep 60%; null ends it when Home gets the same GPU power). The edition is self-reported by the host app.
  - **Games:** Luanti 5.10 ran in a disposable Ubuntu 26.04 light desktop (4 vCPUs, 3 GB, CPU llvmpipe):
    about 3.97 FPS without the viewer and 3.33 FPS through Electron/noVNC. In a separate offline V0.0.3.0
    preview, Luanti used Intel Arc through Zink/Venus and averaged 58 FPS **inside the guest**. The viewer
    showed motion and responded to input; this does not establish 58 FPS delivered or playable streaming.
    Blender EEVEE also used Arc Vulkan (Cycles saw only the CPU), and llama.cpp offloaded all seven layers
    of a small model but decoded more slowly than the CPU.
    The Vulkan lab does not establish VKD3D-Proton compatibility, support for DirectX 12
    games like Cyberpunk 2077, or playable streaming performance. Anti-cheat systems can refuse VMs.
    Renters need their own game licences; NVIDIA's consumer driver licence restricts "commercial
    hosting" (ask NVIDIA before advertising paid GPU sharing). Hyper-V GPU-P on Pro (CUDA, Mesa d3d12 OpenGL 4.6,
    Dozen Vulkan 1.2) needs a new Hyper-V VM engine, admin rights and host driver files: V0.0.3.x. WSL on Home is not
    a security boundary (Microsoft), so no. V0.0.3.0 shares the card through HCS instead, for friends only (GPU PCs
    above). CUDA is not tested.
- The owner's decisions of 16 Dec 2026 (evening):
  - **The 3D beta** stays a host opt-in for 2 to 3 updates while the tests go well, then it is on as standard, but
    only once the stronger sandbox for that QEMU is done.
  - Really good features may be saved for the major updates (like V0.0.3.0).
  - **Phone auto-update with permission** (work starts 17 Dec, for the next phone version): when a new version is
    out, the phone app asks "Update available. Update now?". The Play build uses Google Play's in-app update API (a
    Play app may update itself only through Google Play); the APK from the website downloads the new APK, checks
    its signature and SHA-256 against the signed `latest.json`, and Android asks "Allow install?" (needs
    `REQUEST_INSTALL_PACKAGES`, so only in the website build, not the Play build).
  - **V0.0.3.0: "Add your own parts"**, labelled Beta (the app is still an alpha) although it is a full feature.
    Pressing Assemble asks whether to add parts of your own PC to the rented computer:
    - your own graphics card: the computer's GPU jobs run on it, for 0 credits;
    - your own storage: a folder of your PC inside the rented computer, as fast as your internet;
    - your own CPU and RAM can't join the rented PC (much too slow over the internet). Your PC can join the
      computer's private network as a second computer instead, which fits the render farm.
- Several graphics cards in one computer: the hub's "3 still starting" limit doesn't count graphics cards any more
  (rent-many s186: a PC with 4 cards stopped at the 3rd card); they still count in the 8 at once. In V0.0.2.1 a
  computer uses only its first card (gpu.fastcompute.internal); selecting other cards is a local V0.0.3.0 preview.
- The development GPU client labels unfamiliar diagnostics as host text, removes links and limits their length.

## GPU PCs

Every ordinary build has them ([how they work](DEVELOPERS.md#gpu-pcs)). `build-installer.js` compiles the helper to
`resources\app\bin\fc-gpu-vm.exe`, signs it when there is a certificate, lists it in the tamper lock and puts its
SHA-256 into the uninstaller. It stops when a needed file is missing or a Linux file has Windows line ends.

**Raise a number when one of these changed after a release.** Otherwise PCs that are already set up keep the old one:

- **The helper:** `Setup.Version` in `scripts\gpu-vm-helper.cs`, and `HELPER_VERSION` in `engine\vm\gpu-service.js` and
  `engine\vm\hcs-pc.js`. A test compares them. Hosts must press **Set up GPU-PV for me** and answer Yes again.
- **The GPU-ready Ubuntu:** the number at the end of `NAME` in `engine\vm\gpu-image.js`. Hosts' PCs make it again by
  themselves.

**Check before a release,** with the finished installer on a real PC and a friend's account on a second PC. Write down
the Windows edition and the graphics card.

1. Share CPU and RAM (4 GB or more) and the graphics card with the same friend. The box **Set up GPU-PV for me** opens
   by itself once. **Cancel** may change nothing. Press **Set up GPU-PV for me** and answer No in the Windows question:
   nothing may change. Press it again and answer Yes, and restart if the app asks for it. The GPU-ready Ubuntu is made
   without another question, and the box says **Ready**. Do this on Windows 11 Home too: it must never ask for Hyper-V.
2. The friend rents the PC with **Use the graphics card**. `glxinfo -B` names the real card, and a 3D program moves.
3. Stop the PC and rent it again. Then restart Windows on the host and rent it once more. Windows must not ask again.
4. Install the new version over the previous one. Renting still works.
5. Uninstall and answer Yes. The service, `C:\Program Files\FastCompute GPU`, the GPU-ready Ubuntu and the disks of the
   GPU PCs are gone. The two Windows features stay on. With No, the service stays and a message says how to remove it.
   A silent uninstall never asks, so the service stays there too.

Tested so far on one PC only (Windows 11 Enterprise, Intel Arc). Don't say that it works on Windows Home or Pro, or with
NVIDIA or AMD cards, before these checks were done there.

## Older GPU-PV test builds

Only for private tests of the [older Hyper-V way](DEVELOPERS.md#the-older-hyper-v-test), never for a public release.
Use the ID and the hashes from its image builder in the printed order, and choose **one** installer identity:

```powershell
# Normal FastCompute setup: keeps the user's hub, sign-in, updates and data.
node scripts\dev.mjs node scripts\build-installer.js --gpu-pv $id $probeSha $xfceSha $gnomeSha

# Isolated candidate: separate AppId, profile and local test hub.
node scripts\dev.mjs node scripts\build-installer.js --candidate --gpu-pv $id $probeSha $xfceSha $gnomeSha
```

- Both use the templates in `%LOCALAPPDATA%\FastCompute-GpuPv\<id>` on this PC. **Never distribute the VHDX files or
  driver libraries.** Without the templates the app starts normally and has no such desktop.
- To try again, quit every copy, build with the **same ID** and the current hashes, and run the new setup with
  `/UPDATE=1`. Don't uninstall first.
- The builder and the setup refuse while a `gpu-pv-pending` marker is there. Keep the marker and the files of that
  rental for a check. Never change the ID to get around it.
- Don't start the staged app before an install test. Check each desktop on its own: graphics, Stop, the receipt, the
  removed rental folder and a ledger with 0 credits. Stop when a cleanup is not clear.

## Private Windows candidate

Run `node scripts\dev.mjs node scripts\build-installer.js --candidate` for an unsigned, local-only test build.
Each plain run creates `%LOCALAPPDATA%\FastCompute\release-candidates\V<version>-<first 8 ID characters>` with its own `stage`, Inno
script, terms and `output\FastCompute-Candidate-V<version>.exe`. Add `--iss-only` to check the script without
building. Do not combine with `--out` or `--version`: `--out` alone does **not** isolate a release build.

Test `stage\app\FastCompute.exe` directly without running setup. The candidate has a unique installer ID,
program folder and Start menu entry, no Desktop shortcut or auto-launch, and separate data under
`%LOCALAPPDATA%\FastCompute-Candidates\<id>`. Use local test accounts, not real credentials. It uses the
loopback test hub and TCP on this PC only. No WebRTC, router mapping, guest internet, image downloads,
Google credentials, Windows startup, signing or updates. The internal GPU job service still works over
the guest's local proxy. Packaged-app isolation and GPU restrictions still apply. This is not
a release installer, and a staged run does not test installation or a public rental.

A candidate's uninstaller does not remove the GPU helper's service: a normal FastCompute on the same PC uses the same
one.

For an uninstall test, use a **fresh candidate** and disposable files only. Check its unique ID, install it
in its own default folder, choose a new Ubuntu location and quit. Rerun that same setup with `/UPDATE=1`:
the profile, downloads and disks must survive. Uninstall only the candidate via its own Windows entry.
Verify that the profile, app-created OS files and indexed storage chunks are removed but unrelated files
and the chosen parent remain. Check that empty program directories and the candidate's empty cache tree
also disappear after an update: replacing the uninstall log loses the original directory creation records.
Never use the regular installer or a real rental for this check.

Check that closing the last idle app window stops the engine and local hub without waiting for the
hidden GPU worker to time out. During a rental or while sharing, closing the main window should
keep ordinary sessions running in the tray. The desktop of an older GPU-PV test build stops when its main window
closes.
End the test rentals and turn off sharing before the final close.

Keep local analysis files out of release payloads. Installer staging and hotfix selection both
exclude `graphify-out` directories and `.graphify_*` scratch files, including under `engine` and `app`.

## Release steps

1. Bump the PC version in `package.json`. Leave `android/release.json` untouched on PC-only patches.
2. Bump the Release block near the end of `supabase/setup.sql`: `latest_app` = the new version, `min_app` = the oldest
   version that should still work (see Version numbers above; and `hub_version` + 1 when the hub changed).
3. Write `release-notes/V<version>.txt`: short lines, simple words.
4. Build the installer: `node scripts\dev.mjs node scripts\build-installer.js`, without `--candidate` or `--gpu-pv`
   (makes `%LOCALAPPDATA%\FastCompute\installer\output\FastCompute-Setup-V<version>.exe`). From V0.0.2.1 it also puts
   in the tamper lock (see [Tamper lock](#tamper-lock)) and stops if the lock's self-test fails. Then do the checks in
   [GPU PCs](#gpu-pcs).
5. **PC-only patch:** skip the Android build. **New phone release:** follow [Android](#android) below.
6. Commit and push everything. The release tag is made from `main`, and the hub update runs the tag's `setup.sql`.
7. `node scripts\dev.mjs node scripts\release.js` (add the [Android](#android) arguments only for a new APK or
   an archive in another folder). It checks the Release block, copies the files to
   `%LOCALAPPDATA%\FastCompute\release\V<version>`, writes and signs `latest.json`, writes `SHA256SUMS.txt` and
   prints a `gh release create ...` command. It also keeps `shipped-files-V<version>.json` there (not uploaded):
   `make-hotfix.js --changed` needs it for hotfixes of this version (see [Hotfixes](#hotfixes)).
   Optional but recommended: test the real update path first (about 25 minutes). Build a pretend next version and let the
   new installer update itself to it: `node scripts\dev.mjs node scripts\build-installer.js --version <next> --out <folder>`
   then `node scripts\dev.mjs node scripts\update-e2e.js <new setup.exe> <folder>\FastCompute-Setup-V<next>.exe`
   (installs into a temp folder, keeps your own install's registration, and checks download, signature, setup, reopen,
   sign-in kept and "What's new").
8. Run that command with your own GitHub account (`gh auth login` once first). To check everything before people
   can see it, add `--draft`, then publish the draft on GitHub (Releases, Edit, untick "Set as a pre-release",
   **Publish release**). Before you publish, check that the draft's tag is `V<version>`: a draft can carry an
   `untagged-...` placeholder, and publishing then makes that the public tag and fails the hub check in step 9. When
   publishing through the API, send `tag_name` and `target_commitish` in the same PATCH as `draft: false`.
9. Publishing the release starts the **Update the hub** workflow (Actions tab). It runs `supabase/setup.sql` on the
   live hub and checks that `hub_info()` now says the new version. Then the apps see the update. While it runs (about
   a minute), app calls wait for it. It first waits until none of the hub's tables is in use and takes them all at
   once (an update that took them one by one died with "deadlock detected" on 12 Dec 2026), and it tries up to 3
   times. Every try either fully happens or changes nothing, so if it still fails, press **Re-run jobs** on that run.

### When the installer upload is too slow

On some connections one big upload is very slow (about 30 KB/s, so hours for the installer) while many uploads at
once are fast. Then upload the installer in parts:

```
$env:GH_TOKEN = '<a token with repo and workflow access>'
node scripts\upload-release-parts.js <path to FastCompute-Setup-V<version>.exe> --repo Ishaanplaysz/FastCompute --release <release id>
```

It cuts the file into parts of about 4 MB (at most 100 parts, so bigger parts for big files) and uploads 24 parts at
once to a helper draft release, each part on its own new connection. When one part is done, that upload takes the
next one. The last parts get smaller (down to 1/8 of the size), so all uploads finish close together, and a part
that is much slower than the others is stopped and sent again on a new connection. Every 3 seconds it prints the
progress, the speed and the time left. Then it starts the **Join release parts** workflow
(`.github/workflows/join-release-parts.yml`). On GitHub that workflow joins the parts, checks the size and the
SHA-256, attaches the whole file to the release and deletes the helper draft. `--concurrency <1-64>` and
`--part-mb <MB>` change the defaults. The release id is the number in
`gh api repos/Ishaanplaysz/FastCompute/releases --jq ".[] | {id, tag_name, draft}"`. If something stops halfway,
run the same command again with `--helper <helper id>` (the script prints it): parts that are already uploaded
are skipped. Upload the small files (`latest.json`, `latest.json.sig`, `SHA256SUMS.txt`, the APK) the normal way.

On the home Wi-Fi (2026-12-08) a 200 MB test file took 145 s to upload (1.4 MB/s) plus about 1 minute for the
workflow. The old way (16 big parts) uploaded the 385 MB installer at 1.0 MB/s because the last big parts crawled
on single slow connections. More than about 24 uploads at once did not make it faster there.

## Hotfixes

A hotfix is an important fix for a version that is already out, without a new installer: only the changed files
(from V0.0.1.9). Installed apps of that version find it on that version's GitHub release by themselves (45 seconds
after start, then every 30 minutes), download and check it, wait until nobody uses the PC (at most 1 hour) and
restart to put it in. Then they show an "Important notice" with what was fixed, and Settings shows the hotfix number.
Use it only for bugs that can't wait for the next version.

1. Fix the bug on the released code (the version's tag plus only the fix). A hotfix can change or add files in
   `engine/`, `app/ui/`, `app/shared/` and `support/`. It can't delete files, and it can't change `app/main`,
   `vendor`, the GPU helper, the images or `package.json`: those need a new version.
2. Run `npm test`. Write the "Important notice" text in a file: what was fixed, simple words, at most 1000 characters.
3. `node scripts\dev.mjs node scripts\make-hotfix.js --number <n> --notes <file> --changed`
   (`--files engine/a.js,support/help.txt` instead of `--changed` picks the files by hand). `--changed` takes every
   hotfixable file that differs from what the installer shipped (`shipped-files-V<version>.json`: build-installer.js
   makes it, release.js keeps it in the release folder). Number 1 is the first hotfix of a version, then 2, 3 and so
   on. A hotfix holds ALL changes since the release, so a PC that missed hotfix 1 gets everything with hotfix 2. It
   signs `hotfix.json` with the update key (like `latest.json`) and checks it.
4. Run the two `gh release upload ... --clobber` commands it prints, in that order: the files first, then
   `hotfix.json` and `hotfix.json.sig` (so an app never sees a list whose files are not there yet). Apps only find a
   hotfix on a **published** release: a draft's files can't be downloaded.

Only hotfixes marked critical are used (`--not-critical` makes one that apps ignore). A hotfix stays only when
FastCompute runs fine with it for 15 seconds. Two engine crashes, a broken window, no start within 5 minutes or two
starts that never get that far (crashes, Task Manager or a power cut; a normal Quit or Windows shutting down does not
count) take it back out on that PC by itself: it is never put in again there, and the notice
says the fix will come with the next update (so put the fix in the next version too). A new version always replaces
the hotfixes of the old one. To test the whole hotfix path on an installed copy (about 3 minutes):
`node scripts\dev.mjs node scripts\hotfix-e2e.js <FastCompute-Setup-V<version>.exe>` (a test hotfix goes in, shows the
notice and stays; a broken one is taken back out). Before uploading a real hotfix, try it the same way:
`... hotfix-e2e.js <FastCompute-Setup-V<version>.exe> --real <the hotfix-out folder>` (the signed hotfix from step 3
goes in on a test copy, every file matches, its notes show and it stays).

## Tamper lock

From V0.0.2.1 the installed app won't open when its files were changed (the owner's rule: "when the app code is
tampered, the app must not open"). How it works (`app/guard`, `scripts/tamper-lock.js`):

- `build-installer.js` lists every file of the build with its size and SHA-256 (not `images\`, `vendor\downloads\`,
  the uninstaller, the setup's icon, `fc-files.txt` and FastCompute.exe itself: they change by themselves) and puts that
  list, the update key and the lock's code
  (`app/guard/guard.js`, `check.js`, `child.js`) into `resources\app.asar`. FastCompute.exe gets the hash of
  app.asar and Electron's fuses: it checks app.asar before it runs it, only starts the app from app.asar, and ignores
  `NODE_OPTIONS` and `--inspect`. (`RunAsNode` stays on for the `fc` command.) The build then runs
  `FastCompute.exe --fc-self-test=<file>` on the staged app and stops if a single file is off.
- In the app, every file Node loads (main process, engine, local test hub) must match the list, files from outside the
  app can't be loaded, every file a window gets (`fc://`) is checked first, the preloads and the GPU and relay windows
  are checked at the start, and 20 seconds after every start (then every 6 hours) every file is checked again in the
  background, with no extra files in the program code or in Tor/QEMU. `--remote-debugging-port`, `--inspect`,
  `--js-flags` and similar switches are refused.
- Anything wrong: "FastCompute can't open", with the download link, and the app closes (exit code 86). Why is in
  `%LOCALAPPDATA%\FastCompute\logs\tamper-lock.log`.
- Hotfixes still work: the engine keeps the signed `hotfix.json` and its signature with the download, the start keeps
  them in `hotfix\signed\<n>` while the hotfix is in use, and the lock accepts a changed file only if a list signed
  with the update key (the key inside app.asar, not one from `config.json`) names exactly those bytes.
- The two build-only tools (@electron/asar, resedit) are pinned in `scripts/build-tools/package-lock.json` and
  installed into `%LOCALAPPDATA%\FastCompute\build-tools` by the build itself.
- Test it on an installed copy (about 5 minutes): `node scripts\dev.mjs node scripts\hotfix-e2e.js
  <FastCompute-Setup-V<version>.exe> --tamper` (changed engine, main, window and preload files, an extra file, a
  changed app.asar and a debugging switch are all refused; NODE_OPTIONS code never runs; put back, it opens again).
  The normal `hotfix-e2e.js` run checks that signed hotfixes still go in.
- Its limits: it stops people who change the app's files. It can't stop someone who patches FastCompute.exe itself,
  runs the engine with their own Node, or talks to the hub directly, so the hub must never trust what an app says.
  Keep `release-keys` safe: whoever has the update key can sign hotfixes the lock accepts.

## One-time setup: the hub secret

1. Supabase: open the project, press **Connect** (top of the page), choose **Session pooler** and copy the URI
   (`postgresql://postgres.<project>:[YOUR-PASSWORD]@aws-0-<region>.pooler.supabase.com:5432/postgres`). Put the
   database password in place of `[YOUR-PASSWORD]`.
2. GitHub: the repository's **Settings > Secrets and variables > Actions > New repository secret**. Name:
   `SUPABASE_DB_URL`, value: that URI.
3. Optional: `SUPABASE_TEST_DB_URL` with the URI of a second (test) Supabase project. The workflow tries the change
   there first.

If the workflow fails, the live hub is unchanged (`setup.sql` is one transaction). Fix the problem, then use
**Run workflow** on the Actions tab (choose the release tag under "Use workflow from").

## Back up the keys

`%LOCALAPPDATA%\FastCompute\release-keys` holds the update key (`update-signing-private.pem` signs `latest.json`;
the app only accepts updates signed with it), the Android key and its `android-signing.properties`, and
`windows-signing.json`. **Back up this folder** (for example on an encrypted USB drive) and never commit or share it.
If you lose the update key or the Android key, every user has to reinstall FastCompute by hand.

**Give the update key a passphrase** (once): any program on this PC that can read files (even one running with low
rights, like a mini-PC's QEMU if someone broke out of it) could otherwise sign hotfixes that every app accepts.

```
node scripts\dev.mjs node scripts\protect-signing-key.js
```

It asks for a new passphrase twice (at least 12 characters, for example 4 random words; typing is not shown), checks
the protected key is the same key, keeps the old file as `update-signing-private.unprotected-backup-<time>.pem` and
replaces `update-signing-private.pem` with the protected one. Then: put the backup and the passphrase (written down) in
your offline backup and delete the backup file from this PC. From then on `release.js` and `make-hotfix.js` ask for the
passphrase (or read it from the `FASTCOMPUTE_SIGNING_PASSPHRASE` environment variable). If you forget the passphrase,
use the backup. Note: `hotfix-e2e.js` and `update-e2e.js` still read the key without a passphrase; they need
`loadSigningKey` from `scripts\signing-key.js` before they work with the protected key.

## Windows code signing

Without it, Windows SmartScreen warns people when they open the installer. You need a code-signing certificate.
For an individual in India, a normal OV code-signing certificate works, for example from Certum, SSL.com or
Sectigo. Put its details in `release-keys\windows-signing.json`:

- Certificate installed in Windows (most new ones come on a USB token or a cloud service with its own app):
  `{ "mode": "store", "thumbprint": "<thumbprint>", "timestampUrl": "http://timestamp.digicert.com" }`
- A `.pfx` file: `{ "mode": "pfx", "pfxFile": "C:\\keys\\codesign.pfx", "passwordEnv": "FC_SIGN_PASSWORD",
  "timestampUrl": "http://timestamp.digicert.com" }`, and set `FC_SIGN_PASSWORD` before building.

Check it with `node scripts\dev.mjs node scripts\sign-windows.js --status` (and `--self-test` to test signing with a
throwaway certificate). `build-installer.js` then signs `FastCompute.exe`, Setup and the uninstaller by itself.

## Android

`android/release.json` is the single source for the phone's version, code, hub compatibility and phone release notes.
Android **0.2.0** came out with **V0.0.2.1** and Android **0.3.0** with **V0.0.3.0**.
Use the last published archive, not a draft, for the comparison. The phone's `hubVersion` is its compatibility header, not the hub's
minimum. Do not raise `min_app` past it on a PC patch: the same gate protects signed-in requests and signed-out
checks. Check the hub's separate eligibility rules for phone features before moving `active_min_app`.

- **New APK:** set the phone version (`a.b.c`), code (`a*1000000 + b*10000 + c*100`, increasing), `hubVersion`
  (the designated four-part PC release) and notes. Run `.\gradlew.bat testDebugUnitTest assembleRelease` in `android`
  with the normal release signer. In this OneDrive checkout, the APK folder is
  `%LOCALAPPDATA%\FastCompute\android-build\app\outputs\apk\release`. From the repository root, for the first migration:
  ```
  node scripts\dev.mjs node scripts\release.js --apk "<APK folder>\FastCompute-V0.3.0.apk" --android-from "<previous published PC release folder>"
  ```
  The previous folder must contain its `latest.json`, `latest.json.sig` and APK. The packer checks the signed
  manifest and bytes, a higher code, the same APK signer, actual package/version/hub metadata, and that this is the
  non-debug GitHub build, not a store APK. New APKs need Android SDK build-tools (`aapt2` and `apksigner`).
- **PC-only patch:** run the usual `release.js` command with **no `--apk`**. No Gradle, APK signing key or store
  upload is needed. By default it reads the three archived files from `%LOCALAPPDATA%\FastCompute\release\V<hubVersion>`.
  If that folder is missing, restore the three published assets there or pass `--android-from "<restored folder>"`.
  Packaging stops on missing files, an invalid signature, changed bytes/metadata or an incompatible hub minimum.
- **Publish all the listed assets, including the unchanged APK on patches.** Older phones construct the download
  URL from the latest PC tag; a link to an earlier release would break those installs. The filename, size, hash,
  phone notes and APK code stay the same. The signed manifest's top-level version/notes are still for Windows;
  `android.version`, `android.versionCode`, `android.hubVersion` and `android.notes` are for the phone.
  Pre-0.2.0 clients may label that one-time upgrade with the PC tag until 0.2.0 is installed.

Phones with the old debug test app must uninstall it once before installing the release APK (it was signed with a
different key, so Android refuses to update it).
