-- FastCompute hub database. Works on Supabase (Postgres 15+) and on the local test hub (PGlite).
--
-- Supabase: paste this whole file into the SQL Editor and run it (safe to re-run).
-- Local test hub: hub-local/db.js runs hub-local/shim.sql (fake auth schema and roles) first, then this file.
--
-- Rules:
--  * Money is integer micro-credits (1 credit = 1,000,000 micro).
--  * Clients never write tables directly. Every change goes through the functions below
--    (SECURITY DEFINER), which check auth.uid() and keep credits consistent.
--  * Hosts and renters never learn each other's account. They only see device aliases
--    (e.g. "Host #A7F3"), per-rental renter aliases and device public keys.
--  * The whole file is one transaction: an update either fully happens or changes nothing. App calls that come while
--    it runs wait for it (about 50 s on Supabase from GitHub, see the lock right after "begin").

begin;

-- Updating a hub that apps are using (V0.0.2.0, 12 Dec 2026: the live update died with "deadlock detected").
-- Changing a table needs it to itself for a moment. Every app call reads hub_meta first and then profiles, devices,
-- ...; the update used to take the tables one after another in its own order, and an app call holding hub_meta while
-- waiting for profiles, with the update holding profiles while waiting for hub_meta, waited for each other forever
-- (Postgres then stopped the update). So the update first takes ALL tables in one go, and only when none of them is in
-- use at that moment (nowait): if one is busy, it lets go of everything it got, waits a moment and tries again, so it
-- never holds a table while waiting for another, and no app call can end up waiting for it in a circle. After 90 s of
-- busy tables it waits in line normally (lock_timeout: 60 s more, then it stops without changing anything and can just
-- be run again). App calls that come during the update wait for it (seconds). A brand-new hub has no tables yet.
set local lock_timeout = '60s';
set local statement_timeout = '5min';
do $$
declare
  t text;
  wanted text[] := array['hub_meta', 'profiles', 'ip_bans', 'devices', 'offers', 'rentals', 'usage_reports', 'ledger',
    'inbox', 'consents', 'ad_claims', 'ad_strikes', 'ad_ssv_rewards', 'support_tickets', 'trust_events', 'package_log',
    'public_name_log', 'pc_codes', 'pc_code_users', 'deleted_accounts', 'renter_reports', 'cheat_flags', 'relay_config',
    'relay_tickets', 'relay_signals', 'relay_usage'];
  have text[] := '{}';
  stmt text;
  tries int := 0;
  give_up timestamptz := clock_timestamp() + interval '90 seconds';
begin
  foreach t in array wanted loop
    if to_regclass('public.' || t) is not null then
      have := have || format('public.%I', t);
    end if;
  end loop;
  if cardinality(have) = 0 then
    return;
  end if;
  stmt := 'lock table ' || array_to_string(have, ', ') || ' in access exclusive mode';
  loop
    tries := tries + 1;
    begin
      execute stmt || ' nowait';
      exit;
    exception when lock_not_available then
      -- (Leaving this block let go of every table it got.)
      if clock_timestamp() > give_up then
        raise notice 'the hub''s tables stayed busy for 90 s (% tries): waiting in line for them', tries;
        execute stmt;
        exit;
      end if;
      perform pg_sleep(0.05 + random() * 0.2);
    end;
  end loop;
  raise notice 'update: got all % tables (try %)', cardinality(have), tries;
end $$;

