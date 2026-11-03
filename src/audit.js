// Human review log: <slug>/audit.jsonl, append-only, one JSON event per line.
//
// Events are written only by the viewer server on behalf of a person (POST /api/reviews/<slug>/events).
// There is deliberately no CLI or library command that writes them: review is human-only.
//
// What gets reviewed (docs/plans/2026-11-02-shared-claims.md): each *claim* ("this value is correctly read from
// these words for this field", once however many records use it) and each *use* ("this record takes this claim
// for this field"). An attribute (record, field) is confirmed when both its claim and its use are.
//
// Every event type registers in EVENT_TYPES:
//   accept(input, { review })  → the event's own fields, or throws AuditError (bad request / stale target)
//   fold(review, events)       → derive per-claim / per-attribute state from the log (called even with no events)
// Adding a kind of human action = adding an entry here (and a viewer action in viewer/actions.js).

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { FILES } from './store.js';
import { describeChanges } from './changes.js';
import { checkFieldValue } from './schema.js';
export const AUDIT_FILE = FILES.audit;
export const AUDIT_VERSION = 2;
/** Review states (of a claim, a use, and combined per attribute), in display order. */
export const REVIEW_STATES = ['unreviewed', 'outdated', 'rejected', 'confirmed'];
export const VERDICTS = ['correct', 'incorrect', 'cleared'];
const MAX_COMMENT = 4000;

export class AuditError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- fingerprints

/** JSON with sorted object keys (undefined members dropped), so equal data always hashes equally. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

const sha = (data) => crypto.createHash('sha256').update(canonicalJson(data)).digest('hex');
/** Fingerprint of a basis from claimBasis / useBasis. */
export const fingerprintOf = sha;

/**
 * Identity of a claim as a reviewer judged it ("this value is correctly read and interpreted from these
 * words, for this field"): the claim as written (without its id, so a rename keeps verdicts), the contexts it
 * cites, its field declaration and the PDF. Deliberately *not* who uses it: adding a record that uses a
 * confirmed claim creates a new unreviewed use, it doesn't reopen the claim.
 */
export function claimFingerprint(input) {
  return sha(claimBasis(input));
}
/** What a claim fingerprint hashes (also stored in verdicts, so a changed claim can show what changed). */
export function claimBasis({ documentSha256, field, claim, contexts }) {
  return { v: 2, kind: 'claim', document: documentSha256 ?? null, field: field ?? null, claim, contexts: contexts ?? [] };
}

/**
 * Identity of a use ("this record takes this claim for this field"): the record (id, group, label,
 * description, its own sources with the contexts they cite), the field id, and *where* the claim's value comes
 * from (`location`: value words + context words), not how it was read. Fixing a misread value keeps the uses;
 * pointing a record at another cell reopens that use. When several claims read the same words differently,
 * `location.reading` says which reading the record takes.
 */
export function useFingerprint(input) {
  return sha(useBasis(input));
}
/** What a use fingerprint hashes. */
export function useBasis({ documentSha256, record, field, location }) {
  return { v: 2, kind: 'use', document: documentSha256 ?? null, record, field, location };
}

/**
 * Attach what a reviewer sees of a claim or use (`{ basis, status? }`) without serializing it: the server
 * copies it into each verdict as `reviewed`, and the fold diffs it against the current one when the target is
 * outdated (src/changes.js). Non-enumerable, so review.json and API responses don't carry it.
 */
export function attachSnapshot(target, snapshot) {
  Object.defineProperty(target, 'snapshot', { value: snapshot, enumerable: false, configurable: true });
  return target;
}

// ---------------------------------------------------------------- event types

const useKey = (record, field) => `${record}\u0000${field}`;
/** Combined state of an attribute: the worse of its claim's and its use's state. */
const SEVERITY = { confirmed: 0, unreviewed: 1, outdated: 2, rejected: 3 };
export const combineStates = (a, b) => (SEVERITY[a] >= SEVERITY[b] ? a : b);

