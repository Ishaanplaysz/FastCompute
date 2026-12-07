# AdMob for FastCompute: setup and staying safe

The phone app pays **50 credits for a rewarded ad** (one every 5 minutes, up to 35 in 3 hours). Right now it uses
**Google's test ads** (`android/app/build.gradle.kts`), so nobody is paid real money yet. This page says how to
switch to real ads and how to keep the AdMob account from being limited or closed.

Facts checked on 7 Dec 2026 against Google's and Amazon's own help pages (see the links). Things Google does not
say clearly are marked *(not sure)*.

## Before you start: 3 important things

1. **You must be 18 or older.** If you are under 18, a parent or guardian signs up with **their own** Google
   account, and the money is paid to them. ([Age requirements](https://support.google.com/admob/answer/2785008))
2. **Only one AdMob account, ever.** A second account gets closed (sometimes both). Your country can't be changed
   later. ([AdMob policies](https://support.google.com/admob/answer/2753860))
3. **An APK from GitHub only gets "limited" ads.** AdMob only fully serves ads to apps listed in a supported store
   (Google Play, Samsung Galaxy Store, Xiaomi, OPPO, vivo, Amazon). Until then it shows few ads, so you earn very
   little. ([App readiness](https://support.google.com/admob/answer/10564477),
   [Link to a store](https://support.google.com/admob/answer/10037806))

## Setup, step by step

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
   address > **Verify URL** > **Use verified URL** > Save. Then turn on SSV in the hub
   (`update hub_meta set ads_ssv = true`). ([SSV help](https://support.google.com/admob/answer/9603226))
5. **Give the two IDs to the app:** they go into the release build (`android/app/build.gradle.kts`). Debug builds
   keep Google's test IDs forever.
6. **Privacy:**
   - FastCompute needs a **privacy policy** that says ads may use cookies and device IDs, with a link to
     [How Google uses data](https://policies.google.com/technologies/partner-sites).
   - Europe, the UK and Switzerland need a consent popup (Google's **UMP**, set up under Privacy & messaging).
     Until it is added, the simplest safe choice is to show **no ads** to people there.
     ([Consent rules](https://support.google.com/admob/answer/13554116))
   - Under-18 accounts: ads must be marked for kids or teens (no personalised ads).
     ([Age treatment](https://support.google.com/admob/answer/6219315))
7. **app-ads.txt:** AdMob looks for it at the **top** of the website in your store listing, so for
   `ishaanplaysz.github.io/FastCompute/` it must be at `https://ishaanplaysz.github.io/app-ads.txt`. That needs a
   second GitHub repo named exactly **`Ishaanplaysz.github.io`** with the `app-ads.txt` line from AdMob in it.
   ([app-ads.txt](https://support.google.com/admob/answer/9363762))
8. **Get into a store** (for full ads). The cheapest real way is **Google Play**: a one-time **US$25** fee, then a
   closed test with **12 testers for 14 days** (new personal accounts), then publish. This also covers Google's
   developer verification that comes for all Android apps in 2027.
   ([Play testing rule](https://support.google.com/googleplay/android-developer/answer/14151465))
   Then in AdMob: Apps > your app > **Add store**, and wait for the review (2-3 days).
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
- Always give the reward when the ad was watched (SSV makes this exact).
- Keep FastCompute's own limits on: one ad every 5 minutes, 35 in 3 hours, and the bot strikes (hub v9).
- Keep Alpha builds on **test ads**. Switch to real ads only for a public release in a store.
- Check AdMob's **Policy center** every week and fix anything it shows quickly.
- Watch for sudden jumps in ad views from one country or one Wi-Fi: it can look like invalid traffic.

**One risk to ask Google about** *(not sure)*: AdMob says rewards must be "non-transferable" (not usable to buy
something that goes to another person). FastCompute credits can be spent renting **other people's** PCs, and the
host earns credits. Before switching to real ads, ask AdMob support if that is OK. A safe fix, if they say no:
credits from ads can only pay the platform part, or are kept as separate "ad credits".
([Rewarded ads policy](https://support.google.com/admob/answer/7313578))

## Amazon Appstore

The Amazon Appstore **for Android phones was shut down on 20 Aug 2025**
([Amazon](https://developer.amazon.com/apps-and-games/blogs/2025/02/upcoming-changes-to-amazon-appstore-for-android-devices-and-coins-program)).
It now only reaches Fire tablets and Fire TV, which have no Google Play services (Google sign-in and AdMob are not
officially supported there). So it would not bring phone users or ad money. **Not worth it now.** Better places
for the phone app: Google Play first, later maybe Samsung Galaxy Store (both count for AdMob).
