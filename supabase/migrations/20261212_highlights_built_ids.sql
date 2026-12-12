alter table public.player_profiles add column if not exists highlights_built_ids bigint[];  -- the clips the joined video was made of (the app rebuilds it when the choice changes)
