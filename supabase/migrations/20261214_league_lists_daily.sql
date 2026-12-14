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
