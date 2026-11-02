// `find`: locate text in the indexed words and print citable references.
// Meant as a helper for the AI while writing extraction.json.

import { compactText } from './text.js';

/**
 * Find minimal runs of consecutive words (in reading order, within a page) whose
 * joined text contains `query` (whitespace/case/dash-insensitive).
 * @returns {Array<{ ref: string, page: number, from: number, to: number, text: string, line: number, x: number, y: number, lineText: string }>}
 */
export function findText(wordsDoc, query, { page, limit = 50 } = {}) {
  const q = compactText(query);
  if (!q) return [];
  const hits = [];
  for (const pg of wordsDoc.pages) {
    if (page && pg.page !== page) continue;
    const ws = pg.words;
    const compact = ws.map((w) => compactText(w.t));
    for (let a = 0; a < ws.length && hits.length < limit; a++) {
      let joined = '';
      for (let b = a; b < ws.length && b - a < 60; b++) {
        joined += compact[b];
        if (joined.length < q.length && !joined.includes(q)) continue;
        if (joined.includes(q)) {
          // Minimal: dropping the first word must lose the match.
          const withoutFirst = joined.slice(compact[a].length);
          if (b > a && withoutFirst.includes(q)) break;
          const line = pg.lines[ws[a].l];
          hits.push({
            ref: b > a ? `p${pg.page}:${a}-${b}` : `p${pg.page}:${a}`,
            page: pg.page,
            from: a,
            to: b,
            text: ws.slice(a, b + 1).map((w) => w.t).join(' '),
            line: line.i,
            x: Math.round(ws[a].r[0]),
            y: Math.round(ws[a].r[1]),
            lineText: ws.slice(line.w[0], line.w[1] + 1).map((w) => w.t).join(' '),
          });
          break;
        }
        if (joined.length > q.length * 4 + 40) break;
      }
    }
  }
  return hits;
}
