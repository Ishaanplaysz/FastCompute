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
    'relay_tickets', 'relay_signals', 'relay_usage', 'moderators', 'mod_log', 'rental_switches', 'backup_leaves',
    'backup_pairs', 'hub_beat', 'ip_gifts'];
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
  -- one offer per (device_id, kind, share_as, gpu_unit): see v3 and v16 below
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
  reason text not null,                        -- signup_bonus | rent | earn | earn_backup | mod_added | mod_removed ...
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

-- v16: '' keeps every existing offer (including the default GPU) in place. Extra cards have their own
-- offer and price, never a hardware key in the numeric cap/used/spec. Do not recreate the v3 index on reruns.
alter table public.offers add column if not exists gpu_unit text not null default ''
  check (gpu_unit = '' or (kind = 'gpu' and share_as = 'pc' and gpu_unit ~ '^a[0-9a-f]{16}$'));
alter table public.offers add column if not exists gpu_name text check (length(gpu_name) <= 80);
drop index if exists public.offers_device_kind_share_as;
create unique index if not exists offers_device_kind_share_as_gpu_unit on public.offers (device_id, kind, share_as, gpu_unit);

alter table public.rentals add column if not exists pay_with text not null default 'platform';      -- platform (credits) | cash_hours
alter table public.rentals add column if not exists purpose text not null default 'minipc';         -- minipc | ram | cpu | gpu | storage
alter table public.rentals add column if not exists started_at timestamptz;
alter table public.rentals add column if not exists request_expires_at timestamptz;                 -- waiting for the host
alter table public.rentals add column if not exists hours_used_milli bigint not null default 0;
alter table public.rentals drop constraint if exists rentals_state_check;
alter table public.rentals add constraint rentals_state_check
  check (state in ('requested', 'denied', 'starting', 'active', 'failover', 'ended', 'out_of_credit'));
update public.rentals set started_at = created_at where started_at is null and state not in ('requested', 'denied')
  and end_reason is distinct from 'renter_canceled';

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
--     earns credits and Bonus hours only after that (see _backup_ok).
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

-- v16: a spending limit counts charges from the moment it is started. Earnings and refunds change the
-- balance, not the limit. A computer's counter lives on its whole-PC rental, never on a client-supplied group.
alter table public.profiles add column if not exists warning_micro bigint not null default 50000000;
alter table public.profiles add column if not exists wallet_limit_micro bigint;
alter table public.profiles add column if not exists wallet_left_micro bigint
  check (wallet_left_micro between 0 and wallet_limit_micro);
alter table public.rentals add column if not exists computer_limit_micro bigint;
alter table public.rentals add column if not exists computer_left_micro bigint
  check (computer_left_micro between 0 and computer_limit_micro);
-- GPU only. Keep the reference even if a host deletes its account: a missing PC must never mean unlimited.
alter table public.rentals add column if not exists budget_pc uuid;
create index if not exists rentals_budget_pc_idx on public.rentals (budget_pc) where budget_pc is not null;
-- A PC started before the hub could link its parts cannot promise a group stop, even on a new app.
alter table public.rentals add column if not exists timer_available boolean not null default false;
alter table public.rentals add column if not exists stop_at timestamptz;
alter table public.rentals add column if not exists stop_with_pc uuid;
create index if not exists rentals_due_stop_idx on public.rentals (stop_at)
  where stop_at is not null and state in ('requested', 'starting', 'active', 'failover');
create index if not exists rentals_stop_with_pc_idx on public.rentals (stop_with_pc) where stop_with_pc is not null;

-- v17: each GPU host has its own lease, meter and final bill. Only the current lease holds the
-- replacement permission. On a host departure it keeps that permission, but no slot, while searching.
alter table public.rentals add column if not exists gpu_root uuid;
alter table public.rentals add column if not exists gpu_match jsonb;
alter table public.rentals add column if not exists gpu_receipt_name text;
create unique index if not exists rentals_gpu_current_idx on public.rentals (gpu_root) where gpu_match is not null;
create index if not exists rentals_gpu_chain_idx on public.rentals (gpu_root, host_device) where gpu_root is not null;
-- v17: this graphics card is inside the renter's own PC (that rental) on the same host. The host starts the PC with the
-- card only when it sees this. Such a card runs no jobs, is never replaced and ends with its PC.
alter table public.rentals add column if not exists card_pc uuid;
create index if not exists rentals_card_pc_idx on public.rentals (card_pc) where card_pc is not null;

-- Some v17 preview hubs have separate GPU pacing columns (default 100) and a private JSON helper.
-- Leave them unused on upgrade. Both old and new reservations count slots, not percentages.

-- Keep the audience separate from the target: deleting a friend must never make a private offer public.
-- A rental keeps its original visibility even when the host later shares with someone else.
alter table public.offers add column if not exists friend_only boolean not null default false;
alter table public.offers add column if not exists friend_id uuid references public.profiles(id) on delete set null;
alter table public.rentals add column if not exists friend_only boolean not null default false;

-- Whole-PC admission only. Never put local hours or the PC's time zone in the public capacity or device info.
alter table public.offers add column if not exists daily_window jsonb;
alter table public.offers add column if not exists require_approval boolean not null default false;

-- No owner until the database administrator links one Google account in the SQL Editor.
alter table public.hub_meta add column if not exists owner_id uuid references public.profiles(id) on delete set null;
alter table public.hub_meta add column if not exists discord_invite text;
create table if not exists public.moderators (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  owner_id uuid not null references public.profiles(id) on delete cascade,
  permissions jsonb not null,
  check (user_id <> owner_id),
  check (jsonb_typeof(permissions) = 'array' and jsonb_array_length(permissions) <= 5
         and permissions <@ '["ban","stop_rental","stop_share","add_credits","remove_credits"]'::jsonb)
);
create table if not exists public.mod_log (
  id bigserial primary key,
  actor uuid references public.profiles(id) on delete set null,
  target uuid references public.profiles(id) on delete set null,
  action text not null,
  resource_id uuid,
  request_id uuid unique,
  delta_micro bigint,
  permissions jsonb,
  created_at timestamptz not null default now()
);
-- Only the hosting device sees this marker. An automatic refresh cannot undo a staff stop.
alter table public.offers add column if not exists mod_stop uuid;
alter table public.mod_log add column if not exists reason text;

-- v17 (V0.0.3.0): a backup PC has its own price. It is fixed when the PC is picked (standby_prices), so raising the
-- price later changes nothing for this rental.
--  * agreed_prices: what the renter said yes to: the prices at the start, or a dearer backup PC's after accept_price.
--    The limit for backup PCs (_backup_price_limit) is always measured against it, so prices can't creep up.
--  * standby_turn_at: when this backup PC's turn began (standby_since also moves when no other PC is free).
--  * backup_copy_at: when it last got a copy.
--  * price_ask_micro: the renter still has to say yes to this price per hour (null: nothing to answer). Until then the
--    rental costs nothing. price_before_micro: the price per hour before the move.
alter table public.rentals add column if not exists agreed_prices jsonb;
alter table public.rentals add column if not exists standby_prices jsonb;
alter table public.rentals add column if not exists standby_turn_at timestamptz;
alter table public.rentals add column if not exists backup_copy_at timestamptz;
alter table public.rentals add column if not exists price_ask_micro bigint;
alter table public.rentals add column if not exists price_before_micro bigint;
-- When it could be used for the first time (ready_at starts again after every move).
alter table public.rentals add column if not exists first_ready_at timestamptz;
-- What a copy on the backup PC costs on top for this rental (0.15: 15 % more). null: rented when it was 25 % (_backup_rate).
alter table public.rentals add column if not exists backup_extra numeric;
-- The copy the main host sent last and the one the backup PC got last ('<sha256>:<bytes>'), until both named the same one:
-- only then it counts (backup_received).
alter table public.rentals add column if not exists backup_sent text;
alter table public.rentals add column if not exists backup_got text;
-- How many backup PCs the main host sent away because they could not show their copy any more (backup_received).
alter table public.rentals add column if not exists backup_lost int not null default 0;
-- Seconds paid with Bonus hours so far (null: a rental from before V0.0.3.0). Only whole thousandths of an hour are taken.
alter table public.rentals add column if not exists hours_used_s numeric;
-- GPU time that renters' apps did not confirm is added up over a day (create_rental).
create index if not exists rentals_gpu_ended_idx on public.rentals (ended_at) where kind = 'gpu';
-- Backup jobs this person left early in a row (0 again after one finished turn or after taking over a rental).
alter table public.profiles add column if not exists backup_strikes int not null default 0;

-- Every move of a rental to another PC (the "Rented" page shows them).
create table if not exists public.rental_switches (
  id bigserial primary key,
  rental_id uuid not null references public.rentals(id) on delete cascade,
  from_device uuid references public.devices(id) on delete set null,
  to_device uuid references public.devices(id) on delete set null,
  from_owner uuid references public.profiles(id) on delete set null,
  reason text not null,
  before_micro bigint,
  after_micro bigint,
  created_at timestamptz not null default now()
);
create index if not exists rental_switches_rental_idx on public.rental_switches (rental_id, id);
-- When the new PC last got a copy that counted (null: none did, so the renter's disk may be empty there).
alter table public.rental_switches add column if not exists copy_at timestamptz;

-- Backup PCs that left before their turn was over. state: 'waiting' (it may still come back until due_at), 'counted',
-- 'same' (part of something that already counted) or 'forgiven' (it came back in time).
create table if not exists public.backup_leaves (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  device_id uuid references public.devices(id) on delete set null,
  rental_id uuid references public.rentals(id) on delete set null,
  state text not null default 'waiting' check (state in ('waiting', 'counted', 'same', 'forgiven')),
  noticed_at timestamptz not null default now(),
  due_at timestamptz not null
);
-- Set when its share was off: then only turning it on again in time counts as coming back.
alter table public.backup_leaves add column if not exists offer_id uuid references public.offers(id) on delete set null;
create unique index if not exists backup_leaves_waiting_key on public.backup_leaves (device_id) where state = 'waiting';
create index if not exists backup_leaves_due_idx on public.backup_leaves (due_at) where state = 'waiting';
create index if not exists backup_leaves_user_idx on public.backup_leaves (user_id, noticed_at desc);

-- Which two people were main PC and backup PC for each other, for one day (_pick_standby).
create table if not exists public.backup_pairs (
  id bigserial primary key,
  main_owner uuid not null references public.profiles(id) on delete cascade,
  backup_owner uuid not null references public.profiles(id) on delete cascade,
  picked_at timestamptz not null default now()
);
create index if not exists backup_pairs_main_idx on public.backup_pairs (main_owner, picked_at desc);
create index if not exists backup_pairs_backup_idx on public.backup_pairs (backup_owner, picked_at desc);

-- When any PC last talked to the hub, and since when that went on without a gap. After a gap (the hub was away) every
-- PC looks offline at first, and nobody may lose Trust Score or a rental for that. An update of the hub counts as a gap
-- too (a brand-new hub has no PCs yet).
create table if not exists public.hub_beat (
  id int primary key check (id = 1),
  at timestamptz not null default now(),
  up_since timestamptz not null default now()
);
insert into public.hub_beat (id, up_since)
values (1, case when exists (select 1 from public.devices) then now() else now() - interval '1 day' end)
on conflict (id) do update set at = now(), up_since = now();

create index if not exists devices_owner_idx on public.devices (owner);
create index if not exists devices_seen_owner_idx on public.devices (last_seen, owner);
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
alter table public.moderators enable row level security;
alter table public.mod_log enable row level security;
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
alter table public.rental_switches enable row level security;
alter table public.backup_leaves enable row level security;
alter table public.backup_pairs enable row level security;
alter table public.hub_beat enable row level security;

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

-- v16: a saved offer can outlive the adapter. Only the host's latest report makes an extra card rentable.
create or replace function public._gpu_unit_ok(info jsonb, p_unit text) returns boolean
language sql immutable as $$
  select case when p_unit = '' then true
              when jsonb_typeof(info -> 'gpu_units') is distinct from 'array' then false
              when jsonb_array_length(info -> 'gpu_units') not between 1 and 7 then false
              else (info -> 'gpu_units') ? p_unit and (
                select count(*) = count(distinct k) filter (where k ~ '^a[0-9a-f]{16}$')
                from jsonb_array_elements_text(info -> 'gpu_units') as u(k))
         end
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

-- v17: whether app version p_v is at least p_min (a missing or bad version is not).
create or replace function public._app_new_enough(p_v text, p_min text) returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select case when coalesce(p_v, '') ~ '^[vV]?[0-9]{1,5}(\.[0-9]{1,5}){0,3}$' then _ver(p_v) >= _ver(p_min) else false end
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

-- v10: legacy absolute limits, also used by the v10 migration for existing rentals. See _offer_prices for new offers.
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

-- Look at every billable rate, not a rounded estimate or the cost of one usage report. Internet is never billed.
create or replace function public._free_offer(kind text, prices jsonb) returns boolean
language sql immutable as $$
  select coalesce(case kind
    when 'minipc' then prices @> '{"cpu_core_h":0,"ram_gb_h":0,"disk_gb_day":0}'::jsonb
    when 'gpu' then prices @> '{"gpu_min":0}'::jsonb
    when 'storage' then coalesce(prices -> 'gb', prices -> 'gb_day') = '0'::jsonb
  end, false)
$$;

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
  where host_device = p_device and not friend_only and not _free_offer(kind, prices)
    and created_at > now() - interval '30 days'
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

-- Ends a blocked account's rentals (renting and hosting) and stops its shares taking new renters. v17: a PC that someone
-- else rents from it moves to its backup PC, if it has one, as when a host stops.
create or replace function public._close_account_activity(p_user uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  ids uuid[];
  due uuid;
  r rentals;
begin
  update offers set active = false, updated_at = now()
   where active and device_id in (select id from devices where owner = p_user);
  -- All of them are locked first, and each one is read again at its turn: a PC that ends also ends or changes its parts,
  -- and a loop that locks on the way skips those.
  ids := array(select id from rentals
                where (state in ('requested', 'starting', 'active', 'failover') or (renter = p_user and gpu_match is not null))
                  and (renter = p_user or host_device in (select id from devices where owner = p_user)
                       or standby_device in (select id from devices where owner = p_user))
                order by id for no key update);
  foreach due in array ids loop
    select * into r from rentals where id = due;
    if r.renter = p_user or _device_owner(r.host_device) = p_user then
      if r.renter = p_user
         or not _failover(r.id, case when r.quit_notice_at is null then 'host_stopped' else 'host_moved' end) then
        perform _end_rental(r.id, 'ended', 'account_banned');
      end if;
    elsif r.state in ('starting', 'active', 'failover') then
      perform _release_standby(r);
    end if;
  end loop;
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
  select * into p from profiles where id = p_user for no key update;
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
  select * into p from profiles where id = p_user for no key update;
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
  if p_ip is not null then perform pg_advisory_xact_lock(hashtext('fastcompute-ad-ip:' || host(p_ip))); end if;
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
    perform 1 from profiles where id = p_user for no key update;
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

-- The host's real use days and the advertised device/card decide the limits. The wire unit is still
-- micro-credits per GPU-minute: round down so sixty minutes never exceed the hourly maximum.
create or replace function public._offer_prices(prices jsonb, owner_id uuid, info jsonb, card text) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select case
    when prices ? 'cpu_core_h' then prices || jsonb_build_object(
      'cpu_core_h', least((prices ->> 'cpu_core_h')::bigint,
                          case when _is_new_account(owner_id) then 20000000 else 50000000 end),
      'ram_gb_h', least((prices ->> 'ram_gb_h')::bigint,
                        case when trim(info ->> 'ram_type') ~* '^(LP)?DDR4$' then 50000000 else 100000000 end))
    when prices ? 'gpu_min' then prices || jsonb_build_object(
      'gpu_min', least((prices ->> 'gpu_min')::bigint,
                       case when trim(card) ~* '^(NVIDIA +)?(GeForce +)?RTX *[345]0[89]0( *Ti)?( *Super)?$'
                              or trim(card) ~* '^NVIDIA +(A100|H100|H200|B100|B200)( |$)'
                            then 500000000 / 60 else 250000000 / 60 end))
    else prices end
$$;

-- Use the host PC's time zone, including daylight saving. The end is exclusive and may fall the next day.
create or replace function public._pc_window_open(w jsonb, at_time timestamptz) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  local_time time;
  opens time;
  closes time;
begin
  if w is null then return true; end if;
  local_time := (at_time at time zone (w ->> 'zone'))::time;
  opens := (w ->> 'start')::time;
  closes := (w ->> 'end')::time;
  if opens < closes then return local_time >= opens and local_time < closes; end if;
  return local_time >= opens or local_time < closes;
end $$;

-- Older apps start other parts immediately and don't know about PC approval.
create or replace function public._supports_host_controls(info jsonb) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select _ver(_client_version()) >= _ver('0.0.3.0') and _ver(info ->> 'app') >= _ver('0.0.3.0')
$$;

-- Recheck the currently advertised hardware on every path into a new reservation. A saved offer
-- for a different card or RAM type is unavailable until republished within its new limits.
create or replace function public._offer_available(o public.offers, info jsonb, viewer uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select (not o.friend_only or (coalesce(o.friend_id = viewer, false) and _free_offer(o.kind, o.prices)))
     and _pc_window_open(o.daily_window, now())
     and (not o.require_approval or _supports_host_controls(info))
     and o.prices = _offer_prices(o.prices, (select d.owner from devices d where d.id = o.device_id), info,
                       case when o.gpu_unit <> '' then o.gpu_name else info ->> 'gpu_name' end)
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
  if not exists (select 1 from ledger where user_id = p_user and hold_state = 'held' and hold_until <= now()) then
    return;
  end if;
  perform 1 from profiles where id = p_user for no key update;  -- v17: the person first, as admin_take_back does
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
  select * into p from profiles where id = p_user for no key update;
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
-- v15: _give_gift checks Terms acceptance and the limit of 3 gifts per public IP group in 24 hours.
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

-- Read the linked identity, never the editable profile, email or user metadata.
create or replace function public._google_linked(p_user uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from auth.identities where user_id = p_user and provider = 'google')
$$;

-- Only the caller's own rights travel with their profile. "owner" cannot be stored in a mod's grants.
create or replace function public._mod_permissions(p_user uuid) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select case when h.owner_id = p_user then '["owner"]'::jsonb else m.permissions end
    from hub_meta h left join moderators m on m.owner_id = h.owner_id and m.user_id = p_user
   where h.id = 1 and (h.owner_id = p_user or m.user_id is not null) and _google_linked(p_user)
$$;

create or replace function public._profile_json(p public.profiles) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', p.id, 'name', p.display_name, 'email', p.email, 'avatar_url', p.avatar_url, 'alias', p.alias,
    'credits_micro', p.credits_micro, 'earned_micro', p.earned_micro, 'spent_micro', p.spent_micro,
    'warning_micro', p.warning_micro, 'wallet_limit_micro', p.wallet_limit_micro, 'wallet_left_micro', p.wallet_left_micro,
    'earned_today_micro', coalesce((
      select sum(delta_micro) from ledger l
      where l.user_id = p.id and l.reason in ('earn', 'earn_backup') and l.currency = 'platform'
        and l.hold_state is distinct from 'taken_back'
        and l.created_at between date_trunc('day', now(), 'UTC') and now()), 0),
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
    'public_name', p.public_name, 'mod_permissions', _mod_permissions(p.id),
    -- v14: credits earned by sharing that are on hold (new accounts get them 24 hours later): how many, when the first
    -- and the last of them count; whether the free 200 credits came (note: pc_used | rejoined | needs_update; v15 also
    -- terms | ip_used, and text: why, in simple words); new account.
    'held_micro', p.held_micro,
    'held_next_at', (select min(l.hold_until) from ledger l where l.user_id = p.id and l.hold_state = 'held'),
    'held_until', (select max(l.hold_until) from ledger l where l.user_id = p.id and l.hold_state = 'held'),
    'gift', jsonb_build_object('given', p.gift_at is not null, 'at', p.gift_at,
                               'note', case when p.gift_at is null then coalesce(p.gift_note, 'needs_update') end,
                               'text', case when p.gift_at is null then case coalesce(p.gift_note, 'needs_update')
                                 when 'terms' then 'Agree to the Terms to check whether you qualify for 200 free credits.'
                                 when 'ip_used' then 'Too many new accounts got free credits on this internet connection today. Open FastCompute again tomorrow to try for 200 free credits.'
                                 when 'pc_used' then 'This PC or phone already gave its free 200 credits to another account, so this one starts with 0.'
                                 when 'rejoined' then 'Creating an account again does not give another 200 free credits.'
                                 else 'Update the app to check whether you qualify for 200 free credits.' end end),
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

-- v17: the numbers for backup PCs, each in one place.
-- A backup PC may cost the renter this many times what they agreed to without asking them (1.25: 25 % more; 1: never
-- more; null: no limit). A dearer one is only taken when there is no other, and the renter must say yes first.
create or replace function public._backup_price_limit() returns numeric
language sql immutable as $$ select 1.25::numeric $$;

-- What the renter of a new rental pays on top while the backup PC really has a copy (0.15: 15 % more).
create or replace function public._backup_extra() returns numeric
language sql immutable as $$ select 0.15::numeric $$;

-- The same for rental r: a rental keeps what it started with.
create or replace function public._backup_rate(r public.rentals) returns numeric
language sql stable set search_path = public, pg_temp as $$ select coalesce(r.backup_extra, 0.25) $$;

-- What the owner of the backup PC gets of that, measured against the PC's own price (0.125: 12.5 %). It stayed the same
-- when the renter's part went from 25 % to 15 %: FastCompute keeps less.
create or replace function public._backup_pay() returns numeric
language sql immutable as $$ select 0.125::numeric $$;

-- Trust Score for leaving a backup job early, for the p_times-th time in a row.
create or replace function public._backup_leave_points(p_times int) returns int
language sql immutable as $$ select case when p_times >= 3 then -10 else -3 end $$;

-- How long one PC stays the backup before the next one gets its turn.
create or replace function public._backup_turn() returns interval
language sql immutable as $$ select interval '30 minutes' $$;

-- How long a backup PC that went offline may take to come back before it counts as leaving.
create or replace function public._backup_grace() returns interval
language sql immutable as $$ select interval '5 minutes' $$;

-- Whether these prices are inside the limit for this rental (fully used), compared with what the renter agreed to.
create or replace function public._backup_price_ok(p_kind text, p_agreed jsonb, p_prices jsonb, p_spec jsonb) returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select _backup_price_limit() is null
      or _est_price(p_kind, p_prices, p_spec) <= _est_price(p_kind, p_agreed, p_spec) * _backup_price_limit()
$$;

-- How alike two PCs are, from what their apps say about them. Apps can lie, so this is only a rough group (2: alike,
-- 1: a bit alike, 0: different or unknown), and inside a group the Trust Score decides.
create or replace function public._info_num(p_info jsonb, p_key text) returns numeric
language sql immutable as $$
  select case when jsonb_typeof(p_info -> p_key) = 'number' and (p_info ->> p_key)::numeric between 0 and 100000
              then (p_info ->> p_key)::numeric else 0 end
$$;

create or replace function public._cpu_words(p_info jsonb) returns text
language sql immutable as $$
  select nullif(trim(regexp_replace(regexp_replace(lower(left(p_info ->> 'cpu', 120)), '\((r|tm)\)', ' ', 'g'),
                                    '[^a-z0-9]+', ' ', 'g')), '')
$$;

-- 'intel core i7 12700h' -> '7', 'amd ryzen 9 7950x 16 core processor' -> '9' (null: not a known family).
create or replace function public._cpu_class(p_words text) returns text
language sql immutable as $$
  select case when p_words ~ '\m(threadripper|epyc|xeon)\M' then 'server'
              else substring(p_words from '\m(?:i|core |ultra |ryzen |ryzen ai )([3579])\M') end
$$;

create or replace function public._pc_alike(a jsonb, b jsonb) returns int
language sql immutable set search_path = public, pg_temp as $$
  select greatest(0, (case when _cpu_words(a) = _cpu_words(b)
                             or least(_info_num(a, 'cores'), _info_num(b, 'cores'))
                                > 0.74 * greatest(_info_num(a, 'cores'), _info_num(b, 'cores')) then 1 else 0 end)
                   + (case when least(_info_num(a, 'ram_gb'), _info_num(b, 'ram_gb'))
                                > 0.74 * greatest(_info_num(a, 'ram_gb'), _info_num(b, 'ram_gb')) then 1 else 0 end)
                   + (case when _cpu_class(_cpu_words(a)) = _cpu_class(_cpu_words(b)) then 1 else 0 end) - 1)
$$;

-- Since when the hub can be reached without a gap (see hub_beat).
create or replace function public._hub_up_since() returns timestamptz
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select case when b.at < now() - interval '60 seconds' then now() else b.up_since end
                     from hub_beat b where b.id = 1), now())
$$;

-- Why the backup PC of rental r is not there: 'stopped' (staff stopped its share), 'off' (its owner turned the share
-- off) or 'offline' (silent for 90 s, and that is not because the hub was away). null: it is there.
create or replace function public._backup_gone(r public.rentals) returns text
language sql stable set search_path = public, pg_temp as $$
  select case when o.mod_stop is not null then 'stopped'
              when not o.active then 'off'
              when coalesce(d.last_seen, 'epoch'::timestamptz) < now() - interval '90 seconds'
                   and _hub_up_since() <= now() - interval '3 minutes' then 'offline' end
  from offers o join devices d on d.id = o.device_id
  where o.id = r.standby_offer and r.standby_device is not null
$$;

-- v17: whether the backup PC of rental r runs V0.0.3.0 or newer. That app says itself which copy it got, and it turns its
-- share off only when its owner wants that.
create or replace function public._backup_app_new(r public.rentals) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select _app_new_enough(d.info ->> 'app', '0.0.3.0') from devices d where d.id = r.standby_device), false)
$$;

