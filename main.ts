// png-squeeze-01: a lossless PNG recompressor.
//
// Reads each 1280x720 RGBA screenshot from /input/<id>/image.png and writes the
// smallest lossless PNG it can to /output/<id>/image.png. Every pixel (RGBA,
// including the colour of fully transparent pixels) decodes back exactly.
//
// How it works, per image:
//   1. Decode the input PNG (any accepted colour type) to raw RGBA.
//   2. Try several lossless forms: a palette when the image uses at most 256
//      distinct colours (entries ordered by frequency, and again by luminance),
//      otherwise grey / grey+alpha / RGB / RGBA, with a tRNS transparency key
//      when every non-opaque pixel shares one transparent value.
//   3. For each form, try three filterings (no filter, minimum-sum adaptive,
//      fewest-distinct-pairs adaptive), weigh each by zlib level 6, keep the
//      smallest; then run a per-row brute-force filter search (each row's
//      filter weighed by zlib level 4 against the data before it) for the
//      winning form only, since that search costs far more time than it saves
//      anywhere else. The fixed filters never won on the practice set.
//   4. Compress the winner twice: once with zlib level 9, once with the
//      built-in optimal-parse DEFLATE below (hash-chain LZ77, dynamic-programming
//      parse scored with real Huffman code lengths, iterated, dynamic or fixed
//      Huffman per block), and keep the smaller stream. The custom pass only
//      runs when the zlib stream is large enough for it to be able to win, which
//      bounds the total work: no wall-clock reads, so two runs are byte-identical.
//   5. Write a minimal PNG: IHDR, PLTE/tRNS when needed, one IDAT, IEND.
//
// Node 22 built-ins only (node:fs, node:path, node:zlib). Deterministic.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Checksums and PNG framing
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ALLOWED_CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  let size = PNG_SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(PNG_SIG, 0);
  let at = PNG_SIG.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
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

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (accepts the colour types the checker accepts)
// ---------------------------------------------------------------------------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = PNG_SIG.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC mismatch`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!ALLOWED_CHUNKS.includes(type)) throw new Error(`chunk ${type} not accepted`);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else {
      ended = true;
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`bad filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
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
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: what lossless forms can hold this image exactly
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one transparent value (grey or RGB) the image may key by tRNS instead of
// an alpha channel: every pixel opaque or exactly that value at alpha 0, and no
// opaque pixel uses the same value.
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

// Palette form for one entry ordering: transparent entries first (by alpha),
// then by count (most frequent first) or by luminance.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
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
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Every lossless form the image can take, as {colourType, bpp, samples, plte, trns}.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// PNG row filters and adaptive filter choice
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredictor(a, b, c);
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

// Brute-force adaptive filtering: for each row, try all five filters and keep
// the one whose bytes compress smallest by zlib level 4 when compressed right
// after the 32 KiB of filtered data already chosen (that data as dictionary).
// Far slower than minsum/pairs, so it only runs for the winning form.
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const z = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before });
      if (z.length < best) {
        best = z.length;
        type = t;
      }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// Filter the samples by `choice`: a fixed filter (0), or 'minsum' (per row the
// filter with the least sum of absolute signed bytes) or 'pairs' (per row the
// filter with the fewest distinct neighbouring byte pairs).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (choice === 0) {
      raw[at] = 0;
      raw.set(cur, at + 1);
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t]);
      } else {
        // fewest distinct byte pairs in the filtered row
        cost = 0;
        stamp++;
        const row = trial[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            cost++;
          }
        }
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Optimal-parse DEFLATE (zopfli-style, written from the DEFLATE spec)
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCode(len) {
  for (let c = 28; c >= 0; c--) if (len >= LEN_BASE[c]) return c;
  return 0;
}
function distCode(d) {
  for (let c = 29; c >= 0; c--) if (d >= DIST_BASE[c]) return c;
  return 0;
}

// Huffman code lengths for `freq` (Uint32Array), capped at maxLen bits: a heap
// Huffman tree, then the classic overflow repair (move one leaf down, two
// overflowed codes up) so the lengths stay a complete prefix code, then the
// shortest lengths go to the most frequent symbols.
function buildLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  const left = [];
  const right = [];
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1];
  const heap = syms.map((s) => [freq[s], s]);
  let next = n;
  while (heap.length > 1) {
    heap.sort(cmp);
    const a = heap.shift();
    const b = heap.shift();
    left[next] = a[1];
    right[next] = b[1];
    heap.push([a[0] + b[0], next]);
    next++;
  }
  const root = heap[0][1];
  const rawLen = new Int32Array(n);
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [id, d] = stack.pop();
    if (id < n) rawLen[id] = d;
    else {
      stack.push([left[id], d + 1]);
      stack.push([right[id], d + 1]);
    }
  }
  const blCount = new Int32Array(maxLen + 1);
  let overflow = 0;
  for (const s of syms) {
    if (rawLen[s] > maxLen) {
      overflow++;
      blCount[maxLen]++;
    } else blCount[rawLen[s]]++;
  }
  while (overflow > 0) {
    let m = maxLen - 1;
    while (blCount[m] === 0) m--;
    blCount[m]--;
    blCount[m + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let l = 1; l <= maxLen; l++) {
    for (let k = 0; k < blCount[l]; k++) lens[order[idx++]] = l;
  }
  return lens;
}

function canonicalCodes(lens) {
  const n = lens.length;
  const codes = new Uint32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < n; i++) if (lens[i] !== 0) codes[i] = nextCode[lens[i]]++;
  return codes;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  put(code, len) {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Huffman codes travel most-significant-bit first; reverse them into the
  // least-significant-bit-first stream.
  putRev(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.put(rev, len);
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  result() {
    return new Uint8Array(this.bytes);
  }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hashAt(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK;
}

// The best match at position i (and the shortest-distance match of length >= 3)
// from the hash chains, searching at most maxChain candidates back. Match
// extension compares whole words only when both offsets are word-aligned and
// the length is already a multiple of four, so a word never stands in for
// bytes it did not actually compare.
function findMatches(d, i, bend, head, prev, maxChain, u32, viewBytes) {
  const maxLen = Math.min(258, bend - i);
  if (maxLen < 3) return [0, 0, 0, 0];
  const h = hashAt(d, i);
  let cand = head[h];
  let bestLen = 2;
  let bestDist = 0;
  let shortLen = 0;
  let shortDist = 0;
  let chain = 0;
  const limit = Math.max(0, i - 32768);
  while (cand >= limit && cand >= 0 && chain < maxChain) {
    chain++;
    if (d[cand] === d[i] && d[cand + 1] === d[i + 1] && d[cand + 2] === d[i + 2]) {
      let len = 3;
      while ((len & 3) !== 0 && len < maxLen && d[cand + len] === d[i + len]) len++;
      if (len < maxLen && (cand & 3) === 0 && (i & 3) === 0) {
        while (len + 4 <= maxLen && i + len + 3 < viewBytes && u32[(cand + len) >> 2] === u32[(i + len) >> 2]) len += 4;
      }
      while (len < maxLen && d[cand + len] === d[i + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = i - cand;
        if (len >= maxLen) break;
      }
      if (shortLen === 0) {
        shortLen = len;
        shortDist = i - cand;
      }
      if (bestLen >= 64) break;
      if (bestLen >= 32 && chain >= 8) break;
    }
    cand = prev[cand];
  }
  return [bestLen, bestDist, shortLen, shortDist];
}

// Cheapest parse of one block under the given per-symbol bit costs: from each
// position, take the literal or the best cached match (longest, or shortest
// distance); relax forward and backtrack. Costs are floats in bits.
function parseBlock(d, bstart, bend, litBits, distBits, matchLen, matchDist, shortLen, shortDist) {
  const n = bend - bstart;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Int16Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const p = bstart + i;
    const lc = c + litBits[d[p]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevPos[i + 1] = i;
      prevLen[i + 1] = 0;
      prevDist[i + 1] = 0;
    }
    for (let k = 0; k < 2; k++) {
      const len = k === 0 ? matchLen[p] : shortLen[p];
      const dist = k === 0 ? matchDist[p] : shortDist[p];
      if (len < 3) continue;
      const lcode = lenCode(len);
      const dcod = distCode(dist);
      const mc = c + litBits[257 + lcode] + LEN_EXTRA[lcode] + distBits[dcod] + DIST_EXTRA[dcod];
      const j = i + len;
      if (j <= n && mc < cost[j]) {
        cost[j] = mc;
        prevPos[j] = i;
        prevLen[j] = len;
        prevDist[j] = dist;
      }
    }
  }
  const seq = [];
  let j = n;
  while (j > 0) {
    const i = prevPos[j];
    seq.push([prevLen[j], prevDist[j], i]);
    j = i;
  }
  seq.reverse();
  return seq;
}

function countFreq(seq, d, bstart) {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(30);
  for (const [len, dist, i] of seq) {
    if (len === 0) lf[d[bstart + i]]++;
    else {
      lf[257 + lenCode(len)]++;
      df[distCode(dist)]++;
    }
  }
  lf[256]++;
  return [lf, df];
}

const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 288; i++) a[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return a;
})();

// Emit one DEFLATE block for `seq`, choosing dynamic Huffman when its header
// pays for itself, fixed Huffman otherwise.
function emitBlock(w, d, bstart, bend, seq, isLast) {
  const [lf, df] = countFreq(seq, d, bstart);
  const ll = buildLengths(lf, 15);
  const dl = buildLengths(df, 15);
  if (dl.every((v) => v === 0)) dl[0] = 1; // a block with no matches still needs one distance code
  const lc = canonicalCodes(ll);
  const dc = canonicalCodes(dl);
  const fixedLC = canonicalCodes(FIXED_LIT_LEN);
  const fixedDL = new Uint8Array(30).fill(5);
  const fixedDC = canonicalCodes(fixedDL);

  const seqBits = (litLens, distLens) => {
    let bits = 0;
    for (const [len, dist, i] of seq) {
      if (len === 0) bits += litLens[d[bstart + i]];
      else {
        const lcode = lenCode(len);
        const dcod = distCode(dist);
        bits += litLens[257 + lcode] + LEN_EXTRA[lcode] + distLens[dcod] + DIST_EXTRA[dcod];
      }
    }
    return bits + litLens[256];
  };
  const dynBits = seqBits(ll, dl);
  const fixBits = seqBits(FIXED_LIT_LEN, fixedDL);

  // The combined length list is exactly the hlit literal/length lengths
  // followed by the hdist distance lengths (trailing zeros trimmed).
  let hlit = 288;
  let hdist = 30;
  while (hlit > 257 && ll[hlit - 1] === 0) hlit--;
  while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(ll.subarray(0, hlit));
  allLens.set(dl.subarray(0, hdist), hlit);

  // Run-length encode the lengths (16 repeats the last, 17 repeats 0 three to
  // ten times, 18 repeats 0 eleven to 138 times).
  const rle = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < hlit + hdist) {
    const v = allLens[i];
    let run = 1;
    while (i + run < hlit + hdist && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const t = Math.min(r, 138);
        rle.push([18, t]);
        clFreq[18]++;
        r -= t;
      }
      if (r >= 3) {
        rle.push([17, r]);
        clFreq[17]++;
        r = 0;
      }
      while (r > 0) {
        rle.push([0, 1]);
        clFreq[0]++;
        r--;
      }
    } else {
      rle.push([v, 1]);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const t = Math.min(r, 6);
        rle.push([16, t]);
        clFreq[16]++;
        r -= t;
      }
      while (r > 0) {
        rle.push([v, 1]);
        clFreq[v]++;
        r--;
      }
    }
    i += run;
  }
  const clLens = buildLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLens[ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const [sym, rep] of rle) {
    headerBits += clLens[sym];
    if (sym === 16) headerBits += 2;
    else if (sym === 17) headerBits += 3;
    else if (sym === 18) headerBits += 7;
  }

  const emitSeq = (useFixed) => {
    const litC = useFixed ? fixedLC : lc;
    const litL = useFixed ? FIXED_LIT_LEN : ll;
    const distC = useFixed ? fixedDC : dc;
    const distL = useFixed ? fixedDL : dl;
    for (const [len, dist, ii] of seq) {
      if (len === 0) {
        w.putRev(litC[d[bstart + ii]], litL[d[bstart + ii]]);
      } else {
        const lcode = lenCode(len);
        w.putRev(litC[257 + lcode], litL[257 + lcode]);
        if (LEN_EXTRA[lcode] !== 0) w.put(len - LEN_BASE[lcode], LEN_EXTRA[lcode]);
        const dcod = distCode(dist);
        w.putRev(distC[dcod], distL[dcod]);
        if (DIST_EXTRA[dcod] !== 0) w.put(dist - DIST_BASE[dcod], DIST_EXTRA[dcod]);
      }
    }
    w.putRev(litC[256], litL[256]);
  };

  if (fixBits + 3 <= dynBits + headerBits) {
    w.put(isLast ? 1 : 0, 1);
    w.put(1, 2);
    emitSeq(true);
    return;
  }
  w.put(isLast ? 1 : 0, 1);
  w.put(2, 2);
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLens[ORDER[k]], 3);
  for (const [sym, rep] of rle) {
    w.putRev(clCodes[sym], clLens[sym]);
    if (sym === 16) w.put(rep - 3, 2);
    else if (sym === 17) w.put(rep - 3, 3);
    else if (sym === 18) w.put(rep - 11, 7);
  }
  emitSeq(false);
}

// A whole zlib stream of `data`, compressed by the optimal-parse DEFLATE above.
// Blocked so Huffman tables stay fresh; the hash window runs across blocks.
function deflateCustom(data) {
  const blockSize = 262144;
  const maxChain = 64;
  const iters = 3;
  const w = new BitWriter();
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const u32 = new Uint32Array(data.buffer, data.byteOffset, (data.byteLength / 4) | 0);
  const viewBytes = u32.length * 4;
  const matchLen = new Int16Array(n);
  const matchDist = new Int32Array(n);
  const shortLen = new Int16Array(n);
  const shortDist = new Int32Array(n);
  const fixedLitBits = new Float64Array(288);
  for (let s = 0; s < 288; s++) fixedLitBits[s] = FIXED_LIT_LEN[s];
  const fixedDistBits = new Float64Array(30).fill(5);
  for (let bstart = 0; bstart < n; bstart += blockSize) {
    const bend = Math.min(n, bstart + blockSize);
    for (let i = 0; i < bend - bstart; i++) {
      const p = bstart + i;
      if (p + 2 < bend) {
        const m = findMatches(data, p, bend, head, prev, maxChain, u32, viewBytes);
        if (m[0] >= 3) {
          matchLen[p] = m[0];
          matchDist[p] = m[1];
        }
        if (m[2] >= 3 && (m[2] !== m[0] || m[3] !== m[1])) {
          shortLen[p] = m[2];
          shortDist[p] = m[3];
        }
        const h = hashAt(data, p);
        prev[p] = head[h];
        head[h] = p;
      }
    }
    let seq = parseBlock(data, bstart, bend, fixedLitBits, fixedDistBits, matchLen, matchDist, shortLen, shortDist);
    for (let it = 1; it < iters; it++) {
      const [lf, df] = countFreq(seq, data, bstart);
      const ll = buildLengths(lf, 15);
      const dl = buildLengths(df, 15);
      const lb = new Float64Array(288);
      const db = new Float64Array(30);
      for (let s = 0; s < 288; s++) lb[s] = ll[s] || 15;
      for (let s = 0; s < 30; s++) db[s] = dl[s] || 15;
      seq = parseBlock(data, bstart, bend, lb, db, matchLen, matchDist, shortLen, shortDist);
    }
    emitBlock(w, data, bstart, bend, seq, bend === n);
  }
  w.align();
  const raw = w.result();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Per-image driver: pick the best form/filter by zlib level 6, then the best
// DEFLATE of the winner (zlib level 9, or the custom pass when it can win).
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8 };
const FINAL = { level: 9, memLevel: 9 };
// The custom DEFLATE only runs when the zlib stream is at least this large:
// on the practice set it wins on large streams and loses on small ones, and
// the threshold bounds the total work without ever reading the clock.
const CUSTOM_MIN_BYTES = 80000;

function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function compressImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const overhead = chunkOverhead(form);
    const choices = form.colourType === 3 ? [0, 'minsum'] : [0, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  // Brute-force filtering is slow, so it only runs for the winning form; it
  // still has to beat the incumbent by zlib level 6 to replace it.
  if (best.form.colourType !== 3) {
    const data = filteredBrute(best.form.samples, width, height, best.form.bpp);
    const zlib = deflateSync(data, SCREEN);
    const bytes = zlib.length + chunkOverhead(best.form);
    if (bytes < best.bytes) best = { form: best.form, data, bytes };
  }
  const z9 = deflateSync(best.data, FINAL);
  let stream = z9;
  if (z9.length >= CUSTOM_MIN_BYTES) {
    const custom = deflateCustom(best.data);
    if (custom.length < z9.length) stream = custom;
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Main: one run over the whole set
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
