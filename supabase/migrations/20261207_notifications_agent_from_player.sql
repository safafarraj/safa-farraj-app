-- an alert about a player always belongs to that player's agent (never to whoever happens to be signed in)
create or replace function notifications_fill_agent() returns trigger language plpgsql security definer set search_path = public as $$
declare owner uuid;
begin
  if new.player_id is not null then
    select agent_id into owner from players where id = new.player_id;
    if owner is not null then new.agent_id := owner; end if;
  end if;
  if new.agent_id is null then
    select user_id into new.agent_id from app_users where is_admin order by created_at limit 1;
  end if;
  if not agent_ok(new.agent_id) then return null; end if;
  return new;
end $$;
