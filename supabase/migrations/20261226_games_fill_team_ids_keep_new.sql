-- the teams a game belongs to only grow: also keep teams given in the update itself
-- (a merged duplicate row hands its team to the row that stays - see notify_game_change)
create or replace function public.games_fill_team_ids() returns trigger
language plpgsql security definer set search_path to 'public' as $function$
begin
  new.team_ids := (
    select coalesce(array_agg(distinct t order by t), '{}') from (
      select unnest(case when tg_op = 'UPDATE' then old.team_ids else '{}'::int[] end) t
      union select unnest(coalesce(new.team_ids, '{}'::int[]))
      union select new.ifa_team_id where new.ifa_team_id is not null
      union select p.ifa_team_id from players p
       where p.active and p.ifa_team_id is not null and p.current_season_id = new.season_id
         and trim(p.team_name) in (trim(new.home_team), trim(new.away_team))
         and p.league_name is not null and new.competition_name like p.league_name || '%'
    ) x where t is not null);
  return new;
end $function$;
