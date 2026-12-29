AdMob server-side verification (SSV) for FastCompute
=====================================================

What it does
------------
After someone watches a rewarded ad in the phone app, Google's AdMob servers call this function. The
function checks Google's signature, our rewarded unit and our reward (50 "credits"). It accepts
`8055587869` (current) and `3943036744` (older Android installs), either as a number or as a full ID
under `ca-app-pub-5413014537901773/`. The AdMob app ID is not an ad unit. Google signs the
callbacks of every app, so without this check anyone could point their own ad unit here. Wrong ones get
HTTP 400 and pay nothing. If you change the ad unit or its reward in AdMob, change AD_UNITS / REWARD at
the top of ssv.mjs too (and deploy again), or nobody gets paid.
Then the hub (ssv_ad_reward in supabase/setup.sql) pays 50 credits, once per ad, using the same rules as
the app's own claims:
  - 5 minutes between ads;
  - at most 48 paid ads in 24 hours per account, and 96 per internet address (hub v15);
  - "Still here?" after 3 hours of ads without a break, or after 25 ads in a row as steady as a script;
  - bot/auto-clicker strikes.
(Old apps before V0.0.2.0 had "at most 35 ads in 3 hours" instead of the 24-hour limits.)
Nobody can fake a reward by calling the hub directly, because the payment comes from Google.

Until you turn SSV on, the app's own claim (claim_ad_reward) pays as before, and the safety rules still
apply. Google's TEST ad units (the ones debug builds use) cannot call this function. SSV needs your own
AdMob account and ad unit.

Set it up (about 15 minutes, once)
----------------------------------
1. In AdMob, confirm the rewarded unit `8055587869` belongs to app `ca-app-pub-5413014537901773~7181132074`
   and awards 50 "credits". Keep the previous unit and its callback active for older installs.
2. Deploy the updated function **before** distributing the new APK (needs Node.js; you log in to Supabase once):
     npx supabase login
     npx supabase functions deploy admob-ssv --no-verify-jwt --project-ref sdnypykulblmaeqqhjkp
   --no-verify-jwt is needed because Google does not send a Supabase login. The function checks Google's
   signature instead. Supabase gives the function SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY by itself.
   If you use the new secret keys instead: npx supabase secrets set FASTCOMPUTE_SERVICE_KEY=sb_secret_...
3. In AdMob, open the new rewarded unit, then "Server-side verification". Set the callback URL to:
     https://sdnypykulblmaeqqhjkp.supabase.co/functions/v1/admob-ssv
   Press "Verify URL", "Use verified URL" and Save. The console test has no FastCompute user; it does
   not confirm a payout. Do not toggle the hub's existing SSV setting just to change units.
4. When everyone has the app version that sends its user id to AdMob (V0.0.1.4 or newer), turn on
   "only Google pays" in the Supabase SQL Editor:
     update hub_meta set ads_ssv = true;
   Older apps then still show ads, but only Google's verified callbacks pay.
   To undo: update hub_meta set ads_ssv = false;

Check it
--------
- Supabase Dashboard > Edge Functions > admob-ssv > Logs: refused calls say "bad signature".
- SQL Editor: select * from ad_ssv_rewards order by created_at desc limit 20;
- Strikes: select * from admin_ad_strikes(30);

Files
-----
- ssv.mjs: all the logic (works in Deno and Node). Tests: tests/admob-ssv.test.js.
- index.ts: the Supabase Edge Function entry point.
