'use strict';
// scoring.js — rubric + post-call grading. One model call, after the call ends.
//
//   cleanTranscript(transcript) -> [{role, content}]   strips Raven VISUAL_SCENE noise
//   scoreInterview({applicant, flags, transcript})     -> result object
//
// Bump RUBRIC_VERSION whenever the prompt or rubric changes; old scores stop
// being comparable and every result is stamped so you can tell them apart.

const Anthropic = require('@anthropic-ai/sdk');

const RUBRIC_VERSION = '2026-08-16.1';
const SCORING_MODEL = process.env.SCORING_MODEL || 'claude-opus-5';
const MAX_TOKENS = 4096;

const DIMENSIONS = [
  ['funding_credibility', 'does the money story hold together and match the form?'],
  ['ties_to_bangladesh', 'concrete reasons to return: job, family, property'],
  ['program_clarity', 'do they know why this university and this program?'],
  ['consistency', 'do spoken answers contradict the form or each other?'],
  ['communication', 'clear, direct, minimal filler, not rehearsed'],
  ['composure', 'do they hold up when pushed?'],
];

// ---------------------------------------------------------------------------
// Transcript cleaning
// ---------------------------------------------------------------------------

/**
 * Tavus's Raven layer appends a visual description to user turns:
 *   "USER_SPEECH: ... VISUAL_SCENE: The image shows a close-up of a person's face..."
 * Keep only what was said. Also strips the USER_SPEECH: label itself.
 */
function cleanUtterance(content) {
  let text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const vi = text.indexOf('VISUAL_SCENE:');
  if (vi !== -1) text = text.slice(0, vi);
  text = text.replace(/^\s*USER_SPEECH:\s*/i, '');
  return text.trim();
}

function cleanTranscript(transcript) {
  if (!Array.isArray(transcript)) return [];
  return transcript
    .filter((t) => t && typeof t === 'object')
    .filter((t) => t.role === 'user' || t.role === 'assistant')
    .map((t) => ({ role: t.role, content: cleanUtterance(t.content) }))
    .filter((t) => t.content.length > 0);
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You grade mock F-1 visa interviews for Bangladeshi students. You receive the applicant's intake form, the pressure points the officer was told to attack, and the interview transcript ("assistant" = officer, "user" = applicant).

Score each dimension from 1 (fail) to 5 (strong). Be strict: a real Dhaka officer refuses most applicants with vague money stories. Cite what the applicant actually said — quote or closely paraphrase — never invent answers.

Rubric:
${DIMENSIONS.map(([k, d]) => `- ${k}: ${d}`).join('\n')}

overall: 1-5, weighted toward funding_credibility and ties_to_bangladesh.
verdict: likely_approved (overall >= 4 and no dimension below 3), likely_214b (overall <= 2 or funding/ties <= 2), otherwise borderline.
unresolved_flags: pressure points from the list that the applicant never satisfactorily addressed, in plain language.
fix_these: the questions where the applicant did worst. For each, "they_said" is what they actually said, "problem" is why it fails, and "better_answer" is a rewritten answer in the applicant's own voice that they could say next time. better_answer must be SPECIFIC to this file — name a real-sounding employer, a city, a taka amount, a relative, a year — never generic advice like "be confident" or "show ties". If the transcript is empty or the applicant said almost nothing, score everything 1 and say so.

Return only the JSON object. No markdown fence, no commentary before or after.`;

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['dimensions', 'overall', 'verdict', 'unresolved_flags', 'fix_these'],
  properties: {
    dimensions: {
      type: 'object',
      additionalProperties: false,
      required: DIMENSIONS.map(([k]) => k),
      properties: Object.fromEntries(
        DIMENSIONS.map(([k]) => [k, {
          type: 'object',
          additionalProperties: false,
          required: ['score', 'why'],
          properties: {
            score: { type: 'integer', enum: [1, 2, 3, 4, 5] },
            why: { type: 'string', description: 'one sentence citing what they said' },
          },
        }])
      ),
    },
    overall: { type: 'integer', enum: [1, 2, 3, 4, 5] },
    verdict: { type: 'string', enum: ['likely_approved', 'borderline', 'likely_214b'] },
    unresolved_flags: { type: 'array', items: { type: 'string' } },
    fix_these: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'they_said', 'problem', 'better_answer'],
        properties: {
          question: { type: 'string' },
          they_said: { type: 'string' },
          problem: { type: 'string' },
          better_answer: { type: 'string' },
        },
      },
    },
  },
};

function buildUserMessage({ applicant, flags, transcript }) {
  const lines = transcript.map((t) => `${t.role === 'assistant' ? 'OFFICER' : 'APPLICANT'}: ${t.content}`);
  return [
    '## Applicant intake form (JSON)',
    JSON.stringify(applicant, null, 2),
    '',
    '## Pressure points the officer was told to attack',
    (flags || []).map((f, i) => `${i + 1}. ${f}`).join('\n') || '(none)',
    '',
    `## Transcript (${transcript.length} turns)`,
    lines.join('\n') || '(empty — the applicant said nothing)',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function stripFences(text) {
  let t = String(text || '').trim();
  // ```json ... ``` or ``` ... ```
  const m = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (m) t = m[1].trim();
  // Anything before the first { or after the last }
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first > 0 || (last !== -1 && last < t.length - 1)) t = t.slice(first, last + 1);
  return t;
}

