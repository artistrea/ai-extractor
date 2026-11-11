// Renders a PDF as a vertical stack of pages with a marker overlay per page.
// Markers are positioned in percent of the page box, computed from PDF
// user-space rectangles through pdf.js' own viewport transform (handles page
// rotation and non-zero origins), so zooming never requires recomputing them.

import * as pdfjsLib from '/pdfjs/build/pdf.mjs';
import { h } from './dom.js';
import { frozen } from './data.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = frozen?.workerSrc ?? '/pdfjs/build/pdf.worker.mjs';

// pdf.js fetches these only for some PDFs (non-embedded standard fonts, CJK cmaps, JPX/JBIG2 images, ICC colors).
// A frozen export doesn't carry them: pdf.js falls back to system fonts / its JS decoders.
const ASSETS = frozen
  ? {}
  : {
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      iccUrl: '/pdfjs/iccs/',
    };

export class PdfView {
  /** @param {HTMLElement} container scrollable element */
  constructor(container) {
    this.container = container;
    this.stack = h('div.page-stack');
    container.append(this.stack);
    this.pages = []; // { n, proxy, base (scale-1 viewport), el, canvas, fill, overlay, rendered, task }
    this.zoom = 1; // multiplier on top of fit-to-width
    this.fitScale = 1;
    this.observer = new IntersectionObserver((entries) => this.#onIntersect(entries), {
      root: container,
      rootMargin: '600px 0px',
    });
    this.resizeObserver = new ResizeObserver(() => this.#relayout());
  }

  /** @param {string|Uint8Array} source URL or the PDF's bytes */
  async load(source) {
    const task = pdfjsLib.getDocument({ ...(typeof source === 'string' ? { url: source } : { data: source }), ...ASSETS });
    this.doc = await task.promise;
    for (let n = 1; n <= this.doc.numPages; n++) {
      const proxy = await this.doc.getPage(n);
      const base = proxy.getViewport({ scale: 1 });
      const canvas = h('canvas.page-canvas');
      // Value-marker fills get their own layer (see .page-fill in style.css); outlines, tags… go in the overlay.
      const fill = h('div.page-fill');
      const overlay = h('div.page-overlay');
      const el = h('div.page', { dataset: { page: n } }, canvas, fill, overlay, h('div.page-number', {}, `${n}`));
      this.stack.append(el);
      const page = { n, proxy, base, el, canvas, fill, overlay, rendered: 0, task: null };
      this.pages.push(page);
      this.observer.observe(el);
    }
    this.#relayout();
    this.resizeObserver.observe(this.container);
  }

  destroy() {
    this.observer.disconnect();
    this.resizeObserver.disconnect();
    for (const p of this.pages) p.task?.cancel();
    this.doc?.loadingTask?.destroy();
  }

  get scale() {
    return this.fitScale * this.zoom;
  }

  setZoom(z) {
    this.zoom = Math.min(4, Math.max(0.25, z));
    // Keep the current reading position stable while zooming.
    const ratio = this.container.scrollTop / Math.max(1, this.container.scrollHeight);
    this.#relayout();
    this.container.scrollTop = ratio * this.container.scrollHeight;
  }

  #relayout() {
    if (!this.pages.length) return;
    const avail = this.container.clientWidth - 32;
    const widest = Math.max(...this.pages.map((p) => p.base.width));
    this.fitScale = Math.max(0.2, avail / widest);
    for (const p of this.pages) {
      p.el.style.width = `${Math.floor(p.base.width * this.scale)}px`;
      p.el.style.height = `${Math.floor(p.base.height * this.scale)}px`;
      if (p.rendered && Math.abs(p.rendered - this.scale) > 1e-3) p.stale = true;
    }
    for (const p of this.pages) if (p.visible && (p.stale || !p.rendered)) this.#render(p);
    this.onLayout?.();
  }

  #onIntersect(entries) {
    for (const e of entries) {
      const p = this.pages[Number(e.target.dataset.page) - 1];
      p.visible = e.isIntersecting;
      if (p.visible && (!p.rendered || p.stale)) this.#render(p);
    }
  }

  async #render(p) {
    const scale = this.scale;
    p.task?.cancel();
    const dpr = window.devicePixelRatio || 1;
    const vp = p.proxy.getViewport({ scale: scale * dpr });
    const canvas = document.createElement('canvas');
    canvas.className = 'page-canvas';
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    p.task = p.proxy.render({ canvas, viewport: vp });
    try {
      await p.task.promise;
      p.canvas.replaceWith(canvas);
      p.canvas = canvas;
      p.rendered = scale;
      p.stale = false;
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException') console.error(e);
    }
  }

  /**
   * Convert a PDF user-space rect to percent-of-page CSS box.
   * @returns {{left:number, top:number, width:number, height:number}} percentages
   */
  rectToPercent(pageNumber, r) {
    const p = this.pages[pageNumber - 1];
    if (!p) return null;
    // Page rotation is always a multiple of 90°, so converting two corners gives the box.
    const [a, b] = p.base.convertToViewportPoint(r[0], r[1]);
    const [c, d] = p.base.convertToViewportPoint(r[2], r[3]);
    const pad = 0.6; // pt, so markers do not clip glyph edges
    const left = Math.min(a, c) - pad;
    const top = Math.min(b, d) - pad;
    const width = Math.abs(c - a) + 2 * pad;
    const height = Math.abs(d - b) + 2 * pad;
    return {
      left: (left / p.base.width) * 100,
      top: (top / p.base.height) * 100,
      width: (width / p.base.width) * 100,
      height: (height / p.base.height) * 100,
    };
  }

  overlayFor(pageNumber) {
    return this.pages[pageNumber - 1]?.overlay ?? null;
  }

  /** Layer for value markers: opaque fills, multiplied onto the page as a whole, so overlaps never darken. */
  fillFor(pageNumber) {
    return this.pages[pageNumber - 1]?.fill ?? null;
  }

  clearMarkers() {
    for (const p of this.pages) {
      p.fill.replaceChildren();
      p.overlay.replaceChildren();
    }
  }

  /** Scroll so that the element is centred in the PDF pane. */
  scrollToElement(el, behavior = 'smooth') {
    const c = this.container.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const top = this.container.scrollTop + (r.top - c.top) - c.height / 2 + r.height / 2;
    const left = this.container.scrollLeft + (r.left - c.left) - c.width / 2 + r.width / 2;
    this.container.scrollTo({ top, left, behavior });
  }
}
