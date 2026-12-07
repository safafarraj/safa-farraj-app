-- 1. a player just added (by any agent): start the IFA sync right away instead of waiting for the next round
create or replace function dispatch_sync_now() returns text language plpgsql security definer set search_path = public, vault as $$
declare tok text; rid bigint; last timestamptz;
begin
  select updated_at into last from app_state where key = 'github_dispatch_last_request';
  if last > now() - interval '2 minutes' then return 'recent'; end if;   -- one run is enough for several players
  select decrypted_secret into tok from vault.decrypted_secrets where name = 'github_dispatch_token' limit 1;
  if tok is null or tok = '' then return 'no token'; end if;
  rid := net.http_post(
    url := 'https://api.github.com/repos/safafarraj/safa-farraj-app/actions/workflows/sync.yml/dispatches',
    headers := jsonb_build_object('Authorization', 'Bearer ' || tok, 'Accept', 'application/vnd.github+json',
                                  'User-Agent', 'safa-farraj-app', 'X-GitHub-Api-Version', '2022-11-28', 'Content-Type', 'application/json'),
    body := jsonb_build_object('ref', 'main'), timeout_milliseconds := 15000);
  insert into app_state (key, value, updated_at) values ('github_dispatch_last_request', to_jsonb(rid), now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
  return 'dispatched';
end $$;
revoke all on function dispatch_sync_now() from public, anon, authenticated;

create or replace function players_new_sync() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.active and new.current_season_id is null then perform dispatch_sync_now(); end if;
  return null;
end $$;
drop trigger if exists players_new_sync on players;
create trigger players_new_sync after insert or update of active on players for each row execute function players_new_sync();

-- 2. game window: also games stored under the other team (two of our teams playing each other)
create or replace function dispatch_ifa_sync() returns text language plpgsql security definer set search_path = public, vault as $$
declare local_now timestamp := now() at time zone 'Asia/Jerusalem';
begin
  if not exists (
    select 1 from games g
    where g.game_date = local_now::date
      and g.team_ids && array(select ifa_team_id from players where active and ifa_team_id is not null)
      and ((g.kickoff_time is not null
            and local_now between g.game_date + g.kickoff_time - interval '60 minutes'
                              and g.game_date + g.kickoff_time + interval '150 minutes')
           or g.status = 'live')
  ) then
    return 'no game window';
  end if;
  return dispatch_sync_now();
end $$;

-- 3. files: an agent sees only his own files; the server's copies of IFA photos (media/ifa/) stay server-side
drop policy if exists agent_files on storage.objects;
create policy agent_files on storage.objects for all to authenticated
using (
  bucket_id = any (array['contracts','media']) and (select is_app_user())
  and (owner = (select auth.uid())
       or exists (select 1 from media m where m.file_path = objects.name and owns_player(m.player_id))
       or exists (select 1 from contracts c where c.file_path = objects.name and owns_player(c.player_id))
       or exists (select 1 from player_profiles pp where (pp.photo_path = objects.name or pp.highlights_path = objects.name) and owns_player(pp.player_id)))
)
with check (
  bucket_id = any (array['contracts','media']) and (select is_app_user()) and name not like 'ifa/%'
);
