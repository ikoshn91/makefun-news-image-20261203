// main.ts — news-image-20261203
// "Sum up 3 December's world news in one image" (make.fun)
// Node 22 stdlib only, no network, deterministic: two runs -> byte-identical PNG.
// ALL text is rendered with a real TrueType rasterizer written from scratch below
// (DejaVu Sans, OFL-compatible Bitstream Vera licence; TTF + licence live in fonts/).
// NO pixel/bitmap font is used for any text.
//
// Output: $MAKEFUN_OUTPUT_DIR/entry.png (default /output/entry.png)

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import * as crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Small binary reader (big-endian, as in TrueType files)
// ---------------------------------------------------------------------------
type Reader = {
  buf: Buffer;
  u8: (o: number) => number;
  u16: (o: number) => number;
  i16: (o: number) => number;
  u32: (o: number) => number;
  i32: (o: number) => number;
  f2dot14: (o: number) => number;
};
function makeReader(buf: Buffer): Reader {
  return {
    buf,
    u8: (o) => buf[o],
    u16: (o) => buf.readUInt16BE(o),
    i16: (o) => buf.readInt16BE(o),
    u32: (o) => buf.readUInt32BE(o),
    i32: (o) => buf.readInt32BE(o),
    f2dot14: (o) => buf.readInt16BE(o) / 16384,
  };
}

// ---------------------------------------------------------------------------
// TrueType font: cmap (fmt 4 + fmt 12), head, hhea, maxp, hmtx, loca, glyf, kern
// ---------------------------------------------------------------------------
type GlyphPoint = { x: number; y: number; on: boolean };
type Contour = GlyphPoint[];
type GlyphOutline = { contours: Contour[]; advance: number };

class TTF {
  r: Reader;
  unitsPerEm = 2048;
  numGlyphs = 0;
  indexToLocFormat = 1;
  numHMetrics = 0;
  cmap4: { endCodes: number[]; startCodes: number[]; idDeltas: number[]; idRangeOffsets: number[]; glyphIds: number[]; segCount: number } | null = null;
  cmap12: { startChar: number[]; endChar: number[]; startGlyph: number[] } | null = null;
  headOff = 0; hheaOff = 0; maxpOff = 0; hmtxOff = 0; locaOff = 0; glyfOff = 0;
  kernPairs: Map<number, number> = new Map();
  outlineCache: Map<number, GlyphOutline> = new Map();

  constructor(buf: Buffer) {
    this.r = makeReader(buf);
    const numTables = this.r.u16(4);
    const tables = new Map<string, { off: number; len: number }>();
    for (let i = 0; i < numTables; i++) {
      const o = 12 + i * 16;
      const tag = buf.toString("ascii", o, o + 4);
      tables.set(tag, { off: this.r.u32(o + 8), len: this.r.u32(o + 12) });
    }
    const need = ["cmap", "head", "hhea", "maxp", "hmtx", "loca", "glyf"];
    for (const t of need) {
      const e = tables.get(t);
      if (!e) throw new Error("missing table " + t);
    }
    this.headOff = tables.get("head")!.off;
    this.hheaOff = tables.get("hhea")!.off;
    this.maxpOff = tables.get("maxp")!.off;
    this.hmtxOff = tables.get("hmtx")!.off;
    this.locaOff = tables.get("loca")!.off;
    this.glyfOff = tables.get("glyf")!.off;
    this.unitsPerEm = this.r.u16(this.headOff + 18);
    this.indexToLocFormat = this.r.i16(this.headOff + 50);
    this.numGlyphs = this.r.u16(this.maxpOff + 4);
    this.numHMetrics = this.r.u16(this.hheaOff + 34);
    this.parseCmap(tables.get("cmap")!.off);
    const kern = tables.get("kern");
    if (kern) this.parseKern(kern.off);
  }

  parseCmap(off: number): void {
    const r = this.r;
    const numTables = r.u16(off + 2);
    let fmt4 = -1; let fmt12 = -1;
    for (let i = 0; i < numTables; i++) {
      const e = off + 4 + i * 8;
      const platform = r.u16(e); const encoding = r.u16(e + 2);
      const sub = r.u32(e + 4);
      const fmt = r.u16(off + sub);
      if (fmt === 4 && fmt4 < 0) fmt4 = off + sub;
      if (fmt === 12 && fmt12 < 0) fmt12 = off + sub;
      // Prefer a Unicode BMP table; keep first of each format regardless.
      void platform; void encoding;
    }
    if (fmt12 >= 0) {
      const nGroups = r.u32(fmt12 + 12);
      const startChar: number[] = []; const endChar: number[] = []; const startGlyph: number[] = [];
      for (let i = 0; i < nGroups; i++) {
        const g = fmt12 + 16 + i * 12;
        startChar.push(r.u32(g)); endChar.push(r.u32(g + 4)); startGlyph.push(r.u32(g + 8));
      }
      this.cmap12 = { startChar, endChar, startGlyph };
    }
    if (fmt4 >= 0) {
      const segCount = r.u16(fmt4 + 6) / 2;
      const endCodes: number[] = []; const startCodes: number[] = [];
      const idDeltas: number[] = []; const idRangeOffsets: number[] = [];
      let p = fmt4 + 14;
      for (let i = 0; i < segCount; i++) endCodes.push(r.u16(p + i * 2));
      p += segCount * 2 + 2; // skip reservedPad
      for (let i = 0; i < segCount; i++) startCodes.push(r.u16(p + i * 2));
      p += segCount * 2;
      for (let i = 0; i < segCount; i++) idDeltas.push(r.i16(p + i * 2));
      p += segCount * 2;
      const rangeBase = p;
      for (let i = 0; i < segCount; i++) idRangeOffsets.push(r.u16(p + i * 2));
      p += segCount * 2;
      const glyphIds: number[] = [];
      while (p + 1 < this.r.buf.length) { glyphIds.push(r.u16(p)); p += 2; }
      void rangeBase;
      this.cmap4 = { endCodes, startCodes, idDeltas, idRangeOffsets, glyphIds, segCount };
    }
  }

  parseKern(off: number): void {
    const r = this.r;
    const nTables = r.u16(off + 2);
    let p = off + 4;
    for (let t = 0; t < nTables; t++) {
      const subLen = r.u16(p + 2);
      const coverage = r.u16(p + 4);
      const format = coverage >> 8;
      if (format === 0) {
        const nPairs = r.u16(p + 6);
        let q = p + 14;
        for (let i = 0; i < nPairs; i++) {
          const left = r.u16(q); const right = r.u16(q + 2); const val = r.i16(q + 4);
          this.kernPairs.set((left << 16) | right, val);
          q += 6;
        }
      }
      p += subLen;
    }
  }

