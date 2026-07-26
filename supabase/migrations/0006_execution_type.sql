-- 0006_execution_type.sql
--
-- Adds an explicit execution-type discriminator to workout items, and a
-- performed-duration column to item_logs (for countdown/countup holds).
--
-- Before this migration, "reps vs timer" was inferred purely from
-- `duration_seconds > 0`. That trick can't express a count-up (max-effort)
-- timer, which has no preset target. `execution_type` makes the intent explicit:
--   'reps'      — rep-counted set
--   'countdown' — timer that counts DOWN from duration_seconds, auto-finishes at 0
--   'countup'   — timer that counts UP from 0, stopped manually (e.g. dead hang)

alter table public.workout_items
  add column if not exists execution_type text;

alter table public.item_logs
  add column if not exists duration_seconds integer;

-- Backfill execution_type for existing rows so the discriminator is never NULL:
-- any item that already had a duration_seconds > 0 was a countdown timer; the
-- rest are reps. New inserts always carry execution_type from the client.
update public.workout_items
  set execution_type = 'countdown'
  where execution_type is null
    and duration_seconds is not null
    and duration_seconds > 0;

update public.workout_items
  set execution_type = 'reps'
  where execution_type is null;
