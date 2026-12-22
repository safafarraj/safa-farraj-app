-- Game time alerts. At the start of the season the IFA fixes every game on a Saturday with no time (a placeholder);
-- later the real date and time are set (often a Friday at 14:00). That is not a change:
--   no time before, a time now                -> "⏰ נקבעה שעת משחק" (with the date it was set to)
--   a time before, another date/time now      -> "🕒 תיקון שעת משחק"
--   still no time, only the placeholder date moved -> "📅 שינוי מועד משחק"
create or replace function public.notify_game_change() returns trigger
language plpgsql security definer set search_path to 'public' as $function$
declare g games; o games; what text; why text; today date := (now() at time zone 'Asia/Jerusalem')::date; r record;
  days text[] := array['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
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
    elsif new.status <> 'scheduled' then
      return null;
    elsif old.kickoff_time is null and new.kickoff_time is not null and new.game_date is not null then
      what := 'set'; why := 'נקבע ליום ' || days[extract(dow from new.game_date)::int + 1] || ' ' || to_char(new.game_date, 'DD/MM')
        || ' בשעה ' || to_char(new.kickoff_time, 'HH24:MI');
    elsif old.kickoff_time is not null and new.kickoff_time is null then
      what := 'fix'; why := 'השעה שנקבעה (' || to_char(old.kickoff_time, 'HH24:MI') || ') הוסרה באתר ההתאחדות – תיקבע שעה חדשה';
    elsif old.kickoff_time is not null and (new.kickoff_time is distinct from old.kickoff_time or new.game_date is distinct from old.game_date) then
      what := 'fix';
      why := case when new.game_date is distinct from old.game_date
        then 'תוקן מיום ' || days[extract(dow from old.game_date)::int + 1] || ' ' || to_char(old.game_date, 'DD/MM') || ' ' || to_char(old.kickoff_time, 'HH24:MI')
          || ' ליום ' || days[extract(dow from new.game_date)::int + 1] || ' ' || to_char(new.game_date, 'DD/MM') || ' ' || to_char(new.kickoff_time, 'HH24:MI')
        else 'השעה תוקנה מ־' || to_char(old.kickoff_time, 'HH24:MI') || ' ל־' || to_char(new.kickoff_time, 'HH24:MI') end;
    elsif new.game_date is distinct from old.game_date and old.game_date is not null then
      what := 'date'; why := 'המשחק הועבר מ־' || to_char(old.game_date, 'DD/MM') || ' ל־' || to_char(new.game_date, 'DD/MM') || ' (שעה עוד לא נקבעה)';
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
      case what when 'cancel' then '❌ ביטול / דחיית משחק' when 'unclear' then '⚠️ ייתכן שהמשחק לא התקיים'
        when 'set' then '⏰ נקבעה שעת משחק' when 'fix' then '🕒 תיקון שעת משחק' else '📅 שינוי מועד משחק' end,
      g.home_team || ' – ' || g.away_team || ' · ' || to_char(case when what in ('set', 'fix') then g.game_date else o.game_date end, 'DD/MM')
        || coalesce(' · ' || to_char(g.kickoff_time, 'HH24:MI'), '') || E'\n' || why || E'\n' || r.names,
      '/game/' || g.id, 'game_change:' || coalesce(g.ifa_game_id::text, g.id::text) || ':' || r.aud || ':' || what || ':' || md5(why),
      now(), jsonb_build_object('game', g.id, 'what', what))
    on conflict (agent_id, dedupe_key) do nothing;
  end loop;
  return null;
end $function$;