-- The app shows the same backup rate that report_usage charges. Older hosts could not confirm a copy.
-- v17: nobody pays for a backup PC that is not there, or for a copy a new backup PC did not confirm itself.
create or replace function public._backup_ok(r public.rentals) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select r.standby_device is not null
     and (r.backup_ok_at is not null or (_ver(r.backup_host_app) < _ver('0.0.2.1') and not _backup_app_new(r)))
     and _backup_gone(r) is null
$$;

-- v17: whether the renter pays _backup_rate on top right now (report_usage charges it, the "Rented" page shows it).
create or replace function public._backup_charging(r public.rentals) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select r.backup and r.pay_with = 'platform' and coalesce(_backup_ok(r), false)
$$;

-- Linked parts follow edits to the PC timer. A surviving part keeps its own cutoff if the PC ends early.
create or replace function public._rental_stop_at(r public.rentals) returns timestamptz
language sql stable set search_path = public, pg_temp as $$
  select case when r.stop_at is not null or r.stop_with_pc is null then r.stop_at
              else (select pc.stop_at from rentals pc where pc.id = r.stop_with_pc and pc.renter = r.renter) end
$$;

create or replace function public._storage_renews_at(r public.rentals) returns timestamptz
language sql stable set search_path = public, pg_temp as $$
  select case when r.storage_period_at is not null and r.state in ('starting', 'active', 'failover')
               and r.storage_period_at + interval '30 days' < coalesce(_rental_stop_at(r), 'infinity')
              then r.storage_period_at + interval '30 days' end
$$;

-- Only the host needs the adapter key to route jobs. Blender belongs to the default card alone.
create or replace function public._host_gpu_json(o public.offers) returns jsonb
language sql immutable as $$
  select case when o.gpu_unit <> '' then jsonb_build_object('gpu_unit', o.gpu_unit, 'gpu_name', o.gpu_name)
              else '{}'::jsonb end
$$;

create or replace function public._renter_gpu_json(o public.offers, info jsonb, allow_blender boolean) returns jsonb
language sql immutable as $$
  select case when o.gpu_unit <> '' then jsonb_build_object('gpu_name', o.gpu_name, 'extra_gpu', true, 'blender', null)
              else jsonb_build_object('gpu_name', info ->> 'gpu_name',
                'blender', case when allow_blender and info ->> 'blender' in ('CUDA', 'ONEAPI') then info ->> 'blender' end)
         end
$$;

-- Conservative model bands, not benchmark claims. Unlisted models of a known make require an
-- exact name. Never interpret a laptop part as the identically numbered desktop part.
create or replace function public._gpu_card(p jsonb) returns jsonb
language plpgsql immutable as $$
declare
  label text := left(trim(p ->> 'gpu_name'), 80);
  n text := trim(regexp_replace(upper(label), '[^A-Z0-9]+', ' ', 'g'));
  vendor text;
  model text;
  tier int;
begin
  if n ~ '\m(NVIDIA|GEFORCE|RTX|GTX)\M' or n ~ '\m(RTX|GTX)[0-9]{4}' then
    vendor := 'NVIDIA';
    model := substring(n from '\m((?:RTX|GTX) *[0-9]{4}(?: *TI)?(?: *SUPER)?)\M');
    if model is null and n ~ '^NVIDIA (GEFORCE )?[2-5]0[5-9]0$' then model := 'RTX' || right(n, 4); end if;
  elsif n ~ '\m(AMD|RADEON|RX)\M' or n ~ '\mRX[0-9]{4}' then
    vendor := 'AMD';
    model := substring(n from '\m(RX *[0-9]{4}(?: *XTX| *XT| *GRE)?)\M');
  elsif n ~ '\m(INTEL|ARC)\M' then
    vendor := 'Intel';
    model := substring(n from '\m(ARC *[AB][0-9]{3})\M');
  else
    return null;
  end if;
  if n ~ '\m(LAPTOP|MOBILE|MAX Q|NOTEBOOK)\M' then model := null; end if;
  model := replace(model, ' ', '');
  tier := case
    when model = 'RTX5090' then 9
    when model in ('RTX5080','RTX4090','RX7900XTX') then 8
    when model in ('RTX5070TI','RTX4080SUPER','RTX4080','RX9070XT','RX7900XT') then 7
    when model in ('RTX5070','RTX4070TISUPER','RTX4070TI','RTX3090TI','RX9070','RX7900GRE') then 6
    when model in ('RTX4070SUPER','RTX4070','RTX3090','RTX3080TI','RTX3080','RX7800XT','RX6900XT') then 5
    when model in ('RTX5060TI','RTX4060TI','RTX3070TI','RTX3070','RX7700XT','RX6800') then 4
    when model in ('RTX5060','RTX4060','RTX3060TI','RX7600XT','RX6700XT','ARCB580') then 3
    when model in ('RTX3060','RTX2070','RX7600','RX6600XT','ARCA770','ARCA750','ARCB570') then 2
    when model in ('RTX3050','RTX2060','GTX1660SUPER','RX6600','ARCA580') then 1
  end;
  return jsonb_build_object('name', label, 'vendor', vendor, 'model', coalesce(model, n),
                            'tier', tier, 'blender', p ->> 'blender');
end $$;

-- 5 exact, 4 same make and at least the original band, 3 temporary same make,
-- 2/1 comparable/temporary other make. Zero means incompatible.
create or replace function public._gpu_rank(target jsonb, card jsonb) returns int
language sql immutable as $$
  select case
    when card is null or target is null or (target ->> 'blender' is not null
         and card ->> 'blender' is distinct from target ->> 'blender') then 0
    when target ->> 'vendor' = card ->> 'vendor' and target ->> 'model' = card ->> 'model' then 5
    when (card ->> 'tier')::int >= (target ->> 'tier')::int - 1 then
      (case when card ->> 'vendor' = target ->> 'vendor' then 3 else 1 end)
      + (case when (card ->> 'tier')::int >= (target ->> 'tier')::int then 1 else 0 end)
    else 0 end
$$;

-- A saved offer can outlive the card. Don't present a changed adapter as the one the renter picked.
create or replace function public._gpu_present(r public.rentals, o public.offers, info jsonb) returns boolean
language sql immutable as $$
  select _gpu_unit_ok(info, o.gpu_unit)
    and (o.active or r.quit_at is not null)
    and (r.gpu_match ->> 'name') is not distinct from left(trim(_renter_gpu_json(o, info, true) ->> 'gpu_name'), 80)
    and (r.gpu_match #>> '{target,blender}' is null or r.gpu_match #>> '{target,blender}' = info ->> 'blender') is true
$$;

create or replace function public._gpu_notice(r public.rentals) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object('host', d.alias, 'name', coalesce(r.gpu_match ->> 'name', o.gpu_name, left(d.info ->> 'gpu_name', 80)))
  from offers o join devices d on d.id = o.device_id where o.id = r.host_offer
$$;

create or replace function public._renting_json(r public.rentals) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'rental_id', r.id, 'kind', r.kind, 'state', r.state, 'epoch', r.epoch, 'spec', r.spec, 'prices', r.prices,
    'backup', r.backup, 'has_standby', r.standby_device is not null,
    'backup_charging', r.backup and coalesce(_backup_ok(r), false),
    'created_at', r.created_at, 'started_at', r.started_at, 'ended_at', r.ended_at, 'end_reason', r.end_reason,
    'charged_micro', r.charged_micro, 'renter_device', r.renter_device,
    'computer_limit_micro', r.computer_limit_micro, 'computer_left_micro', r.computer_left_micro, 'budget_pc', r.budget_pc,
    'stop_at', _rental_stop_at(r), 'stop_with_pc', r.stop_with_pc,
    'timer_available', r.timer_available,
    'storage_renews_at', _storage_renews_at(r), 'storage_period_micro', r.storage_period_micro,
    'pay_with', r.pay_with, 'purpose', r.purpose, 'request_expires_at', r.request_expires_at,
    'quit_at', r.quit_at,
    'hours_used', round(r.hours_used_milli / 1000.0, 3),
    'host_trust', _host_trust(d.owner, r.kind),
    'host', case when r.started_at is null then jsonb_build_object('alias', d.alias)
                 else _device_contact(r.host_device) end,
    'host_name', _public_name(d.owner),
    -- v15: 'desktop' | 'server' for an Ubuntu PC (null: Terminal, Alpine, or an app before V0.0.2.1)
    'edition', r.edition)
    || _renter_gpu_json(o, case when r.kind = 'gpu' then d.info end, r.pay_with = 'platform')
    || case when r.gpu_root is null then '{}'::jsonb else jsonb_build_object(
         'gpu_root', r.gpu_root, 'gpu_name', coalesce(r.gpu_match ->> 'name', r.gpu_receipt_name)) end
    || case when r.gpu_match is null then '{}'::jsonb else jsonb_build_object(
         'gpu_missing', not _gpu_present(r, o, d.info),
         'gpu_connecting', r.id <> r.gpu_root and r.host_up_at is null and r.state <> 'ended',
         'gpu_waiting', r.state = 'ended', 'gpu_temporary', (r.gpu_match ->> 'rank')::int < 5,
         'gpu_original', r.gpu_match #>> '{target,name}', 'gpu_previous', r.gpu_match -> 'previous') end
    -- v17: a dearer backup PC took over: nothing costs anything before the renter says yes (accept_price)
    || case when r.price_ask_micro is null then '{}'::jsonb else jsonb_build_object(
         'price_ok', false, 'price_before_micro', r.price_before_micro, 'price_after_micro', r.price_ask_micro) end
    || case when r.card_pc is null then '{}'::jsonb else jsonb_build_object('card_pc', r.card_pc) end
  from offers o join devices d on d.id = o.device_id where o.id = r.host_offer
$$;

create or replace function public._hosting_json(r public.rentals, p_device uuid) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'rental_id', r.id, 'kind', r.kind, 'state', r.state, 'epoch', r.epoch,
    'offer_id', o.id,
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
    'renter_pubkey', (select pubkey from devices where id = r.renter_device and r.started_at is not null),
    'main', _device_contact(r.host_device),
    'standby', _device_contact(r.standby_device),
    'earned_micro', coalesce((
      select sum(l.delta_micro) from ledger l
      where l.rental_id = r.id and l.reason in ('earn', 'earn_backup')
        and l.user_id = (select owner from devices where id = p_device)), 0),
    -- v15: 'server' = start Ubuntu without a desktop ('desktop' or null: like before). Not why the renter rents it.
    'edition', r.edition) || _host_gpu_json(o)
    || case when r.state = 'requested' then jsonb_build_object('free', _free_offer(r.kind, r.prices)) else '{}'::jsonb end
    || case when r.kind = 'gpu' then jsonb_build_object('gpu_replaceable', r.gpu_root is not null) else '{}'::jsonb end
    || case when r.card_pc is null then '{}'::jsonb else jsonb_build_object('card_pc', r.card_pc) end
    -- v17: the renter has not said yes to this PC's price yet: don't start it, it would run for free
    || case when r.price_ask_micro is not null and r.host_device = p_device then jsonb_build_object('price_ok', false)
            else '{}'::jsonb end
  from offers o where o.id = case when r.host_device = p_device then r.host_offer else r.standby_offer end
$$;

-- v17: the "Rented" page: the running rentals p_user is part of, newest first. Everybody gets only what they may see:
-- the owner of the backup PC learns that it is the backup, for how long, the size and the public names of the renter and
-- the host, and only the renter gets the backup PC's price. Never e-mail or internet addresses, or what runs inside.
-- ready_at: when it could be used for the first time (null while it can't be used). leaves_at: the host said it stops then.
-- gone_since: the host's PC is silent since then (not right after the hub itself was away).
-- price_micro: per hour when fully used; for the renter with everything they pay now (extra_micro: the part of it for
-- the backup copy; extra_pct: how much that is while there is a copy), for the host what is left after the platform fee. ask, switches and the backup PC's price are always the PC's own price. Storage has no price per hour:
-- storage.period_micro pays for 30 days (null: storage from before hub v15, paid once for good). A switch's copy_at says
-- to the renter only if a copy was there when it moved.
create or replace function public._rented_json(p_user uuid) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  with mine as (select id from devices where owner = p_user),
  ids as (
    select r.id from rentals r where r.renter = p_user and r.state in ('starting', 'active', 'failover')
    union
    select r.id from mine m join rentals r on r.host_device = m.id where r.state in ('starting', 'active', 'failover')
    union
    select r.id from mine m join rentals r on r.standby_device = m.id where r.state in ('starting', 'active', 'failover')
  )
  select coalesce(jsonb_agg(x.j order by x.began desc, x.id), '[]'::jsonb)
  from (
    select r.id, coalesce(r.started_at, r.created_at) as began,
      jsonb_build_object(
        'id', r.id, 'epoch', r.epoch, 'role', w.role, 'kind', r.kind, 'state', r.state,
        'started_at', r.started_at, 'leaves_at', r.quit_at,
        'ready_at', case when r.ready_at is not null then coalesce(r.first_ready_at, r.ready_at) end,
        'spec', jsonb_build_object('cores', r.spec -> 'cores', 'ram_gb', r.spec -> 'ram_gb',
                                   'disk_gb', coalesce(r.spec -> 'disk_gb', r.spec -> 'gb'),
                                   'gpu_name', case when r.kind = 'gpu' then
                                     coalesce(r.gpu_match ->> 'name', nullif(o.gpu_name, ''), left(hd.info ->> 'gpu_name', 80)) end),
        'renter', jsonb_build_object('name', _public_name(r.renter), 'alias', _renter_alias(r.id)),
        'backup', jsonb_build_object(
          'why', case when r.standby_device is not null then '' when r.backup then 'searching'
                      when _free_offer(r.kind, r.prices) then 'free' else 'off' end,
          'name', _public_name(sd.owner), 'alias', sd.alias,
          'since', case when r.standby_device is not null then coalesce(r.standby_turn_at, r.standby_since) end,
          'until', case when r.standby_device is not null then coalesce(r.standby_turn_at, r.standby_since) + _backup_turn() end,
          'ready', r.standby_device is not null and r.backup_ok_at is not null and _backup_gone(r) is null,
          'copy_at', case when r.standby_device is not null then coalesce(r.backup_copy_at, r.backup_ok_at) end)
          || case when w.role = 'renter' and r.standby_device is not null and r.pay_with = 'platform' then jsonb_build_object(
               'price_micro', round(_est_price(r.kind, coalesce(r.standby_prices, r.prices), r.spec)),
               'extra_micro', m.total_micro - m.own_micro, 'extra_pct', round(_backup_rate(r) * 100),
               'over', not coalesce(_backup_price_ok(r.kind, coalesce(r.agreed_prices, r.prices),
                                                     coalesce(r.standby_prices, r.prices), r.spec), false))
             else '{}'::jsonb end)
      || case when w.role = 'backup' then jsonb_build_object(
        'host', jsonb_build_object('name', _public_name(hd.owner), 'alias', hd.alias)) else jsonb_build_object(
        'host', jsonb_build_object(
          'name', _public_name(hd.owner), 'alias', hd.alias,
          'gone_since', case when w.role = 'renter' and hd.last_seen < now() - interval '90 seconds'
                              and _hub_up_since() <= now() - interval '3 minutes' then hd.last_seen end,
          'since', coalesce((select max(s.created_at) from rental_switches s where s.rental_id = r.id), r.started_at),
          'cpu', left(hd.info ->> 'cpu', 80), 'cores', _info_num(hd.info, 'cores'), 'ram_gb', _info_num(hd.info, 'ram_gb'),
          'gpu_name', left(hd.info ->> 'gpu_name', 80), 'disk_gb', coalesce(o.cap -> 'disk_gb', o.cap -> 'gb')),
        'price_micro', case when w.role = 'renter' then m.total_micro
                            else floor(m.own_micro * (1 - _fee_for(r.kind, r.host_device))) end, 'pay_with', r.pay_with,
        'free', _free_offer(r.kind, r.prices),
        'storage', case when r.kind = 'storage' then jsonb_build_object(
          'period_micro', case when r.storage_period_at is not null then r.storage_period_micro end,
          'renews_at', case when w.role = 'renter' then _storage_renews_at(r) end) end,
        'switches', coalesce((
          select jsonb_agg(jsonb_build_object('at', s.created_at, 'reason', s.reason,
                             'from_name', _public_name(s.from_owner), 'from_alias', fd.alias,
                             'to_name', _public_name(td.owner), 'to_alias', td.alias,
                             'before_micro', case when w.role = 'renter' then s.before_micro end,
                             'after_micro', case when w.role = 'renter' then s.after_micro end,
                             'copy_at', case when w.role = 'renter' then s.copy_at end) order by s.id)
            from rental_switches s left join devices fd on fd.id = s.from_device left join devices td on td.id = s.to_device
           where s.rental_id = r.id), '[]'::jsonb)) end
      -- the renter has to say yes to this price first (the host only hears that it waits, and its own price)
      || case when w.role <> 'backup' and r.price_ask_micro is not null then jsonb_build_object(
           'ask', jsonb_build_object('before_micro', case when w.role = 'renter' then r.price_before_micro end,
                                     'after_micro', r.price_ask_micro))
         else '{}'::jsonb end
      -- the graphics card in a rented PC: the app shows it as part of that PC
      || case when r.card_pc is null then '{}'::jsonb else jsonb_build_object('card_pc', r.card_pc) end as j
    from ids join rentals r on r.id = ids.id
    join offers o on o.id = r.host_offer
    join devices hd on hd.id = r.host_device
    left join devices sd on sd.id = r.standby_device
    cross join lateral (select case when r.renter = p_user then 'renter' when hd.owner = p_user then 'host'
                                    else 'backup' end as role) w
    cross join lateral (select round(p.own) as own_micro,
                               round(p.own * (1 + case when _backup_charging(r) then _backup_rate(r) else 0 end)) as total_micro
                          from (select case when r.kind <> 'storage' then _est_price(r.kind, r.prices, r.spec) end as own) p) m
  ) x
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
-- v17: the PC most like the main host comes first, and its price is fixed now (standby_prices). First only PCs inside
-- the price limit (_backup_price_limit). Only when there is none at all, one at any price, the cheapest first: then the
-- renter is told both prices now and must say yes before it costs anything (_failover, accept_price). That needs
-- V0.0.3.0 on both sides, so older apps never get into it.
create or replace function public._pick_standby(p_rental uuid, p_exclude uuid default null) returns boolean
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
  o offers;
  host_owner uuid;
  host_private boolean;
  host_info jsonb;
  agreed jsonb;        -- v17: the prices the renter said yes to
  dear_ok boolean;     -- v17: the renter can be asked about a dearer backup PC
  dear_max numeric;    -- v17: a dearer backup PC that could stay is only swapped for one that costs no more
  before_micro bigint;
  after_micro bigint;
begin
  select * into r from rentals where id = p_rental for no key update;
  -- A private rental never sends a copy to a third party, even when the host gives notice.
  if not found or r.state not in ('starting', 'active', 'failover') or r.friend_only then return false; end if;
  -- Nor does a PC that has (or had) its host's graphics card inside: another PC could not start it.
  if exists (select 1 from rentals g where g.card_pc = r.id) then return false; end if;
  perform 1 from offers where id = r.standby_offer for no key update;
  host_owner := _device_owner(r.host_device);
  -- V0.0.2.0: a backup host that is reached the same way as the main host (Private mode on: Tor; off: the direct line)
  -- comes first, so the main host can send it backups and the renter can reach it the same way.
  select coalesce(d0.address ? 'onion', false), d0.info into host_private, host_info from devices d0 where d0.id = r.host_device;
  agreed := coalesce(r.agreed_prices, r.prices);
  dear_ok := r.pay_with = 'platform'
    and _app_new_enough((select d1.info ->> 'app' from devices d1 where d1.id = r.renter_device), '0.0.3.0');
  if r.standby_device is not null and r.standby_device is distinct from p_exclude then
    if _backup_price_ok(r.kind, agreed, coalesce(r.standby_prices, r.prices), r.spec) then
      dear_ok := false;
    else
      dear_max := _est_price(r.kind, r.standby_prices, r.spec);
    end if;
  end if;
  for pass in 1..2 loop
  exit when pass = 2 and not coalesce(dear_ok, false);
  select o2.* into o
  from offers o2 join devices d on d.id = o2.device_id
  where o2.kind = r.kind and o2.share_as = 'pc' and o2.active
    and not o2.friend_only and not o2.require_approval and _offer_available(o2, d.info, r.renter)
    and _free_offer(o2.kind, o2.prices) = _free_offer(r.kind, r.prices)
    and _gpu_unit_ok(d.info, o2.gpu_unit)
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
    -- v17: the price (Bonus hours cost one hour per hour on every PC)
    and case when pass = 1 then r.pay_with <> 'platform' or _backup_price_ok(r.kind, agreed, o2.prices, r.spec)
             else _app_new_enough(d.info ->> 'app', '0.0.3.0')
                  and (dear_max is null or _est_price(r.kind, o2.prices, r.spec) <= dear_max) end
  -- Of equal PCs the one with the Ubuntu 26.04 desktop ready comes first, so a moved desktop starts quickly
  -- v15: after the way it is reached, the most trusted hosts (Trust Score as a mini-PC host) and older accounts (up to
  -- 30 days) come first, never the cheapest: a PC asking 0 credits must not win backup jobs.
  -- v17: before trust: people who keep leaving backup jobs, or who just left this rental, come last; then the PCs most
  -- like the main host. Above the price limit (pass 2) the cheapest comes first.
  order by (coalesce(d.address ? 'onion', false) = host_private) desc,
           case when pass = 2 then _est_price(o2.kind, o2.prices, r.spec) end,
           (coalesce((select p.backup_strikes from profiles p where p.id = d.owner), 0) > 0
            or exists (select 1 from rental_switches s where s.rental_id = r.id and s.from_owner = d.owner
                          and s.reason <> 'host_moved' and s.created_at > now() - interval '24 hours')),
           -- (two friends could report the same made-up parts: a pair with 3 turns in 24 hours comes after other people,
           -- and likeness only counts with a little Trust Score and an account that is not new)
           (select count(*) from backup_pairs b where b.picked_at > now() - interval '24 hours'
              and ((b.main_owner = host_owner and b.backup_owner = d.owner)
                   or (b.main_owner = d.owner and b.backup_owner = host_owner))) >= 3,
           case when coalesce((select p.trust_minipc from profiles p where p.id = d.owner), 0) >= 2
                     and not _is_new_account(d.owner) then _pc_alike(host_info, d.info) else 0 end desc,
           coalesce((select p.trust_minipc from profiles p where p.id = d.owner), 0) desc,
           not _is_new_account(d.owner) desc,
           least(coalesce((select extract(epoch from now() - p.created_at) from profiles p where p.id = d.owner), 0), 2592000) desc,
           (coalesce(d.info ->> 'ubuntu2604_state', '') = 'ready') desc, random()
  limit 1
  for no key update of o2 skip locked;
  exit when o.id is not null;
  end loop;
  if o.id is null then
    return false;
  end if;

  if r.standby_offer is not null then
    update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
    perform _notify(_device_owner(r.standby_device), 'standby_released', jsonb_build_object('rental_id', r.id));
  end if;
  update offers set used = _spec_add(used, r.spec, 1) where id = o.id;
  update rentals set standby_device = o.device_id, standby_offer = o.id, standby_since = now(), backup_ok_at = null,
                     backup_sent = null, backup_got = null,
                     standby_prices = o.prices, standby_turn_at = now(), backup_copy_at = null,  -- v17
                     -- v15 (review 3): the main host's app version now decides _backup_ok's old-app rule
                     backup_host_app = (select case when coalesce(d0.info ->> 'app', '') ~ '^[0-9]{1,5}(\.[0-9]{1,5}){0,3}$'
                                                    then d0.info ->> 'app' end from devices d0 where d0.id = r.host_device)
   where id = r.id;
  insert into backup_pairs (main_owner, backup_owner) values (host_owner, _device_owner(o.device_id));
  -- (minutes and points: the app says how long the turn is and what leaving it would cost this person)
  perform _notify(_device_owner(o.device_id), 'rental_new', jsonb_build_object('rental_id', r.id, 'role', 'standby',
    'minutes', round(extract(epoch from _backup_turn()) / 60)::int,
    'points', -_backup_leave_points(1 + coalesce((select p.backup_strikes from profiles p
                                                   where p.id = _device_owner(o.device_id)), 0))));
  -- v17: a dearer one is never a surprise (told again only when the price is another one)
  if r.pay_with = 'platform' and not _backup_price_ok(r.kind, agreed, o.prices, r.spec) then
    before_micro := coalesce(r.price_before_micro, round(_est_price(r.kind, r.prices, r.spec)));  -- (as in _failover)
    after_micro := round(_est_price(r.kind, o.prices, r.spec));
    if r.standby_prices is null or round(_est_price(r.kind, r.standby_prices, r.spec)) <> after_micro then
      perform _notify(r.renter, 'backup_price', jsonb_build_object('rental_id', r.id, 'before_micro', before_micro,
                                                                   'after_micro', after_micro));
    end if;
  end if;
  return true;
end $$;

-- Caller holds the rental lock. A stopped backup must not stop the main PC or remain eligible for takeover.
create or replace function public._release_standby(r public.rentals) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  if not _pick_standby(r.id, r.standby_device) then
    update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
    update rentals set standby_device = null, standby_offer = null, standby_since = null, backup_ok_at = null,
                       standby_prices = null, standby_turn_at = null, backup_copy_at = null, backup_sent = null, backup_got = null
     where id = r.id;
    perform _notify(_device_owner(r.standby_device), 'standby_released', jsonb_build_object('rental_id', r.id));
  end if;
end $$;

-- v17: LOCK ORDER. Every call that changes rentals, credits or shares takes what it needs in this order, so two calls at
-- the same time wait for each other, but never in a circle (Postgres would then cancel one of them):
--  1. the renter's queue (_rent_queue), 2. the rental, a computer before its parts, 3. everybody whose credits or Trust
--  Score can change, all in one go (_lock_people), 4. their shares (offers).
-- The clean-up (_process_quits) works for many renters in one call, so it never waits at all (_lock_free).
create or replace function public._rent_queue(p_rental uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || x.renter::text)) from rentals x where x.id = p_rental;
end $$;

