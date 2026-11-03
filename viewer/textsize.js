// Interface text size. The base size already follows the window (style.css); A− / A+ multiply it (--ui-scale)
// and the choice is remembered. Only the interface changes: the PDF has its own zoom.

import { h } from './dom.js';

const KEY = 'ai-extractor.uiScale';
const STEPS = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5];

const current = () => {
  const v = Number(localStorage.getItem(KEY));
  return STEPS.includes(v) ? v : 1;
};

export function applyTextSize(scale = current()) {
  document.documentElement.style.setProperty('--ui-scale', String(scale));
}

/** A− / A+ toolbar buttons; `onChange` runs after the size changed (re-measure layout, redraw arrows). */
export function textSizeControls(onChange = () => {}) {
  const label = h('span.text-size-value', { title: 'Interface text size (the PDF has its own zoom)' });
  const show = () => (label.textContent = `${Math.round(current() * 100)}%`);
  const step = (d) => {
    const i = Math.min(STEPS.length - 1, Math.max(0, STEPS.indexOf(current()) + d));
    localStorage.setItem(KEY, String(STEPS[i]));
    applyTextSize();
    show();
    onChange();
  };
  show();
  return h(
    'span.text-size',
    {},
    h('button.tool', { type: 'button', title: 'Smaller interface text', on: { click: () => step(-1) } }, 'A−'),
    h('button.tool', { type: 'button', title: 'Interface text at the default size for this screen', on: { click: () => (localStorage.removeItem(KEY), step(0)) } }, label),
    h('button.tool', { type: 'button', title: 'Larger interface text', on: { click: () => step(1) } }, 'A+'),
  );
}
