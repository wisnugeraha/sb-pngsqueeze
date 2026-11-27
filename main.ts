// PNG squeeze: lossless PNG re-encoder.
// Strategy: decode the stored RGBA PNG, reduce the colour form (palette <=256,
// grey / grey+alpha / RGB / RGBA, single transparent key via tRNS), choose the
// per-row PNG filters (fixed, minsum, fewest-pairs, brute-force by real deflate
// cost with 32 KiB of context), screen every candidate with zlib level 6, and
// write the winner with zlib level 9 (default + filtered strategies, smallest).
// PNG codec, filter and screen pieces are adapted from the kit's own MIT code
// (program/generator/subject/png.mjs, program/generator/subject/scale.mjs and
// baselines/fixed-paeth, make.fun / pngjs). No network, no clock, no env input:
// the same input always writes the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------- PNG codec (kit png.mjs) ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
const fail = (why) => ({ ok: false, why });
function decodePng(bytes, expect = null) {
  if (!(bytes instanceof Uint8Array)) return fail('it is not bytes');
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('no PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('bad chunk type');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNKS.includes(type)) return fail('chunk ' + type + ' not read');
    if (header === null && type !== 'IHDR') return fail('first chunk not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('IHDR twice');
      if (len !== 13) return fail('IHDR not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) return fail('zero size');
      if (expect !== null && (header.width !== expect.width || header.height !== expect.height)) return fail('wrong size');
      if (header.depth !== 8) return fail('bit depth not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail('bad colour type');
      if (header.compression !== 0 || header.filter !== 0) return fail('bad compression/filter method');
      if (header.interlace !== 0) return fail('interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('PLTE twice');
      if (header.colourType !== 3) return fail('PLTE with wrong colour type');
      if (idat.length > 0) return fail('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('tRNS twice');
      if (idat.length > 0) return fail('tRNS after IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return fail('tRNS before PLTE');
        if (len > palette.length / 3) return fail('tRNS longer than palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('bad tRNS length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('tRNS sample over 255');
      } else return fail('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('IDAT not in a row');
      if (header.colourType === 3 && palette === null) return fail('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('IEND not empty');
      ended = true;
    }
  }
  if (!ended) return fail('no IEND');
  if (idat.length === 0) return fail('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail('IDAT does not inflate: ' + String(err && err.message).split('\n')[0]);
  }
  if (raw.length !== expected) return fail('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail('row ' + y + ' filter ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---------- colour-form screen (kit scale.mjs) ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Screen every form/filter choice at zlib level 6; keep the best few by bytes.
function screenAll(rgba, width, height) {
  const ranked = [];
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      ranked.push({ form, choice, data, bytes });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  return ranked;
}

// ---------- optimal-parsing deflate (zopfli-lite) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(259);
for (let len = 3; len <= 258; len++) {
  let c = 28;
  while (c > 0 && LEN_BASE[c] > len) c--;
  LEN_CODE[len] = c;
}
const DIST_CODE = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let c = 29;
  while (c > 0 && DIST_BASE[c] > d) c--;
  DIST_CODE[d] = c;
}
const FIXED_LIT = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);


function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}


// ---- Huffman lengths, length-limited ----
// A plain Huffman tree is always a complete prefix code (Kraft == 1), so to
// limit the depth we shrink the frequencies (halving, floored at 1) and
// rebuild until the tree fits. Shrinking eventually makes every frequency 1,
// whose tree is at most ceil(log2(n)) deep, so this always terminates.
function huffmanTreeLengths(freqs) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  let nodes = syms.map((s) => ({ freq: freqs[s], sym: s }));
  nodes.sort((a, b) => a.freq - b.freq || a.sym - b.sym);
  while (nodes.length > 1) {
    const a = nodes.shift();
    const b = nodes.shift();
    const parent = { freq: a.freq + b.freq, left: a, right: b };
    let at = 0;
    while (at < nodes.length && nodes[at].freq < parent.freq) at++;
    nodes.splice(at, 0, parent);
  }
  const walk = (node, depth) => {
    if (node.sym !== undefined) { lengths[node.sym] = depth; return; }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(nodes[0], 0);
  return lengths;
}

function huffmanLengths(freqs, maxBits) {
  let f = freqs;
  for (let round = 0; round < 40; round++) {
    const lengths = huffmanTreeLengths(f);
    let mx = 0;
    for (const l of lengths) if (l > mx) mx = l;
    if (mx <= maxBits) return lengths;
    const g = new Int32Array(f.length);
    for (let i = 0; i < f.length; i++) g[i] = f[i] > 0 ? Math.max(1, f[i] >> 1) : 0;
    f = g;
  }
  const uniform = new Int32Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) if (freqs[i] > 0) uniform[i] = 1;
  return huffmanTreeLengths(uniform);
}

function canonicalCodes(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  // DEFLATE writes Huffman codes most-significant-bit first while the bit
  // writer packs least-significant-bit first, so reverse each code's bits
  // (zlib's bi_reverse) before writing.
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) {
      let c = nextCode[l]++;
      let r = 0;
      for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>>= 1; }
      codes[i] = r;
    }
  }
  return codes;
}


class BitWriter {
  constructor(buf) { this.buf = buf; this.pos = 0; this.acc = 0; this.cnt = 0; }
  write(v, n) {
    this.acc |= (v & ((1 << n) - 1)) << this.cnt;
    this.cnt += n;
    while (this.cnt >= 8) { this.buf[this.pos++] = this.acc & 0xff; this.acc >>>= 8; this.cnt -= 8; }
  }
  flush() { if (this.cnt > 0) { this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.cnt = 0; } }
}


// ---- LZ77 match search (per block; matches never cross a block) ----
// Lazy: every position is inserted into the hash chains as the parser
// advances, but the (expensive) chain walk runs only for positions the parser
// actually visits, and its result is cached for the second parse pass.
const HASH_SIZE = 1 << 15;
const HASH_MASK = HASH_SIZE - 1;

class Matcher {
  constructor(data, start, end, maxChain) {
    this.d = data;
    this.start = start;
    this.n = end - start;
    this.maxChain = maxChain;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(this.n).fill(-1);
    this.lenA = new Uint16Array(this.n);
    this.distA = new Uint16Array(this.n);
    this.lenB = new Uint16Array(this.n);
    this.distB = new Uint16Array(this.n);
    this.done = new Uint8Array(this.n);
    this.inserted = -1;
  }
  insertUpTo(i) {
    const d = this.d;
    const start = this.start;
    for (let k = this.inserted + 1; k <= i; k++) {
      if (k + 2 < this.n) {
        const pos = start + k;
        const h = ((d[pos] << 10) ^ (d[pos + 1] << 5) ^ d[pos + 2]) & HASH_MASK;
        this.prev[k] = this.head[h];
        this.head[h] = k;
      }
      this.inserted = k;
    }
  }
  // Ensure the match at relative position i is computed and cached; read the
  // result from lenA/distA/lenB/distB directly (no allocation per call).
  ensure(i) {
    if (this.done[i]) return;
    this.done[i] = 1;
    if (i + 2 >= this.n) return;
    this.insertUpTo(i);
    const d = this.d;
    const pos = this.start + i;
    const maxLen = Math.min(258, this.n - i);
    let bestLen = 2, bestDist = 0;
    let bestCost = Infinity, costLen = 0, costDist = 0;
    let j = this.prev[i];
    let steps = 0;
    while (j >= 0 && steps < this.maxChain) {
      const dist = i - j;
      if (dist > 32768) break;
      const jp = this.start + j;
      if (bestLen < maxLen && d[jp + bestLen] !== d[pos + bestLen]) { j = this.prev[j]; steps++; continue; }
      if (d[jp] !== d[pos] || d[jp + 1] !== d[pos + 1] || d[jp + 2] !== d[pos + 2]) { j = this.prev[j]; steps++; continue; }
      let len = 3;
      while (len < maxLen && d[jp + len] === d[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= maxLen) break;
      }
      if (len >= 3) {
        const c = FIXED_LIT[257 + LEN_CODE[len]] + LEN_EXTRA[LEN_CODE[len]] + FIXED_DIST[DIST_CODE[dist]] + DIST_EXTRA[DIST_CODE[dist]];
        if (c < bestCost) { bestCost = c; costLen = len; costDist = dist; }
      }
      j = this.prev[j];
      steps++;
    }
    if (bestLen >= 3) { this.lenA[i] = bestLen; this.distA[i] = bestDist; }
    if (costLen >= 3) { this.lenB[i] = costLen; this.distB[i] = costDist; }
  }
  longestAt(i) {
    this.ensure(i);
    return Math.max(this.lenA[i], this.lenB[i]);
  }
}


// ---- optimal-parsing (DP) parse of one block under a cost model ----
// At each position the DP chooses literal or one of the matcher's two
// candidates (longest, cheapest-under-fixed-costs) by total bit cost, so the
// segmentation is optimal over those options. Two cost-model iterations.
function dpParse(data, start, end, m, litLen, distLen) {
  const n = end - start;
  const lenCost = new Int32Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[257 + LEN_CODE[l]] + LEN_EXTRA[LEN_CODE[l]];
  const distCost = new Int32Array(32769);
  for (let dd = 1; dd <= 32768; dd++) distCost[dd] = distLen[DIST_CODE[dd]] + DIST_EXTRA[DIST_CODE[dd]];
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int16Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  const d = data;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const lit = ci + litLen[d[start + i]];
    if (lit < cost[i + 1]) { cost[i + 1] = lit; choiceLen[i + 1] = 0; }
    m.ensure(i);
    const la = m.lenA[i], da = m.distA[i], lb = m.lenB[i], db = m.distB[i];
    if (la >= 3) {
      const c = ci + lenCost[la] + distCost[da];
      if (c < cost[i + la]) { cost[i + la] = c; choiceLen[i + la] = la; choiceDist[i + la] = da; }
    }
    if (lb >= 3 && lb !== la) {
      const c = ci + lenCost[lb] + distCost[db];
      if (c < cost[i + lb]) { cost[i + lb] = c; choiceLen[i + lb] = lb; choiceDist[i + lb] = db; }
    }
  }
  // Backtrack from n to 0, writing symbols directly into typed arrays.
  let cnt = 0;
  for (let j = n; j > 0;) { const L = choiceLen[j]; j -= L === 0 ? 1 : L; cnt++; }
  const nsym = cnt + 1;
  const syms = new Int32Array(nsym);
  const dists = new Int32Array(nsym);
  const lens = new Int32Array(nsym);
  let k = cnt - 1;
  for (let j = n; j > 0;) {
    const L = choiceLen[j];
    if (L === 0) { syms[k] = d[start + j - 1]; dists[k] = 0; lens[k] = 0; j -= 1; }
    else { syms[k] = 257 + LEN_CODE[L]; dists[k] = choiceDist[j]; lens[k] = L; j -= L; }
    k--;
  }
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let t = 0; t < cnt; t++) {
    litFreq[syms[t]]++;
    if (syms[t] > 256) distFreq[DIST_CODE[dists[t]]]++;
  }
  syms[cnt] = 256; dists[cnt] = 0; lens[cnt] = 0; litFreq[256]++;
  return { syms, dists, lens, litFreq, distFreq };
}


