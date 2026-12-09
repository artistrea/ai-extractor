// Where the viewer's data comes from: the local server, or — in a frozen HTML export (src/export-html.js) —
// what the page's bootstrap script unpacked into globalThis.AI_EXTRACTOR_FROZEN.

import { getJson } from './dom.js';

/** { meta, review, exports, workerSrc, pdf() } in a frozen export, else null. */
export const frozen = globalThis.AI_EXTRACTOR_FROZEN ?? null;

const FROZEN_SESSION = { reviewer: null, readOnly: true };

export const loadReview = (slug) => (frozen ? Promise.resolve(frozen.review) : getJson(`/api/reviews/${encodeURIComponent(slug)}`));

export const loadSession = () => (frozen ? Promise.resolve(FROZEN_SESSION) : getJson('/api/session').catch(() => FROZEN_SESSION));

/** A URL for pdf.js, or the PDF's bytes. */
export const pdfSource = (slug) => (frozen ? frozen.pdf() : `/files/${encodeURIComponent(slug)}/source.pdf`);

const MIME = { json: 'application/json', csv: 'text/csv', 'schema.json': 'application/schema+json', yaml: 'application/yaml' };
const blobUrls = new Map();

/** href + download name for an export (`json` · `csv` · `schema.json`); `html` only exists on the server. */
export function exportHref(slug, ext) {
  if (!frozen) return { href: `/api/reviews/${encodeURIComponent(slug)}/export.${ext}`, download: null };
  if (!(ext in frozen.exports)) return null;
  if (!blobUrls.has(ext)) blobUrls.set(ext, URL.createObjectURL(new Blob([frozen.exports[ext]], { type: MIME[ext] })));
  return { href: blobUrls.get(ext), download: `${slug}.${ext}` };
}