  glyphIndex(code: number): number {
    if (this.cmap12) {
      const c = this.cmap12;
      let lo = 0; let hi = c.startChar.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (code < c.startChar[mid]) hi = mid - 1;
        else if (code > c.endChar[mid]) lo = mid + 1;
        else return c.startGlyph[mid] + (code - c.startChar[mid]);
      }
    }
    const m = this.cmap4;
    if (m) {
      for (let i = 0; i < m.segCount; i++) {
        if (code >= m.startCodes[i] && code <= m.endCodes[i]) {
          const delta = m.idDeltas[i];
          if (m.idRangeOffsets[i] === 0) return (code + delta) & 0xffff;
          const idxOff = m.idRangeOffsets[i] / 2 + (code - m.startCodes[i]) + i - m.segCount;
          const g = m.glyphIds[idxOff] || 0;
          if (g === 0) return 0;
          return (g + delta) & 0xffff;
        }
      }
    }
    return 0;
  }

  advance(gid: number): number {
    if (gid < this.numHMetrics) return this.r.u16(this.hmtxOff + gid * 4);
    return this.r.u16(this.hmtxOff + (this.numHMetrics - 1) * 4);
  }

  kern(left: number, right: number): number {
    return this.kernPairs.get((left << 16) | right) || 0;
  }

  glyphOffset(gid: number): [number, number] {
    const r = this.r;
    if (this.indexToLocFormat === 0) {
      const a = r.u16(this.locaOff + gid * 2) * 2;
      const b = r.u16(this.locaOff + (gid + 1) * 2) * 2;
      return [a, b];
    }
    const a = r.u32(this.locaOff + gid * 4);
    const b = r.u32(this.locaOff + (gid + 1) * 4);
    return [a, b];
  }

  outline(gid: number): GlyphOutline {
    const cached = this.outlineCache.get(gid);
    if (cached) return cached;
    const out = this.buildOutline(gid, 0);
    this.outlineCache.set(gid, out);
    return out;
  }

  // Recursive outline builder with a depth guard for composite glyphs.
  buildOutline(gid: number, depth: number): GlyphOutline {
    const r = this.r;
    const [start, end] = this.glyphOffset(gid);
    const adv = this.advance(gid);
    if (end <= start || depth > 4) return { contours: [], advance: adv };
    const base = this.glyfOff + start;
    const numContours = r.i16(base);
    if (numContours >= 0) return { contours: this.simpleOutline(base, numContours), advance: adv };
    // Composite glyph.
    const contours: Contour[] = [];
    let p = base + 10;
    let useMyMetrics = false;
    let myAdvance = adv;
    for (;;) {
      const flags = r.u16(p); const compGid = r.u16(p + 2); p += 4;
      let arg1 = 0; let arg2 = 0;
      if (flags & 0x0001) { arg1 = r.i16(p); arg2 = r.i16(p + 2); p += 4; }
      else { arg1 = r.u8(p); arg2 = r.u8(p + 1); p += 2; }
      let a = 1, b = 0, c = 0, d = 1; // 2x2 transform
      if (flags & 0x0008) { const s = r.f2dot14(p); a = s; d = s; p += 2; }
      else if (flags & 0x0040) { a = r.f2dot14(p); d = r.f2dot14(p + 2); p += 4; }
      else if (flags & 0x0080) { a = r.f2dot14(p); b = r.f2dot14(p + 2); c = r.f2dot14(p + 4); d = r.f2dot14(p + 6); p += 8; }
      if (flags & 0x0200) { useMyMetrics = true; myAdvance = this.advance(compGid); }
      const dx = (flags & 0x0002) ? arg1 : 0;
      const dy = (flags & 0x0002) ? arg2 : 0;
      const sub = this.buildOutline(compGid, depth + 1);
      for (const contour of sub.contours) {
        contours.push(contour.map((pt) => ({
          x: a * pt.x + c * pt.y + dx,
          y: b * pt.x + d * pt.y + dy,
          on: pt.on,
        })));
      }
      void useMyMetrics;
      if (!(flags & 0x0020)) break;
    }
    return { contours, advance: myAdvance };
  }

  simpleOutline(base: number, numContours: number): Contour[] {
    const r = this.r;
    const endPts: number[] = [];
    for (let i = 0; i < numContours; i++) endPts.push(r.u16(base + 10 + i * 2));
    const numPoints = numContours === 0 ? 0 : endPts[endPts.length - 1] + 1;
    let p = base + 10 + numContours * 2;
    const instrLen = r.u16(p); p += 2 + instrLen;
    const flags: number[] = [];
    while (flags.length < numPoints) {
      const f = r.u8(p); p++;
      flags.push(f);
      if (f & 0x08) {
        const rep = r.u8(p); p++;
        for (let i = 0; i < rep; i++) flags.push(f);
      }
    }
    const xs: number[] = []; let x = 0;
    for (let i = 0; i < numPoints; i++) {
      const f = flags[i];
      if (f & 0x02) {
        const v = r.u8(p); p++;
        x += (f & 0x10) ? v : -v;
      } else if (!(f & 0x10)) {
        x += r.i16(p); p += 2;
      }
      xs.push(x);
    }
    const ys: number[] = []; let y = 0;
    for (let i = 0; i < numPoints; i++) {
      const f = flags[i];
      if (f & 0x04) {
        const v = r.u8(p); p++;
        y += (f & 0x20) ? v : -v;
      } else if (!(f & 0x20)) {
        y += r.i16(p); p += 2;
      }
      ys.push(y);
    }
    // Split into contours and expand implied on-curve points.
    const contours: Contour[] = [];
    let start = 0;
    for (let c = 0; c < numContours; c++) {
      const end = endPts[c];
      const raw: GlyphPoint[] = [];
      for (let i = start; i <= end; i++) raw.push({ x: xs[i], y: ys[i], on: (flags[i] & 0x01) !== 0 });
      contours.push(expandContour(raw));
      start = end + 1;
    }
    return contours;
  }
}

// Insert implied on-curve points between consecutive off-curve points,
// and fix a contour that starts/ends off-curve (TrueType rule).
function expandContour(raw: GlyphPoint[]): Contour {
  if (raw.length === 0) return [];
  const pts: GlyphPoint[] = [];
  const n = raw.length;
  for (let i = 0; i < n; i++) {
    const cur = raw[i];
    const prev = raw[(i - 1 + n) % n];
    if (!cur.on && !prev.on && i > 0) {
      pts.push({ x: (prev.x + cur.x) / 2, y: (prev.y + cur.y) / 2, on: true });
    }
    pts.push(cur);
  }
  // If first and last are both off-curve, insert an implied point between them.
  if (!pts[0].on && !pts[pts.length - 1].on) {
    const a = pts[0]; const b = pts[pts.length - 1];
    pts.unshift({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });
  }
  // Rotate so the contour starts on-curve.
  while (pts.length > 0 && !pts[0].on) pts.push(pts.shift()!);
  return pts;
}

// ---------------------------------------------------------------------------
// Quadratic flattening + supersampled rasterizer (non-zero winding)
// ---------------------------------------------------------------------------
type Seg = { x0: number; y0: number; x1: number; y1: number };

function flattenContour(pts: Contour, tol: number, out: Seg[]): void {
  const n = pts.length;
  if (n === 0) return;
  // Walk the contour: each step is either a line (on->on) or a quadratic (on->off->on).
  let i = 0;
  while (i < n) {
    const p0 = pts[i];
    const p1 = pts[(i + 1) % n];
    if (p1.on) {
      out.push({ x0: p0.x, y0: p0.y, x1: p1.x, y1: p1.y });
      i += 1;
    } else {
      const p2 = pts[(i + 2) % n];
      subdivideQuad(p0, p1, p2, tol, out, 0);
      i += 2;
    }
  }
}

function subdivideQuad(p0: GlyphPoint, p1: GlyphPoint, p2: GlyphPoint, tol: number, out: Seg[], depth: number): void {
  // Distance of control point from the chord p0->p2 (flatness measure).
  const dx = p2.x - p0.x; const dy = p2.y - p0.y;
  const len = Math.hypot(dx, dy);
  let dist = 0;
  if (len > 0) dist = Math.abs((p1.x - p0.x) * dy - (p1.y - p0.y) * dx) / len;
  if (dist <= tol || depth >= 8) {
    out.push({ x0: p0.x, y0: p0.y, x1: p2.x, y1: p2.y });
    return;
  }
  const m01 = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2, on: true };
  const m12 = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2, on: true };
  const m = { x: (m01.x + m12.x) / 2, y: (m01.y + m12.y) / 2, on: true };
  subdivideQuad(p0, m01, m, tol, out, depth + 1);
  subdivideQuad(m, m12, p2, tol, out, depth + 1);
}

const SS = 4; // supersampling factor per axis

type GlyphBitmap = {
  w: number; h: number; // 1x pixel size
  offX: number; offY: number; // top-left of bitmap relative to pen (x) / baseline (y), in px
  advance: number; // px
  alpha: Uint8Array; // w*h, 0..255 coverage
};

class FontFace {
  ttf: TTF;
  cache: Map<string, GlyphBitmap> = new Map();
  missing = 0;
  constructor(buf: Buffer) { this.ttf = new TTF(buf); }

  glyphId(code: number): number { return this.ttf.glyphIndex(code); }

