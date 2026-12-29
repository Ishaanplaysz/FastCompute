# FastCompute for Android

A small phone companion for FastCompute (testing build). It shows, in simple words:

- **Market**: "Requests for you" at the top when someone asks to use your computer with Bonus hours:
  who asks, what they want, the time left ("8 min left") and **Yes** / **No** (a badge on the Market tab
  shows how many wait). Then two simple lists. "Sharing now": who shares what (Host #, "CPU + RAM: 8 cores,
  32 GB", "RAM part: 16 GB", "GPU: RTX 4090"...), the price in credits, "Takes Bonus hours" when the host
  takes them, the Trust Score and an online dot; most trusted first, the top 3 marked "Recommended".
  "Renting now": who rents what from whom and for how long ("You are using Host #A7F3", "Renter #9C2B is
  using your computer (Host #4D1E)", "You asked to use Host #B1C2 · waiting for the host to say yes").
  Rows about you are marked "You". It refreshes every 15 seconds while you look at it.
- **History**: three choices at the top. "My rentals": what you rent or share now (also requests waiting
  for a yes) and what finished in the last 7 days, with whom, how long and why it ended ("the host said
  no", "the host stopped sharing (they told you before)"); rentals paid with Bonus hours say "Paid with Bonus hours ·
  0.42 hours used". "Wallet": every change of your credits and Bonus hours in plain words ("Welcome gift
  +200", "Watched an ad +50", "Rented a RAM part -3.2", "Rented a RAM part -0.42 Bonus hours", "Backup
  bonus +0.25 Bonus hours"). "Everyone": all finished rentals of the last 7 days, aliases only.
- **Wallet**: your credits and **Watch an ad · +50 credits** ("you keep all 50, no fee"; then a 5 minute
  wait), and your free **Bonus hours** with a meter ("120 of 500 credits to your next free Bonus hour") and
  one line: "Every 500 credits you earn by sharing = 1 free Bonus hour." One small line at the bottom says
  what hosts get when someone rents.
- **Me**: your Google picture, name (with a **MOD** badge for moderators and the owner), e-mail, credits and Bonus
  hours, your Trust Score (overall and per kind) and why it changed lately ("Stopped sharing with short notice"), what
  you rent now (and requests waiting for a host's yes; when a host gave notice: "Host #A7F3 is leaving at 2:30 PM.
  Your PC moves to another host by itself if one is free. Then that PC's own price counts."; when the next PC costs
  more: "Say yes or no in the Windows app. You pay nothing until you say yes."), what you share and who uses it now,
  **Join our Discord** (the hub's `discord_invite`, or the usual invite) and **Accounts**: every Google account saved
  on this phone. Tap one to switch, **Add another account**, **Remove** one, or **Sign out** (it asks first: "Sign out
  of <name>?").

Money is Platform credits. Bonus hours (called `cash_hours` on the hub) are free hours earned by sharing
(1 per 500 credits earned; ads don't count) and by being a backup host (up to +0.25 for every full hour on
standby while the renter pays credits).
They pay for time (1 Bonus hour = 1 hour of a rental) on hosts that take them; the host says yes
first (within 10 minutes) and earns Trust Score instead of credits. Cash credits are gone (hub v4): the
app still works with an older hub that had them (it skips Cash-credit offers and history rows and never
sends Cash-credit arguments), and with a v4 hub without Bonus hours (it hides them).

**Terms and Privacy**: the first sign-in (and **Add another account**) shows the Terms first: the full text of
`legal/terms.txt` (the same file the PC shows, bundled as `assets/terms.txt`; the version comes from its
`Version ...` line) and three choices, none picked at first, the same as the PC app: "I am 18 or older. I agree to
the Terms and the Privacy Notice.", "I am 13 to 17. My parent or guardian read this with me and agrees for me." or
"I am under 13." "I am under 13" shows "Sorry, FastCompute is only for people who are 13 or older. You can't make an
account yet." and **Agree** stays off (the hub only knows the other two answers). **Agree and
continue** opens Google; right after the sign-in the app calls `accept_terms` (version, `adult` or
`minor_with_parent`, `phone`). A signed-in account that has not agreed to this version (`terms_version` in its
profile) sees the Terms in front of everything, with **Agree** and **Sign out**. Me > **Terms and Privacy** shows
them again at any time. Hubs from before the Terms never ask.

**Blocked or banned**: when the hub answers that this Google account is banned ("... banned from FastCompute ...")
or that this internet connection is blocked ("... blocked on this internet connection ..."), the app shows the hub's
exact words on a screen of their own, with **Sign out** (when signed in) and, for a blocked connection, **Try
again** (those blocks end). Nothing asks the hub again until a button is used.

**Open-source licenses** (Me): every library in the build with its version and license, grouped by license, with
the license text (`assets/licenses/`). The list is made at build time from Gradle's dependency graph and each
library's POM file (task `generate<Variant>LicenseList` in `app/build.gradle.kts`). Google Mobile Ads and Play
services are not open source: they are listed apart, with a link to Google's terms.

**Delete my account** (Me): asks one question first (the account, files and credits are gone for good; a scrambled
code stays, so nobody can take the free gift twice). **Delete my account** then calls the hub's
`delete_my_account()`. Only after its OK does the app forget that account on this phone (`HubClient.deleteMyAccount`)
and sign out; other saved accounts stay. If the hub says no, is offline or doesn't know the function yet, nothing is
deleted and one sentence says why. **Or use our website** opens
https://ishaanplaysz.github.io/FastCompute/delete-account.html (`Updates.DELETE_ACCOUNT`, `docs/delete-account.html`),
or an email on a phone without a web browser. Google Play asks every app with sign-in for a way to delete the account
from inside the app and on the web.

Renting and sharing themselves still happen in the FastCompute app on a PC. The phone app reads the
market and your account, answers Bonus-hours requests and claims ad rewards.

Native Kotlin + Jetpack Compose (Material 3), dark GitHub Primer colors, no emojis.
minSdk 26 (Android 8.0), target/compile SDK 36.

## Build

Needs a JDK 17 or newer (Android Studio's bundled JBR works) and the Android SDK with platform 36.

```powershell
cd android
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
.\gradlew.bat assembleDebug        # the app
.\gradlew.bat testDebugUnitTest    # unit tests (sign-in flow and page, accounts and token refresh, hub data)
```

The SDK location comes from `android/local.properties` (`sdk.dir=...`, not committed; Android Studio
writes it) or the `ANDROID_HOME` environment variable.

When building from OneDrive, Gradle writes its output to
`%LOCALAPPDATA%\FastCompute\android-build` instead of `android\app\build` (OneDrive should not sync
hundreds of MB of build files). The APK is then:

```
%LOCALAPPDATA%\FastCompute\android-build\app\outputs\apk\debug\app-debug.apk
```

Versions: Gradle 8.12.1 (wrapper, checksum pinned), Android Gradle Plugin 8.10.1, Kotlin 2.2.21,
Compose BOM 2025.10.01, Google Mobile Ads 24.7.0, androidx.browser 1.9.0.

Outside OneDrive the output is under `android\app\build`. [release.json](release.json) supplies the phone version
**0.3.0**, `versionCode` **30000**, phone release notes and separate hub compatibility version **0.0.3.0**.
Every hub call, including Help's connection check, sends that four-part compatibility number as
`x-fastcompute-version` and `x-fastcompute-platform: phone`. Notice ranges use that same compatibility number.

### Release build

`.\gradlew.bat assembleRelease` signs the APK with the release key only if
`%LOCALAPPDATA%\FastCompute\release-keys\android-signing.properties` exists (keys `storeFile`,
`storePassword`, `keyAlias`, `keyPassword`; never commit it). Without that file the release APK is
unsigned. Output: `%LOCALAPPDATA%\FastCompute\android-build\app\outputs\apk\release\FastCompute-V<version>.apk`.
Check it with `apksigner verify --print-certs <apk>` (Android SDK build-tools). Debug and release APKs
use different keys, so one cannot update over the other.

Phone updates follow major PC releases. On a PC-only patch, leave `release.json` alone and **do not rebuild or
re-sign the APK**. The release packer verifies and reuses the last signed phone APK under the new PC tag so
people who missed a phone release can still get it. See [the release steps](../RELEASING.md#android).

### Free distribution: phones vs Amazon Fire

- **Android phones — direct GitHub download.** Use the signed `assembleRelease` build above, **without**
  `-Pfastcompute.store`. Once published, open [FastCompute Releases](https://github.com/Ishaanplaysz/FastCompute/releases/latest)
  on the phone, choose the `FastCompute-V<phone version>.apk` asset, not the Windows installer, and open it.
  If Android asks, allow installs for that browser or file manager just for this installation, then turn the
  permission off again. GitHub distribution doesn't require an app-store account or listing fee.
- **Amazon Appstore — Fire devices only, not an Android phone store.** Amazon ended its Android phone
  Appstore in 2025. For a possible free Fire tablet listing, use the [Amazon Developer Console](https://developer.amazon.com/)
  (free registration) and build `.\gradlew.bat :app:assembleRelease "-Pfastcompute.store=amazon"` from `android`.
  This produces `FastCompute-V0.3.0-amazon.apk` under
  `%LOCALAPPDATA%\FastCompute\android-build-amazon\app\outputs\apk\release` in OneDrive checkouts. Amazon,
  not the app, would handle updates. **Fire support is unverified.** Test on the intended Fire OS hardware
  first, especially browser sign-in, consent, rewarded ads and the update link without Google Play services.
  Only after those checks, create a free listing for tested devices, complete Amazon's privacy, ads and
  content disclosures and submit the store APK for review. A store build is not proof of compatibility or approval.

### Store build (Google Play and other stores)

App stores install the updates themselves and do not allow apps that download and install their own
updates. For a store, build with `-Pfastcompute.store=<store>` (a short lowercase name). Google Play
wants an app bundle (`.aab`); other stores (Samsung Galaxy Store, Xiaomi GetApps) take an APK:

```
.\gradlew.bat :app:bundleRelease "-Pfastcompute.store=play"
.\gradlew.bat :app:assembleRelease "-Pfastcompute.store=galaxy"
```

This build has no updater: `BuildConfig.SELF_UPDATE` is false (no `latest.json` check, no "Install now"),
`src/store/AndroidManifest.xml` takes out the `REQUEST_INSTALL_PACKAGES` permission and the file
provider, and "Update now" on the "Please update FastCompute" screen opens the store's page
(`market://details?id=com.fastcompute.app`, or the website if no store app can open it). It uses its
own build folder, `%LOCALAPPDATA%\FastCompute\android-build-<store>`, and makes
`FastCompute-V<version>-<store>.apk` (in `app\outputs\apk\release`) or `app-release.aab` (in
`app\outputs\bundle\release`). When signing is configured it uses the same local release key, package name,
version and ad configuration. Check the permissions with `aapt2 dump permissions <apk>`. A store may re-sign
the app; only builds with compatible signing certificates can update each other in place.

### Updates, notices and help

- At start the app asks the hub (`hub_info`, works signed out). If its compatibility version is older than the hub's
  `min` (or any call says "out of support"), only the "Please update FastCompute" screen is shown.
- View only (hub v15): if the compatibility version is at least `min` but older than `active_min` (or a call is
  refused with hint `too_old_to_rent_share`), everything still works except renting, sharing and ad credits. A
  calm banner at the top of every tab says "This version can't rent, share or earn from ads any more. Update to
  use them again." with an Update button (the checked update, the store page or the release page). Bonus-hours
  requests can't be accepted (Yes is off; No still works, as on the hub), and "Watch an ad" and "Keep going" are
  off (the hub pays nothing for ads from these versions). When the hub lowers `active_min` again, it all comes back.
- The header shows a status light with a word: Working, Offline, or Updating (the hub is being updated).
- Every 6 hours the direct GitHub build downloads `latest.json` and `latest.json.sig` from the GitHub release
  (`Ishaanplaysz/FastCompute`). The signature (ECDSA P-256, SHA-256) must match the public key in
  `data/Updates.kt`, or nothing is offered. The APK is offered only if its versionCode is newer and the
  hub already knows the APK's `android.hubVersion`. The phone shows `android.version` and `android.notes`,
  not a PC patch's version or notes. Older manifests used a shared version and notes. The signed size and
  SHA-256 are checked before handing the APK to Android's installer; installation still needs user approval.
- Known problems: `status/notices.json` on the main branch, checked every hour, shown as plain text
  banners that can be closed.
- Me -> Help: questions and answers from `support/help.txt` (bundled at build time), Report a problem
  (`submit_ticket`), and Email us. Rentals have a Report button (`submit_ticket` with a reason).

### Google sign-in

The phone uses the same Google OAuth client and the same sign-in flow as the desktop app
(`engine/google-auth.js`): the app opens Google in a Chrome Custom Tab with the account chooser, Google
sends the browser back to a one-time address on the phone itself (`http://127.0.0.1:<random port>`),
protected with PKCE, a random state and a nonce. The hub (Supabase) already accepts ID tokens from this
client, so nothing new is needed in Google Cloud.

The client id and secret are read **at build time** from the file named by `googleClientFile` in
`%LOCALAPPDATA%\FastCompute\config.json` (the desktop app's setting) and go only into the generated
`BuildConfig` inside the build folder. They are never written to tracked files. If the file is missing,
the app still builds and the sign-in screen says "Google sign-in is not set up on this build"
(to try that screen on purpose: `.\gradlew.bat assembleDebug '-Pfastcompute.noGoogleClient=true'`;
keep the quotes in PowerShell).

The browser waits while the app finishes signing in, then shows the real result on the same page design
as the PC app: "You're signed in!" with "Welcome, <first name>." and an **Open FastCompute** button
(`fastcompute://signed-in`), or "Sign-in was cancelled" / "Something went wrong". The page has no scripts
and no outside files. The app also switches back by itself. Closing the Google page with Back cancels the
sign-in; it also gives up after 5 minutes. (Debug builds can show the page from the Developer screen:
**Preview the signed-in page**.)

### Several accounts

Every account signed in on the phone is kept (per hub), with its own tokens. Tokens are refreshed one at
a time per account, and the newest refresh token is saved before it is used (Supabase refresh tokens work
only once). The single session of earlier versions is moved in automatically. **Sign out** signs out only
this phone (`/auth/v1/logout?scope=local`, so the PC stays signed in) and removes the account from the
phone (after "Sign out of <name>?", so a stray tap does nothing); other saved accounts are offered as
"Continue as <name>" on the sign-in screen. The phone runs no
rentals, so switching or signing out on it never ends a rental: rentals belong to the PC that started them.

## Install on a phone

The debug APK is signed with the Android debug key, so it can be installed directly:

- **USB**: turn on Developer options and USB debugging on the phone, connect it, then
  `adb install -r app-debug.apk` (adb is in `%LOCALAPPDATA%\Android\Sdk\platform-tools`).
- **Copy the file**: copy the APK to the phone (USB, Drive, e-mail...), open it in the Files app and
  allow "Install unknown apps" for that app when Android asks.

## Ads

**Debug builds** use Google's official **test** ids (app `ca-app-pub-3940256099942544~3347511713`, rewarded
unit `ca-app-pub-3940256099942544/5224354917`), so the ads say "Test Ad" and earn nobody money. The Wallet shows
"Test ads"; use the [local test hub](#testing-with-the-local-test-hub-debug-builds) to watch and claim them.
Test ads are disabled on the production hub. **Release builds** use AdMob app `ca-app-pub-5413014537901773~7181132074` and
rewarded unit `ca-app-pub-5413014537901773/8055587869`. Follow the [SSV and consent rollout steps](../ADMOB.md)
before distributing the APK. Never tap real ads on your
own phone: add it as a test device in AdMob first. Every ad request
asks AdMob for non-personalized ads (`npa=1` through `AdMobAdapter`), as the Terms promise. Accounts that agreed as
"under 18 with a parent" (`age_group` `minor_with_parent`) also get `tagForUnderAgeOfConsent` and the G content
rating. On current hubs, missing age or unaccepted Terms prevent a load. Switching accounts or changing privacy
choices discards ready ads and ignores old load callbacks.

Consent (Google UMP 4.0.0, `ads/ConsentManager.kt`): once the account is known, every app start asks Google's
User Messaging Platform (`requestConsentInfoUpdate`, then `loadAndShowConsentFormIfRequired`), with
`setTagForUnderAgeOfConsent` for under-18 accounts. No ad loads or shows, and `MobileAds.initialize` does not run,
until `canRequestAds()` is true. The first load waits for initialization to finish, then runs on the main thread.
When Google says privacy options are `REQUIRED`, Me shows a "Privacy choices" row (`showPrivacyOptionsForm`).
To test geography in debug: `.\gradlew.bat assembleDebug '-Pfastcompute.consentTest=eea'` (also `us` or `other`;
a real test phone also needs `'-Pfastcompute.consentTestDevice=<hashed id from logcat>'`). Release builds ignore
both. The sample app cannot verify the owner's published consent message, app readiness or live ad serving;
check these in AdMob (see [the setup guide](../ADMOB.md)).

Ad safety (hub v9): before an ad is shown the app asks the hub (`ad_status`) and shows the ad only when it says
`allowed`. The Wallet shows the hub's answer in simple words: a "take a break" hint above the button, "Next ad in
4:59", a daily limit (hub v15: 48 rewards per account and 96 per IP in 24 hours), an orange warning, a red 6-hour pause ("Ads come
back in 5:59:59"), or, for an account blocked for 90 days or for good, the full-screen notice. Timers count from
when the answer arrived (`elapsedRealtime`), and when one ends the app asks the hub again (ads are never assumed to
be allowed). A failed check or missing/conflicting verification settings do not authorize an ad or a client claim.
**Check again** asks for a fresh status, not another payment. **Refresh Wallet** reloads the profile if its
verification setting disagrees with the hub or the account ID needed for SSV is missing. Only known pre-v9
hubs without ad status use the old `next_ad_at` path.

For server-side verification (`ssv: true`) the ad carries the account's hub user ID. After the reward and
dismissal callbacks, the app checks `ad_status` every 3 seconds for about 20 seconds, then refreshes the Wallet.
An increase in `ads_in_window` means the hub recorded an ad on the account, not that this particular view paid.
The app never reports an SSV payout from that count, a cooldown or an increase in the balance. Check Wallet
history for credits. With `ssv: false`, only AdMob's earned-reward callback can trigger `claim_ad_reward`;
offline claims can retry for up to an hour after rechecking eligibility. The Wallet reports credits added only
for a positive reward with `ok: true` and, on current hubs, `status: allowed` and `ssv: false`. A `pending`
reply uses status checks, not another claim.

## Look and feel

One theme (`ui/theme/Theme.kt`): GitHub Primer dark colours, one spacing scale (4 dp steps, 16 dp page sides),
one shape scale (soft 12 dp buttons, 16 dp cards, 20 dp dialogs), one type scale with same-width digits for numbers.
Every text colour was measured against its backgrounds, soft colour washes included (WCAG AA, 4.5:1 or more). Cards
have a thin border that is a little lighter along the top; the main card of a screen (credits, Bonus hours, the
profile, a request) has a soft wash of its colour in one corner; main buttons are gently shaded with a faint light
rim. Each tab has a top bar (a bold title, a "Working / Offline / Updating" chip and a round Refresh button) that stays
put while the list scrolls; lists show grey loading cards first and friendly empty states with a picture in a soft
blue circle and one line; buttons are at least 48 dp high (main ones 52 dp) and show a spinner while they work;
content is at most 640 dp wide and centered on tablets. Pictures are plain line icons drawn for FastCompute
(`res/drawable/ic_*.xml`), the tab icons too.

Motion is short and calm (`Motion` in the theme): a page opened from another one slides in a little from the side
and goes back the same way, tabs cross-fade, the History choice slides to the tapped one, bars and colours change
smoothly, pressed buttons and cards sink in a little, and an answered request fades away. The page on its way out
ignores taps and TalkBack. With Android's **Remove animations** setting (Accessibility) nothing moves
(`LocalReduceMotion`); the screens simply change.
Help > **Check my connection** tests the internet, the hub's address, the hub, Google sign-in and the sign-in
helper on this phone, and says in simple words which part does not work (also offered under a sign-in error).

## The hub

The app talks to the FastCompute hub on Supabase (the same URL and public publishable key as
`engine/defaults.js`): sign-in through Supabase Auth (`/auth/v1/token`, `/auth/v1/logout?scope=local`)
and the database functions through PostgREST (`POST /rest/v1/rpc/<function>`). It uses `ensure_profile`,
`account_overview` (with Bonus-hours `requests` and the hosts' `quit_at`), `market_activity` (with `p_mine`
for "My rentals"), `list_offers` (with `p_share_as` for parts), `list_ledger`, `list_trust_events`,
`answer_rental_request`, `accept_terms` and `claim_ad_reward`.
If the hub does not have a function or argument yet (PostgREST `PGRST202`), the app uses the older call
when there is one, or the screen says "The hub needs an update" and hides that part instead of crashing;
missing fields are hidden too.

## Testing with the local test hub (debug builds)

Debug builds have a **Developer** screen: long-press the **FastCompute** title (sign-in screen) or a
screen title (Market, History, Wallet, Me). There you can switch to the local test hub and use
**Test login** with just a name, so tests do not need a Google account. When you are signed in already,
Test login adds the account and switches to it. Release builds cannot switch hubs, and plain HTTP is only
allowed in debug builds and only to `10.0.2.2` and `127.0.0.1`.

`hub-local/server.js` has a small HTTP API shaped like Supabase for this (`/auth/v1/dev-login`,
`/auth/v1/token`, `/rest/v1/rpc/<fn>`), next to its WebSocket protocol.

For a device-free check from `android` with dependencies already cached, run
`.\gradlew.bat :app:testDebugUnitTest --tests com.fastcompute.app.WalletRewardsTest --offline --no-daemon --max-workers=1 "-Pfastcompute.noGoogleClient=true"`.
This uses a scripted loopback hub and simulated reward callbacks to check the Wallet's actions, timers and
messages. It does not render the screen, request ads or verify live payouts.

```powershell
# 1. Start a local hub with test data (hosts, offers, parts, running and finished rentals, two Bonus-hours
#    requests waiting for "Alice Test", her own waiting and refused Bonus-hours requests, a rental paid with
#    Bonus hours, a host leaving her rental in an hour, a backup bonus, Trust Score changes, and a second
#    account "Ben Test" with its own balance). Keeps the test hosts online.
node scripts\dev.mjs node scripts\android-seed-hub.js --serve --port 8799
# (or seed a hub you started yourself:  node scripts\dev.mjs hub --memory --port 8799 --host 127.0.0.1
#  and then  node scripts\android-seed-hub.js --hub http://127.0.0.1:8799)

# 2. In the app: long-press the title -> Use local test hub (http://10.0.2.2:8799 from the emulator)
#    -> Test login with the name "Alice Test" (and later "Ben Test" to try switching accounts).
```

On a USB phone run `adb reverse tcp:8799 tcp:8799` and use `http://127.0.0.1:8799` as the address.

### Automated end-to-end check

`scripts/android-e2e.js` runs the whole app on an emulator or phone against a seeded in-memory hub and
prints a pass/fail list with screenshots: sign-in screen, Developer screen and Test login, Bonus-hours
requests on Market (time left, badge, **No** then **Yes**, checked on the hub), Market (Sharing now with parts,
"Takes Bonus hours" and Recommended badges, Renting now with "You" rows), History (all three choices,
checked against the hub, including waiting / "the host said no" / "Paid with Bonus hours" rows,
"-0.42 Bonus hours", "Backup bonus +0.25 Bonus hours" and "the host stopped sharing (they told you before)"), Wallet
(balance, Bonus hours and the meter, the "no fee" ad line, the one fee line), a real AdMob **test** ad
(+50 credits, countdown, the hub refusing a second claim, the button coming back after the wait), Me
(picture, credits, Bonus hours, Trust Score and why it changed, rentals with the host's leave time, and
sharing), accounts (add a second one, switch with one tap with name, balance and history following, the
app killed in the background, remove, "Sign out of <name>?" with "Stay signed in", sign out, "Continue
as"), no internet (plain message, comes back by itself), the "You're signed in!"
page, "Add another account" with Back, and the Google sign-in plumbing up to Google's own page (wrong
state refused, a refused code ending on "Something went wrong", Back cancels, the one-time 127.0.0.1
listener closed afterwards), the Terms (before Google sign-in and "Add another account": version, full text,
three age choices with nothing picked, "I am under 13" with its note and Agree off, Cancel; a new account blocked until
it agrees, "I am under 13" there only lets it sign out and sends nothing to the hub, the choice saved on the hub,
reading them again from Me), non-personalized ads, and a small phone (360 x 640 dp) with nothing cut off. It
also checks that no screen shows emojis or the word "Cash", the MOD badge, a dearer backup PC waiting for a yes,
"Join our Discord" opening in the browser, and **Delete my account**: refused for the owner, on an older hub and
without internet, then really done on the test hub for a new account and for one that rents and shares.

```powershell
# an emulator must be running, for example:
#   & "$env:LOCALAPPDATA\Android\Sdk\emulator\emulator.exe" -avd <name> -no-window -no-audio -no-snapshot -gpu swiftshader_indirect -port 5560
node scripts\dev.mjs node scripts\android-e2e.js --apk <app-debug.apk> --out <folder for screenshots> --serial emulator-5560
# optional: --skip-ad --skip-google --skip-offline
# other runs: --tour  every screen on a normal, small (360 x 640 dp) and tablet screen and with big text, plus
#                     layout checks (48 dp buttons, TalkBack labels, no overlapping or cut-off text)
#             --ads   ad safety on the Wallet, "Check my connection", and sign-in staying awake for 60+ s
#             --only-new  Terms update, licenses, bans, version/Help/Report only
#             --account  MOD badge, price question, Discord and "Delete my account" only
#             --audit  the layout checks again on a --tour folder's saved screens (no phone needed)
# text contrast of a --tour folder (WCAG AA, measured on the screenshots):
python scripts\android-contrast.py <tour folder>
```

Logging in to Google itself is not automated (it needs a real account): try that once on a phone.

`scripts/android-ui.js` has small adb/uiautomator helpers for automated checks (the app's controls have
test tags exposed as resource ids, for example `watch_ad`, `seg_credits`, `add_account`):

```powershell
node scripts\android-ui.js dump            # what is on screen
node scripts\android-ui.js tap watch_ad
node scripts\android-ui.js shot screen.png
```

## Privacy

Sessions (access and refresh tokens) are kept in the app's private storage, backups and device-to-device
transfer are turned off (`android:allowBackup="false"` and data extraction rules), and refresh tokens are
replaced every time they rotate. Other people only ever see aliases like Host #A7F3. Profile pictures
are loaded over HTTPS only.
