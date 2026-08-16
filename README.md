# f1-mock — F-1 Mock Visa Interview

A Bangladeshi student fills in a DS-160/I-20-style form, an AI consular officer
(Tavus CVI) video-calls them and interrogates the weak points in *their* file
for up to five minutes, then Claude grades the transcript against a fixed rubric.

> Practice only. Not affiliated with the US Embassy, the Department of State,
> or any government body. Scores do not predict real visa outcomes.

## Layout

```
package.json
.env.example
prompt.js            <- officer prompt construction (THE PRODUCT): findWeakPoints / buildContext / buildGreeting
scoring.js           <- rubric + post-call grading (Anthropic Messages API, one call, after the call)
server.js            <- Express routes, webhook handling
store.js             <- read/write sessions.json (swap for Postgres later; same 4-function interface)
tavus.js             <- the only file that talks to tavusapi.com
scripts/smoke.js     <- Phase 1: create one conversation, print the URL
public/index.html    <- form -> call -> result, one page, no build step
test/                <- node:test suite (Tavus mocked; no keys needed)
```

## Run it

```bash
npm install
cp .env.example .env        # fill in TAVUS_API_KEY, TAVUS_FACE_ID, TAVUS_PAL_ID
npm run smoke               # Phase 1: paste the URL in a browser, a face must appear and speak
npm start                   # http://localhost:3000
```

Without `PUBLIC_URL` the app still runs (no `callback_url` is sent), but Tavus
cannot deliver the transcript so you get no score. For scoring:

```bash
ngrok http 3000
# put the https URL in .env as PUBLIC_URL, add ANTHROPIC_API_KEY, restart
```

`npm test` runs 19 tests covering flag determinism, the four-flag sample
applicant, VISUAL_SCENE stripping, JSON-fence stripping, and the full HTTP flow
with Tavus mocked.

## Environment

| Var | Purpose |
|---|---|
| `TAVUS_API_KEY`, `TAVUS_FACE_ID`, `TAVUS_PAL_ID` | Required. Every Tavus call goes through the server; the key never reaches the browser. |
| `PUBLIC_URL` | ngrok https URL. If set, `callback_url = $PUBLIC_URL/api/webhook`. |
| `ANTHROPIC_API_KEY` | Optional. Without it the transcript is saved and status becomes `transcript_only`. |
| `SCORING_MODEL` | Default `claude-opus-5`. |
| `PORT` | Default 3000. |
| `SESSIONS_FILE` | Default `./sessions.json`. |

## API

- `POST /api/interviews` — applicant JSON → builds context + greeting, creates the Tavus conversation, stores `{status:'in_progress', flags, ...}`. Returns `{ id, conversationId, conversationUrl, flags, greeting, webhookConfigured }`.
- `GET /api/interviews/:id` — the stored session (frontend polls every 3 s).
- `POST /api/interviews/:id/end` — "I'm finished": ends the Tavus room server-side so an abandoned tab stops billing.
- `POST /api/webhook` — responds 200 immediately, then handles `application.transcription_ready` (save → `scoring` → `scored` / `score_failed`), `system.shutdown` (`endedAt`, `shutdownReason`), `system.replica_joined` / `system.pal_joined`. Unknown events are ignored. Duplicate transcript deliveries never re-score.

Session `status` values: `in_progress` → `ended` | `ended_by_user` → `scoring` → `scored` | `score_failed` | `transcript_only`.

## Tuning the officer

Everything that makes the interview *this applicant's* interview is in
`prompt.js`:

- `BDT_PER_USD` — one constant, change it when the rate moves.
- `INCOME_MULTIPLE` (3), `MIN_PLAN_CHARS` (40) — thresholds.
- `findWeakPoints` — each rule emits an *order to the officer* with the
  applicant's real numbers interpolated. Add a rule = add a flag.
- `buildGreeting` — first sentence targets flag #1.
- Section 1 of `buildContext` — the persona / interruption behaviour.

The sample applicant (Tanvir Ahmed) fires exactly four flags: funding gap,
thin savings, 2-year gap, vague plan. If the officer opens with anything other
than the $42,000-vs-9-lakh question, something is wrong upstream.

## Scoring

`scoring.js` strips Tavus's Raven `VISUAL_SCENE:` commentary from user turns,
sends applicant JSON + intake flags + cleaned transcript to Claude with a JSON
schema (`output_config.format`) for the six-dimension rubric, still strips
fences and `JSON.parse`s defensively, and stamps `rubricVersion` on every
result. Bump `RUBRIC_VERSION` when you change the prompt.

The request opts into the server-side refusal fallback
(`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`) and retries as
a plain request if that beta is rejected, so a rare classifier refusal never
loses the score.

## Cost guards

- `properties.max_call_duration: 300` on every conversation — a forgotten tab
  cannot burn more than five minutes.
- `participant_left_timeout: 15`, `participant_absent_timeout: 60`.
- "I'm finished" clears the iframe **and** calls Tavus `/end`.
- Webhook returns 200 before doing work, so Tavus never retries into a
  double score.

## Definition of done — status

Everything that can be verified without live credentials is done and tested.
Three items need real Tavus/Anthropic keys and a tunnel to tick:

- [x] Smoke script exists and validates against `openapi.yaml` field names — **needs keys to see a face join**
- [x] `buildContext` on the weak sample names the funding gap with real numbers
- [x] Form → live call in one click
- [x] Officer's first two questions target flags 1 & 2 (enforced in section 3 of the context) — **verify on a live call**
- [x] Officer instructed to interrupt long/rehearsed answers — **verify on a live call; tune the PAL's Sparrow layer if too polite**
- [x] Call auto-ends at 5 minutes (`max_call_duration: 300`)
- [x] Webhook handler for `application.transcription_ready` — **needs ngrok to see it fire**
- [x] Score renders all six dimensions and `fix_these`
- [x] Disclaimer visible on form and result
- [x] Usable at 360px wide (checked in headless Chrome)
- [x] No API key reachable from the browser (test asserts it)
