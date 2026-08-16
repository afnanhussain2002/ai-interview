'use strict';
// Single seam for every Tavus HTTP call. Nothing else in the app talks to
// tavusapi.com. Field names verified against https://docs.tavus.io/openapi.yaml
// (POST /v2/conversations): face_id, pal_id, conversational_context,
// custom_greeting, callback_url, conversation_name, properties.{...}.
// Older docs/blogs say replica_id / persona_id — if a request 400s, read the
// response body; it names the offending field.

const TAVUS_BASE = 'https://tavusapi.com/v2';

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in environment. Copy .env.example to .env and fill it in.`);
  return v;
}

/**
 * Create a Tavus CVI conversation.
 * @param {object} opts
 * @param {string} opts.conversationalContext  per-user prompt (the applicant briefing)
 * @param {string} opts.customGreeting          first line the officer speaks
 * @param {string} [opts.conversationName]      for your own logs
 * @param {string} [opts.callbackUrl]           where Tavus POSTs webhook events
 * @param {object} [opts.properties]            max_call_duration etc.
 * @returns {Promise<{conversation_id:string, conversation_url:string, status?:string}>}
 */
async function createConversation(opts) {
  const apiKey = requireEnv('TAVUS_API_KEY');
  const faceId = requireEnv('TAVUS_FACE_ID');
  const palId = requireEnv('TAVUS_PAL_ID');

  const body = {
    face_id: faceId,
    pal_id: palId,
    conversational_context: opts.conversationalContext,
    custom_greeting: opts.customGreeting,
    conversation_name: opts.conversationName || 'f1-mock',
    properties: {
      // Cost ceiling, not a UX choice. Avatar minutes dominate the bill.
      max_call_duration: 300,
      participant_left_timeout: 15,
      participant_absent_timeout: 60,
      enable_recording: false,
      ...(opts.properties || {}),
    },
  };
  if (opts.callbackUrl) body.callback_url = opts.callbackUrl;

  const res = await fetch(`${TAVUS_BASE}/conversations`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }

  if (!res.ok) {
    const err = new Error(`Tavus ${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  if (!json.conversation_url || !json.conversation_id) {
    throw new Error(`Tavus responded 2xx but without conversation_url/conversation_id: ${text.slice(0, 500)}`);
  }
  return json;
}

/** End a conversation early (used by the "I'm finished" button to stop the meter). */
async function endConversation(conversationId) {
  const apiKey = requireEnv('TAVUS_API_KEY');
  const res = await fetch(`${TAVUS_BASE}/conversations/${encodeURIComponent(conversationId)}/end`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey },
  });
  return res.ok;
}

module.exports = { createConversation, endConversation, TAVUS_BASE };
