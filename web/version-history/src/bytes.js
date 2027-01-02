// Bytes: SHA-1, hex, zlib. SHA-1 is written out because crypto.subtle is missing on a page opened over plain http (a phone on the local
// network), and Git names every object by it. Compression uses the browser's own streams.
const enc = new TextEncoder(), dec = new TextDecoder();
export const utf8 = (s) => enc.encode(s), text = (b) => dec.decode(b);
export function concat(list) { let n = 0; for (const a of list) n += a.length; const out = new Uint8Array(n); n = 0; for (const a of list) { out.set(a, n); n += a.length; } return out; }
export const hex = (b) => { let s = ''; for (const x of b) s += (x < 16 ? '0' : '') + x.toString(16); return s; };
export const unhex = (s) => { const b = new Uint8Array(s.length / 2); for (let i = 0; i < b.length; i++) b[i] = parseInt(s.substr(i * 2, 2), 16); return b; };
export const base64 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768)); return btoa(s); };
export const unbase64 = (s) => Uint8Array.from(atob(s.replace(/\s/g, '')), (c) => c.charCodeAt(0));

/** SHA-1 of the given pieces, one after the other, as 20 bytes. */
export function sha1(...parts) {
  const m = parts.length === 1 ? parts[0] : concat(parts), n = m.length, w = new Int32Array(80), end = new Uint8Array(((n % 64) < 56 ? 64 : 128));
  const full = n - (n % 64); end.set(m.subarray(full)); end[n % 64] = 0x80; const dv = new DataView(end.buffer); dv.setUint32(end.length - 8, Math.floor(n / 536870912)); dv.setUint32(end.length - 4, (n << 3) >>> 0);
  let h0 = 0x67452301, h1 = 0xefcdab89 | 0, h2 = 0x98badcfe | 0, h3 = 0x10325476, h4 = 0xc3d2e1f0 | 0;
  const block = (b, o) => {
    for (let i = 0; i < 16; i++, o += 4) w[i] = (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
    for (let i = 16; i < 80; i++) { const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (x << 1) | (x >>> 31); }
    let a = h0, b1 = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? ((b1 & c) | (~b1 & d)) + 0x5a827999 : i < 40 ? (b1 ^ c ^ d) + 0x6ed9eba1 : i < 60 ? ((b1 & c) | (b1 & d) | (c & d)) + 0x8f1bbcdc : (b1 ^ c ^ d) + 0xca62c1d6;
      const t = (((a << 5) | (a >>> 27)) + f + e + w[i]) | 0; e = d; d = c; c = (b1 << 30) | (b1 >>> 2); b1 = a; a = t;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b1) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  };
  for (let o = 0; o < full; o += 64) block(m, o); for (let o = 0; o < end.length; o += 64) block(end, o);
  const out = new DataView(new ArrayBuffer(20)); [h0, h1, h2, h3, h4].forEach((x, i) => out.setInt32(i * 4, x)); return new Uint8Array(out.buffer);
}

async function pipe(bytes, stream) { const w = stream.writable.getWriter(); w.write(bytes).catch(() => {}); w.close().catch(() => {}); return new Uint8Array(await new Response(stream.readable).arrayBuffer()); }
export const deflate = (b) => pipe(b, new CompressionStream('deflate')); // "deflate" is the zlib format, the one Git uses
export const inflate = (b) => pipe(b, new DecompressionStream('deflate'));

// ── A second inflate, for packs: there one zlib stream follows another with no lengths, and the browser's does not say where a stream ended.
const LEN = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258], LX = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DST = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577], DX = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
/** A lookup table for a set of code lengths: table[bits, low bit first] = symbol << 4 | length. */
function huff(lens) {
  let max = 1; for (const l of lens) if (l > max) max = l; const t = new Uint32Array(1 << max), next = [0], count = new Array(max + 1).fill(0); for (const l of lens) if (l) count[l]++;
  for (let i = 1, c = 0; i <= max; i++) { next[i] = c = (c + (i > 1 ? count[i - 1] : 0)) << 1; }
  lens.forEach((l, s) => { if (!l) return; let c = next[l]++, r = 0; for (let i = 0; i < l; i++) { r = (r << 1) | (c & 1); c >>= 1; } for (let i = r; i < t.length; i += 1 << l) t[i] = (s << 4) | l; }); return { t, mask: t.length - 1 };
}
let FIX = null;
/** Inflates the zlib stream at `at`, whose size is known: { data, end } where `end` is the first byte after it. */
export function inflateAt(b, at, size) {
  const bad = () => { throw new Error('This Git data is damaged.'); }, out = new Uint8Array(size); let p = at + 2, o = 0, hold = 0, n = 0; if ((b[at] & 15) !== 8 || ((b[at] << 8) | b[at + 1]) % 31 || b[at + 1] & 32) bad();
  const need = (k) => { while (n < k) { hold += (b[p++] || 0) * 2 ** n; n += 8; } }, bits = (k) => { if (!k) return 0; need(k); const v = hold % 2 ** k; hold = Math.floor(hold / 2 ** k); n -= k; return v; };
  const sym = (h) => { need(15); const e = h.t[(hold & 0x7fff) & h.mask]; if (!e) bad(); const l = e & 15; hold = Math.floor(hold / 2 ** l); n -= l; return e >>> 4; };
  for (let last = 0; !last;) {
    if (p > b.length + 8) bad(); last = bits(1); const type = bits(2);
    if (type === 0) { p -= n >> 3; hold = n = 0; const l = b[p] | (b[p + 1] << 8); if (l !== (~(b[p + 2] | (b[p + 3] << 8)) & 0xffff) || o + l > size) bad(); out.set(b.subarray(p + 4, p + 4 + l), o); p += 4 + l; o += l; continue; }
    if (type === 3) bad(); let L, D;
    if (type === 1) { FIX = FIX || [huff([...Array(288).keys()].map((i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8))), huff(Array(30).fill(5))]; [L, D] = FIX; } else {
      const hl = bits(5) + 257, hd = bits(5) + 1, hc = bits(4) + 4, cl = Array(19).fill(0); for (let i = 0; i < hc; i++) cl[ORDER[i]] = bits(3); const H = huff(cl), lens = [];
      while (lens.length < hl + hd) { const s = sym(H); if (s < 16) lens.push(s); else { const v = s === 16 ? lens.at(-1) : 0, r = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7); for (let i = 0; i < r; i++) lens.push(v); } }
      L = huff(lens.slice(0, hl)); D = huff(lens.slice(hl, hl + hd));
    }
    for (;;) { const s = sym(L); if (s < 256) { if (o >= size) bad(); out[o++] = s; continue; } if (s === 256) break; const l = LEN[s - 257] + bits(LX[s - 257]), d = sym(D), dist = DST[d] + bits(DX[d]); if (dist > o || o + l > size || !l) bad(); for (let i = 0; i < l; i++, o++) out[o] = out[o - dist]; }
  }
  const end = p - (n >> 3) + 4; if (o !== size || end > b.length) bad(); return { data: out, end }; // 4 = the Adler sum; the caller checks the object's SHA-1 instead
}
