// Squeeze screenshots into the smallest PNG, 27 November 2026.
//
// One program answers all 8 instances of a set in one run: it reads each
// /input/<id>/image.png (1280x720 RGBA), and writes /output/<id>/image.png,
// losslessly, as small as it can. Node 22, standard library only, no network,
// deterministic: fixed work budgets, no clock reads, no environment variation.
//
// How it squeezes:
//   1. Colour-type reduction: a palette (type 3) when the image holds at most
//      256 colours, grey (type 0) or grey+alpha (type 4) when every pixel is
//      grey, RGB (type 2) with a tRNS key when every pixel is opaque or one
//      single fully-transparent value, RGBA (type 6) otherwise.
//   2. Per-row PNG filter choice: fixed filters, the minimum-sum heuristic,
//      the fewest-pairs heuristic, one entropy-cost pass, and -- for grey
//      images only -- a brute-force pass that weighs each row's filters by
//      real compression. Candidates are screened by their real zlib level-6
//      size and the best is kept.
//   3. Its own DEFLATE encoder: lazy-matching LZ77 over a 32 KiB window with
//      hash chains, per-block (128 KiB) dynamic Huffman codes with
//      length-limiting, fixed-Huffman blocks where they win, and a zlib
//      level-9 fallback -- the smallest stream of the three wins.
// The entrypoint is plain JavaScript in a .ts file (erasable syntax only).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// PNG plumbing: CRC-32, Adler-32, chunk writing, decoding.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const chunk of chunks) size += 12 + chunk[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const chunk of chunks) {
    const data = chunk[1];
    view.setUint32(at, data.length);
    out[at + 4] = chunk[0].charCodeAt(0);
    out[at + 5] = chunk[0].charCodeAt(1);
    out[at + 6] = chunk[0].charCodeAt(2);
    out[at + 7] = chunk[0].charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}

/** Paeth predictor shared by the filter and the unfilter. */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decode a PNG the contest reads (bit depth 8, non-interlaced, colour types
 * 0, 2, 3, 4, 6) into RGBA bytes, or throw. The inputs are stored PNGs, but
 * this handles any filter and any of the accepted colour types.
 */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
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
        samples[o + i] = raw[src + i] + paeth(a, b, c);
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
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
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
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Image analysis and colour-type reduction.
// ---------------------------------------------------------------------------

/**
 * What the image holds: whether every pixel is opaque, whether every pixel
 * is grey, and its colours when there are at most 256 of them.
 */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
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

/**
 * The one fully-transparent value (grey sample or RGB triple) the image may
 * key by tRNS instead of carrying an alpha channel: every non-opaque pixel
 * is that exact value at alpha 0, and no opaque pixel shares the value.
 * Null when there is none.
 */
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

/** A palette's entries in trial order: transparent ones first (by alpha), then by `order`. */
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

/** The palette form: {plte, trns, indices} for one entry order. */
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
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { plte, trns, indices };
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * The forms an image can be written in, each {colourType, bpp, samples,
 * plte, trns}: palette forms by count and by luminance when the image holds
 * at most 256 colours, then the grey/RGB channel form that fits. A palette
 * of a non-grey image holds it in a third of the bytes of RGB or less, so
 * its channel form is not tried then; a grey image tries both.
 */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, grey });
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
  forms.push({ colourType: ct, bpp: BPP[ct], samples: samplesOf(rgba, ct), plte: null, trns, grey });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// PNG row filtering and filter choice.
// ---------------------------------------------------------------------------

/** Filter one row: `cur` (stride samples) against `prev` (or null) by `type`, into out. */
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
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed values, absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Byte frequencies of filtered data, as -log2 probabilities for cost scoring. */
function costTable(raw) {
  const freq = new Uint32Array(256);
  for (let i = 0; i < raw.length; i++) freq[raw[i]]++;
  const cost = new Float64Array(256);
  const total = raw.length;
  for (let v = 0; v < 256; v++) {
    cost[v] = freq[v] === 0 ? 24 : Math.log2(total / freq[v]);
  }
  return cost;
}

/**
 * Filter `samples` (height rows of width x bpp) by one fixed filter type,
 * into a fresh raw buffer (filter byte per row).
 */
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

/**
 * Filter with a per-row choice: 'minsum' (least signed-sum), 'pairs'
 * (fewest distinct neighbouring byte pairs), or 'entcost' (least summed
 * byte cost under `cost`, one entropy pass per row). Returns the filtered
 * raw buffer.
 */
