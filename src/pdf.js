// Thin wrapper around pdf.js for Node. The viewer uses the same library in the
// browser, but every coordinate we store is in PDF user space (points, origin
// bottom-left of the page's coordinate system), which is renderer independent.
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

/** Absolute directory of the installed pdfjs-dist package (works when this library is a dependency). */
export const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));

let pdfjsPromise;
export function loadPdfjs() {
  pdfjsPromise ??= import(pathToFileURL(path.join(PDFJS_DIR, 'legacy/build/pdf.mjs')).href);
  return pdfjsPromise;
}

/**
 * Open a PDF from bytes.
 * @param {Uint8Array} data
 */
export async function openPdf(data) {
  const pdfjs = await loadPdfjs();
  // pdf.js may transfer/detach the buffer it receives, so always hand it a copy.
  const copy = new Uint8Array(data);
  return pdfjs.getDocument({
    data: copy,
    standardFontDataUrl: path.join(PDFJS_DIR, 'standard_fonts') + path.sep,
    cMapUrl: path.join(PDFJS_DIR, 'cmaps') + path.sep,
    cMapPacked: true,
    wasmUrl: path.join(PDFJS_DIR, 'wasm') + path.sep,
    fontExtraProperties: true, // keeps glyph widths, used to place words inside a text run
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
}