function resolveTarget(review, target) {
  if (target && typeof target.claim === 'string') {
    const claim = review.claims?.find((c) => c.id === target.claim);
    if (!claim) throw new AuditError(404, `No claim "${target.claim}"`);
    return { target: { claim: claim.id }, fingerprint: claim.fingerprint, snapshot: claim.snapshot };
  }
  const use = target?.use;
  if (use && typeof use.record === 'string' && typeof use.field === 'string') {
    const attr = review.records.find((r) => r.id === use.record)?.attributes.find((a) => a.id === use.field);
    if (!attr) throw new AuditError(404, `Record "${use.record}" has no value for "${use.field}"`);
    return { target: { use: { record: use.record, field: use.field } }, fingerprint: attr.fingerprints.use, snapshot: attr.snapshot };
  }
  throw new AuditError(400, '"target" must be { claim: id } or { use: { record, field } }');
}

/**
 * State from a target's history (each entry: verdict, current = on the current fingerprint, legacy).
 * When outdated, `changes` lists what differs between the last reviewed version and `snapshot` (the current
 * one), or is null when that verdict predates snapshots.
 */
function stateOf(history, kind, snapshot) {
  const latest = history.filter((x) => x.current).at(-1);
  if (latest && latest.verdict !== 'cleared') return { state: latest.verdict === 'correct' ? 'confirmed' : 'rejected', latest };
  const last = history.filter((x) => !x.current && !x.legacy && x.verdict !== 'cleared').at(-1);
  if (last) {
    const reviewed = REVIEWED.get(last);
    const changes = reviewed && snapshot ? describeChanges(kind, reviewed, snapshot) : null;
    return { state: 'outdated', latest: null, changes };
  }
  return { state: 'unreviewed', latest: null };
}
// History entries → the snapshot their event was recorded on (kept off the entries, which are serialized).
const REVIEWED = new WeakMap();

const entry = (e, current, legacy = false) => ({
  verdict: e.verdict,
  by: e.by ?? null,
  at: e.at ?? null,
  comment: e.comment ?? null,
  current,
  ...(legacy ? { legacy: true } : {}),
});