  // Rasterize one glyph at integer pixel size into a 1x alpha bitmap.
  rasterize(gid: number, px: number): GlyphBitmap {
    const key = gid + ":" + px;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const ttf = this.ttf;
    const outline = ttf.outline(gid);
    const upem = ttf.unitsPerEm;
    const scale = (px * SS) / upem; // font units -> subpixels
    // Bounds in font units.
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (const c of outline.contours) for (const p of c) {
      if (p.x < xMin) xMin = p.x; if (p.x > xMax) xMax = p.x;
      if (p.y < yMin) yMin = p.y; if (p.y > yMax) yMax = p.y;
    }
    const tol = (upem / (px * SS)) * 0.5;
    const advPx = (outline.advance * px) / upem;
    if (!isFinite(xMin)) {
      const empty: GlyphBitmap = { w: 0, h: 0, offX: 0, offY: 0, advance: advPx, alpha: new Uint8Array(0) };
      this.cache.set(key, empty);
      return empty;
    }
    // Subpixel bitmap, with a 1-subpixel border.
    const sw = Math.ceil((xMax - xMin) * scale) + 2;
    const sh = Math.ceil((yMax - yMin) * scale) + 2;
    const cov = new Uint8Array(sw * sh);
    const segs: Seg[] = [];
    for (const c of outline.contours) {
      // Transform to subpixel coords: x' = (x - xMin)*scale + 1, y' = (yMax - y)*scale + 1
      const tc: Contour = c.map((p) => ({ x: (p.x - xMin) * scale + 1, y: (yMax - p.y) * scale + 1, on: p.on }));
      flattenContour(tc, tol * scale, segs);
    }
    // Scanline fill, non-zero winding.
    for (let row = 0; row < sh; row++) {
      const y = row + 0.5;
      const hits: { x: number; dir: number }[] = [];
      for (const s of segs) {
        if (s.y0 === s.y1) continue;
        const lo = Math.min(s.y0, s.y1); const hi = Math.max(s.y0, s.y1);
        if (y < lo || y >= hi) continue; // half-open: avoid double-counting vertices
        const t = (y - s.y0) / (s.y1 - s.y0);
        hits.push({ x: s.x0 + t * (s.x1 - s.x0), dir: s.y1 > s.y0 ? 1 : -1 });
      }
      if (hits.length === 0) continue;
      hits.sort((a, b) => a.x - b.x);
      let winding = 0;
      for (let i = 0; i + 1 < hits.length; i++) {
        winding += hits[i].dir;
        if (winding !== 0) {
          const x0 = Math.max(0, Math.ceil(hits[i].x - 0.5));
          const x1 = Math.min(sw, Math.ceil(hits[i + 1].x - 0.5));
          for (let x = x0; x < x1; x++) cov[row * sw + x] = 1;
        }
      }
    }
    // Downsample SSxSS -> 1x alpha.
    const w = Math.ceil(sw / SS); const h = Math.ceil(sh / SS);
    const alpha = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0; let cnt = 0;
        for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
          const px2 = x * SS + sx; const py2 = y * SS + sy;
          if (px2 < sw && py2 < sh) { sum += cov[py2 * sw + px2]; cnt++; }
        }
        alpha[y * w + x] = cnt === 0 ? 0 : Math.round((sum / cnt) * 255);
      }
    }
    const bmp: GlyphBitmap = {
      w, h,
      offX: (xMin * px) / upem - 1 / SS,
      offY: (-yMax * px) / upem - 1 / SS,
      advance: advPx,
      alpha,
    };
    this.cache.set(key, bmp);
    return bmp;
  }

  // Width of a string at integer pixel size (with kerning).
  measure(text: string, px: number): number {
    let w = 0; let prev = -1;
    for (const ch of text) {
      const gid = this.glyphId(ch.codePointAt(0)!);
      if (gid === 0 && ch !== " ") this.missing++;
      w += this.rasterize(gid, px).advance;
      if (prev >= 0) w += (this.ttf.kern(prev, gid) * px) / this.ttf.unitsPerEm;
      prev = gid;
    }
    return w;
  }
}

// ---------------------------------------------------------------------------
// PNG encoder (stdlib zlib; deterministic — no tIME chunk, fixed level)
// ---------------------------------------------------------------------------
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  const crc = crc32(Buffer.concat([Buffer.from(type, "ascii"), data]));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}
function encodePNG(width: number, height: number, rgb: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type 2 = RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// Canvas: RGB buffer + drawing primitives + text layout (kerning, wrap)
// ---------------------------------------------------------------------------
type RGB = [number, number, number];

class Canvas {
  w: number; h: number; buf: Uint8Array;
  constructor(w: number, h: number, bg: RGB) {
    this.w = w; this.h = h;
    this.buf = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) { this.buf[i * 3] = bg[0]; this.buf[i * 3 + 1] = bg[1]; this.buf[i * 3 + 2] = bg[2]; }
  }
  setPx(x: number, y: number, c: RGB): void {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 3;
    this.buf[i] = c[0]; this.buf[i + 1] = c[1]; this.buf[i + 2] = c[2];
  }
  blendPx(x: number, y: number, c: RGB, a: number): void {
    if (a <= 0) return;
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 3;
    if (a >= 255) { this.buf[i] = c[0]; this.buf[i + 1] = c[1]; this.buf[i + 2] = c[2]; return; }
    const ia = 255 - a;
    this.buf[i] = (c[0] * a + this.buf[i] * ia) / 255 | 0;
    this.buf[i + 1] = (c[1] * a + this.buf[i + 1] * ia) / 255 | 0;
    this.buf[i + 2] = (c[2] * a + this.buf[i + 2] * ia) / 255 | 0;
  }
  fillRect(x: number, y: number, w: number, h: number, c: RGB): void {
    const x0 = Math.max(0, Math.floor(x)); const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.w, Math.ceil(x + w)); const y1 = Math.min(this.h, Math.ceil(y + h));
    for (let yy = y0; yy < y1; yy++) {
      const base = (yy * this.w + x0) * 3;
      for (let xx = x0; xx < x1; xx++) {
        const i = base + (xx - x0) * 3;
        this.buf[i] = c[0]; this.buf[i + 1] = c[1]; this.buf[i + 2] = c[2];
      }
    }
  }
  fillRoundedRect(x: number, y: number, w: number, h: number, r: number, c: RGB): void {
    const x0 = Math.floor(x); const y0 = Math.floor(y); const x1 = Math.ceil(x + w); const y1 = Math.ceil(y + h);
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const cx = Math.min(Math.max(xx + 0.5, x + r), x + w - r);
        const cy = Math.min(Math.max(yy + 0.5, y + r), y + h - r);
        const dx = xx + 0.5 - cx; const dy = yy + 0.5 - cy;
        if (dx * dx + dy * dy <= r * r) this.setPx(xx, yy, c);
      }
    }
  }
  fillCircle(cx: number, cy: number, r: number, c: RGB): void {
    const y0 = Math.max(0, Math.floor(cy - r)); const y1 = Math.min(this.h - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - cy;
      const dx = Math.sqrt(Math.max(0, r * r - dy * dy));
      const x0 = Math.max(0, Math.ceil(cx - dx)); const x1 = Math.min(this.w - 1, Math.floor(cx + dx));
      for (let x = x0; x <= x1; x++) this.setPx(x, y, c);
    }
  }
  // Filled polygon, even-odd rule.
  fillPolygon(pts: [number, number][], c: RGB): void {
    let minY = Infinity; let maxY = -Infinity;
    for (const p of pts) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
    const y0 = Math.max(0, Math.floor(minY)); const y1 = Math.min(this.h - 1, Math.ceil(maxY));
    for (let y = y0; y <= y1; y++) {
      const yc = y + 0.5;
      const xs: number[] = [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i]; const b = pts[(i + 1) % pts.length];
        if (a[1] === b[1]) continue;
        const lo = Math.min(a[1], b[1]); const hi = Math.max(a[1], b[1]);
        if (yc < lo || yc >= hi) continue;
        const t = (yc - a[1]) / (b[1] - a[1]);
        xs.push(a[0] + t * (b[0] - a[0]));
      }
      xs.sort((p, q) => p - q);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const x0 = Math.max(0, Math.ceil(xs[i])); const x1 = Math.min(this.w - 1, Math.floor(xs[i + 1]));
        for (let x = x0; x <= x1; x++) this.setPx(x, y, c);
      }
    }
  }
  // Thick line as a quad.
  line(x0: number, y0: number, x1: number, y1: number, t: number, c: RGB): void {
    const dx = x1 - x0; const dy = y1 - y0;
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * (t / 2); const ny = (dx / len) * (t / 2);
    this.fillPolygon([[x0 + nx, y0 + ny], [x1 + nx, y1 + ny], [x1 - nx, y1 - ny], [x0 - nx, y0 - ny]], c);
  }
  // Draw one glyph bitmap (1x alpha) blended.
  drawGlyph(bmp: GlyphBitmap, x: number, y: number, c: RGB): void {
    const x0 = Math.round(x); const y0 = Math.round(y);
    for (let row = 0; row < bmp.h; row++) {
      const yy = y0 + row;
      if (yy < 0 || yy >= this.h) continue;
      for (let col = 0; col < bmp.w; col++) {
        const a = bmp.alpha[row * bmp.w + col];
        if (a === 0) continue;
        this.blendPx(x0 + col, yy, c, a);
      }
    }
  }
  // Draw text; y is the baseline. Returns the drawn width.
  drawText(x: number, baselineY: number, text: string, face: FontFace, px: number, c: RGB): number {
    let pen = x; let prev = -1;
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      const gid = face.glyphId(code);
      const bmp = face.rasterize(gid, px);
      this.drawGlyph(bmp, pen + bmp.offX, baselineY + bmp.offY, c);
      pen += bmp.advance;
      if (prev >= 0) pen += (face.ttf.kern(prev, gid) * px) / face.ttf.unitsPerEm;
      prev = gid;
    }
    return pen - x;
  }
  drawTextCentered(cx: number, baselineY: number, text: string, face: FontFace, px: number, c: RGB): void {
    const w = face.measure(text, px);
    this.drawText(cx - w / 2, baselineY, text, face, px, c);
  }
  // Greedy word wrap; returns lines that each fit maxW (a single too-long word is hard-split).
  wrapText(text: string, face: FontFace, px: number, maxW: number): string[] {
    const words = text.split(/\s+/).filter((s) => s.length > 0);
    const lines: string[] = [];
    let cur = "";
    for (const word of words) {
      const trial = cur === "" ? word : cur + " " + word;
      if (face.measure(trial, px) <= maxW || cur === "") {
        cur = trial;
      } else {
        lines.push(cur);
        cur = word;
      }
    }
    if (cur !== "") lines.push(cur);
    // Hard-split any line still too wide.
    const out: string[] = [];
    for (const line of lines) {
      if (face.measure(line, px) <= maxW) { out.push(line); continue; }
      let part = "";
      for (const ch of line) {
        if (face.measure(part + ch, px) > maxW && part !== "") { out.push(part); part = ch; }
        else part += ch;
      }
      if (part !== "") out.push(part);
    }
    return out;
  }
  // Draw wrapped lines starting at (x, firstBaseline), returns baseline after last line.
  drawLines(x: number, firstBaseline: number, lines: string[], face: FontFace, px: number, lineH: number, c: RGB, maxW?: number): number {
    let y = firstBaseline;
    for (const line of lines) {
      if (maxW !== undefined) {
        // centre each line within maxW
        const w = face.measure(line, px);
        this.drawText(x + (maxW - w) / 2, y, line, face, px, c);
      } else {
        this.drawText(x, y, line, face, px, c);
      }
      y += lineH;
    }
    return y;
  }
}

