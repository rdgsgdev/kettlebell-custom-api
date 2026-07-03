-- ─────────────────────────────────────────────────────────────────────────────
-- 0001_init_schema.sql
-- KBC – Kettlebell Coach: normalized Postgres schema.
--
-- Design notes:
--  * All primary keys are `text` so existing client-generated IDs (including
--    non-UUID ones like 'default-kb-classic', 'block-starter', 'cbd-warmup')
--    import verbatim — migration is lossless and idempotent.
--  * Every data table carries an owner (`user_id`) for Row Level Security.
--  * `sort_order` columns preserve array order that AsyncStorage held implicitly.
--  * Templates/blocks/items use hard ON DELETE CASCADE (subtree removal).
--    Logs use soft delete (`deleted_at`) so deletions sync across devices.
-- ─────────────────────────────────────────────────────────────────────────────

-- updated_at trigger helper ────────────────────────────────────────────────────
create or replace function kbc_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ─── profiles (1:1 with auth.users) ───────────────────────────────────────────
create table public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  name        text        not null default '',
  weight_kg   numeric,
  height_cm   numeric,
  birth_year  integer,
  goals       text[]      not null default '{}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function kbc_set_updated_at();

-- ─── settings (1:1 with auth.users) ───────────────────────────────────────────
-- perplexityApiKey is intentionally NOT stored here — it is a server secret.
create table public.settings (
  user_id           uuid primary key references auth.users (id) on delete cascade,
  theme             text   not null default 'system',
  custom_block_defs jsonb  not null default '[]'::jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create trigger settings_set_updated_at
  before update on public.settings
  for each row execute function kbc_set_updated_at();

-- ─── exercises ────────────────────────────────────────────────────────────────
create table public.exercises (
  id          text primary key,
  user_id     uuid not null references auth.users (id) on delete cascade,
  name        text not null,
  rep_mode    text not null,
  category    text not null,
  description text,
  video_url   text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table public.exercise_muscles (
  exercise_id  text not null references public.exercises (id) on delete cascade,
  muscle_group text not null,
  is_primary   boolean not null default false,
  primary key (exercise_id, muscle_group)
);

create trigger exercises_set_updated_at
  before update on public.exercises
  for each row execute function kbc_set_updated_at();

-- ─── workout templates ────────────────────────────────────────────────────────
create table public.workout_templates (
  id             text primary key,
  user_id        uuid not null references auth.users (id) on delete cascade,
  name           text not null,
  alarm_minutes  integer,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table public.workout_blocks (
  id                  text primary key,
  template_id         text not null references public.workout_templates (id) on delete cascade,
  type                text not null,
  sort_order          integer not null default 0,
  emom_minutes        integer,
  -- soft ref (no FK) — CustomBlockDef ids live inside settings.custom_block_defs jsonb
  custom_block_def_id text,
  custom_label        text,
  custom_color        text
);

create table public.workout_items (
  id               text primary key,
  block_id         text not null references public.workout_blocks (id) on delete cascade,
  exercise_name    text not null,
  rep_mode         text not null,
  reps             integer not null default 0,
  sets             integer,
  duration_seconds integer,
  weight           numeric not null default 0,
  rest_time        integer not null default 0,
  sort_order       integer not null default 0
);

create trigger workout_templates_set_updated_at
  before update on public.workout_templates
  for each row execute function kbc_set_updated_at();

-- ─── workout logs (history) ───────────────────────────────────────────────────
-- template_id is a soft ref (no FK): logs should outlive template deletion.
-- Soft delete via deleted_at so history deletions sync to other devices.
create table public.workout_logs (
  id                     text primary key,
  user_id                uuid not null references auth.users (id) on delete cascade,
  template_id            text,
  workout_name           text not null,
  started_at             timestamptz not null,
  ended_at               timestamptz not null,
  total_duration_seconds integer not null default 0,
  note                   text not null default '',
  is_partial             boolean not null default false,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  deleted_at             timestamptz
);

create table public.item_logs (
  id            text primary key,
  log_id        text not null references public.workout_logs (id) on delete cascade,
  -- soft ref to a WorkoutBlock (no FK) — block may be gone
  block_id      text,
  block_type    text not null,
  custom_label  text,
  custom_color  text,
  exercise_name text not null,
  reps          integer not null default 0,
  reps_left     integer,
  reps_right    integer,
  weight        numeric not null default 0,
  rep_mode      text not null,
  completed     boolean not null default false,
  skipped       boolean not null default false,
  emom_minute   integer,
  sort_order    integer not null default 0
);

create trigger workout_logs_set_updated_at
  before update on public.workout_logs
  for each row execute function kbc_set_updated_at();

-- ─── indexes ──────────────────────────────────────────────────────────────────
create index idx_exercises_user_updated     on public.exercises (user_id, updated_at);
create index idx_templates_user_updated     on public.workout_templates (user_id, updated_at);
create index idx_blocks_template            on public.workout_blocks (template_id);
create index idx_items_block                on public.workout_items (block_id);
create index idx_logs_user_updated          on public.workout_logs (user_id, updated_at) where deleted_at is null;
create index idx_logs_deleted               on public.workout_logs (user_id, deleted_at) where deleted_at is not null;
create index idx_item_logs_log              on public.item_logs (log_id);

-- ─── auto-create profile + settings row on signup ─────────────────────────────
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id) values (new.id)
    on conflict (id) do nothing;
  insert into public.settings (user_id) values (new.id)
    on conflict (user_id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
