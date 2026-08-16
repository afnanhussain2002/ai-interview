'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../scoring');

test('VISUAL_SCENE noise is stripped from user turns', () => {
  const t = [
    { role: 'assistant', content: 'Who is paying?' },
    { role: 'user', content: 'USER_SPEECH: My father, sir. VISUAL_SCENE: The image shows a close-up of a person\'s face.' },
    { role: 'system', content: 'ignored' },
    { role: 'user', content: 'VISUAL_SCENE: only visual' },
    { role: 'user', content: 'plain answer' },
  ];
  assert.deepEqual(s.cleanTranscript(t), [
    { role: 'assistant', content: 'Who is paying?' },
    { role: 'user', content: 'My father, sir.' },
    { role: 'user', content: 'plain answer' },
  ]);
});

test('fences and surrounding prose are stripped before JSON.parse', () => {
  assert.deepEqual(s.parseScore('```json\n{"overall":3}\n```').value, { overall: 3 });
  assert.deepEqual(s.parseScore('Here you go: {"overall":3} thanks').value, { overall: 3 });
  assert.equal(s.parseScore('not json').ok, false);
});

test('normalizeResult always yields six dimensions and a valid verdict', () => {
  const r = s.normalizeResult({ overall: 9, verdict: 'nope', dimensions: { funding_credibility: { score: 2, why: 'thin' } } });
  assert.equal(Object.keys(r.dimensions).length, 6);
  assert.equal(r.dimensions.funding_credibility.score, 2);
  assert.equal(r.dimensions.composure.score, 1);
  assert.equal(r.overall, 5);
  assert.equal(r.verdict, 'borderline');
  assert.deepEqual(r.fix_these, []);
});

test('scoring without ANTHROPIC_API_KEY is skipped, not thrown', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const r = await s.scoreInterview({ applicant: {}, flags: [], transcript: [] });
    assert.equal(r.skipped, true);
    assert.equal(r.rubricVersion, s.RUBRIC_VERSION);
  } finally {
    if (saved) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('output schema is structured-outputs compatible (additionalProperties false everywhere)', () => {
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      Object.values(node.properties || {}).forEach(walk);
    }
    if (node.items) walk(node.items);
  }
  walk(s.OUTPUT_SCHEMA);
});