// Uppercase helper that keeps the font's own glyphs (DejaVu has full caps).
function upper(s: string): string { return s.toUpperCase(); }

// ---------------------------------------------------------------------------
// Fonts, palette, story data (English text for the image; facts from the brief
// + the late-news refresh), mini scenes, world map, layout, main()
// ---------------------------------------------------------------------------
import { fileURLToPath } from "node:url";

const INK: RGB = [26, 26, 26];
const PAPER: RGB = [247, 243, 234];
const PAPER2: RGB = [255, 255, 255];
const RED: RGB = [185, 28, 28];
const GREY: RGB = [100, 100, 100];
const LIGHTGREY: RGB = [210, 205, 195];
const DARKLINE: RGB = [60, 60, 60];

const REGION_COLOR: Record<string, RGB> = {
  EUROPE: [37, 99, 235],
  "MIDDLE EAST": [180, 83, 9],
  "EAST ASIA": [220, 38, 38],
  "SE ASIA": [13, 148, 136],
  "SOUTH ASIA": [124, 58, 237],
  AFRICA: [21, 128, 61],
  "N. AMERICA": [30, 64, 175],
  "LATIN AM.": [234, 88, 12],
  OCEANIA: [8, 145, 178],
  GLOBAL: [71, 85, 105],
};
const TAG_COLOR: Record<string, RGB> = {
  CONFIRMED: [21, 128, 61],
  OFFICIAL: [30, 64, 175],
  REPORTED: [180, 83, 9],
  CLAIM: [120, 53, 15],
};

type Lead = {
  n: number; city: string; region: string; tag: string;
  headline: string; body: string; why: string; source: string;
  scene: string; lat: number; lon: number;
};

// Body/WHY are kept short so they fit 2 lines in a 254px text column.
const LEADS: Lead[] = [
  { n: 1, city: "KYIV", region: "EUROPE", tag: "REPORTED",
    headline: "Russian drone hits Kyiv mall; 4 dead",
    body: "Drone hits Obolon mall; 4 dead, 7 hurt. Moscow claims Kyiv fired 918 drones overnight.",
    why: "A mall in the capital — the daily face of the drone war for Kyiv's people.",
    source: "Klitschko / Reuters", scene: "kyiv", lat: 50.45, lon: 30.52 },
  { n: 2, city: "WASHINGTON", region: "N. AMERICA", tag: "CONFIRMED",
    headline: "Huang grilled 3 hours; admits chips smuggled",
    body: "Huang admits chips smuggled; Warren: he lied. NVDA −0.8%; board subpoena looms.",
    why: "The top AI chipmaker answers in the Senate for how its chips reach China.",
    source: "Senate / NPR / Reuters", scene: "senate", lat: 38.9, lon: -77.04 },
  { n: 3, city: "GAZA", region: "MIDDLE EAST", tag: "REPORTED",
    headline: "Storm drowns boy, 5; floods 20,000 tents",
    body: "Boy, 5, drowns in a rain pool; 20,000+ tents flooded, 4,902 families hit. Storm began Wed.",
    why: "Displaced Gazans now drown and freeze in tents, two months after the ceasefire.",
    source: "Gaza Winter Emergency Committee", scene: "gaza", lat: 31.5, lon: 34.45 },
  { n: 4, city: "TIANJIN", region: "EAST ASIA", tag: "CONFIRMED",
    headline: "Kim ends first state visit to China in 44 years",
    body: "Kim tours Tianjin and heads home, ending a 1–3 Dec state visit — the first since 1982.",
    why: "Kim's first state visit in 44 years cements the Beijing–Pyongyang axis.",
    source: "KCNA / Chinese state media", scene: "tianjin", lat: 39.08, lon: 117.2 },
  { n: 5, city: "GLOBAL", region: "GLOBAL", tag: "CONFIRMED",
    headline: "Bitcoin crashes ~12% to ~$52,000",
    body: "Bitcoin closes ~$52,000, lowest since Aug 2024; Coinbase −11.1% after a US crypto warning.",
    why: "Crypto's 2026 rally cracks the same day tech earnings split the market.",
    source: "Market data", scene: "markets", lat: 40.71, lon: -74.01 },
  { n: 6, city: "NEPAL", region: "SOUTH ASIA", tag: "REPORTED",
    headline: "Flood toll nearly doubles to 5,366",
    body: "3,915 missing from August's floods declared dead, nearly doubling the toll. 1,370 still missing.",
    why: "August's flood is now one of 2026's deadliest disasters.",
    source: "NDRRMA / AFP", scene: "nepal", lat: 28.39, lon: 84.12 },
  { n: 7, city: "OSLO", region: "EUROPE", tag: "REPORTED",
    headline: "Ruling party ousts Nobel Peace Prize chair",
    body: "Norway's ruling party removes the Nobel Peace Prize chair in a first.",
    why: "The Nobel committee's independence is now in question.",
    source: "Reuters / AP", scene: "oslo", lat: 59.91, lon: 10.75 },
  { n: 8, city: "RIYADH", region: "MIDDLE EAST", tag: "REPORTED",
    headline: "Houthi missile at Riyadh intercepted",
    body: "Saudi defences intercept a Houthi missile over Riyadh; debris hits an office tower, 4 hurt.",
    why: "Yemen's war reaches the Saudi capital again — the Red Sea war can hit a G20 capital.",
    source: "Saudi authorities / wire", scene: "riyadh", lat: 24.71, lon: 46.68 },
  { n: 9, city: "E. DR CONGO", region: "AFRICA", tag: "REPORTED",
    headline: "350+ civilians killed in 3 months",
    body: "350+ civilians killed in eastern DR Congo in 3 months; an IS-linked group killed 61+ near Beni.",
    why: "One of the world's deadliest conflicts flares again — and spills into Burundi.",
    source: "HRW / UN", scene: "congo", lat: -1.5, lon: 29.5 },
  { n: 10, city: "CARACAS", region: "LATIN AM.", tag: "REPORTED",
    headline: "PDVSA signs $6.4bn oil deal",
    body: "PDVSA signs a $6.4bn oil deal led by interim chief Rodríguez.",
    why: "Venezuela's first giant oil deal under interim rule — a $6.4bn bet it is open again.",
    source: "Rio Times / PDVSA", scene: "caracas", lat: 10.49, lon: -66.88 },
  { n: 11, city: "SE ASIA", region: "SE ASIA", tag: "REPORTED",
    headline: "ASEAN warns Thai–Cambodia truce is fragile",
    body: "ASEAN warns the Thai–Cambodia truce is fragile and clashes may return.",
    why: "Two neighbours are one incident from war — and ASEAN is the only forum holding the truce.",
    source: "ASEAN / Philippines DOTr", scene: "asean", lat: 14.1, lon: 121.02 },
];

