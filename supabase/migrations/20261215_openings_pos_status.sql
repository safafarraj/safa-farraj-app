alter table public.openings add column if not exists pos_status jsonb not null default '{}'::jsonb;  -- status per position
-- each player sent to an opening has his own stage (נשלח / בשיחות / נחתם / לא רלוונטי) and the position he was sent for
alter table public.opening_sends
  add column if not exists stage text not null default 'sent' check (stage in ('sent', 'talks', 'signed', 'closed')),
  add column if not exists unit text;
