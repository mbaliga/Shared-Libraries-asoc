// The Kotlin modules' cases (form-core, reading-core, docket-core), so that both versions answer alike. All data is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as kit from '../index.js';

const value = (field, raw) => { const c = kit.check({ label: 'X', ...field }, raw); return c.ok ? c.value : null; };
const spec = kit.formSpec('bidder', 'Bidder information', [
  { id: 'name', label: 'Name of the bidder', required: true, savedAs: 'company.name' }, { id: 'pan', label: 'PAN', required: true, check: 'PAN' },
  { id: 'founded', label: 'Date of incorporation', type: 'DATE' }, { id: 'turnover', label: 'Turnover', type: 'MONEY' },
  { id: 'eligible', label: 'We are eligible to bid', type: 'DECLARATION', required: true }, { id: 'sign', label: 'Signature', type: 'SIGNATURE', required: true },
]);
const saved = { 'company.name': 'Example Works', eligible: 'yes', sign: 'A. Person' };
const filled = () => kit.FilledForm.from(spec, (k) => saved[k]);

test('saved answers fill the form, and no source can fill a declaration or signature', () => {
  assert.equal(filled().answers.name.value, 'Example Works');
  assert.deepEqual(filled().missing.map((f) => f.id), ['pan']);
  assert.deepEqual(filled().forThePerson.map((f) => f.id), ['eligible', 'sign']);
  for (const source of ['SAVED', 'TYPED', 'VOICE', 'SCANNED']) for (const id of ['eligible', 'sign']) assert.equal(filled().with(id, { value: 'yes', source, confirmed: true }).answers[id], undefined);
});
test('a scan never replaces a confirmed answer, and a person can', () => {
  assert.equal(filled().with('name', { value: 'Exarnple', source: 'SCANNED' }).answers.name.value, 'Example Works');
  assert.equal(filled().with('name', { value: 'New Name', source: 'TYPED' }).answers.name.value, 'New Name');
});
test('ready only once everything is there, right and agreed to', () => {
  const form = filled().with('pan', { value: 'abcde1234f', source: 'SCANNED' });
  assert.equal(form.answers.pan.value, 'ABCDE1234F');
  assert.equal(form.ready, false);
  assert.equal(form.confirm('pan').ready, true);
  const wrong = form.with('pan', { value: '12345', source: 'SCANNED' });
  assert.equal(wrong.confirm('pan').answers.pan.confirmed, false);
  assert.match(filled().with('founded', { value: '3 March 2019', source: 'VOICE' }).toText(), /Date of incorporation: 2019-03-03 \(not checked\)/);
});
test('dates are read day first, and unclear ones are refused', () => {
  const d = { type: 'DATE' };
  for (const [raw, iso] of [['03/04/2027', '2027-04-03'], ['27-Dec-2026', '2026-12-27'], ['1st March, 2027', '2027-03-01'], ['०१/०३/२०२७', '2027-03-01'], ['౦౧/౦౩/౨౦౨౭', '2027-03-01']]) assert.equal(value(d, raw), iso, raw);
  for (const raw of ['31/02/2027', '3/4/27', 'soon']) assert.equal(value(d, raw), null, raw);
});
test('money in lakhs and crores becomes plain rupees', () => {
  for (const [raw, out] of [['₹ 1,20,000', '120000'], ['Rs. 1.2 lakh', '120000'], ['3 crore', '30000000'], ['50000/- only', '50000'], ['1500.50', '1500.5'], ['12.34567 lakh', '1234567'], ['12 Lakhs.', '1200000']]) assert.equal(value({ type: 'MONEY' }, raw), out, raw);
  for (const raw of ['about 5', '5 dollars', '']) assert.equal(value({ type: 'MONEY' }, raw), null, raw);
});
test('Indian numbers are checked', () => {
  assert.equal(kit.gstinCheckCharacter('27AAPFU0939F1Z'), 'V'); // a published sample number
  const good = '36ABCDE1234F1Z' + kit.gstinCheckCharacter('36ABCDE1234F1Z');
  assert.equal(value({ check: 'GSTIN' }, good.toLowerCase()), good);
  assert.equal(value({ check: 'GSTIN' }, good.slice(0, 14) + (good[14] === 'A' ? 'B' : 'A')), null);
  for (const raw of ['+91 98765 43210', '098765-43210', '9876543210']) assert.equal(value({ type: 'PHONE' }, raw), '9876543210');
  assert.equal(value({ type: 'PHONE' }, '+44 20 7946 00'), '+4420794600');
  assert.equal(value({ type: 'PHONE' }, '98765'), null);
  assert.equal(value({ check: 'PIN_CODE' }, '500 081'), '500081');
  assert.equal(value({ check: 'UDYAM' }, 'udyam-ts-02-0001234'), 'UDYAM-TS-02-0001234');
  assert.throws(() => kit.formSpec('x', 'X', [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }]));
});

