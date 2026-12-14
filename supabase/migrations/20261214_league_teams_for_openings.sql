alter table public.openings add column if not exists league_area text;

create or replace function public.league_teams()
returns table(age text, level text, league_id integer, league text, team text)
language sql stable security definer set search_path to 'public' as $$
  with cur as (select max(season_id) sid from scout_leagues)
  select l.age, l.level, l.league_id, l.name, max(x.nm)
  from scout_games g join scout_leagues l on l.league_id = g.league_id and l.season_id = g.season_id
  cross join lateral (values (g.home_team_id, g.home_team), (g.away_team_id, g.away_team)) x(tid, nm)
  where l.season_id = (select sid from cur) and x.tid is not null and (select is_app_user())
  group by l.age, l.level, l.league_id, l.name, x.tid
$$;
revoke execute on function public.league_teams() from anon, public;
grant execute on function public.league_teams() to authenticated, service_role;

-- senior leagues' teams (scraper/league_lists.py), joined into league_teams()
create table if not exists public.league_teams_extra (
  season_id integer not null, age text not null, level text not null, league_id integer not null, league text not null, team text not null,
  updated_at timestamptz not null default now(), primary key (season_id, league_id, team));
alter table public.league_teams_extra enable row level security;

create or replace function public.league_teams()
returns table(age text, level text, league_id integer, league text, team text)
language sql stable security definer set search_path to 'public' as $$
  with cur as (select max(season_id) sid from scout_leagues)
  select l.age, l.level, l.league_id, l.name, max(x.nm)
  from scout_games g join scout_leagues l on l.league_id = g.league_id and l.season_id = g.season_id
  cross join lateral (values (g.home_team_id, g.home_team), (g.away_team_id, g.away_team)) x(tid, nm)
  where l.season_id = (select sid from cur) and x.tid is not null and (select is_app_user())
  group by l.age, l.level, l.league_id, l.name, x.tid
  union all
  select e.age, e.level, e.league_id, e.league, e.team from league_teams_extra e
  where e.season_id = (select max(season_id) from league_teams_extra) and (select is_app_user())
$$;
revoke execute on function public.league_teams() from anon, public;
grant execute on function public.league_teams() to authenticated, service_role;
