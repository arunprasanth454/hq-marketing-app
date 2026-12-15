-- Run this once in Supabase → SQL Editor (New query → paste → Run).
-- Stores the whole app state (accounts, tokens, campaigns, posts) in one JSONB row.
-- Only the server's service_role / secret key may read or write it; the anon and
-- authenticated roles are explicitly denied (defense in depth on top of RLS).

create table if not exists public.hq_state (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.hq_state enable row level security;

revoke all on table public.hq_state from anon, authenticated, public;
grant usage on schema public to service_role;
grant select, insert, update, delete on table public.hq_state to service_role;

-- Optional 5-minute keep-alive (keeps Render free awake and Supabase active).
-- Replace the URL with your Render service URL before running.
--
-- create table if not exists public.hq_keepalive (
--   id int primary key,
--   last_ping timestamptz not null default now(),
--   pings bigint not null default 0
-- );
-- insert into public.hq_keepalive (id) values (1) on conflict (id) do nothing;
-- alter table public.hq_keepalive enable row level security;
-- revoke all on table public.hq_keepalive from anon, authenticated, public;
--
-- create extension if not exists pg_cron;
-- create extension if not exists pg_net;
--
-- create or replace function public.hq_keepalive_tick()
-- returns void
-- language plpgsql
-- security definer
-- set search_path = public, net
-- as $fn$
-- begin
--   update public.hq_keepalive set last_ping = now(), pings = pings + 1 where id = 1;
--   delete from net._http_response where created < now() - interval '2 hours';
--   perform net.http_get(url := 'https://YOUR-SERVICE.onrender.com/login', timeout_milliseconds := 30000);
-- end;
-- $fn$;
-- revoke all on function public.hq_keepalive_tick() from public, anon, authenticated;
--
-- select cron.schedule('hq-keepalive', '*/5 * * * *', 'select public.hq_keepalive_tick();');