// ---- emit one dynamic-Huffman block ----
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(bw, isFinal, parsed, litLen, distLen) {
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2);
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 1; i--) if (distLen[i] > 0) { hdist = i + 1; break; }
  const seqLen = hlit + hdist;
  const seq = new Uint8Array(seqLen);
  seq.set(litLen.subarray(0, hlit), 0);
  seq.set(distLen.subarray(0, hdist), hlit);
  const ops = [];
  const clFreq = new Int32Array(19);
  let p = 0;
  while (p < seqLen) {
    const v = seq[p];
    if (v === 0) {
      let run = 0;
      while (p + run < seqLen && seq[p + run] === 0) run++;
      p += run;
      while (run >= 11) { const k = Math.min(run, 138); ops.push([18, k - 11, 7]); clFreq[18]++; run -= k; }
      if (run >= 3) { ops.push([17, run - 3, 3]); clFreq[17]++; run = 0; }
      while (run-- > 0) { ops.push([0, 0, 0]); clFreq[0]++; }
    } else {
      ops.push([v, 0, 0]); clFreq[v]++; p++;
      let run = 0;
      while (p + run < seqLen && seq[p + run] === v) run++;
      p += run;
      while (run >= 3) { const k = Math.min(run, 6); ops.push([16, k - 3, 2]); clFreq[16]++; run -= k; }
      while (run-- > 0) { ops.push([v, 0, 0]); clFreq[v]++; }
    }
  }
  const clLen = huffmanLengths(clFreq, 7);
  let used = 0;
  for (let i = 0; i < 19; i++) if (clLen[i] > 0) used++;
  if (used === 1) { for (let i = 0; i < 19; i++) if (clLen[i] > 0) clLen[i] = 1; for (let i = 0; i < 19; i++) if (clLen[i] === 0) { clLen[i] = 1; break; } }
  else if (used === 0) { clLen[0] = 1; clLen[1] = 1; }
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLen[CLEN_ORDER[i]] > 0) { hclen = i + 1; break; }
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  const clCode = canonicalCodes(clLen);
  for (let i = 0; i < hclen; i++) bw.write(clLen[CLEN_ORDER[i]], 3);
  for (const [s, e, eb] of ops) { bw.write(clCode[s], clLen[s]); if (eb > 0) bw.write(e, eb); }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const { syms, dists, lens } = parsed;
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    bw.write(litCode[s], litLen[s]);
    if (s > 256) {
      const lc = s - 257;
      const len = lens[k];
      const eb = LEN_EXTRA[lc];
      if (eb > 0) bw.write(len - LEN_BASE[lc], eb);
      const dd = dists[k];
      const dc = DIST_CODE[dd];
      bw.write(distCode[dc], distLen[dc]);
      const deb = DIST_EXTRA[dc];
      if (deb > 0) bw.write(dd - DIST_BASE[dc], deb);
    }
  }
}