const verdict = {
  accept(input, { review }) {
    const { target, fingerprint, snapshot } = resolveTarget(review, input.target);
    if (!VERDICTS.includes(input.verdict)) throw new AuditError(400, `"verdict" must be one of ${VERDICTS.join(', ')}`);
    if (input.fingerprint !== fingerprint) {
      throw new AuditError(409, 'This value changed since the page was loaded. Reload and review it again.');
    }
    if (input.comment !== undefined && input.comment !== null && typeof input.comment !== 'string') {
      throw new AuditError(400, '"comment" must be a string');
    }
    const comment = input.comment?.trim() ? input.comment.trim().slice(0, MAX_COMMENT) : undefined;
    // What the reviewer judged, taken from the server's copy (never from the request); "cleared" judges nothing.
    const reviewed = input.verdict !== 'cleared' ? snapshot : undefined;
    return { target, fingerprint, verdict: input.verdict, comment, reviewed };
  },

  // A verdict counts while its fingerprint is current (matched by fingerprint, so renaming a claim keeps it);
  // verdicts on older fingerprints of the same target make it "outdated". Events from before shared claims
  // (target { record, attribute }) only show as history on the matching use.
  // (Multi-user rules would change only this function.)
  fold(review, events) {
    const byFingerprint = new Map();
    const byClaimId = new Map();
    const byUse = new Map();
    const legacy = new Map();
    const push = (map, k, e) => (map.has(k) ? map.get(k).push(e) : map.set(k, [e]));
    for (const e of events) {
      if (e.fingerprint) push(byFingerprint, e.fingerprint, e);
      const t = e.target ?? {};
      if (typeof t.claim === 'string') push(byClaimId, t.claim, e);
      else if (t.use) push(byUse, useKey(t.use.record, t.use.field), e);
      else if (typeof t.record === 'string') push(legacy, useKey(t.record, t.attribute), e);
    }
    const order = new Map(events.map((e, i) => [e, i]));
    const seen = new Set();
    const historyFor = (fingerprint, sameTarget, legacyEvents = []) => {
      const current = byFingerprint.get(fingerprint) ?? [];
      const list = [...new Set([...current, ...sameTarget, ...legacyEvents])].sort((a, b) => order.get(a) - order.get(b));
      const history = list.map((e) => {
        seen.add(e);
        const isLegacy = legacyEvents.includes(e);
        const x = entry(e, !isLegacy && e.fingerprint === fingerprint, isLegacy);
        if (e.reviewed) REVIEWED.set(x, e.reviewed);
        return x;
      });
      return history;
    };

    const zero = () => Object.fromEntries(REVIEW_STATES.map((s) => [s, 0]));
    const counts = { ...zero(), claims: zero(), uses: zero() };
    const claimReview = new Map();
    for (const c of review.claims ?? []) {
      const history = historyFor(c.fingerprint, (byClaimId.get(c.id) ?? []).filter((e) => e.fingerprint !== c.fingerprint));
      c.review = { ...stateOf(history, 'claim', c.snapshot), history };
      claimReview.set(c.id, c.review);
      counts.claims[c.review.state]++;
    }
    for (const r of review.records) {
      for (const a of r.attributes) {
        const fp = a.fingerprints.use;
        const k = useKey(r.id, a.id);
        const history = historyFor(fp, (byUse.get(k) ?? []).filter((e) => e.fingerprint !== fp), legacy.get(k) ?? []);
        const use = { ...stateOf(history, 'use', a.snapshot), history };
        const claim = claimReview.get(a.claim) ?? { state: 'unreviewed', latest: null, history: [] };
        a.review = { state: combineStates(claim.state, use.state), claim, use };
        counts.uses[use.state]++;
        counts[a.review.state]++;
      }
    }
    review.summary.review = counts;
    return { orphaned: events.filter((e) => !seen.has(e)).length };
  },
};

// A reviewer's correct value for a claim (entered with "value is incorrect", posted in the same batch as the
// verdict). `set` is what the claim should become: { value } (typed, valid for the field) or
// { value: null, status: "not_applicable" }; `set: null` withdraws it. Only the agent changes extraction.json:
// it reads corrections in `validate` and re-reads the page. Kept separate from verdicts so editing in the
// viewer can reuse it (more keys in `set`).
const CORRECTION_STATUSES = ['not_applicable'];
const correction = {
  accept(input, { review }) {
    const { target, fingerprint } = resolveTarget(review, input.target);
    if (!target.claim) throw new AuditError(400, 'A correction targets a claim: { claim: id }');
    if (input.fingerprint !== fingerprint) {
      throw new AuditError(409, 'This value changed since the page was loaded. Reload and review it again.');
    }
    const set = input.set;
    if (set === null) return { target, fingerprint, set: null };
    if (!set || typeof set !== 'object' || Array.isArray(set) || !('value' in set)) {
      throw new AuditError(400, '"set" must be { value }, { value: null, status: "not_applicable" } or null');
    }
    const extra = Object.keys(set).filter((k) => k !== 'value' && k !== 'status');
    if (extra.length) throw new AuditError(400, `"set" has unknown key(s) ${extra.map((k) => JSON.stringify(k)).join(', ')}`);
    if (set.value === null) {
      if (!CORRECTION_STATUSES.includes(set.status)) throw new AuditError(400, 'A null value needs "status": "not_applicable"');
      return { target, fingerprint, set: { value: null, status: set.status } };
    }
    if (set.status !== undefined) throw new AuditError(400, '"status" only goes with a null value');
    const claim = review.claims.find((c) => c.id === target.claim);
    const field = review.fields?.find((f) => f.id === claim.field);
    if (field?.schema) {
      const problems = checkFieldValue(field, set.value);
      if (problems.length) throw new AuditError(400, `The correct value does not fit the field "${field.name ?? field.id}": ${problems.join('; ')}`);
    }
    return { target, fingerprint, set: { value: set.value } };
  },

  // The latest correction on the claim's current fingerprint, as claim.review.correction (null when there is
  // none or it was withdrawn). A changed claim drops it: the agent acted on it, and the claim is re-reviewed.
  fold(review, events) {
    const latest = new Map();
    for (const e of events) latest.set(e.fingerprint, e);
    const known = new Set();
    for (const c of review.claims ?? []) {
      known.add(c.id).add(c.fingerprint);
      const e = latest.get(c.fingerprint);
      c.review.correction = e?.set ? { set: e.set, by: e.by ?? null, at: e.at ?? null } : null;
    }
    return { orphaned: events.filter((e) => !known.has(e.fingerprint) && !known.has(e.target?.claim)).length };
  },
};

