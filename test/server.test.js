import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fixturePdf } from './fixtures/make-pdf.js';
import { prepare, startServer } from '../src/index.js';
import { fromAttributes } from './helpers/attributes.js';

let tmp;
let server;
let base;

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-extractor-srv-'));
  const root = path.join(tmp, 'extractions');
  const pdf = path.join(tmp, 'f.pdf');
  await fs.writeFile(pdf, fixturePdf());
  await prepare({ source: pdf, slug: 'demo', root });
  await prepare({ source: pdf, slug: 'pending', root });
  await fs.writeFile(
    path.join(root, 'demo', 'extraction.json'),
    JSON.stringify(fromAttributes({ title: 'Demo', prompt: 'p', fields: [{ id: 'a', name: 'h', unit: 'm', schema: { type: 'number', minimum: 0 } }], records: [{ id: 'r', label: 'R', attributes: [{ id: 'a', value: 30, sources: [{ words: 'p1:4-5', quote: '30 m' }] }] }] })),
  );
  ({ server, url: base } = await startServer({ root, port: 0 }));
});

after(async () => {
  server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const get = (p) => fetch(new URL(p, base));

test('lists reviews with state and summary', async () => {
  const body = await (await get('/api/reviews')).json();
  const bySlug = Object.fromEntries(body.reviews.map((r) => [r.slug, r]));
  assert.equal(bySlug.demo.state, 'ready');
  assert.equal(bySlug.demo.summary.literal, 1);
  assert.equal(bySlug.pending.state, 'prepared');
});

test('serves a validated review with resolved boxes', async () => {
  const review = await (await get('/api/reviews/demo')).json();
  const src = review.records[0].attributes[0].sources[0];
  assert.equal(src.status, 'ok');
  assert.equal(src.rects[0].page, 1);
  assert.equal(review.pages.length, 2);
});

test('serves the PDF, viewer and pdf.js', async () => {
  const pdf = await get('/files/demo/source.pdf');
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/viewer/app.js')).status, 200);
  assert.equal((await get('/pdfjs/build/pdf.mjs')).status, 200);
  assert.equal((await get('/pdfjs/build/pdf.worker.mjs')).status, 200);
});

test('exports typed data and serves the shared type helpers', async () => {
  const json = await (await get('/api/reviews/demo/export.json')).json();
  assert.deepEqual(json.records[0].values, { a: 30 });
  assert.equal(json.fields[0].unit, 'm');
  const csv = await get('/api/reviews/demo/export.csv');
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.equal((await csv.text()).split('\n')[0], 'record,group,label,a [m]');
  const schema = await (await get('/api/reviews/demo/export.schema.json')).json();
  assert.deepEqual(schema.properties.records.items.properties.values.properties.a.anyOf, [{ type: 'number', minimum: 0 }, { type: 'null' }]);
  assert.equal((await get('/lib/types.js')).status, 200);
});

test('exports a frozen, self-contained HTML review', async () => {
  const res = await get('/api/reviews/demo/export.html');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /demo\.html/);
  const html = await res.text();
  // Nothing is loaded from the server: no stylesheet link, no module src, no API or file URLs left.
  assert.doesNotMatch(html, /<link rel="stylesheet"|<script[^>]*\bsrc=|\/api\/|\/files\//);
  const script = (id) => new RegExp(`<script[^>]*id="${id}">([^<]*)</script>`).exec(html)[1];
  const meta = JSON.parse(script('ai-extractor-meta'));
  assert.equal(meta.slug, 'demo');
  const pdf = Buffer.from(script('ai-extractor-pdf'), 'base64');
  assert.deepEqual(pdf, await fs.readFile(path.join(tmp, 'extractions', 'demo', 'source.pdf')));
  assert.equal(meta.pdf.sha256, crypto.createHash('sha256').update(pdf).digest('hex'));
  const data = JSON.parse(script('ai-extractor-data'));
  const gunzip = (b64) => zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
  const review = JSON.parse(gunzip(data.review));
  assert.equal(review.title, 'Demo');
  assert.equal(review.records[0].attributes[0].value, 30);
  assert.match(gunzip(data.exports.csv), /30/);
  assert.ok(data.modules['ai-extractor/app.js'] && data.modules['ai-extractor/types.js'] && data.modules.pdfjs && data.worker);
  // Blob URLs can't resolve relative or absolute paths: every viewer import must be a bare name from the import map.
  for (const [name, b64] of Object.entries(data.modules)) {
    if (name === 'pdfjs') continue;
    for (const [, spec] of gunzip(b64).matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
      assert.ok(spec === 'pdfjs' || spec in data.modules, `${name} imports ${spec}`);
    }
  }
});

test('rejects path traversal and bad slugs', async () => {
  assert.notEqual((await get('/viewer/..%2F..%2Fpackage.json')).status, 200);
  assert.notEqual((await get('/api/reviews/..%2Fx')).status, 200);
  assert.equal((await get('/api/reviews/Bad_Slug')).status, 400);
  assert.equal((await get('/files/..%2F..%2Fetc/source.pdf')).status, 404);
  assert.equal((await get('/api/reviews/missing')).status, 404);
});
