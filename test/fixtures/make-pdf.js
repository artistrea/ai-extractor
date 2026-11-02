// Minimal PDF writer for tests: Helvetica text at exact positions, optional page rotation.

/**
 * @param {Array<{ rotate?: number, size?: [number, number], texts: Array<{ x: number, y: number, s: string, size?: number }> }>} pages
 * @returns {Uint8Array}
 */
export function makePdf(pages) {
  const objects = []; // index = obj number - 1
  const add = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalog = add(null);
  const pagesObj = add(null);
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const kids = [];
  for (const p of pages) {
    const [w, h] = p.size ?? [595, 842];
    const content = p.texts
      .map((t) => `BT /F1 ${t.size ?? 12} Tf ${t.x} ${t.y} Td (${t.s.replace(/([()\\])/g, '\\$1')}) Tj ET`)
      .join('\n');
    const stream = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    const rotate = p.rotate ? ` /Rotate ${p.rotate}` : '';
    kids.push(
      add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${w} ${h}]${rotate} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R >>`),
    );
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** Helvetica advance widths (1/1000 em) for the characters used in tests. */
export const HELVETICA = {
  ' ': 278, A: 667, B: 667, R: 722, a: 556, d: 556, o: 556, e: 556, g: 556, h: 222, i: 222, n: 556, t: 278, m: 833,
  0: 556, 1: 556, 2: 556, 3: 556, 4: 556, 5: 556, 6: 556, 7: 556, 8: 556, 9: 556,
};

export function textWidth(s, size = 12) {
  return ([...s].reduce((sum, ch) => sum + (HELVETICA[ch] ?? 0), 0) * size) / 1000;
}

/** The standard fixture used across tests. */
export function fixturePdf() {
  return makePdf([
    {
      texts: [
        { x: 72, y: 760, s: 'Deployment table' },
        // A row label and three identical cells: content-based anchors could not tell these apart.
        { x: 72, y: 700, s: 'Antenna height' },
        { x: 250, y: 700, s: '30 m' },
        { x: 72, y: 650, s: 'Output power' },
        { x: 250, y: 650, s: '46' },
        { x: 350, y: 650, s: '46' },
        { x: 450, y: 650, s: '46' },
        { x: 72, y: 600, s: 'Noise figure 5 dB (macro)' },
      ],
    },
    {
      rotate: 90,
      texts: [{ x: 100, y: 500, s: 'Rotated 42 dB' }],
    },
  ]);
}
