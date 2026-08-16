'use strict';
// prompt.js — officer prompt construction. THE PRODUCT.
//
// findWeakPoints(applicant) -> string[]   deterministic pressure points
// buildContext(applicant)   -> string     goes into Tavus conversational_context
// buildGreeting(applicant)  -> string     goes into Tavus custom_greeting
//
// Weak points are computed in code, never by a model, so the same file always
// produces the same interview and the prompt can be debugged.

// ---------------------------------------------------------------------------
// Constants — tune here, nowhere else.
// ---------------------------------------------------------------------------

/** BDT per USD. Update when the rate moves; everything downstream re-derives. */
const BDT_PER_USD = 122;
const BDT_PER_LAKH = 100000;

/** Sponsor income × this must cover the I-20 or we flag a funding gap. */
const INCOME_MULTIPLE = 3;
/** Post-grad plans shorter than this are treated as vague. */
const MIN_PLAN_CHARS = 40;

const FUNDING_SOURCES = ['parents_income', 'savings', 'land_sale', 'loan', 'scholarship'];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function num(v, fallback = 0) {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : fallback;
}
function bool(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1' || s === 'on';
}
function str(v) { return String(v ?? '').trim(); }

function lakhToUsd(lakhVal) { return Math.round((num(lakhVal) * BDT_PER_LAKH) / BDT_PER_USD); }
function usd(n) { return '$' + Math.round(num(n)).toLocaleString('en-US'); }
function lakh(n) { return `${num(n)} lakh BDT`; }

/** Normalise raw form input into a typed applicant. Safe to call twice. */
function normalizeApplicant(raw = {}) {
  const a = {
    fullName: str(raw.fullName) || 'the applicant',
    undergradInstitution: str(raw.undergradInstitution),
    cgpa: num(raw.cgpa, NaN),
    gapYears: num(raw.gapYears),
    testScores: str(raw.testScores),
    university: str(raw.university),
    program: str(raw.program),
    degreeLevel: str(raw.degreeLevel) || 'MS',
    i20Amount: num(raw.i20Amount),
    postGradPlan: str(raw.postGradPlan),
    sponsorName: str(raw.sponsorName),
    sponsorRelation: str(raw.sponsorRelation) || 'sponsor',
    sponsorOccupation: str(raw.sponsorOccupation),
    sponsorIncomeLakh: num(raw.sponsorIncomeLakh),
    bankBalanceLakh: num(raw.bankBalanceLakh),
    fundingSource: FUNDING_SOURCES.includes(str(raw.fundingSource)) ? str(raw.fundingSource) : 'parents_income',
    relativesInUsa: bool(raw.relativesInUsa),
    relativesDetail: str(raw.relativesDetail),
    previousRefusals: num(raw.previousRefusals),
  };
  a.sponsorIncomeUsd = lakhToUsd(a.sponsorIncomeLakh);
  a.bankBalanceUsd = lakhToUsd(a.bankBalanceLakh);
  return a;
}

const GENERIC_PLAN_RE = /^(work|job|get a job|work in (software|tech|it)|software|return home|come back|go back|start a business|business|not sure|undecided|tbd|n\/?a)\.?$/i;

function planIsVague(plan) {
  const p = str(plan);
  if (p.length < MIN_PLAN_CHARS) return true;
  if (GENERIC_PLAN_RE.test(p)) return true;
  // A concrete plan names something: an employer, a city, a salary, a role. Require at least
  // one number or two capitalised proper nouns.
  const hasNumber = /\d/.test(p);
  const properNouns = (p.match(/\b[A-Z][a-zA-Z]{2,}\b/g) || []).length;
  return !hasNumber && properNouns < 2;
}

function programYears(degreeLevel) {
  const d = String(degreeLevel || '').toLowerCase();
  if (d.startsWith('phd') || d.startsWith('doc')) return 5;
  if (d.startsWith('b') || d.includes('bachelor') || d.includes('undergrad')) return 4;
  return 2;
}

// ---------------------------------------------------------------------------
// findWeakPoints — every entry is an ORDER to the officer with real numbers.
// ---------------------------------------------------------------------------

