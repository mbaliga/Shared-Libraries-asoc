// Finds answers in what a reader found on a page. Port of reading-core. A word is `{ text, box: [left, top, right,
// bottom], confidence }`, with the box as shares of the page from its top left. A line is a list of words, a page is
// `{ number, lines }`, and a reading is `{ document, pages }`. Every answer comes back unconfirmed, with its page and
// the words it was taken from, because reading makes mistakes. Signatures and declarations are never read.
import { personOnly } from './form.js';

const midX = (w) => (w.box[0] + w.box[2]) / 2;
const midY = (w) => (w.box[1] + w.box[3]) / 2;
const lineBox = (line) => [Math.min(...line.map((w) => w.box[0])), Math.min(...line.map((w) => w.box[1])), Math.max(...line.map((w) => w.box[2])), Math.max(...line.map((w) => w.box[3]))];
const average = (list) => list.reduce((a, b) => a + b, 0) / list.length;
export const lineText = (line) => line.map((w) => w.text).join(' ');
const parts = (text) => text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
const hasLetter = (w) => /[\p{L}\p{N}]/u.test(w.text);

/** Puts loose words into lines: words whose middles are within half a word's height share one. */
export function lines(words) {
  const rows = [];
  for (const word of [...words].sort((a, b) => midY(a) - midY(b))) {
    const row = rows.at(-1);
    if (row && midY(word) - average(row.map(midY)) <= average(row.map((w) => w.box[3] - w.box[1])) / 2) row.push(word);
    else rows.push([word]);
  }
  return rows.map((row) => row.sort((a, b) => a.box[0] - b.box[0]));
}

/** Without the colons, dashes and dotted lines that forms print between a label and its value. */
function trim(words) {
  let from = 0, to = words.length;
  while (from < to && !hasLetter(words[from]) && words[from].text !== '₹') from++;
  while (to > from && !hasLetter(words[to - 1])) to--;
  return words.slice(from, to);
}

/** Where [label] ends if it starts at [start] on [line], or -1. */
function endOf(line, start, label) {
  let at = start, matched = 0;
  while (matched < label.length) {
    const here = at < line.length ? parts(line[at].text) : [];
    if (!here.length || here.some((p, i) => p !== label[matched + i])) return -1;
    matched += here.length; at++;
  }
  return matched === label.length ? at : -1;
}

/** The labels on [line], left to right. A label counts at the start of a line, after a number or a gap, or before a colon. */
function marks(line, labels) {
  const found = [];
  const box = lineBox(line);
  const height = box[3] - box[1];
  for (let i = 0; i < line.length;) {
    let hit = null;
    for (const label of labels) { const end = endOf(line, i, label.words); if (end > 0) { hit = { field: label.field, start: i, end }; break; } }
    const counts = hit && (i === 0 || /^\(?[0-9a-zA-Z]{1,2}[.)]+$/.test(line[i - 1].text) || line[i].box[0] - line[i - 1].box[2] > height * 1.5
      || line[hit.end - 1].text.endsWith(':') || line[hit.end]?.text.startsWith(':'));
    if (counts) { found.push(hit); i = hit.end; } else i++;
  }
  return found;
}

/** What sits on the next line under a label, up to the next label's column. Nothing if that line has labels itself. */
function under(line, mark, below, belowMarks) {
  if (!below || belowMarks.length) return [];
  const a = lineBox(line), b = lineBox(below), left = line[mark.start].box[0];
  if (b[1] - a[3] > (a[3] - a[1]) * 2) return [];
  const next = line.slice(mark.end).find((w) => w.box[0] > left)?.box[0] ?? Infinity;
  return trim(below.filter((w) => midX(w) >= left && midX(w) < next));
}

function answer(words, reading, page, quoted) {
  const sure = words.map((w) => w.confidence);
  return {
    value: lineText(words).replace(/^[:\s]+|[:\s]+$/g, ''), source: 'SCANNED', confirmed: false,
    evidence: { document: reading.document, page: page.number, quote: lineText(quoted) },
    // Only as sure as its least sure word, and unknown if any word is.
    confidence: sure.some((c) => c == null) ? null : Math.min(...sure),
  };
}

/** Answers beside or under their labels, by field id. The first place that holds a value wins. */
export function byLabel(reading, spec) {
  const labels = spec.fields.flatMap((field) => [field.label, ...(field.alsoCalled || [])].map((l) => ({ field, words: parts(l) })))
    .filter((l) => l.words.length).sort((a, b) => b.words.length - a.words.length); // the longest first
  const found = {};
  for (const page of reading.pages) {
    const all = page.lines.map((l) => marks(l, labels));
    page.lines.forEach((line, at) => all[at].forEach((mark, n) => {
      if (personOnly(mark.field) || found[mark.field.id]) return;
      const beside = trim(line.slice(mark.end, all[at][n + 1]?.start ?? line.length));
      const value = beside.length ? beside : under(line, mark, page.lines[at + 1], all[at + 1] || []);
      if (value.length) found[mark.field.id] = answer(value, reading, page, [...line.slice(mark.start, mark.end), ...value]);
    }));
  }
  return found;
}

/** Answers inside known boxes, `[{ fieldId, page, box }]`, for a printed form whose layout is known. */
export function byBox(reading, spec, boxes) {
  const found = {};
  for (const at of boxes) {
    const field = spec.fields.find((f) => f.id === at.fieldId);
    if (!field) throw new Error(`form ${spec.id} has no field ${at.fieldId}`);
    const page = reading.pages.find((p) => p.number === at.page);
    if (personOnly(field) || !page) continue;
    const [l, t, r, b] = at.box;
    const words = trim(page.lines.flat().filter((w) => midX(w) >= l && midX(w) <= r && midY(w) >= t && midY(w) <= b));
    if (words.length) found[field.id] = answer(words, reading, page, words);
  }
  return found;
}
