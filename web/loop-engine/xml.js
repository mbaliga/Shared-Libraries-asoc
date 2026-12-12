/* xml.js: the minimal XML 1.0 reader and writer the BPMN codec needs (bpmn.js). Dependency-free; the browser and Node both work.

   Reader, parseXml(text, options) -> { root }:
     - namespace-aware (Namespaces in XML 1.0): every element and attribute carries { prefix, local, ns }; an unbound prefix is an error.
     - NO document type declarations at all: '<!DOCTYPE' anywhere is refused (XmlError code XML-DOCTYPE), and so is every '<!'
       construct other than a comment or a CDATA section ('<!ENTITY', '<!ELEMENT', ...). With no DTD there are no external entities,
       no parameter entities and no entity expansion, so XXE and "billion laughs" cannot happen (review finding designer-09).
     - entity references: only the five predefined ones (&lt; &gt; &amp; &quot; &apos;) and character references (&#N; &#xH;).
       Any other '&name;' is XML-ENTITY.
     - line ends are normalized (CRLF and lone CR become LF, XML 1.0 §2.11); attribute values are normalized as XML 1.0 §3.3.3
       says for CDATA attributes: a literal tab, LF or CR becomes a space, a character reference keeps its character. That is why
       the writer escapes those three characters in attributes (escapeAttr) and CR in text (escapeText): a multi-line prompt then
       survives a write and a read unchanged, which Kotlin BpmnArchive's attribute writer did not manage.
     - comments and processing instructions are skipped; CDATA sections become text.
     - characters XML 1.0 forbids (C0 controls other than tab, LF and CR; U+FFFE, U+FFFF; lone surrogates) are XML-CHAR.
     - limits: options.maxBytes (UTF-16 length of the text, default 8 MiB, the package scan's document cap) and options.maxDepth
       (element nesting, default 256) give XML-LIMIT.
   Errors are XmlError { code, offset, message }.

   Writer: escapeText / escapeAttr / xmlName checks, and a tiny serializer for { name, attrs: [[qname, value]], children } trees.
   Strings XML 1.0 cannot carry at all (the forbidden characters above) throw XML-CHAR rather than being written lossy. */

export class XmlError extends Error {
  constructor(code, message, offset = null) { super(`${code}: ${message}${offset != null ? ` (offset ${offset})` : ''}`); this.name = 'XmlError'; this.code = code; this.offset = offset; }
}

export const XML_NS = 'http://www.w3.org/XML/1998/namespace';
export const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
export const DEFAULT_XML_LIMITS = Object.freeze({ maxBytes: 8 * 1024 * 1024, maxDepth: 256 });

// Forbidden in XML 1.0 documents (Char production): C0 controls except \t \n \r, U+FFFE, U+FFFF, and lone surrogates.
const FORBIDDEN_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const NAME_START = /[A-Za-z_:À-ÖØ-öø-˿Ͱ-ͽͿ-῿‌‍⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�\uD800-\uDBFF]/;
const NAME_CHAR = /[A-Za-z_:À-ÖØ-öø-˿Ͱ-ͽͿ-῿‌‍⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�\uD800-\uDFFF.0-9·̀-ͯ‿⁀-]/;
const NCNAME = /^[A-Za-z_À-ÖØ-öø-˿Ͱ-ͽͿ-῿‌‍⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�][A-Za-z_À-ÖØ-öø-˿Ͱ-ͽͿ-῿‌‍⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�.0-9·̀-ͯ‿⁀-]*$/;
const PREDEFINED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Whether `s` is an XML NCName (a name without a colon), as BPMN ids and extension attribute names must be. */
export const isNCName = (s) => typeof s === 'string' && NCNAME.test(s);

