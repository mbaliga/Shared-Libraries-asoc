// Tenders, competitions and other things with a closing date. Port of docket-core's Opportunity.kt and NoticeReader.kt.
// A notice is `{ title, reference, issuer, place, category, value, closes, opens, link, seenIn }`: money as digits, times
// as "2027-01-11T18:00". What a notice didn't say is null, and is never guessed.
import { money, moment } from './values.js';

export const plain = (text) => String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const words = (text) => String(text ?? '').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean).join(' ');

/** The same notice seen twice has the same key: its reference, or else its title and issuer. */
export const keyOf = (n) => plain(n.reference) || `${plain(n.title)}|${plain(n.issuer)}`;

export const notice = (n) => ({ title: n.title, reference: null, issuer: null, place: null, category: null, value: null, closes: null, opens: null, link: null, seenIn: 'typed in', ...n });

const SAID = [['Title', 'title'], ['Issuer', 'issuer'], ['Place', 'place'], ['Category', 'category'], ['Closing', 'closes'], ['Opening', 'opens'], ['Value', 'value']];

/**
 * Adds [notices], oldest first, to the [known] ones. A repeat adds nothing. A notice that says something new about a known
 * one, such as a later closing date, replaces those parts and is reported. A part that it leaves out is kept.
 * Gives `{ all, added: [notice], changed: Map(key -> [{ what, before, after }]) }`.
 */
export function addNotices(known, notices) {
  const now = new Map(known.map((n) => [keyOf(n), n]));
  const fresh = new Set(), changed = new Map();
  for (const n of notices) {
    const key = keyOf(n), old = now.get(key);
    if (!old) { now.set(key, notice(n)); fresh.add(key); continue; }
    const merged = { ...old, ...Object.fromEntries(Object.entries(n).filter(([, v]) => v !== null && v !== undefined && v !== '')) };
    const found = SAID.filter(([, f]) => merged[f] !== old[f] && (['closes', 'opens', 'value'].includes(f) || plain(merged[f]) !== plain(old[f])))
      .map(([what, f]) => ({ what, before: old[f] ?? 'not given', after: merged[f] ?? 'not given' }));
    if (!found.length) { if (!old.link && merged.link) now.set(key, { ...old, link: merged.link }); continue; }
    now.set(key, merged);
    if (!fresh.has(key)) changed.set(key, [...(changed.get(key) || []), ...found]);
  }
  return { all: [...now.values()], added: [...fresh].map((k) => now.get(k)), changed };
}

const dayNumber = (iso) => Date.parse(iso.slice(0, 10) + 'T00:00Z') / 864e5;
export const daysBetween = (from, to) => dayNumber(to) - dayNumber(from);

/** Whether a rule's phrase stands in [text] as whole words. */
export const mentions = (text, phrase) => { const p = words(phrase); return !!p && ` ${words(text)} `.includes(` ${p} `); };
export const wordsOf = (n) => [n.title, n.category, n.issuer].filter(Boolean).join(' ');

/**
 * Whether a notice fits a rule `{ anyOf, noneOf, places, from, upTo, minDaysLeft }`, and why, in sentences for the person.
 * `unknown` is what the rule asks about and the notice didn't say. It still fits, so that nothing is lost in silence.
 */
export function match(one, rule, today) {
  const because = [], against = [], unknown = [];
  const has = (phrase) => mentions(wordsOf(one), phrase);
  const any = rule.anyOf || [], none = (rule.noneOf || []).filter(has);
  if (any.length) {
    const found = any.filter(has);
    if (found.length) because.push(`It mentions ${found.join(', ')}.`); else against.push('It mentions none of your words.');
  }
  if (none.length) against.push(`It mentions ${none.join(', ')}, which you leave out.`);
  if (rule.places?.length) {
    if (!one.place?.trim()) unknown.push("The notice doesn't say where.");
    else (rule.places.some((p) => mentions(one.place, p)) ? because : against).push(`It is in ${one.place}.`);
  }
  if (rule.from || rule.upTo) {
    const value = one.value === null ? null : Number(one.value);
    if (value === null) unknown.push("The notice doesn't give a value.");
    else if (rule.from && value < Number(rule.from)) against.push('Its value is below your range.');
    else if (rule.upTo && value > Number(rule.upTo)) against.push('Its value is above your range.');
    else because.push('Its value is in your range.');
  }
  if (!one.closes) unknown.push("The notice doesn't give a closing date.");
  else {
    const left = daysBetween(today, one.closes), said = `${left} ${left === 1 ? 'day' : 'days'}`;
    if (left < 0) against.push('It has closed.');
    else if (left < (rule.minDaysLeft || 0)) against.push(`It closes in ${said}, sooner than you want.`);
    else because.push(left === 0 ? 'It closes today.' : `It closes in ${said}.`);
  }
  return { fits: !against.length, because, against, unknown };
}

/**
 * The labels that may stand before each part. These are wordings that tender notices commonly use. They haven't been
 * checked against a real alert from any portal, so give your own once you have one.
 */
export const LABELS = {
  title: ['Title', 'Tender', 'Tender title', 'Tender description', 'Name of work', 'Name of the work', 'Items', 'Work description', 'Competition'],
  reference: ['Tender ID', 'Tender reference number', 'Tender ref no', 'Reference number', 'Tender no', 'NIT number', 'NIT no', 'Bid number', 'Bid no'],
  issuer: ['Organisation', 'Organisation chain', 'Organisation name', 'Department', 'Department name', 'Tender inviting authority', 'Buyer'],
  place: ['Location', 'Place', 'Work location', 'City', 'State'],
  category: ['Category', 'Tender category', 'Product category', 'Tender type'],
  value: ['Tender value', 'Estimated value', 'Estimated cost', 'Value', 'Estimated bid value'],
  closes: ['Closing date', 'Bid submission end date', 'Bid submission closing date', 'Bid end date', 'Last date', 'Due date', 'Entries close'],
  opens: ['Opening date', 'Bid opening date', 'Tender opening date'],
};

/** Every notice in text made of "Label: value" lines. A new one starts where a part that is already filled comes again. */
export function readNotices(text, seenIn, labels = LABELS) {
  const found = [];
  let now = {}, open = null;
  const close = () => { if (Object.keys(now).length) found.push(now); now = {}; open = null; };
  const split = (line) => {
    const at = line.indexOf(':');
    if (at <= 0) return null;
    const label = plain(line.slice(0, at).replace(/\(.*?\)|₹/g, ''));
    const part = Object.keys(labels).find((p) => labels[p].some((l) => plain(l) === label));
    return part ? [part, line.slice(at + 1).trim()] : null;
  };
  for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
    const hit = split(line);
    if (hit) {
      if (now[hit[0]] !== undefined) close();
      if (hit[1]) now[hit[0]] = hit[1];
      // A long title or a value of its own may run on to the next line.
      open = !hit[1] || hit[0] === 'title' ? hit[0] : null;
    } else if (!line || /^\p{L}[^:]{0,40}:(\s|$)/u.test(line)) open = null; // another label ends the part before it
    else if (open) { now[open] = [now[open], line].filter(Boolean).join(' '); if (open !== 'title') open = null; }
  }
  close();
  return found.filter((p) => p.title || p.reference).map((p) => notice({
    ...p, title: p.title || p.reference, value: p.value ? money(p.value) : null, closes: p.closes ? moment(p.closes) : null, opens: p.opens ? moment(p.opens) : null, seenIn,
  }));
}
