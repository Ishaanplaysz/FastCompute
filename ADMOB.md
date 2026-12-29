# AdMob for FastCompute: setup and staying safe

The phone app pays **50 credits for a rewarded ad** (with a wait between ads and a daily limit: the exact numbers are
in the `_ad_*` functions in `supabase/setup.sql`). The Android
**release** build now targets AdMob app `ca-app-pub-5413014537901773~7181132074` and rewarded unit
`ca-app-pub-5413014537901773/8055587869`. **Debug** builds keep **Google's test ads** (`android/app/build.gradle.kts`).
This page says how the setup works and how to keep the AdMob account from being limited or closed.

**Before distributing the updated APK:** deploy the [SSV function](supabase/functions/admob-ssv/README.md)
with both unit numbers allowed. Verify and save its callback on `8055587869` with reward **50 credits** and
check the published privacy message for the new app ID. Keep `3943036744` and its callback active while
supported older installs still use it. The publisher is unchanged, so the seller line in `app-ads.txt` stays the same.
Changing these IDs requires an Android update, not a desktop file hotfix.

Facts checked on 7 and 8 Dec 2026 against Google's, Xiaomi's, Samsung's and Amazon's own help pages (see the links). Things
they do not say clearly are marked *(not sure)*.

## Before you start: 3 important things