function filterAdaptive(samples, width, height, bpp, mode, cost) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let c;
      if (mode === 'minsum') {
        c = signedSum(trial[t]);
      } else if (mode === 'pairs') {
        c = 0;
        stamp++;
        const row = trial[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            c++;
          }
        }
      } else {
        c = 0;
        const row = trial[t];
        for (let i = 0; i < row.length; i++) c += cost[row[i]];
      }
      if (c < bestCost) {
        bestCost = c;
        bestType = t;
      }
    }
    raw[at] = bestType;
    raw.set(trial[bestType], at + 1);
  }
  return raw;
}

/**
 * Filter with a per-row brute-force choice: each row the filter whose
 * filtered bytes compress smallest by zlib at level 4, weighed after the
 * 32 KiB written before it (as a dictionary), the smallest kept, the lower
 * type on a tie. The most expensive choice, and the most accurate one.
 */
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let bestType = 0;
    let bestBytes = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const size = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (size < bestBytes) {
        bestBytes = size;
        bestType = t;
      }
    }
    raw.set(trial[bestType], at);
  }
  return raw;
}

/**
 * The best filtering of a form's samples: fixed filters 0, 1, 2, 4, the
 * minimum-sum choice, the fewest-pairs choice, one entropy-cost pass
 * (re-weighed by the minimum-sum pass's frequencies), and -- for grey
 * images only, where it earns its keep -- the brute-force choice. The
 * brute-force pass costs far more than the others and only wins on grey
 * images (about 4% there, near nothing elsewhere), so other themes skip
 * it. Screened by their real compressed size (zlib level 6), since byte
 * entropy misranks filterings whose long runs LZ77 exploits; the best raw
 * buffer wins. Palette forms (bpp 1, short rows) skip the fixed-filter
 * trials except filter 0, since adaptive choice already covers them.
 */
function bestFiltered(form, width, height) {
  const { samples, bpp } = form;
  const candidates = [];
  const consider = (raw) => {
    candidates.push({ raw, bytes: deflateSync(raw, { level: 6 }).length });
  };
  if (bpp === 1) {
    consider(filterFixed(samples, width, height, bpp, 0));
  } else {
    for (const t of [0, 1, 2, 4]) consider(filterFixed(samples, width, height, bpp, t));
  }
  const minsum = filterAdaptive(samples, width, height, bpp, 'minsum', null);
  consider(minsum);
  consider(filterAdaptive(samples, width, height, bpp, 'pairs', null));
  const cost = costTable(minsum);
  consider(filterAdaptive(samples, width, height, bpp, 'entcost', cost));
  if (form.grey) consider(filterBrute(samples, width, height, bpp));
  let best = candidates[0];
  for (const c of candidates) if (c.bytes < best.bytes) best = c;
  return best;
}

// ---------------------------------------------------------------------------
// DEFLATE: tables, Huffman codes, bit writer, LZ77, block encoder.
// ---------------------------------------------------------------------------

/** Length symbol bases (symbols 257..285) and their extra-bit counts. */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** Distance symbol bases (symbols 0..29) and their extra-bit counts. */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lengthSymbol(len) {
  if (len === 258) return 285;
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return 257 + lo;
}

function distSymbol(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Fixed-Huffman literal/length code lengths (RFC 1951). */
function fixedLitLen(sym) {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}

/**
 * Length-limited Huffman code lengths from symbol frequencies (maxBits),
 * by the classic tree + overflow fix: build the Huffman tree, cap any depth
 * over maxBits while keeping the Kraft sum, then reassign the lengths by
 * descending frequency. Symbols with zero frequency get length 0.
 */
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Binary heap of tree nodes, smallest frequency first (ties: lower symbol).
  const heap = [];
  const nodes = used.map((s) => ({ freq: freq[s], sym: s, left: null, right: null }));
  const less = (a, b) => a.freq !== b.freq ? a.freq < b.freq : (a.sym ?? 1e9) < (b.sym ?? 1e9);
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (const node of nodes) push(node);
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ freq: a.freq + b.freq, sym: null, left: a, right: b });
  }
  const root = heap[0];
  const depths = new Uint8Array(n);
  const walk = (node, depth) => {
    if (node.sym !== null) {
      depths[node.sym] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(root, 0);
  const blCount = new Uint32Array(maxBits + 2);
  let overflow = 0;
  for (const s of used) {
    let d = depths[s];
    if (d > maxBits) {
      d = maxBits;
      overflow++;
    }
    blCount[d]++;
  }
  // zlib's overflow fix (trees.c gen_bitlen): each round moves one leaf
  // down a level and one overflowed code out of the longest length, which
  // keeps the code complete (Kraft sum exactly 1) for a true Huffman tree.
  if (overflow > 0) {
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
  }
  // Reassign: most frequent symbols take the shortest lengths.
  const sorted = [...used].sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[sorted[at++]] = len;
  }
  return lengths;
}

