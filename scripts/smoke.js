#!/usr/bin/env node
'use strict';
// Phase 1: prove the Tavus API works before writing any UI.
// Usage: npm run smoke   (needs TAVUS_API_KEY, TAVUS_FACE_ID, TAVUS_PAL_ID in .env)
// Acceptance: paste the printed URL into a browser, a face appears and speaks.

require('dotenv').config({ quiet: true });
const { createConversation } = require('../tavus');

const HARDCODED_CONTEXT = [
  'You are a consular officer at the US Embassy in Dhaka conducting an F-1 student visa interview.',
  'You are behind glass with a queue behind this applicant. Be terse. Ask one question at a time.',
  'The applicant is Tanvir Ahmed, admitted to Arizona State University for an MS in Computer Science.',
  'The I-20 says $42,000 per year. His father, a garments factory supervisor, earns about 9 lakh BDT (~$7,500) per year.',
  'Open by asking how the family will pay $42,000 a year on that income. Do not coach. Never say you are an AI.',
].join(' ');

(async () => {
  try {
    const conv = await createConversation({
      conversationalContext: HARDCODED_CONTEXT,
      customGreeting: 'Next. Passport and I-20, please. Who is paying for this degree?',
      conversationName: 'f1-mock smoke test',
      callbackUrl: process.env.PUBLIC_URL ? `${process.env.PUBLIC_URL.replace(/\/$/, '')}/api/webhook` : undefined,
    });
    console.log('conversation_id : ' + conv.conversation_id);
    console.log('conversation_url: ' + conv.conversation_url);
    console.log('');
    console.log('Open the URL above in a browser. If no face joins, check in this order:');
    console.log('  1. TAVUS_API_KEY valid   2. TAVUS_FACE_ID / TAVUS_PAL_ID exist on your account');
    console.log('  3. body matches openapi.yaml   4. account has credit remaining');
  } catch (err) {
    console.error('SMOKE FAILED');
    console.error(err.message);
    if (err.body) console.error(JSON.stringify(err.body, null, 2));
    process.exit(1);
  }
})();
