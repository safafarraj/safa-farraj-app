create or replace function public.dispatch_league_lists()
returns void language plpgsql security definer set search_path to 'public', 'vault' as $$
declare tok text;
begin
  select decrypted_secret into tok from vault.decrypted_secrets where name = 'github_dispatch_token' limit 1;
  if tok is null or tok = '' then return; end if;
  perform net.http_post(
    url := 'https://api.github.com/repos/safafarraj/safa-farraj-app/actions/workflows/league-lists.yml/dispatches',
    headers := jsonb_build_object('Authorization', 'Bearer ' || tok, 'Accept', 'application/vnd.github+json',
                                  'User-Agent', 'safa-farraj-app', 'X-GitHub-Api-Version', '2022-11-28', 'Content-Type', 'application/json'),
    body := jsonb_build_object('ref', 'main'), timeout_milliseconds := 15000);
end $$;
revoke execute on function public.dispatch_league_lists() from anon, authenticated, public;
select cron.schedule('league-lists-daily', '43 3 * * *', 'select dispatch_league_lists()');

-- the daily lists first; the scouting scan only for ages they do not cover (ילדים א')
create or replace function public.league_teams()
returns table(age text, level text, league_id integer, league text, team text)
language sql stable security definer set search_path to 'public' as $$
  with ex as (select * from league_teams_extra e where e.season_id = (select max(season_id) from league_teams_extra)),
  cur as (select max(season_id) sid from scout_leagues)
  select e.age, e.level, e.league_id, e.league, e.team from ex e where (select is_app_user())
  union all
  select l.age, l.level, l.league_id, l.name, max(x.nm)
  from scout_games g join scout_leagues l on l.league_id = g.league_id and l.season_id = g.season_id
  cross join lateral (values (g.home_team_id, g.home_team), (g.away_team_id, g.away_team)) x(tid, nm)
  where l.season_id = (select sid from cur) and x.tid is not null and (select is_app_user())
    and not exists (select 1 from ex where ex.age = l.age)
  group by l.age, l.level, l.league_id, l.name, x.tid
$$;
revoke execute on function public.league_teams() from anon, public;
grant execute on function public.league_teams() to authenticated, service_role;
