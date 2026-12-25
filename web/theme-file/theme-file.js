// The browser twin of the Kotlin :theme-file module. Same file format, same answers, same words:
// both run the cases in theme-file/src/test/resources/theme-cases.json. No DOM, no dependencies.
//
//   { "version": 1, "name": "Pond", "colors": { "light": { …eight colours… }, "dark": { …the same… } } }
//
// Format: https://asystemofcells.dev/themes/

export const VERSION = 1;
/** Anything larger is not a theme. */
export const MAX_BYTES = 64 * 1024;
/** WCAG AA for body text. */
export const READABLE = 4.5;
export const COLOR_KEYS = Object.freeze([
  'primary', 'secondary', 'tertiary', 'background', 'surface', 'surfaceVariant', 'onBackground', 'onSurface',
]);

const GROUNDS = new Set(['background', 'surface', 'surfaceVariant']);
const HEX = /^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;
const MAX_NAME = 80;

class Refused extends Error {
  constructor(reason, field) {
    super(reason);
    this.field = field;
  }
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const missing = (field) => new Refused(`"${field}" is missing.`, field);

/** Cuts long text without leaving half an emoji at the end. */
function shorten(text, most) {
  const cut = text.slice(0, most);
  return cut.length < text.length && /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Never throws. Returns `{ ok: true, theme: { version, name, light, dark, hardToRead } }`, where each
 * colour is ready for CSS, or `{ ok: false, reason, field }` where `reason` names the one thing to fix.
 */
export function parseTheme(raw) {
  try {
    return { ok: true, theme: read(raw) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message, field: e.field };
    if (e instanceof SyntaxError) return { ok: false, reason: "This isn't a theme file. It should be JSON.", field: null };
    throw e;
  }
}

/** The theme in `raw`, or null: for a stored value, where there is nobody to tell why. */
export function parseThemeOrNull(raw) {
  if (typeof raw !== 'string') return null;
  const result = parseTheme(raw);
  return result.ok ? result.theme : null;
}

function read(raw) {
  if (raw.length > MAX_BYTES) throw new Refused('This file is too big to be a theme.', null);
  const root = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!isObject(root)) throw new Refused("This isn't a theme file. It should be one JSON object.", null);

  if (!Object.hasOwn(root, 'version')) throw missing('version');
  if (root.version !== VERSION) throw new Refused(wrongVersion(root.version), 'version');

  const name = typeof root.name === 'string' ? root.name.trim() : '';
  if (!name) throw missing('name');
  if (!isObject(root.colors)) throw missing('colors');
  const light = half(root.colors, 'light');
  const dark = half(root.colors, 'dark');
  const hardToRead = [light, dark].some(
    (c) => contrast(c.onBackground, c.background) < READABLE || contrast(c.onSurface, c.surface) < READABLE,
  );
  return { version: VERSION, name: shorten(name, MAX_NAME), light, dark, hardToRead };
}

function wrongVersion(version) {
  return Number.isInteger(version) && Math.abs(version) < 1e9
    ? `This file is version ${version}. This app reads version ${VERSION}.`
    : `"version" should be the number ${VERSION}.`;
}

function half(colors, which) {
  const values = colors[which];
  if (!isObject(values)) throw missing(`colors.${which}`);
  const out = {};
  for (const key of COLOR_KEYS) {
    const field = `colors.${which}.${key}`;
    const value = values[key];
    if (value === undefined || value === null) throw missing(field);
    if (typeof value !== 'string') throw new Refused(`"${field}" should be text like "#2F6B4F".`, field);
    if (!HEX.test(value)) throw new Refused(`"${field}" is "${shorten(value, 20)}". Write it as #RRGGBB.`, field);
    out[key] = css(value, GROUNDS.has(key));
  }
  return out;
}

/** The file puts alpha first (#AARRGGBB) and CSS puts it last. A ground is never see-through. */
function css(hex, opaque) {
  if (hex.length === 7) return hex.toLowerCase();
  const rgb = `#${hex.slice(3)}`;
  const alpha = hex.slice(1, 3);
  return (opaque || /^ff$/i.test(alpha) ? rgb : rgb + alpha).toLowerCase();
}

/** Relative luminance as WCAG defines it, for a `#rrggbb` or `#rrggbbaa` colour. Alpha is ignored. */
export function luminance(color) {
  const linear = (from) => {
    const c = parseInt(color.slice(from, from + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

/** WCAG contrast, 1 for the same colour to 21 for black on white. */
export function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Near-black or white, whichever reads better on `fill`. */
export function inkOn(fill) {
  return contrast('#111114', fill) >= contrast('#ffffff', fill) ? '#111114' : '#ffffff';
}