export const EVENT_TYPES = { verdict, correction };

// ---------------------------------------------------------------- folding and I/O

/** Fold the log into the review (per-attribute `review`, `summary.review`, `audit` counts). Mutates review. */
export function applyAudit(review, events = []) {
  const byType = Object.fromEntries(Object.keys(EVENT_TYPES).map((t) => [t, []]));
  let unknown = 0;
  for (const e of events) {
    if (byType[e?.type]) byType[e.type].push(e);
    else unknown++; // written by a newer version: keep the file as is, just don't interpret it
  }
  let orphaned = 0;
  for (const [type, list] of Object.entries(byType)) orphaned += EVENT_TYPES[type].fold(review, list)?.orphaned ?? 0;
  review.audit = { events: events.length, orphaned, unknown };
  return review;
}

/** Read <dir>/audit.jsonl. A missing file is an empty log; unparsable lines are reported, not dropped silently. */
export async function readAudit(dir) {
  let text;
  try {
    text = await fs.readFile(path.join(dir, AUDIT_FILE), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { events: [], errors: [] };
    throw e;
  }
  const events = [];
  const errors = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const e = JSON.parse(line);
      if (!e || typeof e !== 'object' || typeof e.type !== 'string') throw new Error('not an event object');
      events.push(e);
    } catch (err) {
      errors.push(`${AUDIT_FILE} line ${i + 1} is not a valid event (${err.message}); the review log must only be written by the viewer`);
    }
  });
  return { events, errors };
}

export const MAX_BATCH = 500;

/**
 * Validate submitted actions against the current review and append them to the log. `input` is one event, or
 * `{ events: [...] }` for an action that records several at once (e.g. "correct" = the claim and this use).
 * A batch is all-or-nothing: every event is checked before any is written.
 * Server-only: called for a person using the viewer, never by agents or the CLI.
 * @returns the recorded events
 */
export async function recordEvent({ dir, review, input, by }) {
  const inputs = Array.isArray(input?.events) ? input.events : [input];
  if (!inputs.length || inputs.length > MAX_BATCH) throw new AuditError(400, `"events" must hold 1 to ${MAX_BATCH} events`);
  const at = new Date().toISOString();
  const events = inputs.map((one) => {
    const type = EVENT_TYPES[one?.type];
    if (!type) throw new AuditError(400, `Unknown event type ${JSON.stringify(one?.type)}`);
    return { v: AUDIT_VERSION, id: crypto.randomUUID(), type: one.type, at, by, ...type.accept(one, { review }) };
  });
  await fs.appendFile(path.join(dir, AUDIT_FILE), events.map((e) => JSON.stringify(e) + '\n').join(''));
  return events;
}

/** Who is reviewing: --reviewer, $AI_EXTRACTOR_REVIEWER, git user.name, or the OS user. */
export function defaultReviewer() {
  if (process.env.AI_EXTRACTOR_REVIEWER) return process.env.AI_EXTRACTOR_REVIEWER;
  try {
    const name = execFileSync('git', ['config', 'user.name'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (name) return name;
  } catch {
    /* no git */
  }
  try {
    return os.userInfo().username;
  } catch {
    return 'unknown';
  }
}
