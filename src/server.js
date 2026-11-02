// Local, read-only review server. No dependencies beyond node:http.
//
//   GET /                         viewer (single page app)
//   GET /viewer/*                 viewer assets
//   GET /pdfjs/*                  pdf.js build served from the installed pdfjs-dist
//   GET /api/reviews              list of extractions with summaries
//   GET /api/reviews/<slug>       full review (validated fresh on every request)
//   GET /api/reviews/<slug>/export.json|.csv|.schema.json  typed data export (+ its JSON Schema)
//   GET /lib/types.js             shared type helpers (src/types.js)
//   GET /files/<slug>/source.pdf  the cited document

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFJS_DIR } from './pdf.js';
import { FILES, defaultRoot, listSlugs, isValidSlug, extractionDir, exists, readJson } from './store.js';
import { validateExtraction } from './validate.js';
import { exportData, exportCsv, exportSchema } from './export.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_DIR = path.join(SRC_DIR, '..', 'viewer');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
  '.icc': 'application/octet-stream',
};

export function createServer({ root = defaultRoot() } = {}) {
  return http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      const url = new URL(req.url, 'http://localhost');
      const p = decodeURIComponent(url.pathname);

      if (p === '/' || p === '/index.html') return serveFile(res, path.join(VIEWER_DIR, 'index.html'));
      if (p.startsWith('/viewer/')) return serveUnder(res, VIEWER_DIR, p.slice('/viewer/'.length));
      if (p.startsWith('/pdfjs/')) return serveUnder(res, PDFJS_DIR, p.slice('/pdfjs/'.length));
      if (p === '/api/reviews') return sendJson(res, await listReviews(root));
      if (p === '/lib/types.js') return serveFile(res, path.join(SRC_DIR, 'types.js'));

      let m = /^\/api\/reviews\/([^/]+)(?:\/export\.(json|csv|schema\.json))?$/.exec(p);
      if (m) {
        if (!isValidSlug(m[1])) return send(res, 400, 'Bad slug');
        const { review, errors } = await validateExtraction({ slug: m[1], root, write: false }).catch((e) => ({
          review: null,
          errors: [e.message],
        }));
        if (!review) return sendJson(res, { error: errors.join('\n') }, 404);
        if (m[2] === 'json') {
          res.setHeader('Content-Disposition', `attachment; filename="${m[1]}.json"`);
          return sendJson(res, exportData(review));
        }
        if (m[2] === 'schema.json') {
          res.setHeader('Content-Disposition', `attachment; filename="${m[1]}.schema.json"`);
          return sendJson(res, exportSchema(review));
        }
        if (m[2] === 'csv') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${m[1]}.csv"` });
          return res.end(exportCsv(review));
        }
        return sendJson(res, review);
      }

      m = /^\/files\/([^/]+)\/source\.pdf$/.exec(p);
      if (m) {
        if (!isValidSlug(m[1])) return send(res, 400, 'Bad slug');
        return serveFile(res, path.join(extractionDir(root, m[1]), FILES.pdf));
      }
      send(res, 404, 'Not found');
    } catch (e) {
      console.error(e);
      send(res, 500, 'Internal error');
    }
  });
}

async function listReviews(root) {
  const out = [];
  for (const slug of await listSlugs(root)) {
    const dir = extractionDir(root, slug);
    const words = await readJson(path.join(dir, FILES.words)).catch(() => null);
    const item = { slug, title: words?.document?.title ?? slug, numPages: words?.document?.numPages ?? null };
    if (!(await exists(path.join(dir, FILES.extraction)))) {
      out.push({ ...item, state: 'prepared' });
      continue;
    }
    const { review, errors } = await validateExtraction({ slug, root, write: false }).catch((e) => ({
      review: null,
      errors: [e.message],
    }));
    if (!review) {
      out.push({ ...item, state: 'invalid', errors });
      continue;
    }
    out.push({
      ...item,
      state: 'ready',
      title: review.title,
      prompt: review.prompt,
      createdAt: review.createdAt,
      createdBy: review.createdBy,
      summary: review.summary,
      errors,
    });
  }
  return { root, reviews: out };
}

async function serveUnder(res, base, rel) {
  const target = path.resolve(base, rel);
  if (target !== base && !target.startsWith(base + path.sep)) return send(res, 403, 'Forbidden');
  return serveFile(res, target);
}

async function serveFile(res, file) {
  let data;
  try {
    data = await fs.readFile(file);
  } catch {
    return send(res, 404, 'Not found');
  }
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  res.end(data);
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function send(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

/** Start listening; resolves with the actual URL. */
export function startServer({ root, port = 4317, host = '127.0.0.1' } = {}) {
  const server = createServer({ root });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ server, url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${addr.port}/` });
    });
  });
}
