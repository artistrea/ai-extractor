// Text normalization used when comparing what the AI claims it read with what is in the PDF.

const DASHES = /[‐-―−﹘﹣－]/g; // hyphens, en/em dashes, minus sign
const SQUOTES = /[‘’‚‛′]/g;
const DQUOTES = /[“”„‟″]/g;
const SPACES = /[\s  -​  　]+/g;

export function normalizeText(s) {
  return String(s)
    .normalize('NFKC')
    .replace(DASHES, '-')
    .replace(SQUOTES, "'")
    .replace(DQUOTES, '"')
    .replace(SPACES, ' ')
    .trim()
    .toLowerCase();
}

/** Same as normalizeText but also removes all whitespace (tolerates differences in word splitting). */
export function compactText(s) {
  return normalizeText(s).replace(/ /g, '');
}

/**
 * Numbers that appear in a text. Handles "−9", "6 000", "0,5", "43/46/46", and treats a
 * hyphen directly after a digit as a range separator ("1-3" → 1 and 3, not 1 and −3).
 */
export function numbersIn(s) {
  const t = String(s).normalize('NFKC').replace(DASHES, '-').replace(/[   ]/g, ' ');
  const re = /(-?)(\d{1,3}(?: \d{3})+|\d+)(?:[.,](\d+))?/g;
  const out = [];
  let m;
  while ((m = re.exec(t))) {
    const prev = m.index > 0 ? t[m.index - 1] : '';
    const negative = m[1] === '-' && !/[\d\w]/.test(prev);
    const int = m[2].replace(/ /g, '');
    const n = Number(int + (m[3] ? '.' + m[3] : ''));
    if (Number.isFinite(n)) out.push(negative ? -n : n);
  }
  return out;
}

/** Does `value` literally appear in `text`? Numbers compare numerically, strings by normalized containment. */
export function valueAppearsIn(value, text) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'number') {
    return numbersIn(text).some((n) => Math.abs(n - value) < 1e-9);
  }
  if (Array.isArray(value)) return value.every((v) => valueAppearsIn(v, text));
  const v = normalizeText(String(value));
  return normalizeText(text).includes(v) || compactText(text).includes(compactText(String(value)));
}
