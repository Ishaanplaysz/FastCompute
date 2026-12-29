# Security

## Please read first

FastCompute is an **Alpha** (an early test version). We built in as much safety as we could:

1. Tor onion routing hides the IP addresses of hosts and renters
2. an encrypted, authenticated tunnel between the two apps
3. SSH inside the tunnel for the mini-PC
4. the mini-PC itself, a separate virtual computer whose only way out is a filtered pipe to the renter's PC
5. an encrypted private disk inside the mini-PC (the key stays on the renter's PC)
6. rules against cheating, bots and illegal use, with bans

But **FastCompute can not guarantee a completely safe workspace**, for hosts or for renters. No app can. For
example, a very determined host could still look at the memory of a running mini-PC (home PCs can't stop that).
Use FastCompute at your own risk: only share what you are okay with sharing, don't share a work or school PC, and
never keep important or secret files on a rented PC. See also the Terms (`legal/terms.txt`).

## Your graphics card in a friend's PC

From V0.0.3.0 the Ubuntu PC that someone rents from you can use your real graphics card. It is off until you turn on
**Graphics card** in the CPU and RAM box and answer Windows' question with Yes. You pick who: one friend (free of
charge) or everyone (they pay). It is riskier than an ordinary rented PC, so pick only someone you trust.

**Everyone** is the riskiest choice, because you don't know these people. Don't use it on a PC with important things:

* The card's driver works deep inside Windows. A very skilled bad person could use a mistake in it to get into your real
  PC and your files.
* They can freeze your screen or make your PC restart.
* We can't check that the card forgets everything before the next person.
* Your PC can get slow, and all its graphics cards are lent, not just one.

FastCompute lowers this risk, but can't remove it. A stranger only gets the card if your PC has Windows 11 22H2 or newer
with its newest updates, memory integrity, Windows' block list for bad drivers and a graphics driver that is at most a
year old. Their PC starts without its serial port. If it makes the card hang, it ends, and that person doesn't get your
card for 7 days. One part can't be closed: Windows needs the commands that only the card's maker knows.

The rest counts for a friend's and for a stranger's PC:

* **What the helper may do.** This installs a small Windows service, `FastComputeGpu-` and your Windows ID, in
  `C:\Program Files\FastCompute GPU\`. It starts with Windows and has the highest rights on your PC (LocalSystem),
  because Windows wants administrator rights for starting such a PC. It knows only a few orders: start a PC, stop it,
  end it and tell how it is doing. It opens the PC's disks with your own rights, and only inside FastCompute's folder.
* **Who can talk to it.** Only programs of your own Windows account on this PC, one at a time. The network and other
  accounts can't. It can't tell FastCompute from another program of yours: such a program could use it to start a
  virtual PC of its own.
* **What the friend's PC can reach.** Its own disks, all graphics cards that Windows can share, and the folders of the
  graphics driver, which it can only read. It has no network card: its internet comes from the friend's own PC. It
  isn't given your other files, your screen or your keyboard.
* **How the helper is checked.** Before Windows asks you, the app compares the helper with the list of files of this
  version. After your Yes, Windows' own PowerShell (the name in the Windows question) checks it again and starts a copy
  from a folder that only administrators can change. The service runs from such a folder too. If you press No, nothing
  changes.

Known limits:

* The graphics driver works for Windows and for the friend's PC at the same time. We know of no way out of the PC
  through it, but we can't prove that there is none. For its own Windows Sandbox, Microsoft warns that a shared
  graphics card [can increase the attack surface](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file).
* A program in the friend's PC can make your graphics card hang. If that goes on, Windows crashes with a blue screen and
  unsaved work is lost. This happened on our test PC. The helper ends the friend's PC after about three hangs within a
  minute. That makes a crash less likely, but it can't rule it out.
* Nothing limits how much of the card the friend's PC uses. You can't lend only one of several cards.
* Uninstalling asks for one more Yes to remove the service. With No, or in a silent uninstall, the service stays. The two
  Windows features that this turned on (`HypervisorPlatform` and `VirtualMachinePlatform`) always stay on.
* Tested on one PC only: Windows 11 Enterprise with Intel Arc graphics. Windows Home and Pro, NVIDIA and AMD are not
  tested. A rental by a stranger between two real PCs is not tested either.

## Found a security problem?

Please **do not** write it on the Issues or Discussions pages (everyone can read them). Email
**Support.FastCompute@gmail.com** with:

* what the problem is and how to make it happen
* which version (V0.0.1.7, for example) and which app (PC or phone)

We will answer as soon as we can and fix real problems in the next version. Please give us time to fix it before
you tell other people about it.

## Supported versions

Only the newest version gets fixes. The apps tell you when an update is ready, and versions that are too old stop
working ("out of support") until you update.
