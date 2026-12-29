<div align="center">

<a href="https://ishaanplaysz.github.io/FastCompute/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logos/wordmark-dark.png">
    <img src="assets/logos/wordmark-light.png" alt="FastCompute" width="360">
  </picture>
</a>

### Share your computer's spare power. Rent more when you need it.

Use credits to rent a Linux PC, or earn them by sharing your spare CPU, memory, graphics card or storage.<br>
Free to download for Windows and Android.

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
> **Alpha (V0.0.2.0):** FastCompute is an early test version. Things may break, and credits may be reset before
> the official release. We will make the official release once at least **1,000 people** use FastCompute.

> [!WARNING]
> **Safety:** we added as much safety as we could, but FastCompute **cannot promise a 100% safe space** for hosts
> or renters. Only share what you are okay with sharing, and never keep important or secret files on a rented PC.

## How it works

| 1. Sign in | 2. Fill your cart | 3. Build it and use it |
| :-- | :-- | :-- |
| Sign in with Google. Most new accounts get **200 free credits** after they say yes to the Terms. | On the **Rent** page, press **Add to cart** on a PC, a graphics card or storage. | Open **My cart**, press **Assemble** and pick a system. Then open your computer's terminal or desktop. |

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

* The Windows installer is not yet code-signed. Download only from the official release and check the checksum.
  Leave Windows protection and Android Play Protect on. Stop if you see a warning or are unsure.
* If Android says "App not installed", uninstall the old test version first. Then try again.

</details>

## Screenshots

<p align="center">
  <img src="docs/img/pc-rent.webp" width="49%" alt="The Rent page, where every offer has an Add to cart button">
  <img src="docs/img/pc-parts.webp" width="49%" alt="My cart with a PC, a graphics card and storage, the total price and a big Assemble button">
</p>
<p align="center">
  <img src="docs/img/pc-home.webp" width="49%" alt="The FastCompute Home screen with credits and Bonus hours">
  <img src="docs/img/pc-share.webp" width="49%" alt="The Share your PC page with cores, memory, disk space and prices">
</p>
<p align="center"><sub>Screens show sample data.</sub></p>

## What you can do

* **Rent parts:** a PC (cores, memory and disk), a graphics card or storage. Put them in your cart and press
  **Assemble** to build one computer.
* **Pick a system:** Terminal, Alpine Linux, or Ubuntu 26.04 LTS or 26.10 as a Desktop or a Server. You are the
  admin of your rented PC: the user `fc` gets a new password every time.
* **Share your PC:** pick how much to share and your prices, and earn credits when people use it.
* **Credits:** you can get the welcome gift once per Google account and once per PC or phone. Earn more by sharing.
  The phone app also gives 50 credits for each ad that counts.
* **Bonus hours:** free rental hours that you earn by sharing.
* **Backup PC:** another PC keeps a locked copy of your `~/data` folder, made about every 10 minutes. If your host
  leaves, it takes over by itself and you pay its own price. If that costs over 25% more, the app asks you first.
  "Keep my data safe" costs 15% extra on the PC. A move can lose recent work or start with a new disk. Free PCs have no backup.
* **Rented page:** every running rental you are part of: the parts, the time, the price, the backup PC and every move
  to another PC. It never shows what is done inside the PC.
* **A PC with a graphics card (new):** the Ubuntu 26.04 or 26.10 PC you rent can use its owner's real graphics card. Look
  for **With graphics card**. From a friend it is free, from other people you pay for the PC and the card. Owners turn on
  **Graphics card** in the CPU and RAM box on the Share page and pick one friend or everyone. Everyone is risky: read
  [SECURITY.md](SECURITY.md#your-graphics-card-in-a-friends-pc) first. A card you rent by itself only runs short jobs. We
  tested this on one PC so far, with Windows 11 Enterprise and Intel Arc graphics, and not yet between two PCs.
* **Hide my IP:** off at first. A direct connection can show your internet address (IP) to the other PC. Turn this
  on before you rent or share to use Tor or a private relay. The hub can still see the address you use to reach it.
* **My safe files:** upload files to storage you rent. Delete one file, a few or all of them.
* **Phone app:** your wallet, ads for credits, and who shares and rents right now.
* **Delete my account:** at the bottom of **Settings** on the PC, or in **Me** on the phone. Your account, files and
  credits are then gone for good. A scrambled code stays, so nobody can take the free gift twice.

## Help and ideas

* **How do I...?** In the app press **Help**. It answers the most common questions.
* **Chat and free credit giveaways:** press **Join our Discord** on Home
* **Questions and ideas** (you can vote for ideas): [Discussions](https://github.com/Ishaanplaysz/FastCompute/discussions)
* **Something is broken:** [report a problem](https://github.com/Ishaanplaysz/FastCompute/issues/new/choose), or in
  the app press **Help**, then **Report a problem**
* **Private things** (your account, a ban, a security problem): Support.FastCompute@gmail.com
  (see [SECURITY.md](SECURITY.md) and [SUPPORT.md](SUPPORT.md))

## Layers of protection

1. **Hide my IP** (Private mode, off at first) uses Tor or a private relay. Then the other PC can't see your IP.
2. An encrypted tunnel between the two apps, with a quantum-safe key exchange.
3. The rented PC is a separate virtual computer. It can't reach the host's files, home network or internet:
   its internet comes from the renter's own PC.
4. Its private disk is encrypted, and the key stays on the renter's PC.

**Honest limits:** a very determined host could still look into the memory of a running rented PC, and files
outside `~/data` on it are not encrypted. Don't put secrets on a computer you don't trust.

## For developers

How FastCompute works inside, how to build it and how to test it: [DEVELOPERS.md](DEVELOPERS.md).
How to make a release: [RELEASING.md](RELEASING.md).

## Licenses

The free software inside FastCompute (Electron, QEMU, Tor, Alpine Linux, Ubuntu and more) keeps its own licenses.
The app lists them all on its **Licenses** page (in Settings).
