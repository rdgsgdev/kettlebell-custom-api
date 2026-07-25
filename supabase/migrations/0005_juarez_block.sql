-- 0005_juarez_block.sql
--
-- Adds support for the Juarez Valley block type:
-- - workout_blocks gets juarez_starting_reps + juarez_superset (block config)
-- - item_logs gets juarez_round (which round the log entry belongs to)

alter table public.workout_blocks
  add column if not exists juarez_starting_reps integer,
  add column if not exists juarez_superset       boolean default false;

alter table public.item_logs
  add column if not exists juarez_round integer;