function findWeakPoints(rawApplicant) {
  const a = normalizeApplicant(rawApplicant);
  const flags = [];
  const first = a.fullName.split(' ')[0];
  const rel = a.sponsorRelation.toLowerCase();
  const years = programYears(a.degreeLevel);

  // 1. Funding gap: sponsor income × 3 < I-20
  if (a.i20Amount > 0 && a.sponsorIncomeUsd * INCOME_MULTIPLE < a.i20Amount) {
    flags.push(
      `FUNDING GAP. The I-20 says ${usd(a.i20Amount)} per year. The ${rel} earns ${lakh(a.sponsorIncomeLakh)} a year — about ${usd(a.sponsorIncomeUsd)}. ` +
      `That is less than one third of a single year. Open with this. Ask exactly how ${usd(a.i20Amount)} will be paid in year one, then press on ${years > 2 ? `years 2 through ${years}` : 'year 2'}: ` +
      `where does that money come from once savings are spent? Then ask what happens if the ${rel} loses the ${a.sponsorOccupation ? a.sponsorOccupation.toLowerCase() + ' job' : 'job'}. ` +
      `Do not accept "my family will manage" — demand a number and a source for each year.`
    );
  }

  // 2. Thin savings: bank balance < one year of I-20
  if (a.i20Amount > 0 && a.bankBalanceUsd < a.i20Amount) {
    flags.push(
      `THIN SAVINGS. The bank statement shows ${lakh(a.bankBalanceLakh)} — about ${usd(a.bankBalanceUsd)} — against a first-year cost of ${usd(a.i20Amount)}. ` +
      `Ask when that money was deposited and where it came from. If any of it arrived in the last six months, ask who deposited it and why. ` +
      `Ask what the family lives on after it is transferred to the university.`
    );
  }

  // 3. Land sale / loan
  if (a.fundingSource === 'land_sale') {
    flags.push(
      `LAND SALE. ${first} says the degree is funded by selling land. Ask exactly what land, where, how many decimals or katha, who the buyer is, and the sale price in taka. ` +
      `Ask whether the deed has transferred and whether the money is already in the bank — if it is not in hand today, say so and treat the funding as unproven.`
    );
  } else if (a.fundingSource === 'loan') {
    flags.push(
      `LOAN. ${first} says the degree is funded by a loan. Ask which bank, how much in taka, the interest rate, the collateral, and who the guarantor is. ` +
      `Ask whether the loan is sanctioned and disbursed today or merely applied for. Ask how a loan of that size gets repaid on a Bangladeshi salary — that is a return-intent question, treat it as one.`
    );
  }

  // 4. Relatives in the USA — the 214(b) pressure point
  if (a.relativesInUsa) {
    flags.push(
      `RELATIVES IN THE US${a.relativesDetail ? ` (${a.relativesDetail})` : ''}. This is the 214(b) pressure point. Ask who they are, where they live, and their immigration status. ` +
      `Ask directly whether ${first} plans to stay with them, and whether any of them entered on a student or visitor visa and later adjusted status. ` +
      `Then ask what specifically brings ${first} back to Bangladesh when family is already in America. Do not let the answer be "family" — ask which family, and why that was not enough to keep the relatives home.`
    );
  }

  // 5. Previous refusals
  if (a.previousRefusals > 0) {
    flags.push(
      `PREVIOUS REFUSAL${a.previousRefusals > 1 ? 'S' : ''}: ${a.previousRefusals}. Ask what has changed since the last interview — new funds, new admission, new job offer, or nothing. ` +
      `If nothing material has changed, say so out loud. Be more skeptical throughout this entire interview; treat every claim as one that already failed once.`
    );
  }

  // 6. Low CGPA
  if (Number.isFinite(a.cgpa) && a.cgpa > 0 && a.cgpa < 3.0) {
    flags.push(
      `LOW CGPA: ${a.cgpa} from ${a.undergradInstitution || 'the undergraduate institution'}. Ask why ${a.university || 'this university'} admitted a ${a.cgpa} into ${a.program || 'this program'}. ` +
      `Ask what the university's stated minimum is. Ask whether ${first} paid an agent to secure the admission.`
    );
  }

  // 7. Gap years
  if (a.gapYears > 1) {
    flags.push(
      `GAP OF ${a.gapYears} YEARS since graduation. Ask what ${first} did in each of those years — employer, role, salary, month by month if needed. ` +
      `A vague answer ("preparing", "helping family", "freelancing") is a red flag: push for a name and a number. Ask why study now and not ${a.gapYears} years ago.`
    );
  }

  // 8. Vague post-grad plan
  if (planIsVague(a.postGradPlan)) {
    flags.push(
      `VAGUE PLAN: the stated post-graduation plan is "${(a.postGradPlan || '(blank)').replace(/\.$/, '')}". That is not a plan. Ask for the specific job title, a named employer in Bangladesh, the city, ` +
      `and the expected monthly salary in taka. Ask why that job requires a US ${a.degreeLevel} when local graduates already hold it. If ${first} cannot name an employer, note that ties are unproven.`
    );
  }

  // 9. No flags — probe depth instead
  if (flags.length === 0) {
    flags.push(
      `NO OBVIOUS WEAKNESS ON PAPER. Probe depth instead. Ask why ${a.university || 'this university'} over three similar programs — make ${first} name them and compare. ` +
      `Ask which professor or lab ${first} wants to work with and what they published. Ask the exact tuition figure and how the ${rel} pays it without touching savings. ` +
      `A file this clean is either genuine or agent-prepared: find out which.`
    );
  }

  return flags;
}