// Encode whole input with DP optimal parsing; blocks of blockSize bytes.
function zdeflateDP(data, { blockSize = 100000000, maxChain = 128, iters = 8 } = {}) {
  const out = new Uint8Array(Math.ceil(data.length * 1.25) + 65536);
  const bw = new BitWriter(out.subarray(2));
  const nb = Math.max(1, Math.ceil(data.length / blockSize));
  for (let b = 0; b < nb; b++) {
    const start = b * blockSize;
    const end = Math.min(data.length, start + blockSize);
    const isFinal = b === nb - 1;
    const m = new Matcher(data, start, end, maxChain);
    let litLen = FIXED_LIT;
    let distLen = FIXED_DIST;
    let p = null;
    for (let it = 0; it < iters; it++) {
      p = dpParse(data, start, end, m, litLen, distLen);
      litLen = huffmanLengths(p.litFreq, 15);
      distLen = p.distFreq.some((f) => f > 0) ? huffmanLengths(p.distFreq, 15) : new Uint8Array(30);
      if (distLen.every((l) => l === 0)) { distLen[0] = 1; distLen[1] = 1; }
    }
    emitBlock(bw, isFinal, p, litLen, distLen);
  }
  bw.flush();
  if (bw.pos > out.length - 6) return null; // overran the buffer: caller falls back
  const deflen = bw.pos;
  out[0] = 0x78; out[1] = 0x9c;
  const ad = adler32(data);
  const at = 2 + deflen;
  out[at] = (ad >>> 24) & 0xff;
  out[at + 1] = (ad >>> 16) & 0xff;
  out[at + 2] = (ad >>> 8) & 0xff;
  out[at + 3] = ad & 0xff;
  return out.subarray(0, at + 4);
}


// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const ranked = screenAll(image.rgba, image.width, image.height);
  const cand = ranked[0];
  const chain = cand.form.bpp === 1 ? 512 : 256;
  const dp = zdeflateDP(cand.data, { maxChain: chain, iters: 8 });
  let best = null;
  if (dp !== null) best = { form: cand.form, zlib: dp, bytes: dp.length + chunkBytes(cand.form) };
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
    const z = deflateSync(cand.data, { level: 9, memLevel: 9, strategy });
    const bytes = z.length + chunkBytes(cand.form);
    if (best === null || bytes < best.bytes) best = { form: cand.form, zlib: z, bytes };
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, best.zlib));
}
