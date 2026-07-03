# kettlebell-custom-api

Supabase backend for **KBC – Kettlebell Coach**: Postgres schema, Row Level Security, and TypeScript Edge Functions. This is the "API" half of the split from the original all-in-one `kb-custom` React Native project.

> **Architecture:** Supabase provides Postgres + Auth + PostgREST REST API. There is no separate web server. The only server-side code is two TypeScript Edge Functions (`ai-exercise`, `import`). The frontend (in `kettlebell-custom-frontend`) talks to Supabase directly via PostgREST for data and to the Edge Functions for the AI proxy and one-shot data import.

---

## Repository layout

```
kettlebell-custom-api/
  shared/types.ts                  # Canonical TypeScript model (source of truth)
  supabase/
    config.toml                    # Supabase project config
    migrations/
      0001_init_schema.sql         # Tables, indexes, constraints, auto-profile trigger
      0002_rls_policies.sql        # RLS + owner-only policies
    functions/
      ai-exercise/index.ts         # Perplexity proxy (key stays server-side)
      import/index.ts              # Ingests the legacy export payload, idempotent upsert
  .env.example
  package.json
  tsconfig.json
```

---

## One-time setup

### 1. Create a Supabase project

1. Go to <https://app.supabase.com> → **New project**.
2. Note the **Project URL**, **anon key**, and **service_role key** (Dashboard → *Project Settings → API*).
3. Install the Supabase CLI: `brew install supabase/tap/supabase` (macOS).

### 2. Link this repo to the project

```bash
cd kettlebell-custom-api
supabase link --project-ref <your-project-ref>
```

### 3. Apply the schema + RLS

```bash
supabase db push        # runs both migrations on the remote DB
```

### 4. Deploy the Edge Functions

```bash
supabase functions deploy ai-exercise
supabase functions deploy import
```

### 5. Set the Perplexity secret

> ⚠️ **Rotate the leaked key first.** The legacy app committed a live Perplexity key in plaintext. Go to <https://www.perplexity.ai/settings/api>, revoke it, and generate a new one. The new key lives only as an Edge Function secret.

```bash
supabase secrets set PERPLEXITY_API_KEY=pplx-...your-new-key...
```

---

## Data model summary

Every table carries an owner (`user_id` / `id` → `auth.users`) and is RLS-protected. All primary keys are `text` so existing client-generated IDs (including non-UUID ones like `default-kb-classic`) import without remapping.

| Table              | Owner column | Notes |
|--------------------|--------------|-------|
| `profiles`         | `id`         | 1:1 with `auth.users`, auto-created on signup |
| `settings`         | `user_id`    | `custom_block_defs` as jsonb; no API key stored |
| `exercises`        | `user_id`    | |
| `exercise_muscles` | (via parent) | `PK(exercise_id, muscle_group)` |
| `workout_templates`| `user_id`    | `ON DELETE CASCADE` removes subtree |
| `workout_blocks`   | (via parent) | `template_id` FK |
| `workout_items`    | (via parent) | `block_id` FK |
| `workout_logs`     | `user_id`    | soft-delete via `deleted_at` for sync |
| `item_logs`        | (via parent) | `log_id` FK |

---

## Edge Functions

### `ai-exercise` — Perplexity proxy

```
POST /functions/v1/ai-exercise
Authorization: Bearer <user JWT>
{ "exerciseName": "Kettlebell Snatch" }
```

Returns the sanitized exercise definition (`name`, `category`, `repMode`, `description`, `muscles[]`, `videoUrl`). The Perplexity key is read from the `PERPLEXITY_API_KEY` secret and never sent to the client.

### `import` — legacy data migration

```
POST /functions/v1/import
Authorization: Bearer <user JWT>
Body: KBCExportPayload  (see shared/types.ts)
```

Idempotently upserts the export payload into the caller's tables, returning per-collection `{ inserted, updated, skipped }` counters. Owner is taken from the JWT, not the body, so you cannot write into another user's data.

---

## Local development

```bash
supabase start          # local Supabase stack (Docker)
supabase db reset       # re-apply migrations locally
supabase functions serve ai-exercise --no-verify-jwt   # for quick local tests
```
