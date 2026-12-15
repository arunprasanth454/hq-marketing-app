-- Run this once in Supabase → SQL Editor (New query → paste → Run).
-- Stores the whole app state (accounts, tokens, campaigns, posts) in one JSONB row.
-- Row Level Security is enabled with no public policies, so only the
-- service_role / secret key (kept on the server, never in the browser) can read it.

create table if not exists public.hq_state (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.hq_state enable row level security;