create or replace function public._lock_people(p_ids uuid[]) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform 1 from profiles where id = any(p_ids) order by id for no key update;
end $$;

-- Rental p_rental and its parts that still run: they can end together with their computer.
create or replace function public._with_parts(p_rental uuid) returns setof public.rentals
language sql stable set search_path = public, pg_temp as $$
  select x.* from rentals x
   where x.id = p_rental or ((x.stop_with_pc = p_rental or x.budget_pc = p_rental)
     and (x.state in ('requested', 'starting', 'active', 'failover') or x.gpu_match is not null))
$$;

create or replace function public._rental_people(p_rental uuid) returns uuid[]
language sql stable set search_path = public, pg_temp as $$
  select array(select unnest(array[x.renter, _device_owner(x.host_device), _device_owner(x.standby_device)])
                 from _with_parts(p_rental) x)
$$;

-- A payment that uses up the Wallet limit or a computer's limit ends other rentals of this renter too (_stop_at_limit):
-- everybody in them. Nobody when there is no limit.
create or replace function public._limit_people(p_renter uuid) returns uuid[]
language sql stable set search_path = public, pg_temp as $$
  select array(select unnest(array[x.renter, _device_owner(x.host_device), _device_owner(x.standby_device)])
                 from rentals x
                where x.renter = p_renter
                  and (x.state in ('requested', 'starting', 'active', 'failover') or x.gpu_match is not null)
                  and (x.computer_limit_micro is not null or x.budget_pc is not null or x.stop_with_pc is not null
                       or exists (select 1 from profiles p where p.id = p_renter and p.wallet_left_micro is not null)))
$$;

-- For the clean-up: takes a rental with its parts, their people and shares, but only when all of them are free right
-- now. A busy one (false) is left for the next clean-up.
create or replace function public._lock_free(p_rental uuid) returns boolean
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  ids uuid[];
  got int;
begin
  ids := array(select x.id from _with_parts(p_rental) x);
  perform 1 from rentals where id = any(ids) order by id for no key update skip locked;
  get diagnostics got = row_count;
  if got < cardinality(ids) then
    return false;
  end if;
  ids := array(select distinct p from unnest(_rental_people(p_rental)) p where p is not null);
  perform 1 from profiles where id = any(ids) order by id for no key update skip locked;
  get diagnostics got = row_count;
  if got < cardinality(ids) then
    return false;
  end if;
  ids := array(select distinct o from _with_parts(p_rental) x, unnest(array[x.host_offer, x.standby_offer]) o where o is not null);
  perform 1 from offers where id = any(ids) order by id for no key update skip locked;
  get diagnostics got = row_count;
  return got = cardinality(ids);
end $$;

-- v17: LEAVING A BACKUP JOB. The owner of the backup PC of rental r loses Trust Score when it leaves before its 30
-- minutes are over. p_why:
--  * 'gave_up': they stopped sharing in the app or gave the job up. It counts now.
--  * 'off': the share is off. It counts now too: turning it on again a moment later doesn't bring the job back. Apps
--    before V0.0.3.0 also turn it off for a moment when they start, so they get 5 minutes, but only 3 times a day.
--  * 'offline': the PC went silent (lost internet). It has 5 minutes to come back (_settle_backup_leaves).
-- Not leaving: the normal change after 30 minutes, taking over, and the rental ending; those never call this. The
-- renter gets the next backup PC at once either way. The caller holds the rental's lock.
create or replace function public._note_backup_leave(r public.rentals, p_why text) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  owner_id uuid := _device_owner(r.standby_device);
  left_at timestamptz := now();
  counts_now boolean := p_why = 'gave_up';
  note bigint;
begin
  if owner_id is null or r.state not in ('starting', 'active', 'failover') then
    return;
  end if;
  -- It left when it did, not when the hub noticed: a turn that was not over then stays unfinished.
  if p_why = 'offline' then
    select coalesce(last_seen, now()) into left_at from devices where id = r.standby_device;
  elsif p_why = 'off' then
    select least(updated_at, now()) into left_at from offers where id = r.standby_offer;
    counts_now := _backup_app_new(r)
      or (select count(*) from backup_leaves l where l.user_id = owner_id and l.state = 'forgiven' and l.offer_id is not null
            and l.noticed_at > now() - interval '24 hours') >= 3;
  end if;
  if coalesce(r.standby_turn_at, r.standby_since) + _backup_turn() <= left_at then
    return;
  end if;
  -- One absence can hit several rentals: it is noted once.
  if p_why <> 'gave_up'
     and exists (select 1 from backup_leaves l where l.device_id = r.standby_device and l.noticed_at >= left_at) then
    return;
  end if;
  if counts_now then
    perform _lock_people(array[owner_id]);
  end if;
  insert into backup_leaves (user_id, device_id, rental_id, offer_id, due_at)
  values (owner_id, r.standby_device, r.id, case when p_why = 'off' then r.standby_offer end,
          case when counts_now then now() else now() + _backup_grace() end)
  on conflict (device_id) where state = 'waiting' do update set due_at = least(backup_leaves.due_at, excluded.due_at)
  returning id into note;
  if counts_now then
    perform _count_backup_leave(note);
  end if;
end $$;

-- One leave that counts: 3 points, and 10 from the 3rd time in a row (_backup_leave_points). Everything within 5
-- minutes is one incident, however many rentals or PCs it hit.
create or replace function public._count_backup_leave(p_note bigint) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  l backup_leaves;
  times int;
  points int;
begin
  select * into l from backup_leaves where id = p_note;
  if not found then
    return;
  end if;
  perform _lock_people(array[l.user_id]);
  select * into l from backup_leaves where id = p_note and state = 'waiting' for no key update;
  if not found then
    return;
  end if;
  if exists (select 1 from backup_leaves x where x.user_id = l.user_id and x.id <> l.id and x.state = 'counted'
               and x.noticed_at > l.noticed_at - _backup_grace() and x.noticed_at < l.noticed_at + _backup_grace()) then
    update backup_leaves set state = 'same' where id = l.id;
    return;
  end if;
  update backup_leaves set state = 'counted' where id = l.id;
  update profiles set backup_strikes = backup_strikes + 1 where id = l.user_id returning backup_strikes into times;
  points := _backup_leave_points(times);
  perform _trust(l.user_id, 'minipc', points,
                 case when points < _backup_leave_points(1) then 'left_backup_again' else 'left_backup' end, l.rental_id);
  perform _notify(l.user_id, 'backup_left', jsonb_build_object('rental_id', l.rental_id, 'points', -points, 'times', times,
                                                               'next', -_backup_leave_points(times + 1)));
end $$;

-- p_device: this PC talks to the hub now. When it is back within the 5 minutes (with its share on again, if that was
-- off), the note is forgotten. Then all notes whose 5 minutes are over count. When the hub was away meanwhile, nobody
-- could come back, so the 5 minutes start again. It locks people: nothing after it may wait for a rental.
create or replace function public._settle_backup_leaves(p_device uuid default null) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  n record;
  up timestamptz := _hub_up_since();
begin
  update backup_leaves l set state = 'forgiven'
   where l.device_id = p_device and l.state = 'waiting'
     and now() <= greatest(l.due_at, case when up > l.noticed_at then up + _backup_grace() end)
     and (l.offer_id is null or exists (select 1 from offers o where o.id = l.offer_id and o.active));
  for n in select l.id, l.noticed_at from backup_leaves l join profiles p on p.id = l.user_id
            where l.state = 'waiting' and l.due_at <= now()
            order by l.user_id, l.id for no key update of l, p skip locked loop
    if up > n.noticed_at and up + _backup_grace() > now() then
      update backup_leaves set due_at = up + _backup_grace() where id = n.id;
    else
      perform _count_backup_leave(n.id);
    end if;
  end loop;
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
-- v17: a banned host loses nothing: it did not leave by itself.
create or replace function public._quit_trust(r public.rentals) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  notice numeric := 0;
  delta int;
begin
  if r.state not in ('starting', 'active', 'failover')
     or exists (select 1 from profiles p where p.id = _device_owner(r.host_device)
                  and (p.banned_at is not null or p.ban_until > now())) then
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
-- v17: every credit the renter really paid (p_paid_micro) is worth at most one hour on standby, so a nearly free rental
-- can't make Bonus hours out of nothing. The clock moves only by the time that counted, so a cheap rental takes nothing
-- away from a normal one with the same backup PC.
drop function if exists public._standby_bonus(uuid, uuid, numeric);
create or replace function public._standby_bonus(p_device uuid, p_rental uuid, p_seconds numeric, p_paid_micro bigint) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  owner_id uuid;
  from_at timestamptz;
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
  select standby_counted_at into last_at from profiles where id = owner_id for no key update;
  from_at := now() - make_interval(secs => p_seconds::double precision);
  last_at := greatest(coalesce(last_at, from_at), from_at);
  -- (+ 1: the payment was rounded down)
  secs := floor(least(extract(epoch from now() - last_at), (p_paid_micro + 1) * 3600 / 1000000.0))::bigint;
  if secs < 1 then
    return;
  end if;
  update profiles set standby_progress_s = standby_progress_s + secs,
                      standby_counted_at = last_at + make_interval(secs => secs)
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

-- All three credit charges (metered use, buying storage, renewing storage) go through here, with the renter
-- locked. Null means unlimited. The Wallet never stops Bonus hours or cuts short an already paid storage period.
create or replace function public._debit_rent(p_user uuid, p_rental uuid, p_amount bigint) returns boolean
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  exhausted boolean;
begin
  update profiles set credits_micro = credits_micro - p_amount, spent_micro = spent_micro + p_amount,
                      wallet_left_micro = wallet_left_micro - p_amount
   where id = p_user and p_amount > 0 and credits_micro >= p_amount
     and (wallet_left_micro is null or wallet_left_micro >= p_amount)
   returning wallet_left_micro = 0 into exhausted;
  if not found then
    raise exception 'Not enough credits or Wallet limit left for this rental.';
  end if;
  insert into ledger (user_id, delta_micro, reason, rental_id) values (p_user, -p_amount, 'rent', p_rental);
  return coalesce(exhausted, false);
end $$;