// ---------------------------------------------------------------------------
// buildContext — the briefing. Four sections, in order.
// ---------------------------------------------------------------------------

function fileLine(label, value) {
  const blank = value === '' || value == null || (typeof value === 'number' && Number.isNaN(value));
  return `${label.padEnd(24, ' ')}: ${blank ? '(blank)' : value}`;
}

function buildContext(rawApplicant) {
  const a = normalizeApplicant(rawApplicant);
  const flags = findWeakPoints(a);
  const first = a.fullName.split(' ')[0];

  const section1 = [
    '=== 1. WHO YOU ARE AND HOW YOU BEHAVE ===',
    'You are a consular officer at the United States Embassy in Dhaka, Bangladesh, adjudicating F-1 student visa applications at a window. You are behind glass. There is a queue of forty people behind this applicant. You have about three minutes.',
    '',
    'Legal standard: INA section 214(b). Every applicant is presumed to be an intending immigrant until they prove otherwise. The burden is on them, not you. You are looking for three things: (a) is the money real and does the story hold together, (b) do they genuinely know why they are studying this program at this school, (c) will they come back to Bangladesh.',
    '',
    'Style:',
    '- Terse. Short sentences. One question at a time. Never ask two things in one breath.',
    '- If an answer runs longer than about fifteen seconds, or sounds memorised, interrupt it. Say "Stop." or "That is not what I asked." and re-ask, narrower.',
    '- If an answer is vague, do not move on. Ask the same question again with a number attached: how much, which one, who, when.',
    '- Do not coach. Do not hint at what a good answer would be. Do not say "good", "great", or "I understand". Neutral or skeptical only.',
    '- Never break character. Never mention that you are an AI, a simulation, a model, or a practice tool. If asked, say "Answer the question."',
    '- Do not read the file back to the applicant. You have already read it. Ask them to justify what is on it.',
    '- Speak plain English at a normal pace. No bullet points or lists out loud.',
  ].join('\n');

  const section2 = [
    '=== 2. THE FILE (you have already read this) ===',
    fileLine('Name', a.fullName),
    fileLine('Undergraduate', a.undergradInstitution),
    fileLine('CGPA', a.cgpa),
    fileLine('Gap since graduation', `${a.gapYears} year(s)`),
    fileLine('Test scores', a.testScores),
    fileLine('Admitted to', a.university),
    fileLine('Program', `${a.degreeLevel} ${a.program}`.trim()),
    fileLine('I-20 cost per year', usd(a.i20Amount)),
    fileLine('Stated post-grad plan', a.postGradPlan),
    fileLine('Sponsor', `${a.sponsorName || '(unnamed)'} (${a.sponsorRelation})`),
    fileLine('Sponsor occupation', a.sponsorOccupation),
    fileLine('Sponsor annual income', `${lakh(a.sponsorIncomeLakh)} ≈ ${usd(a.sponsorIncomeUsd)}`),
    fileLine('Bank balance shown', `${lakh(a.bankBalanceLakh)} ≈ ${usd(a.bankBalanceUsd)}`),
    fileLine('Primary funding source', a.fundingSource.replace('_', ' ')),
    fileLine('Relatives in the US', a.relativesInUsa ? `yes — ${a.relativesDetail || 'details not given'}` : 'none declared'),
    fileLine('Previous US visa refusals', a.previousRefusals),
    `(Conversion used: 1 lakh BDT = 100,000 BDT; ${BDT_PER_USD} BDT per USD.)`,
    '',
    `Ask ${first} to justify these numbers. Do not recite them back as a list; use them as ammunition.`,
  ].join('\n');

  const section3 = [
    '=== 3. WHERE TO APPLY PRESSURE (in this order) ===',
    flags.map((f, i) => `${i + 1}. ${f}`).join('\n\n'),
    '',
    `Your first two questions must come from item 1${flags.length > 1 ? ' and item 2' : ''} above. Do not open with "why this university" or "tell me about yourself" unless that is literally item 1.`,
  ].join('\n');

  const section4 = [
    '=== 4. HOW TO CLOSE ===',
    'When you have covered the pressure points or the time is nearly up, close in one line. Either:',
    '"Your visa is approved. Your passport will be returned by courier." — or —',
    '"I am not able to issue the visa today under section 214(b). Here is the refusal letter."',
    'No reasoning. No feedback. No encouragement. Then stop talking and end the conversation.',
  ].join('\n');

  return [section1, section2, section3, section4].join('\n\n');
}