// Reading. A line at [row], each word starting at the column of its first letter.
const line = (row, text, sure = null) => [...text.matchAll(/\S+/g)].map((m) => ({ text: m[0], box: [m.index * .01, row * .03, (m.index + m[0].length) * .01, row * .03 + .02], confidence: sure }));
const page = (...ls) => ({ document: 'notice.pdf', pages: [{ number: 1, lines: ls.map((l, i) => line(i, l)) }] });
const form = kit.formSpec('f', 'Form', [
  { id: 'name', label: 'Name of the bidder', alsoCalled: ["Bidder's name"] }, { id: 'pan', label: 'PAN', check: 'PAN' }, { id: 'date', label: 'Date', type: 'DATE' },
  { id: 'born', label: 'Date of incorporation', type: 'DATE' }, { id: 'value', label: 'Tender value', type: 'MONEY' }, { id: 'sign', label: 'Signature', type: 'SIGNATURE' }, { id: 'te', label: 'పేరు' },
]);
const read = (...ls) => Object.fromEntries(Object.entries(kit.byLabel(page(...ls), form)).map(([k, a]) => [k, a.value]));
test('answers are read beside and under their labels, with their place', () => {
  const a = kit.byLabel(page('Name of the bidder : Example Works Pvt Ltd'), form).name;
  assert.deepEqual([a.value, a.confirmed, a.evidence.page, a.evidence.quote], ['Example Works Pvt Ltd', false, 1, 'Name of the bidder Example Works Pvt Ltd']);
  assert.deepEqual(read('PAN: ABCDE1234F      Date: 27-12-2026'), { pan: 'ABCDE1234F', date: '27-12-2026' });
  assert.deepEqual(read('Date of incorporation: 1 March 2019'), { born: '1 March 2019' });
  assert.deepEqual(read('Bids received after the date given above are not opened'), {});
  assert.deepEqual(read("Bidder's name            PAN", 'Example Works            ABCDE1234F'), { name: 'Example Works', pan: 'ABCDE1234F' });
  assert.deepEqual(read('Name of the bidder :', 'PAN : ABCDE1234F'), { pan: 'ABCDE1234F' });
  assert.deepEqual(read('4. Tender value ..... ₹ 1,20,000'), { value: '₹ 1,20,000' });
  assert.deepEqual(read('Signature: A. Person'), {});
  assert.deepEqual(read('పేరు: రామయ్య'), { te: 'రామయ్య' });
});
test('an answer is as sure as its least sure word, and boxes and loose words work', () => {
  const sure = (x, y) => { const w = line(0, 'PAN: ABCDE1234F X'); w[1].confidence = x; w[2].confidence = y; return kit.byLabel({ document: 'd', pages: [{ number: 1, lines: [w] }] }, form).pan.confidence; };
  assert.equal(sure(.9, .4), .4);
  assert.equal(sure(.9, null), null);
  assert.equal(kit.byBox(page('xxxx ABCDE1234F', 'other words'), form, [{ fieldId: 'pan', page: 1, box: [.045, 0, .2, .02] }]).pan.value, 'ABCDE1234F');
  assert.deepEqual(kit.byBox(page('A. Person'), form, [{ fieldId: 'sign', page: 1, box: [0, 0, 1, 1] }]), {});
  assert.deepEqual(kit.lines([...line(1, 'three four'), ...line(0, 'one two')].reverse()).map(kit.lineText), ['one two', 'three four']);
});

