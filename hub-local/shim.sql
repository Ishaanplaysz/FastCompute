-- Local test hub only: the small part of Supabase that supabase/setup.sql relies on
-- (the auth schema, auth.uid() and the anon/authenticated roles). Never run this on Supabase.

create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  provider text not null,
  provider_sub text not null,
  created_at timestamptz not null default now(),
  unique (provider, provider_sub)
);

-- Supabase records linked sign-in providers here. The local hub has one provider per user.
create or replace view auth.identities as
  select id as user_id, provider from auth.users;

create table if not exists auth.sessions (
  token_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  -- Supabase's server-side role (Edge Functions); here only so setup.sql's grants to it work.
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit;
  end if;
end $$;

grant usage on schema public to anon, authenticated;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
