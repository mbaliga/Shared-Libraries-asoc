// A form and the answers it has so far. Port of form-core's Form.kt and FilledForm.kt. Every change gives a new form.
import { check } from './values.js';

/** A signature or a declaration: only the person may answer it, whatever is saved, heard or read. */
export const personOnly = (field) => field.type === 'DECLARATION' || field.type === 'SIGNATURE';

/** `{ id, title, fields: [{ id, label, type, required, group, savedAs, alsoCalled, choices, check }] }`, checked. */
export function formSpec(id, title, fields) {
  const seen = new Set();
  for (const f of fields) {
    if (!f.id || !f.label) throw new Error(`form ${id} has a field with no id or label`);
    if (seen.has(f.id)) throw new Error(`form ${id} repeats the field id ${f.id}`);
    if (f.type === 'CHOICE' && !(f.choices?.length >= 2)) throw new Error(`field ${f.id} needs at least two choices`);
    seen.add(f.id);
  }
  return { id, title, fields: fields.map((f) => ({ type: 'TEXT', alsoCalled: [], savedAs: f.id, ...f })) };
}

const trusted = (source) => source === 'TYPED' || source === 'SAVED';

export class FilledForm {
  constructor(spec, answers = {}) { this.spec = spec; this.answers = answers; }

  /** A new form with every answer that `book(key)` has saved for it. */
  static from(spec, book = () => null) {
    return spec.fields.reduce((form, f) => { const v = book(f.savedAs); return v?.trim() ? form.with(f.id, { value: v, source: 'SAVED' }) : form; }, new FilledForm(spec));
  }

  /**
   * This form with `{ value, source, confirmed, evidence, confidence }` for [id]. An answer nobody has confirmed never
   * replaces a confirmed one, and a signature or declaration is never filled: both give the form back unchanged.
   */
  with(id, answer) {
    const field = this.spec.fields.find((f) => f.id === id);
    if (!field) throw new Error(`form ${this.spec.id} has no field ${id}`);
    const confirmed = answer.confirmed ?? trusted(answer.source);
    if (personOnly(field) || (this.answers[id]?.confirmed && !confirmed)) return this;
    const checked = check(field, answer.value);
    const value = checked.ok ? checked.value : String(answer.value).trim();
    return value ? new FilledForm(this.spec, { ...this.answers, [id]: { ...answer, confirmed, value } }) : this;
  }

  /** Agreed to by the person. An answer with a problem can't be agreed to. */
  confirm(id) {
    if (!this.answers[id] || this.problems.some((p) => p.field.id === id)) return this;
    return new FilledForm(this.spec, { ...this.answers, [id]: { ...this.answers[id], confirmed: true } });
  }

  get missing() { return this.spec.fields.filter((f) => f.required && !personOnly(f) && !this.answers[f.id]); }
  get forThePerson() { return this.spec.fields.filter(personOnly); }
  get toConfirm() { return this.spec.fields.filter((f) => this.answers[f.id]?.confirmed === false); }
  get problems() {
    return this.spec.fields.flatMap((field) => {
      const a = this.answers[field.id];
      const c = a && check(field, a.value);
      return c && !c.ok ? [{ field, reason: c.reason }] : [];
    });
  }
  /** True when all that is left is the person's own part. */
  get ready() { return !this.missing.length && !this.toConfirm.length && !this.problems.length; }

  /** Plain text, a line for each question. What is unanswered or unchecked is said, so nobody takes silence for an answer. */
  toText() {
    return [this.spec.title, ...this.spec.fields.flatMap((f) => {
      const a = this.answers[f.id];
      const said = personOnly(f) ? '(for you to complete)' : !a ? (f.required ? '(not answered)' : null) : a.confirmed ? a.value : `${a.value} (not checked)`;
      return said === null ? [] : [`${f.label}: ${said}`];
    })].join('\n');
  }
}
