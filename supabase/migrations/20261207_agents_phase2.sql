-- Phase 2: every alert is made for one agent (his own players only) and sent only to him.
alter table notifications alter column agent_id set not null;
create unique index if not exists notifications_agent_dedupe_key on notifications (agent_id, dedupe_key);

-- 30 minutes before / game ended
create or replace function public.schedule_game_alerts() returns void
language plpgsql security definer set search_path to 'public' as $$
begin
  with g as (
    select game_date, trim(home_team) home, trim(away_team) away,
           max(kickoff_time) ko, max(venue) venue,
           array_agg(distinct t) teams, array_agg(distinct id) ids
    from games cross join lateral unnest(team_ids) t
    where game_date between (now() at time zone 'Asia/Jerusalem')::date - 1 and (now() at time zone 'Asia/Jerusalem')::date + 3
      and coalesce(site_note, '') !~ '(נדח|בוטל|מבוטל|לא התקיים|הופסק)'   -- no alerts for a cancelled / postponed game
    group by 1, 2, 3
  ), gp as (
    select g.*, p.agent_id, p.kind aud,
           string_agg(p.name, ', ' order by p.name) names,
           array_agg(p.id order by p.name) pids
    from g join players p on p.active and p.ifa_team_id = any(g.teams)
    where g.ko is not null
    group by g.game_date, g.home, g.away, g.ko, g.venue, g.teams, g.ids, p.agent_id, p.kind
  ), rows as (
    select agent_id, 'pregame' kind, aud,
           '⏰ בעוד 30 דק׳ · ' || names title,
           home || ' – ' || away || ' · ' || to_char(ko, 'HH24:MI') || ' · ' || coalesce(venue, 'מגרש טרם נקבע') body,
           'sched:pre:' || md5(game_date || home || away || aud) dkey,
           ((game_date + ko) at time zone 'Asia/Jerusalem') - interval '30 minutes' at_time,
           jsonb_build_object('game_ids', to_jsonb(ids), 'player_ids', to_jsonb(pids)) payload
    from gp
    union all
    select agent_id, 'game_end', aud,
           '🏁 המשחק הסתיים · ' || names,
           home || ' – ' || away || ' · התחיל ב־' || to_char(ko, 'HH24:MI'),
           'sched:end:' || md5(game_date || home || away || aud),
           ((game_date + ko) at time zone 'Asia/Jerusalem') + interval '2 hours',
           jsonb_build_object('game_ids', to_jsonb(ids), 'player_ids', to_jsonb(pids))
    from gp
  )
  insert into notifications (agent_id, kind, audience, title, body, url, payload, dedupe_key, scheduled_for)
  select agent_id, kind, aud, title, body, '/schedule?aud=' || aud, payload, dkey, at_time
  from rows
  where at_time > now() - interval '15 minutes'
  on conflict (agent_id, dedupe_key) do update
    set title = excluded.title, body = excluded.body, payload = excluded.payload, scheduled_for = excluded.scheduled_for
    where notifications.sent_at is null;
end $$;

-- the day's games: the evening before at 22:00 and the same morning at 08:00
create or replace function public.schedule_day_digests() returns void
language plpgsql security definer set search_path to 'public' as $$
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
           string_agg(p.name, ', ' order by p.name) names, array_agg(p.id) pids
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
  -- a day whose games all disappeared (postponed): drop its unsent digests
  delete from notifications n
  where n.kind in ('day_eve', 'day_morning') and n.sent_at is null
    and not exists (select 1 from games g join players p on p.active and p.ifa_team_id = any(g.team_ids)
                    where g.game_date = (n.payload->>'date')::date and p.kind = n.audience and p.agent_id = n.agent_id
                      and coalesce(g.site_note, '') !~ '(נדח|בוטל|מבוטל|לא התקיים|הופסק)');
end $$;

