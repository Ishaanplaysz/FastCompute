<div align="center">

<a href="https://ishaanplaysz.github.io/FastCompute/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logos/wordmark-dark.png">
    <img src="assets/logos/wordmark-light.png" alt="FastCompute" width="360">
  </picture>
</a>

### Share your computer's spare power. Rent more when you need it.

Like a torrent, but for computer power: rent parts from other people and build your own computer,<br>
or share your PC and earn credits. Free for Windows and Android.

[![Latest release](https://img.shields.io/github/v/release/Ishaanplaysz/FastCompute?label=latest%20release&color=2f81f7)](https://github.com/Ishaanplaysz/FastCompute/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Ishaanplaysz/FastCompute/total?label=downloads&color=2ea043)](https://github.com/Ishaanplaysz/FastCompute/releases)
[![Discussions](https://img.shields.io/github/discussions/Ishaanplaysz/FastCompute?label=discussions&color=8957e5)](https://github.com/Ishaanplaysz/FastCompute/discussions)
[![Alpha](https://img.shields.io/badge/stage-Alpha-f0883e)](#alpha-and-safety)
[![Windows and Android](https://img.shields.io/badge/works%20on-Windows%2010%2F11%20%7C%20Android%208%2B-1f6feb)](#download)

**[Download](#download)** · **[Website](https://ishaanplaysz.github.io/FastCompute/)** · **[Help](#help-and-ideas)** · **[Discussions](https://github.com/Ishaanplaysz/FastCompute/discussions)**

</div>

---

## Alpha and safety

> [!IMPORTANT]
> **Alpha (V0.0.1.7):** FastCompute is an early test version. Things may break, and credits may be reset before
> the official release. We will make the official release once at least **1,000 people** use FastCompute, so
> there are enough hosts and renters for everyone.

> [!WARNING]
> **Safety:** we added as much safety as we could (see [Layers of protection](#layers-of-protection)), but
> FastCompute **cannot promise a 100% safe space** for hosts or renters. Use it at your own risk: only share what
> you are okay with sharing, and never keep important or secret files on a rented PC.

## How it works

| 1. Sign in | 2. Fill your cart | 3. Build it and use it |
| :-- | :-- | :-- |
| Sign in with Google and get **200 free credits**. | On the **Rent** page, press **Add to cart** on a PC, a graphics card or storage. | Open **My cart**, press **Assemble** and pick a system. Then open your computer's terminal or desktop. |

Got a PC that does nothing most of the day? **Share your PC** and earn credits when people rent it.

## Download

| | Download | Needs |
| :-- | :-- | :-- |
| **Windows** | [Installer (.exe)](https://github.com/Ishaanplaysz/FastCompute/releases/latest) | Windows 10 or 11, 64-bit |
| **Android** | [Phone app (.apk)](https://github.com/Ishaanplaysz/FastCompute/releases/latest) | Android 8 or newer |

All versions and their checksums are on the [Releases page](https://github.com/Ishaanplaysz/FastCompute/releases).
Want a short tour first? See [the website](https://ishaanplaysz.github.io/FastCompute/).

<details>
<summary><b>Install tips</b></summary>

* **Windows** may say "Windows protected your PC" (the setup file is not code-signed yet). Click **More info**,
  then **Run anyway**.
* **Android** Play Protect may say it hasn't seen this app. Tap **More details**, then **Install anyway**.
* If Android says "App not installed", uninstall the old test version first. Then try again.

</details>

## Screenshots

<p align="center">
  <img src="docs/img/pc-rent.webp" width="49%" alt="The Rent page, where every offer has an Add to cart button">
  <img src="docs/img/pc-parts.webp" width="49%" alt="My cart with a PC, a graphics card and storage, the total price and a big Assemble button">
</p>
<p align="center">
  <img src="docs/img/pc-home.webp" width="49%" alt="The FastCompute Home screen with credits, Bonus hours and a Trust Score">
  <img src="docs/img/pc-share.webp" width="49%" alt="The Share your PC page with cores, memory, disk space and prices">
</p>
<p align="center"><sub>Screens show sample data.</sub></p>

## What you can do

* **Rent parts.** See what people share and press **Add to cart**:
  * a **PC**: the brain of your computer (cores, memory and disk, all from one PC; the **Add to cart** window starts
    at the most that PC shares, and you get exactly what you pick),
  * a **graphics card** (GPU),
  * **storage**: space for your files, kept on 2 PCs.
* **My cart and Assemble.** Change amounts, remove things and see the price (per hour, and what you pay once).
  Then press **Assemble** to build one computer. Your cart can have one PC, because the brain (CPU) and the
  memory (RAM) of a computer have to be in the same PC. If your computer is a bit small, FastCompute tells you
  first.
* **Pick a system.**
  * **Terminal**: the fastest, just a text window.
  * **Alpine Linux**: the same small Linux, with Python, Git, nano, htop, ffmpeg and zip ready.
  * **Ubuntu Linux**: a full desktop (XFCE) with windows and Firefox, in three versions: **Ubuntu 24.04** (the
    older one, it starts the fastest), **Ubuntu 26.04 LTS** (the newest long-support Ubuntu, with a new dark look:
    dark theme, new icons and the Ubuntu font; updates until 2031) and **Ubuntu 26.10** (the very newest; updates
    until about July 2027). Each needs 2 GB of memory or more. You can pick one on PCs that have it ready (it starts
    in about a minute) and on PCs that are getting it ready right now.

  A window opens and shows your computer's real screen while it starts, with a progress bar and about how long it
  will take. If that PC is still getting Ubuntu ready, the window first shows that, live, every second (how many MB
  are downloaded, how many parts are installed), then Ubuntu starts right there. While you wait you can press
  **Use Alpine instead** (it starts now) or **Cancel** (free). It is free until it is ready: credits only start when
  your computer is on. Then press **Open terminal** or **Open desktop**. **Keep my files** keeps your
  files in your storage, on other people's PCs, even when your computer is off.

  **Your login:** every rented PC has the user `fc` with a new password for every rental (shown in the start window
  when it is ready, and in **My stuff**: **Show** / **Copy**). You are the admin of your rented PC:
  `sudo apt install <app>` (Ubuntu) or `sudo apk add <app>` (Alpine and Terminal) installs apps. The password is made
  on your PC and sent through the private connection, so the host never sees it. You are the admin of that PC only:
  it still can't reach the host's PC, its network or the host's internet (its internet is yours, through the app).
  PCs shared by older FastCompute versions have no password (no `sudo` there).
* **Share your PC.** Let others use your spare cores, memory, disk, graphics card and storage. You pick the
  prices (at most 100 credits each) and earn credits. When the app opens, your PC gets all three Ubuntus ready once,
  in the background, one after the other, the newest ones first (about 3 GB of downloads in total, some minutes
  each). The Share page shows a live bar for each.
* **Credits.** Everyone gets **200 free credits**. Earn more by sharing, or watch an ad in the phone app for 50
  credits. Storage is paid once per GB, not every day.
* **IDs instead of names.** Other people see an ID like **Host #30BB**, not your name. You can show a username
  instead, but never your real name.
* **Phone app.** See who shares and rents right now, your history and your wallet, and watch ads for credits.

## Help and ideas

* **How do I...?** In the app press **Help**. It answers the most common questions.
* **Questions and ideas** (you can vote for ideas): [Discussions](https://github.com/Ishaanplaysz/FastCompute/discussions)
* **Something is broken:** [report a problem](https://github.com/Ishaanplaysz/FastCompute/issues/new/choose), or in
  the app press **Help**, then **Report a problem**
* **Private things** (your account, a ban, a security problem): Support.FastCompute@gmail.com
  (see [SECURITY.md](SECURITY.md) and [SUPPORT.md](SUPPORT.md))

## Layers of protection

1. Tor onion routing (hides IP addresses)
2. Encrypted, authenticated tunnel between the two apps
3. SSH inside the tunnel for the mini-PC
4. The mini-PC itself (a separate virtual computer whose only way out is a filtered pipe to the renter's PC)
5. Encrypted private disk and encrypted swap inside the mini-PC (key only on the renter's PC)

**Honest limits:** a very determined host could still inspect the memory of a running mini-PC (consumer CPUs
can't prevent that), and files outside `~/data` in the mini-PC aren't encrypted. Don't rent out a work/corporate
PC, and don't put secrets on a computer you don't trust.

## How it works inside

<details>
<summary><b>The technical side: hub, mini-PC, storage, GPU, backups and privacy</b></summary>

```mermaid
flowchart LR
    R["Renter's PC"]
    H["Host's PC<br/>runs the renter's private mini-PC"]
    B["Backup host<br/>keeps a locked copy"]
    HUB[("Hub (Supabase)<br/>credits + who rents what")]
    TOR{{"Tor<br/>hides both IP addresses"}}
    H -- "I share 8 cores, 16 GB, my prices" --> HUB
    R -- "rent it" --> HUB
    B -- "I can be the backup" --> HUB
    R == "encrypted tunnel" ==> TOR
    TOR == "encrypted tunnel" ==> H
    H -. "locked disk copy every 10 min" .-> B
```

* **Hub**: only a bank and a notice board: accounts, credits, offers and rentals. Your files and your work
  never go through it. Billing is by actual usage: the host reports what the mini-PC really used every minute
  and the hub moves the credits (+25% to the backup host when you pick a backup). Storage is the exception: it
  is paid once per GB when you store.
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
* **Private disk**: your files live on a LUKS-encrypted disk inside the mini-PC. The key is made on your PC and
  never leaves it, so the host only ever stores scrambled data.
* **Storage**: files are cut into chunks, encrypted on your PC (AES-256-GCM) and kept on 2 hosts. Hosts only see
  random-looking blobs, never names or contents, and never run them. With **Keep my files**, your computer's
  files stay in your storage while the computer is off; if no storage host is online, they wait on your own PC.
* **GPU**: hosts run built-in WebGPU jobs (a fractal and a speed test for now).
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
* **Privacy (private mode, on by default)**: hosts publish a Tor onion address, renters connect through Tor, so
  neither side sees the other's IP. Every connection is also end-to-end encrypted and both sides prove who they
  are (X25519 + Ed25519, AES-256-GCM). Direct mode is faster but shows IPs.

</details>

<details>
<summary><b>Credits, prices, Trust Score, accounts and rules</b></summary>

Money is **credits**. You get 200 free when you sign up and 50 for each rewarded ad in the phone app
(one ad every 5 minutes, up to 35 in 3 hours). When you rent, the host gets half of what you pay (the platform fee
is 50%). Ads go straight to you, with no fee. (Cash credits were removed in hub v4.)

* **Prices:** hosts pick their own prices. Every price is at most **100 credits** per unit (per core per hour,
  per GB of memory per hour, per GB of disk per day, per GB of internet, per GPU minute and per GB of storage).
  Storage is paid **once** per GB when you store (2 credits per GB at first), not every day.
* **Ad safety (hub v9):** only the hub decides when an ad pays. Watching 35 ads in 3 hours without really using
  FastCompute in the last 7 days (no renting, no spending, PC app not open), or 12 ads in a row with almost exactly
  the same time between them, looks like a bot or auto-clicker. The 1st strike pauses ads for 6 hours, the 2nd
  blocks the account for 90 days, the 3rd for good. A repeat more than 24 hours after a strike ended is forgiven
  once (a warning), and strikes are forgotten 30 days after the last one ended. Credits already given are kept.
  People who use FastCompute may watch 35 ads in 3 hours and then just wait. With AdMob server-side verification
  on (`supabase/functions/admob-ssv`), only Google's signed callbacks pay.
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

</details>

## Build from source

<details>
<summary><b>Run it (development)</b></summary>

```powershell
node scripts\dev.mjs install          # first time: installs dependencies into %LOCALAPPDATA%\FastCompute\dev
"Start FastCompute.cmd"                # or: node scripts\dev.mjs start
node scripts\dev.mjs start --profile=second   # a second copy with its own account (testing)
```

QEMU, Tor and the mini-PC images live in `%LOCALAPPDATA%\FastCompute` (`vendor\`, `images\`). The base image
(`fc-base-v4`) is built on first use (`node scripts\dev.mjs node scripts\build-base-image.js`); the Ubuntu images
(`fc-ubuntu-v3`, `fc-ubuntu2604-v1`, `fc-ubuntu2610-v1`) are made in the background when the app starts.

Optional per-PC settings: `%LOCALAPPDATA%\FastCompute\config.json`

```json
{
  "googleClientFile": "C:\\path\\to\\client_secret_....json",
  "hub": { "mode": "local", "url": "ws://127.0.0.1:8787" }
}
```

Without `hub`, the app uses the public Supabase hub in `engine/defaults.js`. `FASTCOMPUTE_HUB=local` forces the
local test hub (it starts automatically and allows a "Test login" without Google).

**Command line:** `%LOCALAPPDATA%\FastCompute\bin\fc.cmd status` shows your credits and what you rent (the
FastCompute app must be open).

</details>

<details>
<summary><b>Hub setup (Supabase)</b></summary>

1. Create a Supabase project and run `supabase/setup.sql` in the SQL editor. **Run it again after every update**
   (it keeps your data; the app says "The FastCompute hub needs an update" when the hub is older than the app).
   **Hub v4 (Cash credits removed, Cash hours kept):** install the new PC app and phone app first, then run
   `setup.sql`. Older apps stop working with a v4 hub. The update ends rentals paid with Cash credits (reason
   "Cash removed") and deletes Cash-credit balances and history; credits, Cash hours and Trust Scores are kept.
   **Hub v5 (stop sharing with notice, backup Bonus hours):** install the new apps first, then run `setup.sql`
   again. Nothing is lost. ("Cash hours" are now called "Bonus hours"; the database names did not change.)
   **Hub v6 (Terms and rules):** new apps first, then `setup.sql`. Shares of people who have not agreed to the Terms
   take no new renters until they agree in the new app (it shares again by itself); running rentals keep going.
   **Hub v7 + v8 (V0.0.1.4: host promise, ad-farming bans, app versions, Help):** run `setup.sql` FIRST, then
   publish the apps. From now on the hub always goes first: every hub change only adds things, so the app before
   the newest keeps working, and apps only offer an update once the hub says it serves it (`hub_info`). The
   whole file is one transaction, so a run either fully works or changes nothing, and the hub keeps serving
   apps while it runs. Shares whose owner never made the host promise take no new renters until it is made in
   the new app. Admin tools (SQL editor only): `admin_ad_farm_report()`, `admin_ban_account(email, reason)`,
   `admin_unban_account(email)`, `admin_unban_ip(ip)`, and the `support_tickets` table (Help reports).
   `admin_delete_account(email)` deletes an account and all its data when the person asks
   ([docs/delete-account.html](docs/delete-account.html)); banned or blocked accounts stay until the ban ends.
   **Hub v9 (rewarded-ad safety):** run `setup.sql` again; nothing is lost and older apps keep working (they get
   the same fields as before). New admin tools: `admin_ad_strikes(days)`, `admin_clear_ad_strikes(email)`.
   **Hub v10 (V0.0.1.7: price limits, storage paid once, usernames):** run `setup.sql` FIRST, then publish the
   apps. Nothing is lost and the V0.0.1.4 apps keep working; prices above the new limit are lowered to it.
   **Hub v11 (places / "slots"):** a host can split a whole-PC share into 1 to 4 equal places ("People at the same
   time" on the Share page; `upsert_offer(..., p_slots)`, column `offers.slots`). At most that many people rent it at
   once, each with at most an equal part of the cores, memory and disk. `list_offers` adds `slots`, `slots_free` and
   `slot_cap`, and hides PCs whose places are all taken; backup copies don't take a place. Older apps send no
   `p_slots`: new shares are not split (like before) and saved shares keep their places. Run `setup.sql` FIRST.
   **Hub v12 + v13 (V0.0.1.9):** v12 limits hosts before V0.0.1.9 to mini-PCs of at most 15 cores
   (`_host_max_cores`: their QEMU stops while booting with 16 or more) and `list_offers` adds `desktop_state` and
   `desktop_pct` (Ubuntu 24.04 getting ready). v13: `list_offers` adds `desktops` (`{ ubuntu2604, ubuntu2610 }`,
   each with its state and pct, from the device info `ubuntu2604_state` / `ubuntu2604_pct` and `ubuntu2610_state` /
   `ubuntu2610_pct`). Run `setup.sql` FIRST; nothing is lost and older apps keep working.
   AdMob server-side verification (optional, needs your own AdMob ad unit):
   [supabase/functions/admob-ssv/README.md](supabase/functions/admob-ssv/README.md).
   Releases and the GitHub workflow that updates the hub by itself: see [RELEASING.md](RELEASING.md).
2. Authentication → Providers → Google: enable it, paste the Google OAuth client ID and secret.
3. Put the project URL and the publishable (anon) key in `engine/defaults.js`.

</details>

<details>
<summary><b>Installer, updates and code signing (Windows 10 and 11, 64-bit)</b></summary>

```powershell
node scripts\dev.mjs node scripts\build-installer.js     # needs Inno Setup 6
```

Makes `%LOCALAPPDATA%\FastCompute\installer\output\FastCompute-Setup-V<version>.exe`. It contains the app with its
own Electron, Tor, QEMU (x86_64 only) and the mini-PC base image, so a new PC needs nothing else. It installs for
the current user without an admin prompt (`%LOCALAPPDATA%\Programs\FastCompute`), adds Start menu and Desktop
shortcuts and an uninstaller. Sign-in and settings stay in `%LOCALAPPDATA%\FastCompute`. The Google client file
from `config.json` is copied into the build (never into git).

**Updates:** the app checks GitHub (`Ishaanplaysz/FastCompute` releases) at start and every 6 hours. It only
trusts a release whose `latest.json` is signed with the FastCompute update key, checks the installer's size and
SHA-256, asks the person (or waits until nobody uses their PC), then runs the new installer over the old one:
old program files are replaced, sign-in, settings, files and mini-PC images stay. Versions: the newest and the
one before work; older apps get "This version is out of support" and must update. Known problems can be shown
in every app by editing `status/notices.json` on GitHub. Release steps: [RELEASING.md](RELEASING.md).

**Hotfixes:** an important fix for the SAME version, without a new installer (from V0.0.1.9). The app looks for a
signed `hotfix.json` on its own version's GitHub release (`engine/hotfix.js`: 45 seconds after start, then every 30
minutes). It only uses one marked critical, downloads the changed files and checks their size and SHA-256, waits until
nobody uses this PC and this PC uses no rented computer (at most 1 hour), then restarts FastCompute. At the next start,
before anything is loaded, `app/main/hotfix-boot.js` backs up the files it changes and copies the new ones in. The
hotfix is on trial until FastCompute has run fine for a minute; two engine crashes, a broken window, no start within
5 minutes or two starts that never got that far take it back out by itself (and it is never put in again). Afterwards an "Important notice" says what
was fixed (or that it was taken back out), and Settings shows "V0.0.1.9 (hotfix 1)". A hotfix may only change or
add files in `engine/`, `app/ui/`, `app/shared/` and `support/` (never `app/main`, `vendor`, images or
`package.json`), and only works on published releases. Installing the same version again puts its own files back:
the app notices and gets the hotfix again. How to make one: [RELEASING.md](RELEASING.md#hotfixes).

**Code signing:** `scripts/sign-windows.js` signs the app and installer automatically once a code-signing
certificate is set up in `%LOCALAPPDATA%\FastCompute\release-keys\windows-signing.json` (see RELEASING.md).
Until then the setup file is not code-signed, so on other PCs Windows SmartScreen asks first: More info, then
Run anyway.

</details>

<details>
<summary><b>Phone app (Android, testing build)</b></summary>

`android/` is a small companion app: **Market** (Sharing now and Renting now), **History** (my rentals, my credits
and what everyone rented, by ID or username only), **Wallet** (watch a test ad for +50 credits every 5 minutes, up
to 35 in 3 hours) and **Me** (Trust Score, username, accounts: switch, add another account, sign out). Renting and
sharing still happen on a PC. It signs in with the same Google account as the desktop app and talks to the same
hub. While Google sign-in is open in the browser, the app keeps itself awake with a short foreground service
("Signing in to FastCompute" notification): otherwise Android freezes it within about 25 seconds and the browser
can't hand the sign-in back. **Help > Check my connection** tests the internet, the hub, Google sign-in and the
sign-in helper, and says which one does not work.

Android may say Play Protect "hasn't seen this app": that happens to every app installed from outside the Play
Store with a new signing key. It goes away when the app is registered with Google (Android Developer Console:
package `com.fastcompute.app` plus the signing key's SHA-256) or published on Google Play.

```powershell
cd android; $env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'; .\gradlew.bat assembleDebug
adb install -r "$env:LOCALAPPDATA\FastCompute\android-build\app\outputs\apk\debug\app-debug.apk"
```

Debug builds (like the one above) use Google's test ad ids; release builds use the real AdMob ids (see
[`ADMOB.md`](ADMOB.md)). Build, install, the local test hub, the emulator test and the app store build (Google
Play and other stores) are in [`android/README.md`](android/README.md).

</details>

<details>
<summary><b>Tests</b></summary>

```powershell
node scripts\dev.mjs test                                   # unit tests (hub SQL, tunnel, storage, GPU)
node scripts\dev.mjs node scripts\e2e-local.js [--real-vm]  # 2 users: share, rent, terminal, billing, Bonus hours, storage, GPU
node scripts\dev.mjs node scripts\e2e-failover.js [--real-vm]  # backup host takes over with the renter's files
node scripts\dev.mjs node scripts\e2e-notice.js [--real-vm]    # stop sharing with notice: the mini-PC moves by itself
node scripts\dev.mjs node scripts\desktop-smoke.js [--out <folder>]  # REAL Ubuntu desktop PC: renter's internet + a screenshot of its screen
# REAL: a host that never had Ubuntu (fresh FASTCOMPUTE_IMAGES folder) gets it ready while a renter waits and watches
# (live progress every second), switches to Alpine, then gets Ubuntu; 16 cores by default
node scripts\dev.mjs node scripts\ubuntu-wait-smoke.js [--cores 16] [--no-download]
node scripts\dev.mjs node scripts\app-e2e.js [--tor]        # two real app windows clicked by a robot
node scripts\dev.mjs node scripts\vm-smoke.js               # mini-PC checks (unlock, network filter, stats)
node scripts\dev.mjs node scripts\tor-smoke.js              # two Tor instances: onion reachability + speed
node scripts\dev.mjs node scripts\android-e2e.js --apk <apk> --out <folder> --serial <device>  # phone app on an emulator
node scripts\dev.mjs node scripts\update-e2e.js <old setup.exe> <new setup.exe>  # real in-app update (see RELEASING.md)
node scripts\dev.mjs node scripts\hotfix-e2e.js <setup.exe>  # real hotfix on an installed copy: in, notice, kept; a broken one taken back out
```

</details>

<details>
<summary><b>Project layout</b></summary>

| Folder | What |
| --- | --- |
| `app/main` | Electron main process: window, tray, engine process, dialogs, GPU worker |
| `app/ui` | The interface (plain HTML/CSS/JS, `?mock=1` runs it without an engine) |
| `app/shared/contract.js` | Every method and event between the interface and the engine |
| `engine/` | Everything else: accounts, hub sync, sharing, renting, billing |
| `engine/cart.js` | My cart and Assemble |
| `engine/roles` | `host.js` (serve tunnels, run mini-PCs, report usage, backups) and `renter.js` |
| `engine/vm` | QEMU mini-PCs, base image builder, filtering proxy (runs on the renter's PC), guest scripts |
| `engine/net` | Encrypted tunnel, Tor, transport |
| `engine/storage`, `engine/gpu` | Storage chunks, GPU jobs |
| `hub-local` | Local test hub (same SQL as Supabase, in PGlite; WebSocket for the PC app, HTTP for the phone app) |
| `android` | Phone companion app (Kotlin + Jetpack Compose) |
| `supabase/setup.sql` | All credit/rental/backup rules, used by both hubs |
| `supabase/functions/admob-ssv` | Edge Function: AdMob server-side verification of rewarded ads |
| `legal` | Terms and Privacy Notice (`terms.txt`), the rules promise (`rules.txt`) and the host promise (`host.txt`) |
| `support/help.txt` | The Help questions and answers (PC and phone app) |
| `engine/updater.js` | Updates from GitHub releases (signed `latest.json`), What's new, known-problem notices |
| `engine/hotfix.js`, `app/main/hotfix-boot.js` | Hotfixes: download and check (engine), put in / trial / take back out at the start (`app/main/boot.js`) |
| `status/notices.json` | Known problems shown in the apps (edit on GitHub, no app update needed) |
| `scripts/release.js` | Makes a release: checksums, signed `latest.json`, the `gh release create` command |
| `scripts/make-hotfix.js` | Makes a signed hotfix for a released version (see RELEASING.md) |
| `bin/fc.js` | The `fc` command (`fc status`) |
| `docs` | The website (GitHub Pages) |

</details>

## Not done yet

* Real payments
* Phone app: real AdMob ids (then turn on AdMob server-side verification); Google sign-in not yet tried on a
  real phone with the keep-awake fix; registering the app with Google (Play Protect warning)
* Windows code signing needs a code-signing certificate (SmartScreen warns on other PCs until then)
* Faster transfers over Tor for big files (Tor upload speed is the limit)
* Renter-chosen GPU code (only built-in GPU jobs today)

## Licenses

The free software inside FastCompute (Electron, QEMU, Tor, Alpine Linux, Ubuntu and more) keeps its own licenses.
The app lists them all on its **Licenses** page (in Settings).
