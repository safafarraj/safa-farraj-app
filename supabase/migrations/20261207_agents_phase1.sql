-- Phase 1 of "one app, many agents": every agent's own data gets an owner (agent_id = the agent's auth user id)
-- and each agent sees only his own rows. IFA data (games, leagues, teams, scouting, regulations) stays shared.
-- Nothing is deleted: Safa's existing rows are given to Safa.

-- agents --------------------------------------------------------------------------------------------------------
alter table app_users add column if not exists name text,
  add column if not exists email text,
  add column if not exists is_admin boolean not null default false,
  add column if not exists invited_by uuid;
update app_users set is_admin = true where user_id = '6553d538-07c0-4d6e-8621-3bb478a591d1';

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from app_users where user_id = auth.uid() and is_admin) $$;

-- the player rows are per agent (two agents may follow the same IFA player, each with his own row)
alter table players add column if not exists agent_id uuid;
update players set agent_id = '6553d538-07c0-4d6e-8621-3bb478a591d1' where agent_id is null;
alter table players alter column agent_id set default auth.uid(), alter column agent_id set not null;
alter table players drop constraint if exists players_ifa_player_id_key;
alter table players add constraint players_agent_ifa_key unique (agent_id, ifa_player_id);
create index if not exists players_agent_idx on players (agent_id);

create or replace function public.owns_player(pid bigint) returns boolean
language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from players where id = pid and agent_id = auth.uid()) $$;

-- the agent's own tables
do $$ declare t text; begin
  foreach t in array array['agent_events','alert_settings','my_games','network_contacts','openings','push_subscriptions','scout_notes','notifications'] loop
    execute format('alter table %I add column if not exists agent_id uuid', t);
    execute format('update %I set agent_id = %L where agent_id is null', t, '6553d538-07c0-4d6e-8621-3bb478a591d1');
    execute format('alter table %I alter column agent_id set default auth.uid()', t);
    execute format('create index if not exists %I on %I (agent_id)', t || '_agent_idx', t);
  end loop;
end $$;
-- written by the app (auth.uid() is always there): owner required
alter table agent_events alter column agent_id set not null;
alter table alert_settings alter column agent_id set not null;
alter table my_games alter column agent_id set not null;
alter table network_contacts alter column agent_id set not null;
alter table openings alter column agent_id set not null;
alter table push_subscriptions alter column agent_id set not null;
alter table scout_notes alter column agent_id set not null;

alter table my_games drop constraint if exists my_games_game_id_key;
alter table my_games add constraint my_games_agent_game_key unique (agent_id, game_id);
alter table alert_settings drop constraint if exists alert_settings_pkey;
alter table alert_settings add constraint alert_settings_pkey primary key (agent_id, key);
alter table scout_notes drop constraint if exists scout_notes_pkey;
alter table scout_notes add constraint scout_notes_pkey primary key (agent_id, player_id);

-- notifications made by the server: the owner is the player's agent (or, for a general one, the admin until the
-- generators name the agent themselves). Named "a_…" so it runs before the other insert triggers.
create or replace function public.notifications_fill_agent() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if new.agent_id is null and new.player_id is not null then
    select agent_id into new.agent_id from players where id = new.player_id;
  end if;
  if new.agent_id is null then
    select user_id into new.agent_id from app_users where is_admin order by created_at limit 1;
  end if;
  return new;
end $$;
drop trigger if exists a_notifications_agent on notifications;
create trigger a_notifications_agent before insert on notifications for each row execute function notifications_fill_agent();

-- alert switches are per agent
create or replace function public.alert_enabled(k text, t text, pl jsonb, a uuid) returns boolean
language sql stable security definer set search_path to 'public' as $$
  select not exists (select 1 from alert_settings s where s.agent_id = a and not s.enabled
    and (s.key = alert_key(k, t) or (k = 'window' and s.key = 'window_' || coalesce(pl->>'league', '')))) $$;
create or replace function public.notifications_respect_switches() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if alert_enabled(new.kind, new.title, new.payload, new.agent_id) then return new; end if;
  if tg_op = 'INSERT' then return null; end if;
  return old;  -- a switched-off alert is not refreshed / re-sent
end $$;
create or replace function public.set_alert_enabled(k text, on_ boolean) returns void
language plpgsql security definer set search_path to 'public' as $$
begin
  if not is_app_user() then raise exception 'not allowed'; end if;
  insert into alert_settings (agent_id, key, enabled, updated_at) values (auth.uid(), k, on_, now())
    on conflict (agent_id, key) do update set enabled = excluded.enabled, updated_at = now();
  if not on_ then
    delete from notifications n where n.agent_id = auth.uid() and n.sent_at is null and n.scheduled_for is not null and n.scheduled_for > now()
      and (alert_key(n.kind, n.title) = k or (n.kind = 'window' and 'window_' || coalesce(n.payload->>'league', '') = k));
  end if;
