// ─────────────────────────────────────────────────────────────────────────────
// ai-chat Edge Function
//
// Server-side proxy for Perplexity's chat-completions API, used by the AI
// Coach chatbot (Profile screen). Keeps the PERPLEXITY_API_KEY out of the
// client. Mirrors the ai-exercise function's structure (CORS, JWT verify,
// fence-stripping JSON parser) but passes a multi-turn conversation + a
// compressed app-context payload, and returns a structured response that may
// include a generated workout template, new exercises, and new block types.
//
// Invoked by the frontend as:
//   POST /functions/v1/ai-chat
//   Authorization: Bearer <user JWT>
//   {
//     "messages": [{ "role": "user"|"assistant", "content": "..." }],
//     "context":  { profile, exercises, templates, recentLogs, blockDefs }
//   }
//
// Cost: uses the `sonar` model ($1/$1 per 1M tokens). Compressed context is
// ~1.5k tokens, history capped at 10 turns by the client. ~$0.002/turn.
// ─────────────────────────────────────────────────────────────────────────────

const VALID_BLOCK_TYPES = ['starter', 'emom', 'finisher', 'mobility', 'stretching', 'juarez'] as const;
const VALID_REP_MODES = ['bilateral', 'unilateral', 'unilateral-fr'] as const;
const VALID_CATEGORIES = ['strength', 'cardio', 'flexibility', 'balance'] as const;
const VALID_MUSCLES = [
  'chest', 'back', 'shoulders', 'biceps', 'triceps', 'forearms',
  'core', 'glutes', 'quads', 'hamstrings', 'calves',
  'traps', 'lats', 'hip_flexors', 'neck', 'full_body',
] as const;

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatContext {
  profile?: { name?: string; weightKg?: number; heightCm?: number; birthYear?: number; goals?: string[] };
  exercises?: { name: string; repMode: string; category: string; primaryMuscles: string[] }[];
  templates?: { name: string; summary: string }[];
  recentLogs?: { name: string; date: string; durationMin: number; highlights: string }[];
  blockDefs?: { label: string; baseType: string }[];
}

interface AIChatResponse {
  reply: string;
  template?: any;
  exercises?: any[];
  customBlockDefs?: any[];
}

const SYSTEM_PROMPT = `You are KBC Coach — an expert kettlebell programming assistant integrated into a workout app. The user has a kettlebell (or a few bell weights) and wants personalized workout templates.

Your job: converse naturally, then when the user asks for a workout (or you decide one fits), return a structured response. You can also create new exercises and custom block types when needed.

Respond with ONLY a valid JSON object — no markdown, no code fences, no prose outside the JSON. Schema:
{
  "reply": "your conversational response — friendly, concise, 1-4 sentences",
  "template": {                 // OPTIONAL — only include when proposing a workout
    "name": "short workout name",
    "blocks": [
      {
        "type": "starter" | "emom" | "finisher" | "mobility" | "stretching" | "juarez",
        "items": [
          {
            "exerciseName": "Two-Hand Swing",   // use existing exercise names from context when possible
            "repMode": "bilateral" | "unilateral" | "unilateral-fr",
            "reps": 10,
            "sets": 3,            // optional — omit for single-set/emom/juarez work
            "weight": 24,         // kg — use a weight consistent with the user's bells; 0 for bodyweight
            "restTime": 60,       // seconds of rest after this item
            "durationSeconds": 30 // optional — for time-based work instead of reps
          }
        ],
        "emomMinutes": 20,        // ONLY when type is "emom" — total EMOM minutes
        "juarezStartingReps": 10, // ONLY when type is "juarez" — starting rep count (determines total rounds)
        "juarezSuperset": false,  // ONLY when type is "juarez" — true = 2 exercises alternate per round
        "customLabel": "Warm-up", // OPTIONAL — override the block's display label
        "customColor": "#60A5FA"  // OPTIONAL — hex color for the block
      }
    ],
    "alarmMinutes": 10            // OPTIONAL — alarm fires this many min after start
  },
  "exercises": [                  // OPTIONAL — new exercises to add to the library
    {
      "name": "Kettlebell Clean",
      "category": "strength" | "cardio" | "flexibility" | "balance",
      "repMode": "bilateral" | "unilateral" | "unilateral-fr",
      "description": "1-2 sentence description",
      "muscles": [{ "group": "glutes", "isPrimary": true }]
    }
  ],
  "customBlockDefs": [            // OPTIONAL — new block types to make available in the editor
    { "label": "Complex", "color": "#A78BFA", "baseType": "standard" | "emom" | "juarez" }
  ]
}

Rules:
- Do NOT generate "id", "createdAt", or "updatedAt" fields anywhere — the app assigns those.
- repMode: bilateral = both hands together; unilateral = left/right separately; unilateral-fr = front/rear.
- Valid muscle groups: ${VALID_MUSCLES.join(', ')}.
- Prefer exercises already in the user's library (listed in context). Only invent new ones when necessary and add them to "exercises".
- Keep workouts realistic: 3-6 blocks, each with sensible reps/weight/rest for the user's goals and bell weight.
- For EMOM blocks, set type "emom", include emomMinutes, and list the exercise(s) that cycle each minute.
- For Juarez Valley blocks: set type "juarez", include juarezStartingReps (e.g. 10 or 20) and juarezSuperset (true for 2 exercises). List 1 or 2 exercises only. Do NOT set reps on items — the app computes them automatically from the pyramid sequence (20→1, 19→2, 18→3...). Set restTime on each item for the rest between rounds.
- "reply" is always required, even when you also return a template. Explain what you built and why.
- If the user isn't asking for a workout, just reply conversationally (no template/exercises keys).`;