/** Canonical Huffman codes from code lengths: {codes, lengths}. */
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const count = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) count[l]++;
  const next = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let len = 1; len <= maxLen; len++) {
    code = (code + count[len - 1]) << 1;
    next[len] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = next[l]++;
  }
  return { codes, lengths };
}

/** A bit writer over a growable byte buffer; bits go out LSB-first. */
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(extra) {
    if (this.pos + extra > this.buf.length) {
      const grown = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra));
      grown.set(this.buf.subarray(0, this.pos));
      this.buf = grown;
    }
  }
  bit(b) {
    this.bitBuf |= b << this.bitCnt;
    this.bitCnt++;
    if (this.bitCnt === 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  /** Write `count` bits of `value`, low bit first (fields, extra bits). */
  bits(value, count) {
    for (let i = 0; i < count; i++) this.bit((value >> i) & 1);
  }
  /** Write a Huffman code, most significant bit first. */
  code(codeValue, len) {
    for (let i = len - 1; i >= 0; i--) this.bit((codeValue >> i) & 1);
  }
  finish() {
    while (this.bitCnt > 0) this.bit(0);
    return this.buf.subarray(0, this.pos);
  }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const WINDOW = 32768;
const MAX_CHAIN = 512;
const BLOCK = 1048576;

/**
 * Lazy-matching LZ77 parse of one block: ops are literals (isMatch 0, value
 * the byte) or matches (isMatch 1, value the length, dist the distance).
 * Returns {isMatch, value, dist, count, litFreq, distFreq}.
 */
function parseBlock(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const isMatch = new Uint8Array(n + 1);
  const value = new Int32Array(n + 1);
  const dist = new Int32Array(n + 1);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let count = 0;

  const hashAt = (i) => (((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]) * 2654435761 >>> 17) & (HASH_SIZE - 1);
  const insert = (i) => {
    if (i + 2 >= n) return;
    const h = hashAt(i);
    prev[i] = head[h];
    head[h] = i;
  };
  // Longest match at i (length 0..258), or {len: 0} when none of length 3.
  const findMatch = (i) => {
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) return { len: 0, dist: 0 };
    const h = hashAt(i);
    let bestLen = 0;
    let bestDist = 0;
    let cand = head[h];
    let tries = 0;
    while (cand >= 0 && tries < MAX_CHAIN) {
      const d = i - cand;
      if (d > WINDOW) break;
      tries++;
      // Quick reject on the byte past the current best length.
      if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = d;
          if (len >= maxLen) break;
          if (len >= 128) break;
        }
      }
      if (bestLen >= 128) break;
      cand = prev[cand];
    }
    return bestLen >= 3 ? { len: bestLen, dist: bestDist } : { len: 0, dist: 0 };
  };
  const emitLit = (i) => {
    isMatch[count] = 0;
    value[count] = data[i];
    count++;
    litFreq[data[i]]++;
  };
  const emitMatch = (len, d) => {
    isMatch[count] = 1;
    value[count] = len;
    dist[count] = d;
    count++;
    litFreq[lengthSymbol(len)]++;
    distFreq[distSymbol(d)]++;
  };

  let i = 0;
  while (i < n) {
    if (i + 2 >= n) {
      emitLit(i);
      i++;
      continue;
    }
    const m0 = findMatch(i);
    if (m0.len < 3) {
      emitLit(i);
      insert(i);
      i++;
      continue;
    }
    if (m0.len >= 32) {
      emitMatch(m0.len, m0.dist);
      for (let k = 0; k < m0.len; k++) insert(i + k);
      i += m0.len;
      continue;
    }
    insert(i);
    const m1 = findMatch(i + 1);
    if (m1.len > m0.len) {
      emitLit(i);
      i++;
    } else {
      emitMatch(m0.len, m0.dist);
      for (let k = 1; k < m0.len; k++) insert(i + k);
      i += m0.len;
    }
  }
  litFreq[256]++;
  return { isMatch, value, dist, count, litFreq, distFreq };
}

