// Frozen HTML export: one self-contained, read-only file of a review (viewer + review state + PDF) that opens
// from disk (file://) with no server, e.g. to archive a review or send it to someone without Node.
//
// Layout of the file (built from viewer/index.html, so the page markup has one source):
//   <style>                         viewer/style.css
//   #ai-extractor-meta  JSON        { slug, title, exportedAt, exportedBy, tool, pdf: { sha256, bytes } }
//   #ai-extractor-data  JSON        gzip+base64 texts: viewer modules, pdf.js, review JSON, JSON/CSV/Schema exports
//   #ai-extractor-pdf   base64      the PDF (already compressed, so gzip would gain ~3%)
//   bootstrap script                unzips (DecompressionStream), turns modules into blob: URLs, installs an import
//                                   map and starts viewer/app.js, which reads globalThis.AI_EXTRACTOR_FROZEN
//                                   (viewer/data.js) instead of calling the server.
// Blob URLs can't resolve relative imports, so the viewer's imports are rewritten to bare names here.

import { assembledFor } from './assemble.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { PDFJS_DIR } from './pdf.js';
import { FILES, extractionDir, readJson } from './store.js';
import { exportData, exportCsv, exportSchema } from './export.js';
import { exportYaml } from './outputs.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_DIR = path.join(SRC_DIR, '..', 'viewer');
const PREFIX = 'ai-extractor/';

/**
 * @param {{ root: string, slug: string, review: object, exportedBy?: string|null, now?: Date }} opts
 *   `review` = validateExtraction's review (with the human review state folded in).
 * @returns {Promise<string>} the HTML document
 */
export async function exportHtml({ root, slug, review, exportedBy = null, now = new Date() }) {
  if (review.targets && !review.assembled) review = { ...review, assembled: await assembledFor(root, slug, review) };
  const pdf = await fs.readFile(path.join(extractionDir(root, slug), FILES.pdf));
  const pkg = await readJson(path.join(SRC_DIR, '..', 'package.json'));

  const modules = {};
  for (const file of (await fs.readdir(VIEWER_DIR)).filter((f) => f.endsWith('.js')).sort()) {
    modules[PREFIX + file] = rewriteImports(await fs.readFile(path.join(VIEWER_DIR, file), 'utf8'), file);
  }
  modules[PREFIX + 'types.js'] = rewriteImports(await fs.readFile(path.join(SRC_DIR, 'types.js'), 'utf8'), 'types.js');
  modules.pdfjs = await readPdfjs('pdf.mjs');
  const worker = await readPdfjs('pdf.worker.mjs');

  const meta = {
    slug,
    title: review.title,
    exportedAt: now.toISOString(),
    exportedBy,
    tool: `${pkg.name} ${pkg.version}`,
    pdf: { sha256: crypto.createHash('sha256').update(pdf).digest('hex'), bytes: pdf.length },
  };
  const data = {
    modules: mapValues(modules, gz),
    worker: gz(worker),
    review: gz(JSON.stringify(review)),
    exports: {
      json: gz(JSON.stringify(exportData(review), null, 2) + '\n'),
      // per-field tables only exist for flat extractions (not with "targets")
      ...(review.targets
        ? { yaml: gz(exportYaml(review)) }
        : { csv: gz(exportCsv(review)), 'schema.json': gz(JSON.stringify(exportSchema(review), null, 2) + '\n') }),
    },
  };

  const css = await fs.readFile(path.join(VIEWER_DIR, 'style.css'), 'utf8');
  if (/<\/style/i.test(css)) throw new Error('viewer/style.css contains "</style"');
  let html = await fs.readFile(path.join(VIEWER_DIR, 'index.html'), 'utf8');
  html = replaceOnce(html, /<title>[^<]*<\/title>/, `<title>${escapeHtml(review.title)} — ai-extractor (frozen)</title>`);
  html = replaceOnce(html, /<link rel="stylesheet" href="\/viewer\/style\.css"\s*\/?>/, `<style>\n${css}</style>`);
  html = replaceOnce(
    html,
    /<script type="module" src="\/viewer\/app\.js"><\/script>/,
    [
      `<script type="application/json" id="ai-extractor-meta">${jsonForScript(meta)}</script>`,
      `<script type="application/json" id="ai-extractor-data">${jsonForScript(data)}</script>`,
      `<script type="application/octet-stream" id="ai-extractor-pdf">${pdf.toString('base64')}</script>`,
      `<script>${BOOTSTRAP}</script>`,
    ].join('\n    '),
  );
  return html;
}

// './dom.js' → 'ai-extractor/dom.js', '/lib/types.js' → 'ai-extractor/types.js', '/pdfjs/build/pdf.mjs' → 'pdfjs'.
// Anything else that looks like a path import is an error, so a new kind of import can't silently break exports.
function rewriteImports(source, file) {
  return source.replace(/(\bfrom\s+|\bimport\s*\(?\s*)(['"])([^'"]+)\2/g, (all, head, q, spec) => {
    let to;
    if (/^\.\/[\w.-]+\.js$/.test(spec)) to = PREFIX + spec.slice(2);
    else if (spec === '/lib/types.js') to = PREFIX + 'types.js';
    else if (spec === '/pdfjs/build/pdf.mjs') to = 'pdfjs';
    else throw new Error(`export-html: don't know how to bundle the import "${spec}" in ${file}`);
    return `${head}${q}${to}${q}`;
  });
}

async function readPdfjs(file) {
  const text = await fs.readFile(path.join(PDFJS_DIR, 'build', file), 'utf8');
  return text.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n'); // no .map next to a blob: URL
}

const gz = (text) => zlib.gzipSync(text, { level: 9 }).toString('base64');
const mapValues = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
// JSON inside <script>: "<" escaped so no "</script" or "<!--" can end or alter the element.
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function replaceOnce(html, re, to) {
  if (!re.test(html)) throw new Error(`export-html: viewer/index.html no longer matches ${re}`);
  return html.replace(re, () => to);
}

// Runs in the exported page (classic script, before any module).
const BOOTSTRAP = `
(async () => {
  const app = document.getElementById('app');
  try {
    const text = (id) => document.getElementById(id).textContent;
    const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const gunzip = (b64) => new Response(new Blob([bytes(b64)]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    const blobUrl = (src, type) => URL.createObjectURL(new Blob([src], { type }));
    const meta = JSON.parse(text('ai-extractor-meta'));
    const data = JSON.parse(text('ai-extractor-data'));
    const imports = {};
    for (const [name, b64] of Object.entries(data.modules)) imports[name] = blobUrl(await gunzip(b64), 'text/javascript');
    const exports = {};
    for (const [ext, b64] of Object.entries(data.exports)) exports[ext] = await gunzip(b64);
    globalThis.AI_EXTRACTOR_FROZEN = {
      meta,
      review: JSON.parse(await gunzip(data.review)),
      exports,
      workerSrc: blobUrl(await gunzip(data.worker), 'text/javascript'),
      pdf: () => bytes(text('ai-extractor-pdf')), // a fresh copy: pdf.js transfers (detaches) the buffer it gets
    };
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports });
    document.head.append(map);
    const main = document.createElement('script');
    main.type = 'module';
    main.src = imports['${PREFIX}app.js'];
    document.body.append(main);
  } catch (e) {
    app.textContent = 'Could not open this frozen review: ' + e.message;
  }
})();
`;