function parseScore(text) {
  const cleaned = stripFences(text);
  try {
    return { ok: true, value: JSON.parse(cleaned) };
  } catch (err) {
    return { ok: false, error: `Model output was not valid JSON: ${err.message}`, raw: String(text).slice(0, 2000) };
  }
}

/** Fill any missing dimension so the UI always has six rows. */
function normalizeResult(r) {
  const out = { dimensions: {}, overall: 0, verdict: 'borderline', unresolved_flags: [], fix_these: [] };
  const dims = (r && typeof r.dimensions === 'object' && r.dimensions) || {};
  for (const [k] of DIMENSIONS) {
    const d = dims[k] || {};
    out.dimensions[k] = {
      score: Number.isInteger(d.score) ? Math.min(5, Math.max(1, d.score)) : 1,
      why: String(d.why || 'not assessed'),
    };
  }
  out.overall = Number.isInteger(r?.overall) ? Math.min(5, Math.max(1, r.overall)) : Math.round(
    Object.values(out.dimensions).reduce((s, d) => s + d.score, 0) / DIMENSIONS.length
  );
  out.verdict = ['likely_approved', 'borderline', 'likely_214b'].includes(r?.verdict) ? r.verdict : 'borderline';
  out.unresolved_flags = Array.isArray(r?.unresolved_flags) ? r.unresolved_flags.map(String) : [];
  out.fix_these = Array.isArray(r?.fix_these)
    ? r.fix_these.map((f) => ({
        question: String(f?.question || ''),
        they_said: String(f?.they_said || ''),
        problem: String(f?.problem || ''),
        better_answer: String(f?.better_answer || ''),
      }))
    : [];
  return out;
}

// ---------------------------------------------------------------------------
// Model call
// ---------------------------------------------------------------------------

let client = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!client) client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 120_000 });
  return client;
}

async function callModel(userMessage) {
  const c = getClient();
  const base = {
    model: SCORING_MODEL,
    max_tokens: MAX_TOKENS,
    system: SYSTEM_PROMPT,
    output_config: { format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
    messages: [{ role: 'user', content: userMessage }],
  };

  // Preferred: server-side refusal fallback ("default" mode routes by refusal
  // category so we never maintain a model list). If the account/API rejects
  // the beta, fall back to a plain request rather than failing the score.
  try {
    return await c.beta.messages.create({
      ...base,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
  } catch (err) {
    if (err instanceof Anthropic.BadRequestError) {
      console.warn(`[scoring] fallback-enabled request rejected (${err.message.slice(0, 160)}); retrying plain`);
      return c.messages.create(base);
    }
    throw err;
  }
}

/**
 * Grade one interview.
 * @returns {Promise<object>} { rubricVersion, model, scoredAt, ...result } or { rubricVersion, error, raw? }
 */
async function scoreInterview({ applicant, flags, transcript }) {
  const cleaned = cleanTranscript(transcript);
  const meta = { rubricVersion: RUBRIC_VERSION, model: SCORING_MODEL, scoredAt: new Date().toISOString(), turns: cleaned.length };

  if (!getClient()) {
    return { ...meta, skipped: true, error: 'ANTHROPIC_API_KEY not set — transcript saved, scoring skipped.' };
  }

  const userMessage = buildUserMessage({ applicant, flags, transcript: cleaned });
  const response = await callModel(userMessage);

  if (response.stop_reason === 'refusal') {
    return { ...meta, error: 'Model declined to grade this transcript.', stop_details: response.stop_details || null };
  }
  const text = (response.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');

  const parsed = parseScore(text);
  if (!parsed.ok) {
    return { ...meta, error: parsed.error, raw: parsed.raw };
  }
  return {
    ...meta,
    servedBy: response.model,
    usage: response.usage ? { input: response.usage.input_tokens, output: response.usage.output_tokens } : undefined,
    ...normalizeResult(parsed.value),
  };
}

module.exports = {
  scoreInterview,
  cleanTranscript,
  cleanUtterance,
  stripFences,
  parseScore,
  normalizeResult,
  RUBRIC_VERSION,
  SCORING_MODEL,
  DIMENSIONS,
  OUTPUT_SCHEMA,
  SYSTEM_PROMPT,
};
