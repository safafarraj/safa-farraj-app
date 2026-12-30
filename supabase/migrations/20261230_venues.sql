-- Stadiums ("מגרשים"): one row per venue name as the IFA writes it on a game. Shared by all agents (like the IFA data).
-- The address is kept apart from the name: a venue name is often not a place Waze or Google know.
create table if not exists public.venues (
  name text primary key,                -- as on the IFA site, e.g. "נתניה שפירא"
  ifa_url text,                         -- the venue's own page on the IFA site, when the game page links one
  ifa_address text,                     -- an address the IFA site gives for it (if any)
  ifa_html text,                        -- the venue element of a game page, as read (to see what the site gives)
  address text,                         -- the verified street address shown in the app
  city text,
  lat double precision,
  lng double precision,
  surface text,                         -- דשא / סינטטי
  notes text,                           -- parking, gate, …
  status text not null default 'new' check (status in ('new', 'found', 'verified', 'review')),
  checked text,                         -- how it was verified (Google Maps / Waze)
  seen_at timestamptz default now(),
  updated_at timestamptz default now()
);
alter table public.venues enable row level security;
drop policy if exists venues_read on public.venues;
create policy venues_read on public.venues for select using ((select is_app_user()));
insert into public.venues (name)
  select distinct trim(venue) from public.games where coalesce(trim(venue), '') <> ''
  on conflict (name) do nothing;
