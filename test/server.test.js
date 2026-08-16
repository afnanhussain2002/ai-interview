'use strict';
// End-to-end over HTTP with Tavus mocked via global fetch and a temp sessions file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSIONS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'f1mock-')), 'sessions.json');
process.env.TAVUS_API_KEY = 'test-key';
process.env.TAVUS_FACE_ID = 'face_test';
process.env.TAVUS_PAL_ID = 'pal_test';
process.env.PUBLIC_URL = 'https://example.ngrok.app/';
delete process.env.ANTHROPIC_API_KEY;

const tavusCalls = [];
const realFetch = global.fetch;
global.fetch = async (url, init) => {
  if (String(url).startsWith('https://tavusapi.com/v2/conversations')) {
    tavusCalls.push({ url: String(url), init });
    if (String(url).endsWith('/end')) return new Response('', { status: 200 });
    const body = JSON.parse(init.body);
    if (!body.face_id || !body.pal_id) return new Response(JSON.stringify({ message: 'face_id required' }), { status: 400 });
    return new Response(JSON.stringify({
      conversation_id: 'c_' + Math.random().toString(36).slice(2, 8),
      conversation_url: 'https://tavus.daily.co/c_test',
      status: 'active',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, init);
};

const { app } = require('../server');
const { SAMPLE_APPLICANT } = require('../prompt');

let server, base;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise((resolve) => server.close(resolve)));

async function api(method, p, body) {
  const r = await realFetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json };
}

test('index.html is served with the disclaimer and iframe permissions', async () => {
  const r = await realFetch(base + '/');
  const html = await r.text();
  assert.equal(r.status, 200);
  assert.match(html, /Practice only\. Not affiliated with the US Embassy/);
  assert.match(html, /allow="camera; microphone; autoplay; display-capture; fullscreen"/);
  assert.doesNotMatch(html, /x-api-key|tavusapi.com|sk-ant-/i); // browser never talks to Tavus/Anthropic directly
});

test('POST /api/interviews validates input with a plain-language error', async () => {
  const r = await api('POST', '/api/interviews', { fullName: 'X' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Missing required field/);
});

let sessionId;
test('POST /api/interviews creates a session and sends the correct Tavus body', async () => {
  const r = await api('POST', '/api/interviews', SAMPLE_APPLICANT);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(r.body.conversationId);
  assert.equal(r.body.conversationUrl, 'https://tavus.daily.co/c_test');
  assert.equal(r.body.flags.length, 4);
  assert.equal(r.body.webhookConfigured, true);
  sessionId = r.body.id;

  const call = tavusCalls[tavusCalls.length - 1];
  assert.equal(call.init.headers['x-api-key'], 'test-key');
  const body = JSON.parse(call.init.body);
  assert.equal(body.face_id, 'face_test');
  assert.equal(body.pal_id, 'pal_test');
  assert.equal(body.callback_url, 'https://example.ngrok.app/api/webhook');
  assert.deepEqual(body.properties, { max_call_duration: 300, participant_left_timeout: 15, participant_absent_timeout: 60, enable_recording: false });
  assert.match(body.conversational_context, /FUNDING GAP/);
  assert.match(body.custom_greeting, /\$42,000/);
  assert.equal(body.replica_id, undefined);
  assert.equal(body.persona_id, undefined);
});

test('GET /api/interviews/:id returns the stored session', async () => {
  const r = await api('GET', `/api/interviews/${sessionId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'in_progress');
  assert.equal(r.body.applicant.fullName, 'Tanvir Ahmed');
  assert.equal(r.body.rawEvents, undefined);
  const miss = await api('GET', '/api/interviews/nope');
  assert.equal(miss.status, 404);
});

test('webhook responds 200 immediately and processes events async', async () => {
  const joined = await api('POST', '/api/webhook', { event_type: 'system.replica_joined', conversation_id: sessionId, properties: {} });
  assert.equal(joined.status, 200);

  const unknown = await api('POST', '/api/webhook', { event_type: 'application.recording_ready', conversation_id: 'ghost', properties: {} });
  assert.equal(unknown.status, 200);

  const t = await api('POST', '/api/webhook', {
    event_type: 'application.transcription_ready',
    conversation_id: sessionId,
    properties: { transcript: [
      { role: 'assistant', content: 'Who is paying?' },
      { role: 'user', content: 'USER_SPEECH: My father. VISUAL_SCENE: a person at a desk.' },
    ] },
  });
  assert.equal(t.status, 200);

  await new Promise((r) => setTimeout(r, 200));
  const s = await api('GET', `/api/interviews/${sessionId}`);
  assert.equal(s.body.transcript.length, 2);
  // No ANTHROPIC_API_KEY -> transcript kept, scoring skipped, no crash
  assert.equal(s.body.status, 'transcript_only');
  assert.match(s.body.scoreError, /ANTHROPIC_API_KEY/);
  assert.ok(s.body.officerJoinedAt);

  const shut = await api('POST', '/api/webhook', { event_type: 'system.shutdown', conversation_id: sessionId, properties: { shutdown_reason: 'max_call_duration' } });
  assert.equal(shut.status, 200);
  await new Promise((r) => setTimeout(r, 100));
  const s2 = await api('GET', `/api/interviews/${sessionId}`);
  assert.equal(s2.body.shutdownReason, 'max_call_duration');
  assert.ok(s2.body.endedAt);
  assert.equal(s2.body.status, 'transcript_only'); // shutdown does not clobber a scored/transcript state
});

test('POST /api/interviews/:id/end calls Tavus end and marks the session', async () => {
  const r0 = await api('POST', '/api/interviews', SAMPLE_APPLICANT);
  const id = r0.body.id;
  const r = await api('POST', `/api/interviews/${id}/end`);
  assert.equal(r.status, 200);
  assert.equal(r.body.tavusEnded, true);
  const s = await api('GET', `/api/interviews/${id}`);
  assert.equal(s.body.status, 'ended_by_user');
  assert.ok(tavusCalls.some((c) => c.url.endsWith(`/conversations/${id}/end`)));
});

test('sessions.json is persisted to disk', () => {
  const raw = JSON.parse(fs.readFileSync(process.env.SESSIONS_FILE, 'utf8'));
  assert.ok(raw[sessionId]);
  assert.equal(raw[sessionId].transcript.length, 2);
});