create or replace function public._stop_at_limit(p_user uuid, p_pc uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform _end_rental(x.id, 'ended', case when p_pc is null then 'wallet_limit' else 'computer_limit' end)
    from rentals x
   where x.renter = p_user and x.pay_with = 'platform' and x.kind <> 'storage'
     and (p_pc is not null or not _free_offer(x.kind, x.prices))
     and (x.state in ('starting', 'active', 'failover') or x.gpu_match is not null)
     and (p_pc is null or x.id = p_pc or x.budget_pc = p_pc);
end $$;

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
  due_ids uuid[];
  first_due timestamptz;
  balance bigint;
  wallet_left bigint;
begin
  select * into r from rentals where id = p_rental for no key update;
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
  if days < 27 or (days < 30 and r.storage_warned_at is not null) or _storage_renews_at(r) is null then
    return;
  end if;
  next_micro := _storage_once(r.prices, r.spec);
  if next_micro = 0 then
    if days = 30 then
      update rentals set storage_period_at = r.storage_period_at + interval '30 days', storage_days_paid = 0,
                         storage_warned_at = null where id = r.id;
    end if;
    return;
  end if;
  perform _release_holds(r.renter);
  select credits_micro, wallet_left_micro into balance, wallet_left from profiles where id = r.renter for no key update;
  if days < 30 then
    -- The same Wallet pays every copy. report_usage holds the renter lock across the warning and renewal.
    select sum(x.storage_period_micro), min(x.storage_period_at) + interval '30 days', array_agg(x.id)
      into due_micro, first_due, due_ids from rentals x
     where x.renter = r.renter and x.kind = 'storage' and x.state in ('starting', 'active', 'failover')
       and x.storage_period_micro > 0 and x.storage_period_at <= now() - interval '27 days' and _storage_renews_at(x) is not null;
    if balance < due_micro or wallet_left < due_micro then
      perform _notify(r.renter, 'storage_renew_low', jsonb_build_object(
        'rental_id', r.id, 'need_micro', due_micro, 'at', first_due,
        'wallet_limit', coalesce(wallet_left < due_micro, false)));
      update rentals set storage_warned_at = now() where id = any(due_ids) and storage_warned_at is null;
    end if;
  elsif wallet_left < next_micro then
    perform _end_rental(r.id, 'ended', 'storage_wallet_limit');
  elsif balance < next_micro then
    perform _end_rental(r.id, 'ended', 'storage_unpaid');
  else
    if next_micro > 0 and _debit_rent(r.renter, r.id, next_micro) then
      perform _stop_at_limit(r.renter, null);
    end if;
    update rentals set storage_period_at = r.storage_period_at + interval '30 days', storage_period_micro = next_micro,
                       storage_host_micro = floor(next_micro * (1 - _fee()))::bigint, storage_days_paid = 0,
                       storage_warned_at = null, charged_micro = charged_micro + next_micro
     where id = r.id;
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
    if p_reason in ('renter_stopped', 'stop_timer') then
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
  search boolean;
  t_end timestamptz := now();
  cutoff timestamptz;
begin
  select * into r from rentals where id = p_rental for no key update;
  if not found or r.state in ('ended', 'out_of_credit', 'denied') then
    if r.gpu_match is not null and p_reason in ('renter_stopped', 'stop_timer', 'computer_stopped', 'wallet_limit', 'computer_limit',
                                               'moderator_stopped', 'account_banned') then
      update rentals set gpu_match = null where id = r.id;
    end if;
    return;
  end if;
  -- A late heartbeat must not extend the final bill, even when a manual stop races the timer.
  cutoff := _rental_stop_at(r);
  if cutoff <= now() then
    t_end := cutoff;
    p_state := 'ended';
    p_reason := 'stop_timer';
  end if;
  perform _lock_people(_rental_people(r.id));  -- v17: see _rent_queue
  perform 1 from offers where id in (select unnest(array[x.host_offer, x.standby_offer]) from _with_parts(r.id) x)
   order by id for no key update;
  update offers set used = _spec_add(used, r.spec, -1) where id = r.host_offer;
  if r.standby_offer is not null then
    update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
  end if;
  search := r.gpu_match is not null and p_reason in ('host_lost', 'host_stopped', 'host_left');
  update rentals set state = p_state, ended_at = t_end, end_reason = p_reason,
                     gpu_receipt_name = r.gpu_match ->> 'name',
                     gpu_match = case when search then r.gpu_match end where id = r.id;
  if r.kind = 'minipc' and p_reason in ('stop_timer', 'renter_stopped', 'renter_canceled', 'moderator_stopped') then
    -- A manual Stop must not depend on the app staying open to stop the remaining parts.
    perform _end_rental(x.id, 'ended', case when p_reason in ('stop_timer', 'moderator_stopped') then p_reason
                                           when x.state = 'requested' then 'renter_canceled'
                                           when x.budget_pc is not null then 'computer_stopped'
                                           else 'renter_stopped' end) from rentals x
     where x.stop_with_pc = r.id and x.renter = r.renter
       and (x.state in ('requested', 'starting', 'active', 'failover') or x.gpu_match is not null);
  elsif r.stop_at is not null and r.kind = 'minipc' then
    -- If the PC ends early (e.g. a spending cap), don't delete prepaid copies early or let them renew past the timer.
    update rentals set stop_at = r.stop_at where stop_with_pc = r.id and renter = r.renter
       and state in ('requested', 'starting', 'active', 'failover');
  end if;
  if r.computer_limit_micro is not null and p_reason <> 'stop_timer' then
    perform _end_rental(g.id, 'ended', case when p_reason in ('wallet_limit', 'computer_limit') then p_reason else 'computer_stopped' end)
      from rentals g where g.budget_pc = r.id and g.renter = r.renter
        and (g.state in ('starting', 'active', 'failover') or g.gpu_match is not null);
  end if;
  if r.kind = 'minipc' then
    perform _end_rental(g.id, 'ended', 'computer_stopped') from rentals g
     where g.stop_with_pc = r.id and g.renter = r.renter and (g.gpu_match is not null or g.card_pc = r.id);
  end if;
  perform _storage_settle(r, p_reason);  -- v15: storage paid for 30 days: the host's last days, or money back
  delete from relay_signals where rental_id = r.id;  -- v14: no more connection setup for it
  if r.card_pc is not null and p_reason <> 'moderator_stopped' then
    null;  -- v17: the card in a rented PC ends with that PC or is rented again with it: only the PC tells people
  elsif r.kind = 'gpu' and p_reason in ('host_lost', 'host_stopped', 'host_left')
     and _app_new_enough((select d.info ->> 'app' from devices d where d.id = r.renter_device), '0.0.3.0') then
    perform _notify(r.renter, 'gpu_left', jsonb_build_object('rental_id', r.id, 'searching', search) || _gpu_notice(r));
  elsif p_reason <> 'gpu_upgraded' then
    perform _notify(r.renter, 'rental_ended', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  end if;
  if r.card_pc is null or p_reason = 'moderator_stopped' then
    perform _notify(_device_owner(r.host_device), 'rental_ended', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  end if;
  if r.standby_device is not null then
    perform _notify(_device_owner(r.standby_device), 'rental_ended', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
  end if;

  -- Trust Score. Only rentals that really ran for 10+ minutes count, so nobody can farm points.
  -- v10: a storage host being offline costs nothing (the files wait until it is back).
  host_owner := _device_owner(r.host_device);
  served := r.state <> 'requested' and r.started_at is not null and r.started_at < t_end - interval '10 minutes'
            and (r.kind <> 'minipc' or r.ready_at is not null);  -- v15 (review 3): a mini-PC that was never ready doesn't
  -- Free shares have no earnings, trust rewards or account-age progress. Early departures still incur penalties.
  if r.pay_with = 'platform' and _free_offer(r.kind, r.prices) then
    served := false;
  elsif r.state <> 'requested' and r.started_at is not null then
    perform _note_use_day(r.renter);  -- v15: a rental that really ran is a day of use for both
    perform _note_use_day(host_owner);
  end if;
  if p_reason = 'host_lost' and r.state <> 'requested' then
    if r.kind <> 'storage' then
      perform _trust(host_owner, r.kind, -5, 'went_offline', r.id);
    end if;
  elsif p_reason in ('host_stopped', 'host_left') then
    perform _quit_trust(r);
  elsif served and p_reason in ('renter_stopped', 'stop_timer', 'out_of_credit', 'wallet_limit', 'computer_limit') then
    -- v15: points only come from someone else (see _trust_fair), so fake renters or hosts can't farm them.
    if _trust_fair(host_owner, r.renter) then
      perform _trust(host_owner, r.kind, 1, 'stayed_online', r.id);
      if r.pay_with = 'cash_hours' then
        perform _trust(host_owner, r.kind, 2, 'served_cash_hours', r.id);
      end if;
    end if;
    if p_reason in ('renter_stopped', 'stop_timer') and _trust_fair(r.renter, host_owner) then
      perform _trust(r.renter, 'renter', 1, 'finished_job', r.id);
    end if;
  end if;
end $$;

-- Lock and recheck before ending a PC: the renter may have just removed or moved the timer.
-- p_pc: this PC and its parts (the caller is in the renter's queue). Without it all that are due: part of the clean-up.
create or replace function public._expire_timers(p_pc uuid default null) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  due uuid;
begin
  if p_pc is not null then
    for due in select id from rentals where stop_at <= now() and state in ('requested', 'starting', 'active', 'failover')
               and (id = p_pc or stop_with_pc = p_pc) order by id for no key update loop
      perform _end_rental(due, 'ended', 'stop_timer');
    end loop;
    return;
  end if;
  for due in select id from rentals where stop_at <= now() and state in ('requested', 'starting', 'active', 'failover')
             order by id for no key update skip locked loop
    if _lock_free(due) then
      perform _end_rental(due, 'ended', 'stop_timer');
    end if;
  end loop;
end $$;

-- A request the host said no to (or did not answer in time): frees the space it held.
create or replace function public._deny_request(p_rental uuid, p_reason text) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
begin
  select * into r from rentals where id = p_rental for no key update;
  if not found or r.state <> 'requested' then
    return;
  end if;
  update offers set used = _spec_add(used, r.spec, -1) where id = r.host_offer;
  update rentals set state = 'denied', ended_at = now(), end_reason = p_reason where id = r.id;
  perform _notify(r.renter, 'request_denied', jsonb_build_object('rental_id', r.id, 'reason', p_reason));
end $$;

create or replace function public._expire_requests() returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  due uuid;
begin
  for due in select id from rentals where state = 'requested' and request_expires_at <= now()
             order by id for no key update skip locked loop
    if _lock_free(due) then
      perform _deny_request(due, 'request_expired');
    end if;
  end loop;
end $$;

-- Deletes what the Privacy page (docs/privacy.html) promises to keep only for a while: ad-reward IP addresses and old
-- usernames after 90 days, hub messages after 7 days, work-package logs after 30 days, and (v15) the answer to "Why are
-- you renting this?" after 90 days. device_sync (PCs) and account_overview (phones) run it now and then, so it also
-- happens when nobody watches ads or changes a username.
create or replace function public._delete_old_records() returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  if not pg_try_advisory_xact_lock(hashtext('fastcompute-old-records')) then return; end if;  -- v17: one at a time
  delete from ad_claims where created_at < now() - interval '90 days';
  delete from public_name_log where created_at < now() - interval '90 days';
  delete from inbox where created_at < now() - interval '7 days';
  delete from package_log where created_at < now() - interval '30 days';
  delete from renter_reports where created_at < now() - interval '7 days';  -- v14
  delete from relay_signals where created_at < now() - interval '10 minutes';  -- v14
  delete from relay_tickets where expires_at < now() - interval '2 days';  -- v14
  update rentals set use_reason = null where id in (select x.id from rentals x where x.use_reason is not null
     and x.created_at < now() - interval '90 days' for no key update skip locked);  -- v15
  delete from ip_gifts where given_at < now() - interval '30 days';  -- v15: the free-credit addresses, 30 days at most
  delete from backup_leaves where state <> 'waiting' and noticed_at < now() - interval '90 days';  -- v17
  delete from backup_pairs where picked_at < now() - interval '1 day';  -- v17
end $$;

-- Moves a rental to its standby host. Returns false if there is no online standby.
-- v17: from now on the rental has the backup PC's own price, as it was when the PC was picked. Above the limit
-- (_backup_price_limit) nothing costs anything until the renter says yes to exactly that price (accept_price); every
-- move asks again. The spending limits and the stop timer belong to the rental and stay as they are.
create or replace function public._failover(p_rental uuid, p_reason text) returns boolean
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  r rentals;
  old_owner uuid;
  new_owner uuid;
  agreed jsonb;
  new_prices jsonb;
  before_micro bigint;
  after_micro bigint;
  ask boolean;
begin
  select * into r from rentals where id = p_rental for no key update;
  if not found or r.state not in ('starting', 'active', 'failover') or r.standby_device is null then
    return false;
  end if;
  if r.stop_at <= now() then
    perform _end_rental(r.id, 'ended', 'stop_timer');
    return false;
  end if;
  old_owner := _device_owner(r.host_device);
  new_owner := _device_owner(r.standby_device);
  perform _lock_people(_rental_people(r.id));
  -- v17: accounts that turned out to belong together after the pick never take over from each other
  if _linked(new_owner, r.renter) or _linked(new_owner, old_owner) then
    perform _release_standby(r);
    return _failover(p_rental, p_reason);  -- (the next one was just checked, or there is none)
  end if;
  agreed := coalesce(r.agreed_prices, r.prices);
  new_prices := coalesce(r.standby_prices, r.prices);
  ask := r.pay_with = 'platform' and not coalesce(_backup_price_ok(r.kind, agreed, new_prices, r.spec), false);
  if ask and not _app_new_enough((select d.info ->> 'app' from devices d where d.id = r.renter_device), '0.0.3.0') then
    return false;  -- (the renter's app went back to an older version, which can't ask)
  end if;
  if r.pay_with = 'platform' then
    before_micro := coalesce(r.price_before_micro, round(_est_price(r.kind, r.prices, r.spec)));
    after_micro := round(_est_price(r.kind, new_prices, r.spec));
  end if;
  -- The current standby already reserved this renter's place. Admission rules affect new reservations only.
  perform 1 from devices d join offers o on o.device_id = d.id
   where d.id = r.standby_device and o.id = r.standby_offer and d.last_seen > now() - interval '90 seconds'
     and not r.friend_only and not o.friend_only and _gpu_unit_ok(d.info, o.gpu_unit)
   for share of o;
  if not found then
    return false;
  end if;

  update offers set used = _spec_add(used, r.spec, -1) where id = r.host_offer;
  update rentals
     set host_device = r.standby_device, host_offer = r.standby_offer,
         standby_device = null, standby_offer = null, standby_since = null,
         quit_notice_at = null, quit_at = null,
         epoch = epoch + 1, state = 'failover', last_report = greatest(last_report, now()),
         -- v15: the mini-PC costs nothing on the new host until the renter's app says it is ready there, and (like a
         -- new one) it ends after 45 minutes if it never is (_process_quits)
         ready_at = null, first_ready_at = coalesce(first_ready_at, ready_at), moved_at = now(), host_up_at = null,
         prices = new_prices, agreed_prices = agreed,
         price_ask_micro = case when ask then after_micro end, price_before_micro = case when ask then before_micro end,
         standby_prices = null, standby_turn_at = null, backup_ok_at = null, backup_copy_at = null, backup_sent = null, backup_got = null
   where id = r.id;
  insert into rental_switches (rental_id, from_device, to_device, from_owner, reason, before_micro, after_micro, copy_at)
  values (r.id, r.host_device, r.standby_device, old_owner, p_reason, before_micro, after_micro,
          case when r.backup_ok_at is not null then coalesce(r.backup_copy_at, r.backup_ok_at) end);
  update profiles set backup_strikes = 0 where id = new_owner and backup_strikes > 0;  -- it stepped in
  if p_reason = 'host_lost' then
    if r.kind <> 'storage' then
      perform _trust(_device_owner(r.host_device), r.kind, -5, 'went_offline', r.id);
    end if;
  elsif p_reason in ('host_stopped', 'host_moved') then
    perform _quit_trust(r);
  end if;
  perform _notify(r.renter, 'failover', jsonb_build_object('rental_id', r.id, 'reason', p_reason,
                  'price_before_micro', before_micro, 'price_after_micro', after_micro, 'ask', ask));
  perform _notify(_device_owner(r.standby_device), 'promoted',
                  jsonb_build_object('rental_id', r.id, 'reason', p_reason, 'ask', ask));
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
  select * into r from rentals where id = p_rental for no key update;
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
-- v17: one clean-up at a time. Each rental is checked again when it is locked (it may have become ready just now), and a
-- busy one waits for the next clean-up (_lock_free).
create or replace function public._process_quits() returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  due uuid;
begin
  if not pg_try_advisory_xact_lock(hashtext('fastcompute-cleanup')) then
    return;
  end if;
  perform _expire_timers();
  for due in select id from rentals where quit_at <= now() and state in ('starting', 'active', 'failover')
             order by id for no key update skip locked loop
    if _lock_free(due) then
      perform _host_leave(due, true);
    end if;
  end loop;
  -- v15: a mini-PC the renter's app never said is ready ends 45 minutes after it started, for free (it never cost
  -- anything, see report_usage), so nobody can hold a host's place without paying. After a move to another host the
  -- 45 minutes start again (moved_at).
  for due in select id from rentals where kind = 'minipc' and ready_at is null and state in ('starting', 'active', 'failover')
               and coalesce(moved_at, started_at, created_at) < now() - interval '45 minutes'
             order by id for no key update skip locked loop
    if _lock_free(due) then
      perform _end_rental(due, 'ended', 'never_ready');
    end if;
  end loop;
  -- v15: storage paid for 30 days at a time: a host that has been away for 7 days lost its copy. The rental ends and
  -- the days not paid go back to the renter (_storage_settle). v17: not right after the hub itself was away.
  if _hub_up_since() > now() - interval '3 minutes' then
    return;
  end if;
  for due in select r.id from rentals r join devices d on d.id = r.host_device
              where r.kind = 'storage' and r.storage_period_at is not null and r.state in ('starting', 'active', 'failover')
                and coalesce(d.last_seen, 'epoch'::timestamptz) < now() - interval '7 days'
              order by r.id for no key update of r skip locked for share of d skip locked loop
    if _lock_free(due) then
      perform _end_rental(due, 'ended', 'host_lost');
    end if;
  end loop;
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

-- v16: changing only the warning must not refill a running budget (even from another device).
create or replace function public.set_credit_limits(p_warning_micro bigint, p_action text, p_limit_micro bigint default null)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  p profiles;
begin
  if p_warning_micro is null or p_warning_micro not between 1000000 and 1000000000000 or p_warning_micro % 1000000 <> 0 then
    raise exception 'Pick a warning between 1 and 1,000,000 whole credits.';
  end if;
  if p_action is null or p_action not in ('keep', 'start', 'remove')
     or (p_action = 'start') <> (p_limit_micro is not null)
     or p_limit_micro not between 1000000 and 1000000000000 or p_limit_micro % 1000000 <> 0 then
    raise exception 'Pick a Wallet limit between 1 and 1,000,000 whole credits, or turn it off.';
  end if;
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || uid::text));
  update profiles set warning_micro = p_warning_micro,
                      wallet_limit_micro = case when p_action = 'keep' then wallet_limit_micro else p_limit_micro end,
                      wallet_left_micro = case when p_action = 'keep' then wallet_left_micro else p_limit_micro end
   where id = uid returning * into p;
  if not found then
    raise exception 'call ensure_profile first';
  end if;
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
  select * into p from profiles where id = uid for no key update;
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

  perform pg_advisory_xact_lock(hashtext('fastcompute-device:' || p_pubkey));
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
  g rentals;
begin
  if p_address is not null and (jsonb_typeof(p_address) <> 'object' or length(p_address::text) > 1000) then
    raise exception 'bad address';
  end if;
  p_address := _clean_address(p_address);
  if p_info is not null and (jsonb_typeof(p_info) <> 'object' or length(p_info::text) > 4000) then
    raise exception 'bad device info';
  end if;
  -- v17: the hub is there (see hub_beat; one call every 20 s writes it, the others don't wait)
  update hub_beat b set at = now(), up_since = case when b.at < now() - interval '60 seconds' then now() else b.up_since end
   where b.id = (select h.id from hub_beat h where h.id = 1 and h.at < now() - interval '20 seconds' for no key update skip locked);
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
  perform _settle_backup_leaves(d.id);  -- v17
  -- v17: from here on nothing waits for a busy rental (see _rent_queue): the next sync does it.
  perform _expire_requests();
  perform _process_quits();

  -- Only announce a successor on the first heartbeat that gives its host the new rental.
  for g in update rentals r set host_up_at = now()
    from offers o where r.host_device = d.id and r.host_offer = o.id and r.kind = 'gpu'
      and r.id <> r.gpu_root and r.gpu_match is not null and r.host_up_at is null
      and r.state in ('starting', 'active') and _gpu_present(r, o, d.info)
      and r.id in (select x.id from rentals x where x.host_device = d.id and x.kind = 'gpu' and x.gpu_match is not null
                      and x.host_up_at is null and x.state in ('starting', 'active') for no key update skip locked)
    returning r.*
  loop
    perform _notify(g.renter, 'gpu_replaced', jsonb_build_object('rental_id', g.id, 'host', d.alias,
      'name', g.gpu_match ->> 'name', 'gpu_min', g.prices -> 'gpu_min',
      'temporary', (g.gpu_match ->> 'rank')::int < 5, 'upgrade', g.gpu_match #> '{previous,upgrade}'));
  end loop;

  return jsonb_build_object(
    'now', now(),
    'profile', (select _profile_json(p) from profiles p where p.id = uid),
    'rented', _rented_json(uid),  -- v17
    'discord_invite', (select discord_invite from hub_meta where id = 1),
    'device', case when d.id is null then null else jsonb_build_object('id', d.id, 'alias', d.alias) end,
    -- A recent, eligible PC counts even if it has no offers. Return only the number of accounts.
    'users_online', (
      select count(distinct dev.owner)
      from devices dev join profiles p on p.id = dev.owner
      where dev.last_seen > now() - interval '90 seconds' and _app_active(dev.info ->> 'app')
        and p.banned_at is null and (p.ban_until is null or p.ban_until <= now())),
    'offers', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'kind', o.kind, 'share_as', o.share_as, 'active', o.active,
                                          'cap', o.cap, 'used', o.used, 'prices', o.prices, 'internet', o.internet,
                                          'accept_cash_hours', o.accept_cash_hours) || _host_gpu_json(o)
                          || case when o.mod_stop is not null then jsonb_build_object('mod_stop', o.mod_stop) else '{}'::jsonb end
                          || case when o.daily_window is not null then jsonb_build_object('window_open', _pc_window_open(o.daily_window, now()))
                                  else '{}'::jsonb end
                          || case when o.friend_only then jsonb_build_object('friend_only', true, 'friend_name', _public_name(o.friend_id))
                                  else '{}'::jsonb end)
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
        and (r.gpu_match is not null or r.state not in ('ended', 'out_of_credit', 'denied') or r.ended_at > now() - interval '1 day'
             -- v17: the cards a rented PC had show as long as that PC: they are part of what it costs
             or (r.card_pc is not null and exists (select 1 from rentals p where p.id = r.card_pc
                   and (p.state not in ('ended', 'out_of_credit', 'denied') or p.ended_at > now() - interval '1 day'))))), '[]'::jsonb),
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
-- v16: a GPU 'pc' share can name an extra card in p_cap.gpu_unit and p_cap.gpu_name alongside slots.
-- p_share_mode: paid (normal public prices), free (public), friend (private and free).
-- Resolve a username only when explicitly selected. A refresh uses the stored account, never a recycled name.
-- p_host_controls: omitted by older clients, which must not clear a PC's saved admission rules.
-- p_resume: the stop seen by this host before it turns this share back on.
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, text, jsonb, boolean);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, text, jsonb, boolean, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text, text, int);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text, text, int, text, text);
drop function if exists public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text, text, int, text, text, jsonb);
create or replace function public.upsert_offer(p_device uuid, p_kind text, p_active boolean, p_cap jsonb, p_prices jsonb, p_internet boolean,
                                               p_accept_cash_hours boolean default false, p_share_as text default 'pc',
                                               p_agreed_host text default null, p_slots int default null,
                                               p_share_mode text default null, p_friend_name text default null,
                                               p_host_controls jsonb default null, p_resume uuid default null)
returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  o offers;
  share text := coalesce(p_share_as, 'pc');
  places int;
  v_unit text := coalesce(p_cap ->> 'gpu_unit', '');
  v_name text;
  v_cap jsonb;
  v_info jsonb;
  v_mode text := coalesce(p_share_mode, case when p_friend_name is not null then 'friend' end);
  v_friend uuid;
  v_prices jsonb;
  v_limited jsonb;
  v_max bigint;
  v_window jsonb;
  v_approval boolean;
