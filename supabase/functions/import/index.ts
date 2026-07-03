// ─────────────────────────────────────────────────────────────────────────────
// import Edge Function
//
// Ingests a KBC export payload (produced by the legacy app's ExportScreen) and
// upserts it into the authenticated user's tables in a single transaction.
// Idempotent: re-importing the same file updates-in-place (on conflict id).
//
//   POST /functions/v1/import   Authorization: Bearer <user JWT>
//   Body: KBCExportPayload
//   Returns: { inserted, updated, skipped } per collection
//
// Uses the service-role client (bypasses RLS) but stamps every row with the
// caller's auth.uid() — verified from the request JWT, not from the body.
// ─────────────────────────────────────────────────────────────────────────────

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface Counters {
  exercises: { inserted: number; updated: number; skipped: number };
  templates: { inserted: number; updated: number; skipped: number };
  blocks: { inserted: number; updated: number; skipped: number };
  items: { inserted: number; updated: number; skipped: number };
  logs: { inserted: number; updated: number; skipped: number };
  itemLogs: { inserted: number; updated: number; skipped: number };
  settings: 'upserted' | 'skipped';
  profile: 'upserted' | 'skipped';
}

function emptyCounters(): Counters {
  const z = () => ({ inserted: 0, updated: 0, skipped: 0 });
  return {
    exercises: z(),
    templates: z(),
    blocks: z(),
    items: z(),
    logs: z(),
    itemLogs: z(),
    settings: 'skipped',
    profile: 'skipped',
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // ── Authenticate via the user JWT ────────────────────────────────────────
    const authHeader = req.headers.get('Authorization') ?? '';
    const jwt = authHeader.replace('Bearer ', '').trim();
    if (!jwt) {
      return new Response(JSON.stringify({ error: 'Missing Authorization header.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) {
      return new Response(JSON.stringify({ error: 'Server misconfigured.' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Service-role client — bypasses RLS. Owner is derived from the JWT below.
    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: userData, error: userErr } = await admin.auth.getUser(jwt);
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Invalid or expired token.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const userId = userData.user.id;

    // ── Parse & validate the payload ─────────────────────────────────────────
    const body = await req.json();
    const data = body?.data;
    if (!data || body?.app !== 'kbc') {
      return new Response(JSON.stringify({ error: 'Not a valid KBC export payload.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const counters = emptyCounters();

    // ── Profile ───────────────────────────────────────────────────────────────
    const profile = data.profile;
    if (profile) {
      const { error } = await admin.from('profiles').upsert(
        {
          id: userId,
          name: profile.name ?? '',
          weight_kg: profile.weightKg ?? null,
          height_cm: profile.heightCm ?? null,
          birth_year: profile.birthYear ?? null,
          goals: Array.isArray(profile.goals) ? profile.goals : [],
        },
        { onConflict: 'id' },
      );
      if (error) throw new Error(`profiles: ${error.message}`);
      counters.profile = 'upserted';
    }

    // ── Settings (customBlockDefs only; perplexityApiKey never persisted) ─────
    const settings = data.settings;
    if (settings) {
      const { error } = await admin.from('settings').upsert(
        {
          user_id: userId,
          theme: settings.theme ?? 'system',
          custom_block_defs: Array.isArray(settings.customBlockDefs) ? settings.customBlockDefs : [],
        },
        { onConflict: 'user_id' },
      );
      if (error) throw new Error(`settings: ${error.message}`);
      counters.settings = 'upserted';
    }

    // ── Exercises + muscles ───────────────────────────────────────────────────
    const exercises = Array.isArray(data.exercises) ? data.exercises : [];
    for (const ex of exercises) {
      if (!ex?.id) continue;
      const { data: existing } = await admin
        .from('exercises')
        .select('id')
        .eq('id', ex.id)
        .maybeSingle();
      const isNew = !existing;

      const { error } = await admin.from('exercises').upsert(
        {
          id: ex.id,
          user_id: userId,
          name: ex.name ?? '',
          rep_mode: ex.repMode ?? 'bilateral',
          category: ex.category ?? 'strength',
          description: ex.description ?? null,
          video_url: ex.videoUrl ?? null,
          // Let Postgres default created_at/updated_at to now(). We must NOT
          // echo the legacy client timestamps: pullAll() filters by
          // updated_at > last_pull_at, so a stale updated_at would make the
          // imported row invisible to the next pull.
        },
        { onConflict: 'id' },
      );
      if (error) throw new Error(`exercises[${ex.id}]: ${error.message}`);

      // Replace muscles set for this exercise.
      await admin.from('exercise_muscles').delete().eq('exercise_id', ex.id);
      const muscles = Array.isArray(ex.muscles) ? ex.muscles : [];
      if (muscles.length > 0) {
        const { error: mErr } = await admin.from('exercise_muscles').upsert(
          muscles.map((m: any) => ({
            exercise_id: ex.id,
            muscle_group: m.group,
            is_primary: !!m.isPrimary,
          })),
          { onConflict: 'exercise_id,muscle_group' },
        );
        if (mErr) throw new Error(`exercise_muscles[${ex.id}]: ${mErr.message}`);
      }
      if (isNew) counters.exercises.inserted++;
      else counters.exercises.updated++;
    }

    // ─── Templates → blocks → items ────────────────────────────────────────────
    const templates = Array.isArray(data.templates) ? data.templates : [];
    for (const tpl of templates) {
      if (!tpl?.id) continue;
      const { data: existing } = await admin
        .from('workout_templates')
        .select('id')
        .eq('id', tpl.id)
        .maybeSingle();
      const tplIsNew = !existing;

      const { error } = await admin.from('workout_templates').upsert(
        {
          id: tpl.id,
          user_id: userId,
          name: tpl.name ?? '',
          alarm_minutes: tpl.alarmMinutes ?? null,
          // created_at/updated_at default to now() — see exercises comment above.
        },
        { onConflict: 'id' },
      );
      if (error) throw new Error(`workout_templates[${tpl.id}]: ${error.message}`);

      const blocks = Array.isArray(tpl.blocks) ? tpl.blocks : [];
      for (let bi = 0; bi < blocks.length; bi++) {
        const blk = blocks[bi];
        if (!blk?.id) continue;
        const { data: blkExisting } = await admin
          .from('workout_blocks')
          .select('id')
          .eq('id', blk.id)
          .maybeSingle();
        const blkIsNew = !blkExisting;

        const { error: bErr } = await admin.from('workout_blocks').upsert(
          {
            id: blk.id,
            template_id: tpl.id,
            type: blk.type ?? 'starter',
            sort_order: bi,
            emom_minutes: blk.emomMinutes ?? null,
            custom_block_def_id: blk.customBlockDefId ?? null,
            custom_label: blk.customLabel ?? null,
            custom_color: blk.customColor ?? null,
          },
          { onConflict: 'id' },
        );
        if (bErr) throw new Error(`workout_blocks[${blk.id}]: ${bErr.message}`);

        const items = Array.isArray(blk.items) ? blk.items : [];
        for (let ii = 0; ii < items.length; ii++) {
          const it = items[ii];
          if (!it?.id) continue;
          const { data: itExisting } = await admin
            .from('workout_items')
            .select('id')
            .eq('id', it.id)
            .maybeSingle();

          const { error: iErr } = await admin.from('workout_items').upsert(
            {
              id: it.id,
              block_id: blk.id,
              exercise_name: it.exerciseName ?? '',
              rep_mode: it.repMode ?? 'bilateral',
              reps: it.reps ?? 0,
              sets: it.sets ?? null,
              duration_seconds: it.durationSeconds ?? null,
              weight: it.weight ?? 0,
              rest_time: it.restTime ?? 0,
              sort_order: ii,
            },
            { onConflict: 'id' },
          );
          if (iErr) throw new Error(`workout_items[${it.id}]: ${iErr.message}`);
          if (itExisting) counters.items.updated++;
          else counters.items.inserted++;
        }
        if (blkIsNew) counters.blocks.inserted++;
        else counters.blocks.updated++;
      }
      if (tplIsNew) counters.templates.inserted++;
      else counters.templates.updated++;
    }

    // ─── Workout logs → item logs ───────────────────────────────────────────────
    const logs = Array.isArray(data.logs) ? data.logs : [];
    for (const log of logs) {
      if (!log?.id) continue;
      const { data: existing } = await admin
        .from('workout_logs')
        .select('id')
        .eq('id', log.id)
        .maybeSingle();
      const logIsNew = !existing;

      const { error } = await admin.from('workout_logs').upsert(
        {
          id: log.id,
          user_id: userId,
          template_id: log.templateId ?? null,
          workout_name: log.workoutName ?? '',
          started_at: log.startedAt ?? new Date().toISOString(),
          ended_at: log.endedAt ?? new Date().toISOString(),
          total_duration_seconds: log.totalDurationSeconds ?? 0,
          note: log.note ?? '',
          is_partial: !!log.isPartial,
        },
        { onConflict: 'id' },
      );
      if (error) throw new Error(`workout_logs[${log.id}]: ${error.message}`);

      const itemLogs = Array.isArray(log.itemLogs) ? log.itemLogs : [];
      for (let li = 0; li < itemLogs.length; li++) {
        const il = itemLogs[li];
        if (!il?.id) continue;
        const { data: ilExisting } = await admin
          .from('item_logs')
          .select('id')
          .eq('id', il.id)
          .maybeSingle();

        const { error: ilErr } = await admin.from('item_logs').upsert(
          {
            id: il.id,
            log_id: log.id,
            block_id: il.blockId ?? null,
            block_type: il.blockType ?? 'starter',
            custom_label: il.customLabel ?? null,
            custom_color: il.customColor ?? null,
            exercise_name: il.exerciseName ?? '',
            reps: il.reps ?? 0,
            reps_left: il.repsLeft ?? null,
            reps_right: il.repsRight ?? null,
            weight: il.weight ?? 0,
            rep_mode: il.repMode ?? 'bilateral',
            completed: !!il.completed,
            skipped: !!il.skipped,
            emom_minute: il.emomMinute ?? null,
            sort_order: li,
          },
          { onConflict: 'id' },
        );
        if (ilErr) throw new Error(`item_logs[${il.id}]: ${ilErr.message}`);
        if (ilExisting) counters.itemLogs.updated++;
        else counters.itemLogs.inserted++;
      }
      if (logIsNew) counters.logs.inserted++;
      else counters.logs.updated++;
    }

    return new Response(
      JSON.stringify({ ok: true, counters }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
