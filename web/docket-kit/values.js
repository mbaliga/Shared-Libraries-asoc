// Checks an answer against its field, and puts it in the one form it is stored in: ISO dates, plain digits for money.
// Port of form-core's Values.kt; test/ holds the same cases.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LONG = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const pad = (n) => String(n).padStart(2, '0');

/** Digits of any script, such as Devanagari or Telugu, as 0 to 9. */
export function asciiDigits(text) {
  return String(text).replace(/\p{Nd}/gu, (c) => {
    const at = c.codePointAt(0);
    if (at < 128) return c;
    // Every script's ten digits stand in a row, so the zero is the first digit of the run.
    let zero = at;
    while (at - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
    return String((at - zero) % 10);
  });
}

function realDay(y, m, d) {
  const at = new Date(Date.UTC(y, m - 1, d));
  return y >= 1000 && at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
}
const monthOf = (word) => { const w = word.toLowerCase(); const i = MONTHS.indexOf(w); return (i >= 0 ? i : LONG.indexOf(w)) + 1; };

/** Day first, as India writes it, as "2027-01-31" or null. A two-digit year is refused, because it can be read two ways. */
export function date(text) {
  const t = asciiDigits(text).replace(/,/g, ' ').replace(/(\d)(st|nd|rd|th)\b/gi, '$1').replace(/\s+/g, ' ').trim();
  let m;
  if ((m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(t))) return realDay(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})$/.exec(t))) return realDay(+m[4], +m[3], +m[1]);
  if ((m = /^(\d{1,2})[ -]([a-z]+)[ -](\d{4})$/i.exec(t))) return monthOf(m[2]) ? realDay(+m[3], monthOf(m[2]), +m[1]) : null;
  if ((m = /^([a-z]+) (\d{1,2}) (\d{4})$/i.exec(t))) return monthOf(m[1]) ? realDay(+m[3], monthOf(m[1]), +m[2]) : null;
  return null;
}

/** A day and a time as "2027-01-11T18:00", or null. A day with no time closes at its start, so nobody is told they have longer than they do. */
export function moment(text) {
  const t = asciiDigits(text).replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const m = /^(.*?)(?:\s+(?:at )?(\d{1,2})[:.](\d\d)(?:[:.](\d\d))?\s*([ap])?\.?(?:m\.?)?(?:\s*\(?(?:IST|hrs?|hours)\.?\)?)?)?$/i.exec(t);
  const day = m && date(m[1]);
  if (!day) return null;
  if (m[2] === undefined) return `${day}T00:00`;
  let h = +m[2];
  if (m[5]) { if (h < 1 || h > 12) return null; h = (h % 12) + (m[5].toLowerCase() === 'p' ? 12 : 0); }
  return h > 23 || +m[3] > 59 ? null : `${day}T${pad(h)}:${m[3]}`;
}

/** Drops the zeros a decimal doesn't need: "1500.50" is "1500.5". */
const plainDecimal = (t) => { const [a, b = ''] = t.split('.'); const f = b.replace(/0+$/, ''); return (a.replace(/^(-?)0+(?=\d)/, '$1')) + (f ? '.' + f : ''); };
const NUMBER = /^-?\d[\d,]*(\.\d+)?$/;

export function number(text) {
  const t = asciiDigits(text).trim();
  return NUMBER.test(t) ? plainDecimal(t.replace(/,/g, '')) : null;
}

/** Moves a decimal's point [places] to the right, on the text itself, so no figure is rounded. */
function shift(t, places) {
  const [a, b = ''] = t.split('.');
  const f = b.padEnd(places, '0');
  return plainDecimal(a + f.slice(0, places) + (f.length > places ? '.' + f.slice(places) : ''));
}

