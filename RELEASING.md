# Releasing FastCompute

## How versions work

- A **PC** version has four numbers, like `0.0.1.4`. Its GitHub tag is `V` + the version: `V0.0.1.4`.
- Android has its own three-number version. Phone **0.2.0** uses APK code **20000** and speaks hub version
  **0.0.2.1**. After this transition, only a new major PC series can introduce a new phone build.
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

## Version numbers

- Numbers may skip (for example V0.0.2.4 straight to V0.0.2.9): the jump tells people several builds were made and bugs
  were fixed on the way. The app, the hub and the Android versionCode only compare numbers, so a gap is fine.
- **The newest two versions rule (owner's decision, 16 Dec 2026):** only the newest two versions can rent and share
  (`hub_meta.active_min_app` = the second-newest version; `hub_info.active_min`). Older versions down to `min_app`
  are view-only: they still open, sign in, show the wallet, ledger and inbox and can update, but `create_rental`,
  turning a share on (`upsert_offer`) and accepting a rental request (`answer_rental_request`) refuse them with hint
  `too_old_to_rent_share` ("This version of FastCompute (V…) can't rent or share any more. Please update to V… to rent
  and share again."). Their running rentals finish normally and their offers leave the lists. Apps from V0.0.2.1 show
  a banner with an Update button; older apps just show that message when they try. `min_app` stays the hard block
  ("out of support"): 0.0.1.7 from V0.0.2.1 on (the first public Alpha). With every new version, raise
  `active_min_app` to the previous one (at V0.0.2.1: `active_min_app` 0.0.2.0).

## Release steps

1. Bump the PC version in `package.json`. Leave `android/release.json` untouched on PC-only patches.
2. Bump the Release block near the end of `supabase/setup.sql`: `latest_app` = the new version, `min_app` = the oldest
   version that should still work (see Version numbers above; and `hub_version` + 1 when the hub changed).
3. Write `release-notes/V<version>.txt`: short lines, simple words.
4. Build the installer: `node scripts\dev.mjs node scripts\build-installer.js`
   (makes `%LOCALAPPDATA%\FastCompute\installer\output\FastCompute-Setup-V<version>.exe`). From V0.0.2.1 it also puts
   in the tamper lock (see [Tamper lock](#tamper-lock)) and stops if the lock's self-test fails.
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
   `vendor`, the images or `package.json`: those need a new version.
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
The first split release is Android **0.2.0** alongside PC **V0.0.2.1**; subsequent new APKs go out at a major
series boundary (for example **V0.0.3.0**). The phone's `hubVersion` is its compatibility header, not the hub's
minimum. Do not raise `min_app` past it on a PC patch: the same gate protects signed-in requests and signed-out
checks. Check the hub's separate eligibility rules for phone features before moving `active_min_app`.

- **New APK:** set the phone version (`a.b.c`), code (`a*1000000 + b*10000 + c*100`, increasing), `hubVersion`
  (the designated four-part PC release) and notes. Run `.\gradlew.bat testDebugUnitTest assembleRelease` in `android`
  with the normal release signer. In this OneDrive checkout, the APK folder is
  `%LOCALAPPDATA%\FastCompute\android-build\app\outputs\apk\release`. From the repository root, for the first migration:
  ```
  node scripts\dev.mjs node scripts\release.js --apk "<APK folder>\FastCompute-V0.2.0.apk" --android-from "<previous published PC release folder>"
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