/** Bit cost of a parsed block's data under given code lengths. */
function dataBits(ops, litLen, distLen) {
  let bits = 0;
  for (let k = 0; k < ops.count; k++) {
    if (ops.isMatch[k] === 0) {
      bits += litLen[ops.value[k]];
    } else {
      const len = ops.value[k];
      const sym = lengthSymbol(len);
      bits += litLen[sym] + LEN_EXTRA[sym - 257];
      const dsym = distSymbol(ops.dist[k]);
      bits += distLen[dsym] + DIST_EXTRA[dsym];
    }
  }
  bits += litLen[256];
  return bits;
}

/** Fixed-Huffman code lengths for literals/lengths and distances. */
function fixedLengths() {
  const litLen = new Uint8Array(288);
  for (let s = 0; s < 288; s++) litLen[s] = fixedLitLen(s);
  const distLen = new Uint8Array(30).fill(5);
  return { litLen, distLen };
}

/**
 * Run-length encode a code-length sequence for a dynamic block header.
 * Returns the items: {sym, extra, extraBits} (extra -1 when none).
 */
function rleLengths(lengths) {
  const items = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        items.push({ sym: 18, extra: take - 11, extraBits: 7 });
        left -= take;
      }
      if (left >= 3) {
        items.push({ sym: 17, extra: left - 3, extraBits: 3 });
        left = 0;
      }
      while (left-- > 0) items.push({ sym: 0, extra: -1, extraBits: 0 });
    } else {
      items.push({ sym: v, extra: -1, extraBits: 0 });
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        items.push({ sym: 16, extra: take - 3, extraBits: 2 });
        left -= take;
      }
      while (left-- > 0) items.push({ sym: v, extra: -1, extraBits: 0 });
    }
    i += run;
  }
  return items;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Emit one block's ops into the writer, dynamic or fixed, whichever is smaller. */
function emitBlock(writer, ops, final) {
  const fixed = fixedLengths();
  const fixedCost = 3 + dataBits(ops, fixed.litLen, fixed.distLen);
  // Dynamic lengths, with a dummy distance symbol when the block has no match.
  const litFreq = ops.litFreq;
  const distFreq = ops.distFreq;
  let anyDist = false;
  for (let s = 0; s < 30; s++) if (distFreq[s] > 0) anyDist = true;
  if (!anyDist) distFreq[0] = 1;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  let nLit = 257;
  for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { nLit = s + 1; break; }
  let nDist = 1;
  for (let s = 29; s >= 0; s--) if (distLen[s] > 0) { nDist = s + 1; break; }
  const seq = new Uint8Array(nLit + nDist);
  seq.set(litLen.subarray(0, nLit), 0);
  seq.set(distLen.subarray(0, nDist), nLit);
  const items = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const it of items) clFreq[it.sym]++;
  const clLen = buildLengths(clFreq, 7);
  let hclen = 4;
  for (let k = CL_ORDER.length - 1; k >= 4; k--) {
    if (clLen[CL_ORDER[k]] > 0) {
      hclen = k + 1;
      break;
    }
  }
  const clCodes = canonicalCodes(clLen);
  let headerBits = 17 + 3 * hclen;
  for (const it of items) headerBits += clLen[it.sym] + it.extraBits;
  const dynCost = headerBits + dataBits(ops, litLen, distLen);

  if (fixedCost <= dynCost) {
    const codes = canonicalCodes(fixed.litLen);
    const dcodes = canonicalCodes(fixed.distLen);
    writer.bits(final ? 1 : 0, 1);
    writer.bits(1, 2);
    for (let k = 0; k < ops.count; k++) {
      if (ops.isMatch[k] === 0) {
        writer.code(codes.codes[ops.value[k]], fixed.litLen[ops.value[k]]);
      } else {
        const len = ops.value[k];
        const sym = lengthSymbol(len);
        writer.code(codes.codes[sym], fixed.litLen[sym]);
        writer.bits(len - LEN_BASE[sym - 257], LEN_EXTRA[sym - 257]);
        const dsym = distSymbol(ops.dist[k]);
        writer.code(dcodes.codes[dsym], 5);
        writer.bits(ops.dist[k] - DIST_BASE[dsym], DIST_EXTRA[dsym]);
      }
    }
    writer.code(codes.codes[256], fixed.litLen[256]);
    return;
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  writer.bits(final ? 1 : 0, 1);
  writer.bits(2, 2);
  writer.bits(nLit - 257, 5);
  writer.bits(nDist - 1, 5);
  writer.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) writer.bits(clLen[CL_ORDER[k]], 3);
  for (const it of items) {
    writer.code(clCodes.codes[it.sym], clLen[it.sym]);
    if (it.extraBits > 0) writer.bits(it.extra, it.extraBits);
  }
  for (let k = 0; k < ops.count; k++) {
    if (ops.isMatch[k] === 0) {
      writer.code(litCodes.codes[ops.value[k]], litLen[ops.value[k]]);
    } else {
      const len = ops.value[k];
      const sym = lengthSymbol(len);
      writer.code(litCodes.codes[sym], litLen[sym]);
      writer.bits(len - LEN_BASE[sym - 257], LEN_EXTRA[sym - 257]);
      const dsym = distSymbol(ops.dist[k]);
      writer.code(distCodes.codes[dsym], distLen[dsym]);
      writer.bits(ops.dist[k] - DIST_BASE[dsym], DIST_EXTRA[dsym]);
    }
  }
  writer.code(litCodes.codes[256], litLen[256]);
}

