-- day-before (22:00) and morning (08:00) alerts: each player's age group next to his name, e.g. אמיליאן פלאח "נערים ג'"
create or replace function public.schedule_day_digests()
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  with g as (
    select game_date, trim(home_team) home, trim(away_team) away,
           max(kickoff_time) ko, max(venue) venue, array_agg(distinct t) teams, array_agg(distinct id) ids
    from games cross join lateral unnest(team_ids) t
    where game_date between (now() at time zone 'Asia/Jerusalem')::date and (now() at time zone 'Asia/Jerusalem')::date + 2
      and coalesce(site_note, '') !~ '(נדח|בוטל|מבוטל|לא התקיים|הופסק)'
    group by 1, 2, 3
  ), gp as (
    select g.game_date, g.home, g.away, g.ko, g.venue, g.ids, p.agent_id, p.kind aud,
           string_agg(p.name || case when coalesce(trim(p.age_group), '') <> '' then ' "' || trim(p.age_group) || '"' else '' end, ', ' order by p.name) names,
           array_agg(p.id) pids
    from g join players p on p.active and p.ifa_team_id = any(g.teams)
    group by g.game_date, g.home, g.away, g.ko, g.venue, g.ids, p.agent_id, p.kind
  ), d as (
    select game_date, agent_id, aud, count(*) n,
           string_agg(coalesce(to_char(ko, 'HH24:MI'), 'שעה טרם נקבעה') || ' · ' || home || ' – ' || away || ' · ' || names, E'\n' order by ko nulls last, home) lines,
           jsonb_agg(distinct x) filter (where x is not null) gids,
           (select jsonb_agg(distinct y) from gp g2, unnest(g2.pids) y where g2.game_date = gp.game_date and g2.agent_id = gp.agent_id and g2.aud = gp.aud) pids
    from gp left join lateral unnest(gp.ids) x on true
    group by game_date, agent_id, aud
  ), rows as (
    select agent_id, 'day_eve' kind, aud,
           '🌙 מחר ' || case when n = 1 then 'משחק אחד' else n || ' משחקים' end || case when aud = 'mine' then ' · השחקנים שלי' else ' · במעקב' end title,
           lines body, 'sched:eve:' || game_date || ':' || aud dkey,
           ((game_date - 1) + time '22:00') at time zone 'Asia/Jerusalem' at_time,
           jsonb_build_object('game_ids', gids, 'player_ids', pids, 'date', game_date) payload
    from d
    union all
    select agent_id, 'day_morning', aud,
           '☀️ היום ' || case when n = 1 then 'משחק אחד' else n || ' משחקים' end || case when aud = 'mine' then ' · השחקנים שלי' else ' · במעקב' end,
           lines, 'sched:morning:' || game_date || ':' || aud,
           (game_date + time '08:00') at time zone 'Asia/Jerusalem',
           jsonb_build_object('game_ids', gids, 'player_ids', pids, 'date', game_date)
    from d
  )
  insert into notifications (agent_id, kind, audience, title, body, url, payload, dedupe_key, scheduled_for)
  select agent_id, kind, aud, title, body, '/schedule?aud=' || aud, payload, dkey, at_time
  from rows
  where at_time > now() - interval '15 minutes'
  on conflict (agent_id, dedupe_key) do update
    set title = excluded.title, body = excluded.body, payload = excluded.payload, scheduled_for = excluded.scheduled_for
    where notifications.sent_at is null;
  delete from notifications n
  where n.kind in ('day_eve', 'day_morning') and n.sent_at is null
    and not exists (select 1 from games g join players p on p.active and p.ifa_team_id = any(g.team_ids)
                    where g.game_date = (n.payload->>'date')::date and p.kind = n.audience and p.agent_id = n.agent_id
                      and coalesce(g.site_note, '') !~ '(נדח|בוטל|מבוטל|לא התקיים|הופסק)');
end $function$;