-- cancelled / moved / new time / maybe not played
create or replace function public.notify_game_change() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare g games; o games; what text; why text; today date := (now() at time zone 'Asia/Jerusalem')::date; r record;
begin
  if tg_op = 'DELETE' then g := old; o := old; else g := new; o := old; end if;
  if tg_op = 'DELETE' then perform park_orphan_game_alerts(); end if;
  if g.competition = 'cup' and tg_op <> 'DELETE' and g.game_date is null then return null; end if;
  if tg_op <> 'DELETE' and new.site_note like '⚠️%' and new.site_note is distinct from old.site_note then
    if new.game_date < today - 1 then return null; end if;
    what := 'unclear'; why := btrim(substr(new.site_note, 3));
  else
    if coalesce(o.game_date, g.game_date) < today then return null; end if;
    if tg_op = 'DELETE' then
      if o.status <> 'scheduled' then return null; end if;
      what := 'cancel'; why := 'המשחק ירד מלוח המשחקים באתר ההתאחדות – כנראה בוטל או נדחה';
    elsif new.site_note is distinct from old.site_note and new.site_note ~ '(נדח|בוטל|מבוטל|לא התקיים|הופסק|ייקבע|יקבע)' then
      what := 'cancel'; why := 'באתר ההתאחדות: ' || new.site_note;
    elsif new.game_date is distinct from old.game_date and old.game_date is not null then
      what := 'date'; why := 'המשחק הועבר מ־' || to_char(old.game_date, 'DD/MM') || ' ל־' || to_char(new.game_date, 'DD/MM')
        || coalesce(' בשעה ' || to_char(new.kickoff_time, 'HH24:MI'), '');
    elsif new.kickoff_time is distinct from old.kickoff_time and old.kickoff_time is not null and new.kickoff_time is not null
          and new.status = 'scheduled' then
      what := 'time'; why := 'השעה שונתה מ־' || to_char(old.kickoff_time, 'HH24:MI') || ' ל־' || to_char(new.kickoff_time, 'HH24:MI');
    else
      return null;
    end if;
  end if;
  if what = 'cancel' then
    update notifications n set sent_at = now(), scheduled_for = now() + interval '50 years'
     where n.sent_at is null and n.kind in ('pregame', 'game_end') and n.payload->'game_ids' @> to_jsonb(array[g.id]);
  end if;
  for r in select p.agent_id, p.kind aud, string_agg(p.name, ', ' order by p.name) names, min(p.id) pid
           from players p where p.active and p.ifa_team_id = any(g.team_ids) group by p.agent_id, p.kind loop
    insert into notifications (agent_id, kind, audience, player_id, title, body, url, dedupe_key, scheduled_for, payload)
    values (r.agent_id, 'game_change', r.aud, r.pid,
      case what when 'cancel' then '❌ ביטול / דחיית משחק' when 'unclear' then '⚠️ ייתכן שהמשחק לא התקיים' when 'date' then '📅 שינוי מועד משחק' else '🕒 שינוי שעת משחק' end,
      g.home_team || ' – ' || g.away_team || ' · ' || to_char(o.game_date, 'DD/MM')
        || coalesce(' · ' || to_char(g.kickoff_time, 'HH24:MI'), '') || E'\n' || why || E'\n' || r.names,
      '/game/' || g.id, 'game_change:' || coalesce(g.ifa_game_id::text, g.id::text) || ':' || r.aud || ':' || what || ':' || md5(why),
      now(), jsonb_build_object('game', g.id, 'what', what))
    on conflict (agent_id, dedupe_key) do nothing;
  end loop;
  return null;
end $$;

-- Wednesday schedule ready / Friday-Saturday reports ready / birthdays
create or replace function public.fixed_time_alerts() returns void
language plpgsql security definer set search_path to 'public' as $$
declare
  ln timestamp := now() at time zone 'Asia/Jerusalem';
  d date := ln::date;
  dow int := extract(isodow from ln);
