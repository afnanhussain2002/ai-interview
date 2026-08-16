'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const p = require('../prompt');

test('sample applicant triggers exactly four flags, funding gap first with real numbers', () => {
  const flags = p.findWeakPoints(p.SAMPLE_APPLICANT);
  assert.equal(flags.length, 4);
  assert.match(flags[0], /^FUNDING GAP/);
  assert.match(flags[0], /\$42,000/);
  assert.match(flags[0], /9 lakh BDT/);
  assert.match(flags[1], /^THIN SAVINGS/);
  assert.match(flags[2], /^GAP OF 2 YEARS/);
  assert.match(flags[3], /^VAGUE PLAN/);
});

test('flags are deterministic', () => {
  const a = p.findWeakPoints(p.SAMPLE_APPLICANT);
  const b = p.findWeakPoints(p.SAMPLE_APPLICANT);
  assert.deepEqual(a, b);
});

test('greeting targets the top flag', () => {
  const g = p.buildGreeting(p.SAMPLE_APPLICANT);
  assert.match(g, /\$42,000/);
  assert.match(g, /9 lakh/);
  assert.doesNotMatch(g, /why this university/i);
});

test('context has four sections in order and names the gap', () => {
  const c = p.buildContext(p.SAMPLE_APPLICANT);
  const i1 = c.indexOf('=== 1.'), i2 = c.indexOf('=== 2.'), i3 = c.indexOf('=== 3.'), i4 = c.indexOf('=== 4.');
  assert.ok(i1 >= 0 && i1 < i2 && i2 < i3 && i3 < i4);
  assert.match(c, /214\(b\)/);
  assert.match(c, /FUNDING GAP/);
  assert.match(c, /Never break character/);
  assert.match(c, /Never mention that you are an AI/);
});

test('clean file falls back to depth probe', () => {
  const clean = {
    ...p.SAMPLE_APPLICANT,
    sponsorIncomeLakh: 60, bankBalanceLakh: 80, gapYears: 0,
    postGradPlan: 'Return to Dhaka as a machine learning engineer at Pathao, expected salary 1.5 lakh BDT per month.',
  };
  const flags = p.findWeakPoints(clean);
  assert.equal(flags.length, 1);
  assert.match(flags[0], /^NO OBVIOUS WEAKNESS/);
  assert.match(p.buildGreeting(clean), /Why Arizona State University/);
});

test('land sale, loan, relatives, refusals, low cgpa all fire', () => {
  const bad = {
    ...p.SAMPLE_APPLICANT, fundingSource: 'land_sale', relativesInUsa: 'yes', relativesDetail: 'uncle in Queens', previousRefusals: 1, cgpa: 2.8,
  };
  const flags = p.findWeakPoints(bad).join('\n');
  assert.match(flags, /LAND SALE/);
  assert.match(flags, /RELATIVES IN THE US \(uncle in Queens\)/);
  assert.match(flags, /PREVIOUS REFUSAL: 1/);
  assert.match(flags, /LOW CGPA: 2.8/);
  const loan = p.findWeakPoints({ ...bad, fundingSource: 'loan' }).join('\n');
  assert.match(loan, /LOAN\./);
  assert.doesNotMatch(loan, /LAND SALE/);
});

test('string form input is normalised', () => {
  const a = p.normalizeApplicant({ i20Amount: '42,000', sponsorIncomeLakh: '9', relativesInUsa: 'on', cgpa: '' });
  assert.equal(a.i20Amount, 42000);
  assert.equal(a.sponsorIncomeLakh, 9);
  assert.equal(a.relativesInUsa, true);
  assert.ok(Number.isNaN(a.cgpa));
});
