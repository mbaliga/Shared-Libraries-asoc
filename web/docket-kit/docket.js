// What a docket asks for, and where each item stands. Port of docket-core's Docket.kt.
// Prices belong in the FINANCIAL cover alone: one in another cover can lose the bid.

export const COVERS = ['ELIGIBILITY', 'TECHNICAL', 'DECLARATIONS', 'FINANCIAL'];

/**
 * A checklist's items are `{ id, title, cover, kind, paper, onlyIf }`. A PAPER is one the bidder already holds, a FORM
 * can be filled from saved answers for the bidder to check, and THEIRS only the bidder can do: a declaration, a
 * signature, a price. `onlyIf` says in words when an item applies.
 */
export function checklist(id, title, items) {
  const seen = new Set();
  for (const i of items) {
    if (seen.has(i.id)) throw new Error(`checklist ${id} repeats ${i.id}`);
    if (!COVERS.includes(i.cover)) throw new Error(`${i.id} needs a cover`);
    if (i.cover === 'FINANCIAL' && i.kind !== 'THEIRS') throw new Error(`${i.id}: prices are the bidder's to set`);
    if (i.kind === 'PAPER' && !i.paper) throw new Error(`${i.id} needs the kind of paper it asks for`);
    seen.add(i.id);
  }
  return { id, title, items };
}

export const BLOCKING = ['MISSING', 'EXPIRES_TOO_SOON', 'TO_CHECK'];

/**
 * Where each item stands: `[{ item, state, paper }]` with READY, MISSING, EXPIRES_TOO_SOON, TO_CHECK, THEIRS or NOT_NEEDED.
 * [papers] are `{ kind, title, file, validUntil }`. [goodUntil] is the day they must still be good on. [checked] are the
 * forms a person has filled and checked, and [notNeeded] what they have said doesn't apply.
 */
export function docketStatus(list, papers, goodUntil, checked = [], notNeeded = []) {
  const standing = list.items.map((item) => {
    const held = papers.filter((p) => p.kind === item.paper).sort((a, b) => ((b.validUntil || '9999') > (a.validUntil || '9999') ? 1 : -1))[0];
    const off = notNeeded.includes(item.id);
    const state = off ? 'NOT_NEEDED' : item.kind === 'THEIRS' ? 'THEIRS'
      : item.kind === 'FORM' ? (checked.includes(item.id) ? 'READY' : 'TO_CHECK')
        : !held ? 'MISSING' : held.validUntil && held.validUntil < goodUntil ? 'EXPIRES_TOO_SOON' : 'READY';
    return { item, state, paper: item.kind === 'PAPER' && !off ? held ?? null : null };
  });
  const blocking = standing.filter((s) => BLOCKING.includes(s.state));
  return {
    items: standing, blocking, forTheBidder: standing.filter((s) => s.state === 'THEIRS'),
    /** True when all that is left is the bidder's own part. It never means that the docket was signed or submitted. */
    readyForTheBidder: !blocking.length,
  };
}

/**
 * A starting list for a services tender of the Government of India, after the Department of Expenditure's Model Tender
 * Document for non-consultancy services, as read on 27 December 2026. Goods and works differ. Every tender's own list
 * comes first, so a person has to compare the two.
 */
export const INDIA_SERVICES = checklist('in-services-1', 'Services tender, Government of India', [
  ['pan', 'PAN card', 'ELIGIBILITY', 'PAPER'],
  ['gst', 'GST registration', 'ELIGIBILITY', 'PAPER'],
  ['epf', 'EPF registration', 'ELIGIBILITY', 'PAPER', 'the tender asks for it'],
  ['esi', 'ESI registration', 'ELIGIBILITY', 'PAPER', 'the tender asks for it'],
  ['labour', 'Labour registration', 'ELIGIBILITY', 'PAPER', 'the tender asks for it'],
  ['udyam', 'Udyam registration', 'ELIGIBILITY', 'PAPER', 'you bid as a micro or small enterprise'],
  ['startup', 'Start-up certificate', 'ELIGIBILITY', 'PAPER', 'you bid as a start-up'],
  ['form-1.1', 'Form 1.1: bidder information', 'TECHNICAL', 'FORM'],
  ['form-2', 'Form 2: schedule of requirements, compliance', 'TECHNICAL', 'FORM'],
  ['form-3', 'Form 3: performance standards, compliance', 'TECHNICAL', 'FORM'],
  ['form-4', 'Form 4: qualification criteria, compliance', 'TECHNICAL', 'FORM'],
  ['form-4.1', 'Form 4.1: performance statement', 'TECHNICAL', 'FORM'],
  ['form-4.3', 'Form 4.3: financial capability', 'TECHNICAL', 'FORM'],
  ['form-6', 'Form 6: checklist for bidders', 'TECHNICAL', 'FORM'],
  ['form-1', 'Form 1: bid form', 'DECLARATIONS', 'THEIRS'],
  ['form-1.2', 'Form 1.2: eligibility declarations', 'DECLARATIONS', 'THEIRS'],
  ['form-1.3', 'Form 1.3: agents of foreign principals', 'DECLARATIONS', 'THEIRS', 'you act for a foreign principal'],
  ['form-4.2', 'Form 4.2: non-performance and litigation', 'DECLARATIONS', 'THEIRS'],
  ['form-5', 'Form 5: terms and conditions, compliance', 'DECLARATIONS', 'THEIRS'],
  ['form-7', 'Form 7: bid security or its declaration', 'DECLARATIONS', 'THEIRS'],
  ['form-8', 'Form 8: integrity pact', 'DECLARATIONS', 'THEIRS', 'the tender asks for it'],
  ['boq', "The portal's price sheet (BOQ)", 'FINANCIAL', 'THEIRS'],
].map(([id, title, cover, kind, onlyIf = null]) => ({ id, title, cover, kind, paper: kind === 'PAPER' ? id : null, onlyIf })));
