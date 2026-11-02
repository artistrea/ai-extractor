// Export a validated extraction as typed data for downstream tools (simulations, spreadsheets).
//
// JSON: { document, fields: [specs], records: [{ id, group, label, values: { field: typedValue|null },
//          status: { field: status } }] }  — values are exactly the typed values from extraction.json.
// CSV:  one row per record; ranges/objects split into sub-columns; units in the header ("antenna_height [m]").

import { columnsFor } from './types.js';

export function exportData(review) {
  return {
    title: review.title,
    document: {
      title: review.document.title ?? null,
      file: review.document.file ?? null,
      origin: review.document.origin ?? null,
      sha256: review.document.sha256,
    },
    validatedAt: review.validatedAt,
    summary: review.summary,
    fields: review.fields,
    records: review.records.map((r) => {
      const byId = new Map(r.attributes.map((a) => [a.id, a]));
      const values = {};
      const status = {};
      for (const f of review.fields) {
        const a = byId.get(f.id);
        values[f.id] = a && a.status !== 'flagged' ? a.value : null;
        status[f.id] = a ? a.status : 'missing';
      }
      return { id: r.id, group: r.group, label: r.label, values, status };
    }),
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportCsv(review) {
  const data = exportData(review);
  const cols = [
    { header: 'record', get: (r) => r.id },
    { header: 'group', get: (r) => r.group },
    { header: 'label', get: (r) => r.label },
    ...data.fields.flatMap((f) => columnsFor(f, f.id).map((c) => ({ header: c.header, get: (r) => c.get(r.values[f.id]) }))),
  ];
  const lines = [cols.map((c) => csvCell(c.header)).join(',')];
  for (const r of data.records) lines.push(cols.map((c) => csvCell(c.get(r))).join(','));
  return lines.join('\n') + '\n';
}
