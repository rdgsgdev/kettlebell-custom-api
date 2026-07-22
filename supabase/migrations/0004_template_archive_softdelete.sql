-- 0004_template_archive_softdelete.sql
--
-- Adds soft-delete + archive support to workout_templates, matching the
-- workout_logs pattern. Soft-delete lets deletes propagate to other devices
-- via the pull cursor; archived lets users deactivate a workout without
-- deleting it (shown in a collapsible section in the Workout screen).

alter table public.workout_templates
  add column if not exists archived   boolean     not null default false,
  add column if not exists deleted_at timestamptz;
