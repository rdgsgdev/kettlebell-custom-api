-- ─────────────────────────────────────────────────────────────────────────────
-- 0003_owner_defaults.sql
--
-- Fix: client upserts (PostgREST) don't send user_id, so RLS rejected them with
-- "new row violates row-level security policy". RLS only CHECKS ownership; it
-- does not populate it. Default the owner column to auth.uid() at insert time
-- so a client insert (which omits user_id) is stamped correctly and passes the
-- WITH CHECK policy. auth.uid() evaluates within the request session context.
--
-- Existing rows inserted by the import edge function already carry the correct
-- user_id and are unaffected.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.profiles
  alter column id set default auth.uid();

alter table public.settings
  alter column user_id set default auth.uid();

alter table public.exercises
  alter column user_id set default auth.uid();

alter table public.workout_templates
  alter column user_id set default auth.uid();

alter table public.workout_logs
  alter column user_id set default auth.uid();
