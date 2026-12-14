-- nobody who is not signed in needs these (the app calls them only after sign-in; triggers and cron run as their owners)
revoke execute on function public.agent_ok(uuid) from anon, public;
revoke execute on function public.alert_enabled(text, text, jsonb, uuid) from anon, public;
revoke execute on function public.is_admin() from anon, public;
revoke execute on function public.me() from anon, public;
revoke execute on function public.my_access() from anon, public;
revoke execute on function public.owns_player(bigint) from anon, public;
revoke execute on function public.players_new_sync() from anon, public;
grant execute on function public.agent_ok(uuid), public.alert_enabled(text, text, jsonb, uuid), public.is_admin(), public.me(), public.my_access(), public.owns_player(bigint) to authenticated, service_role;