begin
  select info into v_info from devices where id = p_device and owner = uid for no key update;
  if not found then
    raise exception 'unknown device';
  end if;
  if p_kind not in ('minipc', 'storage', 'gpu') then
    raise exception 'bad kind';
  end if;
  if not _share_as_ok(p_kind, share) then
    raise exception 'bad share type';
  end if;
  if v_mode not in ('paid', 'free', 'friend') or (v_mode = 'friend' and share <> 'pc')
     or (p_friend_name is not null and v_mode <> 'friend') then
    raise exception 'Choose public, free or friend sharing.';
  end if;
  if (p_cap ? 'gpu_unit' and jsonb_typeof(p_cap -> 'gpu_unit') <> 'string')
     or (v_unit <> '' and (p_kind <> 'gpu' or share <> 'pc' or v_unit !~ '^a[0-9a-f]{16}$')) then
    raise exception 'bad GPU unit';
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
  v_cap := _clean_spec(p_kind, p_cap, true);
  if v_unit <> '' then
    if (v_cap ->> 'slots')::int > 1 then
      raise exception 'Only one slot per extra graphics card.';
    end if;
    if jsonb_typeof(p_cap -> 'gpu_name') not in ('string', 'null') then
      raise exception 'bad GPU name';
    end if;
    v_name := left(nullif(trim(p_cap ->> 'gpu_name'), ''), 80);
  end if;
  select * into o from offers where device_id = p_device and kind = p_kind and share_as = share and gpu_unit = v_unit for no key update;
  if coalesce(p_active, true) and o.mod_stop is not null and p_resume is distinct from o.mod_stop then
    raise exception 'A moderator stopped this share. Turn it on again in the latest app to restart it.';
  end if;
  v_window := o.daily_window;
  v_approval := coalesce(o.require_approval, false);
  if p_host_controls is not null then
    if p_kind <> 'minipc' or share <> 'pc' or jsonb_typeof(p_host_controls -> 'require_approval') is distinct from 'boolean'
       or not (p_host_controls ? 'daily_window') then
      raise exception 'Choose the hours and approval setting for a whole PC.';
    end if;
    v_approval := (p_host_controls ->> 'require_approval')::boolean;
    v_window := nullif(p_host_controls -> 'daily_window', 'null'::jsonb);
    if v_window is not null then
      if coalesce(v_window ->> 'start', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
         or coalesce(v_window ->> 'end', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
         or v_window ->> 'start' = v_window ->> 'end' then
        raise exception 'Pick different start and end times for new rentals.';
      end if;
      if (v_window ->> 'zone' is distinct from o.daily_window ->> 'zone' or o.daily_window is null)
         and not exists (select 1 from pg_catalog.pg_timezone_names where name = v_window ->> 'zone') then
        raise exception 'This PC needs a valid time zone for sharing hours.';
      end if;
      v_window := jsonb_build_object('start', v_window ->> 'start', 'end', v_window ->> 'end', 'zone', v_window ->> 'zone');
    end if;
  end if;
  if o.friend_only and v_mode is null then
    -- Older apps can stop a private share, but must never republish it as public.
    if coalesce(p_active, true) then raise exception 'Update FastCompute to change this private share.'; end if;
    v_mode := 'friend';
  end if;
  if v_mode = 'friend' then
    if p_friend_name is not null then
      perform _require_active_app();
      perform _require_terms(uid);
      if trim(p_friend_name) !~ '^[A-Za-z0-9_]{3,20}$' then
        raise exception 'Enter a FastCompute username (3 to 20 letters, numbers or _).';
      end if;
      select id into v_friend from profiles where lower(public_name) = lower(trim(p_friend_name)) and banned_at is null;
    elsif v_unit <> '' and coalesce(p_active, true) then
      -- Extra cards follow the primary card, including when the friend's username has changed.
      select friend_id into v_friend from offers
       where device_id = p_device and kind = 'gpu' and share_as = 'pc' and gpu_unit = '' and friend_only;
    else
      v_friend := o.friend_id;
    end if;
    if (coalesce(p_active, true) or p_friend_name is not null)
       and (v_friend is null or v_friend = uid or _linked(uid, v_friend)) then
      raise exception 'Choose another FastCompute username. This account is not available for sharing.';
    end if;
  end if;
  if (coalesce(p_active, true) or p_friend_name is not null)
     and (v_friend is distinct from o.friend_id or coalesce(v_mode = 'friend', false) <> o.friend_only)
     and (o.active or exists (
       select 1 from rentals x where (x.host_offer = o.id or x.standby_offer = o.id)
         and x.state in ('requested', 'starting', 'active', 'failover'))) then
    raise exception 'Stop sharing and finish existing rentals before changing friends.';
  end if;
  if v_mode in ('free', 'friend') then
    v_prices := _clean_prices(p_kind, '{"cpu_core_h":0,"ram_gb_h":0,"disk_gb_day":0,"net_gb":0,"gb":0,"gpu_min":0}'::jsonb);
  else
    v_prices := _clean_prices(p_kind, case when coalesce(p_active, true) then p_prices else _lower_to_caps(p_prices) end);
    v_limited := _offer_prices(v_prices, uid, v_info,
                              case when v_unit <> '' then coalesce(v_name, o.gpu_name) else v_info ->> 'gpu_name' end);
    if v_limited <> v_prices and coalesce(p_active, true) and _ver(_client_version()) >= _ver('0.0.3.0') then
      if p_kind = 'gpu' then
        raise exception 'That price is too high. The most is % credits per GPU-hour.',
          case when (v_limited ->> 'gpu_min')::bigint = 500000000 / 60 then 500 else 250 end using hint = 'price_too_high';
      end if;
      v_max := case when v_limited -> 'cpu_core_h' <> v_prices -> 'cpu_core_h' then (v_limited ->> 'cpu_core_h')::bigint
                    else (v_limited ->> 'ram_gb_h')::bigint end;
      raise exception 'That price is too high. The most is %.', _credits_text(v_max) using hint = 'price_too_high';
    end if;
    v_prices := v_limited;
  end if;
  insert into offers (device_id, kind, share_as, gpu_unit, gpu_name, active, cap, used, prices, internet, accept_cash_hours, slots, updated_at,
                      friend_only, friend_id, daily_window, require_approval)
  values (p_device, p_kind, share, v_unit, v_name, coalesce(p_active, true), v_cap, _zero_spec(p_kind), v_prices,
          coalesce(p_internet, true), coalesce(p_accept_cash_hours, false) and not _free_offer(p_kind, v_prices), places, now(),
          coalesce(v_mode = 'friend', false), v_friend, v_window, v_approval)
  on conflict (device_id, kind, share_as, gpu_unit) do update
    set active = excluded.active, cap = excluded.cap, prices = excluded.prices,
        mod_stop = case when not excluded.active then offers.mod_stop end,
        gpu_name = coalesce(excluded.gpu_name, offers.gpu_name),
        friend_only = excluded.friend_only, friend_id = excluded.friend_id,
        daily_window = excluded.daily_window, require_approval = excluded.require_approval,
        internet = excluded.internet, accept_cash_hours = excluded.accept_cash_hours,
        slots = coalesce(excluded.slots, offers.slots), updated_at = now()
  returning * into o;
  return jsonb_build_object('id', o.id, 'kind', o.kind, 'share_as', o.share_as, 'active', o.active, 'cap', o.cap, 'used', o.used,
                            'prices', o.prices, 'internet', o.internet, 'accept_cash_hours', o.accept_cash_hours,
                            'slots', o.slots) || _host_gpu_json(o)
         || case when o.friend_only then jsonb_build_object('friend_only', true, 'friend_name', _public_name(o.friend_id))
                 else '{}'::jsonb end;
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
-- v17: card: the graphics card offer of a public PC ({ offer, prices, name }), for renting the PC with the card in it
-- (create_rental's in_pc). Missing: it has none for everyone.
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
    select jsonb_agg(x order by (x ->> 'friend_only')::boolean desc, (x ->> 'trust')::int desc,
                       (x ->> 'est_per_hour')::numeric, x ->> 'host')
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
        'free', _free_offer(o.kind, o.prices), 'friend_only', o.friend_only,
        'accept_cash_hours', o.accept_cash_hours and not _free_offer(o.kind, o.prices),
        'internet', o.internet,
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
        'trust_all', (select trust_renter + trust_minipc + trust_gpu + trust_storage from profiles where id = d.owner))
        || _renter_gpu_json(o, d.info, o.kind = 'gpu')
        || case when o.require_approval then jsonb_build_object('require_approval', true) else '{}'::jsonb end
        || case when o.kind = 'gpu' then jsonb_build_object(
             'gpu_replaceable', _gpu_card(_renter_gpu_json(o, d.info, true)) is not null) else '{}'::jsonb end
        || case when o.kind = 'minipc' and share = 'pc' and not o.friend_only then coalesce((
             select jsonb_build_object('card', jsonb_build_object('offer', g.id, 'prices', g.prices,
                                                                  'name', _renter_gpu_json(g, d.info, true) ->> 'gpu_name'))
               from offers g where g.device_id = o.device_id and g.kind = 'gpu' and g.share_as = 'pc' and g.gpu_unit = ''
                and g.active and not g.friend_only and not g.require_approval), '{}'::jsonb) else '{}'::jsonb end as x
      from offers o join devices d on d.id = o.device_id
      where o.kind = p_kind and o.share_as = share and o.active and d.owner <> uid
        and _offer_available(o, d.info, uid)
        and _gpu_unit_ok(d.info, o.gpu_unit)
        and not _linked(d.owner, uid)  -- v14: nor of accounts that used the same PC or phone
        and _app_active(d.info ->> 'app')  -- v15: nor of PCs whose app is too old to share (see hub_meta.active_min_app)
        and d.last_seen > now() - interval '90 seconds'
        and _fits(o.cap, o.used, need)
        and (o.slots is null or (_slots_used(o.id) < o.slots and _fits(_slot_cap(o.cap, o.slots), '{}'::jsonb, need)))
        and (o.kind <> 'minipc' or _host_max_cores(d.info) is null or coalesce((need ->> 'cores')::int, 1) <= _host_max_cores(d.info))
      order by o.friend_only desc, _host_trust(d.owner, o.kind) desc, _est_price(o.kind, o.prices, need), d.alias
      limit least(greatest(coalesce(p_limit, 10), 1), 50)
    ) s), '[]'::jsonb);
end $$;

-- Bonus hours and approval-only whole PCs wait up to 10 minutes for the host to say yes.
-- p_backup reserves a standby host too (whole mini-PCs paid with credits only; +15% of the usage cost, _backup_extra).
-- p_purpose 'ram' makes an "Add to My Computer" RAM part: the memory plus 1 free CPU core and the smallest disk.
-- p_agreed_rules: the rules version the renter agreed to just before ("I will not run anything illegal, AI deepfakes or
-- crypto-mining..."), needed for every mini-PC (whole PCs and RAM/CPU parts) and every storage rental.
-- v15: storage is prepaid for 30 days, then renewed at the same price. Pre-v15 purchases do not renew.
-- v15: whole PCs (apps from V0.0.2.1) also say p_edition ('desktop' | 'server': Ubuntu with or without a desktop; null
-- for Terminal and Alpine) and p_use_reason (why: 'ai' | 'gaming' | 'render' | 'general'; null = skipped). A Server
-- only starts on a host that says it can make Ubuntu Server (_servers): older hosts would start the desktop.
-- v16: only a whole PC can start a computer budget. GPUs join by its rental ID, not a client-generated label.
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text, text);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text, text, text, text);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text, text, text, text, jsonb);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text, text, text, text, bigint, uuid);
drop function if exists public.create_rental(uuid, uuid, jsonb, boolean, text, text, text, text, text, bigint, uuid, jsonb);
create or replace function public.create_rental(p_offer uuid, p_renter_device uuid, p_spec jsonb, p_backup boolean,
                                                p_pay_with text default 'platform', p_purpose text default null,
                                                p_agreed_rules text default null, p_edition text default null,
                                                p_use_reason text default null, p_computer_limit_micro bigint default null,
                                                p_budget_pc uuid default null, p_expected_prices jsonb default null,
                                                p_stop_with_pc uuid default null)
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
  is_free boolean;
  once bigint := 0;
  v_wait timestamptz;  -- v15: no new mini-PC before this (2 never_ready endings)
  v_mins int;
  v_kind text;         -- v15 (review 3): the offer's kind, for the 24-hour limits
  v_when text;
  v_many boolean := false;  -- v17: too much GPU time not confirmed in all
  v_edition text := nullif(trim(coalesce(p_edition, '')), '');   -- v15
  v_reason text := nullif(trim(coalesce(p_use_reason, '')), ''); -- v15
  card jsonb;
  v_card_pc uuid;      -- v17: the renter's PC this graphics card goes into
  v_in_pc boolean := coalesce(p_spec -> 'in_pc' = 'true'::jsonb, false);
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
  select kind into v_kind from offers where id = p_offer and (not friend_only or friend_id = uid);
  if not found then raise exception 'that offer is not available any more'; end if;
  -- v15: at most 3 rentals still starting (waiting for the host's yes, or a mini-PC not ready yet) and at most 8 at the
  -- same time per account, so nobody can hold many places without paying. Only prepaid storage is exempt from the 8
  -- (a computer's two storage copies come after its PC and graphics cards).
  -- Graphics cards neither count in the 3 nor are held back by it: a computer's cards come after its PC (rent-many
  -- s186: a PC with 4 cards stopped at the 3rd card), and a card costs nothing until it runs a job anyway. They do
  -- count in the 8.
  if v_kind = 'minipc' and (select count(*) from rentals x where x.renter = uid and x.kind <> 'gpu'
        and (x.state = 'requested'
             or (x.kind = 'minipc' and x.ready_at is null and x.state in ('starting', 'active', 'failover')))) >= 3 then
    raise exception 'You have 3 rentals that are still starting. Wait until one is ready, then try again.';
  end if;
  -- v15 (review): a mini-PC that never gets ready is free (it ends after 45 minutes, never_ready), so after 2 of them in
  -- 24 hours no new mini-PC (whole PC or RAM/CPU part) for this account until 24 hours after the older one. Review 3:
  -- every ending counts (also a renter that stops it before saying "ready"), but only where the host really ran it:
  -- a host reports usage only while the mini-PC runs (engine/roles/host.js measure), so its first report since the
  -- mini-PC started or moved there (host_up_at). A mini-PC the host never got running (slow Ubuntu prep, a broken host)
  -- does not count against the renter.
  -- Graphics cards: after 2 rentals in 24 hours whose GPU time the renter's app did not confirm (gpu_not_confirmed, or
  -- stopped by the renter with the host's time more than 3 minutes ahead), no new graphics card until 24 hours after
  -- the older one. v17: a card in a rented PC is rented again when the renter's app or internet comes back, so those have
  -- their own limit: 6 in 24 hours. They don't count for the other cards.
  if v_kind = 'minipc' then
    select x.ended_at + interval '24 hours' into v_wait from rentals x
     where x.renter = uid and x.kind = 'minipc' and x.ready_at is null and x.ended_at > now() - interval '24 hours'
       and x.host_up_at >= coalesce(x.moved_at, x.started_at, x.created_at)
     order by x.ended_at desc offset 1 limit 1;
  elsif v_kind = 'gpu' then
    select x.ended_at + interval '24 hours' into v_wait from rentals x
     where x.renter = uid and x.kind = 'gpu' and x.ended_at > now() - interval '24 hours' and (x.card_pc is not null) = v_in_pc
       and (x.end_reason = 'gpu_not_confirmed'
            or (x.end_reason in ('renter_stopped', 'stop_timer') and x.gpu_host_s - (coalesce(x.gpu_renter_s, 0) * 1.05 + 2) > 180))
     order by x.ended_at desc offset case when v_in_pc then 5 else 1 end limit 1;
    v_many := v_in_pc and v_wait is not null;
    if v_wait is null and not v_in_pc then
      -- v17: many short ones count too, also the ones still running, whatever ended them and for all accounts of this
      -- person: more than 6 minutes in all from at least 3 rentals (a PC that crashes once or twice never gets there).
      select max(y.at) + interval '24 hours' into v_wait from (
        select z.at, sum(z.gap) over (order by z.at desc, z.id) as total, row_number() over (order by z.at desc, z.id) as n
          from (select x.id, x.renter, coalesce(x.ended_at, now()) as at,
                       x.gpu_host_s - (coalesce(x.gpu_renter_s, 0) * 1.05 + 2) as gap
                  from rentals x
                 where x.kind = 'gpu' and x.card_pc is null and (x.ended_at is null or x.ended_at > now() - interval '24 hours')) z
         where z.gap > 0 and (z.renter = uid or _linked(z.renter, uid))) y
       where y.total > 360 and y.n >= 3;
      v_many := v_wait is not null;
    end if;
  end if;
  if v_wait is not null then
    v_mins := greatest(ceil(extract(epoch from v_wait - now()) / 60), 1)::int;
    v_when := case when v_mins >= 90 then 'about ' || round(v_mins / 60.0) || ' hours'
                   when v_mins >= 60 then 'about 1 hour'
                   when v_mins = 1 then '1 minute' else v_mins || ' minutes' end;
    if v_many then
      raise exception 'Your app did not say how long your last graphics cards worked. You can rent a new one in %.', v_when;
    elsif v_kind = 'gpu' then
      raise exception 'Your app did not say how long your last 2 graphics cards worked. You can rent a new one in %.', v_when;
    end if;
    raise exception 'Your last 2 computers never started. You can rent a new one in %.', v_when;
  end if;
  if p_budget_pc is not null then
    perform 1 from rentals x where x.id = p_budget_pc and x.renter = uid and x.renter_device = p_renter_device
      and x.purpose = 'minipc' and x.pay_with = 'platform' and x.computer_left_micro > 0
      and (x.stop_at is null or x.stop_at > now())
      and x.state in ('starting', 'active', 'failover') for no key update;
    if not found or pay <> 'platform' or v_kind <> 'gpu' or (p_stop_with_pc is not null and p_stop_with_pc <> p_budget_pc) then
      raise exception 'A graphics card needs your running computer with a spending limit on this device.';
    end if;
  elsif p_stop_with_pc is not null then
    perform 1 from rentals x where x.id = p_stop_with_pc and x.renter = uid and x.renter_device = p_renter_device
      and x.purpose = 'minipc' and x.state in ('starting', 'active', 'failover')
      and (x.stop_at is null or x.stop_at > now())
      and (v_kind = 'storage' or (v_kind = 'gpu' and x.pay_with = pay and x.computer_limit_micro is null)) for no key update;
    if not found then
      raise exception 'This part needs your running computer on this device.';
    end if;
  end if;
  if v_kind = 'storage' then
    -- This payment can use up the Wallet limit, and that ends the renter's other rentals too (_limit_people).
    perform _lock_people(_limit_people(uid) || array[uid, (select _device_owner(x.device_id) from offers x where x.id = p_offer)]);
  else
    perform _lock_people(array[uid]);
  end if;
  perform _release_holds(uid);  -- v14: credits on hold that are due count before paying
  select * into o from offers where id = p_offer for no key update;
  if not found or not o.active then
    raise exception 'that offer is not available any more';
  end if;
  select * into d from devices where id = o.device_id;
  if not _offer_available(o, d.info, uid) then
    raise exception 'that offer is not available any more';
  end if;
  -- A free offer can switch from private to public without changing its price.
  if p_spec -> 'expected_friend_only' = 'true'::jsonb and not o.friend_only then
    raise exception 'This offer is no longer private. Review the offer before renting.';
  end if;
  if o.kind = 'minipc' and p_spec ? 'expected_approval'
     and p_spec -> 'expected_approval' is distinct from to_jsonb(o.require_approval) then
    raise exception 'Host approval changed. Review this PC on the Rent page before renting.';
  end if;
  -- v17: the card in a rented PC keeps its first price for as long as that PC runs, like the PC itself
  if v_in_pc and o.kind = 'gpu' then
    o.prices := coalesce((select x.prices from rentals x where x.card_pc = coalesce(p_budget_pc, p_stop_with_pc) and x.renter = uid
                             and x.host_offer = o.id order by x.created_at desc limit 1), o.prices);
  end if;
  is_free := _free_offer(o.kind, o.prices);
  if (o.kind <> 'storage' or is_free) and (select count(*) from rentals x where x.renter = uid
        and (x.kind <> 'storage' or _free_offer(x.kind, x.prices))
        and x.state in ('requested', 'starting', 'active', 'failover')) >= 8 then
    raise exception 'You can have at most 8 rentals at the same time. Stop one first.';
  end if;
  select * into me from profiles where id = uid;
  if pay = 'platform' and not is_free and me.wallet_left_micro = 0 then
    raise exception 'Wallet limit reached. Start a new limit or turn it off in Wallet.';
  end if;
  if p_expected_prices is not null and o.prices is distinct from p_expected_prices then
    raise exception 'The price changed. Review the offer again before renting.';
  end if;
  if o.kind in ('minipc', 'storage') and length(trim(coalesce(p_agreed_rules, ''))) = 0 then
    raise exception 'please agree to the FastCompute rules first';
  end if;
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
  if not _app_active(d.info ->> 'app') or not _gpu_unit_ok(d.info, o.gpu_unit) then
    raise exception 'that offer is not available any more';
  end if;
  if o.kind = 'gpu' and p_spec ? 'expected_gpu_name'
     and p_spec ->> 'expected_gpu_name' is distinct from _renter_gpu_json(o, d.info, true) ->> 'gpu_name' then
    raise exception 'The graphics card changed. Review the offer again before renting.';
  end if;
  if o.kind = 'storage' and pay <> 'platform' then
    raise exception 'Storage is paid with credits only.';
  end if;
  -- v17: the card goes inside the renter's PC on this host (checked above: their own, running, on this device)
  if o.kind = 'gpu' and p_spec -> 'in_pc' = 'true'::jsonb then
    select x.id into v_card_pc from rentals x
     where x.id = coalesce(p_budget_pc, p_stop_with_pc) and x.host_device = d.id and x.edition = 'desktop'
       and x.pay_with = 'platform' and pay = 'platform' and not x.friend_only and not x.backup and x.standby_device is null
       and x.quit_at is null and o.share_as = 'pc' and o.gpu_unit = '' and not o.friend_only and not o.require_approval
       and not exists (select 1 from rentals g where g.card_pc = x.id and g.state in ('starting', 'active', 'failover'));
    if v_card_pc is null then
      raise exception 'This PC can''t give you its graphics card right now.';
    end if;
  end if;
  if pay = 'cash_hours' and (is_free or not o.accept_cash_hours) then
    raise exception 'this host does not take Bonus hours';
  end if;
  -- A request holds a place for up to 10 minutes: one waiting request per host, and at most 3 to the
  -- same host in 24 hours that it did not say yes to
  waiting := pay = 'cash_hours' or o.require_approval;
  if waiting then
    if exists (select 1 from rentals x where x.renter = uid and x.host_device = d.id and x.state = 'requested') then
      raise exception 'You already asked this host. Wait for their answer.';
    end if;
    if (select count(*) from rentals x where x.renter = uid and x.host_device = d.id and x.state = 'denied'
          and x.created_at > now() - interval '24 hours') >= 3 then
      raise exception 'You asked this host 3 times today. Try another host, or try again tomorrow.';
    end if;
  end if;
  if pay = 'platform' and not is_free and coalesce(me.credits_micro, 0) < 1000000 then
    raise exception 'You need at least 1 credit to rent this. To get more, share your PC or watch ads in the phone app.';
  elsif pay = 'cash_hours' and coalesce(me.cash_hours_milli, 0) < 250 then
    raise exception 'not enough Bonus hours (you need at least 15 minutes)';
  end if;

  purpose := coalesce(p_purpose, case when o.share_as in ('ram', 'cpu') then o.share_as else o.kind end);
  if p_computer_limit_micro is not null and (pay <> 'platform' or purpose <> 'minipc'
     or p_computer_limit_micro not between 1000000 and 1000000000000 or p_computer_limit_micro % 1000000 <> 0) then
    raise exception 'A computer limit needs a whole PC paid in credits and 1 to 1,000,000 whole credits.';
  end if;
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
    if me.wallet_left_micro < once then
      raise exception 'Not enough Wallet limit left. This storage copy costs % for 30 days.', _credits_text(once);
    end if;
    if coalesce(me.credits_micro, 0) < once then
      raise exception 'not enough credits (storing % GB costs %)', spec ->> 'gb', _credits_text(once);
    end if;
  end if;

  update offers set used = _spec_add(used, spec, 1) where id = o.id;
  insert into rentals (kind, renter, renter_device, host_device, host_offer, spec, prices, agreed_prices, friend_only, backup, state,
                       pay_with, purpose, started_at, request_expires_at, agreed_rules, edition, use_reason, renter_app,
                       computer_limit_micro, computer_left_micro, budget_pc, stop_with_pc, timer_available, backup_extra, card_pc)
  values (o.kind, uid, p_renter_device, d.id, o.id, spec, o.prices, o.prices, o.friend_only,
          -- A backup preference, not a reservation. A waiting PC only gets a standby after approval. A free PC has none.
          coalesce(p_backup, false) and purpose = 'minipc' and pay = 'platform' and not o.friend_only and not is_free,
          case when waiting then 'requested' else 'starting' end,
          pay, purpose,
          case when waiting then null else now() end,
          case when waiting then now() + interval '10 minutes' end,
          nullif(left(trim(coalesce(p_agreed_rules, '')), 20), ''),
          v_edition, v_reason, _client_version(), p_computer_limit_micro, p_computer_limit_micro, p_budget_pc,
          coalesce(p_budget_pc, p_stop_with_pc), purpose = 'minipc' and _ver(_client_version()) >= _ver('0.0.3.0'), _backup_extra(),
          v_card_pc)
  returning * into r;
  -- Older apps never opt in. A client cannot supply its own target, rank or price ceiling.
  if o.kind = 'gpu' and o.share_as = 'pc' and not waiting and v_card_pc is null and p_spec -> 'auto_replace' = 'true'::jsonb then
    card := _gpu_card(_renter_gpu_json(o, d.info, true));
    if card is not null then
      update rentals set gpu_root = r.id, gpu_match = jsonb_build_object(
        'target', card, 'max', o.prices -> 'gpu_min', 'name', card ->> 'name', 'rank', 5)
       where id = r.id;
    end if;
  end if;
  if r.agreed_rules is not null then
    insert into consents (user_id, kind, version, rental_id) values (uid, 'rules', r.agreed_rules, r.id);
  end if;
  if o.kind = 'storage' then
    if once > 0 and _debit_rent(uid, r.id, once) then
      perform _stop_at_limit(uid, null);
    end if;
    -- v15: this pays for 30 days. The host gets its part day by day while it keeps the copy (_storage_days); days it
    -- does not keep it go back to the renter (_storage_settle).
    update rentals set charged_micro = once, storage_period_at = now(), storage_period_micro = once,
                       storage_host_micro = floor(once * (1 - _fee()))::bigint, storage_days_paid = 0
     where id = r.id;
  end if;
  if waiting then
    perform _notify(d.owner, 'rental_request', jsonb_build_object('rental_id', r.id, 'kind', r.kind, 'pay_with', pay));
  elsif v_card_pc is null then  -- (a card in a rented PC: the host heard of that PC already)
    perform _notify(d.owner, 'rental_new', jsonb_build_object('rental_id', r.id, 'role', 'main', 'pay_with', r.pay_with,
                                                              'free', _free_offer(r.kind, r.prices)));
    if r.backup then
      perform _pick_standby(r.id);
    end if;
  end if;
  select * into r from rentals where id = r.id;
  return _renting_json(r);
end $$;

-- Buy the exact storage copies the renter saw, in one transaction. A changed price, full host or
-- insufficient funds for even the last copy must leave no earlier payment or reservation behind.
drop function if exists public.create_storage_rentals(uuid, jsonb, text, uuid);
create or replace function public.create_storage_rentals(p_renter_device uuid, p_copies jsonb, p_agreed_rules text,
                                                         p_pc uuid default null, p_keep_files boolean default true)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  item jsonb;
  part jsonb;
  ids jsonb := '[]'::jsonb;
  paid_gpu boolean;
begin
  if jsonb_typeof(p_copies) is distinct from 'array' or jsonb_array_length(p_copies) not between 1 and 100 then
    raise exception 'Review the storage copies and their prices before renting.';
  end if;
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || uid::text));
  if p_pc is not null then
    perform 1 from rentals where id = p_pc and renter = uid and renter_device = p_renter_device
      and (stop_at is null or stop_at > now())
      and purpose = 'minipc' and (state in ('starting', 'active', 'failover')
        or (state = 'requested' and not _app_new_enough(_client_version(), '0.0.3.0'))) for no key update;
    if not found then
      raise exception 'The computer is no longer available. No storage was charged.';
    end if;
    -- A free PC can still have paid cards. Check before a debit could stop them at the Wallet limit.
    select exists (select 1 from rentals x where x.stop_with_pc = p_pc and x.renter = uid and x.kind = 'gpu'
                    and x.pay_with = 'platform' and not _free_offer(x.kind, x.prices)
                    and x.state in ('starting', 'active', 'failover')) into paid_gpu;
  end if;
  -- Different renters can choose the same two offers in opposite order. People come before offers (_rent_queue).
  perform _lock_people(_limit_people(uid) || uid || array(select _device_owner(x.device_id) from offers x
    where x.id in (select (value ->> 'offer_id')::uuid from jsonb_array_elements(p_copies))));
  perform 1 from offers where id in (select (value ->> 'offer_id')::uuid from jsonb_array_elements(p_copies))
   order by id for no key update;
  for item in select value from jsonb_array_elements(p_copies) loop
    if jsonb_typeof(item -> 'cost_micro') is distinct from 'number' then
      raise exception 'Review the storage copies and their prices before renting.';
    end if;
    part := create_rental((item ->> 'offer_id')::uuid, p_renter_device,
                          jsonb_build_object('gb', item -> 'gb', 'expected_friend_only', item -> 'expected_friend_only'),
                          false, p_agreed_rules => p_agreed_rules,
                          p_stop_with_pc => case when p_keep_files is false then p_pc end);
    if (part ->> 'kind') is distinct from 'storage' or (part -> 'charged_micro') is distinct from (item -> 'cost_micro') then
      raise exception 'The storage price changed. Review the copies and price again.';
    end if;
    ids := ids || jsonb_build_array(part -> 'rental_id');
  end loop;
  if p_pc is not null and not exists (
    select 1 from rentals x join profiles p on p.id = x.renter
     where x.id = p_pc and x.renter = uid and x.renter_device = p_renter_device and x.kind = 'minipc'
       and (x.state in ('starting', 'active', 'failover')
            or (x.state = 'requested' and not _app_new_enough(_client_version(), '0.0.3.0')))
       and (x.pay_with = 'cash_hours' or (_free_offer(x.kind, x.prices) and not paid_gpu)
            or (p.credits_micro > 0 and coalesce(p.wallet_left_micro, 1) > 0))
  ) then
    raise exception 'Paid computer parts need credits and Wallet limit left over. No storage was charged.';
  end if;
  return ids;