-- ===========================================================================
-- Tables
-- ===========================================================================

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  email text,
  avatar_url text,
  alias text not null unique,
  credits_micro bigint not null default 0 check (credits_micro >= 0),
  earned_micro bigint not null default 0,
  spent_micro bigint not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.devices (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references public.profiles(id) on delete cascade,
  pubkey text not null unique,                 -- device Ed25519 public key (base64); authenticates tunnels
  alias text not null unique,                  -- public name, shown as "Host #A7F3"
  name text not null default '',
  info jsonb not null default '{}'::jsonb,     -- cpu model, cores, ram, gpu name, accel (shown anonymized)
  address jsonb not null default '{}'::jsonb,  -- how to reach it, e.g. {"onion": "...onion", "port": 443}; only shared with rental parties
  last_seen timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.offers (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.devices(id) on delete cascade,
  kind text not null check (kind in ('minipc', 'storage', 'gpu')),
  active boolean not null default true,
  cap jsonb not null default '{}'::jsonb,      -- minipc {cores, ram_gb, disk_gb} | storage {gb} | gpu {slots}
  used jsonb not null default '{}'::jsonb,     -- reserved by rentals, same keys as cap
  prices jsonb not null default '{}'::jsonb,   -- micro-credits: minipc {cpu_core_h, ram_gb_h, disk_gb_day, net_gb} | storage {gb, gb_day} (v10: gb paid once) | gpu {gpu_min}
  internet boolean not null default true,      -- mini-PC guests may use the internet (through the host's filtering proxy)
  updated_at timestamptz not null default now()
  -- one offer per (device_id, kind, share_as): see v3 below
);

create table if not exists public.rentals (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('minipc', 'storage', 'gpu')),
  renter uuid not null references public.profiles(id) on delete cascade,
  renter_device uuid not null references public.devices(id) on delete cascade,
  host_device uuid not null references public.devices(id) on delete cascade,
  host_offer uuid not null references public.offers(id) on delete cascade,
  standby_device uuid references public.devices(id) on delete set null,
  standby_offer uuid references public.offers(id) on delete set null,
  standby_since timestamptz,
  spec jsonb not null,
  prices jsonb not null,                       -- snapshot of the host's prices when rented
  backup boolean not null default false,
  state text not null default 'starting' check (state in ('starting', 'active', 'failover', 'ended', 'out_of_credit')),
  epoch int not null default 1,                -- +1 on every takeover, so hosts know which copy is current
  last_report timestamptz not null default now(),
  charged_micro bigint not null default 0,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text
);

create table if not exists public.usage_reports (
  id bigserial primary key,
  rental_id uuid not null references public.rentals(id) on delete cascade,
  device_id uuid not null references public.devices(id) on delete cascade,
  period_s numeric not null,
  usage jsonb not null,
  cost_micro bigint not null,
  created_at timestamptz not null default now()
);

create table if not exists public.ledger (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  delta_micro bigint not null,
  reason text not null,                        -- signup_bonus | rent | earn | earn_backup
  rental_id uuid references public.rentals(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.inbox (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- v2: Trust Score, Cash hours, ads, part rentals. (v2 and v3 also had Cash credits; v4 removed them again,
-- see "v4: Cash credits removed" near the end of this file.)
-- ALTERs keep databases made by older versions of this file working when it is run again.
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists cash_hours_milli bigint not null default 0;    -- Cash hours x 1000
alter table public.profiles add column if not exists cash_progress_micro bigint not null default 0; -- credits earned by sharing toward the next Cash hour
alter table public.profiles add column if not exists trust_renter int not null default 0;           -- Trust Score as a renter
alter table public.profiles add column if not exists trust_minipc int not null default 0;           -- Trust Score as a host, per kind
alter table public.profiles add column if not exists trust_gpu int not null default 0;
alter table public.profiles add column if not exists trust_storage int not null default 0;
alter table public.profiles add column if not exists next_ad_at timestamptz;                        -- phone app: next rewarded ad allowed at

alter table public.offers add column if not exists accept_cash_hours boolean not null default false; -- people may pay with Cash hours (the host says yes first)

-- v3: a device can share each kind twice: as a whole PC (share_as 'pc', rented on the Rent page) and as parts for
-- "Add to My Computer" ('ram' or 'cpu' mini-PC parts, 'gpu', 'storage'). Each share is its own offer with its own amount
-- and prices, so the same RAM is never given out twice.
alter table public.offers add column if not exists share_as text not null default 'pc';
alter table public.offers drop constraint if exists offers_share_as_check;
alter table public.offers add constraint offers_share_as_check
  check (share_as = 'pc' or (kind = 'minipc' and share_as in ('ram', 'cpu'))
         or (kind = 'gpu' and share_as = 'gpu') or (kind = 'storage' and share_as = 'storage'));
alter table public.offers drop constraint if exists offers_device_id_kind_key;
create unique index if not exists offers_device_kind_share_as on public.offers (device_id, kind, share_as);

alter table public.rentals add column if not exists pay_with text not null default 'platform';      -- platform (credits) | cash_hours
alter table public.rentals add column if not exists purpose text not null default 'minipc';         -- minipc | ram | cpu | gpu | storage
alter table public.rentals add column if not exists started_at timestamptz;
alter table public.rentals add column if not exists request_expires_at timestamptz;                 -- Cash-hours requests wait for the host
alter table public.rentals add column if not exists hours_used_milli bigint not null default 0;
alter table public.rentals drop constraint if exists rentals_state_check;
alter table public.rentals add constraint rentals_state_check
  check (state in ('requested', 'denied', 'starting', 'active', 'failover', 'ended', 'out_of_credit'));
update public.rentals set started_at = created_at where started_at is null and state not in ('requested', 'denied');

alter table public.ledger add column if not exists currency text not null default 'platform';       -- platform (credits) | cash_hours (delta in milli-hours)

-- v5: a host can give notice before leaving (10, 30 or 60 minutes); a whole mini-PC then moves to another PC by itself.
-- Backup hosts earn Bonus hours (shown to people as "Bonus hours"; stored as cash_hours): 0.25 per full hour on standby.
alter table public.rentals add column if not exists quit_notice_at timestamptz;                     -- when the host said it will leave
alter table public.rentals add column if not exists quit_at timestamptz;                            -- when the host leaves (the rental moves or ends)
alter table public.profiles add column if not exists standby_progress_s bigint not null default 0;  -- seconds on standby toward the next 0.25 Bonus hour
alter table public.profiles add column if not exists standby_counted_at timestamptz;                -- standby time is counted up to here (real time only)

-- v6: the Terms and Privacy Notice (agreed before using FastCompute) and the rules promise before every new PC.
-- The hub keeps WHO agreed to WHICH version WHEN (proof), not the texts themselves (those ship with the apps).
alter table public.profiles add column if not exists terms_version text;                            -- last Terms version this person agreed to
alter table public.profiles add column if not exists terms_accepted_at timestamptz;
alter table public.profiles add column if not exists age_group text;                                -- adult | minor_with_parent (what they said)
alter table public.rentals add column if not exists agreed_rules text;                              -- rules version the renter agreed to for this rental

create table if not exists public.consents (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('terms', 'rules', 'host')),
  version text not null,
  age_group text,                              -- terms only
  client text,                                 -- pc | phone
  rental_id uuid references public.rentals(id) on delete set null,   -- rules only
  created_at timestamptz not null default now()
);
alter table public.consents drop constraint if exists consents_kind_check;
alter table public.consents add constraint consents_kind_check check (kind in ('terms', 'rules', 'host'));  -- host: "my own PC, good cooling"

-- v7: ad farming. The hub keeps the internet address (IP) of each rewarded-ad claim for 90 days, so a person can spot
-- ad farms (admin_ad_farm_report). Banning an account is permanent (admin_ban_account). When a 2nd account banned for
-- ad farming used the same IP, that IP is blocked from all of FastCompute for 90 days; from the 3rd on, for good.
alter table public.profiles add column if not exists banned_at timestamptz;
alter table public.profiles add column if not exists ban_reason text;

create table if not exists public.ad_claims (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  ip inet,
  created_at timestamptz not null default now()
);

create table if not exists public.ip_bans (
  ip inet primary key,
  offences int not null default 0,             -- accounts banned for ad farming that used this IP
  blocked_until timestamptz,                   -- blocked for 90 days after the 2nd offence
  permanent boolean not null default false,    -- blocked for good from the 3rd offence
  reason text not null default 'ad farming',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- v8: app versions and Help. The hub knows the newest app version and the oldest one it still serves (the one
-- before the newest): older apps are "out of support" and can't use FastCompute until they update. The values are
-- set by the "Release" block at the end of this file, so running a new setup.sql also moves the versions on.
create table if not exists public.hub_meta (
  id int primary key default 1 check (id = 1),
  hub_version int not null,
  latest_app text not null,                    -- newest app version, e.g. 0.0.1.4
  min_app text not null,                       -- oldest app version still allowed
  download_url text not null,                  -- where people get the newest app
  updated_at timestamptz not null default now()
);

-- "Report a problem" and "Report a user" from the apps. Read them in the Supabase Table Editor (support_tickets).
create table if not exists public.support_tickets (
  id bigserial primary key,
  code text not null unique,                   -- e.g. FC-482913, shown to the person (they can quote it in emails)
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('problem', 'report')),
  reason text,                                 -- report: illegal | deepfake | mining | rude | other
  rental_id uuid references public.rentals(id) on delete set null,
  reported_user uuid references public.profiles(id) on delete set null,  -- the other side of that rental (never shown to the reporter)
  app_version text,
  platform text,                               -- pc | phone
  text text not null default '',
  logs text,                                   -- only when the person ticked "Add the app's notes"
  status text not null default 'open' check (status in ('open', 'done')),
  created_at timestamptz not null default now()
);

-- v9: rewarded-ad safety. Only the hub decides when an ad pays (apps can't skip these checks):
--   * 5 minutes between ads, and at most 35 paid ads in any 3 hours;
--   * reaching 35 ads in 3 hours without really using FastCompute in the last 7 days (no renting, no spending credits
--     or Bonus hours, PC app not open) looks like a bot or auto-clicker, and so do 12 ads in a row with almost exactly
--     the same time between them (that is what scripts do; people who really watch ads are never that exact);
--   * strikes: the 1st pauses ads and ad rewards for 6 hours, the 2nd blocks the account for 90 days, the 3rd blocks it
--     for good. A repeat more than 24 hours after a strike's pause or block ended is forgiven once (a warning); strikes
--     are forgotten 30 days after the last pause or block ended. Credits already given are kept. A 90-day or permanent
--     block also counts toward blocking the internet address (IP) like an ad-farming ban (see v7).
--   * AdMob server-side verification (SSV): with hub_meta.ads_ssv on, only Google's signed callbacks pay ads
--     (supabase/functions/admob-ssv); the apps' own claims then only check. Turn it on after setting up AdMob.
--   * v14/v15 (apps V0.0.2.0+, instead of 35 in 3 hours): at most 48 paid ads in 24 hours per account and 96 per
--     internet address (_ad_day_answer); "Still here?" after 3 hours without a real break or 25 ads in a row as steady
--     as a script (_ad_still_due); "Keep going" only counts as the answer to a question that was really asked.
alter table public.profiles add column if not exists ban_until timestamptz;            -- account blocked until (2nd ad strike: 90 days); banned_at = for good
alter table public.profiles add column if not exists ad_ban_until timestamptz;         -- ads and ad rewards paused until (1st ad strike: 6 hours)
alter table public.profiles add column if not exists ad_strikes int not null default 0; -- ad strikes still remembered (the violation count)
alter table public.profiles add column if not exists ad_last_strike_at timestamptz;
alter table public.profiles add column if not exists ad_strike_ends_at timestamptz;    -- when the last strike's pause or block ends
alter table public.profiles add column if not exists ad_forgiven_at timestamptz;       -- the last one-time warning
alter table public.profiles add column if not exists ad_last_ip inet;                  -- the app's IP at its last ad check (SSV callbacks come from Google)
alter table public.profiles add column if not exists ip_offence_counted boolean not null default false; -- this account's block already counted toward IP blocks
alter table public.ad_claims add column if not exists source text not null default 'app';  -- app | ssv (Google's verified callback)
alter table public.hub_meta add column if not exists ads_ssv boolean not null default false;
-- v15: the oldest app version that may still rent and share (null: the same as min_app). Apps from min_app up to it
-- are "view only": sign-in, wallet, credits, ads and updates still work, but no new rentals or shares (see
-- _require_active_app); rentals already running end normally. The Release block sets it.
alter table public.hub_meta add column if not exists active_min_app text
  check (active_min_app is null or active_min_app ~ '^[0-9]{1,5}(\.[0-9]{1,5}){0,3}$');
-- v15: a lower platform fee (0 to 0.5) for graphics cards shared from Windows 11 Pro-class PCs (see _fee_for); null = off.
alter table public.hub_meta add column if not exists gpu_pro_fee numeric check (gpu_pro_fee is null or (gpu_pro_fee >= 0 and gpu_pro_fee <= 0.5));

-- Every bot/auto-clicker strike and warning (read them with admin_ad_strikes()).
create table if not exists public.ad_strikes (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('strike', 'warning')),
  level int not null default 0,                -- 1 = ads paused 6 hours, 2 = blocked 90 days, 3 = blocked for good (0: warning)
  reason text not null,                        -- volume (35 ads in 3 hours, no real use) | timing (too-perfect timing) | tap (v14: "Keep going" too fast)
  ads_in_window int,
  ip inet,
  ends_at timestamptz,                         -- when the pause or block ends (null: for good)
  created_at timestamptz not null default now()
);

-- AdMob server-side verification: each verified reward (AdMob transaction) pays at most once.
create table if not exists public.ad_ssv_rewards (
  transaction_id text primary key,
  user_id uuid references public.profiles(id) on delete set null,
  ad_unit text,
  status text not null,                        -- allowed | cooldown_active | limit_reached | warning | banned_* | unknown_user | ip_blocked | v15: too_old | no_ip
  created_at timestamptz not null default now()
);

create table if not exists public.trust_events (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null,                          -- renter | minipc | gpu | storage
  delta int not null,
  reason text not null,
  rental_id uuid references public.rentals(id) on delete set null,
  created_at timestamptz not null default now()
);

-- "Add to My Computer" work packages: only metadata for monitoring, never the files themselves.
create table if not exists public.package_log (
  id bigserial primary key,
  rental_id uuid not null references public.rentals(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  package_id text not null,
  tool text not null,
  state text not null,
  bytes bigint not null default 0,
  seconds numeric not null default 0,
  created_at timestamptz not null default now()
);

-- v10: usernames. Someone may pick a username (profiles.public_name, 3-20 letters, numbers or _; null = off) that other
-- people then see instead of "Host #A7F3" / "Renter #9C2B" (host_name / renter_name in the lists). No two people have
-- the same one, not even with different capital letters. Prices have limits and storage is paid once per GB (see the
-- v10 block near the end of this file).
alter table public.profiles add column if not exists public_name text;
alter table public.profiles drop constraint if exists profiles_public_name_check;
alter table public.profiles add constraint profiles_public_name_check
  check (public_name is null or public_name ~ '^[A-Za-z0-9_]{3,20}$');
create unique index if not exists profiles_public_name_key on public.profiles (lower(public_name)) where public_name is not null;

-- Every username someone picked (for the change limit and for reading "Report a user" tickets). Kept 90 days.
create table if not exists public.public_name_log (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  public_name text not null,
  created_at timestamptz not null default now()
);

-- v11: places ("slots"). A host can split a whole-PC share (minipc, share_as 'pc') into 1 to 4 equal places: at most
-- that many people rent it at the same time, and each person gets at most an equal part of the cores, memory and disk
-- (see _slot_cap). null = like before v11: any number of people while the amounts fit (older apps send nothing).
-- Backup copies kept on the PC for other people's mini-PCs do not take a place.
alter table public.offers add column if not exists slots int;
alter table public.offers drop constraint if exists offers_slots_check;
alter table public.offers add constraint offers_slots_check
  check (slots is null or (slots between 1 and 4 and kind = 'minipc' and share_as = 'pc'));

-- v14: credit safety.
--   * The free 200 credits come once per PC or phone. The apps (V0.0.2.0+) send a scrambled code of the computer or
--     phone they run on (SHA-256 of Windows' MachineGuid or Android's ANDROID_ID with a FastCompute salt: the hub never
--     sees the real ID). The first account with a new code gets the 200; more accounts on that code get nothing.
--     Older apps send no code: their new accounts get the 200 once they update (and only if the code is still new).
--   * Accounts that ever used the same PC or phone are "linked": they can't rent from each other (like renting from
--     yourself), don't see each other's shares and are never each other's backup host.
--   * Deleting an account keeps a scrambled code of its Google account (SHA-256 of the e-mail), so joining again does
--     not give a new 200.
--   * New accounts (fewer than 7 different days of using FastCompute) get what they earn by sharing 24 hours later
--     ("on hold"), so cheated credits can be taken back before they are spent.
--   * Hosts can't charge for internet any more (since V0.0.1.4 a rented mini-PC only uses the renter's own internet).
--   * The renter's app also measures how much CPU its mini-PC really used (report_renter_usage); a host whose reports
--     are far higher goes on the cheat list. admin_take_back takes cheated credits back: a warning, then a ban.
--   * Ads (apps V0.0.2.0+): no limit on how many, still 5 minutes apart; after 3 hours of ads without a real break the
--     app asks "Still here?" and ads go on after "Keep going" (old apps keep the 35-in-3-hours rule).
alter table public.profiles add column if not exists gift_at timestamptz;              -- when the free 200 credits came (null: not yet)
alter table public.profiles add column if not exists gift_note text;                   -- why they did not: pc_used | rejoined
alter table public.profiles add column if not exists use_days int not null default 0;  -- different days FastCompute was used (counted up to 7)
alter table public.profiles add column if not exists last_use_day date;
alter table public.profiles add column if not exists held_micro bigint not null default 0; -- credits earned by sharing that are on hold
alter table public.profiles add column if not exists cheat_warned_at timestamptz;       -- the one warning for cheating with credits
alter table public.profiles add column if not exists ad_app text;                       -- the phone app's version at its last ad call
alter table public.profiles add column if not exists ad_still_asked_at timestamptz;     -- when "Still here?" was asked
alter table public.profiles add column if not exists ad_keep_going_at timestamptz;      -- when "Keep going" was tapped
alter table public.ledger add column if not exists hold_state text;                     -- null (counted at once) | held | released | taken_back
alter table public.ledger add column if not exists hold_until timestamptz;               -- held: when it counts

-- Scrambled PC and phone codes: who got the free 200 on each, and every account that used it.
create table if not exists public.pc_codes (
  code_hash text primary key,
  gift_user uuid references public.profiles(id) on delete set null,
  gift_at timestamptz,                         -- the free 200 of this PC or phone is used (even if that account is gone)
  created_at timestamptz not null default now()
);

create table if not exists public.pc_code_users (
  code_hash text not null references public.pc_codes(code_hash) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  primary key (code_hash, user_id)
);

-- Scrambled codes of deleted Google accounts (no e-mail, no name): joining again gives no new free 200.
create table if not exists public.deleted_accounts (
  id_hash text primary key,
  deleted_at timestamptz not null default now()
);

-- v15: the internet address (IPv6: its /64 network; local addresses are not kept) each free 200 credits came from,
-- kept 30 days: at most 3 gifts per address in 24 hours, and two accounts that both got theirs from the same address
-- are "linked" (see _linked). No other addresses are kept. Kept when the account is deleted.
drop table if exists public.account_ips;  -- (an unreleased v15 draft kept every sign-in address)
create table if not exists public.ip_gifts (
  id bigserial primary key,
  ip inet not null,
  user_id uuid references public.profiles(id) on delete set null,
  given_at timestamptz not null default now()
);
create index if not exists ip_gifts_ip on public.ip_gifts (ip, given_at);
create index if not exists ip_gifts_user on public.ip_gifts (user_id);

-- The renter's own measurement of its mini-PC's CPU use (the use check). Kept 7 days.
create table if not exists public.renter_reports (
  id bigserial primary key,
  rental_id uuid not null references public.rentals(id) on delete cascade,
  period_s numeric not null,
  cpu_s numeric not null,
  created_at timestamptz not null default now()
);

-- The credit cheat list (read it with admin_credit_cheat_report()).
create table if not exists public.cheat_flags (
  id bigserial primary key,
  user_id uuid references public.profiles(id) on delete cascade,
  kind text not null,                          -- use_mismatch: a host reported far more CPU use than the renter measured
  rental_id uuid references public.rentals(id) on delete set null,
  details jsonb not null default '{}'::jsonb,
  status text not null default 'open' check (status in ('open', 'taken_back', 'cleared')),
  created_at timestamptz not null default now()
);

-- v14: the private relay (Cloudflare Realtime TURN). When a renter's PC connects to its host, both meet at the relay:
-- each one only sees the relay's address, never the other one's IP, and it is much faster than Tor. Off until an
-- admin saves a TURN key with admin_set_relay (SQL Editor); apps use Tor when it is off or does not work.
create table if not exists public.relay_config (
  id int primary key default 1 check (id = 1),
  provider text not null default 'off' check (provider in ('off', 'cloudflare', 'static')),
  key_id text,                                 -- cloudflare: the TURN key id
  key_secret text,                             -- cloudflare: the TURN key secret (never leaves the hub)
  static_servers jsonb,                        -- static: ice servers handed out as they are (the local test hub)
  ttl_s int not null default 43200,            -- how long one relay pass works (12 hours; apps renew it)
  month_gb_limit int,                          -- stop handing out passes after this many GB in a month (null: no limit)
  updated_at timestamptz not null default now()
);

-- Relay passes handed out (to limit how many, and to cancel Cloudflare's early when a rental ends).
create table if not exists public.relay_tickets (
  id bigserial primary key,
  rental_id uuid references public.rentals(id) on delete cascade,
  device_id uuid references public.devices(id) on delete cascade,
  username text,                               -- cloudflare's name for the pass (to cancel it)
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- Connection setup messages between the two PCs of a running rental (WebRTC offer/answer). The hub only passes them
-- on; they hold the relay's addresses, never the PCs' own. Gone when read, after 10 minutes, or when the rental ends.
create table if not exists public.relay_signals (
  id bigserial primary key,
  rental_id uuid not null references public.rentals(id) on delete cascade,
  from_device uuid not null references public.devices(id) on delete cascade,
  to_device uuid not null references public.devices(id) on delete cascade,
  to_owner uuid not null references public.profiles(id) on delete cascade,  -- (realtime: the app hears new ones at once)
  link text not null,                          -- which connection (the caller picks a random id)
  payload jsonb not null,                      -- { t: 'offer' | 'answer' | 'bye', sdp? }
  created_at timestamptz not null default now()
);

-- GB that went through the relay each month (the apps say how much), for month_gb_limit.
create table if not exists public.relay_usage (
  month date primary key,
  bytes bigint not null default 0
);

-- v15 (V0.0.2.1): two questions when someone rents a whole PC.
--   "Desktop or Server?" (Ubuntu only): rentals.edition 'desktop' | 'server'. A Server is Ubuntu without a desktop
--     (just the terminal). null: Terminal or Alpine, or an app before V0.0.2.1 (its Ubuntu is always the desktop).
--     Only hosts that say they can make Ubuntu Server (their device info, see _servers) get a Server.
--   "Why are you renting this?": rentals.use_reason 'ai' | 'gaming' | 'render' | 'general' (null: skipped, or an
--     app before V0.0.2.1). Kept 90 days (_delete_old_records), only counted together (admin_use_reasons); the host
--     never sees it.
alter table public.rentals add column if not exists edition text;
alter table public.rentals add column if not exists use_reason text;
alter table public.rentals drop constraint if exists rentals_edition_check;
alter table public.rentals add constraint rentals_edition_check check (edition is null or edition in ('desktop', 'server'));
alter table public.rentals drop constraint if exists rentals_use_reason_check;
alter table public.rentals add constraint rentals_use_reason_check
  check (use_reason is null or use_reason in ('ai', 'gaming', 'render', 'general'));

-- v15: rental safety.
--   rentals.ready_at: when the renter's app said its mini-PC is ready (rental_ready, or the first use check of an app
--     before V0.0.2.1). A mini-PC costs nothing before that; one that is never ready ends after 45 minutes for free.
--     Rentals already running when v15 came are ready.
--   rentals.backup_ok_at: when the main host said the backup host got its copy (backup_received). The backup host
--     earns its +25% and Bonus hours only after that (see _backup_ok).
do $$ begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'rentals' and column_name = 'ready_at') then
    alter table public.rentals add column ready_at timestamptz;
    update public.rentals set ready_at = coalesce(started_at, created_at) where state in ('active', 'failover');
  end if;
end $$;
alter table public.rentals add column if not exists backup_ok_at timestamptz;
create index if not exists rentals_not_ready_idx on public.rentals (started_at)
  where ready_at is null and kind = 'minipc' and state in ('starting', 'active', 'failover');
-- v15: GPU seconds. gpu_renter_s: what the renter's app saw its jobs take (report_gpu_use; null: never said, an app
-- before V0.0.2.1). gpu_host_s: what the host reported in all. gpu_billed_s: what was charged so far (see report_usage).
alter table public.rentals add column if not exists gpu_renter_s numeric;
alter table public.rentals add column if not exists gpu_host_s numeric not null default 0;
alter table public.rentals add column if not exists gpu_billed_s numeric not null default 0;
-- v15 (review fixes): gpu_gap_at: since when the host's GPU time is more than 3 minutes ahead of what the renter's app
-- confirmed (report_usage ends the rental if that lasts). moved_at: when a mini-PC last moved to another host (it then
-- waits for the renter's app again, see _process_quits).
alter table public.rentals add column if not exists gpu_gap_at timestamptz;
alter table public.rentals add column if not exists moved_at timestamptz;
-- v15 (review 3): host_up_at: the host's first usage report since the mini-PC started or moved (hosts report only while
-- it runs); a mini-PC is billed from the earlier of ready_at and host_up_at + 15 minutes (report_usage).
-- renter_app: the renter's app version when it rented (create_rental): it decides the GPU rule (report_usage).
-- backup_host_app: the main host's app version when the current backup host was picked (_pick_standby, _backup_ok).
alter table public.rentals add column if not exists host_up_at timestamptz;
alter table public.rentals add column if not exists renter_app text;
alter table public.rentals add column if not exists backup_host_app text;
-- v15: storage is paid for 30 days at a time (rentals from v15 on; older ones were paid once for good):
--   storage_period_at: when the current 30 days started; storage_period_micro: what the renter paid for them;
--   storage_host_micro: the host's part of that; storage_days_paid: days (0-30) the host was paid for so far;
--   storage_warned_at: when the renter was told their credits are not enough for the next 30 days.
-- See _storage_days and _storage_settle.
alter table public.rentals add column if not exists storage_period_at timestamptz;
alter table public.rentals add column if not exists storage_period_micro bigint not null default 0;
alter table public.rentals add column if not exists storage_host_micro bigint not null default 0;
alter table public.rentals add column if not exists storage_days_paid int not null default 0;
alter table public.rentals add column if not exists storage_warned_at timestamptz;
create index if not exists rentals_storage_paid_idx on public.rentals (host_device)
  where kind = 'storage' and storage_period_at is not null and state in ('starting', 'active', 'failover');
drop index if exists public.rentals_never_ready_idx;
create index if not exists rentals_unready_end_idx on public.rentals (renter, ended_at)
  where ready_at is null and host_up_at is not null;  -- (the 24-hour limit in create_rental)
-- v15: when a device last told relay_report how many bytes came through the relay (it counts at most 10 MB a second
-- since then, see there).
alter table public.devices add column if not exists relay_reported_at timestamptz;

create index if not exists devices_owner_idx on public.devices (owner);
create index if not exists offers_kind_idx on public.offers (kind) where active;
create index if not exists rentals_host_idx on public.rentals (host_device);
create index if not exists rentals_standby_idx on public.rentals (standby_device);
create index if not exists rentals_renter_idx on public.rentals (renter);
create index if not exists usage_reports_rental_idx on public.usage_reports (rental_id);
create index if not exists ledger_user_idx on public.ledger (user_id, created_at desc);
create index if not exists ledger_rental_idx on public.ledger (rental_id);
create index if not exists inbox_user_idx on public.inbox (user_id, id);
create index if not exists rentals_requested_idx on public.rentals (request_expires_at) where state = 'requested';
create index if not exists rentals_quit_idx on public.rentals (quit_at) where quit_at is not null;
create index if not exists rentals_host_offer_live_idx on public.rentals (host_offer)
  where state in ('requested', 'starting', 'active', 'failover');
create index if not exists rentals_use_reason_idx on public.rentals (created_at) where use_reason is not null;  -- v15
create index if not exists consents_user_idx on public.consents (user_id, created_at desc);
create index if not exists ad_claims_user_idx on public.ad_claims (user_id, created_at desc);
create index if not exists ad_claims_ip_idx on public.ad_claims (ip, created_at desc);
create index if not exists support_tickets_user_idx on public.support_tickets (user_id, created_at desc);
create index if not exists ad_strikes_user_idx on public.ad_strikes (user_id, created_at desc);
create index if not exists trust_events_user_idx on public.trust_events (user_id, created_at desc);
create index if not exists package_log_rental_idx on public.package_log (rental_id, created_at desc);
create index if not exists public_name_log_user_idx on public.public_name_log (user_id, created_at desc);
create index if not exists pc_code_users_user_idx on public.pc_code_users (user_id);
create index if not exists renter_reports_rental_idx on public.renter_reports (rental_id, created_at desc);
create index if not exists cheat_flags_user_idx on public.cheat_flags (user_id, created_at desc);
create unique index if not exists cheat_flags_rental_kind_key on public.cheat_flags (rental_id, kind) where rental_id is not null;
create index if not exists ledger_held_idx on public.ledger (user_id, hold_until) where hold_state = 'held';
create index if not exists relay_tickets_device_idx on public.relay_tickets (device_id, created_at desc);
create index if not exists relay_tickets_open_idx on public.relay_tickets (rental_id) where revoked_at is null and username is not null;
create index if not exists relay_signals_to_idx on public.relay_signals (to_device, id);
create index if not exists relay_signals_from_idx on public.relay_signals (from_device, created_at desc);
create index if not exists relay_signals_rental_idx on public.relay_signals (rental_id);

-- ===========================================================================
-- Access control: clients may only read their own profile, ledger and inbox rows.
-- ===========================================================================

alter table public.profiles enable row level security;
alter table public.devices enable row level security;
alter table public.offers enable row level security;
alter table public.rentals enable row level security;
alter table public.usage_reports enable row level security;
alter table public.ledger enable row level security;
alter table public.inbox enable row level security;
alter table public.trust_events enable row level security;
alter table public.package_log enable row level security;
alter table public.consents enable row level security;
alter table public.ad_claims enable row level security;
alter table public.ip_bans enable row level security;
alter table public.hub_meta enable row level security;
alter table public.support_tickets enable row level security;
alter table public.ad_strikes enable row level security;
alter table public.ad_ssv_rewards enable row level security;
alter table public.public_name_log enable row level security;
alter table public.pc_codes enable row level security;
alter table public.pc_code_users enable row level security;
alter table public.deleted_accounts enable row level security;
alter table public.ip_gifts enable row level security;
alter table public.renter_reports enable row level security;
alter table public.cheat_flags enable row level security;
alter table public.relay_config enable row level security;
alter table public.relay_tickets enable row level security;
alter table public.relay_signals enable row level security;
alter table public.relay_usage enable row level security;

drop policy if exists profiles_self on public.profiles;
create policy profiles_self on public.profiles for select to authenticated using (id = auth.uid());
drop policy if exists ledger_self on public.ledger;
create policy ledger_self on public.ledger for select to authenticated using (user_id = auth.uid());
drop policy if exists inbox_self on public.inbox;
create policy inbox_self on public.inbox for select to authenticated using (user_id = auth.uid());
drop policy if exists relay_signals_self on public.relay_signals;
create policy relay_signals_self on public.relay_signals for select to authenticated using (to_owner = auth.uid());

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
grant select on public.profiles, public.ledger, public.inbox, public.relay_signals to authenticated;

-- ===========================================================================
-- Helpers (internal; not callable by clients)
-- ===========================================================================

-- Where people can write about a ban or their data (also in the Terms).
create or replace function public._support_contact() returns text language sql immutable as $$ select 'Support.FastCompute@gmail.com'::text $$;

-- The caller's internet address (IP), or null. On Supabase, Cloudflare puts the real address in cf-connecting-ip
-- (apps can't change it). An app can put anything at the START of x-forwarded-for, so only its last entry (added by
-- the proxy) is used when cf-connecting-ip is missing (the local test hub sets x-forwarded-for).
create or replace function public._client_ip() returns inet
language plpgsql stable set search_path = public, pg_temp as $$
declare
  h jsonb;
  v text;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    return null;
  end;
  if h is null or jsonb_typeof(h) <> 'object' then
    return null;
  end if;
  v := nullif(trim(h ->> 'cf-connecting-ip'), '');
  if v is null then
    v := nullif(trim(regexp_replace(coalesce(h ->> 'x-forwarded-for', ''), '^.*,', '')), '');
  end if;
  if v is null then
    return null;
  end if;
  begin
    return v::inet;
  exception when others then
    return null;
  end;
end $$;

-- The app version the caller says it is (header x-fastcompute-version, e.g. 0.0.1.4), or null when the app does not say
-- (apps before 0.0.1.4 never did; they count as 0.0.1.3).
create or replace function public._client_version() returns text
language plpgsql stable set search_path = public, pg_temp as $$
declare
  h jsonb;
  v text;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    return null;
  end;
  if h is null or jsonb_typeof(h) <> 'object' then
    return null;
  end if;
  v := nullif(trim(h ->> 'x-fastcompute-version'), '');
  if v is null or v !~ '^[vV]?[0-9]{1,5}(\.[0-9]{1,5}){0,3}$' then
    return null;
  end if;
  return regexp_replace(v, '^[vV]', '');
end $$;

-- '0.0.1.4' -> {0,0,1,4} (arrays compare part by part, so _ver(a) < _ver(b) means a is older). Missing parts count as 0
-- ('0.0.2' = '0.0.2.0', like the apps), so the arrays always have at least 4 parts.
create or replace function public._ver(v text) returns int[]
language sql immutable set search_path = public, pg_temp as $$
  select array(select coalesce(x.p[i], 0) from generate_series(1, greatest(4, cardinality(x.p))) as i order by i)
  from (select string_to_array(regexp_replace(coalesce(nullif(trim(v), ''), '0'), '^[vV]', ''), '.')::int[] as p) x
$$;

-- v12: the most cores a mini-PC may have on a host, from its device info (null = no limit). Hosts before V0.0.1.9 can't
-- start mini-PCs with 16 or more cores (their QEMU stops while booting: one disk queue per core went over Windows' limit
-- of 64 wait handles), so they are limited to 15. info ->> 'app' is the version the host's app said in its last
-- device_sync (set here, from the x-fastcompute-version header); hosts that did not sync since v12 count as old.
create or replace function public._host_max_cores(info jsonb) returns int
language sql immutable set search_path = public, pg_temp as $$
  select case when coalesce(info ->> 'app', '') ~ '^[0-9]{1,5}(\.[0-9]{1,5}){0,3}$'
                   and _ver(info ->> 'app') >= _ver('0.0.1.9') then null else 15 end
$$;

-- v13: the newer Ubuntu desktops a host has, from its device info (ubuntu2604_state / _pct, ubuntu2610_state / _pct):
-- { "ubuntu2604": { "state": ..., "pct": ... }, ... }. Only known names and words, pct 0..100 (or null).
create or replace function public._desktops(info jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(jsonb_object_agg(k, jsonb_build_object(
           'state', info ->> (k || '_state'),
           'pct', case when coalesce(info ->> (k || '_pct'), '') ~ '^[0-9]{1,3}$'
                       then least(100, (info ->> (k || '_pct'))::int) end)), '{}'::jsonb)
  from unnest(array['ubuntu2604', 'ubuntu2610']) as k
  where info ->> (k || '_state') in ('idle', 'building', 'ready', 'error', 'unsupported')
$$;

-- v15: the Ubuntu Servers (Ubuntu without a desktop) a host has, from its device info (ubuntu_server_state / _pct for
-- 24.04, ubuntu2604_server_state / _pct, ubuntu2610_server_state / _pct; apps from V0.0.2.1):
-- { "ubuntu": { "state": ..., "pct": ... }, "ubuntu2604": ..., "ubuntu2610": ... }. Only known names and words, pct
-- 0..100 (or null). Empty: an older host, which can't make a Server (then nobody can rent one there).
create or replace function public._servers(info jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(jsonb_object_agg(k, jsonb_build_object(
           'state', info ->> (k || '_server_state'),
           'pct', case when coalesce(info ->> (k || '_server_pct'), '') ~ '^[0-9]{1,3}$'
                       then least(100, (info ->> (k || '_server_pct'))::int) end)), '{}'::jsonb)
  from unnest(array['ubuntu', 'ubuntu2604', 'ubuntu2610']) as k
  where info ->> (k || '_server_state') in ('idle', 'building', 'ready', 'error', 'unsupported')
$$;

-- v15: the REAL Ubuntu Desktops (GNOME, installed from Ubuntu's own ISO; 26.04 and 26.10 only) a host has, from its
-- device info (ubuntu2604_desktop_state / _pct, ubuntu2610_desktop_state / _pct; apps from V0.0.2.1), the same way.
-- Until one is ready there, a renter's Desktop on that PC is the light desktop. Empty for older hosts.
create or replace function public._real_desktops(info jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(jsonb_object_agg(k, jsonb_build_object(
           'state', info ->> (k || '_desktop_state'),
           'pct', case when coalesce(info ->> (k || '_desktop_pct'), '') ~ '^[0-9]{1,3}$'
                       then least(100, (info ->> (k || '_desktop_pct'))::int) end)), '{}'::jsonb)
  from unnest(array['ubuntu2604', 'ubuntu2610']) as k
  where info ->> (k || '_desktop_state') in ('idle', 'building', 'ready', 'error', 'unsupported')
$$;

-- Apps older than hub_meta.min_app can't use FastCompute any more: they must update first.
create or replace function public._check_app_version() returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  m hub_meta;
  v text := coalesce(_client_version(), '0.0.1.3');
begin
  select * into m from hub_meta where id = 1;
  if found and _ver(v) < _ver(m.min_app) then
    raise exception 'This version of FastCompute (V%) is out of support. Please update to the newest version (V%) to keep using FastCompute: %',
      v, m.latest_app, m.download_url using errcode = '42501', hint = 'out_of_support';
  end if;
end $$;

-- v15: whether app version p_v may still rent and share: at least hub_meta.active_min_app (or min_app when that is
-- null). A missing or bad version counts as 0.0.1.3, like in _check_app_version.
create or replace function public._app_active(p_v text) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce((
    select _ver(case when coalesce(p_v, '') ~ '^[vV]?[0-9]{1,5}(\.[0-9]{1,5}){0,3}$' then p_v else '0.0.1.3' end)
           >= _ver(coalesce(m.active_min_app, m.min_app))
      from hub_meta m where m.id = 1), true)
$$;

-- v15: apps from min_app up to (not including) active_min_app are "view only": signing in, the wallet, credits, ads,
-- Help and updating still work, but they can't start a new rental or share (hint too_old_to_rent_share; NOT
-- out_of_support, which makes the apps block everything). Rentals already running go on and end normally.
create or replace function public._require_active_app() returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  m hub_meta;
  v text := coalesce(_client_version(), '0.0.1.3');
begin
  select * into m from hub_meta where id = 1;
  if found and not _app_active(v) then
    raise exception 'This version of FastCompute (V%) can''t rent or share any more. Please update to V% to rent and share again.',
      v, m.latest_app using hint = 'too_old_to_rent_share';
  end if;
end $$;

-- v15: view-only apps (older than hub_meta.active_min_app) can't earn credits from ads either (old phone apps also lack
-- the new AdMob consent flow). Same hint as for renting and sharing; AdMob's callbacks check ad_app (ssv_ad_reward).
create or replace function public._require_active_ads() returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  m hub_meta;
  v text := coalesce(_client_version(), '0.0.1.3');
begin
  select * into m from hub_meta where id = 1;
  if found and not _app_active(v) then
    raise exception 'This version of FastCompute (V%) can''t rent, share or earn credits from ads any more. Please update to V% to use them again.',
      v, m.latest_app using hint = 'too_old_to_rent_share';
  end if;
end $$;

-- The signed-in caller. Every client function starts here, so out-of-support apps, banned accounts and blocked internet
-- connections (IP bans for ad farming) can't use any of FastCompute.
create or replace function public._me() returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
  why text;
  until timestamptz;
  addr inet;
  b ip_bans;
begin
  if uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  perform _check_app_version();
  select coalesce(ban_reason, 'breaking the FastCompute rules') into why from profiles where id = uid and banned_at is not null;
  if found then
    raise exception 'This Google account is banned from FastCompute for %. If you think this is a mistake, write to %.',
      why, _support_contact() using errcode = '42501';
  end if;
  -- v9: blocked for a while (the 2nd bot/auto-clicker strike: 90 days).
  select ban_until, coalesce(ban_reason, 'breaking the FastCompute rules') into until, why
    from profiles where id = uid and ban_until > now();
  if found then
    raise exception 'This Google account is banned from FastCompute until % for %. If you think this is a mistake, write to %.',
      to_char(until, 'DD Mon YYYY'), why, _support_contact() using errcode = '42501';
  end if;
  addr := _client_ip();
  if addr is not null then
    select * into b from ip_bans where ip = addr and (permanent or blocked_until > now());
    if found then
      if b.permanent then
        raise exception 'FastCompute is blocked on this internet connection permanently because of %. If you think this is a mistake, write to %.',
          b.reason, _support_contact() using errcode = '42501';
      end if;
      raise exception 'FastCompute is blocked on this internet connection until % because of %. If you think this is a mistake, write to %.',
        to_char(b.blocked_until, 'DD Mon YYYY'), b.reason, _support_contact() using errcode = '42501';
    end if;
  end if;
  return uid;
end $$;

create or replace function public._new_alias(p_table text) returns text
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  a text;
  n int := 0;
  taken boolean;
begin
  loop
    n := n + 1;
    a := upper(substr(md5(gen_random_uuid()::text), 1, case when n <= 20 then 4 else 6 end));
    if p_table = 'profiles' then
      select exists (select 1 from profiles where alias = a) into taken;
    else
      select exists (select 1 from devices where alias = a) into taken;
    end if;
    if not taken then
      return a;
    end if;
    if n > 100 then
      raise exception 'could not allocate an alias';
    end if;
  end loop;
end $$;

create or replace function public._int_in(v jsonb, lo int, hi int) returns int
language plpgsql immutable as $$
declare
  n numeric;
begin
  if v is null or jsonb_typeof(v) <> 'number' then
    raise exception 'expected a number';
  end if;
  n := (v #>> '{}')::numeric;
  if n <> trunc(n) or n < lo or n > hi then
    raise exception 'number % is out of range (% to %)', n, lo, hi;
  end if;
  return n::int;
end $$;

-- Normalizes a capacity (p_is_cap) or a rental request. Unknown keys are dropped.
create or replace function public._clean_spec(p_kind text, p jsonb, p_is_cap boolean) returns jsonb
language plpgsql immutable set search_path = public, pg_temp as $$
declare
  lo int := case when p_is_cap then 0 else 1 end;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'bad spec';
  end if;
  if p_kind = 'minipc' then
    return jsonb_build_object(
      'cores', _int_in(p -> 'cores', lo, 256),
      'ram_gb', _int_in(p -> 'ram_gb', lo, 1024),
      'disk_gb', _int_in(p -> 'disk_gb', lo, 16384));
  elsif p_kind = 'storage' then
    return jsonb_build_object('gb', _int_in(p -> 'gb', lo, 100000));
  elsif p_kind = 'gpu' then
    if p_is_cap then
      return jsonb_build_object('slots', _int_in(coalesce(p -> 'slots', '1'::jsonb), lo, 16));
    end if;
    return jsonb_build_object('slots', 1);
  end if;
  raise exception 'bad kind %', p_kind;
end $$;

create or replace function public._zero_spec(p_kind text) returns jsonb
language sql immutable as $$
  select case p_kind
    when 'minipc' then '{"cores": 0, "ram_gb": 0, "disk_gb": 0}'::jsonb
    when 'storage' then '{"gb": 0}'::jsonb
    else '{"slots": 0}'::jsonb
  end
$$;

-- v10: the most a host may ask: 100 credits per unit for every price (micro-credits; null: no limit for that key).
-- gb_day is the old storage price per GB-day (apps before V0.0.1.7), always a tenth of gb.
create or replace function public._price_cap(k text) returns bigint
language sql immutable as $$
  select (case when k in ('cpu_core_h', 'ram_gb_h', 'disk_gb_day', 'net_gb', 'gpu_min', 'gb') then 100000000
               when k = 'gb_day' then 10000000 end)::bigint
$$;

-- v10: prices (as sent by an app, or as stored) with every number above its limit lowered to the limit.
create or replace function public._lower_to_caps(p jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p) = 'object' then coalesce((
    select jsonb_object_agg(e.key, case when jsonb_typeof(e.value) = 'number' and (e.value #>> '{}')::numeric > _price_cap(e.key)
                                        then to_jsonb(_price_cap(e.key)) else e.value end)
    from jsonb_each(p) e), '{}'::jsonb) else p end
$$;

-- '20 credits', '1 credit', '0.5 credits' (micro-credits in words for messages).
create or replace function public._credits_text(p_micro numeric) returns text
language sql immutable as $$
  select rtrim(rtrim(round(coalesce(p_micro, 0) / 1000000.0, 2)::text, '0'), '.')
         || case when coalesce(p_micro, 0) = 1000000 then ' credit' else ' credits' end
$$;

-- A price from the app, in micro-credits (dflt when it is missing). v10: above the limit it is refused in plain words;
-- apps before V0.0.1.7 did not know the limits, so their price is lowered to the limit instead.
create or replace function public._price_in(p jsonb, k text, dflt bigint) returns bigint
language plpgsql stable set search_path = public, pg_temp as $$
declare
  n numeric;
  cap bigint := _price_cap(k);
  v text;
begin
  if p is null or p -> k is null then
    return dflt;
  end if;
  if jsonb_typeof(p -> k) <> 'number' then
    raise exception 'price % must be a number', k;
  end if;
  n := (p ->> k)::numeric;
  if n < 0 or (cap is null and n > 1000000000) then
    raise exception 'price % out of range', k;
  end if;
  if n > cap then
    v := _client_version();
    if v is not null and _ver(v) < _ver('0.0.1.7') then
      n := cap;
    else
      raise exception 'That price is too high. The most is %.', _credits_text(cap) using hint = 'price_too_high';
    end if;
  end if;
  return floor(n)::bigint;
end $$;

-- Prices in micro-credits. Defaults: 1 credit per core-hour, 0.5 per GB-hour of RAM, 0.2 per GB-day of disk,
-- 0.5 per GB of internet traffic, 0.1 per GPU-minute. v10: storage costs 2 credits per GB, paid once when the rental
-- starts (gb); gb_day (= gb / 10) stays for apps before V0.0.1.7, which still send and show a price per GB-day: theirs
-- becomes 10 days of it (at most the limit).
create or replace function public._clean_prices(p_kind text, p jsonb) returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  n numeric;
  gb bigint := 2000000;
begin
  if p is not null and jsonb_typeof(p) <> 'object' then
    raise exception 'bad prices';
  end if;
  if p_kind = 'minipc' then
    return jsonb_build_object(
      'cpu_core_h', _price_in(p, 'cpu_core_h', 1000000),
      'ram_gb_h', _price_in(p, 'ram_gb_h', 500000),
      'disk_gb_day', _price_in(p, 'disk_gb_day', 200000),
      'net_gb', _price_in(p, 'net_gb', 500000));
  elsif p_kind = 'storage' then
    if p -> 'gb' is not null then
      gb := _price_in(p, 'gb', 2000000);
    elsif p -> 'gb_day' is not null then
      if jsonb_typeof(p -> 'gb_day') <> 'number' then
        raise exception 'price gb_day must be a number';
      end if;
      n := (p ->> 'gb_day')::numeric;
      if n < 0 then
        raise exception 'price gb_day out of range';
      end if;
      gb := floor(least(n * 10, _price_cap('gb')))::bigint;
    end if;
    return jsonb_build_object('gb', gb, 'gb_day', gb / 10);
  elsif p_kind = 'gpu' then
    return jsonb_build_object('gpu_min', _price_in(p, 'gpu_min', 100000));
  end if;
  raise exception 'bad kind %', p_kind;
end $$;

-- a + sign*b per key, never below 0.
create or replace function public._spec_add(a jsonb, b jsonb, sign int) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_object_agg(k, greatest(0, coalesce((a ->> k)::numeric, 0) + sign * coalesce((b ->> k)::numeric, 0))), '{}'::jsonb)
  from (select jsonb_object_keys(coalesce(a, '{}'::jsonb)) as k
        union
        select jsonb_object_keys(coalesce(b, '{}'::jsonb))) keys
$$;

create or replace function public._fits(cap jsonb, used jsonb, need jsonb) returns boolean
language sql immutable as $$
  select coalesce(bool_and(coalesce((used ->> k)::numeric, 0) + coalesce((need ->> k)::numeric, 0)
                           <= coalesce((cap ->> k)::numeric, 0)), true)
  from jsonb_object_keys(need) k
$$;

-- v11: the most one person may rent from a whole-PC share split into p_slots places: an equal part of each amount,
-- in whole cores and GB (never below 1). null when the share is not split (p_slots null).
create or replace function public._slot_cap(cap jsonb, p_slots int) returns jsonb
language sql immutable as $$
  select case when p_slots is null or p_slots < 1 then null else jsonb_build_object(
    'cores', greatest(1, floor(coalesce((cap ->> 'cores')::numeric, 0) / p_slots))::int,
    'ram_gb', greatest(1, floor(coalesce((cap ->> 'ram_gb')::numeric, 0) / p_slots))::int,
    'disk_gb', greatest(1, floor(coalesce((cap ->> 'disk_gb')::numeric, 0) / p_slots))::int) end
$$;

-- v11: places of an offer in use: its main rentals that are waiting for a yes or running (backup copies don't count).
create or replace function public._slots_used(p_offer uuid) returns int
language sql stable set search_path = public, pg_temp as $$
  select count(*)::int from rentals
  where host_offer = p_offer and state in ('requested', 'starting', 'active', 'failover')
$$;

-- v11: the smaller amount of a and b, per key of a (b null: a).
create or replace function public._spec_min(a jsonb, b jsonb) returns jsonb
language sql immutable as $$
  select case when b is null then a else coalesce((
    select jsonb_object_agg(k, least(coalesce((a ->> k)::numeric, 0), coalesce((b ->> k)::numeric, (a ->> k)::numeric, 0)))
    from jsonb_object_keys(coalesce(a, '{}'::jsonb)) k), '{}'::jsonb) end
$$;

-- Estimated micro-credits per hour if the request were fully used (for sorting offers). Storage (v10: paid once per GB)
-- keeps its old per-hour figure from gb_day, so apps before V0.0.1.7 still sort and show it.
create or replace function public._est_price(p_kind text, prices jsonb, need jsonb) returns numeric
language sql immutable as $$
  select case p_kind
    when 'minipc' then coalesce((need ->> 'cores')::numeric, 0) * coalesce((prices ->> 'cpu_core_h')::numeric, 0)
                     + coalesce((need ->> 'ram_gb')::numeric, 0) * coalesce((prices ->> 'ram_gb_h')::numeric, 0)
                     + coalesce((need ->> 'disk_gb')::numeric, 0) * coalesce((prices ->> 'disk_gb_day')::numeric, 0) / 24
    when 'storage' then coalesce((need ->> 'gb')::numeric, 0)
                        * coalesce((prices ->> 'gb_day')::numeric, (prices ->> 'gb')::numeric / 10, 0) / 24
    else coalesce((prices ->> 'gpu_min')::numeric, 0) * 60
  end
$$;

-- v10: what a storage rental costs, paid once when it starts: GB x the price per GB.
create or replace function public._storage_once(prices jsonb, spec jsonb) returns bigint
language sql immutable as $$
  select floor(coalesce((spec ->> 'gb')::numeric, 0)
               * coalesce((prices ->> 'gb')::numeric, (prices ->> 'gb_day')::numeric * 10, 0))::bigint
$$;

-- Share of this device's past (non-trivial) main-host rentals that did not end because the host vanished.
create or replace function public._reliability(p_device uuid) returns numeric
language sql stable set search_path = public, pg_temp as $$
  select coalesce(round(avg(case when end_reason = 'host_lost' then 0 else 1 end)::numeric, 2), 1.0)
  from rentals
  where host_device = p_device and created_at > now() - interval '30 days'
$$;

create or replace function public._renter_alias(p_rental uuid) returns text
language sql immutable as $$
  select upper(substr(md5('renter:' || p_rental::text), 1, 4))
$$;

-- Platform fee: hosts get the other half of what renters pay.
drop function if exists public._fee(text);
create or replace function public._fee() returns numeric
language sql immutable as $$
  select 0.5::numeric
$$;

-- v15: whether a host PC's device info says Windows 11 (build 22000 or newer) in a Pro-class edition: the
-- Professional*, Enterprise*, IoTEnterprise* and Education* families (they all have Hyper-V). Host apps from V0.0.2.1
-- send windows_edition (the registry EditionID, letters only, at most 40) and windows_build (digits); anything else
-- (Home = Core*, Windows Server, no info, bad values) is not.
create or replace function public._win11_pro(info jsonb) returns boolean
language sql immutable as $$
  select case when coalesce(info ->> 'windows_edition', '') ~ '^[A-Za-z]{1,40}$'
                   and (info ->> 'windows_edition') ~* '^(professional|enterprise|iotenterprise|education)'
                   and coalesce(info ->> 'windows_build', '') ~ '^[0-9]{1,9}$'
              then (info ->> 'windows_build')::int >= 22000 else false end
$$;

-- v15: the platform fee of one rental: hub_meta.gpu_pro_fee (when set) for a graphics card whose host PC runs Windows 11
-- Pro-class (_win11_pro), _fee() for everything else. The owner turns it off again by setting gpu_pro_fee to null.
create or replace function public._fee_for(p_kind text, p_host_device uuid) returns numeric
language sql stable set search_path = public, pg_temp as $$
  select coalesce(case when p_kind = 'gpu' then (
           select least(greatest(m.gpu_pro_fee, 0), _fee()) from hub_meta m join devices d on d.id = p_host_device
            where m.id = 1 and m.gpu_pro_fee is not null and _win11_pro(d.info)) end, _fee())
$$;

-- Which shares a kind can have: 'pc' (whole PC, Rent page) or a part for "Add to My Computer".
create or replace function public._share_as_ok(p_kind text, p_share_as text) returns boolean
language sql immutable as $$
  select coalesce(p_share_as = 'pc' or (p_kind = 'minipc' and p_share_as in ('ram', 'cpu'))
                  or (p_kind = 'gpu' and p_share_as = 'gpu') or (p_kind = 'storage' and p_share_as = 'storage'), false)
$$;

-- One rewarded ad = 50 credits. 500 credits earned by sharing = 1 Cash hour.
create or replace function public._ad_reward_micro() returns bigint language sql immutable as $$ select 50000000::bigint $$;
create or replace function public._cash_hour_micro() returns bigint language sql immutable as $$ select 500000000::bigint $$;

-- ---------------------------------------------------------------------------
-- v9 ad safety (the rules are explained at the v9 tables near the top of this file)
-- ---------------------------------------------------------------------------
create or replace function public._ad_cooldown() returns interval language sql immutable as $$ select interval '5 minutes' $$;
create or replace function public._ad_window() returns interval language sql immutable as $$ select interval '3 hours' $$;
create or replace function public._ad_window_limit() returns int language sql immutable as $$ select 35 $$;

-- Real use of FastCompute in the last 7 days: renting anything, spending credits or Bonus hours, or the PC app open
-- (only the PC app registers devices). People with real use may watch the most ads; they just wait when they reach it.
create or replace function public._ad_real_use(p_user uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from rentals where renter = p_user and created_at > now() - interval '7 days'
                                         and state not in ('requested', 'denied'))
      or exists (select 1 from ledger where user_id = p_user and delta_micro < 0 and created_at > now() - interval '7 days')
      or exists (select 1 from devices where owner = p_user and last_seen > now() - interval '7 days')
$$;

-- When the 3-hour window has room again: when the p_rank-th newest claim in it gets older than 3 hours (default: the
-- 35th, so one more ad fits; the 34th for people who only watch ads, see _ad_violation).
create or replace function public._ad_window_free_at(p_user uuid, p_rank int default null) returns timestamptz
language sql stable set search_path = public, pg_temp as $$
  select c.created_at + _ad_window() from ad_claims c
   where c.user_id = p_user and c.created_at > now() - _ad_window()
   order by c.created_at desc offset greatest(coalesce(p_rank, _ad_window_limit()), 1) - 1 limit 1
$$;

-- v15 (apps V0.0.2.0+): the most paid ads in 24 hours: 48 per account (4 hours of ads), and 96 per internet address
-- (all accounts on it together: two people at home can both reach theirs, a farm of accounts on one address can't).
create or replace function public._ad_day_limit() returns int language sql immutable as $$ select 48 $$;
create or replace function public._ad_day_ip_limit() returns int language sql immutable as $$ select 96 $$;

-- v15: null when one more paid ad fits in the 24-hour limits (account, and internet address p_ip), else the
-- 'limit_reached' answer with the time one fits again.
create or replace function public._ad_day_answer(p_user uuid, p_ip inet) returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  t timestamptz;
begin
  select c.created_at + interval '24 hours' into t from ad_claims c
   where c.user_id = p_user and c.created_at > now() - interval '24 hours'
   order by c.created_at desc offset _ad_day_limit() - 1 limit 1;
  if t is not null then
    return _ad_answer(p_user, 'limit_reached', t, 'You watched a lot of ads today. Come back tomorrow!');
  end if;
  if p_ip is not null then
    select c.created_at + interval '24 hours' into t from ad_claims c
     where c.ip = p_ip and c.created_at > now() - interval '24 hours'
     order by c.created_at desc offset _ad_day_ip_limit() - 1 limit 1;
    if t is not null then
      return _ad_answer(p_user, 'limit_reached', t,
        'A lot of ads were watched on this internet connection today. Come back tomorrow!');
    end if;
  end if;
  return null;
end $$;

-- Too-perfect timing: this claim and the 11 before it (since p_since: the last strike or warning) all came at most 15
-- minutes apart with less than 3 seconds of difference between the gaps. Real ads are 15-30 seconds long and people tap
-- at different moments; a script that calls the hub every N seconds is never that varied.
create or replace function public._ad_timing_bot(p_user uuid, p_since timestamptz) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  ts timestamptz[];
  gap numeric;
  lo numeric;
  hi numeric;
begin
  select array_agg(c.created_at order by c.created_at desc) into ts
  from (select created_at from ad_claims
         where user_id = p_user and created_at > coalesce(p_since, '-infinity'::timestamptz)
         order by created_at desc limit 11) c;
  if ts is null or cardinality(ts) < 11 then
    return false;
  end if;
  ts := array_prepend(now(), ts);
  for i in 1 .. 11 loop
    gap := extract(epoch from ts[i] - ts[i + 1]);
    lo := least(coalesce(lo, gap), gap);
    hi := greatest(coalesce(hi, gap), gap);
  end loop;
  return hi <= 900 and hi - lo < 3;
end $$;

-- v15: a steady script with random waits: the last 25 ads since p_since (the last "Keep going") came one after another
-- with no real break (every gap 7 minutes or less) and all gaps within 90 seconds of each other. People who watch ads
-- all the time can look like this too, so this only asks "Still here?" (see _ad_still_due), it is never a strike.
create or replace function public._ad_steady_run(p_user uuid, p_since timestamptz) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce(count(*) = 24 and max(x.g) <= 420 and max(x.g) - min(x.g) < 90, false)
  from (select extract(epoch from c.created_at - lag(c.created_at) over (order by c.created_at)) as g
          from (select created_at from ad_claims
                 where user_id = p_user and created_at > coalesce(p_since, '-infinity'::timestamptz)
                 order by created_at desc limit 25) c) x
  where x.g is not null
$$;

-- v14: apps V0.0.2.0 and newer have the new ad rules (no 3-hour limit; "Still here?" after 3 hours without a real
-- break). Older apps keep the v9 rules (35 in 3 hours). v15: the 24-hour limits (48 a day, 96 per address) are for every
-- version (_ad_day_answer); only "Still here?" depends on it. AdMob's verified callbacks send no version: they use the
-- newest version the phone app said (ad_app), and the new rules when none is known (never the old ones).
create or replace function public._ad_new_rules(p_user uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select _ver(coalesce(_client_version(), (select ad_app from profiles where id = p_user), '0.0.2.0')) >= _ver('0.0.2.0')
$$;

-- v15: the newer of two app versions (either may be null), so a phone app's ad_app never goes back to an older one.
create or replace function public._newer_version(p_a text, p_b text) returns text
language sql immutable set search_path = public, pg_temp as $$
  select case when p_a is null then p_b when p_b is null then p_a when _ver(p_a) >= _ver(p_b) then p_a else p_b end
$$;

-- v14: since when someone has been watching ads without a real break (20 minutes or more between two ads); null when
-- the last ad was 20 or more minutes ago.
create or replace function public._ad_streak_start(p_user uuid) returns timestamptz
language plpgsql stable set search_path = public, pg_temp as $$
declare
  t timestamptz;
  prev timestamptz := now();
  c record;
begin
  for c in select created_at from ad_claims
            where user_id = p_user and created_at > now() - interval '24 hours'
            order by created_at desc loop
    exit when prev - c.created_at >= interval '20 minutes';
    t := c.created_at;
    prev := c.created_at;
  end loop;
  return t;
end $$;

-- v14: 3 hours of ads without a real break since they last tapped "Keep going": ask "Still here?" before the next ad.
create or replace function public._ad_still_due(p_user uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  s timestamptz := _ad_streak_start(p_user);
  k timestamptz;
begin
  if s is null then
    return false;
  end if;
  select ad_keep_going_at into k from profiles where id = p_user;
  return now() - greatest(s, coalesce(k, s)) >= interval '3 hours'
      or _ad_steady_run(p_user, k);  -- v15: or 25 ads in a row as steady as a script
end $$;

create or replace function public._ad_still_text() returns text language sql immutable as $$
  select 'You have watched a lot of ads in a row. Still here? Tap Keep going to watch more.'::text
$$;

-- The answer about ads: { status, retry_after_seconds, ban_expires_at, notice, ... }. status is one of allowed,
-- cooldown_active, limit_reached, warning, banned_6h, banned_90d, banned_permanent (pending: SSV mode, see claim_ad_reward).
-- Older apps read ok, reward_micro, credits_micro and next_ad_at (kept, so they keep working).
create or replace function public._ad_answer(p_user uuid, p_status text, p_until timestamptz, p_notice text,
                                            p_reward bigint default 0) returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  p profiles;
  n int;
  d int;
begin
  select * into p from profiles where id = p_user;
  select count(*) into n from ad_claims where user_id = p_user and created_at > now() - _ad_window();
  select count(*) into d from ad_claims where user_id = p_user and created_at > now() - interval '24 hours';
  return jsonb_build_object(
    'status', p_status,
    'ok', p_status = 'allowed' and p_reward > 0,
    'reward_micro', p_reward,
    'credits_micro', p.credits_micro,
    'next_ad_at', p_until,
    'retry_after_seconds', case when p_until is not null then greatest(0, ceil(extract(epoch from p_until - now())))::int end,
    'ban_expires_at', case when p_status in ('banned_6h', 'banned_90d') then p_until end,
    'notice', p_notice,
    'ads_in_window', n,
    'window_limit', case when _ad_new_rules(p_user) then null else _ad_window_limit() end,  -- v14: no limit (new apps)
    'ads_today', d,                                                                         -- v15: paid in 24 hours
    'day_limit', _ad_day_limit(),                                                           -- v15 (every version)
    'window_hours', extract(epoch from _ad_window())::int / 3600,
    'cooldown_seconds', extract(epoch from _ad_cooldown())::int,
    'strikes', p.ad_strikes,
    'ssv', coalesce((select m.ads_ssv from hub_meta m where m.id = 1), false));
end $$;

-- Blocks that stop ads: the account blocked for good, blocked until a date (2nd strike), or ads paused (1st strike).
-- Null when there is none.
create or replace function public._ad_ban_answer(p_user uuid) returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  p profiles;
begin
  select * into p from profiles where id = p_user;
  if not found then
    return null;
  end if;
  if p.banned_at is not null then
    return _ad_answer(p_user, 'banned_permanent', null, format(
      'This account is blocked from FastCompute for good because of %s. If you think this is a mistake, write to %s.',
      coalesce(p.ban_reason, 'breaking the FastCompute rules'), _support_contact()));
  end if;
  if p.ban_until > now() then
    return _ad_answer(p_user, 'banned_90d', p.ban_until, format(
      'This account is blocked from FastCompute until %s because of %s. If you think this is a mistake, write to %s.',
      to_char(p.ban_until, 'DD Mon YYYY'), coalesce(p.ban_reason, 'breaking the FastCompute rules'), _support_contact()));
  end if;
  if p.ad_ban_until > now() then
    return _ad_answer(p_user, 'banned_6h', p.ad_ban_until,
      'We think a bot or auto-clicker was used to watch ads, so ads and ad rewards are paused for 6 hours. '
      || 'If it happens again, your account will be blocked for 90 days.');
  end if;
  return null;
end $$;

-- Where someone stands with ads right now. Nothing is paid.
create or replace function public._ad_state(p_user uuid) returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  p profiles;
  v jsonb;
  n int;
begin
  v := _ad_ban_answer(p_user);
  if v is not null then
    return v;
  end if;
  select * into p from profiles where id = p_user;
  if p.next_ad_at > now() then
    return _ad_answer(p_user, 'cooldown_active', p.next_ad_at, 'Please wait 5 minutes between ads.');
  end if;
  -- v15: at most 48 paid ads a day (96 per internet address), whatever the app version
  v := _ad_day_answer(p_user, p.ad_last_ip);
  if v is not null then
    return v;
  end if;
  -- v14: apps V0.0.2.0+: no 3-hour limit; "Still here?" after 3 hours without a real break
  if _ad_new_rules(p_user) then
    if _ad_still_due(p_user) then
      return _ad_answer(p_user, 'still_here', null, _ad_still_text());
    end if;
    return _ad_answer(p_user, 'allowed', null, null);
  end if;
  select count(*) into n from ad_claims where user_id = p_user and created_at > now() - _ad_window();
  if n >= _ad_window_limit() then
    return _ad_answer(p_user, 'limit_reached', _ad_window_free_at(p_user),
      'You watched 35 ads in 3 hours. That is the most for now. You can watch more when the timer ends.');
  end if;
  if n >= _ad_window_limit() - 5 and not _ad_real_use(p_user) then
    return _ad_answer(p_user, 'allowed', null,
      'You watched a lot of ads without using FastCompute. Please take a break, or ads may be paused.');
  end if;
  return _ad_answer(p_user, 'allowed', null, null);
end $$;

-- Ends a blocked account's rentals (renting and hosting) and stops its shares taking new renters.
create or replace function public._close_account_activity(p_user uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r record;
begin
  for r in select id from rentals
            where state not in ('ended', 'out_of_credit', 'denied')
              and (renter = p_user or host_device in (select id from devices where owner = p_user)) loop
    perform _end_rental(r.id, 'ended', 'account_banned');
  end loop;
  update offers set active = false, updated_at = now()
   where active and device_id in (select id from devices where owner = p_user);
end $$;

-- Ad farming and IPs: one offence for every internet address this account claimed ads from in the last 90 days, counted
-- once per account. The 2nd blocked account on an address blocks it for 90 days; any later one blocks it for good.
create or replace function public._count_ip_offences(p_user uuid) returns jsonb
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r record;
  b ip_bans;
  ips int := 0;
  blocked int := 0;
begin
  update profiles set ip_offence_counted = true where id = p_user and not ip_offence_counted;
  if not found then
    return jsonb_build_object('ips_counted', 0, 'ips_blocked', 0);
  end if;
  for r in select distinct x.ip from (
             select ip from ad_claims where user_id = p_user and ip is not null and created_at > now() - interval '90 days'
             union
             select ip from ad_strikes where user_id = p_user and ip is not null and created_at > now() - interval '90 days') x loop
    ips := ips + 1;
    insert into ip_bans (ip, offences, reason) values (r.ip, 1, 'ad farming')
    on conflict (ip) do update set offences = ip_bans.offences + 1, updated_at = now()
    returning * into b;
    if b.offences >= 2 then
      if b.blocked_until is not null or b.offences >= 3 then
        update ip_bans set permanent = true, updated_at = now() where ip = r.ip;
      else
        update ip_bans set blocked_until = now() + interval '90 days', updated_at = now() where ip = r.ip;
      end if;
      blocked := blocked + 1;
    end if;
  end loop;
  return jsonb_build_object('ips_counted', ips, 'ips_blocked', blocked);
end $$;

-- A bot-like claim (p_reason 'volume' or 'timing'): a one-time warning or the next strike. Returns the app's answer.
create or replace function public._ad_violation(p_user uuid, p_reason text, p_ip inet) returns jsonb
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  p profiles;
  n int;
  lvl int;
  until timestamptz;
  pause timestamptz;
  why text := 'using a bot or auto-clicker for ads';
begin
  select * into p from profiles where id = p_user for update;
  select count(*) into n from ad_claims where user_id = p_user and created_at > now() - _ad_window();
  -- Strikes are forgotten 30 days after the last strike's pause or block ended (then this is a 1st strike again).
  if p.ad_strikes > 0 and coalesce(p.ad_strike_ends_at, p.ad_last_strike_at) < now() - interval '30 days' then
    update profiles set ad_strikes = 0, ad_forgiven_at = null where id = p_user returning * into p;
  end if;
  -- More than 24 hours after the last strike's pause or block ended: forgiven once per strike (a warning only).
  if p.ad_strikes > 0 and coalesce(p.ad_strike_ends_at, p.ad_last_strike_at) < now() - interval '24 hours'
     and (p.ad_forgiven_at is null or p.ad_forgiven_at < p.ad_last_strike_at) then
    -- No ads until fewer than 34 are left in the 3-hour window (too many ads) or for 5 minutes (too-perfect timing).
    pause := case when p_reason = 'volume'
                  then greatest(coalesce(_ad_window_free_at(p_user, _ad_window_limit() - 1), now()), now() + _ad_cooldown())
                  else now() + _ad_cooldown() end;
    update profiles set ad_forgiven_at = now(), next_ad_at = pause where id = p_user;
    insert into ad_strikes (user_id, kind, level, reason, ads_in_window, ip, ends_at)
    values (p_user, 'warning', 0, p_reason, n, p_ip, pause);
    return _ad_answer(p_user, 'warning', pause,
      'This looked like a bot or auto-clicker. This time it is only a warning. If it happens again, ads stop and your '
      || 'account can be blocked.');
  end if;
  lvl := p.ad_strikes + 1;
  if lvl = 1 then
    until := now() + interval '6 hours';
    update profiles set ad_strikes = 1, ad_last_strike_at = now(), ad_strike_ends_at = until, ad_ban_until = until
     where id = p_user;
  elsif lvl = 2 then
    until := now() + interval '90 days';
    update profiles set ad_strikes = 2, ad_last_strike_at = now(), ad_strike_ends_at = until, ban_until = until,
                        ban_reason = why
     where id = p_user;
  else
    until := null;
    update profiles set ad_strikes = lvl, ad_last_strike_at = now(), ad_strike_ends_at = now(),
                        banned_at = coalesce(banned_at, now()), ban_reason = coalesce(ban_reason, why)
     where id = p_user;
  end if;
  insert into ad_strikes (user_id, kind, level, reason, ads_in_window, ip, ends_at)
  values (p_user, 'strike', least(lvl, 3), p_reason, n, p_ip, until);
  if lvl >= 2 then
    perform _close_account_activity(p_user);
    perform _count_ip_offences(p_user);
  end if;
  return _ad_ban_answer(p_user);
end $$;

-- One ad claim for p_user, from the app (p_source 'app') or from Google's verified callback ('ssv'). Same rules for both.
create or replace function public._ad_claim(p_user uuid, p_ip inet, p_source text) returns jsonb
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  p profiles;
  v jsonb;
  n int;
  real_use boolean;
  newr boolean := _ad_new_rules(p_user);
begin
  select * into p from profiles where id = p_user for update;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
  if p_source = 'app' and p_ip is not null then
    update profiles set ad_last_ip = p_ip where id = p_user;
  end if;
  v := _ad_ban_answer(p_user);
  if v is not null then
    return v;
  end if;
  if p.next_ad_at > now() then
    return _ad_answer(p_user, 'cooldown_active', p.next_ad_at, 'Please wait 5 minutes between ads.');
  end if;
  v := _ad_day_answer(p_user, p_ip);  -- v15: at most 48 paid ads a day (96 per internet address), every app version
  if v is not null then
    return v;
  end if;
  if newr then
    -- v14: no 3-hour limit; after 3 hours without a real break, "Still here?" first (see ad_keep_going)
    if _ad_still_due(p_user) then
      update profiles set ad_still_asked_at = now()
       where id = p_user and (ad_still_asked_at is null or ad_still_asked_at <= coalesce(ad_keep_going_at, '-infinity'::timestamptz));
      return _ad_answer(p_user, 'still_here', null, _ad_still_text());
    end if;
  else
    select count(*) into n from ad_claims where user_id = p_user and created_at > now() - _ad_window();
    real_use := _ad_real_use(p_user);
    if n + 1 >= _ad_window_limit() and not real_use then
      return _ad_violation(p_user, 'volume', p_ip);
    end if;
    if n >= _ad_window_limit() then
      return _ad_answer(p_user, 'limit_reached', _ad_window_free_at(p_user),
        'You watched 35 ads in 3 hours. That is the most for now. You can watch more when the timer ends.');
    end if;
  end if;
  if _ad_timing_bot(p_user, greatest(p.ad_last_strike_at, p.ad_forgiven_at)) then
    return _ad_violation(p_user, 'timing', p_ip);
  end if;
  update profiles set credits_micro = credits_micro + _ad_reward_micro(), next_ad_at = now() + _ad_cooldown()
   where id = p_user returning * into p;
  insert into ledger (user_id, delta_micro, reason) values (p_user, _ad_reward_micro(), 'ad_reward');
  insert into ad_claims (user_id, ip, source) values (p_user, p_ip, p_source);
  if random() < 0.02 then
    delete from ad_claims where created_at < now() - interval '90 days';
  end if;
  return _ad_answer(p_user, 'allowed', p.next_ad_at,
    case when not newr and n + 1 >= _ad_window_limit() - 5 and not real_use
         then 'You watched a lot of ads without using FastCompute. Please take a break, or ads may be paused.' end,
    _ad_reward_micro());
end $$;

-- A host's Trust Score for one kind of thing they share (higher = shown first and recommended).
create or replace function public._host_trust(p_owner uuid, p_kind text) returns int
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select case p_kind when 'minipc' then trust_minipc when 'gpu' then trust_gpu
                                      when 'storage' then trust_storage else 0 end
                   from profiles where id = p_owner), 0)
$$;

-- Changes a Trust Score (never below 0). Gains are capped at 10 points per person per day so nobody can farm them.
create or replace function public._trust(p_user uuid, p_kind text, p_delta int, p_reason text, p_rental uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  gained int;
  d int := p_delta;
begin
  if p_user is null or d = 0 then
    return;
  end if;
  if d > 0 then
    select coalesce(sum(delta), 0) into gained from trust_events
     where user_id = p_user and delta > 0 and created_at > now() - interval '1 day';
    d := least(d, 10 - gained);
    if d <= 0 then
      return;
    end if;
  end if;
  insert into trust_events (user_id, kind, delta, reason, rental_id) values (p_user, p_kind, d, p_reason, p_rental);
  update profiles set
    trust_renter = case when p_kind = 'renter' then greatest(0, trust_renter + d) else trust_renter end,
    trust_minipc = case when p_kind = 'minipc' then greatest(0, trust_minipc + d) else trust_minipc end,
    trust_gpu = case when p_kind = 'gpu' then greatest(0, trust_gpu + d) else trust_gpu end,
    trust_storage = case when p_kind = 'storage' then greatest(0, trust_storage + d) else trust_storage end
  where id = p_user;
end $$;

-- Pays a host the credits they earned by sharing. Every 500 credits earned also gives 1 Cash hour.
-- v14: new accounts (fewer than 7 different days of use) get it 24 hours later: it waits "on hold" (held_micro and a
-- held ledger row) and counts when _release_holds finds it due, so cheated credits can be taken back before then.
drop function if exists public._pay(uuid, bigint, text, text, uuid);
create or replace function public._pay(p_user uuid, p_amount bigint, p_reason text, p_rental uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  if p_user is null or p_amount <= 0 then
    return;
  end if;
  update profiles set earned_micro = earned_micro + p_amount where id = p_user;
  if _is_new_account(p_user) then
    update profiles set held_micro = held_micro + p_amount where id = p_user;
    insert into ledger (user_id, delta_micro, reason, rental_id, hold_state, hold_until)
    values (p_user, p_amount, p_reason, p_rental, 'held', now() + interval '24 hours');
    return;
  end if;
  perform _credit_earnings(p_user, p_amount);
  insert into ledger (user_id, delta_micro, reason, rental_id) values (p_user, p_amount, p_reason, p_rental);
end $$;

-- v14: earned credits count: the credits, and every 500 credits earned also gives 1 Cash hour.
create or replace function public._credit_earnings(p_user uuid, p_amount bigint) returns void
language sql volatile set search_path = public, pg_temp as $$
  update profiles
     set credits_micro = credits_micro + p_amount,
         cash_hours_milli = cash_hours_milli + ((cash_progress_micro + p_amount) / _cash_hour_micro()) * 1000,
         cash_progress_micro = (cash_progress_micro + p_amount) % _cash_hour_micro()
   where id = p_user
$$;

-- v14: an account is "new" until it used FastCompute on 7 different days.
create or replace function public._is_new_account(p_user uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select use_days < 7 from profiles where id = p_user), true)
$$;

-- v14: today counts as a day of using FastCompute (once a day; after 7 days the account is not new any more).
create or replace function public._note_use_day(p_user uuid) returns void
language sql volatile set search_path = public, pg_temp as $$
  update profiles set use_days = least(use_days + 1, 7), last_use_day = current_date
   where id = p_user and (last_use_day is null or last_use_day < current_date)
$$;

-- v15: only real use counts as a day of use (not just opening the app, a sync or a look at the account): credits spent
-- on a rental, earned by sharing or being the backup, or for an ad. Rentals that really ran count when they end.
create or replace function public._ledger_use_day() returns trigger
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform _note_use_day(new.user_id);
  return null;
end $$;

drop trigger if exists ledger_use_day on public.ledger;
create trigger ledger_use_day after insert on public.ledger
  for each row when (new.reason in ('rent', 'earn', 'earn_backup', 'backup_bonus', 'ad_reward'))
  execute function public._ledger_use_day();

-- v14: credits on hold that are due now (24 hours after they were earned) count.
create or replace function public._release_holds(p_user uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  total bigint;
begin
  with due as (
    update ledger set hold_state = 'released'
     where user_id = p_user and hold_state = 'held' and hold_until <= now()
    returning delta_micro)
  select coalesce(sum(delta_micro), 0) into total from due;
  if total > 0 then
    update profiles set held_micro = greatest(held_micro - total, 0) where id = p_user;
    perform _credit_earnings(p_user, total);
  end if;
end $$;

-- v14: a PC or phone code from the apps (SHA-256 in hex: 64 characters 0-9 a-f), or null.
create or replace function public._pc_code(p_code text) returns text
language sql immutable as $$
  select case when lower(trim(coalesce(p_code, ''))) ~ '^[0-9a-f]{64}$' then lower(trim(p_code)) end
$$;

-- v14: a scrambled code of an account's Google sign-in (SHA-256 of its e-mail), kept when the account is deleted.
create or replace function public._account_hash(p_user uuid) returns text
language sql stable set search_path = public, pg_temp as $$
  select encode(sha256(convert_to('fastcompute-account-v1:' || lower(trim(p.email)), 'UTF8')), 'hex')
  from profiles p where p.id = p_user and coalesce(trim(p.email), '') <> ''
$$;

-- v15: how two different accounts are linked: 'pc' (they used the same PC or phone), 'ip6' (both got their free 200
-- credits from the same IPv6 home network, /64, in the last 30 days), 'ip4' (both got them from the same IPv4 address
-- in the last 30 days; only when p_ip4), or null (not linked). See ip_gifts and _linked.
create or replace function public._link_kind(p_a uuid, p_b uuid, p_ip4 boolean default true) returns text
language sql stable set search_path = public, pg_temp as $$
  select case
    when p_a is null or p_b is null or p_a = p_b then null
    when exists (select 1 from pc_code_users x join pc_code_users y on y.code_hash = x.code_hash
                  where x.user_id = p_a and y.user_id = p_b) then 'pc'
    when exists (select 1 from ip_gifts x join ip_gifts y on y.ip = x.ip
                  where x.user_id = p_a and y.user_id = p_b and family(x.ip) = 6
                    and x.given_at > now() - interval '30 days' and y.given_at > now() - interval '30 days') then 'ip6'
    when p_ip4 and exists (select 1 from ip_gifts x join ip_gifts y on y.ip = x.ip
                  where x.user_id = p_a and y.user_id = p_b and family(x.ip) = 4
                    and x.given_at > now() - interval '30 days' and y.given_at > now() - interval '30 days') then 'ip4'
  end
$$;

-- v14: two different accounts that ever used the same PC or phone.
-- v15: or that both got their free 200 credits from the same IPv6 home network (/64) in the last 30 days. Linked
-- accounts can't rent from each other, don't see each other's shares and are never each other's backup. The same
-- IPv4 gift address does NOT count here: phone companies and schools put thousands of strangers behind one IPv4
-- address, so it only counts for the Trust Score (_trust_fair uses _link_kind).
create or replace function public._linked(p_a uuid, p_b uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select _link_kind(p_a, p_b, false) is not null
$$;

-- v15: the address to count for a caller (_client_ip): IPv6 by its /64 network (one home or phone gets a whole one),
-- null for local and private addresses (only test hubs see those; the real hub sees the public address).
create or replace function public._ip_group(p_ip inet) returns inet
language sql immutable as $$
  select case
    when p_ip is null then null
    when family(p_ip) = 4 then
      case when p_ip <<= any (array['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
                                    '172.16.0.0/12', '192.168.0.0/16']::inet[]) then null
           else set_masklen(p_ip, 32) end
    else
      case when p_ip <<= any (array['::/127', '::ffff:0:0/96', 'fc00::/7', 'fe80::/10']::inet[]) then null
           else network(set_masklen(p_ip, 64))::inet end
  end
$$;

-- v15: the free 200 credits for account p_user on PC or phone p_code (scrambled). Not before the Terms are agreed
-- (note: terms), never twice for an account, a PC or phone (pc_used) or a deleted Google account (rejoined), and at most
-- 3 per internet address in 24 hours (ip_used: more accounts from it that day start with 0; farms sign up in bursts).
create or replace function public._give_gift(p_user uuid, p_code text) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  code text := _pc_code(p_code);
  v_ip inet := _ip_group(_client_ip());
  p profiles;
  h text;
begin
  if code is null or p_user is null then
    return;
  end if;
  select * into p from profiles where id = p_user for update;
  if not found then
    return;
  end if;
  if p.gift_at is not null then
    -- They already got it (before v14, or on another PC or phone): this one's free 200 counts as used too.
    update pc_codes set gift_user = p_user, gift_at = p.gift_at where code_hash = code and gift_at is null;
    return;
  end if;
  if p.terms_version is null then
    update profiles set gift_note = 'terms' where id = p_user;
    return;
  end if;
  h := _account_hash(p_user);
  if h is not null and exists (select 1 from deleted_accounts where id_hash = h) then
    update profiles set gift_note = 'rejoined' where id = p_user;
    return;
  end if;
  if exists (select 1 from pc_codes where code_hash = code and gift_at is not null) then
    update profiles set gift_note = 'pc_used' where id = p_user;
    return;
  end if;
  if v_ip is not null then
    perform pg_advisory_xact_lock(hashtext('fastcompute-gift-ip:' || host(v_ip)));
    if (select count(*) from ip_gifts where ip = v_ip and given_at > now() - interval '24 hours') >= 3 then
      update profiles set gift_note = 'ip_used' where id = p_user;
      return;
    end if;
  end if;
  update pc_codes set gift_user = p_user, gift_at = now() where code_hash = code and gift_at is null;
  if found then
    update profiles set gift_at = now(), gift_note = null, credits_micro = credits_micro + 200000000 where id = p_user;
    insert into ledger (user_id, delta_micro, reason) values (p_user, 200000000, 'signup_bonus');
    if v_ip is not null then
      insert into ip_gifts (ip, user_id) values (v_ip, p_user);
      if random() < 0.01 then
        delete from ip_gifts where given_at < now() - interval '30 days';
      end if;
    end if;
  else
    update profiles set gift_note = 'pc_used' where id = p_user;
  end if;
end $$;

-- v14: the app said which PC or phone it runs on (p_code, scrambled). Links the account to it, and gives the free 200
-- credits when the account never got them and this PC or phone never gave them (see v14 at the tables).
-- v15: the free 200 itself is _give_gift (only after the Terms are agreed, at most 2 per internet address).
create or replace function public._note_pc(p_user uuid, p_code text) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  code text := _pc_code(p_code);
begin
  if code is null or p_user is null then
    return;
  end if;
  insert into pc_codes (code_hash) values (code) on conflict (code_hash) do nothing;
  insert into pc_code_users (code_hash, user_id) values (code, p_user)
  on conflict (code_hash, user_id) do update set last_at = now();
  perform _give_gift(p_user, code);
end $$;

create or replace function public._profile_json(p public.profiles) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', p.id, 'name', p.display_name, 'email', p.email, 'avatar_url', p.avatar_url, 'alias', p.alias,
    'credits_micro', p.credits_micro, 'earned_micro', p.earned_micro, 'spent_micro', p.spent_micro,
    'earned_today_micro', coalesce((
      select sum(delta_micro) from ledger l
      where l.user_id = p.id and l.reason in ('earn', 'earn_backup') and l.currency = 'platform'
        and l.created_at >= date_trunc('day', now())), 0),
    'cash_hours', round(p.cash_hours_milli / 1000.0, 3),
    'cash_progress_micro', p.cash_progress_micro, 'cash_hour_micro', _cash_hour_micro(),
    'standby_progress_s', p.standby_progress_s,
    'trust', p.trust_renter + p.trust_minipc + p.trust_gpu + p.trust_storage,
    'trust_by_kind', jsonb_build_object('renter', p.trust_renter, 'minipc', p.trust_minipc,
                                        'gpu', p.trust_gpu, 'storage', p.trust_storage),
    'next_ad_at', coalesce(a.ad -> 'next_ad_at', 'null'::jsonb),
    'ad', a.ad,
    'ad_reward_micro', _ad_reward_micro(),
    'fees', jsonb_build_object('platform', _fee(), 'gpu_pro', (select m.gpu_pro_fee from hub_meta m where m.id = 1)),  -- v15: gpu_pro, see _fee_for
    'terms_version', p.terms_version, 'terms_accepted_at', p.terms_accepted_at, 'age_group', p.age_group,
    'public_name', p.public_name,
    -- v14: credits earned by sharing that are on hold (new accounts get them 24 hours later): how many, when the first
    -- and the last of them count; whether the free 200 credits came (note: pc_used | rejoined | needs_update; v15 also
    -- terms | ip_used, and text: why, in simple words); new account.
    'held_micro', p.held_micro,
    'held_next_at', (select min(l.hold_until) from ledger l where l.user_id = p.id and l.hold_state = 'held'),
    'held_until', (select max(l.hold_until) from ledger l where l.user_id = p.id and l.hold_state = 'held'),
    'gift', jsonb_build_object('given', p.gift_at is not null, 'at', p.gift_at,
                               'note', case when p.gift_at is null then coalesce(p.gift_note, 'needs_update') end,
                               'text', case when p.gift_at is null then case coalesce(p.gift_note, 'needs_update')
                                 when 'terms' then 'Agree to the Terms to get your free 200 credits.'
                                 when 'ip_used' then 'Too many new accounts got free credits on this internet connection today. Open FastCompute again tomorrow to get your free 200 credits.'
                                 when 'pc_used' then 'This PC or phone already gave its free 200 credits to another account, so this one starts with 0.'
                                 when 'rejoined' then 'This Google account already got its free 200 credits before, so it starts with 0.'
                                 else 'Update the app to get your free 200 credits.' end end),
    'new_account', p.use_days < 7, 'use_days', p.use_days,
    -- v14: when credits were taken back for cheating (the one warning; the phone app shows it from here)
    'cheat_warned_at', p.cheat_warned_at)
  from (select _ad_state(p.id) as ad) a
$$;

-- v10: the username other people see for this account (null: they see the ID, like "Host #A7F3").
create or replace function public._public_name(p_user uuid) returns text
language sql stable set search_path = public, pg_temp as $$
  select public_name from profiles where id = p_user
$$;

-- Security fix (Dec 2026): the way in a device may publish. A plain 'tcp' ip:port would let a bad host learn the IP address
-- of a renter with Private mode on, so only the local test hub (every test PC on one machine: its auth.users has the
-- shim's provider_sub column, Supabase's has not) keeps it. An onion address must be a real (v3) one on a normal port.
-- Bad parts are dropped instead of refused, so older apps keep syncing.
create or replace function public._clean_address(p jsonb) returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  a jsonb := p;
  port text;
begin
  if a is null or jsonb_typeof(a) <> 'object' then
    return a;
  end if;
  if a ? 'tcp' and not exists (select 1 from pg_attribute
                                where attrelid = to_regclass('auth.users') and attname = 'provider_sub' and not attisdropped) then
    a := a - 'tcp';
  end if;
  if a ? 'onion' then
    port := coalesce(a ->> 'port', '443');
    if jsonb_typeof(a -> 'onion') <> 'string' or (a ->> 'onion') !~ '^[a-z2-7]{56}\.onion$'
       or not (case when port ~ '^[0-9]{1,5}$' then port::int between 1 and 65535 else false end) then
      a := a - 'onion' - 'port';
    end if;
  end if;
  return a;
end $$;

create or replace function public._device_contact(p_device uuid) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object('alias', d.alias, 'pubkey', d.pubkey, 'address', _clean_address(d.address),
                            'online', coalesce(d.last_seen > now() - interval '90 seconds', false))
  from devices d where d.id = p_device
$$;

-- Use the same backup rule in the displayed price and report_usage. Older hosts cannot confirm a copy.
create or replace function public._backup_ok(r public.rentals) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select r.standby_device is not null and (r.backup_ok_at is not null or _ver(r.backup_host_app) < _ver('0.0.2.1'))
$$;

create or replace function public._renting_json(r public.rentals) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'rental_id', r.id, 'kind', r.kind, 'state', r.state, 'epoch', r.epoch, 'spec', r.spec, 'prices', r.prices,
    'backup', r.backup, 'has_standby', r.standby_device is not null,
    'backup_charging', r.backup and coalesce(_backup_ok(r), false),
    'storage_renews_at', r.storage_period_at + interval '30 days', 'storage_period_micro', r.storage_period_micro,
    'created_at', r.created_at, 'started_at', r.started_at, 'ended_at', r.ended_at, 'end_reason', r.end_reason,
    'charged_micro', r.charged_micro, 'renter_device', r.renter_device,
    'pay_with', r.pay_with, 'purpose', r.purpose, 'request_expires_at', r.request_expires_at,
    'quit_at', r.quit_at,
    'hours_used', round(r.hours_used_milli / 1000.0, 3),
    'host_trust', _host_trust((select owner from devices where id = r.host_device), r.kind),
    'host', _device_contact(r.host_device),
    'host_name', _public_name((select owner from devices where id = r.host_device)),
    -- the rented graphics card's name (V0.0.2.0: gpu.fastcompute.internal inside the renter's computer shows it)
    'gpu_name', case when r.kind = 'gpu' then (select d.info ->> 'gpu_name' from devices d where d.id = r.host_device) end,
    -- v15: 'desktop' | 'server' for an Ubuntu PC (null: Terminal, Alpine, or an app before V0.0.2.1)
    'edition', r.edition)
$$;

create or replace function public._hosting_json(r public.rentals, p_device uuid) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'rental_id', r.id, 'kind', r.kind, 'state', r.state, 'epoch', r.epoch,
    'offer_id', case when r.host_device = p_device then r.host_offer else r.standby_offer end,
    'role', case when r.host_device = p_device then 'main' else 'standby' end,
    'spec', r.spec, 'prices', r.prices, 'backup', r.backup,
    -- Do not snapshot a disk during its first format. Renters before V0.0.2.1 never sent rental_ready.
    'renter_ready', r.ready_at is not null or _ver(r.renter_app) < _ver('0.0.2.1'),
    'created_at', r.created_at, 'started_at', r.started_at, 'ended_at', r.ended_at, 'end_reason', r.end_reason,
    'pay_with', r.pay_with, 'purpose', r.purpose, 'request_expires_at', r.request_expires_at,
    'quit_at', r.quit_at,
    'renter_alias', _renter_alias(r.id),
    'renter_name', _public_name(r.renter),
    'renter_trust', (select trust_renter from profiles where id = r.renter),
    'renter_pubkey', (select pubkey from devices where id = r.renter_device),
    'main', _device_contact(r.host_device),
    'standby', _device_contact(r.standby_device),
    'earned_micro', coalesce((
      select sum(l.delta_micro) from ledger l
      where l.rental_id = r.id and l.reason in ('earn', 'earn_backup')
        and l.user_id = (select owner from devices where id = p_device)), 0),
    -- v15: 'server' = start Ubuntu without a desktop ('desktop' or null: like before). Not why the renter rents it.
    'edition', r.edition)
$$;

create or replace function public._notify(p_user uuid, p_kind text, p_payload jsonb) returns void
language sql volatile set search_path = public, pg_temp as $$
  insert into inbox (user_id, kind, payload) select p_user, p_kind, p_payload where p_user is not null
$$;

create or replace function public._device_owner(p_device uuid) returns uuid
language sql stable set search_path = public, pg_temp as $$
  select owner from devices where id = p_device
$$;

-- Sharing, renting and ads need the Terms agreed first (the apps ask before signing in; this makes sure).
create or replace function public._require_terms(p_user uuid) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  perform 1 from profiles where id = p_user and terms_version is not null;
  if not found then
    raise exception 'please agree to the Terms first';
  end if;
end $$;

-- Sharing a PC needs the host promise ("my own PC, good cooling") at least once; the apps ask each time sharing is
-- turned on and send it with upsert_offer (p_agreed_host).
create or replace function public._require_host_rules(p_user uuid) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  perform 1 from consents where user_id = p_user and kind = 'host';
  if not found then
    raise exception 'please agree to the host rules first (in the newest FastCompute app)';
  end if;
end $$;

-- Reserves a standby (backup) host for a mini-PC rental, replacing the current one if any.
-- Never picks the main host, the current standby, p_exclude, a device of the renter or a device
-- owned by the main host's owner.
create or replace function public._pick_standby(p_rental uuid, p_exclude uuid default null) returns boolean
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
  o offers;
  host_owner uuid;
  host_private boolean;
begin
  select * into r from rentals where id = p_rental for update;
  host_owner := _device_owner(r.host_device);
  -- V0.0.2.0: a backup host that is reached the same way as the main host (Private mode on: Tor; off: the direct line)
  -- comes first, so the main host can send it backups and the renter can reach it the same way.
  host_private := coalesce((select d0.address ? 'onion' from devices d0 where d0.id = r.host_device), false);
  select o2.* into o
  from offers o2 join devices d on d.id = o2.device_id
  where o2.kind = r.kind and o2.share_as = 'pc' and o2.active
    and o2.device_id <> r.host_device
    and o2.device_id is distinct from r.standby_device
    and o2.device_id is distinct from p_exclude
    and d.owner <> r.renter and d.owner <> host_owner
    and not _linked(d.owner, r.renter)  -- v14: nor an account that used the same PC or phone as the renter
    and not _linked(d.owner, host_owner)  -- v15 (review 3): nor one linked to the main host (no real second copy)
    and _app_active(d.info ->> 'app')   -- v15: nor a PC whose app is too old to share (see hub_meta.active_min_app)
    and d.last_seen > now() - interval '90 seconds'
    and _fits(o2.cap, o2.used, r.spec)
    -- v11: a PC split into places needs a free place, and the mini-PC must fit in one place (backups don't take one,
    -- but the mini-PC takes one when it moves there)
    and (o2.slots is null or (_slots_used(o2.id) < o2.slots and _fits(_slot_cap(o2.cap, o2.slots), '{}'::jsonb, r.spec)))
    -- v12: a host before V0.0.1.9 can't start a mini-PC with 16 or more cores (see _host_max_cores)
    and (r.kind <> 'minipc' or _host_max_cores(d.info) is null or coalesce((r.spec ->> 'cores')::int, 0) <= _host_max_cores(d.info))
    -- a rental paid with Bonus hours only moves to hosts that take Bonus hours
    and (r.pay_with <> 'cash_hours' or o2.accept_cash_hours)
    -- v15: an Ubuntu Server only moves to hosts that can make Ubuntu Server (older hosts would start the desktop)
    and (r.edition is distinct from 'server' or _servers(d.info) <> '{}'::jsonb)
  -- PCs that already have the Ubuntu desktop ready come first, so a moved desktop starts quickly
  -- v15: after the way it is reached, the most trusted hosts (Trust Score as a mini-PC host) and older accounts (up to
  -- 30 days) come first, never the cheapest: a PC asking 0 credits must not win backup jobs.
  order by (coalesce(d.address ? 'onion', false) = host_private) desc,
           coalesce((select p.trust_minipc from profiles p where p.id = d.owner), 0) desc,
           not _is_new_account(d.owner) desc,
           least(coalesce((select extract(epoch from now() - p.created_at) from profiles p where p.id = d.owner), 0), 2592000) desc,
           (coalesce(d.info ->> 'ubuntu_ready', '') = 'true') desc, random()
  limit 1
  for update of o2 skip locked;
  if not found then
    return false;
  end if;

  if r.standby_offer is not null then
    update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
    perform _notify(_device_owner(r.standby_device), 'standby_released', jsonb_build_object('rental_id', r.id));
  end if;
  update offers set used = _spec_add(used, r.spec, 1) where id = o.id;
  update rentals set standby_device = o.device_id, standby_offer = o.id, standby_since = now(), backup_ok_at = null,
                     -- v15 (review 3): the main host's app version now decides _backup_ok's old-app rule
                     backup_host_app = (select case when coalesce(d0.info ->> 'app', '') ~ '^[0-9]{1,5}(\.[0-9]{1,5}){0,3}$'
                                                    then d0.info ->> 'app' end from devices d0 where d0.id = r.host_device)
   where id = r.id;
  perform _notify(_device_owner(o.device_id), 'rental_new', jsonb_build_object('rental_id', r.id, 'role', 'standby'));
  return true;
end $$;

-- Trust Score a host loses for leaving a running rental: nothing with 45+ minutes of notice, then 1 point more for
-- every 9 minutes less (60 minutes: 0, 30 minutes: -2, 10 minutes: -4, no notice: -5).
create or replace function public._quit_penalty(p_minutes numeric) returns int
language sql immutable as $$
  select case when coalesce(p_minutes, 0) >= 45 then 0
              else least(4, floor(greatest(coalesce(p_minutes, 0), 0) / 9))::int - 5 end
$$;

-- The main host leaves rental r (it moves or ends): Trust Score by how much notice the renter really got.
-- v10: storage loses at most 1 per rental (stopping right away), and nothing with any notice.
create or replace function public._quit_trust(r public.rentals) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  notice numeric := 0;
  delta int;
begin
  if r.state not in ('starting', 'active', 'failover') then
    return;
  end if;
  if r.quit_notice_at is not null then
    notice := extract(epoch from least(now(), coalesce(r.quit_at, now())) - r.quit_notice_at) / 60;
  end if;
  delta := case when r.kind = 'storage' then case when r.quit_notice_at is null then -1 else 0 end
                else _quit_penalty(notice) end;
  if delta < 0 then
    perform _trust(_device_owner(r.host_device), r.kind, delta,
                   case when r.quit_notice_at is null then 'quit_without_notice' else 'left_with_short_notice' end, r.id);
  end if;
end $$;

-- Backup hosts earn 0.25 Bonus hour for every full hour on standby. Counted per person (it adds up across rentals,
-- because backups rotate every 30 minutes), only while the backup PC is online, and never more than the real time
-- that passed (being the backup for many rentals at once does not count more than once).
create or replace function public._standby_bonus(p_device uuid, p_rental uuid, p_seconds numeric) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  owner_id uuid;
  last_at timestamptz;
  secs bigint;
  progress bigint;
  hours bigint;
begin
  if p_device is null or coalesce(p_seconds, 0) < 1 then
    return;
  end if;
  select d.owner into owner_id from devices d where d.id = p_device and d.last_seen > now() - interval '90 seconds';
  if owner_id is null then
    return;
  end if;
  select standby_counted_at into last_at from profiles where id = owner_id for update;
  secs := floor(least(p_seconds, coalesce(extract(epoch from now() - last_at), p_seconds)))::bigint;
  if secs < 1 then
    return;
  end if;
  update profiles set standby_progress_s = standby_progress_s + secs, standby_counted_at = now()
   where id = owner_id returning standby_progress_s into progress;
  hours := progress / 3600;
  if hours > 0 then
    update profiles set standby_progress_s = standby_progress_s - hours * 3600,
                        cash_hours_milli = cash_hours_milli + hours * 250
     where id = owner_id;
    insert into ledger (user_id, delta_micro, reason, rental_id, currency)
    values (owner_id, hours * 250, 'backup_bonus', p_rental, 'cash_hours');
  end if;
end $$;

-- v15: whether a rental with account p_from may raise account p_to's Trust Score: p_from is someone else (not linked
-- in any way: no shared PC or phone, and no free credits from the same internet address, IPv4 too), its account is at
-- least 7 days old, and p_to got no points from a rental with p_from in the last 7 days.
create or replace function public._trust_fair(p_to uuid, p_from uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select p_to is not null and p_from is not null and p_to <> p_from and _link_kind(p_to, p_from) is null
     and coalesce((select created_at <= now() - interval '7 days' from profiles where id = p_from), false)
     and not exists (
       select 1 from trust_events t join rentals x on x.id = t.rental_id
        where t.user_id = p_to and t.delta > 0 and t.created_at > now() - interval '7 days'
          and (x.renter = p_from or _device_owner(x.host_device) = p_from))
$$;

-- v15: storage is paid for 30 days at a time (create_rental). The host gets 1/30 of its part for every full day since
-- the 30 days started; this runs on the host's storage reports (report_usage), so only while it still has the copy.
-- After 30 days the next 30 are paid from the renter's credits; if they are not enough the rental ends
-- ('storage_unpaid', the renter can download their files until then). 3 days before that the renter is told once
-- (inbox 'storage_renew_low'). Storage rented before v15 was paid once for good and has none of this.
create or replace function public._storage_days(p_rental uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
  days int;
  next_micro bigint;
  due_micro bigint;
  first_due timestamptz;
  balance bigint;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or r.kind <> 'storage' or r.storage_period_at is null or r.state not in ('starting', 'active', 'failover') then
    return;
  end if;
  days := least(floor(extract(epoch from now() - r.storage_period_at) / 86400)::int, 30);
  if days > r.storage_days_paid then
    perform _pay(_device_owner(r.host_device),
                 floor(r.storage_host_micro * days / 30.0)::bigint - floor(r.storage_host_micro * r.storage_days_paid / 30.0)::bigint,
                 'earn', r.id);
    update rentals set storage_days_paid = days where id = r.id;
  end if;
  next_micro := _storage_once(r.prices, r.spec);
  if days >= 27 and days < 30 and r.storage_warned_at is null then
    perform _release_holds(r.renter);
    select credits_micro into balance from profiles where id = r.renter for update;
    select sum(x.storage_period_micro), min(x.storage_period_at) + interval '30 days'
      into due_micro, first_due from rentals x
     where x.renter = r.renter and x.kind = 'storage' and x.state in ('starting', 'active', 'failover')
       and x.storage_period_at <= now() - interval '27 days';
    if balance < due_micro then
      perform _notify(r.renter, 'storage_renew_low', jsonb_build_object(
        'rental_id', r.id, 'need_micro', due_micro, 'at', first_due));
      update rentals set storage_warned_at = now()
       where renter = r.renter and kind = 'storage' and state in ('starting', 'active', 'failover')
         and storage_period_at <= now() - interval '27 days' and storage_warned_at is null;
    end if;
  end if;
  if days >= 30 then
    perform _release_holds(r.renter);  -- (credits on hold that are due count, like in create_rental)
    update profiles set credits_micro = credits_micro - next_micro, spent_micro = spent_micro + next_micro
     where id = r.renter and credits_micro >= next_micro;
    if found then
      insert into ledger (user_id, delta_micro, reason, rental_id) values (r.renter, -next_micro, 'rent', r.id);
      update rentals set storage_period_at = r.storage_period_at + interval '30 days', storage_period_micro = next_micro,
                         storage_host_micro = floor(next_micro * (1 - _fee()))::bigint, storage_days_paid = 0,
                         storage_warned_at = null, charged_micro = charged_micro + next_micro
       where id = r.id;
    else
      perform _end_rental(r.id, 'ended', 'storage_unpaid');
    end if;
  end if;
end $$;

-- v15: storage paid for 30 days ends (_end_rental, row r as it was before). The host keeps what it got for the days it
-- kept the copy (and, if it is online now, every full day until now); the days not paid go back to the renter
-- ('refund': the host left, was away for 7 days, the account was deleted, ...). When the renter stops it while the host
-- is online, the host gets the rest of the 30 days at once, like before v15: it kept the space free for them.
create or replace function public._storage_settle(r public.rentals, p_reason text) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  host_on boolean;
  days int;
  back bigint;
begin
  if r.kind <> 'storage' or r.storage_period_at is null or r.state not in ('starting', 'active', 'failover') then
    return;
  end if;
  host_on := exists (select 1 from devices d where d.id = r.host_device and d.last_seen > now() - interval '15 minutes');
  days := r.storage_days_paid;
  if host_on then
    days := greatest(days, least(floor(extract(epoch from now() - r.storage_period_at) / 86400)::int, 30));
    if p_reason = 'renter_stopped' then
      days := 30;
    end if;
  end if;
  perform _pay(_device_owner(r.host_device),
               floor(r.storage_host_micro * days / 30.0)::bigint - floor(r.storage_host_micro * r.storage_days_paid / 30.0)::bigint,
               'earn', r.id);
  back := floor(r.storage_period_micro * (30 - days) / 30.0)::bigint;
  if back > 0 then
    update profiles set credits_micro = credits_micro + back, spent_micro = greatest(spent_micro - back, 0) where id = r.renter;
    insert into ledger (user_id, delta_micro, reason, rental_id) values (r.renter, back, 'refund', r.id);
  end if;
  update rentals set storage_days_paid = days, charged_micro = greatest(charged_micro - back, 0) where id = r.id;
end $$;

create or replace function public._end_rental(p_rental uuid, p_state text, p_reason text) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
  host_owner uuid;
  served boolean;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or r.state in ('ended', 'out_of_credit', 'denied') then
    return;
  end if;
  update offers set used = _spec_add(used, r.spec, -1) where id = r.host_offer;
  if r.standby_offer is not null then
    update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
  end if;
  update rentals set state = p_state, ended_at = now(), end_reason = p_reason where id = r.id;
  perform _storage_settle(r, p_reason);  -- v15: storage paid for 30 days: the host's last days, or money back
  delete from relay_signals where rental_id = r.id;  -- v14: no more connection setup for it
  perform _notify(r.renter, 'rental_ended', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  perform _notify(_device_owner(r.host_device), 'rental_ended', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  if r.standby_device is not null then
    perform _notify(_device_owner(r.standby_device), 'rental_ended', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  end if;

  -- Trust Score. Only rentals that really ran for 10+ minutes count, so nobody can farm points.
  -- v10: a storage host being offline costs nothing (the files wait until it is back).
  host_owner := _device_owner(r.host_device);
  served := r.state <> 'requested' and r.started_at is not null and r.started_at < now() - interval '10 minutes'
            and (r.kind <> 'minipc' or r.ready_at is not null);  -- v15 (review 3): a mini-PC that was never ready doesn't
  if r.state <> 'requested' and r.started_at is not null then
    perform _note_use_day(r.renter);  -- v15: a rental that really ran is a day of use for both
    perform _note_use_day(host_owner);
  end if;
  if p_reason = 'host_lost' and r.state <> 'requested' then
    if r.kind <> 'storage' then
      perform _trust(host_owner, r.kind, -5, 'went_offline', r.id);
    end if;
  elsif p_reason in ('host_stopped', 'host_left') then
    perform _quit_trust(r);
  elsif served and p_reason in ('renter_stopped', 'out_of_credit') then
    -- v15: points only come from someone else (see _trust_fair), so fake renters or hosts can't farm them.
    if _trust_fair(host_owner, r.renter) then
      perform _trust(host_owner, r.kind, 1, 'stayed_online', r.id);
      if r.pay_with = 'cash_hours' then
        perform _trust(host_owner, r.kind, 2, 'served_cash_hours', r.id);
      end if;
    end if;
    if p_reason = 'renter_stopped' and _trust_fair(r.renter, host_owner) then
      perform _trust(r.renter, 'renter', 1, 'finished_job', r.id);
    end if;
  end if;
end $$;

-- A Cash-hours request the host said no to (or did not answer in time): frees the space it held.
create or replace function public._deny_request(p_rental uuid, p_reason text) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or r.state <> 'requested' then
    return;
  end if;
  update offers set used = _spec_add(used, r.spec, -1) where id = r.host_offer;
  update rentals set state = 'denied', ended_at = now(), end_reason = p_reason where id = r.id;
  perform _notify(r.renter, 'request_denied', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
end $$;

create or replace function public._expire_requests() returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform _deny_request(r.id, 'request_expired')
  from rentals r where r.state = 'requested' and r.request_expires_at < now();
end $$;

-- Deletes what the Privacy page (docs/privacy.html) promises to keep only for a while: ad-reward IP addresses and old
-- usernames after 90 days, hub messages after 7 days, work-package logs after 30 days, and (v15) the answer to "Why are
-- you renting this?" after 90 days. device_sync (PCs) and account_overview (phones) run it now and then, so it also
-- happens when nobody watches ads or changes a username.
create or replace function public._delete_old_records() returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  delete from ad_claims where created_at < now() - interval '90 days';
  delete from public_name_log where created_at < now() - interval '90 days';
  delete from inbox where created_at < now() - interval '7 days';
  delete from package_log where created_at < now() - interval '30 days';
  delete from renter_reports where created_at < now() - interval '7 days';  -- v14
  delete from relay_signals where created_at < now() - interval '10 minutes';  -- v14
  delete from relay_tickets where expires_at < now() - interval '2 days';  -- v14
  update rentals set use_reason = null where use_reason is not null and created_at < now() - interval '90 days';  -- v15
  delete from ip_gifts where given_at < now() - interval '30 days';  -- v15: the free-credit addresses, 30 days at most
end $$;

-- Moves a rental to its standby host. Returns false if there is no online standby.
create or replace function public._failover(p_rental uuid, p_reason text) returns boolean
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or r.state in ('ended', 'out_of_credit') or r.standby_device is null then
    return false;
  end if;
  perform 1 from devices where id = r.standby_device and last_seen > now() - interval '90 seconds';
  if not found then
    return false;
  end if;

  update offers set used = _spec_add(used, r.spec, -1) where id = r.host_offer;
  update rentals
     set host_device = r.standby_device, host_offer = r.standby_offer,
         standby_device = null, standby_offer = null, standby_since = null,
         quit_notice_at = null, quit_at = null,
         epoch = epoch + 1, state = 'failover', last_report = now(),
         -- v15: the mini-PC costs nothing on the new host until the renter's app says it is ready there, and (like a
         -- new one) it ends after 45 minutes if it never is (_process_quits)
         ready_at = null, moved_at = now(), host_up_at = null
   where id = r.id;
  if p_reason = 'host_lost' then
    if r.kind <> 'storage' then
      perform _trust(_device_owner(r.host_device), r.kind, -5, 'went_offline', r.id);
    end if;
  elsif p_reason in ('host_stopped', 'host_moved') then
    perform _quit_trust(r);
  end if;
  perform _notify(r.renter, 'failover', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  perform _notify(_device_owner(r.standby_device), 'promoted', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  perform _notify(_device_owner(r.host_device), 'rental_moved', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  if r.backup then
    -- (a host that only took over for a move keeps no new backup: that rental did not pay for one)
    perform _pick_standby(r.id, r.host_device);
  end if;
  return true;
end $$;

-- The main host leaves a rental now: a waiting request is answered no, a mini-PC with a standby host moves there,
-- anything else ends. After a notice the reasons are host_moved / host_left, without one host_stopped.
create or replace function public._host_leave(p_rental uuid, p_only_due boolean default false) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
  noticed boolean;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or r.state in ('ended', 'out_of_credit', 'denied') then
    return;
  end if;
  if p_only_due and (r.quit_at is null or r.quit_at > now()) then
    return;  -- someone else already moved it, or the host changed their mind
  end if;
  if r.state = 'requested' then
    perform _deny_request(r.id, 'host_denied');
    return;
  end if;
  noticed := r.quit_notice_at is not null;
  if not _failover(r.id, case when noticed then 'host_moved' else 'host_stopped' end) then
    perform _end_rental(r.id, 'ended', case when noticed then 'host_left' else 'host_stopped' end);
  end if;
end $$;

-- Hosts that gave notice leave when their time is up (runs on every device sync).
create or replace function public._process_quits() returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform _host_leave(r.id, true)
  from rentals r
  where r.quit_at is not null and r.quit_at <= now() and r.state in ('starting', 'active', 'failover');
  -- v15: a mini-PC the renter's app never said is ready ends 45 minutes after it started, for free (it never cost
  -- anything, see report_usage), so nobody can hold a host's place without paying. After a move to another host the
  -- 45 minutes start again (moved_at).
  perform _end_rental(r.id, 'ended', 'never_ready')
  from rentals r
  where r.kind = 'minipc' and r.ready_at is null and r.state in ('starting', 'active', 'failover')
    and coalesce(r.moved_at, r.started_at, r.created_at) < now() - interval '45 minutes';
  -- v15: storage paid for 30 days at a time: a host that has been away for 7 days lost its copy. The rental ends and
  -- the days not paid go back to the renter (_storage_settle).
  perform _end_rental(r.id, 'ended', 'host_lost')
  from rentals r join devices d on d.id = r.host_device
  where r.kind = 'storage' and r.storage_period_at is not null and r.state in ('starting', 'active', 'failover')
    and coalesce(d.last_seen, 'epoch'::timestamptz) < now() - interval '7 days';
end $$;

create or replace function public._inbox_notify() returns trigger
language plpgsql as $$
begin
  perform pg_notify('fc_inbox', new.user_id::text);
  return new;
end $$;

drop trigger if exists inbox_notify on public.inbox;
create trigger inbox_notify after insert on public.inbox
  for each row execute function public._inbox_notify();

-- ===========================================================================
-- Client API (callable by signed-in users)
-- ===========================================================================

-- Creates the profile on first sign-in and refreshes name/picture.
-- v14: the free 200 credits come with the first account on a PC or phone: p_pc_code is the app's scrambled code of it
-- (see v14 at the tables; apps before V0.0.2.0 send none, so their new accounts get the 200 after updating). Every call
-- also lets credits on hold count when they are due. v15: the 200 waits until the Terms are agreed (accept_terms), and
-- opening the app is not a day of use any more.
drop function if exists public.ensure_profile();
create or replace function public.ensure_profile(p_pc_code text default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  v_email text;
  v_meta jsonb;
  v_name text;
  v_avatar text;
  p profiles;
begin
  select email, coalesce(raw_user_meta_data, '{}'::jsonb) into v_email, v_meta from auth.users where id = uid;
  v_name := left(coalesce(v_meta ->> 'full_name', v_meta ->> 'name', split_part(coalesce(v_email, ''), '@', 1)), 80);
  v_avatar := left(coalesce(v_meta ->> 'avatar_url', v_meta ->> 'picture'), 500);

  insert into profiles (id, display_name, email, avatar_url, alias, credits_micro)
  values (uid, v_name, v_email, v_avatar, _new_alias('profiles'), 0)
  on conflict (id) do nothing;
  if not found then
    update profiles set display_name = v_name, email = v_email, avatar_url = v_avatar where id = uid;
  end if;
  -- v15: opening the app is not a day of use any more (see _ledger_use_day)
  perform _note_pc(uid, p_pc_code);
  perform _release_holds(uid);
  select * into p from profiles where id = uid;
  return _profile_json(p);
end $$;

-- The person agreed to the Terms and Privacy Notice (version p_version) in the app, as an adult or as a minor whose
-- parent or guardian agreed for them. Every agreement is kept (proof of who agreed to what, and when).
create or replace function public.accept_terms(p_version text, p_age_group text, p_client text default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  v text := left(trim(coalesce(p_version, '')), 20);
  p profiles;
begin
  if v = '' then
    raise exception 'bad terms version';
  end if;
  if coalesce(p_age_group, '') not in ('adult', 'minor_with_parent') then
    raise exception 'bad age group';
  end if;
  update profiles set terms_version = v, terms_accepted_at = now(), age_group = p_age_group
   where id = uid returning * into p;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
  insert into consents (user_id, kind, version, age_group, client)
  values (uid, 'terms', v, p_age_group, left(coalesce(p_client, ''), 10));
  -- v15: the free 200 credits come once the Terms are agreed (for the PC or phone this account used last).
  perform _give_gift(uid, (select code_hash from pc_code_users where user_id = uid order by last_at desc limit 1));
  select * into p from profiles where id = uid;
  return _profile_json(p);
end $$;

-- v10: the username other people see instead of this account's ID ("Host #A7F3", "Renter #9C2B"): 3 to 20 letters,
-- numbers or _, and nobody else's (not even with other capital letters). '' or null turns it off (the ID shows again).
-- Returns the profile, like ensure_profile. At most 5 new usernames an hour; turning it off always works.
create or replace function public.set_public_name(p_name text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  n text := nullif(trim(coalesce(p_name, '')), '');
  p profiles;
begin
  select * into p from profiles where id = uid for update;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
  if n is null then
    if p.public_name is not null then
      update profiles set public_name = null where id = uid returning * into p;
    end if;
    return _profile_json(p);
  end if;
  if n !~ '^[A-Za-z0-9_]{3,20}$' then
    raise exception 'Use 3 to 20 letters, numbers or _ (no spaces).';
  end if;
  -- Not an ID look-alike ("Host_A7F3", "renter9C2B") or FastCompute itself, and nothing rude.
  -- (v15: host and renter only as a word, see below, so "ghost" or "hostel" are fine)
  if lower(n) ~ '^(host|renter)_?[0-9a-f]{4,6}$'
     or lower(n) ~ '(fuck|shit|bitch|cunt|nigger|nigga|faggot|whore|slut|penis|vagina|dildo|hitler|retard|asshole)' then
    raise exception 'Please pick a different username.';
  end if;
  -- v15: no FastCompute or staff words, even with look-alikes (0 = o, 1 = i or l, 3 = e, 4 = a, 5 = s, 7 = t):
  -- fastcompute, admin, support, official, moderator and staff anywhere (also with _ in between: "s_t_a_f_f");
  -- host, renter, mod, team and help as a word: the whole name, a part between _ ("Host_Dev", "team_fc"), or at the
  -- start before a number or a capital letter ("mod7", "TeamRocket"). "ghost", "steam" and "model" are fine.
  if exists (select 1 from unnest(array[lower(n), translate(lower(n), '013457', 'oieast'),
                                        translate(lower(n), '013457', 'oleast')]) k
              where replace(k, '_', '') ~ '(fastcompute|admin|support|official|moderator|staff)'
                 or k ~ '(^|_)(host|renter|mod|team|help)(_|$)' or k ~ '^(host|renter|mod|team|help)[0-9]')
     or n ~ '^([Hh]ost|[Rr]enter|[Mm]od|[Tt]eam|[Hh]elp)[A-Z0-9_]' then
    raise exception 'Please pick a different username.';
  end if;
  if p.public_name is distinct from n then
    if exists (select 1 from profiles where public_name is not null and lower(public_name) = lower(n) and id <> uid) then
      raise exception 'That username is taken. Try another one.';
    end if;
    if (select count(*) from public_name_log where user_id = uid and created_at > now() - interval '1 hour') >= 5 then
      raise exception 'You changed your username 5 times in the last hour. Please wait a little and try again.';
    end if;
    begin
      update profiles set public_name = n where id = uid returning * into p;
    exception when unique_violation then
      raise exception 'That username is taken. Try another one.';
    end;
    insert into public_name_log (user_id, public_name) values (uid, n);
    if random() < 0.02 then
      delete from public_name_log where created_at < now() - interval '90 days';
    end if;
  end if;
  return _profile_json(p);
end $$;

-- Registers this computer. Each (account, computer) pair has its own device key.
create or replace function public.register_device(p_pubkey text, p_name text, p_info jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  d devices;
begin
  if p_pubkey is null or length(p_pubkey) < 32 or length(p_pubkey) > 200 then
    raise exception 'bad device key';
  end if;
  if p_info is not null and (jsonb_typeof(p_info) <> 'object' or length(p_info::text) > 4000) then
    raise exception 'bad device info';
  end if;
  perform 1 from profiles where id = uid;
  if not found then
    raise exception 'call ensure_profile first';
  end if;

  select * into d from devices where pubkey = p_pubkey;
  if found then
    if d.owner <> uid then
      raise exception 'this device key belongs to another account';
    end if;
    update devices set name = left(coalesce(p_name, name), 80),
                       info = coalesce(p_info, info) || jsonb_build_object('app', coalesce(_client_version(), '')), last_seen = now()
     where id = d.id returning * into d;
  else
    insert into devices (owner, pubkey, alias, name, info, last_seen)
    values (uid, p_pubkey, _new_alias('devices'), left(coalesce(p_name, ''), 80),
            coalesce(p_info, '{}'::jsonb) || jsonb_build_object('app', coalesce(_client_version(), '')), now())
    returning * into d;
  end if;
  return jsonb_build_object('id', d.id, 'alias', d.alias);
end $$;

-- Heartbeat + everything the app needs: profile, this device's offers, rentals it hosts, rentals I rent, new inbox items.
-- v12: the device info also keeps the app version the device's app said (info ->> 'app', see _host_max_cores).
create or replace function public.device_sync(p_device uuid, p_address jsonb, p_info jsonb, p_inbox_after bigint) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  d devices;
begin
  if p_address is not null and (jsonb_typeof(p_address) <> 'object' or length(p_address::text) > 1000) then
    raise exception 'bad address';
  end if;
  p_address := _clean_address(p_address);
  if p_info is not null and (jsonb_typeof(p_info) <> 'object' or length(p_info::text) > 4000) then
    raise exception 'bad device info';
  end if;
  if p_device is not null then
    update devices
       set last_seen = now(), address = coalesce(p_address, address),
           info = coalesce(p_info, info) || jsonb_build_object('app', coalesce(_client_version(), ''))
     where id = p_device and owner = uid
    returning * into d;
    if not found then
      raise exception 'unknown device';
    end if;
  end if;
  -- v15: a sync is not a day of use any more (see _ledger_use_day)
  perform _release_holds(uid);   -- v14
  if random() < 0.02 then
    perform _delete_old_records();
  end if;
  perform _expire_requests();
  perform _process_quits();

  return jsonb_build_object(
    'now', now(),
    'profile', (select _profile_json(p) from profiles p where p.id = uid),
    'device', case when d.id is null then null else jsonb_build_object('id', d.id, 'alias', d.alias) end,
    'offers', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'kind', o.kind, 'share_as', o.share_as, 'active', o.active,
                                          'cap', o.cap, 'used', o.used, 'prices', o.prices, 'internet', o.internet,
                                          'accept_cash_hours', o.accept_cash_hours))
      from offers o where o.device_id = p_device), '[]'::jsonb),
    'hosting', coalesce((
      select jsonb_agg(_hosting_json(r, p_device) order by r.created_at)
      from rentals r
      where p_device is not null and (r.host_device = p_device or r.standby_device = p_device)
        and (r.state not in ('ended', 'out_of_credit', 'denied') or r.ended_at > now() - interval '10 minutes')), '[]'::jsonb),
    'renting', coalesce((
      select jsonb_agg(_renting_json(r) order by r.created_at)
      from rentals r
      where r.renter = uid
        and (r.state not in ('ended', 'out_of_credit', 'denied') or r.ended_at > now() - interval '1 day')), '[]'::jsonb),
    'inbox', coalesce((
      select jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'payload', i.payload, 'at', i.created_at) order by i.id)
      from inbox i where i.user_id = uid and i.id > coalesce(p_inbox_after, 0)), '[]'::jsonb),
    -- v14: is the private relay on, and how many connection setup messages wait for this PC (relay_inbox reads them)
    'relay', jsonb_build_object(
      'on', coalesce((select c.provider <> 'off' from relay_config c where c.id = 1), false),
      'waiting', case when p_device is null then 0 else (select count(*) from relay_signals s where s.to_device = p_device) end));
end $$;

-- Shares (or stops sharing) one kind of resource from a device, paid in credits. p_accept_cash_hours: people may also
-- pay with Cash hours (the host says yes to each one first and earns Trust Score for it).
-- p_share_as: 'pc' = whole PC for the Rent page, or a part for "Add to My Computer" ('ram' | 'cpu' | 'gpu' | 'storage').
-- p_agreed_host: the host-rules version the person just agreed to in the app (sent when they turn sharing on); sharing
-- needs that promise at least once. Older apps leave it out (new parameters always get a default).
-- v11: p_slots splits a whole-PC share into 1 to 4 equal places ("People at the same time", see offers.slots); only for
-- minipc 'pc' shares. Left out (older apps), the share keeps the places it has (a new share: not split, like before).
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, text, jsonb, boolean);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, text, jsonb, boolean, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text, text);
create or replace function public.upsert_offer(p_device uuid, p_kind text, p_active boolean, p_cap jsonb, p_prices jsonb, p_internet boolean,
                                               p_accept_cash_hours boolean default false, p_share_as text default 'pc',
                                               p_agreed_host text default null, p_slots int default null)
returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  o offers;
  share text := coalesce(p_share_as, 'pc');
  places int;
begin
  perform 1 from devices where id = p_device and owner = uid;
  if not found then
    raise exception 'unknown device';
  end if;
  if p_kind not in ('minipc', 'storage', 'gpu') then
    raise exception 'bad kind';
  end if;
  if not _share_as_ok(p_kind, share) then
    raise exception 'bad share type';
  end if;
  if p_kind = 'minipc' and share = 'pc' then
    places := p_slots;
    if places is not null and (places < 1 or places > 4) then
      raise exception 'Pick 1, 2, 3 or 4 people.';
    end if;
  end if;
  if coalesce(p_active, true) then  -- (turning a share OFF always works)
    perform _require_active_app();  -- v15: apps older than hub_meta.active_min_app can't share (they can still update)
    perform _require_terms(uid);
    if nullif(trim(coalesce(p_agreed_host, '')), '') is not null then
      insert into consents (user_id, kind, version, client) values (uid, 'host', left(trim(p_agreed_host), 20), 'pc');
    end if;
    perform _require_host_rules(uid);
  end if;
  insert into offers (device_id, kind, share_as, active, cap, used, prices, internet, accept_cash_hours, slots, updated_at)
  values (p_device, p_kind, share, coalesce(p_active, true), _clean_spec(p_kind, p_cap, true), _zero_spec(p_kind),
          -- (v10: a price above the limit can't stop a share being turned off: it is lowered instead)
          _clean_prices(p_kind, case when coalesce(p_active, true) then p_prices else _lower_to_caps(p_prices) end),
          coalesce(p_internet, true), coalesce(p_accept_cash_hours, false), places, now())
  on conflict (device_id, kind, share_as) do update
    set active = excluded.active, cap = excluded.cap, prices = excluded.prices,
        internet = excluded.internet, accept_cash_hours = excluded.accept_cash_hours,
        slots = coalesce(excluded.slots, offers.slots), updated_at = now()
  returning * into o;
  return jsonb_build_object('id', o.id, 'kind', o.kind, 'share_as', o.share_as, 'active', o.active, 'cap', o.cap, 'used', o.used,
                            'prices', o.prices, 'internet', o.internet, 'accept_cash_hours', o.accept_cash_hours,
                            'slots', o.slots);
end $$;

-- Online offers that can fit the request, most trusted hosts first, then cheapest. Never shows your own devices.
-- p_share_as picks whole-PC shares ('pc', the default) or one kind of part.
-- v11: a PC split into places (slots) shows its places (slots), the free ones (slots_free) and the most one person may
-- rent (slot_cap); its "available" is never more than one place. A PC whose places are all taken is not listed.
-- (slots, slots_free and slot_cap are null for offers that are not split.)
-- v12: desktop_state (idle | building | ready | error | unsupported) and desktop_pct (0..100): how far that PC is with
-- getting the Ubuntu desktop ready (apps from V0.0.1.9 send them; null for older apps). Renters may pick Ubuntu on a
-- PC that is 'building': they watch it get ready, free until it starts.
-- v13: desktops: the newer Ubuntus on that PC, { "ubuntu2604": { state, pct }, "ubuntu2610": { state, pct } } (Ubuntu
-- 26.04 / 26.10; desktop_ready/state/pct above stay Ubuntu 24.04). Only the ones that PC said something valid about.
-- v15: servers: the Ubuntu Servers (no desktop) on that PC, { "ubuntu": { state, pct }, "ubuntu2604": ...,
-- "ubuntu2610": ... } (see _servers). Empty for older hosts: they can't make a Server.
drop function if exists public.list_offers(text, jsonb, int);
create or replace function public.list_offers(p_kind text, p_need jsonb, p_limit int, p_share_as text default 'pc') returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  need jsonb;
  share text := coalesce(p_share_as, 'pc');
begin
  if p_kind not in ('minipc', 'storage', 'gpu') then
    raise exception 'bad kind';
  end if;
  if not _share_as_ok(p_kind, share) then
    raise exception 'bad share type';
  end if;
  need := _clean_spec(p_kind, coalesce(p_need, case p_kind
            when 'minipc' then '{"cores": 1, "ram_gb": 1, "disk_gb": 1}'::jsonb
            when 'storage' then '{"gb": 1}'::jsonb
            else '{}'::jsonb end), false);
  return coalesce((
    select jsonb_agg(x order by (x ->> 'trust')::int desc, (x ->> 'est_per_hour')::numeric, x ->> 'host')
    from (
      select jsonb_build_object(
        'offer_id', o.id, 'kind', o.kind, 'share_as', o.share_as, 'host', d.alias, 'online', true,
        'host_name', _public_name(d.owner),
        'fast', coalesce(d.info ->> 'accel', '') = 'whpx',
        -- How that PC can be reached (V0.0.2.0): tor = it has Private mode on (an onion address), direct = Private mode
        -- off (the direct line), relay = through the private relay. A renter with Private mode on only rents tor/relay.
        'reach', jsonb_build_object('tor', coalesce(d.address ? 'onion', false),
                                    'direct', coalesce(d.address ->> 'p2p', '') = '1',
                                    'relay', coalesce(d.address ->> 'relay', '') = '1'),
        'available', _spec_min(_spec_min(_spec_add(o.cap, o.used, -1), _slot_cap(o.cap, o.slots)),
                               case when o.kind = 'minipc' and _host_max_cores(d.info) is not null
                                    then jsonb_build_object('cores', _host_max_cores(d.info)) end),
        'slots', o.slots,
        'slots_free', case when o.slots is not null then greatest(0, o.slots - _slots_used(o.id)) end,
        'slot_cap', _slot_cap(o.cap, o.slots),
        'prices', o.prices,
        'accept_cash_hours', o.accept_cash_hours,
        'internet', o.internet,
        'gpu_name', d.info ->> 'gpu_name',
        'cpu_model', left(d.info ->> 'cpu', 80),
        'desktop_ready', coalesce(d.info ->> 'ubuntu_ready', '') = 'true',
        'desktop_state', case when d.info ->> 'ubuntu_state' in ('idle', 'building', 'ready', 'error', 'unsupported')
                              then d.info ->> 'ubuntu_state' end,
        'desktop_pct', case when coalesce(d.info ->> 'ubuntu_pct', '') ~ '^[0-9]{1,3}$'
                            then least(100, (d.info ->> 'ubuntu_pct')::int) end,
        'desktops', _desktops(d.info),
        'servers', _servers(d.info),  -- v15
        'real_desktops', _real_desktops(d.info),  -- v15
        'est_per_hour', _est_price(o.kind, o.prices, need),
        'reliability', _reliability(d.id),
        'trust', _host_trust(d.owner, o.kind),
        'trust_all', (select trust_renter + trust_minipc + trust_gpu + trust_storage from profiles where id = d.owner)) as x
      from offers o join devices d on d.id = o.device_id
      where o.kind = p_kind and o.share_as = share and o.active and d.owner <> uid
        and not _linked(d.owner, uid)  -- v14: nor of accounts that used the same PC or phone
        and _app_active(d.info ->> 'app')  -- v15: nor of PCs whose app is too old to share (see hub_meta.active_min_app)
        and d.last_seen > now() - interval '90 seconds'
        and _fits(o.cap, o.used, need)
        and (o.slots is null or (_slots_used(o.id) < o.slots and _fits(_slot_cap(o.cap, o.slots), '{}'::jsonb, need)))
        and (o.kind <> 'minipc' or _host_max_cores(d.info) is null or coalesce((need ->> 'cores')::int, 1) <= _host_max_cores(d.info))
      order by _host_trust(d.owner, o.kind) desc, _est_price(o.kind, o.prices, need), d.alias
      limit least(greatest(coalesce(p_limit, 10), 1), 50)
    ) s), '[]'::jsonb);
end $$;

-- Rents from an offer, paid in credits or Cash hours (Cash hours wait up to 10 minutes for the host to say yes).
-- p_backup reserves a standby host too (whole mini-PCs paid with credits only; +25% of the usage cost).
-- p_purpose 'ram' makes an "Add to My Computer" RAM part: the memory plus 1 free CPU core and the smallest disk.
-- p_agreed_rules: the rules version the renter agreed to just before ("I will not run anything illegal, AI deepfakes or
-- crypto-mining..."), needed for every mini-PC (whole PCs and RAM/CPU parts) and every storage rental.
-- v10: storage is paid with credits once, right here: GB x the host's price per GB (the host gets its share at once,
-- like report_usage pays for the other kinds).
-- v15: whole PCs (apps from V0.0.2.1) also say p_edition ('desktop' | 'server': Ubuntu with or without a desktop; null
-- for Terminal and Alpine) and p_use_reason (why: 'ai' | 'gaming' | 'render' | 'general'; null = skipped). A Server
-- only starts on a host that says it can make Ubuntu Server (_servers): older hosts would start the desktop.
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text, text);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text, text, text, text);
create or replace function public.create_rental(p_offer uuid, p_renter_device uuid, p_spec jsonb, p_backup boolean,
                                                p_pay_with text default 'platform', p_purpose text default null,
                                                p_agreed_rules text default null, p_edition text default null,
                                                p_use_reason text default null, p_expected_prices jsonb default null)
returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  o offers;
  d devices;
  me profiles;
  spec jsonb;
  r rentals;
  pay text := coalesce(p_pay_with, 'platform');
  purpose text;
  waiting boolean;
  once bigint := 0;
  v_wait timestamptz;  -- v15: no new mini-PC before this (2 never_ready endings)
  v_mins int;
  v_kind text;         -- v15 (review 3): the offer's kind, for the 24-hour limits
  v_when text;
  v_edition text := nullif(trim(coalesce(p_edition, '')), '');   -- v15
  v_reason text := nullif(trim(coalesce(p_use_reason, '')), ''); -- v15
begin
  perform 1 from devices where id = p_renter_device and owner = uid;
  if not found then
    raise exception 'unknown device';
  end if;
  if pay not in ('platform', 'cash_hours') then
    raise exception 'bad payment type';
  end if;
  if v_edition is not null and v_edition not in ('desktop', 'server') then
    raise exception 'bad edition';
  end if;
  if v_reason is not null and v_reason not in ('ai', 'gaming', 'render', 'general') then
    raise exception 'bad reason';
  end if;
  perform _require_terms(uid);
  perform _require_active_app();  -- v15: apps older than hub_meta.active_min_app can't rent (they can still update)
  -- v15: one rental at a time per account from here, so parallel calls can't all slip under the limits below
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || uid::text));
  v_kind := coalesce((select kind from offers where id = p_offer), '');
  -- v15: at most 3 rentals still starting (waiting for the host's yes, or a mini-PC not ready yet) and at most 8 at the
  -- same time per account, so nobody can hold many places without paying. Storage is paid in full when it starts, so
  -- it neither counts nor is held back (a computer's two storage copies come after its PC and graphics cards).
  -- Graphics cards neither count in the 3 nor are held back by it: a computer's cards come after its PC (rent-many
  -- s186: a PC with 4 cards stopped at the 3rd card), and a card costs nothing until it runs a job anyway. They do
  -- count in the 8.
  if v_kind <> 'storage' then
    if v_kind <> 'gpu' and (select count(*) from rentals x where x.renter = uid and x.kind <> 'gpu'
          and (x.state = 'requested'
               or (x.kind = 'minipc' and x.ready_at is null and x.state in ('starting', 'active', 'failover')))) >= 3 then
      raise exception 'You have 3 rentals that are still starting. Wait until one is ready, then try again.';
    end if;
    if (select count(*) from rentals x where x.renter = uid and x.kind <> 'storage'
          and x.state in ('requested', 'starting', 'active', 'failover')) >= 8 then
      raise exception 'You can have at most 8 rentals at the same time. Stop one first.';
    end if;
  end if;
  -- v15 (review): a mini-PC that never gets ready is free (it ends after 45 minutes, never_ready), so after 2 of them in
  -- 24 hours no new mini-PC (whole PC or RAM/CPU part) for this account until 24 hours after the older one. Review 3:
  -- every ending counts (also a renter that stops it before saying "ready"), but only where the host really ran it:
  -- a host reports usage only while the mini-PC runs (engine/roles/host.js measure), so its first report since the
  -- mini-PC started or moved there (host_up_at). A mini-PC the host never got running (slow Ubuntu prep, a broken host)
  -- does not count against the renter.
  -- Graphics cards: after 2 rentals in 24 hours whose GPU time the renter's app did not confirm (gpu_not_confirmed, or
  -- stopped by the renter with the host's time more than 3 minutes ahead), no new graphics card until 24 hours after
  -- the older one.
  if v_kind = 'minipc' then
    select x.ended_at + interval '24 hours' into v_wait from rentals x
     where x.renter = uid and x.kind = 'minipc' and x.ready_at is null and x.ended_at > now() - interval '24 hours'
       and x.host_up_at >= coalesce(x.moved_at, x.started_at, x.created_at)
     order by x.ended_at desc offset 1 limit 1;
  elsif v_kind = 'gpu' then
    select x.ended_at + interval '24 hours' into v_wait from rentals x
     where x.renter = uid and x.kind = 'gpu' and x.ended_at > now() - interval '24 hours'
       and (x.end_reason = 'gpu_not_confirmed'
            or (x.end_reason = 'renter_stopped' and x.gpu_host_s - (coalesce(x.gpu_renter_s, 0) * 1.05 + 2) > 180))
     order by x.ended_at desc offset 1 limit 1;
  end if;
  if v_wait is not null then
    v_mins := greatest(ceil(extract(epoch from v_wait - now()) / 60), 1)::int;
    v_when := case when v_mins >= 90 then 'about ' || round(v_mins / 60.0) || ' hours'
                   when v_mins >= 60 then 'about 1 hour'
                   when v_mins = 1 then '1 minute' else v_mins || ' minutes' end;
    if v_kind = 'gpu' then
      raise exception 'Your app did not say how long your last 2 graphics cards worked. You can rent a new one in %.', v_when;
    end if;
    raise exception 'Your last 2 computers never started. You can rent a new one in %.', v_when;
  end if;
  perform _release_holds(uid);  -- v14: credits on hold that are due count before paying
  select * into me from profiles where id = uid;

  select * into o from offers where id = p_offer for update;
  if not found or not o.active then
    raise exception 'that offer is not available any more';
  end if;
  if p_expected_prices is not null and o.prices is distinct from p_expected_prices then
    raise exception 'The price changed. Review this offer again.';
  end if;
  if o.kind in ('minipc', 'storage') and length(trim(coalesce(p_agreed_rules, ''))) = 0 then
    raise exception 'please agree to the FastCompute rules first';
  end if;
  select * into d from devices where id = o.device_id;
  if d.owner = uid then
    raise exception 'you cannot rent from yourself';
  end if;
  -- v14: accounts that used the same PC or phone count as the same person
  -- v15: so do accounts that both got their free credits on the same home internet (IPv6; see _linked)
  if _linked(d.owner, uid) then
    if _link_kind(d.owner, uid, false) = 'pc' then
      raise exception 'You cannot rent from an account that uses the same computer or phone as you.';
    end if;
    raise exception 'You can''t rent from your own account.';
  end if;
  if d.last_seen is null or d.last_seen < now() - interval '90 seconds' then
    raise exception 'that host is offline';
  end if;
  if not _app_active(d.info ->> 'app') then  -- v15: nor from a host whose app is too old to share (see hub_meta)
    raise exception 'that offer is not available any more';
  end if;
  if o.kind = 'storage' and pay <> 'platform' then
    raise exception 'Storage is paid with credits only.';
  end if;
  if pay = 'cash_hours' and not o.accept_cash_hours then
    raise exception 'this host does not take Bonus hours';
  end if;
  -- v15: a Bonus-hours request holds a place for up to 10 minutes: one waiting request per host, and at most 3 to the
  -- same host in 24 hours that it did not say yes to
  if pay = 'cash_hours' then
    if exists (select 1 from rentals x where x.renter = uid and x.host_device = d.id and x.state = 'requested') then
      raise exception 'You already asked this host. Wait for their answer.';
    end if;
    if (select count(*) from rentals x where x.renter = uid and x.host_device = d.id and x.state = 'denied'
          and x.created_at > now() - interval '24 hours') >= 3 then
      raise exception 'You asked this host 3 times today. Try another host, or try again tomorrow.';
    end if;
  end if;
  if pay = 'platform' and coalesce(me.credits_micro, 0) < 1000000 then
    raise exception 'not enough credits (you need at least 1)';
  elsif pay = 'cash_hours' and coalesce(me.cash_hours_milli, 0) < 250 then
    raise exception 'not enough Bonus hours (you need at least 15 minutes)';
  end if;

  purpose := coalesce(p_purpose, case when o.share_as in ('ram', 'cpu') then o.share_as else o.kind end);
  -- Whole-PC shares rent whole mini-PCs; RAM and CPU shares rent only that part (a RAM part's one core is free).
  if not ((o.kind = 'minipc' and purpose = case when o.share_as = 'pc' then 'minipc' else o.share_as end)
          or (o.kind <> 'minipc' and purpose = o.kind)) then
    raise exception 'bad purpose';
  end if;
  spec := _clean_spec(o.kind, p_spec, false);
  if purpose = 'ram' then
    spec := jsonb_build_object('cores', 1, 'ram_gb', spec -> 'ram_gb', 'disk_gb', 1);
  end if;
  -- v15: Desktop or Server, and why, belong to whole PCs only. A Server needs a host that can make Ubuntu Server.
  if purpose <> 'minipc' then
    v_edition := null;
    v_reason := null;
  elsif v_edition = 'server' and _servers(d.info) = '{}'::jsonb then
    raise exception 'This PC can''t make Ubuntu Server yet. Pick Desktop, or another PC.';
  end if;
  -- v11: a PC split into places takes at most that many people at once, each with at most one place.
  if o.slots is not null and purpose = 'minipc' then
    if _slots_used(o.id) >= o.slots then
      if o.slots = 1 then
        raise exception 'Someone is using this PC right now. Try again later or pick another PC.';
      end if;
      raise exception 'All % places on this PC are being used right now. Try again later or pick another PC.', o.slots;
    end if;
    if not _fits(_slot_cap(o.cap, o.slots), '{}'::jsonb, spec) then
      raise exception 'Each person can use at most % %, % GB of memory and % GB of disk on this PC.',
        _slot_cap(o.cap, o.slots) ->> 'cores',
        case when (_slot_cap(o.cap, o.slots) ->> 'cores')::int = 1 then 'core' else 'cores' end,
        _slot_cap(o.cap, o.slots) ->> 'ram_gb', _slot_cap(o.cap, o.slots) ->> 'disk_gb';
    end if;
  end if;
  if not _fits(o.cap, o.used, spec) then
    raise exception 'that host does not have enough free space';
  end if;
  -- v12: hosts before V0.0.1.9 can't start a mini-PC with 16 or more cores (see _host_max_cores)
  if o.kind = 'minipc' and _host_max_cores(d.info) is not null and coalesce((spec ->> 'cores')::int, 0) > _host_max_cores(d.info) then
    raise exception 'This PC has an older FastCompute, so it can start at most % cores. Pick % cores or fewer, or another PC.',
      _host_max_cores(d.info), _host_max_cores(d.info);
  end if;
  if o.kind = 'storage' then
    once := _storage_once(o.prices, spec);
    if coalesce(me.credits_micro, 0) < once then
      raise exception 'not enough credits (storing % GB costs %)', spec ->> 'gb', _credits_text(once);
    end if;
  end if;

  waiting := pay = 'cash_hours';
  update offers set used = _spec_add(used, spec, 1) where id = o.id;
  insert into rentals (kind, renter, renter_device, host_device, host_offer, spec, prices, backup, state,
                       pay_with, purpose, started_at, request_expires_at, agreed_rules, edition, use_reason, renter_app)
  values (o.kind, uid, p_renter_device, d.id, o.id, spec, o.prices,
          coalesce(p_backup, false) and purpose = 'minipc' and not waiting,
          case when waiting then 'requested' else 'starting' end,
          pay, purpose,
          case when waiting then null else now() end,
          case when waiting then now() + interval '10 minutes' end,
          nullif(left(trim(coalesce(p_agreed_rules, '')), 20), ''),
          v_edition, v_reason, _client_version())  -- v15 (review 3): renter_app decides the GPU rule
  returning * into r;
  if r.agreed_rules is not null then
    insert into consents (user_id, kind, version, rental_id) values (uid, 'rules', r.agreed_rules, r.id);
  end if;
  if once > 0 then
    update profiles set credits_micro = credits_micro - once, spent_micro = spent_micro + once
     where id = uid and credits_micro >= once;
    if not found then
      raise exception 'not enough credits (storing % GB costs %)', spec ->> 'gb', _credits_text(once);
    end if;
    insert into ledger (user_id, delta_micro, reason, rental_id) values (uid, -once, 'rent', r.id);
    -- v15: this pays for 30 days. The host gets its part day by day while it keeps the copy (_storage_days); days it
    -- does not keep it go back to the renter (_storage_settle).
    update rentals set charged_micro = once, storage_period_at = now(), storage_period_micro = once,
                       storage_host_micro = floor(once * (1 - _fee()))::bigint, storage_days_paid = 0
     where id = r.id;
  end if;
  if waiting then
    perform _notify(d.owner, 'rental_request', jsonb_build_object('rental_id', r.id, 'kind', r.kind));
  else
    perform _notify(d.owner, 'rental_new', jsonb_build_object('rental_id', r.id, 'role', 'main'));
    if r.backup then
      perform _pick_standby(r.id);
    end if;
  end if;
  select * into r from rentals where id = r.id;
  return _renting_json(r);
end $$;

-- Buy all the reviewed storage copies in one transaction, including when several cart rows use the same host.
create or replace function public.create_storage_rentals(p_renter_device uuid, p_copies jsonb, p_agreed_rules text,
                                                         p_pc uuid default null)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  item jsonb;
  part jsonb;
  ids jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_copies) is distinct from 'array' or jsonb_array_length(p_copies) not between 1 and 100 then
    raise exception 'Review the storage copies and their prices before renting.';
  end if;
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || uid::text));
  if p_pc is not null then
    perform 1 from rentals where id = p_pc and renter = uid and renter_device = p_renter_device
      and purpose = 'minipc' and state in ('starting', 'active', 'failover', 'requested') for update;
    if not found then
      raise exception 'The computer is no longer available. No storage was charged.';
    end if;
  end if;
  -- Renters can choose the same offers in opposite order.
  perform 1 from offers where id in (select (value ->> 'offer_id')::uuid from jsonb_array_elements(p_copies))
    order by id for update;
  for item in select value from jsonb_array_elements(p_copies) loop
    if jsonb_typeof(item -> 'cost_micro') is distinct from 'number' then
      raise exception 'Review the storage copies and their prices before renting.';
    end if;
    part := create_rental((item ->> 'offer_id')::uuid, p_renter_device, jsonb_build_object('gb', item -> 'gb'),
                          false, p_agreed_rules => p_agreed_rules);
    if (part ->> 'kind') is distinct from 'storage' or (part -> 'charged_micro') is distinct from (item -> 'cost_micro') then
      raise exception 'The storage price changed. Review the copies and price again.';
    end if;
    ids := ids || jsonb_build_array(part -> 'rental_id');
  end loop;
  if p_pc is not null and not exists (
    select 1 from rentals x join profiles p on p.id = x.renter
     where x.id = p_pc and (x.pay_with = 'cash_hours' or p.credits_micro > 0)
  ) then
    raise exception 'Leave some credits for the PC. No storage was charged.';
  end if;
  return ids;
end $$;

-- The host answers a Cash-hours request (they earn Trust Score instead of credits for it).
create or replace function public.answer_rental_request(p_rental uuid, p_accept boolean) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or _device_owner(r.host_device) is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.state <> 'requested' then
    raise exception 'that request was already answered';
  end if;
  if r.request_expires_at < now() then
    perform _deny_request(r.id, 'request_expired');
  elsif coalesce(p_accept, false) then
    perform _require_active_app();  -- v15: a host app too old to share can't take a new rental (saying no always works)
    update rentals set state = 'starting', started_at = now(), last_report = now(), request_expires_at = null where id = r.id;
    perform _notify(r.renter, 'request_accepted', jsonb_build_object('rental_id', r.id));
    perform _notify(uid, 'rental_new', jsonb_build_object('rental_id', r.id, 'role', 'main'));
  else
    perform _deny_request(r.id, 'host_denied');
  end if;
  select * into r from rentals where id = p_rental;
  return jsonb_build_object('state', r.state);
end $$;

-- Called by the main host about once a minute with measured usage since the last report.
-- Charges the renter and pays the host (and the standby its +25%) after the platform fee (50%).
-- Cash hours pay for time instead: 1 Cash hour = 1 hour of the rental, and the host earns Trust Score.
-- v10: storage reports still keep the rental going but cost nothing (storage is paid once, in create_rental).
-- Rotates the standby every 30 minutes.
create or replace function public.report_usage(p_rental uuid, p_device uuid, p_usage jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  host_owner uuid;
  standby_owner uuid;
  t_end timestamptz;
  period numeric;
  u jsonb := coalesce(p_usage, '{}'::jsonb);
  v_cpu numeric := 0; v_ram numeric := 0; v_disk numeric := 0; v_net numeric := 0; v_store numeric := 0; v_gpu numeric := 0;
  cost numeric := 0;
  premium numeric := 0;
  total bigint;
  balance bigint;
  charge bigint := 0;
  host_gross bigint := 0;
  host_part bigint := 0;
  sb_part bigint := 0;
  fee numeric;
  left_after bigint;
  gpu_gap boolean := false;
  bill_from timestamptz;          -- v15: a mini-PC is billed from here
  renter_gone boolean := false;   -- v15: an old renter app's GPU rental whose PC went silent ends
begin
  -- Lock the renter before a copy: one warning may mark several copies on simultaneous reports.
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || x.renter::text))
    from rentals x where x.id = p_rental and x.kind = 'storage' and x.host_device = p_device
      and _device_owner(p_device) = uid;
  select * into r from rentals where id = p_rental for update;
  if not found then
    raise exception 'unknown rental';
  end if;
  host_owner := _device_owner(p_device);
  if host_owner is distinct from uid or r.host_device <> p_device then
    raise exception 'not the host of this rental';
  end if;
  if jsonb_typeof(u) <> 'object' then
    raise exception 'bad usage';
  end if;
  if r.state in ('requested', 'denied') then
    return jsonb_build_object('state', r.state, 'epoch', r.epoch, 'earned_micro', 0);
  end if;

  if r.state in ('ended', 'out_of_credit') then
    -- final settlement allowed for 5 minutes after the end, up to the end time
    if r.ended_at < now() - interval '5 minutes' or r.last_report >= r.ended_at then
      return jsonb_build_object('state', r.state, 'epoch', r.epoch, 'earned_micro', 0);
    end if;
    t_end := r.ended_at;
  else
    t_end := now();
  end if;
  period := greatest(0, least(extract(epoch from t_end - r.last_report), 3600));
  -- v15: a mini-PC costs nothing while it starts: billing starts when the renter's app says it is ready (rental_ready),
  -- or at the latest 15 minutes after the host first said it runs (review 3: its first usage report since it started
  -- or moved; hosts report only while it runs), so a changed renter app can't hide its use by never saying "ready".
  if r.kind = 'minipc' then
    if r.host_up_at is null and r.state in ('starting', 'active', 'failover') then
      r.host_up_at := now();
      update rentals set host_up_at = r.host_up_at where id = r.id;
    end if;
    bill_from := least(r.ready_at, r.host_up_at + interval '15 minutes');
    if bill_from is null then
      period := 0;
    else
      period := greatest(0, least(period, extract(epoch from t_end - bill_from)));
    end if;
  end if;

  v_cpu := least(greatest(coalesce((u ->> 'cpu_core_s')::numeric, 0), 0), coalesce((r.spec ->> 'cores')::numeric, 0) * period * 1.05);
  v_ram := least(greatest(coalesce((u ->> 'ram_gb_s')::numeric, 0), 0), coalesce((r.spec ->> 'ram_gb')::numeric, 0) * period * 1.05);
  v_disk := least(greatest(coalesce((u ->> 'disk_gb_s')::numeric, 0), 0), (coalesce((r.spec ->> 'disk_gb')::numeric, 0) + 8) * period * 1.05);
  -- v14: never charged: hosts don't give internet (since V0.0.1.4 a mini-PC only uses the renter's own internet), so a
  -- changed host app can't charge for it either.
  v_net := 0;
  v_store := least(greatest(coalesce((u ->> 'stored_gb_s')::numeric, 0), 0), coalesce((r.spec ->> 'gb')::numeric, 0) * period * 1.05);
  v_gpu := least(greatest(coalesce((u ->> 'gpu_s')::numeric, 0), 0), period * 1.05);
  if r.purpose = 'ram' then
    v_cpu := greatest(v_cpu - period, 0);  -- a RAM part's one CPU core is free
  end if;
  -- v15: a GPU costs at most what the renter's app saw its jobs take (report_gpu_use), plus 5% and 2 seconds for clocks;
  -- host time reported before the renter's count came is charged later. Renter apps before V0.0.2.1 never say it:
  -- then GPU time only counts while the renter's app is open (every job comes from it). Review 3: the rule comes from
  -- the app version the renter rented with (renter_app), not from what its PC says later, and an old app's rental
  -- whose PC has been silent for 3 minutes ends ('renter_gone') instead of running on for free.
  if r.kind = 'gpu' then
    if r.gpu_renter_s is not null or coalesce(_ver(r.renter_app) >= _ver('0.0.2.1'), false) then
      update rentals set gpu_host_s = gpu_host_s + v_gpu where id = r.id;
      -- v15 (review): a renter app that does not confirm its GPU time pays nothing more, so when the host's time is
      -- more than 3 minutes ahead of what was confirmed (plus the extra above) for 2 minutes or longer, the rental
      -- ends (below); the host is paid for the confirmed time. 2 minutes: the renter's count of a long job may come
      -- a little after the host's.
      gpu_gap := r.gpu_host_s + v_gpu - (coalesce(r.gpu_renter_s, 0) * 1.05 + 2) > 180;
      update rentals set gpu_gap_at = case when gpu_gap then coalesce(gpu_gap_at, now()) end where id = r.id;
      gpu_gap := gpu_gap and r.gpu_gap_at is not null and r.gpu_gap_at <= now() - interval '2 minutes';
      v_gpu := greatest(least(r.gpu_host_s + v_gpu, coalesce(r.gpu_renter_s, 0) * 1.05 + 2) - r.gpu_billed_s, 0);
      update rentals set gpu_billed_s = gpu_billed_s + v_gpu where id = r.id;
    elsif not exists (select 1 from devices d where d.id = r.renter_device and d.last_seen > now() - interval '3 minutes') then
      v_gpu := 0;
      renter_gone := r.state in ('starting', 'active', 'failover');
    end if;
  end if;

  if r.kind = 'minipc' then
    cost := v_cpu / 3600 * (r.prices ->> 'cpu_core_h')::numeric
          + v_ram / 3600 * (r.prices ->> 'ram_gb_h')::numeric
          + v_disk / 86400 * (r.prices ->> 'disk_gb_day')::numeric
          + v_net * (r.prices ->> 'net_gb')::numeric;
  elsif r.kind = 'storage' then
    cost := 0;  -- v10: storage was paid once when it started (create_rental); nothing per day any more
  else
    cost := v_gpu / 60 * (r.prices ->> 'gpu_min')::numeric;
  end if;
  -- v15: only once the backup host really has a copy (_backup_ok); before that the renter pays no +25% either
  if r.backup and r.standby_device is not null and _backup_ok(r) then
    premium := cost * 0.25;
    standby_owner := _device_owner(r.standby_device);
  end if;

  if r.pay_with = 'cash_hours' then
    -- time-based: hours are spent in thousandths; the host is paid in Trust Score when the rental ends well.
    -- run_s = seconds the mini-PC really ran since the last report (the host measures it), so time it was not
    -- running (the renter's app was closed, a restart) is never charged. Older host apps don't send it.
    total := ceil(least(period, case when u ? 'run_s' then greatest(coalesce((u ->> 'run_s')::numeric, 0), 0) else period end)
                  * 1000 / 3600)::bigint;
    if r.kind = 'storage' then
      total := 0;  -- v10: storage is never charged per hour
    end if;
    select cash_hours_milli into balance from profiles where id = r.renter for update;
    charge := least(total, balance);
    if charge > 0 then
      update profiles set cash_hours_milli = cash_hours_milli - charge where id = r.renter;
      insert into ledger (user_id, delta_micro, reason, rental_id, currency) values (r.renter, -charge, 'rent', r.id, 'cash_hours');
    end if;
    update rentals set hours_used_milli = hours_used_milli + charge where id = r.id;
  else
    total := floor(cost + premium)::bigint;
    select credits_micro into balance from profiles where id = r.renter for update;
    charge := least(total, balance);
    if charge > 0 then
      fee := _fee_for(r.kind, r.host_device);  -- v15: lower for graphics cards on Windows 11 Pro-class hosts
      host_gross := floor(charge * cost / (cost + premium))::bigint;
      host_part := floor(host_gross * (1 - fee))::bigint;
      sb_part := floor((charge - host_gross) * (1 - fee))::bigint;
      update profiles set credits_micro = credits_micro - charge, spent_micro = spent_micro + charge where id = r.renter;
      insert into ledger (user_id, delta_micro, reason, rental_id) values (r.renter, -charge, 'rent', r.id);
      perform _pay(host_owner, host_part, 'earn', r.id);
      perform _pay(standby_owner, sb_part, 'earn_backup', r.id);
    end if;
  end if;
  left_after := balance - charge;

  -- The backup host's Bonus-hours time: only for rentals that really cost something (Bonus hours, or at least
  -- 0.1 credit per hour), so free rentals between friends can't make Bonus hours out of nothing.
  if r.standby_device is not null and _backup_ok(r) and r.state not in ('ended', 'out_of_credit') and charge > 0
     and (r.pay_with = 'cash_hours' or charge * 3600 >= 100000 * period) then
    perform _standby_bonus(r.standby_device, r.id, period);
  end if;

  insert into usage_reports (rental_id, device_id, period_s, usage, cost_micro)
  values (r.id, p_device, period,
          jsonb_build_object('cpu_core_s', v_cpu, 'ram_gb_s', v_ram, 'disk_gb_s', v_disk, 'net_gb', v_net,
                             'stored_gb_s', v_store, 'gpu_s', v_gpu),
          case when r.pay_with = 'cash_hours' then 0 else charge end);
  update rentals
     set last_report = t_end,
         charged_micro = charged_micro + case when r.pay_with = 'cash_hours' then 0 else charge end,
         state = case when state in ('starting', 'failover') then 'active' else state end
   where id = r.id;

  if r.state not in ('ended', 'out_of_credit') then
    if left_after <= 0 and r.kind <> 'storage' then  -- (storage is already paid for)
      perform _end_rental(r.id, 'out_of_credit', 'out_of_credit');
    elsif gpu_gap then
      perform _end_rental(r.id, 'ended', 'gpu_not_confirmed');  -- v15, see above
    elsif renter_gone then
      perform _end_rental(r.id, 'ended', 'renter_gone');  -- v15 (review 3), see above
    elsif r.kind = 'storage' then
      perform _storage_days(r.id);  -- v15: the host's part day by day, and the next 30 days
    elsif r.backup and r.quit_at is null and (r.standby_device is null or r.standby_since < now() - interval '30 minutes') then
      if not _pick_standby(r.id) and r.standby_device is not null then
        -- no other standby available right now: keep this one, try again in about 5 minutes
        update rentals set standby_since = now() - interval '25 minutes' where id = r.id;
      end if;
    end if;
  end if;

  select * into r from rentals where id = p_rental;
  return jsonb_build_object('state', r.state, 'epoch', r.epoch, 'earned_micro', host_part, 'currency', r.pay_with,
                            'standby', _device_contact(r.standby_device));
end $$;

-- v14: the use check. The renter's app (V0.0.2.0+) measures inside its own mini-PC how much CPU it really used
-- (p_usage: { period_s: seconds since its last report, cpu_s: CPU seconds used in them }) about every 5 minutes. Over the
-- last 30 minutes, a host that reported far more CPU use than that (more than twice it, plus a quarter of the cores and
-- at least half a core for the host's own work) goes on the cheat list once per rental. It changes no credits by itself
-- (a changed renter app could then pay nothing); a person decides (admin_credit_cheat_report, admin_take_back).
create or replace function public.report_renter_usage(p_rental uuid, p_usage jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  u jsonb := coalesce(p_usage, '{}'::jsonb);
  cores numeric;
  period numeric;
  cpu numeric;
  m_period numeric;
  m_cpu numeric;
  h_period numeric;
  h_cpu numeric;
begin
  select * into r from rentals where id = p_rental;
  if not found or r.renter <> uid then
    raise exception 'not your rental';
  end if;
  if jsonb_typeof(u) <> 'object' then
    raise exception 'bad usage';
  end if;
  if r.kind <> 'minipc' or r.state not in ('starting', 'active', 'failover') then
    return jsonb_build_object('ok', true);
  end if;
  -- v15: apps before V0.0.2.1 don't call rental_ready: their first use check (about 5 minutes after the mini-PC was
  -- ready) says it instead
  if r.ready_at is null then
    update rentals set ready_at = now() where id = r.id and ready_at is null;
  end if;
  cores := coalesce((r.spec ->> 'cores')::numeric, 0);
  period := least(greatest(coalesce((u ->> 'period_s')::numeric, 0), 0), 3600);
  cpu := least(greatest(coalesce((u ->> 'cpu_s')::numeric, 0), 0), cores * period * 1.05);
  if period < 1 then
    return jsonb_build_object('ok', true);
  end if;
  insert into renter_reports (rental_id, period_s, cpu_s) values (r.id, period, cpu);
  select coalesce(sum(period_s), 0), coalesce(sum(cpu_s), 0) into m_period, m_cpu
    from renter_reports where rental_id = r.id and created_at > now() - interval '30 minutes';
  select coalesce(sum(period_s), 0), coalesce(sum((usage ->> 'cpu_core_s')::numeric), 0) into h_period, h_cpu
    from usage_reports where rental_id = r.id and device_id = r.host_device and created_at > now() - interval '30 minutes';
  if m_period >= 1200 and h_period >= 1200
     and h_cpu / h_period > 2 * (m_cpu / m_period) + greatest(0.5, cores * 0.25) then
    insert into cheat_flags (user_id, kind, rental_id, details)
    values (_device_owner(r.host_device), 'use_mismatch', r.id, jsonb_build_object(
      'host_cores_busy', round(h_cpu / h_period, 2), 'renter_cores_busy', round(m_cpu / m_period, 2), 'cores', cores,
      'renter', r.renter, 'charged_micro', r.charged_micro))
    on conflict (rental_id, kind) where rental_id is not null do nothing;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- v15: the renter's app (V0.0.2.1+) says its mini-PC is ready (logged in and unlocked) on the host of epoch p_epoch.
-- A mini-PC costs nothing before that (report_usage); one that is never ready ends after 45 minutes (_end_never_ready).
create or replace function public.rental_ready(p_rental uuid, p_epoch int default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or r.renter is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.kind = 'minipc' and r.state in ('starting', 'active', 'failover') and r.ready_at is null
     and (p_epoch is null or p_epoch = r.epoch) then
    update rentals set ready_at = now() where id = r.id;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- v15: the renter's app (V0.0.2.1+) says how long one GPU job took as it saw it (p_gpu_s, at most 300 seconds: the
-- longest job), for a GPU it rents that runs or ended in the last 5 minutes. report_usage charges the host's time only
-- up to all of these (plus a little for clocks).
create or replace function public.report_gpu_use(p_rental uuid, p_gpu_s numeric) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or r.renter is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.kind <> 'gpu' or not (r.state in ('starting', 'active', 'failover') or r.ended_at > now() - interval '5 minutes') then
    return jsonb_build_object('ok', false);
  end if;
  update rentals set gpu_renter_s = coalesce(gpu_renter_s, 0) + least(greatest(coalesce(p_gpu_s, 0), 0), 300)
   where id = r.id;
  return jsonb_build_object('ok', true);
end $$;

-- v15: the main host's app (V0.0.2.1+) says its backup host (p_standby_key: that PC's key; null: the current one)
-- answered that it saved its copy of the mini-PC. Only from then on the backup host earns its +25% and Bonus hours
-- (_backup_ok). A copy for a backup host that was replaced meanwhile counts for nothing.
create or replace function public.backup_received(p_rental uuid, p_standby_key text default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or _device_owner(r.host_device) is distinct from uid then
    raise exception 'not the host of this rental';
  end if;
  if r.standby_device is null or r.state not in ('starting', 'active', 'failover')
     or (p_standby_key is not null
         and p_standby_key is distinct from (select d.pubkey from devices d where d.id = r.standby_device)) then
    return jsonb_build_object('ok', false);
  end if;
  if r.backup_ok_at is null then
    update rentals set backup_ok_at = now() where id = r.id;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Renter stops a rental, or a host gives it up (then it moves to the standby host if there is one).
-- (The row is locked first, so a move happening at the same moment can't send the stop to the new host.)
create or replace function public.end_rental(p_rental uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found then
    raise exception 'unknown rental';
  end if;
  if r.renter = uid then
    perform _end_rental(r.id, 'ended', case when r.state = 'requested' then 'renter_canceled' else 'renter_stopped' end);
  elsif _device_owner(r.host_device) = uid then
    perform _host_leave(r.id);
  elsif _device_owner(r.standby_device) = uid then
    -- a standby that leaves just gets replaced
    if not _pick_standby(r.id, r.standby_device) then
      update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
      update rentals set standby_device = null, standby_offer = null, standby_since = null where id = r.id;
    end if;
  else
    raise exception 'not your rental';
  end if;
  select * into r from rentals where id = p_rental;
  return jsonb_build_object('state', r.state, 'epoch', r.epoch);
end $$;

-- The main host says it will leave a rental in 10, 30 or 60 minutes ("Stop sharing" with notice). The renter is told,
-- the share takes no new renters, and a whole mini-PC gets a host to move to: it moves there by itself when the time
-- is up (paid backups keep their backup host). Leaving with 45+ minutes of notice costs no Trust Score (v10: storage
-- costs nothing with any notice).
create or replace function public.host_give_notice(p_rental uuid, p_minutes int) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  moving boolean;
begin
  if p_minutes is null or p_minutes not in (10, 30, 60) then
    raise exception 'pick 10, 30 or 60 minutes';
  end if;
  select * into r from rentals where id = p_rental for update;
  if not found or _device_owner(r.host_device) is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.state = 'requested' then
    perform _deny_request(r.id, 'host_denied');
    return jsonb_build_object('state', 'denied');
  end if;
  if r.state not in ('starting', 'active', 'failover') then
    return jsonb_build_object('state', r.state);
  end if;
  update offers set active = false, updated_at = now() where id = r.host_offer;
  if r.quit_at is null or r.quit_at > now() + p_minutes * interval '1 minute' then
    update rentals set quit_notice_at = coalesce(quit_notice_at, now()), quit_at = now() + p_minutes * interval '1 minute'
     where id = r.id;
  end if;
  if r.kind = 'minipc' and r.purpose = 'minipc' and r.standby_device is null then
    perform _pick_standby(r.id);
  end if;
  select * into r from rentals where id = p_rental;
  moving := r.standby_device is not null;
  perform _notify(r.renter, 'host_leaving', jsonb_build_object('rental_id', r.id, 'quit_at', r.quit_at, 'moving', moving));
  return jsonb_build_object('state', r.state, 'quit_at', r.quit_at, 'moving', moving,
                            'trust_change', case when r.kind = 'storage' then 0
                                                 else _quit_penalty(extract(epoch from r.quit_at - r.quit_notice_at) / 60) end);
end $$;

-- The host changed their mind ("Keep sharing"): the rental stays, and a host found only for the move is let go.
create or replace function public.host_cancel_notice(p_rental uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental for update;
  if not found or _device_owner(r.host_device) is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.quit_at is null or r.state not in ('starting', 'active', 'failover') then
    return jsonb_build_object('state', r.state);
  end if;
  update rentals set quit_notice_at = null, quit_at = null where id = r.id;
  if not r.backup and r.standby_offer is not null then
    update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
    update rentals set standby_device = null, standby_offer = null, standby_since = null where id = r.id;
    perform _notify(_device_owner(r.standby_device), 'standby_released', jsonb_build_object('rental_id', r.id));
  end if;
  perform _notify(r.renter, 'host_staying', jsonb_build_object('rental_id', r.id));
  return jsonb_build_object('state', r.state);
end $$;

-- Renter (or the standby) asks: is the main host gone? If it has been silent for 150 s, the standby takes over.
-- Without a standby, a host silent for 15 minutes ends the rental.
create or replace function public.check_failover(p_rental uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  host_seen timestamptz;
begin
  select * into r from rentals where id = p_rental for update;
  if not found then
    raise exception 'unknown rental';
  end if;
  if r.renter <> uid and _device_owner(r.standby_device) is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.state not in ('ended', 'out_of_credit', 'requested', 'denied') then
    select last_seen into host_seen from devices where id = r.host_device;
    if coalesce(host_seen, 'epoch'::timestamptz) < now() - interval '150 seconds' then
      if not _failover(r.id, 'host_lost')
         and coalesce(host_seen, 'epoch'::timestamptz) < now() - interval '15 minutes' then
        perform _end_rental(r.id, 'ended', 'host_lost');
      end if;
    end if;
  end if;
  select * into r from rentals where id = p_rental;
  return jsonb_build_object('state', r.state, 'epoch', r.epoch, 'host', _device_contact(r.host_device));
end $$;

-- Recent credit history ('cash_hours' rows count thousandths of an hour).
create or replace function public.list_ledger(p_limit int) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('delta_micro', l.delta_micro, 'reason', l.reason, 'rental_id', l.rental_id,
                                               'currency', l.currency, 'at', l.created_at,
                                               -- v14: held (on hold until hold_until) | released | taken_back | null
                                               'hold_state', l.hold_state, 'hold_until', l.hold_until) order by l.id desc), '[]'::jsonb)
  from (select * from ledger where user_id = _me() order by id desc limit least(greatest(coalesce(p_limit, 50), 1), 500)) l
$$;

-- Phone app: one rewarded ad (watched to the end) = 50 credits, then a 5 minute wait. v9: the ad-safety rules decide
-- (5 minutes apart, at most 35 in 3 hours, bot/auto-clicker strikes); the answer always has a status (see _ad_answer).
-- Blocked accounts get their block as an answer here (banned_90d / banned_permanent), not an error.
-- With hub_meta.ads_ssv on, only AdMob's verified callback pays (ssv_ad_reward): this then only tells where they stand
-- ('pending' while the reward is being checked).
-- Each paid claim keeps the internet address (IP) for 90 days so ad farms can be found (admin_ad_farm_report).
create or replace function public.claim_ad_reward() returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
  v jsonb;
begin
  if uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  perform _check_app_version();
  perform _require_active_ads();  -- v15: view-only apps can't earn from ads
  v := _ad_ban_answer(uid);
  if v is not null and v ->> 'status' <> 'banned_6h' then
    return v;
  end if;
  perform _me();
  perform 1 from profiles where id = uid;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
  perform _require_terms(uid);
  -- v14: for AdMob's callbacks (v15: never back to an older version)
  update profiles set ad_app = _newer_version(_client_version(), ad_app) where id = uid;
  if coalesce((select m.ads_ssv from hub_meta m where m.id = 1), false) then
    update profiles set ad_last_ip = coalesce(_client_ip(), ad_last_ip) where id = uid;
    v := _ad_state(uid);
    if v ->> 'status' = 'still_here' then
      -- v15: remember it was asked, like ad_status does (ad_keep_going only counts an answer to a real question)
      update profiles set ad_still_asked_at = now()
       where id = uid and (ad_still_asked_at is null or ad_still_asked_at <= coalesce(ad_keep_going_at, '-infinity'::timestamptz));
    end if;
    if v ->> 'status' = 'allowed' then
      v := v || jsonb_build_object('status', 'pending', 'notice', 'Checking your reward. Your credits show up in a moment.');
    end if;
    return v;
  end if;
  return _ad_claim(uid, _client_ip(), 'app');
end $$;

-- v9: where this person stands with ads, before they watch one (nothing is paid). Same answer shape as claim_ad_reward.
-- Also remembers the app's internet address for AdMob's verified callbacks (they come from Google's servers).
create or replace function public.ad_status() returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
  v jsonb;
begin
  if uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  perform _check_app_version();
  perform _require_active_ads();  -- v15: view-only apps can't earn from ads
  v := _ad_ban_answer(uid);
  if v is not null and v ->> 'status' <> 'banned_6h' then
    return v;
  end if;
  perform _me();
  perform 1 from profiles where id = uid;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
  update profiles set ad_last_ip = coalesce(_client_ip(), ad_last_ip), ad_app = _newer_version(_client_version(), ad_app)
   where id = uid;
  v := _ad_state(uid);
  if v ->> 'status' = 'still_here' then
    -- v14: remember when "Still here?" was first asked (ad_keep_going checks how fast the answer came)
    update profiles set ad_still_asked_at = now()
     where id = uid and (ad_still_asked_at is null or ad_still_asked_at <= coalesce(ad_keep_going_at, '-infinity'::timestamptz));
  end if;
  return v;
end $$;

-- v14: the person tapped "Keep going" after "Still here?" (apps V0.0.2.0+): ads go on for another 3 hours. An answer
-- faster than anyone can read the question and tap (0.7 seconds after the hub first asked) looks like a bot: a strike,
-- like the other bot checks. Returns the ad answer (same shape as ad_status).
create or replace function public.ad_keep_going() returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
  p profiles;
  v jsonb;
begin
  if uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  perform _check_app_version();
  perform _require_active_ads();  -- v15: view-only apps can't earn from ads
  v := _ad_ban_answer(uid);
  if v is not null and v ->> 'status' <> 'banned_6h' then
    return v;
  end if;
  perform _me();
  select * into p from profiles where id = uid for update;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
  perform _require_terms(uid);
  -- v15: a tap only counts while "Still here?" is really open; otherwise nothing changes (a script can't tap early)
  if p.ad_still_asked_at is null or p.ad_still_asked_at <= coalesce(p.ad_keep_going_at, '-infinity'::timestamptz) then
    v := _ad_state(uid);
    if v ->> 'status' = 'still_here' then
      update profiles set ad_still_asked_at = now() where id = uid;  -- asked now: the next tap answers it
    end if;
    return v;
  end if;
  if now() - p.ad_still_asked_at < interval '700 milliseconds' then
    return _ad_violation(uid, 'tap', _client_ip());
  end if;
  update profiles set ad_keep_going_at = now(), ad_app = _newer_version(_client_version(), ad_app) where id = uid;
  return _ad_state(uid);
end $$;

-- v9: AdMob server-side verification. The admob-ssv Edge Function calls this (service role only, never the apps)
-- after checking Google's signature. Each AdMob transaction pays at most once, by the same rules as the apps' claims.
create or replace function public.ssv_ad_reward(p_transaction text, p_user uuid, p_ad_unit text default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v jsonb;
  addr inet;
begin
  if coalesce(length(p_transaction), 0) not between 1 and 200 then
    raise exception 'bad transaction id';
  end if;
  insert into ad_ssv_rewards (transaction_id, user_id, ad_unit, status)
  values (p_transaction, (select id from profiles where id = p_user), left(p_ad_unit, 200), 'received')
  on conflict (transaction_id) do nothing;
  if not found then
    return jsonb_build_object('status', 'duplicate');
  end if;
  if not exists (select 1 from profiles where id = p_user and terms_version is not null) then
    update ad_ssv_rewards set status = 'unknown_user' where transaction_id = p_transaction;
    return jsonb_build_object('status', 'unknown_user');
  end if;
  select ad_last_ip into addr from profiles where id = p_user;
  -- v15: nothing for an app that can't earn from ads (view only: below hub_meta.active_min_app). AdMob's call has no app
  -- version: the newest one the phone app said at an ad call counts (ad_status, claim_ad_reward), and those calls refuse
  -- view-only apps, so they never record one. And nothing while the app's internet address is not known (the 96 per
  -- address limit and the ad-farm checks need it; the app's ad_status says it before every ad).
  if not _app_active((select ad_app from profiles where id = p_user)) then
    v := jsonb_build_object('status', 'too_old');
  elsif addr is null then
    v := jsonb_build_object('status', 'no_ip');
  elsif exists (select 1 from ip_bans where ip = addr and (permanent or blocked_until > now())) then
    v := jsonb_build_object('status', 'ip_blocked');
  else
    v := _ad_claim(p_user, addr, 'ssv');
  end if;
  update ad_ssv_rewards set status = v ->> 'status' where transaction_id = p_transaction;
  return v;
end $$;

-- "Add to My Computer": the renter's app logs work packages for monitoring (sizes and times only, never contents).
create or replace function public.log_package(p_rental uuid, p_package_id text, p_tool text, p_state text,
                                              p_bytes bigint, p_seconds numeric) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
begin
  perform 1 from rentals where id = p_rental and renter = uid;
  if not found then
    raise exception 'not your rental';
  end if;
  if coalesce(length(p_package_id), 0) not between 1 and 64 or coalesce(length(p_tool), 0) not between 1 and 32
     or coalesce(length(p_state), 0) not between 1 and 32 then
    raise exception 'bad package';
  end if;
  insert into package_log (rental_id, user_id, package_id, tool, state, bytes, seconds)
  values (p_rental, uid, p_package_id, p_tool, p_state,
          least(greatest(coalesce(p_bytes, 0), 0), 10000000000000), least(greatest(coalesce(p_seconds, 0), 0), 10000000));
  if random() < 0.02 then
    delete from package_log where created_at < now() - interval '30 days';
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Why my Trust Score changed.
create or replace function public.list_trust_events(p_limit int) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind', t.kind, 'delta', t.delta, 'reason', t.reason, 'at', t.created_at)
                            order by t.id desc), '[]'::jsonb)
  from (select * from trust_events where user_id = _me() order by id desc limit least(greatest(coalesce(p_limit, 50), 1), 200)) t
$$;

-- Phone app: everything about my account in one call.
create or replace function public.account_overview() returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
begin
  -- v15: looking at the account is not a day of use any more (see _ledger_use_day)
  perform _release_holds(uid);   -- v14
  if random() < 0.02 then
    perform _delete_old_records();
  end if;
  perform _expire_requests();
  perform _process_quits();
  return jsonb_build_object(
    'now', now(),
    'profile', (select _profile_json(p) from profiles p where p.id = uid),
    'sharing', coalesce((
      select jsonb_agg(jsonb_build_object(
        'device', d.alias, 'device_name', d.name,
        'online', coalesce(d.last_seen > now() - interval '90 seconds', false),
        'kind', o.kind, 'share_as', o.share_as, 'active', o.active, 'accept_cash_hours', o.accept_cash_hours,
        'cap', o.cap, 'used', o.used) order by d.alias, o.kind, o.share_as)
      from offers o join devices d on d.id = o.device_id where d.owner = uid), '[]'::jsonb),
    'hosting', coalesce((
      select jsonb_agg(jsonb_build_object(
        'rental_id', r.id, 'kind', r.kind, 'purpose', r.purpose, 'state', r.state,
        'role', case when d.id = r.host_device then 'main' else 'standby' end,
        'device', d.alias, 'renter', _renter_alias(r.id), 'renter_name', _public_name(r.renter),
        'renter_trust', (select trust_renter from profiles where id = r.renter),
        'spec', r.spec, 'pay_with', r.pay_with, 'created_at', r.created_at,
        'request_expires_at', r.request_expires_at, 'quit_at', r.quit_at,
        'earned_micro', coalesce((select sum(l.delta_micro) from ledger l
                                  where l.rental_id = r.id and l.user_id = uid and l.reason in ('earn', 'earn_backup')), 0))
        order by r.created_at desc)
      from rentals r join devices d on d.id = r.host_device or d.id = r.standby_device
      where d.owner = uid
        and (r.state not in ('ended', 'out_of_credit', 'denied') or r.ended_at > now() - interval '1 day')), '[]'::jsonb),
    'renting', coalesce((
      select jsonb_agg(jsonb_build_object(
        'rental_id', r.id, 'kind', r.kind, 'purpose', r.purpose, 'state', r.state, 'spec', r.spec,
        'host', hd.alias, 'host_name', _public_name(hd.owner),
        'host_online', coalesce(hd.last_seen > now() - interval '90 seconds', false),
        'host_trust', _host_trust(hd.owner, r.kind), 'pay_with', r.pay_with,
        'created_at', r.created_at, 'ended_at', r.ended_at, 'end_reason', r.end_reason, 'quit_at', r.quit_at,
        'charged_micro', r.charged_micro, 'hours_used', round(r.hours_used_milli / 1000.0, 3))
        order by r.created_at desc)
      from rentals r join devices hd on hd.id = r.host_device
      where r.renter = uid
        and (r.state not in ('ended', 'out_of_credit', 'denied') or r.ended_at > now() - interval '1 day')), '[]'::jsonb),
    'requests', coalesce((
      select jsonb_agg(jsonb_build_object(
        'rental_id', r.id, 'kind', r.kind, 'purpose', r.purpose, 'device', d.alias, 'renter', _renter_alias(r.id),
        'renter_name', _public_name(r.renter),
        'renter_trust', (select trust_renter from profiles where id = r.renter), 'spec', r.spec,
        'cash_hours_available', (select round(cash_hours_milli / 1000.0, 3) from profiles where id = r.renter),
        'expires_at', r.request_expires_at) order by r.created_at)
      from rentals r join devices d on d.id = r.host_device
      where d.owner = uid and r.state = 'requested'), '[]'::jsonb));
end $$;

-- Phone app: how busy the market is right now.
create or replace function public.market_stats() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
begin
  return (
    with live as (
      select o.* from offers o join devices d on d.id = o.device_id
      where o.active and d.last_seen > now() - interval '90 seconds'
    ), busy as (
      select * from rentals where state in ('starting', 'active', 'failover')
    )
    select jsonb_build_object(
      'now', now(),
      'hosts_online', (select count(distinct device_id) from live),
      'renters_active', (select count(distinct renter) from busy),
      'rentals_active', (select count(*) from busy),
      'requests_waiting', (select count(*) from rentals where state = 'requested' and request_expires_at > now()),
      'minipc', (select jsonb_build_object('offers', count(*),
          'free_cores', coalesce(sum(greatest(0, coalesce((cap ->> 'cores')::int, 0) - coalesce((used ->> 'cores')::int, 0))), 0),
          'free_ram_gb', coalesce(sum(greatest(0, coalesce((cap ->> 'ram_gb')::int, 0) - coalesce((used ->> 'ram_gb')::int, 0))), 0),
          'free_disk_gb', coalesce(sum(greatest(0, coalesce((cap ->> 'disk_gb')::int, 0) - coalesce((used ->> 'disk_gb')::int, 0))), 0))
        from live where kind = 'minipc'),
      'gpu', (select jsonb_build_object('offers', count(*),
          'free_slots', coalesce(sum(greatest(0, coalesce((cap ->> 'slots')::int, 0) - coalesce((used ->> 'slots')::int, 0))), 0))
        from live where kind = 'gpu'),
      'storage', (select jsonb_build_object('offers', count(*),
          'free_gb', coalesce(sum(greatest(0, coalesce((cap ->> 'gb')::int, 0) - coalesce((used ->> 'gb')::int, 0))), 0))
        from live where kind = 'storage'))
  );
end $$;

-- Phone app: who rents what from whom right now, and rentals that finished in the last 7 days.
-- Only aliases (v10: and the usernames people chose to show, host_name / renter_name): never real names, e-mails,
-- device ids, or other people's rental ids. Newest first.
-- p_mine = true: only rentals I rent or host (the phone's "My rentals", so a busy hub can't push them out).
drop function if exists public.market_activity(int);
create or replace function public.market_activity(p_limit int, p_mine boolean default false) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  lim int := least(greatest(coalesce(p_limit, 30), 1), 100);
  only_mine boolean := coalesce(p_mine, false);
begin
  return (
    with act as (
      select r.state, coalesce(r.started_at, r.created_at) as started, r.ended_at,
             jsonb_build_object(
               'rental_id', case when r.renter = uid or hd.owner = uid then r.id end,
               'kind', r.kind, 'purpose', r.purpose, 'host', hd.alias, 'renter', _renter_alias(r.id),
               'host_name', _public_name(hd.owner), 'renter_name', _public_name(r.renter),
               'state', r.state, 'spec', r.spec, 'pay_with', r.pay_with,
               'started_at', coalesce(r.started_at, r.created_at), 'ended_at', r.ended_at,
               'minutes', greatest(0, floor(extract(epoch from coalesce(r.ended_at, now()) - coalesce(r.started_at, r.created_at)) / 60))::int,
               'end_reason', r.end_reason,
               'mine', r.renter = uid or hd.owner = uid) as x
      from rentals r join devices hd on hd.id = r.host_device
      where (r.state in ('requested', 'starting', 'active', 'failover')
             or (r.state in ('ended', 'out_of_credit', 'denied') and r.ended_at > now() - interval '7 days'))
        and (not only_mine or r.renter = uid or hd.owner = uid)
    )
    select jsonb_build_object(
      'now', now(),
      'renting', coalesce((select jsonb_agg(a.x order by a.started desc) from (
          select x, started from act where state in ('requested', 'starting', 'active', 'failover')
          order by started desc limit lim) a), '[]'::jsonb),
      'history', coalesce((select jsonb_agg(h.x order by h.ended_at desc) from (
          select x, ended_at from act where state in ('ended', 'out_of_credit', 'denied')
          order by ended_at desc limit lim) h), '[]'::jsonb))
  );
end $$;

-- The hub's version and the app versions it serves. Callable without signing in (apps check it when they start).
create or replace function public.hub_info() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('hub', m.hub_version, 'latest', m.latest_app, 'min', m.min_app, 'download', m.download_url,
                            'support', _support_contact(), 'now', now(),
                            'relay', coalesce((select c.provider <> 'off' from relay_config c where c.id = 1), false),
                            -- v15: the oldest version that may rent and share (older ones down to min are view only),
                            -- and the platform fees (gpu_pro: for graphics cards on Windows 11 Pro-class PCs, or null)
                            'active_min', coalesce(m.active_min_app, m.min_app),
                            'fees', jsonb_build_object('platform', _fee(), 'gpu_pro', m.gpu_pro_fee))
  from hub_meta m where m.id = 1
$$;

-- ===========================================================================
-- v14: the private relay (see relay_config). A renter's app gets a relay pass (relay_ticket), the two apps pass their
-- connection setup through the hub (relay_send, relay_inbox), then everything goes PC -> relay -> PC, still inside
-- FastCompute's own end-to-end lock (the relay can't read it). Only the PCs of a running rental get passes and
-- messages for it, and when the rental ends its passes are cancelled.
-- ===========================================================================

-- Is this device one of the PCs of this rental (the renter's, the main host's or the backup host's)?
-- (coalesce: without a backup host, "in (.., null)" is null, not false.)
create or replace function public._relay_party(r public.rentals, p_device uuid) returns boolean
language sql stable as $$
  select p_device is not null and coalesce(p_device in (r.renter_device, r.host_device, r.standby_device), false)
$$;

-- One HTTP call to Cloudflare (Supabase's http extension). The tests put a fake one in its place.
create or replace function public._relay_http(p_method text, p_url text, p_token text, p_body text, p_timeout_ms int,
                                              out status int, out content text)
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  begin
    perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', p_timeout_ms::text);
  exception when others then
    null;  -- an older http extension: its own timeout
  end;
  select h.status, h.content into status, content
    from extensions.http((p_method, p_url, array[extensions.http_header('Authorization', 'Bearer ' || p_token)],
                          'application/json', p_body)::extensions.http_request) h;
exception when undefined_function or undefined_object or invalid_schema_name or undefined_table then
  raise exception 'the relay needs the http extension (Supabase: Database > Extensions > http)';
end $$;

-- A new relay pass from Cloudflare: its TURN servers (with a username and password that stop working after p_ttl s).
create or replace function public._relay_cloudflare(c public.relay_config, p_ttl int) returns jsonb
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  res record;
  list jsonb;
  servers jsonb;
begin
  select * into res from _relay_http('POST',
    format('https://rtc.live.cloudflare.com/v1/turn/keys/%s/credentials/generate-ice-servers', c.key_id),
    c.key_secret, jsonb_build_object('ttl', p_ttl)::text, 5000);
  if res.status is null or res.status not in (200, 201) then
    raise exception 'the relay said no (%)', coalesce(res.status::text, 'no answer');
  end if;
  list := res.content::jsonb -> 'iceServers';
  if jsonb_typeof(list) = 'object' then
    list := jsonb_build_array(list);  -- (Cloudflare's older answer)
  end if;
  select coalesce(jsonb_agg(s), '[]'::jsonb) into servers
    from jsonb_array_elements(coalesce(list, '[]'::jsonb)) s where s ? 'username' and s ? 'credential';
  if jsonb_array_length(servers) = 0 then
    raise exception 'the relay sent no servers';
  end if;
  return servers;
end $$;

-- Cancels Cloudflare relay passes of rentals that ended (a few at a time; the rest stop working by themselves).
create or replace function public._relay_revoke_ended(p_max int) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  c relay_config;
  t record;
begin
  select * into c from relay_config where id = 1;
  if not found or c.provider <> 'cloudflare' then
    return;
  end if;
  for t in select rt.id, rt.username from relay_tickets rt join rentals r on r.id = rt.rental_id
            where rt.revoked_at is null and rt.username is not null and rt.expires_at > now()
              and r.state in ('ended', 'out_of_credit', 'denied')
            order by rt.id limit p_max loop
    update relay_tickets set revoked_at = now() where id = t.id;
    if t.username ~ '^[A-Za-z0-9_-]{8,200}$' then
      begin
        perform _relay_http('POST', format('https://rtc.live.cloudflare.com/v1/turn/keys/%s/credentials/%s/revoke',
                                           c.key_id, t.username), c.key_secret, null, 2000);
      exception when others then
        null;  -- it stops working by itself (ttl_s)
      end;
    end if;
  end loop;
end $$;

-- A relay pass for one of my PCs in a running rental: { relay: true, ice_servers, expires_at }, or { relay: false }
-- when the relay is off or this month's limit is used up (the app uses Tor then). Up to 30 passes per PC per hour.
create or replace function public.relay_ticket(p_rental uuid, p_device uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  c relay_config;
  r rentals;
  servers jsonb;
  pass_name text;
  until timestamptz;
begin
  perform 1 from devices where id = p_device and owner = uid;
  if not found then
    raise exception 'unknown device';
  end if;
  select * into c from relay_config where id = 1;
  if not found or c.provider = 'off' then
    return jsonb_build_object('relay', false);
  end if;
  select * into r from rentals where id = p_rental;
  if not found or not _relay_party(r, p_device) then
    raise exception 'not your rental';
  end if;
  if r.state not in ('starting', 'active', 'failover') then
    raise exception 'this rental has ended';
  end if;
  if (select count(*) from relay_tickets where device_id = p_device and created_at > now() - interval '1 hour') >= 30 then
    raise exception 'Too many relay passes. Please wait a little.';
  end if;
  if c.month_gb_limit is not null
     and coalesce((select bytes from relay_usage where month = date_trunc('month', now())::date), 0)
         >= c.month_gb_limit::bigint * 1000000000 then
    return jsonb_build_object('relay', false, 'reason', 'month_limit');
  end if;
  perform _relay_revoke_ended(2);
  until := now() + make_interval(secs => c.ttl_s);
  if c.provider = 'static' then
    servers := c.static_servers;
  else
    servers := _relay_cloudflare(c, c.ttl_s);
    pass_name := servers -> 0 ->> 'username';
  end if;
  insert into relay_tickets (rental_id, device_id, username, expires_at) values (r.id, p_device, pass_name, until);
  return jsonb_build_object('relay', true, 'ice_servers', servers, 'expires_at', until);
end $$;

-- Passes a connection setup message to the other PC of a running rental (p_to: its public key).
-- p_link: the caller's random id for the connection. Up to 60 messages per PC per minute.
create or replace function public.relay_send(p_rental uuid, p_device uuid, p_to text, p_link text, p_payload jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  target devices;
  new_id bigint;
begin
  perform 1 from devices where id = p_device and owner = uid;
  if not found then
    raise exception 'unknown device';
  end if;
  if p_link is null or p_link !~ '^[0-9a-f]{8,32}$' then
    raise exception 'bad link';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' or length(p_payload::text) > 20000 then
    raise exception 'bad relay message';
  end if;
  select * into r from rentals where id = p_rental;
  if not found or not _relay_party(r, p_device) then
    raise exception 'not your rental';
  end if;
  if r.state not in ('starting', 'active', 'failover') then
    raise exception 'this rental has ended';
  end if;
  select * into target from devices where pubkey = p_to;
  if not found or target.id = p_device or not _relay_party(r, target.id) then
    raise exception 'that PC is not part of this rental';
  end if;
  if (select count(*) from relay_signals where from_device = p_device and created_at > now() - interval '1 minute') >= 60 then
    raise exception 'Too many relay messages. Please wait a little.';
  end if;
  insert into relay_signals (rental_id, from_device, to_device, to_owner, link, payload)
  values (r.id, p_device, target.id, target.owner, p_link, p_payload)
  returning id into new_id;
  perform pg_notify('fc_relay', target.owner::text);  -- (the local test hub; Supabase uses realtime)
  return jsonb_build_object('id', new_id);
end $$;

-- The connection setup messages waiting for my PC: [{ id, rental_id, from (public key), link, payload, at }].
-- p_after: the last id the app has read; those (and anything older than 5 minutes) are deleted.
create or replace function public.relay_inbox(p_device uuid, p_after bigint default 0) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
begin
  perform 1 from devices where id = p_device and owner = uid;
  if not found then
    raise exception 'unknown device';
  end if;
  delete from relay_signals
   where to_device = p_device and (id <= coalesce(p_after, 0) or created_at < now() - interval '5 minutes');
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', s.id, 'rental_id', s.rental_id, 'from', d.pubkey, 'link', s.link,
                                        'payload', s.payload, 'at', s.created_at) order by s.id)
    from relay_signals s
    join devices d on d.id = s.from_device
    join rentals r on r.id = s.rental_id
    where s.to_device = p_device and r.state in ('starting', 'active', 'failover')), '[]'::jsonb);
end $$;

-- How many bytes came to my PC through the relay since the last report (for month_gb_limit; at most 50 GB a time).
create or replace function public.relay_report(p_device uuid, p_bytes bigint) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  last_at timestamptz;
  most numeric;
begin
  select relay_reported_at into last_at from devices where id = p_device and owner = uid for update;
  if not found then
    raise exception 'unknown device';
  end if;
  if coalesce(p_bytes, 0) <= 0 then
    return;
  end if;
  -- v15: only the renter, main host or backup host of a rental that runs (or ended in the last 10 minutes) uses the
  -- relay, so nobody else can fill up the month's limit
  perform 1 from rentals r
   where (r.renter = uid or r.host_device = p_device or r.standby_device = p_device)
     and (r.state in ('starting', 'active', 'failover') or r.ended_at > now() - interval '10 minutes');
  if not found then
    return;
  end if;
  -- v15: and at most 10 MB a second since this device's last report (80 Mbit/s, more than most home internet sends;
  -- a first report counts as 5 minutes, the apps report every 5 minutes): more is lowered to that, not refused
  most := 10000000 * least(extract(epoch from now() - coalesce(last_at, now() - interval '5 minutes')), 31 * 86400);
  update devices set relay_reported_at = now() where id = p_device;
  insert into relay_usage (month, bytes)
  values (date_trunc('month', now())::date, least(p_bytes, 50000000000, floor(most)::bigint))
  on conflict (month) do update set bytes = relay_usage.bytes + excluded.bytes;
end $$;

-- SQL Editor only. Turns the relay on with a Cloudflare TURN key (Cloudflare dashboard: Realtime > TURN Server >
-- Create), tests it and says if it works:
--   select admin_set_relay('cloudflare', '<TURN key id>', '<TURN key secret>');
-- p_month_gb_limit: no more passes after this many GB in a month (Cloudflare's free part is 1,000 GB; null: no limit).
-- Off again: select admin_set_relay('off');   Local test hub: select admin_set_relay('static', null, null, '[...]');
create or replace function public.admin_set_relay(p_provider text, p_key_id text default null, p_key_secret text default null,
                                                  p_static_servers jsonb default null, p_month_gb_limit int default 900)
returns jsonb
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  c relay_config;
  kind text := lower(trim(coalesce(p_provider, '')));
  key_id text := nullif(trim(coalesce(p_key_id, '')), '');
  secret text := nullif(trim(coalesce(p_key_secret, '')), '');
begin
  if kind not in ('off', 'cloudflare', 'static') then
    raise exception 'pick off, cloudflare or static';
  end if;
  if kind = 'cloudflare' and (key_id is null or key_id !~ '^[0-9a-fA-F]{16,64}$' or secret is null or length(secret) < 20) then
    raise exception 'Paste the TURN key id and its secret from Cloudflare (Realtime > TURN Server).';
  end if;
  if kind = 'static' and (p_static_servers is null or jsonb_typeof(p_static_servers) <> 'array'
                          or jsonb_array_length(p_static_servers) = 0) then
    raise exception 'static needs a list of ice servers';
  end if;
  if p_month_gb_limit is not null and p_month_gb_limit < 1 then
    raise exception 'the monthly limit must be at least 1 GB (or null for no limit)';
  end if;
  insert into relay_config (id, provider, key_id, key_secret, static_servers, month_gb_limit, updated_at)
  values (1, kind, case when kind = 'cloudflare' then key_id end, case when kind = 'cloudflare' then secret end,
          case when kind = 'static' then p_static_servers end, p_month_gb_limit, now())
  on conflict (id) do update
    set provider = excluded.provider, key_id = excluded.key_id, key_secret = excluded.key_secret,
        static_servers = excluded.static_servers, month_gb_limit = excluded.month_gb_limit, updated_at = now()
  returning * into c;
  if kind = 'cloudflare' then
    begin
      perform _relay_cloudflare(c, 60);
    exception when others then
      update relay_config set provider = 'off', updated_at = now() where id = 1;
      return jsonb_build_object('relay', 'off', 'problem', sqlerrm);
    end;
  end if;
  return jsonb_build_object('relay', kind, 'works', kind <> 'off', 'month_gb_limit', p_month_gb_limit);
end $$;

-- SQL Editor only: is the relay on, and how much of this month's limit is used.
create or replace function public.admin_relay_status() returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'relay', coalesce((select provider from relay_config where id = 1), 'off'),
    'month_gb_limit', (select month_gb_limit from relay_config where id = 1),
    'gb_this_month', round(coalesce((select bytes from relay_usage where month = date_trunc('month', now())::date), 0) / 1e9, 2),
    'passes_today', (select count(*) from relay_tickets where created_at > now() - interval '1 day'))
$$;

-- Help: "Report a problem" (kind 'problem') or "Report a user" (kind 'report', about the other side of p_rental: the
-- host for a renter, the renter for a host). Returns { ticket: 'FC-123456' }. Up to 5 per hour.
create or replace function public.submit_ticket(p_kind text, p_text text, p_logs text default null, p_rental uuid default null,
                                                p_reason text default null, p_platform text default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  other uuid;
  c text;
begin
  if coalesce(p_kind, '') not in ('problem', 'report') then
    raise exception 'bad ticket kind';
  end if;
  if p_kind = 'problem' and length(trim(coalesce(p_text, ''))) < 3 then
    raise exception 'Please write a few words about what went wrong.';
  end if;
  if length(coalesce(p_text, '')) > 4000 then
    raise exception 'That is too long. Please keep it under 4000 letters.';
  end if;
  if length(coalesce(p_logs, '')) > 200000 then
    raise exception 'the app notes are too long';
  end if;
  perform 1 from profiles where id = uid;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
  if (select count(*) from support_tickets where user_id = uid and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'You sent 5 reports in the last hour. Please wait a little, or write to %.', _support_contact();
  end if;
  if p_kind = 'report' then
    if coalesce(p_reason, '') not in ('illegal', 'deepfake', 'mining', 'rude', 'other') then
      raise exception 'bad report reason';
    end if;
    select * into r from rentals where id = p_rental;
    if not found then
      raise exception 'unknown rental';
    end if;
    if r.renter = uid then
      other := _device_owner(r.host_device);
    elsif _device_owner(r.host_device) = uid or _device_owner(r.standby_device) = uid then
      other := r.renter;
    else
      raise exception 'unknown rental';
    end if;
  end if;
  loop
    c := 'FC-' || lpad(floor(random() * 1000000)::int::text, 6, '0');
    exit when not exists (select 1 from support_tickets where code = c);
  end loop;
  insert into support_tickets (code, user_id, kind, reason, rental_id, reported_user, app_version, platform, text, logs)
  values (c, uid, p_kind, case when p_kind = 'report' then p_reason end, case when p_kind = 'report' then p_rental end,
          other, _client_version(), left(coalesce(p_platform, ''), 10), coalesce(p_text, ''), p_logs);
  return jsonb_build_object('ticket', c);
end $$;

-- ===========================================================================
-- Admin tools: run these in the Supabase SQL Editor (the apps can't call them).
--   select * from admin_ad_farm_report();                 -- internet addresses with many accounts or ad claims
--   select admin_ban_account('someone@gmail.com');         -- permanent ban (reason 'ad farming' unless you give one)
--   select admin_ban_account('someone@gmail.com', 'hosting illegal content');
--   select admin_unban_account('someone@gmail.com');      -- also lifts a 90-day block and forgets ad strikes
--   select admin_unban_ip('1.2.3.4');
--   select * from support_tickets where status = 'open' order by created_at;   -- Help reports
--   select * from admin_ad_strikes(30);                   -- v9: bot/auto-clicker strikes and warnings (last 30 days)
--   select admin_clear_ad_strikes('someone@gmail.com');   -- v9: forget their ad strikes and lift a 6-hour ad pause
--   update hub_meta set ads_ssv = true;                   -- v9: only AdMob's verified callbacks pay (after AdMob setup)
--   select admin_delete_account('someone@gmail.com');     -- deletes an account and its data when the person asks
--                                                            (docs/delete-account.html); answer them when it is done
--   select * from admin_credit_cheat_report(7);           -- v14: credit cheats (use check, linked PCs, new accounts)
--   select admin_take_back('someone@gmail.com', 120);     -- v14: take 120 credits back: a warning, the 2nd time a ban
-- An ad-farming ban also counts an offence for every IP the account claimed ads from (last 90 days). The 2nd banned
-- account on an IP blocks that IP from FastCompute for 90 days; any later one blocks it for good.
-- ===========================================================================

create or replace function public._admin_find_user(p_who text) returns uuid
language sql stable set search_path = public, pg_temp as $$
  select id from profiles where id::text = trim(p_who) or lower(email) = lower(trim(p_who)) limit 1
$$;

create or replace function public.admin_ban_account(p_who text, p_reason text default 'ad farming') returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _admin_find_user(p_who);
  why text := coalesce(nullif(trim(p_reason), ''), 'ad farming');
  ips jsonb := jsonb_build_object('ips_counted', 0, 'ips_blocked', 0);
begin
  if uid is null then
    raise exception 'no account %', p_who;
  end if;
  update profiles set banned_at = coalesce(banned_at, now()), ban_reason = why where id = uid;
  -- Their rentals end (both renting and hosting) and their shares take no new renters.
  perform _close_account_activity(uid);
  -- Ad farming: one offence for each internet address their ad claims came from (counted once per account).
  if why = 'ad farming' then
    ips := _count_ip_offences(uid);
  end if;
  return jsonb_build_object('banned', uid, 'reason', why, 'ips_counted', (ips ->> 'ips_counted')::int,
                            'ips_blocked', (ips ->> 'ips_blocked')::int);
end $$;

create or replace function public.admin_unban_account(p_who text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _admin_find_user(p_who);
begin
  if uid is null then
    raise exception 'no account %', p_who;
  end if;
  update profiles set banned_at = null, ban_reason = null, ban_until = null, ad_ban_until = null, ad_strikes = 0,
                      ad_last_strike_at = null, ad_strike_ends_at = null, ad_forgiven_at = null
   where id = uid;
  return jsonb_build_object('unbanned', uid);
end $$;

-- v9: bot/auto-clicker strikes and warnings of the last p_days days, newest first.
create or replace function public.admin_ad_strikes(p_days int default 30)
returns table (at timestamptz, account text, kind text, level int, reason text, ads_in_window int, ip inet,
               ends_at timestamptz, strikes_now int)
language sql stable security definer set search_path = public, pg_temp as $$
  select s.created_at, coalesce(p.email, p.id::text), s.kind, s.level, s.reason, s.ads_in_window, s.ip, s.ends_at,
         p.ad_strikes
  from ad_strikes s join profiles p on p.id = s.user_id
  where s.created_at > now() - make_interval(days => greatest(coalesce(p_days, 30), 1))
  order by s.created_at desc
$$;

-- v9: forgets someone's ad strikes and lifts a 6-hour ad pause (a 90-day or permanent block: admin_unban_account).
create or replace function public.admin_clear_ad_strikes(p_who text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _admin_find_user(p_who);
begin
  if uid is null then
    raise exception 'no account %', p_who;
  end if;
  update profiles set ad_strikes = 0, ad_last_strike_at = null, ad_strike_ends_at = null, ad_forgiven_at = null,
                      ad_ban_until = null, next_ad_at = null
   where id = uid;
  return jsonb_build_object('cleared', uid);
end $$;

-- Deletes an account and its data when the person asks (docs/delete-account.html says what is deleted and kept).
-- Its running rentals (renting and hosting) end first. Deleting the sign-in account (auth.users) deletes the profile and
-- everything that belongs to it: devices, shares, rentals, credits and their history, Terms agreements, ad records,
-- reports and username history. Other people keep their own credit history (without the rental it came from).
-- Accounts banned or blocked for breaking the rules are kept until the ban ends, so a ban can't be dodged with a new
-- account: the answer then says deleted = false and why (p_even_if_banned => true deletes it anyway).
create or replace function public.admin_delete_account(p_who text, p_even_if_banned boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _admin_find_user(p_who);
  p profiles;
  r record;
  ended int := 0;
  sign_in_deleted boolean := false;
begin
  if uid is null then
    raise exception 'no account %', p_who;
  end if;
  select * into p from profiles where id = uid for update;
  if not p_even_if_banned and (p.banned_at is not null or p.ban_until > now()) then
    return jsonb_build_object('deleted', false, 'account', uid,
      'reason', case when p.banned_at is not null then 'banned for good: ' || coalesce(p.ban_reason, '')
                     else 'blocked until ' || to_char(p.ban_until, 'DD Mon YYYY') end);
  end if;
  for r in select id from rentals
            where state not in ('ended', 'out_of_credit', 'denied')
              and (renter = uid or host_device in (select id from devices where owner = uid)) loop
    perform _end_rental(r.id, 'ended', 'account_deleted');
    ended := ended + 1;
  end loop;
  -- v14: a scrambled code of the Google account (no e-mail, no name) stays, so joining again gives no new free 200.
  if _account_hash(uid) is not null then
    insert into deleted_accounts (id_hash) values (_account_hash(uid)) on conflict (id_hash) do nothing;
  end if;
  -- (A rental that only keeps its backup copy on this account's PC goes on without a backup: the database clears
  -- standby_device and standby_offer when the device is deleted.)
  begin
    delete from auth.users where id = uid;
    sign_in_deleted := found;
  exception when insufficient_privilege then
    sign_in_deleted := false;
  end;
  if not sign_in_deleted then
    -- No right to delete sign-in accounts here: delete the profile (and with it all FastCompute data). Then also delete
    -- the user in Supabase > Authentication > Users.
    delete from profiles where id = uid;
  end if;
  return jsonb_build_object('deleted', true, 'account', uid, 'email', p.email, 'rentals_ended', ended,
                            'sign_in_deleted', sign_in_deleted);
end $$;

-- Lifts an IP block and forgets its offences.
create or replace function public.admin_unban_ip(p_ip text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  delete from ip_bans where ip = trim(p_ip)::inet;
  return jsonb_build_object('unblocked', trim(p_ip), 'found', found);
end $$;

-- Internet addresses that claimed rewarded ads in the last p_days days, most accounts first.
create or replace function public.admin_ad_farm_report(p_days int default 7)
returns table (ip inet, accounts bigint, claims bigint, claims_per_day numeric, banned_accounts bigint,
               ip_offences int, ip_blocked text, last_claim timestamptz, emails text)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.ip,
         count(distinct a.user_id) as accounts,
         count(*) as claims,
         round(count(*)::numeric / greatest(coalesce(p_days, 7), 1), 1) as claims_per_day,
         count(distinct a.user_id) filter (where p.banned_at is not null) as banned_accounts,
         coalesce(max(b.offences), 0) as ip_offences,
         case when bool_or(b.permanent) then 'for good'
              when max(b.blocked_until) > now() then 'until ' || to_char(max(b.blocked_until), 'DD Mon YYYY')
              else 'no' end as ip_blocked,
         max(a.created_at) as last_claim,
         string_agg(distinct coalesce(p.email, p.id::text), ', ') as emails
  from ad_claims a
  join profiles p on p.id = a.user_id
  left join ip_bans b on b.ip = a.ip
  where a.ip is not null and a.created_at > now() - make_interval(days => greatest(coalesce(p_days, 7), 1))
  group by a.ip
  order by count(distinct a.user_id) desc, count(*) desc
$$;

-- v14: the credit cheat list of the last p_days days, newest first:
--   use_mismatch           a host reported far more CPU use than the renter's app measured (report_renter_usage)
--   linked_rental          a rental between two accounts that used the same PC or phone (started before they were linked)
--                          v15: or that got their free credits from the same internet address (details.link: pc |
--                          ip6 | ip4; ip4 ones may rent from each other, as strangers share phone company addresses)
--   new_account_one_host   a new account (under 7 days of use) that paid 50+ credits, all to one host
-- Take credits back with admin_take_back; clear a use_mismatch with: update cheat_flags set status = 'cleared' where id = ...
create or replace function public.admin_credit_cheat_report(p_days int default 7)
returns table (at timestamptz, kind text, account text, other_account text, rental_id uuid, details jsonb, status text)
language sql stable security definer set search_path = public, pg_temp as $$
  with since as (select now() - make_interval(days => greatest(coalesce(p_days, 7), 1)) as t),
  spend as (
    select r.renter, hd.owner, count(*) as rentals, sum(r.charged_micro) as charged, max(r.created_at) as last_at
      from rentals r join devices hd on hd.id = r.host_device, since
     where r.created_at > since.t and r.charged_micro > 0
     group by r.renter, hd.owner)
  select f.created_at, f.kind, coalesce(p.email, f.user_id::text), coalesce(rp.email, (f.details ->> 'renter')),
         f.rental_id, f.details, f.status
    from cheat_flags f left join profiles p on p.id = f.user_id
    left join profiles rp on rp.id::text = f.details ->> 'renter', since
   where f.created_at > since.t
  union all
  select r.created_at, 'linked_rental', coalesce(rp.email, r.renter::text), coalesce(hp.email, hp.id::text), r.id,
         jsonb_build_object('charged_micro', r.charged_micro, 'state', r.state, 'link', _link_kind(r.renter, hd.owner)), 'open'
    from rentals r join devices hd on hd.id = r.host_device
    join profiles rp on rp.id = r.renter join profiles hp on hp.id = hd.owner, since
   where r.created_at > since.t and _link_kind(r.renter, hd.owner) is not null
  union all
  select s.last_at, 'new_account_one_host', coalesce(rp.email, s.renter::text), coalesce(hp.email, s.owner::text), null::uuid,
         jsonb_build_object('rentals', s.rentals, 'charged_micro', s.charged), 'open'
    from spend s join profiles rp on rp.id = s.renter join profiles hp on hp.id = s.owner
   where rp.use_days < 7 and s.charged >= 50000000
     and not exists (select 1 from spend s2 where s2.renter = s.renter and s2.owner <> s.owner)
  order by 1 desc
$$;

-- v14: takes p_credits credits back from someone who cheated with credits: first from their credits still on hold
-- (whole amounts, newest first), the rest from their credits (never below 0). Their open cheat-list entries are marked
-- taken back. The first time they get a warning in the app (a hub message); the next time their account is banned.
create or replace function public.admin_take_back(p_who text, p_credits numeric, p_reason text default 'cheating with credits')
returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _admin_find_user(p_who);
  why text := coalesce(nullif(trim(p_reason), ''), 'cheating with credits');
  want bigint := round(coalesce(p_credits, 0) * 1000000);
  from_hold bigint := 0;
  from_credits bigint := 0;
  l record;
  p profiles;
begin
  if uid is null then
    raise exception 'no account %', p_who;
  end if;
  if want <= 0 then
    raise exception 'say how many credits to take back';
  end if;
  select * into p from profiles where id = uid for update;
  for l in select id, delta_micro, reason, rental_id from ledger
            where user_id = uid and hold_state = 'held' order by id desc for update loop
    exit when from_hold >= want;
    if l.delta_micro <= want - from_hold then
      update ledger set hold_state = 'taken_back' where id = l.id;
      from_hold := from_hold + l.delta_micro;
    else
      -- only part of this one: the rest stays on hold, the part taken back gets its own row
      update ledger set delta_micro = delta_micro - (want - from_hold) where id = l.id;
      insert into ledger (user_id, delta_micro, reason, rental_id, hold_state)
      values (uid, want - from_hold, l.reason, l.rental_id, 'taken_back');
      from_hold := want;
    end if;
  end loop;
  if from_hold > 0 then
    update profiles set held_micro = greatest(held_micro - from_hold, 0), earned_micro = greatest(earned_micro - from_hold, 0)
     where id = uid;
  end if;
  select credits_micro into p.credits_micro from profiles where id = uid;
  from_credits := least(want - from_hold, p.credits_micro);
  if from_credits > 0 then
    update profiles set credits_micro = credits_micro - from_credits where id = uid;
    insert into ledger (user_id, delta_micro, reason) values (uid, -from_credits, 'taken_back');
  end if;
  update cheat_flags set status = 'taken_back' where user_id = uid and status = 'open';
  if p.cheat_warned_at is null then
    update profiles set cheat_warned_at = now() where id = uid;
    perform _notify(uid, 'cheat_warning', jsonb_build_object(
      'credits', round((from_hold + from_credits) / 1000000.0, 2), 'reason', why,
      'text', format('We took back %s credits because of %s. This is your only warning: if it happens again, your '
                     || 'account will be banned from FastCompute.', round((from_hold + from_credits) / 1000000.0, 2), why)));
    return jsonb_build_object('account', uid, 'taken_back_micro', from_hold + from_credits, 'from_hold_micro', from_hold,
                              'warned', true, 'banned', false);
  end if;
  perform admin_ban_account(uid::text, why);
  return jsonb_build_object('account', uid, 'taken_back_micro', from_hold + from_credits, 'from_hold_micro', from_hold,
                            'warned', false, 'banned', true);
end $$;

-- v15: what renters said their PCs are for ("Why are you renting this?", apps from V0.0.2.1): whole PCs rented in the
-- last p_days days (1 to 90; answers are kept 90 days). One row per answer, always all five, in this order; 'skipped'
-- = no answer (Skip, or an app before V0.0.2.1). Only counts: no accounts, PCs or times.
--   select * from admin_use_reasons(30);
create or replace function public.admin_use_reasons(p_days int default 30)
returns table (reason text, label text, rentals bigint, percent numeric)
language sql stable security definer set search_path = public, pg_temp as $$
  with answers(reason, label, pos) as (
    values ('ai', 'AI training / AI use', 1), ('gaming', 'Gaming', 2), ('render', 'Video / 3D render', 3),
           ('general', 'General', 4), ('skipped', 'Skipped (or an app before V0.0.2.1)', 5)),
  counted as (
    select coalesce(r.use_reason, 'skipped') as reason, count(*) as n
      from rentals r
     where r.purpose = 'minipc'
       and r.created_at > now() - make_interval(days => least(greatest(coalesce(p_days, 30), 1), 90))
     group by 1)
  select a.reason, a.label, coalesce(c.n, 0)::bigint,
         case when sum(coalesce(c.n, 0)) over () > 0
              then round(100.0 * coalesce(c.n, 0) / sum(coalesce(c.n, 0)) over (), 1) else 0 end
    from answers a left join counted c on c.reason = a.reason
   order by a.pos
$$;

-- ===========================================================================
-- v4: Cash credits removed. Cash hours stay (earned by sharing, asked from the host).
-- Upgrading keeps every account, credit, Cash hour, Trust Score, device, offer and rental. Only Cash credits go:
-- running rentals paid with Cash credits are stopped (end_reason 'cash_removed'), Cash-credit rows leave the
-- credit history, and shares that only took Cash credits are paused until their app shares again in credits.
-- ===========================================================================
do $$
declare
  r record;
begin
  for r in select id from rentals where pay_with = 'cash' and state in ('starting', 'active', 'failover') loop
    perform _end_rental(r.id, 'ended', 'cash_removed');
  end loop;
  delete from ledger where currency = 'cash';
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'offers' and column_name = 'accepts') then
    update offers set active = false where accepts = 'cash';
  end if;
end $$;

drop function if exists public.wallet_test_buy(bigint);
alter table public.profiles drop column if exists cash_micro, drop column if exists cash_earned_micro;
alter table public.offers drop column if exists accepts, drop column if exists cash_prices;

-- ===========================================================================
-- v6: Terms. Shares of people who have not agreed to the Terms yet take no new renters until they agree in the new
-- app (it shares again by itself right after). Their running rentals keep going.
-- ===========================================================================
update public.offers set active = false, updated_at = now()
 where active and device_id in (select d.id from public.devices d join public.profiles p on p.id = d.owner
                                where p.terms_version is null);

-- ===========================================================================
-- v7: the host promise. Shares of people who never agreed to the host rules take no new renters until they turn
-- sharing on again in the new app (it asks first). Their running rentals keep going.
-- ===========================================================================
update public.offers set active = false, updated_at = now()
 where active and device_id in (select d.id from public.devices d
                                where not exists (select 1 from public.consents c where c.user_id = d.owner and c.kind = 'host'));

-- ===========================================================================
-- v9: accounts banned for ad farming before v9 already counted toward IP blocks (counted once per account).
-- ===========================================================================
update public.profiles set ip_offence_counted = true
 where banned_at is not null and ban_reason = 'ad farming' and not ip_offence_counted;

-- ===========================================================================
-- v10: storage is paid once per GB, and prices have limits.
-- Storage shares (and storage rentals) get a price per GB, gb: 10 days of their old price per GB-day (at most the
-- limit), with gb_day = gb / 10 next to it for apps before V0.0.1.7. Running storage rentals keep going and are not
-- charged any more. Shares and running rentals priced above the limits are lowered to the limits.
-- (Each step only changes rows that still need it, so running this file again changes nothing.)
-- ===========================================================================
update public.offers o
   set prices = jsonb_build_object('gb', g.gb, 'gb_day', g.gb / 10), updated_at = now()
  from (select id, floor(least(case when jsonb_typeof(prices -> 'gb_day') = 'number'
                                    then greatest((prices ->> 'gb_day')::numeric, 0) else 200000 end * 10,
                               public._price_cap('gb')))::bigint as gb
          from public.offers where kind = 'storage' and not (prices ? 'gb')) g
 where o.id = g.id;

update public.rentals r
   set prices = jsonb_build_object('gb', g.gb, 'gb_day', g.gb / 10)
  from (select id, floor(least(case when jsonb_typeof(prices -> 'gb_day') = 'number'
                                    then greatest((prices ->> 'gb_day')::numeric, 0) else 200000 end * 10,
                               public._price_cap('gb')))::bigint as gb
          from public.rentals where kind = 'storage' and not (prices ? 'gb')) g
 where r.id = g.id;

update public.offers o
   set prices = public._lower_to_caps(o.prices), updated_at = now()
 where exists (select 1 from jsonb_each(o.prices) e
               where jsonb_typeof(e.value) = 'number' and (e.value #>> '{}')::numeric > public._price_cap(e.key));

update public.rentals r
   set prices = public._lower_to_caps(r.prices)
 where r.state in ('requested', 'starting', 'active', 'failover')
   and exists (select 1 from jsonb_each(r.prices) e
               where jsonb_typeof(e.value) = 'number' and (e.value #>> '{}')::numeric > public._price_cap(e.key));

-- ===========================================================================
-- v14: credit safety. Accounts from before v14 already got their free 200 credits, and they are not "new" (their
-- earnings never wait). Only rows that still need it change, so running this file again changes nothing.
-- ===========================================================================
update public.profiles p
   set gift_at = coalesce((select min(l.created_at) from public.ledger l where l.user_id = p.id and l.reason = 'signup_bonus'),
                          p.created_at)
 where p.gift_at is null and p.gift_note is null
   and exists (select 1 from public.ledger l where l.user_id = p.id and l.reason = 'signup_bonus');

update public.profiles p
   set use_days = 7
 where p.use_days < 7 and p.last_use_day is null  -- (since v14 every profile gets last_use_day when it is made)
   -- v15: only when coming from a hub before v14 (since v15 a new account gets last_use_day at its first real use)
   and coalesce((select m.hub_version from public.hub_meta m where m.id = 1), 0) < 14;

-- ===========================================================================
-- Release: the versions this hub serves. scripts/release.js checks latest_app matches the app being released.
-- Rules for every hub change (so the app before the newest keeps working while people update):
--   never remove or rename a function, a parameter or a returned field the previous app uses;
--   new parameters always get a default; only add things; min_app = the hard block (out of support);
--   active_min_app = the oldest version that may still rent and share (RELEASING.md "Version numbers"). V0.0.2.0
--   started a series: V0.0.1.9 can't reach PCs on the direct line (Private mode off, no Tor address).
--   v15 (V0.0.2.1, the owner's newest-two-versions rule of 16 Dec 2026): the newest two versions (V0.0.2.1, V0.0.2.0)
--   rent and share; V0.0.1.7 to V0.0.1.9 are view only (sign-in, wallet, updates); gpu_pro_fee 0.4 = Windows 11
--   Pro-class GPU hosts keep 60% (set it to null here to end that bonus).
-- ===========================================================================
insert into public.hub_meta (id, hub_version, latest_app, min_app, download_url, active_min_app, gpu_pro_fee)
values (1, 15, '0.0.2.1', '0.0.1.7', 'https://github.com/Ishaanplaysz/FastCompute/releases/latest', '0.0.2.0', 0.4)
on conflict (id) do update
  set hub_version = excluded.hub_version, latest_app = excluded.latest_app, min_app = excluded.min_app,
      download_url = excluded.download_url, active_min_app = excluded.active_min_app,
      gpu_pro_fee = excluded.gpu_pro_fee, updated_at = now();

-- ===========================================================================
-- Function permissions: only the client API is callable, and only when signed in.
-- ===========================================================================

revoke execute on all functions in schema public from public;
do $$
begin
  execute 'revoke execute on all functions in schema public from anon, authenticated';
end $$;
grant execute on function public.ensure_profile(text) to authenticated;
grant execute on function public.accept_terms(text, text, text) to authenticated;
grant execute on function public.set_public_name(text) to authenticated;
grant execute on function public.register_device(text, text, jsonb) to authenticated;
grant execute on function public.device_sync(uuid, jsonb, jsonb, bigint) to authenticated;
grant execute on function public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text, text, int) to authenticated;
grant execute on function public.list_offers(text, jsonb, int, text) to authenticated;
grant execute on function public.create_rental(uuid, uuid, jsonb, boolean, text, text, text, text, text, jsonb) to authenticated;
grant execute on function public.create_storage_rentals(uuid, jsonb, text, uuid) to authenticated;
grant execute on function public.answer_rental_request(uuid, boolean) to authenticated;
grant execute on function public.report_usage(uuid, uuid, jsonb) to authenticated;
grant execute on function public.end_rental(uuid) to authenticated;
grant execute on function public.host_give_notice(uuid, int) to authenticated;
grant execute on function public.host_cancel_notice(uuid) to authenticated;
grant execute on function public.check_failover(uuid) to authenticated;
grant execute on function public.list_ledger(int) to authenticated;
grant execute on function public.claim_ad_reward() to authenticated;
grant execute on function public.ad_status() to authenticated;
grant execute on function public.ad_keep_going() to authenticated;
grant execute on function public.report_renter_usage(uuid, jsonb) to authenticated;
grant execute on function public.rental_ready(uuid, int) to authenticated;     -- v15
grant execute on function public.backup_received(uuid, text) to authenticated;  -- v15
grant execute on function public.report_gpu_use(uuid, numeric) to authenticated;  -- v15
grant execute on function public.log_package(uuid, text, text, text, bigint, numeric) to authenticated;
grant execute on function public.list_trust_events(int) to authenticated;
grant execute on function public.account_overview() to authenticated;
grant execute on function public.market_stats() to authenticated;
grant execute on function public.market_activity(int, boolean) to authenticated;
grant execute on function public.submit_ticket(text, text, text, uuid, text, text) to authenticated;
grant execute on function public.relay_ticket(uuid, uuid) to authenticated;
grant execute on function public.relay_send(uuid, uuid, text, text, jsonb) to authenticated;
grant execute on function public.relay_inbox(uuid, bigint) to authenticated;
grant execute on function public.relay_report(uuid, bigint) to authenticated;
grant execute on function public.hub_info() to anon, authenticated;

-- AdMob's verified callbacks (the admob-ssv Edge Function uses the service role; the apps can't call this).
do $$
begin
  execute 'grant execute on function public.ssv_ad_reward(text, uuid, text) to service_role';
exception when undefined_object then
  null;
end $$;

-- Realtime: lets the app hear about new inbox items instantly (Supabase only; ignored elsewhere).
do $$
begin
  alter publication supabase_realtime add table public.inbox;
exception when others then
  null;
end $$;

-- v14: the same for the relay's connection setup messages (a PC answers a renter in about a second).
do $$
begin
  alter publication supabase_realtime add table public.relay_signals;
exception when others then
  null;
end $$;

-- v14: the relay asks Cloudflare for relay passes from the hub (Supabase's http extension; not on the local test hub).
do $$
begin
  create extension if not exists http with schema extensions;
exception when others then
  null;
end $$;

-- Tell Supabase's API to pick up new and changed functions right away.
notify pgrst, 'reload schema';

commit;
