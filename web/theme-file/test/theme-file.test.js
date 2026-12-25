import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_BYTES, contrast, inkOn, parseTheme, parseThemeOrNull } from '../theme-file.js';

const cases = JSON.parse(
  readFileSync(new URL('../../../theme-file/src/test/resources/theme-cases.json', import.meta.url), 'utf8'),
);

/** Back from CSS order to the file's own #AARRGGBB, to compare with the cases. */
const argb = (css) => `#${(css.slice(7) || 'ff') + css.slice(1, 7)}`.toUpperCase();

assert.ok(cases.length > 40, 'the shared cases were not found');
for (const c of cases) {
  test(c.case, () => {
    const result = parseTheme(c.text);
    if ('reason' in c) {
      assert.deepEqual(result, { ok: false, reason: c.reason, field: c.field });
      return;
    }
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.theme.name, c.name);
    assert.equal(result.theme.hardToRead, c.hardToRead);
    for (const [path, want] of Object.entries(c.argb ?? {})) {
      const [half, key] = path.split('.');
      assert.equal(argb(result.theme[half][key]), want, path);
    }
  });
}

test('a file too big to be a theme', () => {
  assert.equal(parseTheme(cases[0].text + ' '.repeat(MAX_BYTES)).reason, 'This file is too big to be a theme.');
});

test('a stored value that no longer reads gives no theme', () => {
  for (const stored of [null, undefined, '', '{broken']) assert.equal(parseThemeOrNull(stored), null);
  assert.equal(parseThemeOrNull(cases[0].text).name, 'Pond');
});

test('colour arithmetic', () => {
  assert.ok(Math.abs(contrast('#000000', '#ffffff') - 21) < 0.001);
  assert.equal(inkOn('#1f3354'), '#ffffff');
  assert.equal(inkOn('#8fd9b0'), '#111114');
});
