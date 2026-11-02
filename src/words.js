// Turns a PDF into an indexed list of words with exact boxes in PDF user space.
//
// pdf.js reports text as "runs" (items) that may contain many words. We split
// each run into words and place each word using the font's glyph widths,
// rescaled so the run's total matches the advance pdf.js measured. The result
// is a stable, citable unit: `p<page>:<index>`.

import { openPdf } from './pdf.js';

const round = (n) => Math.round(n * 100) / 100;

/**
 * @typedef {{ i: number, t: string, r: [number, number, number, number], l: number }} Word
 *   i = index on page, t = text, r = [x1, y1, x2, y2] in PDF user space, l = line index on page
 * @typedef {{ i: number, w: [number, number], y: number, angle: number }} Line
 *   w = first and last word index (inclusive)
 * @typedef {{ page: number, view: number[], rotate: number, width: number, height: number, words: Word[], lines: Line[] }} PageWords
 */

/**
 * Extract words from every page of a PDF.
 * @param {Uint8Array} data PDF bytes
 * @returns {Promise<{ numPages: number, pages: PageWords[], info: object }>}
 */
export async function extractWords(data) {
  const doc = await openPdf(data);
  try {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      pages.push(await extractPageWords(page));
      page.cleanup();
    }
    const meta = await doc.getMetadata().catch(() => null);
    return { numPages: doc.numPages, pages, info: meta?.info ?? {} };
  } finally {
    await doc.loadingTask.destroy();
  }
}

/** @param {import('pdfjs-dist').PDFPageProxy} page */
export async function extractPageWords(page) {
  const tc = await page.getTextContent({ disableNormalization: true });
  // Loading the operator list makes the page's fonts (with glyph widths) available.
  await page.getOperatorList();

  const raw = [];
  for (const item of tc.items) {
    if (!('str' in item) || !item.str.trim() || !(item.width > 0)) continue;
    const font = getFont(page, item.fontName);
    const style = tc.styles[item.fontName] ?? {};
    raw.push(...splitRun(item, font, style));
  }

  const view = page.view.map(round);
  const { words, lines } = orderIntoLines(raw);
  return {
    page: page.pageNumber,
    view,
    rotate: page.rotate,
    width: round(view[2] - view[0]),
    height: round(view[3] - view[1]),
    words,
    lines,
  };
}

function getFont(page, name) {
  try {
    return page.commonObjs.has(name) ? page.commonObjs.get(name) : null;
  } catch {
    return null;
  }
}

/** Split one pdf.js text run into positioned words. */
function splitRun(item, font, style) {
  const [a, b, c, d, e, f] = item.transform;
  const size = Math.hypot(a, b) || 1;
  const hsize = Math.hypot(c, d) || size;
  const dir = [a / size, b / size];
  const up = [c / hsize, d / hsize];
  const ascent = Number.isFinite(style.ascent) && style.ascent > 0 ? style.ascent : 0.8;
  const descent = Number.isFinite(style.descent) && style.descent < 0 ? style.descent : -0.2;

  const chars = [...item.str];
  const widths = chars.map((ch) => glyphWidth(font, ch));
  const total = widths.reduce((s, w) => s + w, 0) || chars.length;
  // pdf.js item.width is the run advance in user space (for horizontal text).
  const scale = item.width / total;

  const out = [];
  let pos = 0;
  let start = -1;
  let startPos = 0;
  const flush = (endIdx, endPos) => {
    const text = chars.slice(start, endIdx).join('').normalize('NFKC');
    const corners = [
      [startPos, descent * hsize],
      [endPos, descent * hsize],
      [startPos, ascent * hsize],
      [endPos, ascent * hsize],
    ].map(([x, y]) => [e + dir[0] * x + up[0] * y, f + dir[1] * x + up[1] * y]);
    const xs = corners.map((p) => p[0]);
    const ys = corners.map((p) => p[1]);
    out.push({
      t: text,
      r: [round(Math.min(...xs)), round(Math.min(...ys)), round(Math.max(...xs)), round(Math.max(...ys))],
      // Ordering helpers (dropped from output):
      angle: Math.round((Math.atan2(dir[1], dir[0]) * 180) / Math.PI),
      base: e * up[0] + f * up[1], // baseline offset along the "up" axis
      along: e * dir[0] + f * dir[1] + startPos, // position along the text direction
      h: hsize,
    });
    start = -1;
  };
  for (let i = 0; i < chars.length; i++) {
    const w = widths[i] * scale;
    if (/\s/u.test(chars[i])) {
      if (start >= 0) flush(i, pos);
    } else if (start < 0) {
      start = i;
      startPos = pos;
    }
    pos += w;
  }
  if (start >= 0) flush(chars.length, pos);
  return out;
}

/** Glyph advance in 1/1000 em, best effort. */
function glyphWidth(font, ch) {
  const widths = font?.widths;
  if (widths && !font.composite) {
    const w = widths[ch.codePointAt(0)];
    if (w > 0) return w;
  }
  if (/\s/u.test(ch)) return 250;
  return font?.defaultWidth > 0 ? font.defaultWidth : 500;
}

/**
 * Group words into lines (same orientation and baseline) and assign reading-order indices.
 * Lines are ordered top-to-bottom within each orientation, the dominant orientation first.
 */
function orderIntoLines(raw) {
  const byAngle = new Map();
  for (const w of raw) {
    const key = ((w.angle % 360) + 360) % 360;
    if (!byAngle.has(key)) byAngle.set(key, []);
    byAngle.get(key).push(w);
  }
  const groups = [...byAngle.entries()].sort((x, y) => y[1].length - x[1].length);

  const words = [];
  const lines = [];
  for (const [angle, ws] of groups) {
    ws.sort((p, q) => q.base - p.base || p.along - q.along);
    const lineBuckets = [];
    for (const w of ws) {
      const last = lineBuckets.at(-1);
      if (last && Math.abs(last.base - w.base) < 0.45 * Math.min(last.h, w.h)) {
        last.items.push(w);
      } else {
        lineBuckets.push({ base: w.base, h: w.h, items: [w] });
      }
    }
    for (const bucket of lineBuckets) {
      bucket.items.sort((p, q) => p.along - q.along);
      const l = lines.length;
      const first = words.length;
      for (const w of bucket.items) words.push({ i: words.length, t: w.t, r: w.r, l });
      lines.push({ i: l, w: [first, words.length - 1], y: round(bucket.base), angle });
    }
  }
  return { words, lines };
}