function charRef(body, offset) {
  const hex = body[1] === 'x';
  const digits = body.slice(hex ? 2 : 1);
  if (!(hex ? /^[0-9A-Fa-f]+$/ : /^[0-9]+$/).test(digits)) throw new XmlError('XML-SYNTAX', `bad character reference '&${body};'`, offset);
  const cp = parseInt(digits, hex ? 16 : 10);
  if (!(cp === 0x9 || cp === 0xA || cp === 0xD || (cp >= 0x20 && cp <= 0xD7FF) || (cp >= 0xE000 && cp <= 0xFFFD) || (cp >= 0x10000 && cp <= 0x10FFFF))) {
    throw new XmlError('XML-CHAR', `character reference '&${body};' names a character XML 1.0 forbids`, offset);
  }
  return String.fromCodePoint(cp);
}

/**
 * Parse an XML 1.0 document. Returns { root } where every element is
 *   { type: 'element', name, prefix, local, ns, attrs: [{ name, prefix, local, ns, value }], children: [element | { type: 'text', value }] }.
 */
export function parseXml(input, options = {}) {
  const limits = { ...DEFAULT_XML_LIMITS, ...(options || {}) };
  let s = String(input);
  if (s.length > limits.maxBytes) throw new XmlError('XML-LIMIT', `document is longer than ${limits.maxBytes} characters`);
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  s = s.replace(/\r\n?/g, '\n');
  const bad = FORBIDDEN_CHAR.exec(s);
  if (bad) throw new XmlError('XML-CHAR', `character U+${bad[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')} is not allowed in XML 1.0`, bad.index);
  // Refuse every DTD construct up front, wherever it is (the prolog, or smuggled into content).
  const dtd = /<!(?!--|\[CDATA\[)/.exec(s);
  if (dtd) {
    const doctype = /^<!DOCTYPE/i.test(s.slice(dtd.index));
    throw new XmlError(doctype ? 'XML-DOCTYPE' : 'XML-ENTITY', doctype ? 'document type declarations are not accepted (no DTD, no external entities)' : `'${s.slice(dtd.index, dtd.index + 10)}...' declarations are not accepted`, dtd.index);
  }
  let i = 0;
  const fail = (msg, code = 'XML-SYNTAX') => { throw new XmlError(code, msg, i); };
  const startsWith = (t) => s.startsWith(t, i);
  const ws = () => { while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n')) i++; };
  const name = () => {
    const start = i;
    if (i >= s.length || !NAME_START.test(s[i])) fail('expected a name');
    i++;
    while (i < s.length && NAME_CHAR.test(s[i])) i++;
    return s.slice(start, i);
  };
  const decode = (raw, at, attr) => {
    let out = '';
    for (let j = 0; j < raw.length; j++) {
      const c = raw[j];
      if (c === '&') {
        const end = raw.indexOf(';', j);
        if (end < 0) throw new XmlError('XML-SYNTAX', "unterminated '&' reference", at + j);
        const body = raw.slice(j + 1, end);
        if (body[0] === '#') out += charRef(body, at + j);
        else if (Object.prototype.hasOwnProperty.call(PREDEFINED, body)) out += PREDEFINED[body];
        else throw new XmlError('XML-ENTITY', `undefined entity '&${body};' (only the five predefined entities and character references are accepted)`, at + j);
        j = end;
      } else if (attr && (c === '\t' || c === '\n')) out += ' ';
      else if (attr && c === '<') throw new XmlError('XML-SYNTAX', "'<' in an attribute value", at + j);
      else out += c;
    }
    return out;
  };
  const skipComment = () => {
    const end = s.indexOf('-->', i + 4);
    if (end < 0) fail('unterminated comment');
    i = end + 3;
  };
  const skipPI = () => {
    const end = s.indexOf('?>', i + 2);
    if (end < 0) fail('unterminated processing instruction');
    i = end + 2;
  };
  const misc = () => {
    for (;;) {
      ws();
      if (startsWith('<!--')) skipComment();
      else if (startsWith('<?')) skipPI();
      else return;
    }
  };
  const split = (qn) => { const k = qn.indexOf(':'); return k < 0 ? [null, qn] : [qn.slice(0, k), qn.slice(k + 1)]; };
  const resolve = (prefix, scope, isAttr) => {
    if (prefix === 'xml') return XML_NS;
    if (prefix === 'xmlns') return XMLNS_NS;
    if (prefix == null) return isAttr ? null : (scope.get('') || null);
    if (!scope.has(prefix)) fail(`namespace prefix '${prefix}' is not bound`, 'XML-NAMESPACE');
    return scope.get(prefix);
  };

  const element = (parentScope, depth) => {
    if (depth > limits.maxDepth) fail(`elements nest deeper than ${limits.maxDepth}`, 'XML-LIMIT');
    i++; // '<'
    const qn = name();
    const rawAttrs = [];
    for (;;) {
      const before = i; ws();
      if (startsWith('/>') || s[i] === '>') break;
      if (i === before) fail("expected whitespace, '>' or '/>'");
      const an = name(); ws();
      if (s[i] !== '=') fail("expected '='"); i++; ws();
      const q = s[i];
      if (q !== '"' && q !== "'") fail('expected a quoted attribute value');
      const end = s.indexOf(q, i + 1);
      if (end < 0) fail('unterminated attribute value');
      const at = i + 1;
      const value = decode(s.slice(at, end), at, true);
      i = end + 1;
      if (rawAttrs.some((a) => a.name === an)) fail(`duplicate attribute '${an}'`);
      rawAttrs.push({ name: an, value });
    }
    const scope = new Map(parentScope);
    for (const a of rawAttrs) {
      if (a.name === 'xmlns') scope.set('', a.value);
      else if (a.name.startsWith('xmlns:')) {
        const p = a.name.slice(6);
        if (!a.value) fail(`namespace prefix '${p}' bound to an empty name`, 'XML-NAMESPACE');
        scope.set(p, a.value);
      }
    }
    const [prefix, local] = split(qn);
    const el = { type: 'element', name: qn, prefix, local, ns: resolve(prefix, scope, false), attrs: [], children: [] };
    const seen = new Set();
    for (const a of rawAttrs) {
      const [ap, al] = split(a.name);
      const ns = a.name === 'xmlns' ? XMLNS_NS : resolve(ap, scope, true);
      const key = `${ns}\u0000${al}`;
      if (seen.has(key)) fail(`attribute '${a.name}' repeats an expanded name`, 'XML-NAMESPACE');
      seen.add(key);
      el.attrs.push({ name: a.name, prefix: ap, local: a.name === 'xmlns' ? 'xmlns' : al, ns, value: a.value });
    }
    if (startsWith('/>')) { i += 2; return el; }
    i++; // '>'
    let text = '';
    const flush = () => { if (text) { el.children.push({ type: 'text', value: text }); text = ''; } };
    for (;;) {
      if (i >= s.length) fail(`element '${qn}' is not closed`);
      if (startsWith('</')) {
        i += 2;
        const en = name(); ws();
        if (en !== qn) fail(`'</${en}>' closes '<${qn}>'`);
        if (s[i] !== '>') fail("expected '>'"); i++;
        flush();
        return el;
      }
      if (startsWith('<!--')) { skipComment(); continue; }
      if (startsWith('<?')) { skipPI(); continue; }
      if (startsWith('<![CDATA[')) {
        const end = s.indexOf(']]>', i + 9);
        if (end < 0) fail('unterminated CDATA section');
        text += s.slice(i + 9, end); i = end + 3; continue;
      }
      if (s[i] === '<') { flush(); el.children.push(element(scope, depth + 1)); continue; }
      let j = s.indexOf('<', i); if (j < 0) j = s.length;
      const raw = s.slice(i, j);
      if (raw.includes(']]>')) fail("']]>' in text");
      text += decode(raw, i, false);
      i = j;
    }
  };

  if (startsWith('<?xml')) {
    const end = s.indexOf('?>', i);
    if (end < 0) fail('unterminated XML declaration');
    const decl = s.slice(i, end);
    const v = /version\s*=\s*["']([^"']*)["']/.exec(decl);
    if (v && v[1] !== '1.0') fail(`XML version ${v[1]} is not supported (1.0 only)`);
    i = end + 2;
  }
  misc();
  if (s[i] !== '<') fail('expected the root element');
  const root = element(new Map(), 1);
  misc();
  if (i !== s.length) fail('content after the root element');
  return { root };
}

// ───────────────────────── navigation helpers

export const elementsOf = (el, ns = undefined, local = undefined) => (el ? el.children.filter((c) => c.type === 'element' && (ns === undefined || c.ns === ns) && (local === undefined || c.local === local)) : []);
export const firstElement = (el, ns, local) => elementsOf(el, ns, local)[0] || null;
/** Concatenated text of an element's direct text children (comments are already gone; child elements are not included). */
export const textOf = (el) => (el ? el.children.filter((c) => c.type === 'text').map((c) => c.value).join('') : '');
/** Value of the attribute with this local name and namespace (null namespace: an unprefixed attribute), or null. */
export function attrOf(el, local, ns = null) {
  const a = el && el.attrs.find((x) => x.local === local && x.ns === ns);
  return a ? a.value : null;
}

// ───────────────────────── writer

function checkChars(s) {
  const bad = FORBIDDEN_CHAR.exec(s);
  if (bad) throw new XmlError('XML-CHAR', `character U+${bad[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')} cannot be written in XML 1.0`);
}

/** Text content: & < > escaped, and CR as &#13; so a read does not turn it into LF. */
export function escapeText(v) {
  const s = String(v); checkChars(s);
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
}

/** Attribute value (written in double quotes): & < > " escaped, and tab, LF and CR as character references so attribute-value
 *  normalization keeps them. */
export function escapeAttr(v) {
  const s = String(v); checkChars(s);
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/\t/g, '&#9;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');
}

/**
 * Serialize a tree of { name, attrs?: [[qname, value]], children?: [node | string] , text?: string }. A string child is text.
 * An element whose children are all elements is indented two spaces per level; one with text is written inline, so its text is
 * exactly what a reader gets back. Names are checked (QName: NCName or NCName ':' NCName).
 */
export function writeXml(root, { declaration = true } = {}) {
  const out = [];
  if (declaration) out.push('<?xml version="1.0" encoding="UTF-8"?>\n');
  const qname = (n) => { const parts = String(n).split(':'); if (parts.length > 2 || !parts.every(isNCName)) throw new XmlError('XML-NAME', `'${n}' is not an XML name`); return n; };
  const emit = (node, depth) => {
    const pad = '  '.repeat(depth);
    let open = `<${qname(node.name)}`;
    for (const [k, v] of node.attrs || []) if (v != null) open += ` ${qname(k)}="${escapeAttr(v)}"`;
    const kids = node.children || [];
    if (!kids.length) { out.push(`${pad}${open}/>\n`); return; }
    if (kids.some((k) => typeof k === 'string')) {
      out.push(`${pad}${open}>${kids.map((k) => (typeof k === 'string' ? escapeText(k) : inline(k))).join('')}</${node.name}>\n`);
      return;
    }
    out.push(`${pad}${open}>\n`);
    for (const k of kids) emit(k, depth + 1);
    out.push(`${pad}</${node.name}>\n`);
  };
  const inline = (node) => {
    let open = `<${qname(node.name)}`;
    for (const [k, v] of node.attrs || []) if (v != null) open += ` ${qname(k)}="${escapeAttr(v)}"`;
    const kids = node.children || [];
    if (!kids.length) return `${open}/>`;
    return `${open}>${kids.map((k) => (typeof k === 'string' ? escapeText(k) : inline(k))).join('')}</${node.name}>`;
  };
  emit(root, 0);
  return out.join('');
}