type ListItem = { n: number; city: string; region: string; tag: string; text: string };
const LIST: ListItem[] = [
  { n: 12, city: "MADRID", region: "EUROPE", tag: "REPORTED", text: "Spain's PP winner opens talks with the right to form a government" },
  { n: 13, city: "COPENHAGEN / PARIS", region: "EUROPE", tag: "REPORTED", text: "Denmark and France sign a nuclear deal" },
  { n: 14, city: "BRUSSELS", region: "EUROPE", tag: "OFFICIAL", text: "NATO aid to Ukraine reaches €67bn" },
  { n: 15, city: "DAMASCUS / WASHINGTON", region: "MIDDLE EAST", tag: "OFFICIAL", text: "Trump opens Syria to US military aid" },
  { n: 16, city: "WASHINGTON", region: "MIDDLE EAST", tag: "REPORTED", text: "Trump won't back an Israel strike on Iran" },
  { n: 17, city: "STRAIT OF HORMUZ", region: "MIDDLE EAST", tag: "CLAIM", text: "IRGC claims another tanker blast east of the Strait of Hormuz" },
  { n: 18, city: "BEIJING", region: "EAST ASIA", tag: "OFFICIAL", text: "China's central bank weighs AI impact; policy stays supportive" },
  { n: 19, city: "ASIA MARKETS", region: "EAST ASIA", tag: "CONFIRMED", text: "Kospi +2.4–3.2%, Nikkei +1.3–1.7%; Hang Seng tech falls" },
  { n: 20, city: "TOKYO", region: "EAST ASIA", tag: "REPORTED", text: "Nikkei: peaceful Taiwan reunification would shift the US defence line" },
  { n: 21, city: "TAGAYTAY", region: "SE ASIA", tag: "OFFICIAL", text: "32nd ASEAN Transport Ministers' Meeting opens in Tagaytay" },
  { n: 22, city: "MANILA", region: "SE ASIA", tag: "OFFICIAL", text: "Philippines first ASEAN founder to ratify the extradition treaty" },
  { n: 23, city: "NEW DELHI", region: "SOUTH ASIA", tag: "REPORTED", text: "India growth cracks: domestic demand slows to 6.6% in Q2 FY27" },
  { n: 24, city: "NEW DELHI", region: "SOUTH ASIA", tag: "REPORTED", text: "India new investment announcements jump 44.3% to ₹39.08tr" },
  { n: 25, city: "MOSCOW", region: "SOUTH ASIA", tag: "OFFICIAL", text: "Sharif–Putin talks: closer cooperation + economic deal" },
  { n: 26, city: "EBOLA", region: "AFRICA", tag: "REPORTED", text: "Ebola could spread to 11 countries, model warns" },
  { n: 27, city: "ABUJA", region: "AFRICA", tag: "OFFICIAL", text: "Nigeria MPs approve $110m extra for the 2027 election" },
  { n: 28, city: "CAPE TOWN", region: "AFRICA", tag: "REPORTED", text: "122 bodies found at a Cape Town funeral home" },
  { n: 29, city: "NEW YORK", region: "N. AMERICA", tag: "CONFIRMED", text: "Salesforce -5% after earnings; Snowflake +8.5%" },
  { n: 30, city: "WASHINGTON", region: "N. AMERICA", tag: "OFFICIAL", text: "US air traffic system 'is breaking', transport chief tells senators" },
  { n: 31, city: "US", region: "N. AMERICA", tag: "REPORTED", text: "Man charged after telling police he planned to attack a mosque" },
  { n: 32, city: "BRASÍLIA", region: "LATIN AM.", tag: "REPORTED", text: "Brazil's economy shrinks 0.4% in Q3; Lula approval split at 48%" },
  { n: 33, city: "PERTH", region: "OCEANIA", tag: "REPORTED", text: "Nathan Lyon speaks out after being dropped from Australia's Test squad" },
  { n: 34, city: "AUCKLAND", region: "OCEANIA", tag: "CONFIRMED", text: "FIBA U15 Oceania Cup: Australia beat NZ 68–60" },
];

const BIG_NUMBERS: [string, string][] = [
  ["918", "drones Kyiv fired at Russia — Moscow claims"],
  ["5,366", "Nepal flood dead — revised toll"],
  ["20,000+", "tents flooded in Gaza"],
  ["~$52,000", "Bitcoin close, −12% — lowest since Aug 2024"],
  ["€67bn", "NATO aid to Ukraine"],
  ["350+", "civilians killed in E. DR Congo in 3 months"],
];

const UTC_EVENTS: [string, string][] = [
  ["06:49", "FIBA U15 semis"],
  ["09:31", "Sharif–Putin"],
  ["10:30", "BTC <$60k"],
  ["10:58", "NATO €67bn"],
  ["11:30", "Trump opens Syria aid"],
  ["12:18", "Spain PP talks"],
  ["15:00", "Huang testifies"],
];

const REGIONS: [string, number][] = [
  ["EUROPE", 5], ["MIDDLE EAST", 5], ["EAST ASIA", 4], ["SE ASIA", 3], ["SOUTH ASIA", 4],
  ["AFRICA", 4], ["N. AMERICA", 4], ["LATIN AM.", 2], ["OCEANIA", 2], ["GLOBAL", 1],
];

const DATE_CHECK: [string, string][] = [
  ["1 Dec", "Senegal migrant boat capsizes; 224 dead"],
  ["2 Dec", "Russian strikes kill 24–25 in Ukraine"],
  ["2 Dec", "US Senate passes Epstein Files Act II"],
  ["2 Dec", "China tests new space weapon, Pentagon says"],
  ["2 Dec", "Champions League: PSG beat Man City"],
  ["2 Dec", "UAE leaves Quad peace group for Sudan"],
  ["30 Nov", "Mexico quake 6.8, Chiapas; no deaths"],
  ["22 Nov", "COP31 in Antalya fails, no fossil-fuel deal"],
  ["5 Dec", "Gambia votes with marbles (not yet happened)"],
];

