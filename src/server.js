// Local review server. No dependencies beyond node:http. The only write is the human review log.
//
//   GET /                         viewer (single page app)
//   GET /viewer/*                 viewer assets
//   GET /pdfjs/*                  pdf.js build served from the installed pdfjs-dist
//   GET /api/reviews              list of extractions with summaries
//   GET /api/reviews/<slug>       full review (validated fresh on every request)
//   GET /api/reviews/<slug>/export.json|.csv|.schema.json  typed data export (+ its JSON Schema)
//   GET /api/reviews/<slug>/export.html  frozen, self-contained read-only copy of the review (src/export-html.js)
//   GET /lib/types.js             shared type helpers (src/types.js)
//   GET /files/<slug>/source.pdf  the cited document
//   GET /api/session              { reviewer, readOnly }
//   POST /api/reviews/<slug>/events  append a human review event (src/audit.js) — disabled with readOnly

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFJS_DIR } from './pdf.js';
import { FILES, defaultRoot, listSlugs, isValidSlug, extractionDir, exists, readJson } from './store.js';
import { validateExtraction } from './validate.js';
import { exportData, exportCsv, exportSchema } from './export.js';
import { assembledFor } from './assemble.js';
import { exportYaml } from './outputs.js';
import { exportHtml } from './export-html.js';
import { recordEvent, defaultReviewer, AuditError } from './audit.js';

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

const MAX_BODY = 256 * 1024; // a batch of verdicts (e.g. confirming every use of a claim)

export function createServer({ root = defaultRoot(), readOnly = false, reviewer = defaultReviewer() } = {}) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = decodeURIComponent(url.pathname);
      if (req.method === 'POST') {
        const m = /^\/api\/reviews\/([^/]+)\/events$/.exec(p);
        if (!m) return send(res, 405, 'Method not allowed');
        if (readOnly) return sendJson(res, { error: 'This viewer is read-only (serve --read-only).' }, 403);
        return await postEvent(req, res, { root, slug: m[1], reviewer });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');

      if (p === '/api/session') return sendJson(res, { reviewer, readOnly });

      if (p === '/' || p === '/index.html') return serveFile(res, path.join(VIEWER_DIR, 'index.html'));
      if (p.startsWith('/viewer/')) return serveUnder(res, VIEWER_DIR, p.slice('/viewer/'.length));
      if (p.startsWith('/pdfjs/')) return serveUnder(res, PDFJS_DIR, p.slice('/pdfjs/'.length));
      if (p === '/api/reviews') return sendJson(res, await listReviews(root));
      if (p === '/lib/types.js') return serveFile(res, path.join(SRC_DIR, 'types.js'));

      let m = /^\/api\/reviews\/([^/]+)(?:\/export\.(json|csv|schema\.json|yaml|html))?$/.exec(p);
      if (m) {
        if (!isValidSlug(m[1])) return send(res, 400, 'Bad slug');
        const { review, errors } = await validateExtraction({ slug: m[1], root, write: false }).catch((e) => ({
          review: null,
          errors: [e.message],
        }));
        if (!review) return sendJson(res, { error: errors.join('\n') }, 404);
        // whole files built from it (*.assemble.yaml next to the extractions), for the YAML view
        if (review.targets && (!m[2] || m[2] === 'html')) review.assembled = await assembledFor(root, m[1], review);
        if (m[2] === 'json') {
          res.setHeader('Content-Disposition', `attachment; filename="${m[1]}.json"`);
          return sendJson(res, exportData(review));
        }
        if (m[2] === 'schema.json') {
          res.setHeader('Content-Disposition', `attachment; filename="${m[1]}.schema.json"`);
          return sendJson(res, exportSchema(review));
        }
        if (m[2] === 'html') {
          const html = await exportHtml({ root, slug: m[1], review, exportedBy: reviewer });
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `attachment; filename="${m[1]}.html"` });
          return res.end(html);
        }
        if (m[2] === 'yaml') {
          res.writeHead(200, { 'Content-Type': 'application/yaml; charset=utf-8', 'Content-Disposition': `attachment; filename="${m[1]}.yaml"` });
          return res.end(exportYaml(review));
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

// A human action from the viewer. Same-origin JSON only, so other web pages can't post verdicts
// through the user's browser; the target is checked against the extraction as it is on disk now.
async function postEvent(req, res, { root, slug, reviewer }) {
  if (!isValidSlug(slug)) return send(res, 400, 'Bad slug');
  const origin = req.headers.origin;
  // Host must be an IP or localhost (a DNS-rebinding page would send its own domain name here).
  const hostname = new URL(`http://${req.headers.host ?? ''}`).hostname.replace(/^\[|\]$/g, '');
  const hostOk = hostname === 'localhost' || net.isIP(hostname) !== 0;
  if (!hostOk || (origin && origin !== `http://${req.headers.host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
    return sendJson(res, { error: 'Cross-origin request refused' }, 403);
  }
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
    return sendJson(res, { error: 'Expected application/json' }, 415);
  }
  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch (e) {
    return sendJson(res, { error: e.status ? e.message : 'Body is not valid JSON' }, e.status ?? 400);
  }
  const { review, errors } = await validateExtraction({ slug, root, write: false }).catch((e) => ({ review: null, errors: [e.message] }));
  if (!review) return sendJson(res, { error: errors.join('\n') }, 404);
  let events;
  try {
    events = await recordEvent({ dir: extractionDir(root, slug), review, input, by: reviewer });
  } catch (e) {
    if (e instanceof AuditError) return sendJson(res, { error: e.message }, e.status);
    throw e;
  }
  // Send back every claim's and attribute's fresh review state (cheap, and generic over event types).
  const { review: fresh } = await validateExtraction({ slug, root, write: false });
  sendJson(res, {
    events,
    summary: fresh.summary,
    claims: fresh.claims.map((c) => ({ id: c.id, fingerprint: c.fingerprint, review: c.review })),
    states: fresh.records.flatMap((r) => r.attributes.map((a) => ({ record: r.id, attribute: a.id, fingerprints: a.fingerprints, review: a.review }))),
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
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
export function startServer({ root, port = 4317, host = '127.0.0.1', readOnly, reviewer } = {}) {
  const server = createServer({ root, readOnly, reviewer });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ server, url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${addr.port}/` });
    });
  });
}