1. **You must be 18 or older.** If you are under 18, a parent or guardian signs up with **their own** Google
   account, and the money is paid to them. ([Age requirements](https://support.google.com/admob/answer/2785008))
2. **Only one AdMob account, ever.** A second account gets closed (sometimes both). Your country can't be changed
   later. ([AdMob policies](https://support.google.com/admob/answer/2753860))
3. **An APK from GitHub only gets "limited" ads.** AdMob only fully serves ads to apps listed in a supported store
   (Google Play, Amazon, Samsung Galaxy Store, Xiaomi GetApps, OPPO, vivo). Until then it shows few ads, so you
   earn very little. For no-fee distribution options see [Android](android/README.md#free-distribution-phones-vs-amazon-fire).
   ([Supported stores](https://support.google.com/admob/answer/9989980),
   [App readiness](https://support.google.com/admob/answer/10564477),
   [Link to a store](https://support.google.com/admob/answer/10037806))

## Setup, step by step

The IDs are configured in the release build. Verify the app and rewarded unit in the owner's console separately;
an ID match alone does not confirm ownership, consent, server-side verification or live ad serving.
For **FastCompute**, check the **existing Android entry** for `com.fastcompute.app`, its store link, app readiness
and Policy center first. A failed load or no fill is not a reason to register the same app again. Steps 1-3 are
for first-time setup only.

1. **Sign up** at [admob.google.com](https://admob.google.com) with the account that will own it (see above).
   Verify the phone number. Payment details: choose **Individual**, write your name **exactly** as at the bank, and
   an address that gets post (Google mails a PIN).
2. **Add the app:** Apps > Add app > Android > "Is the app listed on a supported app store?" > **No** > name
   `FastCompute`. Copy the **App ID** (`ca-app-pub-...~...`).
3. **Make the ad unit:** in the app, Ad units > Add > **Rewarded**. Reward amount **50**, reward item **credits**.
   Copy the **ad unit ID** (`ca-app-pub-.../...`).
4. **Server-side verification (SSV)**, so only views Google confirms pay credits:
   deploy `supabase/functions/admob-ssv` (see its README; JWT checking **off**, the function checks Google's
   signature itself), then in the ad unit: Advanced settings > Server-side verification > enter the function's
   address > **Verify URL** > **Use verified URL** > Save. The owner should verify the callback and rewarded unit
   before enabling SSV on the hub. Check that `ad_status.ssv` agrees with that setup; the app does not switch
   to client claims when verification settings are missing. ([SSV help](https://support.google.com/admob/answer/9603226))
5. **Check the two IDs** in `android/app/build.gradle.kts`: the release `admobAppId` (with `~`) goes in
   `com.google.android.gms.ads.APPLICATION_ID`; `ADMOB_REWARDED_UNIT_ID` (with `/`) is for `RewardedAd.load`.
   Only if the owner confirms a different registration is needed, update the release pair together and recheck
   its privacy message and the unit accepted by the SSV service. This does not require changing the Android
   package, signing key or Google's debug test IDs.
6. **Privacy:**
   - The privacy policy is https://ishaanplaysz.github.io/FastCompute/privacy.html (`docs/privacy.html`). It says
     ads may use the advertising ID and cookies, and links to
     [How Google uses data](https://policies.google.com/technologies/partner-sites).
   - Europe, the UK and Switzerland need a consent popup: Google's **UMP** (User Messaging Platform).
     ([Consent rules](https://support.google.com/admob/answer/13554116))
     - **In the app (done):** `android/app/src/main/java/com/fastcompute/app/ads/ConsentManager.kt` asks Google at
       every app start (once the account is known) and shows Google's form when needed. **No ad loads or shows, and
       the ad SDK does not start, until Google says `canRequestAds()`.** When Google says people must be able to
       change their answer, the Me screen shows a **Privacy choices** row (it opens Google's form again).
       Under-18 accounts are tagged "under the age of consent" in this question too (they get no form).
     - **In AdMob (you must do this, about 10 minutes), or the form never shows:**
       1. Sign in at [admob.google.com](https://admob.google.com) > **Privacy & messaging**.
       2. On the **European regulations** card click **Create** (or **Manage** > **Create message**).
       3. **Select apps** > tick **FastCompute** > **Confirm**.
       4. Languages: default **English** (add more only if the app is in those languages).
       5. User choices: turn **"Do not consent" ON** (one click to say no is the fairest; the UK asks for it).
          You may also turn on **Close (do not consent)**.
       6. Targeting: **Countries subject to GDPR (EEA, UK, and Switzerland)**.
       7. Message name: `FastCompute GDPR`.
       8. Privacy policy URL: `https://ishaanplaysz.github.io/FastCompute/privacy.html`.
       9. Click **Publish** (not Save draft). Leave the ad partners on the default "commonly used" list.
       ([Create the message](https://support.google.com/admob/answer/10113207))
     - **Test the integration** with the local test hub and a debug build using Google's sample IDs:
       `.\gradlew.bat assembleDebug -P"fastcompute.consentTest=eea"`. A real test phone also needs
       `-P"fastcompute.consentTestDevice=<the hashed id that logcat prints>"`. Release builds ignore these.
       Debug geography does not select the owner's app or prove its message is published. Verify that separately
       in **Privacy & messaging** for the release app.
   - Under-18 accounts: ads are marked for kids or teens (tag for under the age of consent, rating G, no
     personalised ads: `RewardedAds.kt`). ([Age treatment](https://support.google.com/admob/answer/6219315))
   - The Terms (`legal/terms.txt`, version 0.1.7) say FastCompute is for **13 and older** (13 to 17 with a parent's
     OK) and describe the ads truthfully: real Google AdMob ads, you choose to watch, consent form in some countries.
7. **app-ads.txt is published.** [The live file](https://ishaanplaysz.github.io/app-ads.txt) returned HTTP 200
   on 17 Dec 2026 with the seller line below. It belongs at the root of `Ishaanplaysz.github.io`, **not** under
   `FastCompute/`.

   ```
   google.com, pub-5413014537901773, DIRECT, f08c47fec0942fa0
   ```

   Publication is not AdMob authorization. If listing on Google Play, set the developer website in the store
   listing to `https://ishaanplaysz.github.io`. Then use **AdMob > Apps > app-ads.txt > Check for updates** and
   check for **Authorized** after Google crawls it. See [Google's setup guide](https://support.google.com/admob/answer/9363762)
   and [other stores](https://support.google.com/admob/answer/14538460).
8. **Get into a store** (for full ads).
   - **Optional: Google Play**, with a **parent's personal** developer account (the owner must be 18+): a one-time
     **US$25** fee and an ID check, then a closed test with **12 testers for 14 days** (new personal accounts), then
     publish. Upload the **store build** as an app bundle (`-Pfastcompute.store=play`, see `android/README.md`):
     stores don't allow apps that update themselves. Play also needs the Data safety form, with the account
     deletion page https://ishaanplaysz.github.io/FastCompute/delete-account.html (in the app, Me > Delete my
     account deletes it right there and also links to this page). When the app is live: AdMob > Apps >
     View all apps > FastCompute > App settings > **Add app store details** > Google Play > find FastCompute >
     Add. AdMob then reviews the app (a few days).
     This also covers Google's developer verification that comes for all Android apps in 2027.
     ([Play testing rule](https://support.google.com/googleplay/android-developer/answer/14151465),
     [Link to a store](https://support.google.com/admob/answer/10037806))
   - **Free extra: Samsung Galaxy Store** (seller.samsungapps.com): a parent signs up as a **private seller** and
     asks for **commercial seller** status (needed even for free apps; the name must match their ID and their bank
     or PayPal account). The same store build works. AdMob: Add app store details > Samsung Galaxy Store.
   - **Xiaomi GetApps: not possible for now.** Since at least 8 Dec 2026, new developers on
     https://global.developer.mi.com can only sign up as an **organization with a business licence**: the sign-up
     page has no "Personal" choice any more (its code always picks "company"). Only if a parent has a registered
     business could it be used.
9. **Getting paid:** at US$10 you verify your identity (45 days), then a PIN comes by post (about 3 weeks; enter it
   within 4 months). Google pays around the 21st of the month once you have **US$100**.
   ([Getting paid](https://support.google.com/admob/answer/3001017))

## Don't get banned: the rules

**Never do these:**

- **Never click or watch your own real ads**, and never let friends, family or testers do it on purpose. This is
  the number 1 reason accounts are closed. For testing, use test ads (debug builds) or add your phones as
  **test devices** in AdMob (Settings > Test devices).
- Never ask people to click ads, and never pay or reward anyone for **clicking**. FastCompute only rewards
  **watching** a rewarded ad, which is allowed.
- Never buy installs, views or traffic, and never use bots, auto-clickers, emulator farms or VPN tricks.
- Never open a second AdMob account.
- Never promise real money for ads. Credits must stay credits.
- Never put ads in places where people tap them by mistake.

**Always do these:**

- Before every ad, show what you get ("Watch 1 ad to get 50 credits") and let people say no. The app already
  does this, and the ad can be skipped.
- Check that eligible completed views are credited. With SSV the hub handles payment; the phone cannot
  confirm an individual payment from a balance increase, a cooldown or the account's ad count. Check Wallet
  history and investigate missing rewards on the server rather than issuing a second client claim.
- Keep FastCompute's own limits on: the wait between ads, the daily limit and the bot strikes (the `_ad_*`
  functions in `supabase/setup.sql`).
- Test with debug builds (test ads) or with your phone added as a **test device**, never with real ads.
- Check AdMob's **Policy center** every week and fix anything it shows quickly.
- Watch for sudden jumps in ad views from one country or one Wi-Fi: it can look like invalid traffic.

**One risk to ask Google about** *(not sure)*: AdMob says rewards must be "non-transferable" (not usable to buy
something that goes to another person). FastCompute credits can be spent renting **other people's** PCs, and the
host earns credits. Before switching to real ads, ask AdMob support if that is OK. A safe fix, if they say no:
credits from ads can only pay the platform part, or are kept as separate "ad credits".
([Rewarded ads policy](https://support.google.com/admob/answer/7313578))

**Rewards stay with the person who watched** (what the app does today): the reward goes to the account that
watched the ad (with SSV, AdMob sends that account's hub ID itself), and only that account can spend those
credits, on its own rentals. There is no way to gift, send or move credits to another account, and the Terms
(section 2, "Mobile Ads") say so. Keep it that way: never add credit gifts or transfers while the app has ads.

## Other stores

- **Xiaomi GetApps**: new developers must be an organization with a business licence (step 8). Its developer site
  is https://global.developer.mi.com (the international one; dev.mi.com is for China). AdMob in GetApps apps is
  allowed ([Xiaomi: AdMob](https://global.developer.mi.com/document?doc=appManagement.adMobDisplayIssueGuide)).
  If it ever becomes possible: pick Xiaomi GetApps in AdMob yourself (searching does not find GetApps apps).
- **Samsung Galaxy Store**: also counts for AdMob (step 8). Free, but needs commercial seller status.
- **OPPO and vivo**: also count for AdMob, but their developer sites also ask for company papers. Not now.
- **Amazon Appstore**: the Amazon Appstore **for Android phones was shut down on 20 Aug 2025**
  ([Amazon](https://developer.amazon.com/apps-and-games/blogs/2025/02/upcoming-changes-to-amazon-appstore-for-android-devices-and-coins-program)).
  It now only reaches Fire tablets and Fire TV, which have no Google Play services (Google sign-in and AdMob are not
  officially supported there). **Not worth it now.**
