-- each league team's IFA team id (the team page of that age group): the openings link to it
alter table public.league_teams_extra add column if not exists team_id integer;

drop function if exists public.league_teams();
create function public.league_teams() returns table(age text, level text, league_id integer, league text, team text, team_id integer, season_id integer)
language sql stable security definer set search_path to 'public' as $$
  with ex as (select * from league_teams_extra e where e.season_id = (select max(season_id) from league_teams_extra)),
  cur as (select max(season_id) sid from scout_leagues)
  select e.age, e.level, e.league_id, e.league, e.team, e.team_id, e.season_id from ex e where (select is_app_user())
  union all  -- ages the daily lists do not cover (ילדים א'): from the scouting scan
  select l.age, l.level, l.league_id, l.name, max(x.nm), x.tid, l.season_id
  from scout_games g join scout_leagues l on l.league_id = g.league_id and l.season_id = g.season_id
  cross join lateral (values (g.home_team_id, g.home_team), (g.away_team_id, g.away_team)) x(tid, nm)
  where l.season_id = (select sid from cur) and x.tid is not null and (select is_app_user())
    and not exists (select 1 from ex where ex.age = l.age)
  group by l.age, l.level, l.league_id, l.name, x.tid, l.season_id
$$;
revoke execute on function public.league_teams() from anon;
grant execute on function public.league_teams() to authenticated;