// ---------------------------------------------------------------------------
// Mini vector scenes for the lead cards (drawn in code, not photos).
// Scene strip is 62 wide x 112 tall.
// ---------------------------------------------------------------------------
function drawScene(cv: Canvas, x: number, y: number, w: number, h: number, kind: string): void {
  const cx = x + w / 2;
  switch (kind) {
    case "kyiv": {
      cv.fillRect(x, y, w, h, [52, 68, 96]); // night sky
      cv.fillRect(x, y + h * 0.62, w, h * 0.38, [38, 48, 64]); // ground
      cv.fillRect(x + 8, y + 34, 16, 40, [24, 30, 42]); // building
      cv.fillRect(x + 30, y + 26, 20, 48, [30, 38, 52]);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++) cv.fillRect(x + 11 + i * 5, y + 38 + j * 8, 3, 4, [250, 200, 90]);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++) cv.fillRect(x + 33 + i * 5, y + 30 + j * 8, 3, 4, [250, 200, 90]);
      cv.fillCircle(cx + 6, y + 22, 7, [255, 140, 40]); // explosion
      cv.fillCircle(cx + 2, y + 18, 4, [255, 220, 120]);
      cv.fillCircle(cx + 12, y + 14, 3, [255, 180, 80]);
      break;
    }
    case "senate": {
      cv.fillRect(x, y, w, h, [38, 68, 120]); // blue
      cv.fillRect(x, y + h * 0.66, w, h * 0.34, [28, 50, 88]);
      cv.fillCircle(cx, y + 34, 12, [240, 240, 235]); // dome
      cv.fillRect(x + 12, y + 44, 38, 6, [240, 240, 235]);
      for (let i = 0; i < 4; i++) cv.fillRect(x + 14 + i * 10, y + 50, 4, 24, [240, 240, 235]);
      cv.fillRect(x + 10, y + 74, 42, 5, [240, 240, 235]);
      cv.fillRect(x + 18, y + 20, 2, 6, [240, 240, 235]); // flag pole
      cv.fillPolygon([[x + 20, y + 20], [x + 30, y + 23], [x + 20, y + 26]], [200, 40, 40]);
      break;
    }
    case "gaza": {
      cv.fillRect(x, y, w, h, [70, 80, 95]); // storm sky
      cv.fillCircle(x + 14, y + 14, 10, [50, 55, 65]);
      cv.fillCircle(x + 34, y + 10, 12, [45, 50, 60]);
      cv.fillCircle(x + 50, y + 16, 9, [50, 55, 65]);
      for (let i = 0; i < 5; i++) cv.line(x + 8 + i * 10, y + 26, x + 4 + i * 10, y + 40, 1, [180, 200, 220]); // rain
      cv.fillRect(x, y + h * 0.6, w, h * 0.4, [60, 110, 150]); // flood water
      cv.fillPolygon([[x + 10, y + 62], [x + 26, y + 62], [x + 18, y + 46]], [200, 170, 120]); // tent
      cv.fillPolygon([[x + 34, y + 66], [x + 50, y + 66], [x + 42, y + 52]], [185, 150, 100]);
      cv.line(x + 6, y + 84, x + 56, y + 84, 1, [220, 230, 240]);
      cv.line(x + 6, y + 94, x + 56, y + 94, 1, [200, 215, 230]);
      break;
    }
    case "tianjin": {
      cv.fillRect(x, y, w, h, [178, 60, 50]); // red sky
      cv.fillCircle(x + 46, y + 16, 9, [255, 220, 130]); // sun
      cv.fillRect(x, y + h * 0.55, w, h * 0.45, [90, 40, 40]); // ground
      cv.fillRect(x + 6, y + 44, 4, 30, [60, 30, 30]); // crane
      cv.line(x + 6, y + 44, x + 34, y + 44, 2, [60, 30, 30]);
      cv.line(x + 30, y + 44, x + 30, y + 56, 1, [60, 30, 30]);
      cv.fillRect(x + 8, y + 62, 46, 14, [245, 245, 245]); // train body
      cv.fillPolygon([[x + 54, y + 62], [x + 60, y + 69], [x + 54, y + 76]], [245, 245, 245]);
      for (let i = 0; i < 4; i++) cv.fillRect(x + 12 + i * 10, y + 66, 6, 5, [40, 80, 140]);
      cv.fillRect(x, y + 78, w, 3, [40, 40, 40]);
      break;
    }
    case "markets": {
      cv.fillRect(x, y, w, h, [20, 26, 38]); // dark
      cv.fillRect(x + 8, y + 30, 6, 34, [220, 60, 60]); // red candles
      cv.fillRect(x + 18, y + 22, 6, 42, [220, 60, 60]);
      cv.fillRect(x + 28, y + 40, 6, 30, [200, 50, 50]);
      cv.fillRect(x + 38, y + 52, 6, 26, [200, 50, 50]);
      cv.fillRect(x + 48, y + 62, 6, 22, [190, 45, 45]);
      cv.line(x + 4, y + 24, x + 58, y + 78, 2, [255, 200, 60]); // falling line
      cv.fillCircle(x + 50, y + 66, 3, [255, 200, 60]);
      cv.fillRect(x + 6, y + 88, 50, 2, [120, 130, 145]);
      break;
    }
    case "nepal": {
      cv.fillRect(x, y, w, h, [140, 180, 220]); // sky
      cv.fillPolygon([[x, y + 60], [x + 20, y + 18], [x + 40, y + 60]], [90, 110, 140]); // mountains
      cv.fillPolygon([[x + 22, y + 60], [x + 44, y + 28], [x + 62, y + 60]], [70, 95, 130]);
      cv.fillPolygon([[x + 16, y + 26], [x + 24, y + 26], [x + 20, y + 18]], [255, 255, 255]);
      cv.fillRect(x, y + h * 0.6, w, h * 0.4, [70, 130, 180]); // flood water
      cv.fillRect(x + 8, y + 66, 14, 10, [150, 100, 60]); // house
      cv.fillPolygon([[x + 6, y + 66], [x + 15, y + 58], [x + 24, y + 66]], [120, 70, 40]);
      cv.fillRect(x + 40, y + 70, 12, 8, [150, 100, 60]);
      cv.line(x + 4, y + 86, x + 58, y + 86, 1, [220, 235, 245]);
      cv.line(x + 4, y + 96, x + 58, y + 96, 1, [200, 220, 235]);
      break;
    }
    case "oslo": {
      cv.fillRect(x, y, w, h, [30, 50, 90]); // navy
      cv.fillCircle(cx, y + 40, 15, [220, 175, 60]); // medal
      cv.fillCircle(cx, y + 40, 11, [245, 200, 80]);
      cv.fillCircle(cx, y + 40, 5, [180, 140, 40]);
      cv.fillPolygon([[cx - 12, y + 52], [cx - 4, y + 52], [cx - 14, y + 78]], [200, 40, 40]); // ribbon
      cv.fillPolygon([[cx + 12, y + 52], [cx + 4, y + 52], [cx + 14, y + 78]], [200, 40, 40]);
      cv.fillRect(x + 8, y + 86, 46, 3, [200, 200, 200]);
      break;
    }
    case "riyadh": {
      cv.fillRect(x, y, w, h, [18, 22, 40]); // night
      cv.fillCircle(x + 48, y + 12, 5, [240, 240, 220]); // moon
      cv.fillRect(x + 10, y + 30, 10, 50, [50, 55, 75]); // tower
      cv.fillRect(x + 26, y + 22, 12, 58, [60, 65, 88]);
      cv.fillRect(x + 44, y + 38, 9, 42, [50, 55, 75]);
      for (let i = 0; i < 4; i++) cv.fillRect(x + 28 + i * 3, y + 26 + i * 6, 2, 2, [250, 210, 100]);
      cv.fillCircle(x + 18, y + 16, 4, [255, 200, 80]); // intercept burst
      cv.line(x + 12, y + 10, x + 24, y + 22, 1, [255, 200, 80]);
      cv.line(x + 24, y + 10, x + 12, y + 22, 1, [255, 200, 80]);
      cv.fillRect(x, y + 84, w, 3, [70, 75, 95]);
      break;
    }
    case "congo": {
      cv.fillRect(x, y, w, h, [40, 90, 50]); // jungle green
      cv.fillCircle(x + 16, y + 22, 12, [60, 120, 70]);
      cv.fillCircle(x + 40, y + 16, 14, [55, 110, 65]);
      cv.fillRect(x, y + h * 0.62, w, h * 0.38, [30, 70, 40]);
      cv.fillRect(x + 8, y + 52, 3, 30, [90, 60, 30]); // trees
      cv.fillCircle(x + 9, y + 48, 7, [70, 130, 60]);
      cv.fillRect(x + 44, y + 56, 3, 26, [90, 60, 30]);
      cv.fillCircle(x + 45, y + 52, 7, [70, 130, 60]);
      cv.fillCircle(cx, y + 88, 6, [220, 50, 50]); // alert marker
      cv.fillRect(cx - 1, y + 84, 2, 8, [255, 255, 255]);
      break;
    }
    case "caracas": {
      cv.fillRect(x, y, w, h, [200, 170, 110]); // desert sky
      cv.fillCircle(x + 46, y + 14, 8, [255, 210, 110]);
      cv.fillRect(x, y + h * 0.6, w, h * 0.4, [140, 110, 70]); // ground
      cv.fillPolygon([[x + 24, y + 26], [x + 38, y + 26], [x + 44, y + 68], [x + 18, y + 68]], [40, 40, 45]); // derrick
      cv.line(x + 31, y + 26, x + 31, y + 16, 2, [40, 40, 45]);
      cv.fillRect(x + 8, y + 84, 12, 12, [90, 60, 30]); // barrel
      cv.fillRect(x + 44, y + 86, 12, 10, [90, 60, 30]);
      break;
    }
    case "asean": {
      cv.fillRect(x, y, w, h, [20, 60, 140]); // ASEAN blue
      cv.fillCircle(cx, y + 46, 24, [200, 40, 40]); // red disc
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
        cv.fillCircle(cx + Math.cos(a) * 15, y + 46 + Math.sin(a) * 15, 2, [255, 220, 80]);
      }
      cv.fillRect(x + 8, y + 82, 46, 3, [255, 220, 80]);
      cv.fillRect(x + 14, y + 90, 34, 3, [200, 210, 230]);
      break;
    }
    default: {
      cv.fillRect(x, y, w, h, [200, 200, 200]);
    }
  }
}