begin
  if dow = 3 and ln::time >= time '20:00' then
    insert into notifications (agent_id, kind, audience, title, body, url, dedupe_key, payload)
    select a.agent_id, 'weekly_schedule', a.k, case a.k when 'mine' then 'שחקנים שלי' else 'שחקנים במעקב' end,
           'לוח המשחקים לסופ״ש הקרוב מוכן', '/schedule?aud=' || a.k, 'weekly:' || d || ':' || a.k, jsonb_build_object('kind', a.k)
    from (select distinct agent_id, kind k from players where active) a
    on conflict (agent_id, dedupe_key) do nothing;
  end if;
  if dow in (5, 6) and ln::time >= time '20:00' then
    insert into notifications (agent_id, kind, audience, title, body, url, dedupe_key, payload)
    select agent_id, 'reports_ready', audience,
           '📊 כל הדוחות של היום מוכנים · ' || case audience when 'mine' then 'שחקנים שלי' else 'שחקנים במעקב' end,
           count(*) || ' דוחות משחק', '/reports?aud=' || audience, 'ready:' || d || ':' || audience, jsonb_build_object('kind', audience)
    from notifications where kind = 'report' and (created_at at time zone 'Asia/Jerusalem')::date = d
    group by agent_id, audience
    on conflict (agent_id, dedupe_key) do nothing;
  end if;
  if ln::time >= time '08:00' then
    insert into notifications (agent_id, kind, audience, player_id, title, body, url, dedupe_key)
    select p.agent_id, 'birthday', p.kind, p.id, '🎂 יום הולדת היום', p.name, '/player/' || p.id, 'bday:birth_date:' || p.id || ':' || extract(year from d)
    from players p where p.active and p.birth_date is not null and to_char(p.birth_date, 'MM-DD') = to_char(d, 'MM-DD')
    union all
    select p.agent_id, 'birthday', p.kind, p.id, '🎂 יום הולדת היום', 'המאמן ' || coalesce(p.coach_name, '') || ' של ' || p.name, '/player/' || p.id,
           'bday:coach_birth_date:' || p.id || ':' || extract(year from d)
    from players p where p.active and p.coach_birth_date is not null and to_char(p.coach_birth_date, 'MM-DD') = to_char(d, 'MM-DD')
    on conflict (agent_id, dedupe_key) do nothing;
  end if;
end $$;

-- transfer windows, per agent and his players' leagues
create or replace function public.schedule_window_alerts() returns void
language plpgsql security definer set search_path to 'public' as $$
begin
  with pl as (
    select p.agent_id, league_row(p.league_name) lg, window_category(p.league_name) cat, p.kind aud, string_agg(p.name, ', ' order by p.name) names
    from players p where p.active and league_row(p.league_name) is not null group by 1, 2, 3, 4
  ), w as (
    select w.*, pl.agent_id, pl.lg, pl.aud, pl.names from transfer_windows w join pl on pl.cat = w.category
  ), ev as (
    select w.*, 'open' t, 0 d, w.opens dt from w where w.opens is not null
    union all select w.*, 'close', d, w.closes - d from w, unnest(array[14, 7, 3, 1, 0]) d where w.closes is not null
  ), r as (
    select ev.*, (dt + time '09:00') at time zone 'Asia/Jerusalem' at_time from ev
  )
  insert into notifications (agent_id, kind, audience, title, body, url, dedupe_key, scheduled_for, payload)
  select agent_id, 'window', aud, '⇄ ' || label || ' · ' || lg,
    case when t = 'open' then 'החלון נפתח היום' || coalesce(' ונסגר ב־' || to_char(closes, 'DD/MM/YYYY'), '') || '.'
         when d = 0 then 'היום הוא היום האחרון של החלון (' || to_char(closes, 'DD/MM/YYYY') || ')' || coalesce('. ' || close_note, '') || '.'
         else 'החלון נסגר בעוד ' || case d when 1 then 'יום' when 7 then 'שבוע' when 14 then 'שבועיים' else d || ' ימים' end || ' (' || to_char(closes, 'DD/MM/YYYY') || ').' end
    || E'\n' || case aud when 'mine' then 'השחקנים שלי: ' else 'במעקב: ' end || names,
    '/windows', 'window:' || id || ':' || lg || ':' || aud || ':' || t || ':' || d, at_time,
    jsonb_build_object('cat', category, 'league', lg, 'kind', aud)
  from r where at_time > now() - interval '15 minutes'
  on conflict (agent_id, dedupe_key) do update set title = excluded.title, body = excluded.body, scheduled_for = excluded.scheduled_for
    where notifications.sent_at is null;
  delete from notifications n where n.kind = 'window' and n.sent_at is null
    and not exists (select 1 from players p where p.active and p.agent_id = n.agent_id and p.kind = n.payload->>'kind' and league_row(p.league_name) = n.payload->>'league');
