// png-squeeze: a small lossless PNG re-encoder.
//
// Reads each /input/<id>/image.png (a stored RGBA screenshot), rewrites it as
// the smallest lossless PNG it can find among a few colour forms (palette,
// grey, grey+alpha, RGB, RGBA, with a tRNS key where one fits) and per-row
// filter choices (minimum-sum heuristic, plus a per-row compressed-size
// search), compressed with zlib level 9. Deterministic: no clock, no
// randomness, no environment input beyond the input and output directories.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;
const NPIX = W * H;

// ---------------------------------------------------------------- CRC-32
const CRC = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC[n] = c;
}
function crc32(buf, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG out
function chunk(out, at, type, data) {
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(at, data.length);
  out[at + 4] = type.charCodeAt(0);
  out[at + 5] = type.charCodeAt(1);
  out[at + 6] = type.charCodeAt(2);
  out[at + 7] = type.charCodeAt(3);
  out.set(data, at + 8);
  dv.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
  return at + 12 + data.length;
}

function writePng(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  let size = 8 + 12 + 13 + 12 + idat.length + 12;
  if (plte) size += 12 + plte.length;
  if (trns) size += 12 + trns.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  at = chunk(out, at, 'IHDR', ihdr);
  if (plte) at = chunk(out, at, 'PLTE', plte);
  if (trns) at = chunk(out, at, 'tRNS', trns);
  at = chunk(out, at, 'IDAT', idat);
  chunk(out, at, 'IEND', new Uint8Array(0));
  return out;
}

// ---------------------------------------------------------------- PNG in
function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG into RGBA. Handles colour types 0, 2, 3, 4, 6 at bit depth 8,
// any of the five filters, and the chunk set the contest accepts.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type =
      String.fromCharCode(bytes[at + 4]) +
      String.fromCharCode(bytes[at + 5]) +
      String.fromCharCode(bytes[at + 6]) +
      String.fromCharCode(bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatParts));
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
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }
  const rgba = new Uint8Array(NPIX * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < NPIX; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < NPIX; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const lut = new Uint8Array((palette.length / 3) * 4);
    for (let e = 0; e < palette.length / 3; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis
// One pass over the pixels: opaque?, grey?, the colour histogram (capped at
// 257 entries). A second pass then finds the single transparent value a
// tRNS key could name; it needs the final grey verdict, so it cannot share
// the first pass (a value read as grey early on may turn out to be RGB).
function analyse(rgba) {
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let over = false;
  for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!over) {
      const w = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) over = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  let tKey = null;
  if (!opaque) {
    let key = -1;
    for (let d = 0; d < rgba.length; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) {
        key = -2;
        break;
      }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (key === -1) key = v;
      else if (key !== v) {
        key = -2;
        break;
      }
    }
    if (key >= 0) {
      // No opaque pixel may share the transparent value.
      let clash = false;
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === key) {
          clash = true;
          break;
        }
      }
      if (!clash) tKey = key;
    }
  }
  return { opaque, grey, counts: over ? null : counts, tKey };
}

// ---------------------------------------------------------------- filtering
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

function rowCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fill `raw` (height rows of stride+1) with per-row filter choices.
// `choice` is a fixed filter type (0 to 4) for every row, 'minsum' (the
// cheapest signed-sum filter per row), 'pairs' (the fewest distinct
// neighbouring byte pairs per row) or 'brute' (the filter whose row
// compresses smallest at level 4 against the 32 KiB before it).
function filterImage(samples, bpp, choice, raw) {
  const stride = W * bpp;
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < H; y++) {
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
    if (choice === 'brute') {
      const ctx = raw.subarray(Math.max(0, at - 32768), at);
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t]);
        const probe = new Uint8Array(stride + 1);
        probe[0] = t;
        probe.set(trials[t], 1);
        const len = deflateSync(
          probe,
          ctx.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: ctx },
        ).length;
        if (len < best) {
          best = len;
          type = t;
        }
      }
    } else {
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t]);
        let s;
        if (choice === 'pairs') {
          s = 0;
          stamp++;
          const row = trials[t];
          for (let i = 1; i < row.length; i++) {
            const pair = (row[i - 1] << 8) | row[i];
            if (seen[pair] !== stamp) {
              seen[pair] = stamp;
              s++;
            }
          }
        } else {
          s = rowCost(trials[t]);
        }
        if (s < best) {
          best = s;
          type = t;
        }
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- forms
const Z9 = { level: 9, memLevel: 9 };
const Z9F = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED };
const Z9M8 = { level: 9, memLevel: 8 };
const SCREEN = { level: 6, memLevel: 8 };