end $$;

-- The host answers a whole-PC or Bonus-hours request. The request already holds its place.
create or replace function public.answer_rental_request(p_rental uuid, p_accept boolean) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  perform _rent_queue(p_rental);
  select * into r from rentals where id = p_rental for no key update;
  if not found or _device_owner(r.host_device) is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.state <> 'requested' then
    raise exception 'that request was already answered';
  end if;
  if r.request_expires_at <= now() then
    perform _deny_request(r.id, 'request_expired');
  elsif p_accept and r.kind = 'gpu' and exists (
    select 1 from offers o join devices d on d.id = o.device_id
    where o.id = r.host_offer and (not o.active or not _gpu_unit_ok(d.info, o.gpu_unit))
  ) then
    perform _deny_request(r.id, 'host_denied');
  elsif coalesce(p_accept, false) then
    perform _require_active_app();  -- v15: a host app too old to share can't take a new rental (saying no always works)
    if r.purpose = 'minipc' then
      perform 1 from offers o join devices d on d.id = o.device_id
       where o.id = r.host_offer and d.id = r.host_device and o.active and _offer_available(o, d.info, r.renter)
         and d.last_seen > now() - interval '90 seconds' and _app_active(d.info ->> 'app')
         and (r.pay_with <> 'platform' or (_supports_host_controls(d.info) and _app_active(r.renter_app)))
         and not _linked(d.owner, r.renter) and _fits(o.cap, '{}'::jsonb, o.used)
         and (o.slots is null or (_slots_used(o.id) <= o.slots and _fits(_slot_cap(o.cap, o.slots), '{}'::jsonb, r.spec)))
         and (r.edition is distinct from 'server' or _servers(d.info) <> '{}'::jsonb)
         and o.prices = r.prices and (r.pay_with <> 'cash_hours' or o.accept_cash_hours)
       for share of o;
      if not found or not exists (
        select 1 from profiles where id = r.renter and banned_at is null and (ban_until is null or ban_until <= now())
          and case when r.pay_with = 'cash_hours' then cash_hours_milli >= 250
                   else _free_offer(r.kind, r.prices) or (credits_micro >= 1000000 and coalesce(wallet_left_micro, 1) > 0) end
      ) then
        perform _deny_request(r.id, 'request_unavailable');
        return jsonb_build_object('state', 'denied', 'reason', 'request_unavailable');
      end if;
    end if;
    update rentals set state = 'starting', started_at = now(), last_report = now(), request_expires_at = null where id = r.id;
    if r.backup then perform _pick_standby(r.id); end if;
    perform _notify(r.renter, 'request_accepted', jsonb_build_object('rental_id', r.id, 'pay_with', r.pay_with));
    perform _notify(uid, 'rental_new', jsonb_build_object('rental_id', r.id, 'role', 'main', 'pay_with', r.pay_with,
                                                       'free', _free_offer(r.kind, r.prices)));
  else
    perform _deny_request(r.id, 'host_denied');
  end if;
  select * into r from rentals where id = p_rental;
  return jsonb_build_object('state', r.state);
end $$;

-- Called by the main host about once a minute with measured usage since the last report.
-- Charges the renter and pays the host after the platform fee (50%), and the standby (_backup_pay).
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
  hours_s numeric;                -- v17: all seconds paid with Bonus hours, this report included
  host_gross bigint := 0;
  host_part bigint := 0;
  sb_part bigint := 0;
  fee numeric;
  left_after bigint;
  wallet_left bigint;
  computer_left bigint;
  pc uuid;
  gpu_gap boolean := false;
  bill_from timestamptz;          -- v15: a mini-PC is billed from here
  gone text;                      -- v17: why the backup PC is not there (_backup_gone)
  away boolean;                   -- v17: the backup PC went silent just before its change
  renter_gone boolean := false;   -- v15: an old renter app's GPU rental whose PC went silent ends