function sanitizeTemplate(raw: any): any | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const blocks = Array.isArray(raw.blocks) ? raw.blocks.map((b: any) => {
    const type = VALID_BLOCK_TYPES.includes(b?.type) ? b.type : 'starter';
    const items = Array.isArray(b.items) ? b.items.map((it: any) => ({
      exerciseName: String(it?.exerciseName ?? 'Exercise').trim(),
      repMode: VALID_REP_MODES.includes(it?.repMode) ? it.repMode : 'bilateral',
      reps: Math.max(0, Math.round(Number(it?.reps) || 0)),
      sets: it?.sets != null ? Math.max(1, Math.round(Number(it.sets))) : undefined,
      weight: Math.max(0, Number(it?.weight) || 0),
      restTime: Math.max(0, Math.round(Number(it?.restTime) || 0)),
      durationSeconds: it?.durationSeconds != null ? Math.max(0, Math.round(Number(it.durationSeconds))) : undefined,
    })) : [];
    return {
      type,
      items,
      emomMinutes: type === 'emom' && b?.emomMinutes != null ? Math.max(1, Math.round(Number(b.emomMinutes))) : undefined,
      juarezStartingReps: type === 'juarez' && b?.juarezStartingReps != null ? Math.max(2, Math.round(Number(b.juarezStartingReps))) : undefined,
      juarezSuperset: type === 'juarez' ? !!b?.juarezSuperset : undefined,
      customLabel: typeof b?.customLabel === 'string' ? b.customLabel : undefined,
      customColor: typeof b?.customColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.customColor) ? b.customColor : undefined,
    };
  }) : [];
  return {
    name: String(raw?.name ?? 'AI Workout').trim() || 'AI Workout',
    blocks,
    alarmMinutes: raw?.alarmMinutes != null ? Math.max(0, Math.round(Number(raw.alarmMinutes))) : undefined,
  };
}

function sanitizeExercises(raw: any): any[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.map((e: any) => {
    const muscles = (Array.isArray(e?.muscles) ? e.muscles : [])
      .filter((m: any) => VALID_MUSCLES.includes(m?.group))
      .slice(0, 8);
    return {
      name: String(e?.name ?? '').trim(),
      category: VALID_CATEGORIES.includes(e?.category) ? e.category : 'strength',
      repMode: VALID_REP_MODES.includes(e?.repMode) ? e.repMode : 'bilateral',
      description: String(e?.description ?? '').trim(),
      muscles,
    };
  }).filter((e) => e.name);
  return out.length ? out : undefined;
}

function sanitizeBlockDefs(raw: any): any[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.map((d: any) => ({
    label: String(d?.label ?? '').trim() || 'Custom',
    color: typeof d?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(d.color) ? d.color : '#FF6B35',
    baseType: d?.baseType === 'emom' ? 'emom' : d?.baseType === 'juarez' ? 'juarez' : 'standard',
  }));
  return out.length ? out : undefined;
}