// ---------------------------------------------------------------------------
// World map (hand-coded simplified continent polygons, equirectangular)
// ---------------------------------------------------------------------------
const CONTINENTS: [number, number][][] = [
  // North America
  [[-168,66],[-140,70],[-125,71],[-110,68],[-95,80],[-85,80],[-80,73],[-75,62],[-70,45],[-75,38],[-80,32],[-85,28],[-90,21],[-95,18],[-100,16],[-105,20],[-110,23],[-115,30],[-125,40],[-125,49],[-140,60],[-155,58],[-165,60],[-168,66]],
  // Greenland
  [[-45,60],[-35,62],[-25,70],[-20,76],[-30,80],[-50,76],[-58,70],[-55,64],[-45,60]],
  // South America
  [[-80,10],[-75,5],[-70,0],[-60,-5],[-50,-5],[-40,-10],[-35,-20],[-40,-30],[-50,-35],[-60,-40],[-65,-45],[-70,-52],[-73,-40],[-72,-25],[-75,-15],[-80,-5],[-80,10]],
  // Africa
  [[-10,35],[-5,35],[0,37],[10,37],[15,32],[20,32],[30,31],[35,28],[40,20],[43,12],[48,11],[51,10],[45,0],[40,-10],[35,-18],[32,-25],[28,-32],[20,-35],[15,-30],[12,-18],[10,-5],[8,4],[0,5],[-8,5],[-15,10],[-17,15],[-15,25],[-10,35]],
  // Europe
  [[-10,36],[-9,43],[-2,48],[0,50],[5,53],[8,57],[10,59],[15,58],[18,56],[21,55],[24,58],[28,60],[30,62],[25,65],[20,70],[15,70],[10,68],[5,60],[0,55],[-5,50],[-10,45],[-10,36]],
  // Asia
  [[30,62],[40,68],[50,70],[60,70],[70,72],[80,73],[90,75],[100,77],[110,76],[120,73],[130,72],[140,72],[150,70],[160,66],[162,60],[158,55],[150,60],[142,55],[140,45],[135,40],[130,35],[127,33],[122,30],[120,25],[115,22],[110,20],[108,15],[105,10],[100,8],[98,12],[95,16],[92,20],[90,22],[88,22],[85,20],[82,17],[80,13],[77,8],[75,10],[72,20],[70,23],[66,25],[62,25],[58,26],[55,26],[52,28],[50,30],[48,30],[45,32],[42,35],[40,38],[38,40],[35,42],[32,42],[30,45],[30,50],[30,55],[30,62]],
  // Australia
  [[113,-22],[114,-30],[115,-35],[120,-34],[125,-32],[130,-32],[135,-35],[140,-38],[145,-38],[150,-37],[153,-32],[153,-27],[150,-22],[146,-19],[142,-15],[142,-11],[137,-12],[135,-15],[132,-12],[130,-13],[126,-14],[122,-17],[118,-20],[113,-22]],
  // UK
  [[-5,50],[-3,53],[-5,56],[-3,58],[-1,57],[0,53],[-2,51],[-5,50]],
  // Japan
  [[130,31],[132,33],[135,34],[138,35],[140,37],[141,40],[142,43],[144,44],[141,42],[139,38],[136,35],[133,33],[130,31]],
  // Indonesia
  [[95,5],[100,0],[105,-5],[110,-7],[115,-8],[120,-10],[125,-9],[130,-5],[135,-4],[140,-8],[138,-6],[132,-2],[128,0],[122,1],[118,0],[112,-2],[108,2],[104,2],[100,3],[95,5]],
];
// Manual nudges (map px) so close pins (Gaza/Riyadh) don't overlap.
const PIN_NUDGE: Record<number, [number, number]> = { 2: [-11, -7], 3: [-9, 6], 5: [11, 8], 7: [0, -4], 8: [9, -6], 1: [6, 0] };

function drawMap(cv: Canvas, x: number, y: number, w: number, h: number, face: FontFace, bold: FontFace): void {
  cv.fillRect(x, y, w, h, [223, 233, 242]); // ocean
  const proj = (lon: number, lat: number): [number, number] => [
    x + ((lon + 180) / 360) * w,
    y + ((84 - lat) / 140) * h,
  ];
  for (const poly of CONTINENTS) {
    cv.fillPolygon(poly.map(([lo, la]) => proj(lo, la)), [188, 204, 178]);
  }
  for (const lead of LEADS) {
    const [px, py] = proj(lead.lon, lead.lat);
    const [nx, ny] = PIN_NUDGE[lead.n] ?? [0, 0];
    const cx = px + nx; const cy = py + ny;
    cv.fillCircle(cx, cy, 8, RED);
    cv.fillCircle(cx, cy, 6.5, [200, 45, 45]);
    const num = String(lead.n);
    const nw = bold.measure(num, 9);
    cv.drawText(cx - nw / 2, cy + 3.5, num, bold, 9, [255, 255, 255]);
  }
}

// ---------------------------------------------------------------------------
// Layout helpers
// ---------------------------------------------------------------------------
function fitLines(cv: Canvas, text: string, face: FontFace, px: number, maxW: number, maxLines: number, label: string): string[] {
  const lines = cv.wrapText(text, face, px, maxW);
  if (lines.length > maxLines) {
    console.error(`OVERFLOW ${label}: ${lines.length} lines (max ${maxLines}) — "${text.slice(0, 60)}..."`);
    return lines.slice(0, maxLines);
  }
  return lines;
}
// One-line fit with ellipsis truncation.
function fitOneLine(cv: Canvas, text: string, face: FontFace, px: number, maxW: number, label: string): string {
  if (face.measure(text, px) <= maxW) return text;
  const words = text.split(" ");
  let cur = "";
  for (const w of words) {
    const trial = cur === "" ? w : cur + " " + w;
    if (face.measure(trial + "…", px) > maxW) break;
    cur = trial;
  }
  console.error(`TRUNCATED ${label}: "${text}" -> "${cur}…"`);
  return cur + "…";
}

// ---------------------------------------------------------------------------
// Layout — 1024 x 1024
// ---------------------------------------------------------------------------
const W = 1024; const H = 1024;
const M = 10; // margin

