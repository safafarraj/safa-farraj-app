alter table public.openings add column if not exists pos_status jsonb not null default '{}'::jsonb;  -- status per position