function sanitize(raw: any): AIChatResponse {
  return {
    reply: String(raw?.reply ?? '').trim() || "I'm here — tell me what kind of workout you're after.",
    template: sanitizeTemplate(raw?.template),
    exercises: sanitizeExercises(raw?.exercises),
    customBlockDefs: sanitizeBlockDefs(raw?.customBlockDefs),
  };
}

/**
 * Graceful fallback: if the AI didn't return valid JSON (common on
 * conversational follow-ups where it just replies in prose), treat the raw
 * content as a plain-text reply rather than erroring. The user still gets a
 * useful response; only structured artifacts (template/exercises) are skipped.
 */
function sanitizePlainText(content: string): AIChatResponse {
  return { reply: content.trim() || 'Sorry, I had trouble responding. Try again.' };
}

function buildContextBlock(ctx: ChatContext | undefined): string {
  if (!ctx) return 'No user context available.';
  const lines: string[] = [];
  if (ctx.profile) {
    const p = ctx.profile;
    const bits = [`Name: ${p.name || 'unknown'}`];
    if (p.weightKg) bits.push(`weight ${p.weightKg}kg`);
    if (p.heightCm) bits.push(`height ${p.heightCm}cm`);
    if (p.birthYear) bits.push(`born ${p.birthYear}`);
    lines.push(`USER: ${bits.join(', ')}. Goals: ${(p.goals && p.goals.length) ? p.goals.join('; ') : 'none specified'}.`);
  }
  if (ctx.exercises && ctx.exercises.length) {
    lines.push(`EXERCISE LIBRARY (${ctx.exercises.length}): ${ctx.exercises.map((e) => `${e.name} [${e.repMode}/${e.category}${e.primaryMuscles.length ? '/' + e.primaryMuscles.join('+') : ''}]`).join('; ')}`);
  }
  if (ctx.templates && ctx.templates.length) {
    lines.push(`EXISTING WORKOUTS:\n${ctx.templates.map((t) => `  - ${t.name}: ${t.summary}`).join('\n')}`);
  }
  if (ctx.recentLogs && ctx.recentLogs.length) {
    lines.push(`RECENT SESSIONS:\n${ctx.recentLogs.map((l) => `  - ${l.name} on ${l.date} (${l.durationMin}min): ${l.highlights}`).join('\n')}`);
  }
  if (ctx.blockDefs && ctx.blockDefs.length) {
    lines.push(`AVAILABLE BLOCK TYPES: ${ctx.blockDefs.map((b) => `${b.label} (${b.baseType})`).join(', ')}`);
  }
  return lines.join('\n');
}

async function callPerplexity(
  messages: ChatMessage[],
  context: ChatContext | undefined,
  apiKey: string,
): Promise<AIChatResponse> {
  const contextBlock = buildContextBlock(context);
  const fullMessages: { role: string; content: string }[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'system', content: `USER APP CONTEXT (use this to personalize — do not echo it back verbatim):\n${contextBlock}` },
    ...messages.slice(-10), // last 10 turns max
  ];

  const response = await fetch('https://api.perplexity.ai/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'sonar',
      messages: fullMessages,
      temperature: 0.4,
      max_tokens: 1200,
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Perplexity API error ${response.status}: ${body}`);
  }

  const data = await response.json();
  const content: string = data?.choices?.[0]?.message?.content ?? '';

  // Strip markdown code fences if present
  const jsonStr = content
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  // Try strict JSON, then extract the first {...} object, then fall back to
  // treating the whole response as a plain-text reply. The fallback handles
  // conversational turns where the AI replies in prose instead of JSON — that
  // previously caused a ⚠️ "Could not parse AI response as JSON" error.
  let parsed: any;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    const match = jsonStr.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        return sanitizePlainText(content);
      }
    } else {
      return sanitizePlainText(content);
    }
  }
  return sanitize(parsed);
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const apiKey = Deno.env.get('PERPLEXITY_API_KEY');
    if (!apiKey) {
      return new Response(JSON.stringify({ error: 'Server missing PERPLEXITY_API_KEY secret.' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = await req.json();
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    if (messages.length === 0) {
      return new Response(JSON.stringify({ error: 'messages array is required.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const context: ChatContext | undefined = body?.context;

    const result = await callPerplexity(messages as ChatMessage[], context, apiKey);
    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