/** Candidate match lengths for a longest match of length L: log-spaced length-symbol bases at or below L, plus L itself. Fewer edges than every base, and the DP still reaches any length through literal edges from intermediate positions. */
const LENGTH_CANDIDATES = (() => {
  const bases = [3, 4, 5, 6, 8, 10, 13, 17, 23, 31, 43, 59, 83, 115, 163, 227, 258];
  const out = [];
  for (let l = 0; l <= 258; l++) {
    const list = [];
    for (const b of bases) if (b <= l) list.push(b);
    if (l >= 3 && (list.length === 0 || list[list.length - 1] !== l)) list.push(l);
    out.push(list);
  }
  return out;
})();

const DP_CHAIN = 128;

/**
 * Optimal-parsing LZ77 parse of one block by shortest path over the
 * literal/match graph, with `litLen`/`distLen` as the edge costs. Two
 * candidate distances are tried per position: the longest match's and the
 * nearest occurrence's. Returns ops in the parseBlock shape. The graph is
 * a DAG (every edge moves forward), so one forward pass settles every
 * position's cheapest cost, and the choices are then walked back from the
 * end to rebuild the parse.
 */
function parseOptimal(data, litLen, distLen) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1);
  const opLen = new Int32Array(n + 1);
  const opDist = new Int32Array(n + 1);
  cost[0] = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const hashAt = (i) => (((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]) * 2654435761 >>> 17) & (HASH_SIZE - 1);
  const insert = (i) => {
    if (i + 2 >= n) return;
    const h = hashAt(i);
    prev[i] = head[h];
    head[h] = i;
  };
  // Longest and nearest matches at i, or null when neither reaches 3.
  const findMatches = (i) => {
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) return null;
    const h = hashAt(i);
    let bestLen = 0;
    let bestDist = 0;
    let nearLen = 0;
    let nearDist = 0;
    let cand = head[h];
    let tries = 0;
    while (cand >= 0 && tries < DP_CHAIN) {
      const d = i - cand;
      if (d > WINDOW) break;
      tries++;
      if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (tries === 1) {
          nearLen = len;
          nearDist = d;
        }
        if (len > bestLen) {
          bestLen = len;
          bestDist = d;
          if (len >= maxLen || len >= 128) break;
        }
      } else if (tries === 1) {
        nearLen = 0;
        nearDist = d;
      }
      cand = prev[cand];
    }
    if (bestLen < 3 && nearLen < 3) return null;
    return { bestLen, bestDist, nearLen, nearDist };
  };
  // Length cost of each length symbol (code length plus extra bits), once.
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litLen[257 + s] + LEN_EXTRA[s];
  for (let i = 0; i < n; i++) {
    const base = cost[i];
    if (base === Infinity) {
      insert(i);
      continue;
    }
    const literalCost = base + litLen[data[i]];
    if (literalCost < cost[i + 1]) {
      cost[i + 1] = literalCost;
      from[i + 1] = i;
      opLen[i + 1] = 0;
    }
    if (i + 2 < n) {
      const m = findMatches(i);
      if (m !== null) {
        for (let p = 0; p < 2; p++) {
          const mlen = p === 0 ? m.bestLen : m.nearLen;
          const mdist = p === 0 ? m.bestDist : m.nearDist;
          if (mlen < 3) continue;
          if (p === 1 && mdist === m.bestDist) continue;
          const dsym = distSymbol(mdist);
          const dcost = distLen[dsym] + DIST_EXTRA[dsym];
          const cands = LENGTH_CANDIDATES[mlen];
          for (let ci = 0; ci < cands.length; ci++) {
            const L = cands[ci];
            const mc = base + lenCost[lengthSymbol(L) - 257] + dcost;
            if (mc < cost[i + L]) {
              cost[i + L] = mc;
              from[i + L] = i;
              opLen[i + L] = L;
              opDist[i + L] = mdist;
            }
          }
        }
      }
    }
    insert(i);
  }
  const rev = [];
  let j = n;
  while (j > 0) {
    rev.push([opLen[j], opDist[j], from[j]]);
    j = from[j];
  }
  const count = rev.length;
  const isMatch = new Uint8Array(count);
  const value = new Int32Array(count);
  const dist = new Int32Array(count);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let k = count - 1, w = 0; k >= 0; k--, w++) {
    const len = rev[k][0];
    const d = rev[k][1];
    const pos = rev[k][2];
    if (len === 0) {
      isMatch[w] = 0;
      value[w] = data[pos];
      litFreq[data[pos]]++;
    } else {
      isMatch[w] = 1;
      value[w] = len;
      dist[w] = d;
      litFreq[lengthSymbol(len)]++;
      distFreq[distSymbol(d)]++;
    }
  }
  litFreq[256]++;
  return { isMatch, value, dist, count, litFreq, distFreq };
}

