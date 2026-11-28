// png-squeeze-01: recompress each screenshot into the smallest lossless PNG.
//
// For every instance under the input directory the program decodes the stored
// RGBA PNG, studies the image (is it opaque, is it grey, how many colours does
// it hold), then screens every lossless form that can hold it exactly:
//
//   - a palette form (colour type 3, with a tRNS chunk when the image has
//     transparency) when the image holds at most 256 colours, under two
//     palette orderings;
//   - grey (0), grey with a tRNS key (0), grey and alpha (4) for grey images;
//   - RGB (2), RGB with a tRNS key (2) or RGBA (6) for the rest.
//
// Each form's rows are filtered several ways (each row unfiltered or under one
// fixed filter, per-row minimum-signed-sum, per-row fewest-distinct-pairs, and
// a per-row brute force that weighs each filter by the deflate size of the row
// after the 32 KiB written before it). The candidates are screened with zlib
// at level 6, the best of them is deflated at level 9 under a few settings,
// the runner-up at level 9 too, and the smallest file wins. Everything is
// decided by the image bytes alone, never by the clock, so two runs of the
// program write byte-identical answers.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// PNG writing pieces: CRC-32, chunk assembly, the IHDR body.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** A whole PNG file from [type, data] chunks, each with its length and CRC. */
function pngFile(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// Reading the instance: the input is a stored colour type 6 PNG. Inflate its
// IDAT and undo the row filters to get the RGBA pixels.
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodeInput(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  let at = SIGNATURE.length;
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (colourType !== 6) throw new Error(`input colour type ${colourType}, expected 6`);
  const bpp = 4;
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: height * (stride + 1) + 1,
  });
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= bpp ? rgba[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= bpp ? rgba[o + i - bpp] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? rgba[o + i - bpp] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= bpp ? rgba[p + i - bpp] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// What the image holds: opaque? grey? its colours when there are at most 256.
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      r: key >>> 24,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      key,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The single fully transparent value an image may key through tRNS instead of
 * an alpha channel: every pixel is opaque or exactly that value at alpha 0,
 * and no opaque pixel holds the same value. Returns the packed RGB (or the
 * grey level when `grey`), or -1 when there is no such key.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6), from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ct === 4) out[s + 1] = rgba[d + 3];
    else if (ct === 2) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/**
 * A palette form for an image of at most 256 colours: the entries ordered
 * with the transparent ones first (so the tRNS chunk stays short), then by
 * `order` ('count': most used first; 'luminance': darkest first).
 */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every lossless form that can hold this image, as {colourType, bpp, samples, plte, trns}. */
function formsOf(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    if (!info.grey) return forms;
  }
  const key = info.opaque ? -1 : transparentKey(rgba, info.grey);
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = info.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Row filters. filterRow writes one filtered row (no filter byte) into out.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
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

/** A filtered row's cost under the minimum-sum heuristic: its bytes read as signed, absolute, summed. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The fewest-distinct-pairs heuristic's cost: distinct neighbouring byte pairs in the row. */
function pairsCost(row, seen, stamp) {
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

/**
 * The raw scanline data of an image under one filter choice: a fixed type for
 * every row, 'minsum' or 'pairs' (each row the filter its heuristic scores
 * least, the lower type on a tie), or 'brute' (each row the filter whose
 * trial, deflated after the 32 KiB written before it, comes out smallest).
 */
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairsCost(trials[t].subarray(1), seen, ++stamp);
      else {
        const before = raw.subarray(Math.max(0, at - 32768), at);
        cost = deflateSync(
          trials[t],
          before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// The squeeze: screen each form's filter choices with zlib at level 6, then
// deflate the best choice's data at level 9 under a few settings (and the
// runner-up's at level 9 as well) and keep the smallest file.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8 };
const PLAIN_OPTS = { level: 9, memLevel: 8 };
const FINAL_OPTS = [
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  let best = null; // {form, stream, bytes}
  for (const form of formsOf(rgba, info)) {
    const overhead = 57 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const choices = form.colourType === 3 ? [0, 'minsum', 'brute'] : [0, 4, 'minsum', 'pairs', 'brute'];
    let first = null; // {data, size} screened smallest
    let second = null; // {data, size} screened runner-up
    for (const choice of choices) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const size = deflateSync(data, SCREEN_OPTS).length;
      if (first === null || size < first.size) {
        second = first;
        first = { data, size };
      } else if (second === null || size < second.size) {
        second = { data, size };
      }
    }
    const contenders = [{ data: first.data, optsList: FINAL_OPTS }];
    if (second !== null) contenders.push({ data: second.data, optsList: [PLAIN_OPTS] });
    for (const { data, optsList } of contenders) {
      for (const opts of optsList) {
        const stream = deflateSync(data, opts);
        if (best === null || stream.length + overhead < best.bytes) {
          best = { form, stream: new Uint8Array(stream), bytes: stream.length + overhead };
        }
      }
    }
  }
  const { form, stream } = best;
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngFile(chunks);
}

// ---------------------------------------------------------------------------
// The run: every instance in the input directory, answered in the output.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const bytes = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const { width, height, rgba } = decodeInput(bytes);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height));
}