function compress(raw) {
  let best = null;
  for (const opts of [Z9, Z9F, Z9M8]) {
    const s = deflateSync(raw, opts);
    if (best === null || s.length < best.length) best = s;
  }
  return best;
}

// Build the palette form: indices plus PLTE/tRNS chunks. Entries are
// ordered transparent-first, then by `order` ('count' or 'luminance').
function paletteForm(rgba, counts, order) {
  const entries = [...counts.entries()].map(([w, count]) => ({
    r: (w >>> 24) & 0xff,
    g: (w >>> 16) & 0xff,
    b: (w >>> 8) & 0xff,
    a: w & 0xff,
    word: w,
    count,
  }));
  const lum = (e) => 299 * e.r + 587 * e.g + 114 * e.b;
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((e, i) => [e.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  for (let i = 0; i < entries.length; i++) {
    plte[i * 3] = entries[i].r;
    plte[i * 3 + 1] = entries[i].g;
    plte[i * 3 + 2] = entries[i].b;
    if (entries[i].a !== 255) transparent = i + 1;
  }
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (e) => e.a);
  const indices = new Uint8Array(NPIX);
  for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
    const w = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(w);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba, ct) {
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  if (ct === 6) return rgba;
  const out = new Uint8Array(NPIX * ch);
  for (let i = 0, d = 0, s = 0; i < NPIX; i++, d += 4, s += ch) {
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

// Encode one image. Tries every colour form that holds it exactly, each
// under the minsum filter choice, then re-tries the winner under the brute
// filter choice, and keeps the smallest PNG.
function encode(rgba) {
  const { opaque, grey, counts, tKey } = analyse(rgba);
  const forms = [];
  if (counts !== null) {
    forms.push(paletteForm(rgba, counts, 'count'));
    forms.push(paletteForm(rgba, counts, 'luminance'));
    if (!grey) {
      // A palette holds it in a third of the bytes of RGB or less; no
      // channel form can win, so skip them.
      return bestOf(forms);
    }
  }
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || tKey !== null ? 0 : 4;
    if (tKey !== null) trns = Uint8Array.of(0, tKey);
  } else {
    ct = opaque || tKey !== null ? 2 : 6;
    if (tKey !== null) trns = Uint8Array.of(0, tKey >>> 16, 0, (tKey >>> 8) & 0xff, 0, tKey & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns });
  return bestOf(forms);
}

const CHEAP_MODES = [0, 1, 2, 4, 'minsum', 'pairs'];

function bestOf(forms) {
  // Phase A: screen every form under the cheap filter modes with one
  // level-6 deflate each, keeping the two best (form, mode) pairs overall.
  // Phase B: try the per-row brute-force filter choice on the best form.
  // Phase C: compress each finalist at level 9 under three zlib settings
  // and keep the smallest stream.
  const ranked = [];
  for (const form of forms) {
    const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const size = H * (W * form.bpp + 1);
    for (const mode of CHEAP_MODES) {
      const raw = filterImage(form.samples, form.bpp, mode, new Uint8Array(size));
      const bytes = deflateSync(raw, SCREEN).length + overhead;
      ranked.push({ form, raw, bytes, overhead });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  const finalists = ranked.slice(0, 2);
  const bestForm = ranked[0].form;
  const size = H * (W * bestForm.bpp + 1);
  const bruteRaw = filterImage(bestForm.samples, bestForm.bpp, 'brute', new Uint8Array(size));
  const bruteBytes = deflateSync(bruteRaw, SCREEN).length + ranked[0].overhead;
  if (bruteBytes < ranked[0].bytes) finalists.push({ form: bestForm, raw: bruteRaw, bytes: bruteBytes, overhead: ranked[0].overhead });
  let best = null;
  for (const cand of finalists) {
    const idat = compress(cand.raw);
    const bytes = idat.length + cand.overhead;
    if (best === null || bytes < best.bytes) best = { form: cand.form, bytes, idat };
  }
  return writePng(W, H, best.form.colourType, best.form.plte, best.form.trns, best.idat);
}

// ---------------------------------------------------------------- main
export { decodePng, analyse, encode, paletteForm, channelSamples, filterImage, compress, writePng };

if (process.argv[1] !== undefined && /(^|\/)main\.ts$/.test(process.argv[1])) {
  for (const id of readdirSync(IN_DIR).sort()) {
    const { rgba } = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
    mkdirSync(join(OUT_DIR, id), { recursive: true });
    writeFileSync(join(OUT_DIR, id, 'image.png'), encode(rgba));
  }
}