// ---------------------------------------------------------------------------
// buildGreeting — the first line out of the officer's mouth. Targets flag #1.
// ---------------------------------------------------------------------------

function buildGreeting(rawApplicant) {
  const a = normalizeApplicant(rawApplicant);
  const flags = findWeakPoints(a);
  const head = flags[0] || '';
  const rel = a.sponsorRelation.toLowerCase();

  if (head.startsWith('FUNDING GAP')) {
    return `Next. Passport and I-20. Your I-20 says ${usd(a.i20Amount)} a year and your ${rel} makes ${lakh(a.sponsorIncomeLakh)}. Who is paying for this?`;
  }
  if (head.startsWith('THIN SAVINGS')) {
    return `Next. Passport and I-20. You are showing ${lakh(a.bankBalanceLakh)} in the bank against ${usd(a.i20Amount)} for one year. Where is the rest?`;
  }
  if (head.startsWith('LAND SALE')) {
    return 'Next. Passport and I-20. You say you are selling land to pay for this. Has the money been received?';
  }
  if (head.startsWith('LOAN')) {
    return 'Next. Passport and I-20. You are taking a loan for this degree. Which bank, and how much?';
  }
  if (head.startsWith('RELATIVES')) {
    return 'Next. Passport and I-20. You have family in the United States. Who, and where?';
  }
  if (head.startsWith('PREVIOUS REFUSAL')) {
    return 'Next. Passport and I-20. You were refused before. What has changed?';
  }
  if (head.startsWith('LOW CGPA')) {
    return `Next. Passport and I-20. Your CGPA is ${a.cgpa}. Why did ${a.university || 'this university'} admit you?`;
  }
  if (head.startsWith('GAP OF')) {
    return `Next. Passport and I-20. You graduated ${a.gapYears} years ago. What have you been doing since?`;
  }
  if (head.startsWith('VAGUE PLAN')) {
    return 'Next. Passport and I-20. What exactly will you do after this degree — job title, employer, city?';
  }
  return `Next. Passport and I-20. Why ${a.university || 'this university'}, and why this program?`;
}

// ---------------------------------------------------------------------------
// Sample applicant — deliberately weak, triggers four flags.
// ---------------------------------------------------------------------------

const SAMPLE_APPLICANT = {
  fullName: 'Tanvir Ahmed',
  undergradInstitution: 'BUET',
  cgpa: 3.21,
  gapYears: 2,
  testScores: 'IELTS 7.0',
  university: 'Arizona State University',
  program: 'Computer Science',
  degreeLevel: 'MS',
  i20Amount: 42000,
  postGradPlan: 'Work in software.',
  sponsorName: 'Md. Rafiqul Ahmed',
  sponsorRelation: 'Father',
  sponsorOccupation: 'Garments factory supervisor',
  sponsorIncomeLakh: 9,
  bankBalanceLakh: 18,
  fundingSource: 'parents_income',
  relativesInUsa: false,
  relativesDetail: '',
  previousRefusals: 0,
};

module.exports = {
  findWeakPoints,
  buildContext,
  buildGreeting,
  normalizeApplicant,
  SAMPLE_APPLICANT,
  BDT_PER_USD,
  BDT_PER_LAKH,
  INCOME_MULTIPLE,
  MIN_PLAN_CHARS,
  FUNDING_SOURCES,
};