begin
  -- Serialize with starts and all sibling charges BEFORE locking any part. The last charge may stop them all.
  select x.renter, x.budget_pc, x.stop_with_pc, x.host_device
    into r.renter, r.budget_pc, r.stop_with_pc, r.host_device from rentals x where x.id = p_rental;
  if not found then
    raise exception 'unknown rental';
  end if;
  host_owner := _device_owner(p_device);
  if host_owner is distinct from uid or r.host_device <> p_device then
    raise exception 'not the host of this rental';
  end if;
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || r.renter::text));
  -- A part may report before the next sync. Settle only through the PC deadline, never renew past it.
  perform _expire_timers(coalesce(r.stop_with_pc, p_rental));
  if r.budget_pc is not null then
    -- _end_rental locks the PC before its cards too.
    perform 1 from rentals where id = r.budget_pc for no key update;
  end if;
  select * into r from rentals where id = p_rental for no key update;
  if not found then
    raise exception 'unknown rental';
  end if;
  if r.host_device <> p_device then  -- it may have moved while waiting
    raise exception 'not the host of this rental';
  end if;
  if jsonb_typeof(u) <> 'object' then
    raise exception 'bad usage';
  end if;
  if r.state in ('requested', 'denied') or r.end_reason = 'renter_canceled' then
    return jsonb_build_object('state', r.state, 'epoch', r.epoch, 'earned_micro', 0);
  end if;

  if r.state in ('ended', 'out_of_credit') then
    -- final settlement allowed for 5 minutes after the end, up to the end time
    -- (v17: a mini-PC whose host went silent for too long costs nothing for that time, also when the host comes back)
    if r.end_reason in ('wallet_limit', 'computer_limit') or (r.kind = 'minipc' and r.end_reason = 'host_lost')
       or r.ended_at < now() - interval '5 minutes' or r.last_report >= r.ended_at then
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
  if r.price_ask_micro is not null then
    period := 0;  -- v17: the renter has not said yes to this PC's price yet, so not even the 15 minutes begin
  elsif r.kind = 'minipc' then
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
      -- (v17: not right after the hub itself was away)
      renter_gone := r.state in ('starting', 'active', 'failover') and _hub_up_since() <= now() - interval '3 minutes';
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
  -- v17: after a move the same use never costs more than the limit allows, so a PC with cheap cores and very dear memory
  -- can't get around it. After accept_price the agreed prices are this PC's own.
  if r.kind = 'minipc' and r.epoch > 1 and r.agreed_prices is not null and _backup_price_limit() is not null then
    cost := least(cost, _backup_price_limit() * (v_cpu / 3600 * (r.agreed_prices ->> 'cpu_core_h')::numeric
                                                 + v_ram / 3600 * (r.agreed_prices ->> 'ram_gb_h')::numeric
                                                 + v_disk / 86400 * (r.agreed_prices ->> 'disk_gb_day')::numeric));
  end if;
  -- v17: from here on several people's credits change, and this report can end the rental with its parts, or all rentals
  perform _lock_people(_rental_people(r.id) || _limit_people(r.renter));
  -- v15: only once the backup host really has a copy (_backup_ok); before that the renter pays nothing extra either
  if _backup_charging(r) then
    premium := cost * _backup_rate(r);
    standby_owner := _device_owner(r.standby_device);
  end if;

  if r.pay_with = 'cash_hours' then
    -- time-based: hours are spent in thousandths; the host is paid in Trust Score when the rental ends well.
    -- run_s = seconds the mini-PC really ran since the last report (the host measures it), so time it was not
    -- running (the renter's app was closed, a restart) is never charged. Older host apps don't send it.
    -- v17: always counted from all seconds so far, so many small reports never cost more than one big one.
    hours_s := coalesce(r.hours_used_s, r.hours_used_milli * 3.6)
             + least(period, case when u ? 'run_s' then greatest(coalesce((u ->> 'run_s')::numeric, 0), 0) else period end);
    total := greatest(floor(hours_s * 1000 / 3600)::bigint - r.hours_used_milli, 0);
    if r.kind = 'storage' then
      total := 0;  -- v10: storage is never charged per hour
    end if;
    select cash_hours_milli into balance from profiles where id = r.renter for no key update;
    charge := least(total, balance);
    if charge > 0 then
      update profiles set cash_hours_milli = cash_hours_milli - charge where id = r.renter;
      insert into ledger (user_id, delta_micro, reason, rental_id, currency) values (r.renter, -charge, 'rent', r.id, 'cash_hours');
    end if;
    update rentals set hours_used_milli = hours_used_milli + charge, hours_used_s = hours_s where id = r.id;
  elsif not _free_offer(r.kind, r.prices) then
    -- A free lease still reports measured use and obeys the timer/confirmation checks. It neither
    -- consumes a budget nor ends because its renter has no credits or remaining Wallet allowance.
    total := floor(cost + premium)::bigint;
    pc := coalesce(r.budget_pc, case when r.computer_limit_micro is not null then r.id end);
    if pc is not null then
      select computer_left_micro into computer_left from rentals where id = pc and renter = r.renter for no key update;
      computer_left := coalesce(computer_left, 0);
    end if;
    select credits_micro, wallet_left_micro into balance, wallet_left from profiles where id = r.renter for no key update;
    -- PostgreSQL LEAST ignores nulls (no limit). Split only the actual payment, including the backup premium.
    charge := least(total, balance, wallet_left, computer_left);
    if charge > 0 then
      -- A replacement keeps its own full metered charge, even on a final report after the next handover. It pays the
      -- normal fee too, so two accounts can't make Bonus hours by swapping a card.
      fee := _fee_for(r.kind, r.host_device);
      host_gross := floor(charge * cost / (cost + premium))::bigint;
      host_part := floor(host_gross * (1 - fee))::bigint;
      sb_part := floor((charge - host_gross) * _backup_pay() / _backup_rate(r))::bigint;
      perform _debit_rent(r.renter, r.id, charge);
      if pc is not null then
        update rentals set computer_left_micro = computer_left_micro - charge where id = pc;
      end if;
      perform _pay(host_owner, host_part, 'earn', r.id);
      perform _pay(standby_owner, sb_part, 'earn_backup', r.id);
    end if;
  end if;
  left_after := balance - charge;

  -- The backup host's Bonus-hours time: only for credits the renter really paid (_standby_bonus). Free rentals and
  -- rentals paid with Bonus hours give none.
  if r.standby_device is not null and _backup_ok(r) and r.state not in ('ended', 'out_of_credit') and charge > 0
     and r.pay_with = 'platform' then
    perform _standby_bonus(r.standby_device, r.id, period, charge);
  end if;

  insert into usage_reports (rental_id, device_id, period_s, usage, cost_micro)
  values (r.id, p_device, period,
          jsonb_build_object('cpu_core_s', v_cpu, 'ram_gb_s', v_ram, 'disk_gb_s', v_disk, 'net_gb', v_net,
                             'stored_gb_s', v_store, 'gpu_s', v_gpu),
          case when r.pay_with = 'cash_hours' then 0 else charge end);
  update rentals
     set last_report = greatest(last_report, t_end),
         charged_micro = charged_micro + case when r.pay_with = 'cash_hours' then 0 else charge end,
         state = case when state in ('starting', 'failover') and price_ask_micro is null then 'active' else state end
   where id = r.id;

  gone := _backup_gone(r);
  if r.kind <> 'storage' and wallet_left = charge then
    perform _stop_at_limit(r.renter, null);
  elsif computer_left = charge then
    perform _stop_at_limit(r.renter, pc);
  elsif r.state not in ('ended', 'out_of_credit') then
    if left_after <= 0 and r.kind <> 'storage' then  -- (storage is already paid for)
      perform _end_rental(r.id, 'out_of_credit', 'out_of_credit');
    elsif gpu_gap then
      perform _end_rental(r.id, 'ended', 'gpu_not_confirmed');  -- v15, see above
    elsif renter_gone then
      perform _end_rental(r.id, 'ended', 'renter_gone');  -- v15 (review 3), see above
    elsif r.kind = 'storage' then
      perform _storage_days(r.id);  -- v15: the host's part day by day, and the next 30 days
    elsif gone is not null then
      -- v17: the backup PC left: the next one comes at once. A PC that is only silent stays when nobody else is free: it
      -- may come back with its copy.
      if gone <> 'stopped' then
        perform _note_backup_leave(r, gone);
      end if;
      if gone = 'offline' then
        perform _pick_standby(r.id, r.standby_device);
      else
        perform _release_standby(r);
      end if;
    elsif r.backup and r.quit_at is null and (r.standby_device is null or r.standby_since < now() - _backup_turn()) then
      -- v17: a finished turn sets the count of left backup jobs back to 0. Going silent just before the change doesn't.
      away := (select d.last_seen < now() - interval '45 seconds' from devices d where d.id = r.standby_device)
              and _hub_up_since() <= now() - interval '3 minutes';
      if not away then
        update profiles set backup_strikes = 0 where id = _device_owner(r.standby_device) and backup_strikes > 0;
      end if;
      if _pick_standby(r.id) then
        if away then
          perform _note_backup_leave(r, 'offline');
        end if;
      elsif r.standby_device is not null then
        -- no other standby available right now: keep this one, try again in about 5 minutes
        update rentals set standby_since = now() - _backup_turn() + interval '5 minutes' where id = r.id;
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
    -- (v17: right after a move the app still reports about the old PC)
    period := least(greatest(coalesce((u ->> 'period_s')::numeric, 0), 60), 3600);
    update rentals set ready_at = now() where id = r.id and ready_at is null and state in ('starting', 'active', 'failover')
       and (moved_at is null or moved_at <= now() - make_interval(secs => period::double precision))
       and price_ask_micro is null;  -- v17: see accept_price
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
  select * into r from rentals where id = p_rental for no key update;
  if not found or r.renter is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.price_ask_micro is not null and r.state in ('starting', 'active', 'failover') then
    -- v17: "ready" starts the bill, and this PC's price needs a yes first
    return jsonb_build_object('ok', false, 'price_ok', false, 'price_before_micro', r.price_before_micro,
                              'price_after_micro', r.price_ask_micro);
  end if;
  if r.kind = 'minipc' and r.state in ('starting', 'active', 'failover') and r.ready_at is null
     and (p_epoch is null or p_epoch = r.epoch) then
    update rentals set ready_at = now() where id = r.id;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- v17: the renter says yes to the price of the dearer backup PC that took over (price_ask_micro). It counts only for
-- exactly the price they saw (p_price_micro) and only for this move (p_epoch): the next one asks again. From now on it
-- is the price they agreed to. Saying no is a normal stop (end_rental): it cost nothing since the move and nobody loses
-- Trust Score. No answer for 45 minutes ends the rental the same way (never ready, _process_quits).
create or replace function public.accept_price(p_rental uuid, p_price_micro bigint, p_epoch int default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental for no key update;
  if not found or r.renter is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.state not in ('starting', 'active', 'failover') then
    raise exception 'This rental has already ended.';
  end if;
  if r.price_ask_micro is null then
    return jsonb_build_object('ok', true, 'price_ok', true);  -- a second tap: nothing to answer any more
  end if;
  if p_price_micro is distinct from r.price_ask_micro or (p_epoch is not null and p_epoch <> r.epoch) then
    raise exception 'The price is different now. Look at the new price first.';
  end if;
  update rentals set price_ask_micro = null, price_before_micro = null, agreed_prices = prices,
                     ready_at = null, host_up_at = null, moved_at = now(), last_report = greatest(last_report, now())
   where id = r.id;
  perform _notify(_device_owner(r.host_device), 'price_accepted', jsonb_build_object('rental_id', r.id));
  return jsonb_build_object('ok', true, 'price_ok', true);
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
  select * into r from rentals where id = p_rental for no key update;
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
-- answered that it saved its copy of the mini-PC. Only from then on the backup host earns credits and Bonus hours
-- (_backup_ok). A copy for a backup host that was replaced meanwhile counts for nothing.
-- v17: a backup PC with V0.0.3.0+ says it too, and a copy counts only when both named the same one (p_copy:
-- '<sha256>:<bytes>'), in any order and once each, so a main host can't claim a copy it never sent. A main host before
-- V0.0.3.0 doesn't name it: then the backup PC's own word decides. For an older backup PC the main host's word is enough.
-- A main host with V0.0.3.0+ asks for its copy again some minutes later, with a random salt, before it says anything here.
-- p_copy 'lost' (from the main host) = the backup PC could not show it: the copy counts for nothing and another PC gets
-- the job. That costs no Trust Score (only the main host says so), and a main host can send away 3 PCs per rental. When
-- no other PC is there, or it can't know the question (before V0.0.3.0), it keeps the job without pay.
drop function if exists public.backup_received(uuid, text);
create or replace function public.backup_received(p_rental uuid, p_standby_key text default null, p_copy text default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  from_main boolean;
  counts boolean;
begin
  if p_copy = 'lost' then
    perform _rent_queue(p_rental);  -- (another PC gets picked: see LOCK ORDER)
  end if;
  select * into r from rentals where id = p_rental for no key update;
  if not found then
    raise exception 'not the host of this rental';
  end if;
  from_main := coalesce(_device_owner(r.host_device) = uid, false);
  if not from_main and (p_copy is null or _device_owner(r.standby_device) is distinct from uid) then
    raise exception 'not the host of this rental';
  end if;
  if r.standby_device is null or r.state not in ('starting', 'active', 'failover')
     or (p_standby_key is not null
         and p_standby_key is distinct from (select d.pubkey from devices d where d.id = r.standby_device))
     or (p_copy !~ '^[0-9a-f]{64}:[0-9]{1,15}$' and not (from_main and p_copy = 'lost'))
     -- v17: a PC that is not there can't have answered
     or _backup_gone(r) is not null then
    return jsonb_build_object('ok', false);
  end if;
  if p_copy = 'lost' then
    update rentals set backup_ok_at = null, backup_copy_at = null, backup_sent = null, backup_got = null where id = r.id;
    if _backup_app_new(r) and r.backup_lost < 3 then
      if _pick_standby(r.id, r.standby_device) then
        update rentals set backup_lost = backup_lost + 1 where id = r.id;
      end if;
    end if;
    return jsonb_build_object('ok', true, 'counts', false);
  end if;
  if from_main and not _backup_app_new(r) then
    counts := true;
  else
    if from_main then
      r.backup_sent := coalesce(p_copy, '');
    else
      r.backup_got := p_copy;
    end if;
    counts := coalesce(r.backup_got is not null
      and (r.backup_sent in ('', r.backup_got) or (r.backup_sent is null and _ver(r.backup_host_app) < _ver('0.0.2.1'))), false);
  end if;
  update rentals
     set backup_ok_at = case when counts then coalesce(backup_ok_at, now()) else backup_ok_at end,
         backup_copy_at = case when counts then now() else backup_copy_at end,
         backup_sent = case when not counts then r.backup_sent end,
         backup_got = case when not counts then r.backup_got end
   where id = r.id;
  return jsonb_build_object('ok', true, 'counts', counts);
end $$;

-- V0.0.3.0 records the PC's parts at checkout. Older rentals lack those links, so cannot promise a group stop.
create or replace function public.set_rental_timer(p_rental uuid, p_device uuid, p_stop_at timestamptz) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
begin
  select * into r from rentals where id = p_rental and renter = uid and renter_device = p_device
    and purpose = 'minipc' and timer_available for no key update;
  if not found or r.state not in ('starting', 'active', 'failover') or r.stop_at <= clock_timestamp() then
    raise exception 'Choose a running PC rented here. Its timer may already have ended.';
  end if;
  if p_stop_at is not null and (not isfinite(p_stop_at) or p_stop_at <= clock_timestamp() or p_stop_at >= '10000-01-01 UTC') then
    raise exception 'Pick a future stop time.';
  end if;
  update rentals set stop_at = p_stop_at where id = r.id;
  return jsonb_build_object('rental_id', r.id, 'stop_at', p_stop_at);
end $$;

-- The renting PC calls this between jobs, on departure and while looking for a closer match.
-- Never retarget a lease: even a delayed usage report or tunnel still belongs to exactly one host.
drop function if exists public.replace_gpu(uuid, uuid);
create or replace function public.replace_gpu(p_rental uuid, p_device uuid, p_routes jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  route jsonb;
  target jsonb;
  choice record;
  next_id uuid;
  upgrading boolean;
  previous jsonb;
  silent boolean;
  present boolean;
begin
  perform pg_advisory_xact_lock(hashtext('fastcompute-rent:' || uid::text));
  select * into r from rentals where id = p_rental and renter = uid and renter_device = p_device and kind = 'gpu';
  if not found then raise exception 'not your GPU rental on this device'; end if;
  if r.stop_with_pc is not null then
    perform _expire_timers(r.stop_with_pc);
    perform 1 from rentals where id = r.stop_with_pc for no key update;
  end if;
  select * into r from rentals where id = p_rental for no key update;
  if r.gpu_match is null or r.pay_with <> 'platform' then
    return jsonb_build_object('state', r.state);
  end if;
  if r.stop_with_pc is not null and not exists (
     select 1 from rentals where id = r.stop_with_pc and renter = uid and renter_device = p_device
       and state in ('starting', 'active', 'failover') and (computer_left_micro is null or computer_left_micro > 0)) then
    perform _end_rental(r.id, 'ended', 'computer_stopped');
    return jsonb_build_object('state', 'ended');
  end if;
  if r.state <> 'ended' then
    select coalesce(d.last_seen, 'epoch'::timestamptz) <= now() - interval '90 seconds', _gpu_present(r, o, d.info)
      into silent, present from devices d join offers o on o.device_id = d.id where o.id = r.host_offer;
    if r.quit_at <= now() then
      perform _host_leave(r.id, true);
    elsif present and silent and _hub_up_since() > now() - interval '3 minutes' then
      -- v17: right after the hub was away every PC looks silent. The host gets time to come back (as in check_failover).
      return jsonb_build_object('state', r.state);
    elsif silent is not false or present is not true then
      perform _end_rental(r.id, 'ended', 'host_lost');
    elsif (r.gpu_match ->> 'rank')::int >= 5 or r.quit_at is not null or r.host_up_at is null then
      return jsonb_build_object('state', r.state);
    end if;
    select * into r from rentals where id = p_rental;
    if r.gpu_match is null then return jsonb_build_object('state', r.state); end if;
  end if;
  perform _lock_people(_rental_people(r.id));  -- v17: before the new share is locked (see _rent_queue)
  upgrading := r.state <> 'ended';
  target := r.gpu_match -> 'target';
  -- A renter who isn't sharing has no listening address. Use its current outgoing connection choices.
  select coalesce(p_routes, address) into route from devices where id = p_device and owner = uid;

  -- Same-vendor ranks (3–5) beat every cross-vendor rank (1–2) among eligible, lockable offers.
  with online as materialized (
    select o.id, _gpu_card(_renter_gpu_json(o, d.info, true)) as card
    from offers o join devices d on d.id = o.device_id join profiles h on h.id = d.owner
    where o.kind = 'gpu' and o.share_as = 'pc' and o.active and h.banned_at is null
      and d.owner <> uid and not _linked(d.owner, uid) and _app_active(d.info ->> 'app')
      and d.last_seen > now() - interval '90 seconds' and _gpu_unit_ok(d.info, o.gpu_unit)
      and _offer_available(o, d.info, uid)
      and (not upgrading or o.id <> r.host_offer)
      and not exists (select 1 from rentals past where past.gpu_root = r.gpu_root and past.host_device = d.id
                      and past.end_reason in ('host_stopped', 'host_left') and past.ended_at >= o.updated_at)
  ), ranked as (
    select id, card, _gpu_rank(target, card) as quality,
           abs((card ->> 'tier')::int - (target ->> 'tier')::int) as gap from online
  )
  select o.id, o.prices, c.card, c.quality, c.gap into choice
  from ranked c join offers o on o.id = c.id join devices d on d.id = o.device_id
  where c.quality > 0 and (not upgrading or c.quality > (r.gpu_match ->> 'rank')::int
    or (c.quality = (r.gpu_match ->> 'rank')::int and c.gap < (r.gpu_match ->> 'gap')::int))
    and (o.prices ->> 'gpu_min')::bigint <= (r.gpu_match ->> 'max')::bigint
    and o.active and _fits(o.cap, o.used, r.spec) and _gpu_unit_ok(d.info, o.gpu_unit)
    and _offer_available(o, d.info, uid)
    and _gpu_card(_renter_gpu_json(o, d.info, true)) = c.card
    and (d.address ? 'onion' or (d.address ? 'tcp' and route ? 'tcp')
      or (d.address ->> 'relay' = '1' and route ->> 'relay' = '1')
      or (d.address ->> 'p2p' = '1' and route ->> 'p2p' = '1'))
    and not exists (select 1 from rentals x where x.renter = uid and x.host_offer = o.id
                    and x.state in ('requested', 'starting', 'active', 'failover'))
  order by c.quality desc, c.gap, _host_trust(d.owner, 'gpu') desc, (o.prices ->> 'gpu_min')::bigint, o.id
  limit 1 for no key update of o skip locked for share of d skip locked;
  if not found then
    return jsonb_build_object('state', case when upgrading then r.state else 'searching' end);
  end if;

  -- Reuse checkout under the same locks, including the Wallet, PC budget, timer and account limits.
  -- A failed upgrade rolls back the release too. No elapsed time or usage moves to the new lease.
  previous := jsonb_build_object('host', (select alias from devices where id = r.host_device),
                                'name', r.gpu_match ->> 'name', 'upgrade', upgrading);
  if upgrading then
    perform _end_rental(r.id, 'ended', 'gpu_upgraded');
  else
    update rentals set gpu_match = null where id = r.id;
  end if;
  next_id := (create_rental(choice.id, p_device, '{}'::jsonb, false,
                            p_budget_pc => r.budget_pc, p_expected_prices => choice.prices,
                            p_stop_with_pc => r.stop_with_pc) ->> 'rental_id')::uuid;
  update rentals set gpu_root = r.gpu_root, gpu_match = r.gpu_match || jsonb_build_object(
    'name', choice.card ->> 'name', 'rank', choice.quality, 'gap', choice.gap, 'previous', previous) where id = next_id;
  return jsonb_build_object('state', 'replaced', 'rental_id', next_id);
end $$;

-- Renter stops a rental, or a host gives it up (then it moves to the standby host if there is one).
-- (The row is locked first, so a move happening at the same moment can't send the stop to the new host.)
create or replace function public.end_rental(p_rental uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  r rentals;
  current_gpu uuid;
begin
  -- A Stop clicked just before a switch must stop the successor, not just the old receipt.
  perform _rent_queue(p_rental);
  select * into r from rentals where id = p_rental for no key update;
  if not found then
    raise exception 'unknown rental';
  end if;
  if r.renter = uid then
    if r.gpu_root is not null then
      select id into current_gpu from rentals where gpu_root = r.gpu_root and renter = uid and gpu_match is not null;
      if current_gpu is not null then p_rental := current_gpu; end if;
    end if;
    perform _end_rental(p_rental, 'ended', case when r.state = 'requested' then 'renter_canceled' else 'renter_stopped' end);
  elsif _device_owner(r.host_device) = uid then
    perform _host_leave(r.id);
  elsif _device_owner(r.standby_device) = uid then
    if r.state in ('starting', 'active', 'failover') then
      perform _note_backup_leave(r, 'gave_up');  -- v17
      perform _release_standby(r);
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
  perform _rent_queue(p_rental);
  select * into r from rentals where id = p_rental for no key update;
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
  perform _notify(r.renter, 'host_leaving', jsonb_build_object('rental_id', r.id, 'quit_at', r.quit_at, 'moving', moving,
                  'gpu', r.kind = 'gpu', 'searching', r.gpu_match is not null)
                  || case when r.kind = 'gpu' then _gpu_notice(r) else '{}'::jsonb end);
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
  perform _rent_queue(p_rental);
  select * into r from rentals where id = p_rental for no key update;
  if not found or _device_owner(r.host_device) is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.quit_at is null or r.state not in ('starting', 'active', 'failover') then
    return jsonb_build_object('state', r.state);
  end if;
  update rentals set quit_notice_at = null, quit_at = null where id = r.id;
  if not r.backup and r.standby_offer is not null then
    update offers set used = _spec_add(used, r.spec, -1) where id = r.standby_offer;
    update rentals set standby_device = null, standby_offer = null, standby_since = null, backup_ok_at = null,
                       standby_prices = null, standby_turn_at = null, backup_copy_at = null, backup_sent = null, backup_got = null
     where id = r.id;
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
  gone text;
begin
  perform _rent_queue(p_rental);
  select * into r from rentals where id = p_rental for no key update;
  if not found then
    raise exception 'unknown rental';
  end if;
  if r.renter <> uid and _device_owner(r.standby_device) is distinct from uid then
    raise exception 'not your rental';
  end if;
  if r.state not in ('ended', 'out_of_credit', 'requested', 'denied') then
    select last_seen into host_seen from devices where id = r.host_device;
    if coalesce(host_seen, 'epoch'::timestamptz) < now() - interval '150 seconds'
       -- v17: right after the hub was away every PC looks silent. The host gets time to come back: a move costs it Trust
       -- Score, and it can cost the renter more.
       and _hub_up_since() <= now() - interval '3 minutes' then
      if not _failover(r.id, 'host_lost') then
        select * into r from rentals where id = p_rental;
        gone := _backup_gone(r);
        if gone in ('off', 'offline') then
          perform _lock_people(_rental_people(r.id));
          perform _note_backup_leave(r, gone);  -- v17: it was not there when it was needed
        end if;
        if coalesce(host_seen, 'epoch'::timestamptz) < now() - interval '15 minutes' then
          perform _end_rental(r.id, 'ended', 'host_lost');
        end if;
      end if;
    end if;
  end if;
  select * into r from rentals where id = p_rental;
  return jsonb_build_object('state', r.state, 'epoch', r.epoch,
                            'host', case when r.started_at is not null then _device_contact(r.host_device) end);
end $$;

-- v16: read the whole week only when the Wallet opens, not on every device sync.
create or replace function public.sharing_earnings() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  today date := (now() at time zone 'UTC')::date;
begin
  return (
    with daily as (
      select (l.created_at at time zone 'UTC')::date as day, sum(l.delta_micro) as earned
      from ledger l
      where l.user_id = uid and l.currency = 'platform' and l.reason in ('earn', 'earn_backup')
        and l.hold_state is distinct from 'taken_back'
        and l.created_at between ((today - 6)::timestamp at time zone 'UTC') and now()
      group by 1
    )
    select jsonb_agg(jsonb_build_object('day', today - n, 'earned_micro', coalesce(d.earned, 0)) order by n desc)
    from generate_series(0, 6) as days(n) left join daily d on d.day = today - n
  );
end $$;

-- Recent credit history ('cash_hours' rows count thousandths of an hour).
create or replace function public.list_ledger(p_limit int) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('delta_micro', l.delta_micro, 'reason', l.reason, 'rental_id', l.rental_id,
                                               'currency', l.currency, 'at', l.created_at,
                                               -- v14: held (on hold until hold_until) | released | taken_back | null
                                               'hold_state', l.hold_state, 'hold_until', l.hold_until,
                                               'kind', r.kind, 'name', case
                                                 when l.reason = 'rent' then coalesce(_public_name(d.owner), 'Host #' || d.alias)
                                                 when l.reason like 'earn%' then coalesce(_public_name(r.renter), 'Renter #' || _renter_alias(r.id))
                                               end) order by l.id desc), '[]'::jsonb)
  from (select * from ledger where user_id = _me() order by id desc limit least(greatest(coalesce(p_limit, 50), 1), 500)) l
  left join rentals r on r.id = l.rental_id
  left join devices d on d.id = r.host_device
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
  select * into p from profiles where id = uid for no key update;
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
                            -- v17: the words too, for apps that don't know a new reason yet
                            || case t.reason when 'left_backup' then '{"text":"Left a backup job before the 30 minutes were over"}'
                                             when 'left_backup_again' then '{"text":"Left backup jobs early several times in a row"}'
                                             else '{}' end::jsonb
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
  perform _settle_backup_leaves();  -- v17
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
        'charged_micro', r.charged_micro, 'hours_used', round(r.hours_used_milli / 1000.0, 3),
        'has_standby', r.standby_device is not null)
        -- v17: like in _renting_json: a dearer backup PC waits for the renter's yes
        || case when r.price_ask_micro is null then '{}'::jsonb else jsonb_build_object(
             'price_ok', false, 'price_before_micro', r.price_before_micro, 'price_after_micro', r.price_ask_micro) end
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
      -- The phone's Bonus-hours inbox must not show a credit/free request or disclose a balance for it.
      where d.owner = uid and r.state = 'requested' and r.pay_with = 'cash_hours'), '[]'::jsonb));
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
        and not o.friend_only and _offer_available(o, d.info, uid)
        and _gpu_unit_ok(d.info, o.gpu_unit)
    ), busy as (
      select * from rentals where not friend_only and state in ('starting', 'active', 'failover')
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
               'mine', r.renter = uid or hd.owner = uid)
               -- v17: only the renter learns that a dearer backup PC waits for their yes, or that it ended while waiting
               || case when r.renter = uid and r.price_ask_micro is not null then jsonb_build_object('price_ok', false)
                       else '{}'::jsonb end as x
      from rentals r join devices hd on hd.id = r.host_device
      where (r.state in ('requested', 'starting', 'active', 'failover')
             or (r.state in ('ended', 'out_of_credit', 'denied') and r.ended_at > now() - interval '7 days'))
        and ((not only_mine and not r.friend_only) or r.renter = uid or hd.owner = uid)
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
                            'support', _support_contact(), 'now', now(), 'free_sharing', true, 'host_controls', true,
                            'discord_invite', m.discord_invite, 'backup_extra', _backup_extra(),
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
  select relay_reported_at into last_at from devices where id = p_device and owner = uid for no key update;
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
--   select admin_set_owner('their account ID');           -- v17: who the owner is (once; see there how to change it)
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
  perform _lock_account(uid);
  update profiles set banned_at = coalesce(banned_at, now()), ban_reason = why where id = uid;
  -- Their rentals end or move to their backup PC, and their shares take no new renters.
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
-- Its running rentals (renting and hosting) end first; only a PC that someone else rents from it moves to its backup PC, if
-- it has one, as when a host stops. Deleting the sign-in account (auth.users) deletes the profile and everything that
-- belongs to it: devices, shares, rentals, credits and their history, Terms agreements, ad records, reports and username
-- history. Other people keep their own credit history (without the rental it came from).
-- Accounts banned or blocked for breaking the rules are kept until the ban ends, so a ban can't be dodged with a new
-- account: the answer then says deleted = false and why (p_even_if_banned => true deletes it anyway).
create or replace function public.admin_delete_account(p_who text, p_even_if_banned boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _admin_find_user(p_who);
  p profiles;
  r record;
  ended int := 0;
  moved int := 0;
  sign_in_deleted boolean := false;
begin
  if uid is null then
    raise exception 'no account %', p_who;
  end if;
  perform _lock_account(uid);
  select * into p from profiles where id = uid for update;
  if not p_even_if_banned and (p.banned_at is not null or p.ban_until > now()) then
    return jsonb_build_object('deleted', false, 'account', uid,
      'reason', case when p.banned_at is not null then 'banned for good: ' || coalesce(p.ban_reason, '')
                     else 'blocked until ' || to_char(p.ban_until, 'DD Mon YYYY') end);
  end if;
  -- nobody rents from them any more from here on, and none of their PCs becomes someone's next backup PC
  update offers set active = false, updated_at = now()
   where active and device_id in (select id from devices where owner = uid);
  for r in select id, renter, quit_notice_at from rentals
            where state not in ('ended', 'out_of_credit', 'denied')
              and (renter = uid or host_device in (select id from devices where owner = uid)) order by id loop
    -- v17: the renter keeps a PC that has a backup PC (the same reasons as in _host_leave)
    if r.renter <> uid
       and _failover(r.id, case when r.quit_notice_at is null then 'host_stopped' else 'host_moved' end) then
      moved := moved + 1;
    else
      perform _end_rental(r.id, 'ended', 'account_deleted');
      ended := ended + 1;
    end if;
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
                            'rentals_moved', moved, 'sign_in_deleted', sign_in_deleted);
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
  select * into p from profiles where id = uid for no key update;
  for l in select id, delta_micro, reason, rental_id from ledger
            where user_id = uid and hold_state = 'held' order by id desc for no key update loop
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
-- v17: the owner, mods and "Delete my account".
-- The owner can do everything here and picks the mods; a mod only what the owner ticked (moderators.permissions). The
-- rules are checked here, never only in the apps:
--   nobody can act on their own account or on the owner, only the owner can act on a mod or change rights;
--   every action needs a request ID from the app and counts once, and it is written to mod_log with its reason;
--   answers never contain an email address.
-- ===========================================================================

create or replace function public._mod_rights() returns jsonb
language sql immutable as $$ select '["ban","stop_rental","stop_share","add_credits","remove_credits"]'::jsonb $$;

-- 'owner', 'mod' or null.
create or replace function public._staff_role(p_user uuid) returns text
language sql stable set search_path = public, pg_temp as $$
  select case when h.owner_id = p_user then 'owner'
              when exists (select 1 from moderators m where m.user_id = p_user and m.owner_id = h.owner_id) then 'mod' end
    from hub_meta h where h.id = 1
$$;

-- One thing after the other for these people, always locked in the same order: a double click counts once, and nobody
-- acts, is banned or gets other rights at the same moment. Always the first lock.
create or replace function public._mod_lock(p_users uuid[]) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(q.k)
     from (select distinct hashtext('fastcompute-mod:' || u::text) as k from unnest(p_users) u where u is not null order by k) q;
end $$;

-- An error unless p_user may do this right now. p_right: one of _mod_rights(), 'owner', or null (any mod). true: the owner.
create or replace function public._mod_need(p_user uuid, p_right text) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  rights jsonb := _mod_permissions(p_user);
begin
  if rights is null then
    raise exception 'Only the owner and mods can do this.';
  end if;
  if rights = '["owner"]'::jsonb then
    return true;
  end if;
  if p_right = 'owner' then
    raise exception 'Only the owner can do this.';
  end if;
  if p_right is not null and not rights ? p_right then
    raise exception 'The owner has not given you the right to do this.';
  end if;
  return false;
end $$;

