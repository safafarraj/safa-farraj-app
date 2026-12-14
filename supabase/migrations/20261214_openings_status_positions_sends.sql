alter table public.openings
  add column if not exists positions text[],
  add column if not exists notes text,
  add column if not exists status text not null default 'open' check (status in ('open', 'sent', 'talks', 'signed', 'closed')),
  add column if not exists status_at timestamptz,
  add column if not exists league_id integer;

create table if not exists public.opening_sends (
  id bigint generated always as identity primary key,
  agent_id uuid not null default auth.uid(),
  opening_id bigint not null references public.openings(id) on delete cascade,
  player_id bigint references public.players(id) on delete set null,
  player_name text,
  sent_at timestamptz not null default now());
create index if not exists opening_sends_opening on public.opening_sends(opening_id);
alter table public.opening_sends enable row level security;
create policy own_rows on public.opening_sends for all
  using ((agent_id = (select auth.uid())) and (select is_app_user()))
  with check ((agent_id = (select auth.uid())) and (select is_app_user()));

create table if not exists public.league_tables (
  season_id integer not null, league_id integer not null, standings jsonb not null default '[]',
  updated_at timestamptz not null default now(), primary key (season_id, league_id));
alter table public.league_tables enable row level security;
create policy read_app on public.league_tables for select using ((select is_app_user()));
