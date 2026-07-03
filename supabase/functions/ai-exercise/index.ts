// ─────────────────────────────────────────────────────────────────────────────
// ai-exercise Edge Function
//
// Server-side proxy for Perplexity's chat-completions API.
// Keeps the PERPLEXITY_API_KEY out of the client app. Verbatim port of the
// legacy src/services/perplexity.ts prompt + sanitize logic.
//
// Invoked by the frontend as:
//   POST /functions/v1/ai-exercise  { "exerciseName": "..." }
//   Authorization: Bearer <user JWT>
// ─────────────────────────────────────────────────────────────────────────────

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const VALID_CATEGORIES = ['strength', 'cardio', 'flexibility', 'balance'] as const;
const VALID_REP_MODES = ['bilateral', 'unilateral', 'unilateral-fr'] as const;
const VALID_MUSCLES = [
  'chest', 'back', 'shoulders', 'biceps', 'triceps', 'forearms',
  'core', 'glutes', 'quads', 'hamstrings', 'calves',
  'traps', 'lats', 'hip_flexors', 'neck', 'full_body',
] as const;

interface AIExerciseResult {
  name: string;
  category: string;
  repMode: string;
  description: string;
  muscles: { group: string; isPrimary: boolean }[];
  videoUrl?: string;
}

const SYSTEM_PROMPT = `You are a fitness and anatomy expert. When given an exercise name, return ONLY a valid JSON object — no markdown, no extra text, just the JSON.
Schema:
{
  "name": "properly capitalized exercise name",
  "category": "strength" | "cardio" | "flexibility" | "balance",
  "repMode": "bilateral" | "unilateral" | "unilateral-fr",
  "description": "1-2 sentence description of the exercise",
  "muscles": [
    { "group": "<muscle_group>", "isPrimary": true },
    { "group": "<muscle_group>", "isPrimary": false }
  ],
  "videoUrl": "https://www.youtube.com/watch?v=VIDEO_ID"
}
Valid muscle groups: chest, back, shoulders, biceps, triceps, forearms, core, glutes, quads, hamstrings, calves, traps, lats, hip_flexors, neck, full_body
repMode rules: bilateral = both sides simultaneously; unilateral = left/right separately; unilateral-fr = front/rear alternating (e.g. split stance or front/back asymmetry)
List 2-5 muscles total (at least 1 primary).
category rules: strength = resistance/weight training; cardio = aerobic/conditioning; flexibility = stretching/mobility; balance = stability/coordination
videoUrl rules: CRITICAL — you MUST provide a real YouTube video URL for a tutorial of this exercise. Only use videos from these trusted fitness channels whose videos always allow iframe embedding: AthleanX (Jeff Cavaliere), Jeff Nippard, Alan Thrall, Squat University, Scott Herman Fitness, Calisthenicmovement, Brendan Meyers, Mind Pump TV, Renaissance Periodization, Starting Strength. Verify the video ID is real and the video explicitly allows embedding. Never return a URL if you are not certain it allows embedding.`;

function sanitize(raw: any): AIExerciseResult {
  const category = VALID_CATEGORIES.includes(raw?.category) ? raw.category : 'strength';
  const repMode = VALID_REP_MODES.includes(raw?.repMode) ? raw.repMode : 'bilateral';
  const muscles = (Array.isArray(raw?.muscles) ? raw.muscles : [])
    .filter((m: any) => VALID_MUSCLES.includes(m?.group))
    .slice(0, 8);
  const videoUrl =
    typeof raw?.videoUrl === 'string' && raw.videoUrl.includes('youtube') ? raw.videoUrl : undefined;
  return {
    name: String(raw?.name ?? '').trim(),
    category,
    repMode,
    description: String(raw?.description ?? '').trim(),
    muscles,
    videoUrl,
  };
}

async function callPerplexity(exerciseName: string, apiKey: string): Promise<AIExerciseResult> {
  const response = await fetch('https://api.perplexity.ai/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'sonar',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `Exercise name: "${exerciseName}"` },
      ],
      temperature: 0.2,
      max_tokens: 600,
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

  let parsed: any;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    const match = jsonStr.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('Could not parse AI response as JSON');
    parsed = JSON.parse(match[0]);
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

    const { exerciseName } = await req.json();
    if (!exerciseName || typeof exerciseName !== 'string') {
      return new Response(JSON.stringify({ error: 'exerciseName is required.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const result = await callPerplexity(exerciseName, apiKey);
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