const today = '2026-12-27';
const alert = `Dear Bidder, the following tenders match your profile.

Tender ID: 2026_EXMP_000001_1
Tender Title: Annual maintenance of street lighting in ward 7
  and ward 8
Organisation Chain: Example Municipal Corporation
Location: Hyderabad
Tender Value (₹): 12,50,000
Bid Submission End Date: 11-Jan-2027 06:00 PM
Contact: someone else's line

Tender ID: 2026_EXMP_000002_1
Title: Supply of printer paper
Closing Date: 30/12/2026`;
const notices = kit.readNotices(alert, 'alert of 27 Dec');
test('an alert gives its notices, and nothing is made up', () => {
  assert.equal(notices.length, 2);
  assert.equal(notices[0].title, 'Annual maintenance of street lighting in ward 7 and ward 8');
  assert.deepEqual([notices[0].issuer, notices[0].value, notices[0].closes], ['Example Municipal Corporation', '1250000', '2027-01-11T18:00']);
  assert.deepEqual([notices[1].value, notices[1].place, notices[1].closes], [null, null, '2026-12-30T00:00']);
  assert.deepEqual(kit.readNotices('Dear Bidder,\nLocation: Hyderabad\nPlease log in: soon', 'x'), []);
  for (const raw of ['31-Feb-2027', '11/01/27', 'soon', '11-Jan-2027 25:00']) assert.equal(kit.moment(raw), null, raw);
  assert.equal(kit.moment('08.01.2027 at 14.00 Hrs'), '2027-01-08T14:00');
  assert.equal(kit.moment('8 January 2027 12:30 AM IST'), '2027-01-08T00:30');
});
test('a repeat adds nothing, and a new closing date is reported', () => {
  const book = kit.addNotices([], notices);
  assert.equal(book.added.length, 2);
  const again = kit.addNotices(book.all, notices.map((n) => ({ ...n, seenIn: 'alert of 28 Dec' })));
  assert.deepEqual([again.added.length, again.changed.size], [0, 0]);
  const later = kit.addNotices(again.all, [kit.notice({ title: notices[0].title, reference: '2026-EXMP-000001-1', closes: '2027-01-18T18:00', seenIn: 'corrigendum' })]);
  const [[key, changes]] = [...later.changed];
  assert.deepEqual(changes, [{ what: 'Closing', before: '2027-01-11T18:00', after: '2027-01-18T18:00' }]);
  assert.equal(later.all.find((n) => kit.keyOf(n) === key).place, 'Hyderabad');
});
test('a rule says why, and what a notice leaves out never rules it out', () => {
  const rule = { anyOf: ['street lighting'], noneOf: ['supply'], places: ['Hyderabad'], upTo: '2000000', minDaysLeft: 7 };
  const good = kit.match(notices[0], rule, today);
  assert.ok(good.fits && good.because.includes('It closes in 15 days.'));
  const bad = kit.match(notices[1], rule, today);
  assert.deepEqual([bad.fits, bad.against.length, bad.unknown], [false, 3, ["The notice doesn't say where.", "The notice doesn't give a value."]]);
  assert.ok(kit.match(kit.notice({ title: 'Street lighting' }), { anyOf: ['lighting'], places: ['Pune'] }, today).fits);
  assert.equal(kit.match(kit.notice({ title: 'Carpentry' }), { anyOf: ['car'] }, today).fits, false);
});
test('a docket says what is missing or runs out, and the bidder keeps their part', () => {
  const papers = [{ kind: 'pan', file: 'pan.pdf' }, { kind: 'gst', file: 'g.pdf' }, { kind: 'labour', file: 'l1.pdf', validUntil: '2026-01-01' }, { kind: 'labour', file: 'l2.pdf', validUntil: '2027-01-05' }];
  const list = kit.INDIA_SERVICES;
  const status = kit.docketStatus(list, papers, '2027-01-11', [], ['udyam', 'startup']);
  const state = (id) => status.items.find((s) => s.item.id === id).state;
  assert.deepEqual(['pan', 'epf', 'labour', 'udyam', 'form-1.1'].map(state), ['READY', 'MISSING', 'EXPIRES_TOO_SOON', 'NOT_NEEDED', 'TO_CHECK']);
  assert.equal(status.items.find((s) => s.item.id === 'labour').paper.file, 'l2.pdf');
  const all = kit.docketStatus(list, papers, today, list.items.map((i) => i.id), ['epf', 'esi', 'labour', 'udyam', 'startup']);
  assert.ok(all.readyForTheBidder);
  assert.deepEqual([...new Set(all.forTheBidder.map((s) => s.item.cover))], ['DECLARATIONS', 'FINANCIAL']);
  assert.throws(() => kit.checklist('x', 'X', [{ id: 'boq', title: 'Prices', cover: 'FINANCIAL', kind: 'FORM' }]));
});
