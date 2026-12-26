-- A game row deleted while the same game is still stored in another row (the two teams' rows merged into one)
-- is not a cancellation: no "❌ ביטול / דחיית משחק" alert, and its 30-minutes / game-end alerts are kept.
-- (26/12: מכבי הרצליה – הפועל חיפה got its IFA number, the הפועל חיפה row merged into the הרצליה row → a false cancel.)
create or replace function public.notify_game_change() returns trigger
language plpgsql security definer set search_path to 'public' as $function$
declare g games; o games; what text; why text; sib bigint; today date := (now() at time zone 'Asia/Jerusalem')::date; r record; age text;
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
      -- the same game is still stored in another row (the rows of its two teams were merged into one, e.g. once the
      -- game got its IFA number): not a cancellation. The other row takes this row's teams, so its players stay on it.
      select x.id into sib from games x
       where x.id <> o.id and x.game_date = o.game_date
         and ((o.ifa_game_id is not null and x.ifa_game_id = o.ifa_game_id) or (x.home_team = o.home_team and x.away_team = o.away_team))
       limit 1;
      if sib is not null then
        update games x set team_ids = (select array_agg(distinct t) from unnest(coalesce(x.team_ids, '{}') || coalesce(o.team_ids, array[o.ifa_team_id])) t where t is not null)
         where x.id = sib and not (coalesce(o.team_ids, array[o.ifa_team_id]) <@ coalesce(x.team_ids, '{}'));
        return null;
      end if;
      what := 'cancel'; why := 'המשחק ירד מלוח המשחקים באתר ההתאחדות – כנראה בוטל או נדחה';
    elsif new.site_note is distinct from old.site_note and new.site_note ~ '(נדח|בוטל|מבוטל|לא התקיים|הופסק|ייקבע|יקבע)' then
      what := 'cancel'; why := 'באתר ההתאחדות: ' || new.site_note;
    elsif new.status <> 'scheduled' then
      return null;
    elsif old.kickoff_time is null and new.kickoff_time is not null and new.game_date is not null then
      what := 'set'; why := 'נקבעה ' || to_char(new.game_date, 'DD/MM') || ' ' || to_char(new.kickoff_time, 'HH24:MI');   -- (not shown: the title says it)
    elsif old.kickoff_time is not null and new.kickoff_time is null then
      what := 'date'; why := 'השעה שנקבעה (' || to_char(old.kickoff_time, 'HH24:MI') || ') הוסרה באתר ההתאחדות – תיקבע שעה חדשה';
    elsif old.kickoff_time is not null and (new.kickoff_time is distinct from old.kickoff_time or new.game_date is distinct from old.game_date) then
      what := 'date';
      why := case when new.game_date is distinct from old.game_date
        then 'הועבר מיום ' || days[extract(dow from old.game_date)::int + 1] || ' ' || to_char(old.game_date, 'DD/MM') || ' ' || to_char(old.kickoff_time, 'HH24:MI')
          || ' ליום ' || days[extract(dow from new.game_date)::int + 1] || ' ' || to_char(new.game_date, 'DD/MM') || ' ' || to_char(new.kickoff_time, 'HH24:MI')
        else 'השעה שונתה מ־' || to_char(old.kickoff_time, 'HH24:MI') || ' ל־' || to_char(new.kickoff_time, 'HH24:MI') end;
    else
      return null;
    end if;
  end if;
  if what = 'cancel' then
    update notifications n set sent_at = now(), scheduled_for = now() + interval '50 years'
     where n.sent_at is null and n.kind in ('pregame', 'game_end') and n.payload->'game_ids' @> to_jsonb(array[g.id]);
  end if;
  -- the age group of the game (נערים ב', ילדים א'...), beside the teams: from the game, the team's league list, or the player's league
  age := coalesce(substring(g.competition_name from '(נוער|נערים [אבג]''|ילדים [אבג]''|ילדים טרום א'')'),
    (select e.age from league_teams_extra e where e.team_id = any(g.team_ids) order by e.season_id desc limit 1),
    (select substring(p.league_name from '(נוער|נערים [אבג]''|ילדים [אבג]''|ילדים טרום א'')') from players p
      where p.active and p.ifa_team_id = any(g.team_ids) and p.league_name is not null limit 1));
  for r in select p.agent_id, p.kind aud, string_agg(p.name, ', ' order by p.name) names, min(p.id) pid
           from players p where p.active and p.ifa_team_id = any(g.team_ids) group by p.agent_id, p.kind loop
    insert into notifications (agent_id, kind, audience, player_id, title, body, url, dedupe_key, scheduled_for, payload)
    values (r.agent_id, 'game_change', r.aud, r.pid,
      case what when 'cancel' then '❌ ביטול / דחיית משחק' when 'unclear' then '⚠️ ייתכן שהמשחק לא התקיים'
        when 'set' then '⏰ נקבעה שעת משחק' else '📅 שינוי מועד משחק' end,
      g.home_team || ' – ' || g.away_team || coalesce(' (' || age || ')', '') || E'\n'
        || (select 'יום ' || days[extract(dow from d)::int + 1] || ' ' || to_char(d, 'DD/MM') from (select case when what in ('set', 'date') then g.game_date else o.game_date end d) x)
        || coalesce(' · שעה ' || to_char(g.kickoff_time, 'HH24:MI'), '') || case when what = 'set' then '' else E'\n' || why end || E'\n' || r.names,
      '/game/' || g.id, 'game_change:' || coalesce(g.ifa_game_id::text, g.id::text) || ':' || r.aud || ':' || what || ':' || md5(why),
      now(), jsonb_build_object('game', g.id, 'what', what))
    on conflict (agent_id, dedupe_key) do nothing;
  end loop;
  return null;
end $function$;