end $$;

-- highlights only for one's own player
create or replace function public.request_highlights(pid bigint) returns text
language plpgsql security definer set search_path to 'public', 'vault' as $$
declare tok text; n int;
begin
  if not is_app_user() or not owns_player(pid) then raise exception 'not allowed'; end if;
  select count(*) into n from media where player_id = pid and media_type = 'video';
  if n = 0 then return 'no clips'; end if;
  insert into player_profiles (player_id) values (pid) on conflict (player_id) do nothing;
  update player_profiles set highlights_status = 'queued', highlights_error = null, highlights_updated_at = now() where player_id = pid;
  select decrypted_secret into tok from vault.decrypted_secrets where name = 'github_dispatch_token' limit 1;
  if tok is null or tok = '' then
    update player_profiles set highlights_status = 'error', highlights_error = 'no token' where player_id = pid;
    return 'no token';
  end if;
  perform net.http_post(
    url := 'https://api.github.com/repos/safafarraj/safa-farraj-app/actions/workflows/highlights.yml/dispatches',
    headers := jsonb_build_object('Authorization', 'Bearer ' || tok, 'Accept', 'application/vnd.github+json',
                                  'User-Agent', 'safa-farraj-app', 'X-GitHub-Api-Version', '2022-11-28', 'Content-Type', 'application/json'),
    body := jsonb_build_object('ref', 'main', 'inputs', jsonb_build_object('player_id', pid::text)),
    timeout_milliseconds := 15000);
  return 'queued';
end $$;

-- row level security -------------------------------------------------------------------------------------------
do $$ declare r record; t text; begin
  -- drop every current policy on the tables handled here
  for r in select tablename, policyname from pg_policies where schemaname = 'public' and tablename in (
      'agent_events','alert_settings','my_games','network_contacts','openings','push_subscriptions','scout_notes','notifications',
      'players','contacts','contracts','media','notes','player_profiles','game_players','game_events','player_seasons',
      'games','leagues','teams','club_crests','club_seniors','transfer_windows','window_categories','app_state','app_users') loop
    execute format('drop policy %I on %I', r.policyname, r.tablename);
  end loop;
  -- the agent's own rows
  foreach t in array array['agent_events','alert_settings','my_games','network_contacts','openings','push_subscriptions','scout_notes','notifications','players'] loop
    execute format('create policy own_rows on %I for all to authenticated using (agent_id = (select auth.uid()) and (select is_app_user())) with check (agent_id = (select auth.uid()) and (select is_app_user()))', t);
  end loop;
  -- rows that belong to one of the agent's players
  foreach t in array array['contacts','contracts','media','notes','player_profiles','game_players','game_events','player_seasons'] loop
    execute format('create policy own_players on %I for all to authenticated using ((select is_app_user()) and owns_player(player_id)) with check ((select is_app_user()) and owns_player(player_id))', t);
  end loop;
  -- IFA / shared data: read for every agent, written by the server
  foreach t in array array['games','leagues','teams','transfer_windows','window_categories','app_state'] loop
    execute format('create policy shared_read on %I for select to authenticated using ((select is_app_user()))', t);
  end loop;
  -- club crests / senior teams are filled in from the app (shared, not personal)
  foreach t in array array['club_crests','club_seniors'] loop
    execute format('create policy shared_rw on %I for all to authenticated using ((select is_app_user())) with check ((select is_app_user()))', t);
  end loop;
end $$;
create policy see_own_membership on app_users for select to authenticated using (user_id = (select auth.uid()) or (select is_admin()));

-- files: IFA photos are shared; contracts / videos / photos belong to the agent who uploaded them or to his player
drop policy if exists "app users read/write contracts, media, crests" on storage.objects;
create policy crests_shared on storage.objects for all to authenticated
  using (bucket_id = 'crests' and (select public.is_app_user())) with check (bucket_id = 'crests' and (select public.is_app_user()));
create policy agent_files on storage.objects for all to authenticated
  using (bucket_id in ('contracts', 'media') and (select public.is_app_user()) and (
         owner = (select auth.uid())
      or (bucket_id = 'media' and name like 'ifa/%')
      or exists (select 1 from public.media m where m.file_path = name and public.owns_player(m.player_id))
      or exists (select 1 from public.contracts c where c.file_path = name and public.owns_player(c.player_id))
      or exists (select 1 from public.player_profiles pp where (pp.photo_path = name or pp.highlights_path = name) and public.owns_player(pp.player_id))))
  with check (bucket_id in ('contracts', 'media') and (select public.is_app_user()));

revoke execute on function public.notifications_fill_agent() from public, anon, authenticated;