end $$;

-- the agent's own calendar reminders
create or replace function public.schedule_agenda_alerts() returns void
language plpgsql security definer set search_path to 'public' as $$
begin
  with r as (
    select e.*, case when e.start_time is null then (e.event_date + time '08:00') at time zone 'Asia/Jerusalem'
                     else (e.event_date + e.start_time) at time zone 'Asia/Jerusalem' - make_interval(mins => e.remind_min) end at_time
    from agent_events e where e.remind_min is not null
  )
  insert into notifications (agent_id, kind, audience, player_id, title, body, url, dedupe_key, scheduled_for, payload)
  select r.agent_id, 'agenda', 'mine', r.player_id, '🗓️ ' || r.title,
    case when r.start_time is null then 'היום'
         else case when (r.at_time at time zone 'Asia/Jerusalem')::date < r.event_date then 'מחר' else 'היום' end || ' ב־' || to_char(r.start_time, 'HH24:MI') || coalesce('–' || to_char(r.end_time, 'HH24:MI'), '') end
      || coalesce(' · ' || r.location, '') || coalesce(E'\n' || (select name from players p where p.id = r.player_id), '') || coalesce(E'\n' || r.notes, ''),
    '/calendar?d=' || r.event_date, 'agenda:' || r.id, r.at_time, jsonb_build_object('event', r.id)
  from r where r.at_time > now() - interval '15 minutes'
  on conflict (agent_id, dedupe_key) do update set title = excluded.title, body = excluded.body, scheduled_for = excluded.scheduled_for, player_id = excluded.player_id, url = excluded.url
    where notifications.sent_at is null;
  delete from notifications n where n.kind = 'agenda' and n.sent_at is null
    and not exists (select 1 from agent_events e where e.id = (n.payload->>'event')::bigint and e.remind_min is not null);
end $$;

-- the rest only change their conflict target (the owner is filled in from the player / the admin)
do $$ declare f text; fn text; begin
  foreach fn in array array['schedule_contract_alerts', 'check_github_token'] loop
    f := pg_get_functiondef(fn::regproc);
    execute replace(f, 'on conflict (dedupe_key)', 'on conflict (agent_id, dedupe_key)');
  end loop;
  -- youth news: one notification for every agent
  f := pg_get_functiondef('poll_youth_news'::regproc);
  f := replace(f,
    E'insert into notifications (kind, audience, title, body, url, dedupe_key, scheduled_for, payload)\n            values (''youth_news'', ''mine'', ''📢 '' || t, left(summ, 300), coalesce(l, ''/news''), ''youth_news:'' || md5(g), now(), jsonb_build_object(''link'', l))\n              on conflict (dedupe_key) do update',
    E'insert into notifications (agent_id, kind, audience, title, body, url, dedupe_key, scheduled_for, payload)\n            select a.user_id, ''youth_news'', ''mine'', ''📢 '' || t, left(summ, 300), coalesce(l, ''/news''), ''youth_news:'' || md5(g), now(), jsonb_build_object(''link'', l)\n              from app_users a\n              on conflict (agent_id, dedupe_key) do update');
  if position('from app_users a' in f) = 0 then raise exception 'poll_youth_news pattern not found'; end if;
  execute f;
end $$;
