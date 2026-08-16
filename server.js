'use strict';
// server.js — routes, Tavus calls, webhook handling.
require('dotenv').config({ quiet: true });

const path = require('path');
const express = require('express');

const store = require('./store');
const tavus = require('./tavus');
const { findWeakPoints, buildContext, buildGreeting, normalizeApplicant } = require('./prompt');
const { scoreInterview } = require('./scoring');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/$/, '');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowIso() { return new Date().toISOString(); }

/** Public view of a session — never leaks the raw Tavus payloads. */
function publicSession(s) {
  if (!s) return null;
  const { rawEvents, ...rest } = s;
  return rest;
}

const REQUIRED_FIELDS = ['fullName', 'university', 'program', 'i20Amount', 'sponsorIncomeLakh'];

function validateApplicant(body) {
  if (!body || typeof body !== 'object') return 'Request body must be JSON.';
  const missing = REQUIRED_FIELDS.filter((k) => body[k] === undefined || body[k] === null || String(body[k]).trim() === '');
  if (missing.length) return `Missing required field(s): ${missing.join(', ')}.`;
  if (!(Number(body.i20Amount) > 0)) return 'i20Amount must be a positive number (USD per year).';
  return null;
}

// ---------------------------------------------------------------------------
// POST /api/interviews — build the briefing, create the Tavus call
// ---------------------------------------------------------------------------

app.post('/api/interviews', async (req, res) => {
  const problem = validateApplicant(req.body);
  if (problem) return res.status(400).json({ error: problem });

  const applicant = normalizeApplicant(req.body);
  const flags = findWeakPoints(applicant);
  const context = buildContext(applicant);
  const greeting = buildGreeting(applicant);

  let conv;
  try {
    conv = await tavus.createConversation({
      conversationalContext: context,
      customGreeting: greeting,
      conversationName: `f1-mock ${applicant.fullName}`,
      callbackUrl: PUBLIC_URL ? `${PUBLIC_URL}/api/webhook` : undefined,
      properties: {
        max_call_duration: 300,
        participant_left_timeout: 15,
        participant_absent_timeout: 60,
        enable_recording: false,
      },
    });
  } catch (err) {
    console.error('[interviews] Tavus create failed:', err.message);
    const hint = err.status === 401 ? 'TAVUS_API_KEY is invalid or missing.'
      : err.status === 400 ? 'Tavus rejected the request body — check TAVUS_FACE_ID / TAVUS_PAL_ID and the field names in the response below.'
      : err.status === 402 || err.status === 403 ? 'Tavus account has no credit or no access to this face/PAL.'
      : /Missing TAVUS_/.test(err.message) ? err.message
      : 'Could not reach Tavus.';
    return res.status(502).json({ error: `Could not start the interview. ${hint}`, detail: err.body || err.message });
  }

  const session = {
    id: conv.conversation_id,
    conversationId: conv.conversation_id,
    conversationUrl: conv.conversation_url,
    status: 'in_progress',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    applicant,
    flags,
    greeting,
    context,
    callbackUrl: PUBLIC_URL ? `${PUBLIC_URL}/api/webhook` : null,
    transcript: null,
    score: null,
    endedAt: null,
    shutdownReason: null,
    rawEvents: [],
  };
  await store.put(session.id, session);

  res.status(201).json({
    id: session.id,
    conversationId: conv.conversation_id,
    conversationUrl: conv.conversation_url,
    flags,
    greeting,
    webhookConfigured: Boolean(PUBLIC_URL),
  });
});

// ---------------------------------------------------------------------------
// GET /api/interviews/:id — the frontend polls this
// ---------------------------------------------------------------------------

app.get('/api/interviews/:id', (req, res) => {
  const s = store.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'No interview with that id.' });
  res.json(publicSession(s));
});

// ---------------------------------------------------------------------------
// POST /api/interviews/:id/end — "I'm finished": stop the meter server-side
// ---------------------------------------------------------------------------

