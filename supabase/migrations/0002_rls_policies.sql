-- ─────────────────────────────────────────────────────────────────────────────
-- 0002_rls_policies.sql
-- Enable Row Level Security + owner-only policies on every data table.
-- Even though the app is single-user today, this makes the schema multi-user
-- safe with zero migration cost later.
-- ─────────────────────────────────────────────────────────────────────────────

-- ─── profiles ─────────────────────────────────────────────────────────────────
alter table public.profiles enable row level security;
create policy "profiles_owner_select" on public.profiles
  for select using (auth.uid() = id);
create policy "profiles_owner_insert" on public.profiles
  for insert with check (auth.uid() = id);
create policy "profiles_owner_update" on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);
create policy "profiles_owner_delete" on public.profiles
  for delete using (auth.uid() = id);

-- ─── settings ─────────────────────────────────────────────────────────────────
alter table public.settings enable row level security;
create policy "settings_owner_select" on public.settings
  for select using (auth.uid() = user_id);
create policy "settings_owner_insert" on public.settings
  for insert with check (auth.uid() = user_id);
create policy "settings_owner_update" on public.settings
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "settings_owner_delete" on public.settings
  for delete using (auth.uid() = user_id);

-- ─── exercises ────────────────────────────────────────────────────────────────
alter table public.exercises enable row level security;
create policy "exercises_owner_select" on public.exercises
  for select using (auth.uid() = user_id);
create policy "exercises_owner_insert" on public.exercises
  for insert with check (auth.uid() = user_id);
create policy "exercises_owner_update" on public.exercises
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "exercises_owner_delete" on public.exercises
  for delete using (auth.uid() = user_id);

-- ─── exercise_muscles ─────────────────────────────────────────────────────────
-- Access is governed by the parent exercise row (RLS cascades via the join).
alter table public.exercise_muscles enable row level security;
create policy "exercise_muscles_owner_all" on public.exercise_muscles
  for all using (
    exists (select 1 from public.exercises e where e.id = exercise_id and e.user_id = auth.uid())
  ) with check (
    exists (select 1 from public.exercises e where e.id = exercise_id and e.user_id = auth.uid())
  );

-- ─── workout_templates ────────────────────────────────────────────────────────
alter table public.workout_templates enable row level security;
create policy "templates_owner_select" on public.workout_templates
  for select using (auth.uid() = user_id);
create policy "templates_owner_insert" on public.workout_templates
  for insert with check (auth.uid() = user_id);
create policy "templates_owner_update" on public.workout_templates
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "templates_owner_delete" on public.workout_templates
  for delete using (auth.uid() = user_id);

-- ─── workout_blocks ───────────────────────────────────────────────────────────
alter table public.workout_blocks enable row level security;
create policy "blocks_owner_all" on public.workout_blocks
  for all using (
    exists (select 1 from public.workout_templates t where t.id = template_id and t.user_id = auth.uid())
  ) with check (
    exists (select 1 from public.workout_templates t where t.id = template_id and t.user_id = auth.uid())
  );

-- ─── workout_items ────────────────────────────────────────────────────────────
alter table public.workout_items enable row level security;
create policy "items_owner_all" on public.workout_items
  for all using (
    exists (
      select 1 from public.workout_blocks b
      join public.workout_templates t on t.id = b.template_id
      where b.id = block_id and t.user_id = auth.uid()
    )
  ) with check (
    exists (
      select 1 from public.workout_blocks b
      join public.workout_templates t on t.id = b.template_id
      where b.id = block_id and t.user_id = auth.uid()
    )
  );

-- ─── workout_logs ─────────────────────────────────────────────────────────────
alter table public.workout_logs enable row level security;
create policy "logs_owner_select" on public.workout_logs
  for select using (auth.uid() = user_id);
create policy "logs_owner_insert" on public.workout_logs
  for insert with check (auth.uid() = user_id);
create policy "logs_owner_update" on public.workout_logs
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "logs_owner_delete" on public.workout_logs
  for delete using (auth.uid() = user_id);

-- ─── item_logs ────────────────────────────────────────────────────────────────
alter table public.item_logs enable row level security;
create policy "item_logs_owner_all" on public.item_logs
  for all using (
    exists (select 1 from public.workout_logs l where l.id = log_id and l.user_id = auth.uid())
  ) with check (
    exists (select 1 from public.workout_logs l where l.id = log_id and l.user_id = auth.uid())
  );