function render(): Canvas {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const fontDir = fs.existsSync(path.join(scriptDir, "fonts")) ? path.join(scriptDir, "fonts") : path.join(process.cwd(), "fonts");
  const regular = new FontFace(fs.readFileSync(path.join(fontDir, "DejaVuSans.ttf")));
  const bold = new FontFace(fs.readFileSync(path.join(fontDir, "DejaVuSans-Bold.ttf")));
  const italic = new FontFace(fs.readFileSync(path.join(fontDir, "DejaVuSans-Oblique.ttf")));
  const boldItalic = new FontFace(fs.readFileSync(path.join(fontDir, "DejaVuSans-BoldOblique.ttf")));

  const cv = new Canvas(W, H, PAPER);
  const contentW = W - 2 * M;

  // --- Masthead ---
  cv.drawTextCentered(W / 2, 40, "THE WORLD IN ONE PAGE", bold, 40, INK);
  cv.fillRect(M, 48, contentW, 2, INK);
  cv.drawTextCentered(W / 2, 62, "THURSDAY 3 DECEMBER 2026  ·  34 STORIES  ·  ONE PAGE  ·  COMPILED AFTER THE UTC DAY ENDED", bold, 12, RED);
  cv.drawTextCentered(W / 2, 78, "Russian drone hits Kyiv mall  ·  Huang grilled over China chips  ·  Bitcoin crashes to $52,000", italic, 13, INK);

  // --- Big-numbers strip ---
  const numY = 86; const numH = 52; const cellW = contentW / 6;
  cv.fillRect(M, numY, contentW, numH, PAPER2);
  cv.fillRect(M, numY, contentW, 1, DARKLINE);
  cv.fillRect(M, numY + numH - 1, contentW, 1, DARKLINE);
  BIG_NUMBERS.forEach(([num, label], i) => {
    const cx0 = M + i * cellW;
    if (i > 0) cv.fillRect(cx0, numY + 4, 1, numH - 8, LIGHTGREY);
    cv.drawTextCentered(cx0 + cellW / 2, numY + 24, num, bold, 23, RED);
    const lines = fitLines(cv, label, regular, 10, cellW - 10, 2, "number " + num);
    cv.drawLines(cx0 + 5, numY + 37, lines, regular, 10, 11, INK, cellW - 10);
  });

  // --- Day in UTC strip ---
  const utcY = 144;
  cv.fillRect(M, utcY, contentW, 22, [232, 228, 218]);
  const utcLabel = "DAY IN UTC";
  cv.drawText(M + 6, utcY + 15, utcLabel, bold, 11, RED);
  const utcText = UTC_EVENTS.map(([t, e]) => `${t} ${e}`).join("   ·   ");
  const utcW = bold.measure(utcLabel, 11) + 10 + regular.measure(utcText, 10);
  if (utcW > contentW - 12) console.error(`OVERFLOW utc strip: ${utcW.toFixed(0)}px > ${contentW - 12}px`);
  cv.drawText(M + 6 + bold.measure(utcLabel, 11) + 10, utcY + 15, utcText, regular, 10, INK);

  // --- Region chips ---
  const chipY = 172;
  let chipX = M;
  const chipGap = 14;
  for (const [name, count] of REGIONS) {
    const label = `${name} ${count}`;
    const w = bold.measure(label, 10) + 14;
    cv.fillCircle(chipX + 5, chipY + 9, 4, REGION_COLOR[name]);
    cv.drawText(chipX + 12, chipY + 13, label, bold, 10, INK);
    chipX += w + chipGap;
  }

  // --- Lead cards: 3 cols x 4 rows, 328 x 112 ---
  const cardW = 328; const cardH = 112; const gap = 8;
  const gridY = 196;
  LEADS.forEach((lead, i) => {
    const col = i % 3; const row = Math.floor(i / 3);
    const x = M + col * (cardW + gap);
    const y = gridY + row * (cardH + gap);
    cv.fillRect(x, y, cardW, cardH, PAPER2);
    cv.fillRect(x, y, cardW, 1, DARKLINE);
    cv.fillRect(x, y + cardH - 1, cardW, 1, DARKLINE);
    cv.fillRect(x, y, 1, cardH, DARKLINE);
    cv.fillRect(x + cardW - 1, y, 1, cardH, DARKLINE);
    // Scene strip (62 wide) + number badge.
    drawScene(cv, x + 1, y + 1, 61, cardH - 2, lead.scene);
    cv.fillCircle(x + 14, y + 14, 10, RED);
    const nn = String(lead.n);
    cv.drawText(x + 14 - bold.measure(nn, 11) / 2, y + 18, nn, bold, 11, [255, 255, 255]);
    const tx = x + 68; const tw = 252;
    cv.drawText(tx, y + 14, `${lead.city} · ${lead.region}`, bold, 9, REGION_COLOR[lead.region]);
    const headLines = fitLines(cv, lead.headline, bold, 14, tw, 2, "headline #" + lead.n);
    cv.drawLines(tx, y + 31, headLines, bold, 14, 17, INK);
    const bodyLines = fitLines(cv, lead.body, regular, 10, tw, 2, "body #" + lead.n);
    cv.drawLines(tx, y + 61, bodyLines, regular, 10, 12, INK);
    const whyLines = fitLines(cv, "Why: " + lead.why, italic, 10, tw, 2, "why #" + lead.n);
    cv.drawLines(tx, y + 86, whyLines, italic, 10, 12, [60, 60, 60]);
    // Source left, trust tag right.
    const src = fitOneLine(cv, lead.source, regular, 9, 200, "source #" + lead.n);
    cv.drawText(tx, y + 109, src, regular, 9, GREY);
    const tagW = bold.measure(lead.tag, 9);
    cv.drawText(x + cardW - 8 - tagW, y + 109, lead.tag, bold, 9, TAG_COLOR[lead.tag]);
  });

  // --- Lower section: list (left) + map and DATE CHECK (right) ---
  const lowY = 676;
  const listX = M; const listW = 500;
  const rightX = 520; const rightW = W - M - rightX;
  cv.drawText(listX, lowY + 14, "MORE NEWS  12–34", bold, 13, INK);
  cv.fillRect(listX, lowY + 20, listW, 2, INK);
  let ly = lowY + 30;
  for (const item of LIST) {
    const numTxt = `${item.n}. `;
    const cityTxt = `${item.city} — `;
    const numW = bold.measure(numTxt, 10);
    const cityW = bold.measure(cityTxt, 10);
    const tagW = bold.measure(item.tag, 9);
    cv.drawText(listX, ly, numTxt, bold, 10, REGION_COLOR[item.region]);
    cv.drawText(listX + numW, ly, cityTxt, bold, 10, INK);
    const textW = listW - numW - cityW - tagW - 8;
    const text = fitOneLine(cv, item.text, regular, 10, textW, "list #" + item.n);
    cv.drawText(listX + numW + cityW, ly, text, regular, 10, INK);
    cv.drawText(listX + listW - tagW, ly, item.tag, bold, 9, TAG_COLOR[item.tag]);
    ly += 13;
  }

  // Map.
  cv.drawText(rightX, lowY + 14, "WHERE IT HAPPENED — PICTURES DRAWN IN CODE, NOT PHOTOS", bold, 11, INK);
  cv.fillRect(rightX, lowY + 20, rightW, 2, INK);
  drawMap(cv, rightX, lowY + 26, rightW, 148, regular, bold);

  // DATE CHECK.
  const dcY = lowY + 182;
  cv.drawText(rightX, dcY + 12, "DATE CHECK — NOT 3 DECEMBER", bold, 11, RED);
  cv.fillRect(rightX, dcY + 18, rightW, 2, INK);
  let dy = dcY + 32;
  for (const [date, text] of DATE_CHECK) {
    const dateTxt = date + " — ";
    cv.drawText(rightX, dy, dateTxt, bold, 10, RED);
    cv.drawText(rightX + bold.measure(dateTxt, 10), dy, text, regular, 10, INK);
    dy += 13;
  }

  // --- HOW SURE legend ---
  cv.fillRect(M, 1002, contentW, 1, DARKLINE);
  cv.drawTextCentered(W / 2, 1014, "HOW SURE:  CONFIRMED = 2+ outlets   ·   OFFICIAL = on record   ·   REPORTED = one wire   ·   CLAIM = one party's claim", bold, 10, INK);

  if (regular.missing > 0 || bold.missing > 0) {
    console.error(`MISSING GLYPHS: regular=${regular.missing} bold=${bold.missing}`);
  }
  return cv;
}

function main(): void {
  const t0 = Date.now();
  const cv = render();
  const png = encodePNG(cv.w, cv.h, cv.buf);
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "entry.png");
  fs.writeFileSync(outPath, png);
  const sha = crypto.createHash("sha256").update(png).digest("hex");
  console.log(`wrote ${outPath} ${png.length} bytes sha256=${sha} in ${Date.now() - t0}ms`);
}

main();
