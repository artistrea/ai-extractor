// Tiny DOM helpers. All untrusted text (from the PDF or the AI) goes through textContent.

/**
 * h('div.cls#id', { attrs, on: { click } }, ...children)
 */
export function h(tag, props = {}, ...children) {
  const [, name = 'div', rest = ''] = /^([a-z0-9-]*)(.*)$/i.exec(tag);
  const el = document.createElement(name || 'div');
  for (const part of rest.match(/[.#][^.#]+/g) ?? []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith('--')) el.style.setProperty(sk, sv);
        else el.style[sk] = sv;
      }
    }
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.firstChild.remove();
  return el;
}

export async function getJson(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

import { formatValue as formatTyped, describeType } from '/lib/types.js';

export { describeType };

/** Statuses in display order. */
export const STATUSES = ['verified', 'derived', 'flagged', 'not_found', 'not_applicable'];

/** Display text for an attribute's typed value (attr.spec = its field declaration). */
export function formatValue(attr) {
  if (attr.status === 'not_applicable') return 'n/a';
  if (attr.value === null || attr.value === undefined) return '—';
  return formatTyped(attr.spec, attr.value);
}

export const STATUS_LABEL = {
  verified: 'verified',
  derived: 'derived',
  flagged: 'flagged',
  not_found: 'not found',
  not_applicable: 'n/a',
};

export const STATUS_HELP = {
  verified: 'Value appears literally in the cited text and every citation matches the PDF.',
  derived: 'Citations match the PDF, but the value was derived (see note) — check the logic.',
  flagged: 'A citation is broken, the value has the wrong type, or it is not in the cited text — needs attention.',
  not_found: 'The extractor reports this value is not in the document.',
  not_applicable: 'Does not apply to this record (e.g. the document says "n.a.").',
};
