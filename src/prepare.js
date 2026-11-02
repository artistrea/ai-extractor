// `prepare`: copy a PDF into an extraction folder and index every word.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractWords } from './words.js';
import { FILES, defaultRoot, extractionDir, slugify, writeJson, exists } from './store.js';

export const WORDS_VERSION = 1;

/**
 * @param {object} opts
 * @param {string} opts.source  path or http(s) URL of the PDF
 * @param {string} [opts.slug]
 * @param {string} [opts.root]
 * @param {string} [opts.title]
 * @param {boolean} [opts.force] overwrite an existing extraction folder's derived files even if the PDF differs
 */
export async function prepare({ source, slug, root = defaultRoot(), title, force = false }) {
  const { bytes, origin, name } = await loadSource(source);
  if (!looksLikePdf(bytes)) throw new Error(`${origin} does not look like a PDF (missing %PDF header).`);

  slug ??= slugify(name);
  const dir = extractionDir(root, slug);
  const pdfPath = path.join(dir, FILES.pdf);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  if ((await exists(pdfPath)) && !force) {
    const old = crypto.createHash('sha256').update(await fs.readFile(pdfPath)).digest('hex');
    if (old !== sha256) {
      throw new Error(
        `Extraction "${slug}" already exists with a different PDF. Use another --slug, or --force to replace it.`,
      );
    }
  }

  const { pages, numPages, info } = await extractWords(bytes);

  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(pdfPath, bytes);
  const document = {
    file: FILES.pdf,
    sha256,
    origin,
    title: title || info.Title || name,
    numPages,
    preparedAt: new Date().toISOString(),
  };
  await writeJson(path.join(dir, FILES.words), { version: WORDS_VERSION, document, pages });

  const textDir = path.join(dir, FILES.textDir);
  await fs.rm(textDir, { recursive: true, force: true });
  await fs.mkdir(textDir, { recursive: true });
  for (const p of pages) {
    await fs.writeFile(path.join(textDir, pageFileName(p.page)), renderPageText(p, numPages));
  }

  const wordCount = pages.reduce((s, p) => s + p.words.length, 0);
  const emptyPages = pages.filter((p) => p.words.length === 0).map((p) => p.page);
  return { slug, dir, document, wordCount, emptyPages };
}

export function pageFileName(n) {
  return `page-${String(n).padStart(3, '0')}.txt`;
}

async function loadSource(source) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText} (${source})`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const name = decodeURIComponent(new URL(source).pathname.split('/').pop() || 'document.pdf');
    return { bytes, origin: source, name };
  }
  const abs = path.resolve(source);
  const bytes = new Uint8Array(await fs.readFile(abs));
  return { bytes, origin: abs, name: path.basename(abs) };
}

function looksLikePdf(bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}

/**
 * AI-readable rendering of a page. One text line per PDF line:
 *
 *   L012 | Antenna{231} height{232} ┃@312 30{233} m{234}
 *
 * `{n}` is the word ID (cite as p<page>:<n>). `┃@x` marks a large horizontal gap
 * (typically a table column boundary) and the x position (pt) where the next
 * segment starts, so columns can be matched to headers.
 */
export function renderPageText(p, numPages) {
  const out = [];
  out.push(
    `# Page ${p.page} of ${numPages} | ${p.width}x${p.height} pt | rotate ${p.rotate} | ${p.words.length} words`,
  );
  out.push(`# Cite words as p${p.page}:<id> or ranges p${p.page}:<first>-<last>. "┃@x" = column gap, next text starts at x pt.`);
  if (p.words.length === 0) out.push('# (no extractable text on this page — it may be scanned/image-only)');
  for (const line of p.lines) {
    const ws = p.words.slice(line.w[0], line.w[1] + 1);
    const parts = [];
    for (let k = 0; k < ws.length; k++) {
      const w = ws[k];
      if (k === 0) {
        parts.push(`@${Math.round(w.r[0])} `);
      } else {
        const prev = ws[k - 1];
        const h = Math.max(line.angle % 180 === 0 ? w.r[3] - w.r[1] : w.r[2] - w.r[0], 1);
        const gap = horizontalGap(prev, w, line.angle);
        parts.push(gap > 1.1 * h ? ` ┃@${Math.round(w.r[0])} ` : ' ');
      }
      parts.push(`${w.t}{${w.i}}`);
    }
    const angle = line.angle ? ` (text rotated ${line.angle}°)` : '';
    out.push(`L${String(line.i).padStart(3, '0')}${angle} | ${parts.join('')}`);
  }
  return out.join('\n') + '\n';
}

function horizontalGap(a, b, angle) {
  switch (((angle % 360) + 360) % 360) {
    case 0:
      return b.r[0] - a.r[2];
    case 90:
      return b.r[1] - a.r[3];
    case 180:
      return a.r[0] - b.r[2];
    case 270:
      return a.r[1] - b.r[3];
    default:
      return 0;
  }
}
