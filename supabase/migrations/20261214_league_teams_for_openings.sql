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