const MONEY = /^(?:₹|rs\.?|inr|rupees)?\s*(\d[\d,]*(?:\.\d+)?)\s*(lakhs?|lacs?|crores?|crs?\.?)?\.?\s*(?:rupees)?\s*(?:\/-)?\s*(?:only)?$/i;
/** "₹ 1,20,000", "Rs. 1.2 lakh" and "3 crore" as plain rupees in digits, or null. */
export function money(text) {
  const m = MONEY.exec(asciiDigits(text).trim());
  if (!m) return null;
  const unit = (m[2] || '').toLowerCase();
  return shift(m[1].replace(/,/g, ''), unit.startsWith('la') ? 5 : unit ? 7 : 0);
}

/** An Indian mobile or landline as ten digits, or a foreign number with its plus sign. */
function phone(text) {
  const t = asciiDigits(text);
  if (!/^[\d+\-() .]+$/.test(t)) return null;
  const d = t.replace(/\D/g, '');
  if (t.startsWith('+') && !d.startsWith('91')) return d.length >= 7 && d.length <= 15 ? '+' + d : null;
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d.length === 10 ? d : null;
}

const BASE36 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** The 15th character of a GSTIN, worked out from the first 14. */
export function gstinCheckCharacter(first14) {
  const sum = [...first14].reduce((s, c, i) => { const p = BASE36.indexOf(c) * (i % 2 ? 2 : 1); return s + Math.floor(p / 36) + (p % 36); }, 0);
  return BASE36[(36 - (sum % 36)) % 36];
}

const good = (value) => ({ ok: true, value });
const bad = (reason) => ({ ok: false, reason });

/** `{ ok: true, value }` in the form it is stored in, or `{ ok: false, reason }` with a sentence for the person. */
export function check(field, raw) {
  const text = String(raw ?? '').trim().replace(/\s+/g, ' ');
  const { label } = field;
  if (!text) return bad(`${label} is empty.`);
  const or = (value, reason) => (value === null ? bad(reason) : good(value));
  let typed;
  switch (field.type || 'TEXT') {
    case 'TEXT': typed = good(text); break;
    case 'NUMBER': typed = or(number(text), `${label} should be a number.`); break;
    case 'MONEY': typed = or(money(text), `${label} should be an amount in rupees.`); break;
    case 'DATE': typed = or(date(text), `${label} should be a date, day first.`); break;
    case 'EMAIL': typed = or(/^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/.test(text) ? text : null, `${label} doesn't look like an email address.`); break;
    case 'PHONE': typed = or(phone(text), `${label} doesn't look like a phone number.`); break;
    case 'CHOICE': typed = or(field.choices.find((c) => c.toLowerCase() === text.toLowerCase()) ?? null, `${label} should be one of: ${field.choices.join(', ')}.`); break;
    case 'YES_NO': typed = or({ yes: 'yes', y: 'yes', true: 'yes', no: 'no', n: 'no', false: 'no' }[text.toLowerCase()] ?? null, `${label} should be yes or no.`); break;
    default: return bad(`${label} is for the person to complete.`);
  }
  return typed.ok ? format(field, typed.value) : typed;
}

function format(field, value) {
  const up = value.toUpperCase().replace(/ /g, '');
  const { label } = field;
  switch (field.check) {
    case 'PAN': return /^[A-Z]{5}\d{4}[A-Z]$/.test(up) ? good(up) : bad(`${label} should be a PAN, like ABCDE1234F.`);
    case 'GSTIN':
      if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(up)) return bad(`${label} should be a 15-character GSTIN.`);
      return gstinCheckCharacter(up.slice(0, 14)) === up[14] ? good(up) : bad(`${label} has a wrong character. Its last one doesn't match the rest.`);
    case 'UDYAM': return /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/.test(up) ? good(up) : bad(`${label} should look like UDYAM-TS-00-0000000.`);
    case 'PIN_CODE': { const pin = asciiDigits(up); return /^[1-9]\d{5}$/.test(pin) ? good(pin) : bad(`${label} should be a 6-digit PIN code.`); }
    default: return good(value);
  }
}