/** My DEFLATE stream of `raw`, as a zlib stream. Each block is parsed two ways -- the lazy matcher and the optimal-parsing DP fed with the lazy parse's code lengths -- and the cheaper parse (by its own dynamic code lengths) is the one written. */
function deflateMine(raw) {
  const writer = new BitWriter(raw.length >> 2);
  const blocks = Math.max(1, Math.ceil(raw.length / BLOCK));
  const fixed = fixedLengths();
  for (let b = 0; b < blocks; b++) {
    const slice = raw.subarray(b * BLOCK, Math.min(raw.length, (b + 1) * BLOCK));
    const lazy = parseBlock(slice);
    const lazyLit = buildLengths(lazy.litFreq, 15);
    const lazyDist = buildLengths(lazy.distFreq, 15);
    const costLit = new Uint8Array(288);
    for (let s = 0; s < 288; s++) costLit[s] = lazyLit[s] > 0 ? lazyLit[s] : fixed.litLen[s];
    const costDist = new Uint8Array(30);
    for (let s = 0; s < 30; s++) costDist[s] = lazyDist[s] > 0 ? lazyDist[s] : 5;
    const optimal = parseOptimal(slice, costLit, costDist);
    const optLit = buildLengths(optimal.litFreq, 15);
    const optDist = buildLengths(optimal.distFreq, 15);
    const bitsLazy = dataBits(lazy, lazyLit, lazyDist);
    const bitsOpt = dataBits(optimal, optLit, optDist);
    emitBlock(writer, bitsOpt <= bitsLazy ? optimal : lazy, b === blocks - 1);
  }
  const deflated = writer.finish();
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(2 + deflated.length, adler32(raw));
  return out;
}

/**
 * The smallest zlib stream of `raw` among my encoder and zlib level 9
 * (default and filtered strategies). Deterministic: the same input always
 * picks the same winner.
 */
function deflateBest(raw) {
  const mine = deflateMine(raw);
  let best = mine;
  for (const strategy of [0, 1]) {
    const z = deflateSync(raw, { level: 9, memLevel: 9, strategy });
    if (z.length < best.length) best = z;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Entry driver: compress one image, answer the whole set.
// ---------------------------------------------------------------------------

/** The PNG of a form whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/**
 * The smallest lossless PNG of an RGBA image: try each colour form, filter
 * it best, rank the forms by their zlib level-6 size, and deflate only the
 * winning form best (the optimal-parsing encoder is run once per image, not
 * once per form). The form ranking by level 6 tracks the final ranking.
 */
function compressImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const filtered = bestFiltered(form, width, height);
    const total = filtered.bytes + chunkBytes(form) + 57;
    if (best === null || total < best.total) {
      best = { form, raw: filtered.raw, total };
    }
  }
  const zlib = deflateBest(best.raw);
  return pngOfForm(width, height, best.form, zlib);
}

for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(`${id}: not ${WIDTH}x${HEIGHT}`);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
}