app.post('/api/interviews/:id/end', async (req, res) => {
  const s = store.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'No interview with that id.' });
  let ended = false;
  try { ended = await tavus.endConversation(s.conversationId); } catch (err) { console.warn('[end]', err.message); }
  if (s.status === 'in_progress') {
    await store.update(s.id, { status: 'ended_by_user', endedAt: s.endedAt || nowIso() });
  }
  res.json({ ok: true, tavusEnded: ended });
});

// ---------------------------------------------------------------------------
// POST /api/webhook — respond 200 immediately, then do the work
// ---------------------------------------------------------------------------

app.post('/api/webhook', (req, res) => {
  res.status(200).json({ ok: true }); // Tavus retries slow responses -> duplicate scoring
  const event = req.body || {};
  setImmediate(() => handleWebhook(event).catch((err) => console.error('[webhook] unhandled:', err)));
});

async function handleWebhook(event) {
  const type = event.event_type;
  const id = event.conversation_id;
  if (!type || !id) return;

  const session = store.get(id);
  if (!session) {
    console.warn(`[webhook] ${type} for unknown conversation ${id} — ignoring`);
    return;
  }
  const props = event.properties || {};
  const rawEvents = [...(session.rawEvents || []), { type, at: nowIso() }].slice(-50);

  switch (type) {
    case 'system.replica_joined':
    case 'system.pal_joined': {
      await store.update(id, { officerJoinedAt: session.officerJoinedAt || nowIso(), rawEvents });
      break;
    }
    case 'system.shutdown': {
      await store.update(id, {
        endedAt: nowIso(),
        shutdownReason: props.shutdown_reason || null,
        // Only in_progress -> ended. Never regress a session that already has a transcript/score.
        status: session.status === 'in_progress' ? 'ended' : session.status,
        rawEvents,
      });
      break;
    }
    case 'application.transcription_ready': {
      // Idempotency: Tavus may deliver twice. Never grade a session twice.
      if (['scoring', 'scored'].includes(session.status) && session.transcript) {
        console.log(`[webhook] transcript already handled for ${id} (status=${session.status})`);
        return;
      }
      const transcript = Array.isArray(props.transcript) ? props.transcript : [];
      await store.update(id, { transcript, status: 'scoring', transcriptReceivedAt: nowIso(), rawEvents });
      try {
        const score = await scoreInterview({ applicant: session.applicant, flags: session.flags, transcript });
        if (score.error && !score.skipped) {
          await store.update(id, { status: 'score_failed', score, scoreError: score.error });
        } else if (score.skipped) {
          await store.update(id, { status: 'transcript_only', score: null, scoreError: score.error });
        } else {
          await store.update(id, { status: 'scored', score, scoreError: null });
        }
      } catch (err) {
        console.error(`[webhook] scoring failed for ${id}:`, err.message);
        await store.update(id, { status: 'score_failed', scoreError: err.message });
      }
      break;
    }
    default:
      // application.recording_ready, perception events, etc. — ignore silently.
      await store.update(id, { rawEvents });
  }
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    tavusConfigured: Boolean(process.env.TAVUS_API_KEY && process.env.TAVUS_FACE_ID && process.env.TAVUS_PAL_ID),
    scoringConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
    webhookUrl: PUBLIC_URL ? `${PUBLIC_URL}/api/webhook` : null,
  });
});

app.use((err, _req, res, _next) => {
  console.error('[server]', err);
  res.status(500).json({ error: 'Server error. Check the terminal running `npm start` for the stack trace.' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`f1-mock listening on http://localhost:${PORT}`);
    if (!process.env.TAVUS_API_KEY) console.warn('  ! TAVUS_API_KEY not set — POST /api/interviews will fail until it is.');
    if (!PUBLIC_URL) console.warn('  ! PUBLIC_URL not set — no callback_url; transcripts/scores will not arrive. Fine for a first local test.');
    if (!process.env.ANTHROPIC_API_KEY) console.warn('  ! ANTHROPIC_API_KEY not set — you will get the raw transcript but no score.');
  });
}

module.exports = { app, handleWebhook };