-- The name the owner and mods see: the username, else the Google name, else the #ID. A Google account without a name is
-- called after its email address, so that one only shows its #ID.
create or replace function public._mod_name(p public.profiles) returns text
language sql stable set search_path = public, pg_temp as $$
  select coalesce(p.public_name,
                  case when lower(trim(p.display_name)) = lower(split_part(p.email, '@', 1)) and _google_linked(p.id) then null
                       else nullif(trim(split_part(p.display_name, '@', 1)), '') end,
                  '#' || p.alias)
$$;

-- "PC, 4 cores, 8 GB RAM, 50 GB disk", "RAM, 8 GB", "CPU, 4 cores", "Storage, 50 GB" or the name of the graphics card.
create or replace function public._thing_title(p_kind text, p_part text, p_size jsonb, p_gpu text) returns text
language sql immutable set search_path = public, pg_temp as $$
  select case
    when p_kind = 'gpu' then coalesce(nullif(trim(left(p_gpu, 80)), ''), 'Graphics card')
    when p_kind = 'storage' then concat_ws(', ', 'Storage', (p_size ->> 'gb') || ' GB')
    when p_part = 'ram' then concat_ws(', ', 'RAM', (p_size ->> 'ram_gb') || ' GB')
    when p_part = 'cpu' then concat_ws(', ', 'CPU', c.cores)
    else concat_ws(', ', 'PC', c.cores, (p_size ->> 'ram_gb') || ' GB RAM', (p_size ->> 'disk_gb') || ' GB disk') end
  from (select (p_size ->> 'cores') || case when p_size ->> 'cores' = '1' then ' core' else ' cores' end as cores) c
$$;

-- Everything that ends with an account (a ban, deleting it), locked in the usual order (see _rent_queue): the renters'
-- queues, the rentals, the people.
create or replace function public._lock_account(p_user uuid) returns void
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  ids uuid[];
begin
  perform pg_advisory_xact_lock(q.k)
     from (select distinct hashtext('fastcompute-rent:' || w.u::text) as k
             from (select p_user as u
                   union all
                   select x.renter from rentals x join devices d on d.id in (x.host_device, x.standby_device)
                    where d.owner = p_user
                      and (x.state in ('requested', 'starting', 'active', 'failover') or x.gpu_match is not null)) w
            order by k) q;
  ids := array(select distinct y.id from rentals x cross join lateral _with_parts(x.id) y
                where (x.state in ('requested', 'starting', 'active', 'failover') or x.gpu_match is not null)
                  and (x.renter = p_user or exists (select 1 from devices d where d.owner = p_user
                                                       and d.id in (x.host_device, x.standby_device))));
  perform 1 from rentals where id = any(ids) order by coalesce(budget_pc, stop_with_pc) is not null, id for no key update;
  perform _lock_people(array(select p_user union select unnest(_rental_people(i)) from unnest(ids) i));
end $$;

-- "Delete my account" in the apps: only ever the caller's own account, the same way as admin_delete_account. Asking again
-- after it is gone (the first answer got lost) is fine.
create or replace function public.delete_my_account() returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
  done jsonb;
begin
  perform _mod_lock(array[uid]);
  if exists (select 1 from profiles where id = uid and (banned_at is not null or ban_until > now())) then
    raise exception 'A banned account can''t be deleted in the app: please write to %.', _support_contact();
  end if;
  uid := _me();
  if _staff_role(uid) = 'owner' then
    raise exception 'The owner''s account can''t be deleted in the app.';
  end if;
  if not exists (select 1 from profiles where id = uid) then
    return jsonb_build_object('ok', true);
  end if;
  done := admin_delete_account(uid::text);
  if (done ->> 'deleted') is distinct from 'true' or (done ->> 'account') is distinct from uid::text then
    raise exception 'Your account could not be deleted: please write to %.', _support_contact();
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Finds people for the Mod page: a user ID, or at least 3 letters of the name that is shown (or a whole ID like #A7F3 of
-- an account or a PC). At most 10. Credits only for those who may change them.
create or replace function public.mod_find_user(p_who text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  see_credits boolean := _mod_need(uid, null) or _mod_permissions(uid) ?| array['add_credits', 'remove_credits'];
  q text := lower(trim(regexp_replace(left(coalesce(p_who, ''), 100), '^\s*[#@]', '')));
  ids uuid[];
begin
  if q ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    ids := array[q::uuid];
  elsif length(q) < 3 then
    raise exception 'Type at least 3 letters of the name, or the whole ID.';
  else
    ids := array(
      select x.id
        from (select p.id, lower(_mod_name(p)) as name,
                     lower(p.alias) = q or exists (select 1 from devices d where d.owner = p.id and lower(d.alias) = q) as by_id
                from profiles p) x
       where x.by_id or strpos(x.name, q) > 0
       order by x.by_id or x.name = q desc, strpos(x.name, q), x.name, x.id
       limit 10);
  end if;
  return jsonb_build_object('users', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', p.id, 'name', _mod_name(p), 'avatar', p.avatar_url, 'role', s.role,
             'rights', case s.role when 'owner' then _mod_rights()
                                   when 'mod' then (select m.permissions from moderators m where m.user_id = p.id)
                                   else '[]'::jsonb end,
             'banned', p.banned_at is not null or coalesce(p.ban_until > now(), false),
             'ban_reason', case when p.banned_at is not null then p.ban_reason
                                when p.ban_until > now() then
                                  concat_ws(': ', 'Blocked until ' || to_char(p.ban_until, 'DD Mon YYYY'), p.ban_reason) end,
             'credits_micro', case when see_credits then p.credits_micro end,
             'rentals', coalesce((
               select jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'title', x.title, 'side', x.side,
                                                   'state', x.state) order by x.began desc, x.id)
                 from (select r.id, r.kind, r.state, coalesce(r.started_at, r.created_at) as began,
                              case when r.renter = p.id then 'renter' else 'host' end as side,
                              _thing_title(r.kind, r.purpose, r.spec, coalesce(r.gpu_match ->> 'name', nullif(o.gpu_name, ''),
                                           d.info ->> 'gpu_name')) || ' (#' || d.alias || ')' as title
                         from rentals r join devices d on d.id = r.host_device left join offers o on o.id = r.host_offer
                        where r.state in ('requested', 'starting', 'active', 'failover') and (r.renter = p.id or d.owner = p.id)
                        order by began desc limit 50) x), '[]'::jsonb),
             'shares', coalesce((
               select jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'title', x.title, 'state', x.state)
                                order by x.state = 'on' desc, x.updated_at desc, x.id)
                 from (select o.id, o.kind, o.updated_at,
                              case when o.mod_stop is not null then 'stopped' when o.active then 'on' else 'off' end as state,
                              _thing_title(o.kind, o.share_as, o.cap, coalesce(nullif(o.gpu_name, ''), d.info ->> 'gpu_name'))
                              || ' (#' || d.alias || ')' as title
                         from offers o join devices d on d.id = o.device_id
                        where d.owner = p.id
                        order by o.active desc, o.updated_at desc limit 50) x), '[]'::jsonb)) order by w.n)
      from unnest(ids) with ordinality w(id, n) join profiles p on p.id = w.id
      cross join lateral (select _staff_role(p.id) as role) s), '[]'::jsonb));
end $$;

-- One action on p_user: ban (needs a reason: the person sees it) | unban | stop_rental (p_resource: a rental they rent or
-- host) | stop_share (p_resource: a share of theirs: it takes no new renters until they turn it on again; running rentals
-- go on) | add_credits | remove_credits (p_amount_micro).
-- Limits: 1,000,000 credits at once for the owner. A mod: 10,000 at once, 50,000 added and 50,000 removed in 24 hours, 100
-- actions in 24 hours, and no unban or credits for an account that is linked to theirs (_linked).
create or replace function public.mod_act(p_action text, p_user uuid, p_request uuid, p_reason text default null,
                                          p_amount_micro bigint default null, p_resource uuid default null) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  why text := nullif(left(trim(regexp_replace(coalesce(p_reason, ''), '[[:space:][:cntrl:]]+', ' ', 'g')), 200), '');
  thing uuid := case when p_action in ('stop_rental', 'stop_share') then p_resource end;
  amount bigint;
  most bigint;
  is_owner boolean;
  role text;
  seen mod_log;
  r rentals;
begin
  if p_action is null or p_user is null or p_request is null or not (_mod_rights() || '["unban"]'::jsonb) ? p_action then
    raise exception 'Something is missing. Please try again.';
  end if;
  perform _mod_lock(array[uid, p_user]);
  is_owner := _mod_need(uid, case p_action when 'unban' then 'ban' else p_action end);
  if p_action in ('add_credits', 'remove_credits') then
    most := case when is_owner then 1000000 else 10000 end * 1000000::bigint;
    if p_amount_micro is null or p_amount_micro <= 0 then
      raise exception 'Write how many credits.';
    elsif p_amount_micro > most then
      raise exception 'At most % at once.', _credits_text(most);
    end if;
    amount := case p_action when 'add_credits' then p_amount_micro else -p_amount_micro end;
  end if;

  select * into seen from mod_log where request_id = p_request;
  if found then
    if seen.actor = uid and seen.target = p_user and seen.action = p_action
       and seen.resource_id is not distinct from thing and seen.delta_micro is not distinct from amount then
      return jsonb_build_object('ok', true, 'repeated', true);
    end if;
    raise exception 'This request was already used for something else. Please try again.';
  end if;

  role := _staff_role(p_user);
  if p_user = uid then
    raise exception 'You can''t do this to your own account.';
  elsif not exists (select 1 from profiles where id = p_user) then
    raise exception 'There is no account with this ID.';
  elsif role = 'owner' then
    raise exception 'Nobody can do this to the owner.';
  elsif role = 'mod' and not is_owner then
    raise exception 'Only the owner can do this to a mod.';
  end if;
  if not is_owner then
    if (select count(*) from mod_log where actor = uid and created_at > now() - interval '24 hours') >= 100 then
      raise exception 'A mod can do 100 things in 24 hours. Please try again later.';
    end if;
    if p_action in ('unban', 'add_credits') and _linked(uid, p_user) then
      raise exception 'This account was used on the same PC or internet connection as yours, so only the owner can do this.';
    end if;
  end if;

  if p_action = 'ban' then
    if why is null then
      raise exception 'Write why. The person will see it.';
    end if;
    perform _lock_account(p_user);
    -- (not admin_ban_account: its reason 'ad farming' also blocks internet addresses)
    update profiles set banned_at = now(), ban_reason = why where id = p_user and banned_at is null;
    if not found then
      raise exception 'This account is already banned.';
    end if;
    delete from moderators where user_id = p_user;
    perform _close_account_activity(p_user);

  elsif p_action = 'unban' then
    perform 1 from profiles where id = p_user and (banned_at is not null or ban_until > now()) for no key update;
    if not found then
      raise exception 'This account is not banned.';
    end if;
    perform admin_unban_account(p_user::text);

  elsif p_action = 'stop_rental' then
    perform _rent_queue(thing);
    select * into r from rentals where id = thing for no key update;
    if not found or (r.renter is distinct from p_user and _device_owner(r.host_device) is distinct from p_user) then
      raise exception 'This person has no such rental.';
    elsif r.state not in ('requested', 'starting', 'active', 'failover') and r.gpu_match is null then
      raise exception 'This rental already ended.';
    elsif not is_owner and coalesce(_staff_role(r.renter), _staff_role(_device_owner(r.host_device))) is not null then
      raise exception 'Only the owner can stop a rental of the owner or a mod.';
    end if;
    perform _end_rental(r.id, 'ended', 'moderator_stopped');

  elsif p_action = 'stop_share' then
    update offers set active = false, mod_stop = gen_random_uuid(), updated_at = now()
     where id = thing and active and device_id in (select id from devices where owner = p_user);
    if not found then
      raise exception 'This person has no such share, or it is already off.';
    end if;

  else
    if not is_owner and p_amount_micro + coalesce((
         select sum(abs(l.delta_micro)) from mod_log l
          where l.actor = uid and l.action = p_action and l.created_at > now() - interval '24 hours'), 0) > 5 * most then
      raise exception 'A mod can % at most % in 24 hours.', split_part(p_action, '_', 1), _credits_text(5 * most);
    end if;
    update profiles set credits_micro = credits_micro + amount where id = p_user and credits_micro + amount >= 0;
    if not found then
      raise exception 'This person only has %.', (select _credits_text(trunc(credits_micro, -4)) from profiles where id = p_user);
    end if;
    insert into ledger (user_id, delta_micro, reason)
    values (p_user, amount, case p_action when 'add_credits' then 'mod_added' else 'mod_removed' end);
  end if;

  insert into mod_log (actor, target, action, resource_id, request_id, delta_micro, reason)
  values (uid, p_user, p_action, thing, p_request, amount, why);
  return jsonb_build_object('ok', true, 'repeated', false);
end $$;

-- The owner makes p_user a mod with these rights, changes them, or takes them all away ([]). It counts at once.
create or replace function public.mod_set_rights(p_user uuid, p_rights jsonb, p_request uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  rights jsonb;
  seen mod_log;
  p profiles;
begin
  perform _mod_lock(array[uid, p_user]);
  perform _mod_need(uid, 'owner');
  if p_user is null or p_request is null or jsonb_typeof(p_rights) is distinct from 'array' or not p_rights <@ _mod_rights() then
    raise exception 'Something is missing. Please try again.';
  end if;
  -- always in the same order, each one once
  select coalesce(jsonb_agg(x.v order by x.n), '[]'::jsonb) into rights
    from jsonb_array_elements_text(_mod_rights()) with ordinality x(v, n) where p_rights ? x.v;

  select * into seen from mod_log where request_id = p_request;
  if found then
    if seen.actor = uid and seen.target = p_user and seen.action = 'set_rights' and seen.permissions = rights then
      return jsonb_build_object('ok', true, 'rights', rights);
    end if;
    raise exception 'This request was already used for something else. Please try again.';
  end if;

  if p_user = uid then
    raise exception 'You are the owner: you can already do everything.';
  end if;
  select * into p from profiles where id = p_user;
  if not found then
    raise exception 'There is no account with this ID.';
  end if;
  if rights = '[]'::jsonb then
    delete from moderators where user_id = p_user;
  elsif p.banned_at is not null or p.ban_until > now() then
    raise exception 'This account is banned. Unban it first.';
  elsif not _google_linked(p_user) then
    raise exception 'Only someone who signs in with Google can be a mod.';
  else
    insert into moderators (user_id, owner_id, permissions) values (p_user, uid, rights)
    on conflict (user_id) do update set owner_id = excluded.owner_id, permissions = excluded.permissions;
  end if;
  insert into mod_log (actor, target, action, request_id, permissions) values (uid, p_user, 'set_rights', p_request, rights);
  return jsonb_build_object('ok', true, 'rights', rights);
end $$;

-- The Mod page: the owner sees all mods and the whole log (newest first), a mod only what they did themselves.
-- amount_micro is never negative: the action says whether credits were added or removed.
create or replace function public.mod_overview(p_limit int default 50) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  uid uuid := _me();
  is_owner boolean := _mod_need(uid, null);
begin
  return jsonb_build_object(
    'mods', case when is_owner then coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'name', _mod_name(p), 'avatar', p.avatar_url, 'rights', m.permissions)
                       order by lower(_mod_name(p)), p.id)
        from moderators m join profiles p on p.id = m.user_id where m.owner_id = uid), '[]'::jsonb) else '[]'::jsonb end,
    'log', coalesce((
      select jsonb_agg(jsonb_build_object(
               'at', l.created_at, 'actor_name', coalesce(_mod_name(a), 'Deleted account'), 'action', l.action,
               'target_id', l.target, 'target_name', coalesce(_mod_name(t), 'Deleted account'),
               'amount_micro', abs(l.delta_micro), 'rights', l.permissions, 'reason', l.reason) order by l.id desc)
        from (select * from mod_log where is_owner or actor = uid
               order by id desc limit least(greatest(coalesce(p_limit, 50), 1), 200)) l
        left join profiles a on a.id = l.actor
        left join profiles t on t.id = l.target), '[]'::jsonb));
end $$;

-- Who the owner is. Run it once in the SQL Editor with the account ID (never write that ID into this file):
--   select admin_set_owner('...');
-- No app or server key can call it, and it never replaces an owner. To choose another one, first run
--   update hub_meta set owner_id = null where id = 1;
-- The mods of the owner before lose their rights with that.
create or replace function public.admin_set_owner(p_user uuid) returns jsonb
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  p profiles;
  now_owner uuid;
begin
  if auth.uid() is not null or coalesce(current_setting('request.jwt.claims', true), '') <> ''
     or coalesce(current_setting('request.method', true), '') <> '' then
    raise exception 'The owner can only be set in the SQL Editor.';
  end if;
  select owner_id into now_owner from hub_meta where id = 1 for update;
  if not found then
    raise exception 'Run setup.sql first.';
  end if;
  if now_owner <> p_user then
    raise exception 'There is already an owner. To change it, see the comment above admin_set_owner in setup.sql.';
  end if;
  select * into p from profiles where id = p_user for no key update;
  if not found then
    raise exception 'There is no account with this ID. Sign in to the app with it first.';
  elsif p.banned_at is not null or p.ban_until > now() then
    raise exception 'This account is banned.';
  elsif not _google_linked(p_user) then
    raise exception 'The owner must sign in with Google.';
  end if;
  if now_owner is null then
    delete from moderators where user_id = p_user;
    update hub_meta set owner_id = p_user, updated_at = now() where id = 1;
    insert into mod_log (actor, target, action) values (p_user, p_user, 'set_owner');
  end if;
  return jsonb_build_object('ok', true, 'name', _mod_name(p));
end $$;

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

-- Apply the new caps to future reservations only. Never rewrite the price snapshot of an existing lease.
update public.offers o
   set prices = public._offer_prices(o.prices, d.owner, d.info,
                    case when o.gpu_unit <> '' then o.gpu_name else d.info ->> 'gpu_name' end),
       updated_at = now()
  from public.devices d
 where o.device_id = d.id and o.prices <> public._offer_prices(o.prices, d.owner, d.info,
                    case when o.gpu_unit <> '' then o.gpu_name else d.info ->> 'gpu_name' end);

-- ===========================================================================
-- Release: the versions this hub serves. scripts/release.js checks latest_app matches the app being released.
-- Rules for every hub change (so the app before the newest keeps working while people update):
--   never remove or rename a function, a parameter or a returned field the previous app uses;
--   new parameters always get a default; only add things; min_app = the hard block (out of support);
--   active_min_app = the oldest version that may still rent and share (RELEASING.md "Version numbers"). V0.0.2.0
--   started a series: V0.0.1.9 can't reach PCs on the direct line (Private mode off, no Tor address).
--   v17: only V0.0.3.0 rents and shares (the owner's choice, 29 Dec 2026); V0.0.1.7 to V0.0.2.1 are view only
--   (sign-in, wallet, updates, running rentals end normally); gpu_pro_fee 0.4 = Windows 11
--   Pro-class GPU hosts keep 60% (set it to null here to end that bonus).
-- ===========================================================================
insert into public.hub_meta (id, hub_version, latest_app, min_app, download_url, active_min_app, gpu_pro_fee)
values (1, 17, '0.0.3.0', '0.0.1.7', 'https://github.com/Ishaanplaysz/FastCompute/releases/latest', '0.0.3.0', 0.4)
on conflict (id) do update
  set hub_version = excluded.hub_version, latest_app = excluded.latest_app, min_app = excluded.min_app,
      download_url = excluded.download_url, active_min_app = excluded.active_min_app,
      gpu_pro_fee = excluded.gpu_pro_fee, updated_at = now();

-- v17: the invite to the public Discord server (it never expires). An own one in hub_meta stays.
update public.hub_meta set discord_invite = 'https://discord.gg/ApKMYvJSjB'
 where id = 1 and coalesce(trim(discord_invite), '') = '';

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
grant execute on function public.set_credit_limits(bigint, text, bigint) to authenticated;
grant execute on function public.register_device(text, text, jsonb) to authenticated;
grant execute on function public.device_sync(uuid, jsonb, jsonb, bigint) to authenticated;
grant execute on function public.upsert_offer(uuid, text, boolean, jsonb, jsonb, boolean, boolean, text, text, int, text, text, jsonb, uuid) to authenticated;
grant execute on function public.list_offers(text, jsonb, int, text) to authenticated;
grant execute on function public.create_rental(uuid, uuid, jsonb, boolean, text, text, text, text, text, bigint, uuid, jsonb, uuid) to authenticated;
grant execute on function public.create_storage_rentals(uuid, jsonb, text, uuid, boolean) to authenticated;
grant execute on function public.answer_rental_request(uuid, boolean) to authenticated;
grant execute on function public.report_usage(uuid, uuid, jsonb) to authenticated;
grant execute on function public.end_rental(uuid) to authenticated;
grant execute on function public.set_rental_timer(uuid, uuid, timestamptz) to authenticated;
grant execute on function public.host_give_notice(uuid, int) to authenticated;
grant execute on function public.host_cancel_notice(uuid) to authenticated;
grant execute on function public.check_failover(uuid) to authenticated;
grant execute on function public.replace_gpu(uuid, uuid, jsonb) to authenticated;
grant execute on function public.list_ledger(int) to authenticated;
grant execute on function public.sharing_earnings() to authenticated;
grant execute on function public.claim_ad_reward() to authenticated;
grant execute on function public.ad_status() to authenticated;
grant execute on function public.ad_keep_going() to authenticated;
grant execute on function public.report_renter_usage(uuid, jsonb) to authenticated;
grant execute on function public.rental_ready(uuid, int) to authenticated;     -- v15
grant execute on function public.accept_price(uuid, bigint, int) to authenticated;  -- v17
grant execute on function public.backup_received(uuid, text, text) to authenticated;  -- v15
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
grant execute on function public.delete_my_account() to authenticated;  -- v17, and the mod tools:
grant execute on function public.mod_find_user(text) to authenticated;
grant execute on function public.mod_act(text, uuid, uuid, text, bigint, uuid) to authenticated;
grant execute on function public.mod_set_rights(uuid, jsonb, uuid) to authenticated;
grant execute on function public.mod_overview(int) to authenticated;
grant execute on function public.hub_info() to anon, authenticated;

-- AdMob's verified callbacks (the admob-ssv Edge Function uses the service role; the apps can't call this).
do $$
begin
  execute 'grant execute on function public.ssv_ad_reward(text, uuid, text) to service_role';
exception when undefined_object then
  null;
end $$;

-- v17: not even Supabase's server role may choose the owner.
do $$
begin
  execute 'revoke execute on function public.admin_set_owner(uuid) from service_role';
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
