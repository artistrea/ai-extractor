// Human review log: <slug>/audit.jsonl, append-only, one JSON event per line.
//
// Events are written only by the viewer server on behalf of a person (POST /api/reviews/<slug>/events).
// There is deliberately no CLI or library command that writes them: review is human-only.
//
// Every event type registers in EVENT_TYPES:
//   accept(input, { review })  → the event's own fields, or throws AuditError (bad request / stale target)
//   fold(review, events)       → derive per-attribute state from the log (called even with no events)
// Adding a kind of human action = adding an entry here (and a viewer action in viewer/actions.js).

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { FILES } from './store.js';
export const AUDIT_FILE = FILES.audit;
export const AUDIT_VERSION = 1;
/** Per-attribute review states, in display order. */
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

/**
 * Identity of an attribute as a reviewer judged it: what the agent wrote for it, the field it
 * claims to be (name, unit, schema…), which record it describes, and which PDF it cites.
 * Any change to these invalidates earlier verdicts.
 */
export function attributeFingerprint({ documentSha256, record, field, attribute }) {
  const data = {
    v: 1,
    document: documentSha256 ?? null,
    record: { id: record.id, group: record.group ?? null, label: record.label ?? null, description: record.description ?? null },
    field: field ?? null,
    attribute,
  };
  return crypto.createHash('sha256').update(canonicalJson(data)).digest('hex');
}

// ---------------------------------------------------------------- event types

const targetKey = (record, attribute) => `${record}\u0000${attribute}`;

function findAttribute(review, target) {
  if (!target || typeof target.record !== 'string' || typeof target.attribute !== 'string') {
    throw new AuditError(400, '"target" must be { record, attribute }');
  }
  const attr = review.records.find((r) => r.id === target.record)?.attributes.find((a) => a.id === target.attribute);
  if (!attr) throw new AuditError(404, `No attribute "${target.attribute}" in record "${target.record}"`);
  return attr;
}

const verdict = {
  accept(input, { review }) {
    const attr = findAttribute(review, input.target);
    if (!VERDICTS.includes(input.verdict)) throw new AuditError(400, `"verdict" must be one of ${VERDICTS.join(', ')}`);
    if (input.fingerprint !== attr.fingerprint) {
      throw new AuditError(409, 'This attribute changed since the page was loaded. Reload and review it again.');
    }
    if (input.comment !== undefined && input.comment !== null && typeof input.comment !== 'string') {
      throw new AuditError(400, '"comment" must be a string');
    }
    const comment = input.comment?.trim() ? input.comment.trim().slice(0, MAX_COMMENT) : undefined;
    return {
      target: { record: input.target.record, attribute: input.target.attribute },
      fingerprint: attr.fingerprint,
      verdict: input.verdict,
      comment,
    };
  },

  // The latest verdict on the attribute's *current* fingerprint decides; verdicts on older
  // fingerprints only make it "outdated". (Multi-user rules would change only this function.)
  fold(review, events) {
    const byTarget = new Map();
    for (const e of events) {
      const k = targetKey(e.target?.record, e.target?.attribute);
      if (!byTarget.has(k)) byTarget.set(k, []);
      byTarget.get(k).push(e);
    }
    const counts = Object.fromEntries(REVIEW_STATES.map((s) => [s, 0]));
    let matched = 0;
    for (const r of review.records) {
      for (const a of r.attributes) {
        const list = byTarget.get(targetKey(r.id, a.id)) ?? [];
        matched += list.length;
        const history = list.map((e) => ({
          verdict: e.verdict,
          by: e.by ?? null,
          at: e.at ?? null,
          comment: e.comment ?? null,
          current: e.fingerprint === a.fingerprint,
        }));
        const latest = history.filter((x) => x.current).at(-1);
        let state = 'unreviewed';
        if (latest && latest.verdict !== 'cleared') state = latest.verdict === 'correct' ? 'confirmed' : 'rejected';
        else if (history.some((x) => !x.current && x.verdict !== 'cleared')) state = 'outdated';
        a.review = { state, latest: state === 'confirmed' || state === 'rejected' ? latest : null, history };
        counts[state]++;
      }
    }
    review.summary.review = counts;
    return { orphaned: events.length - matched };
  },
};

export const EVENT_TYPES = { verdict };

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

/**
 * Validate a submitted action against the current review and append it to the log.
 * Server-only: called for a person using the viewer, never by agents or the CLI.
 */
export async function recordEvent({ dir, review, input, by }) {
  const type = EVENT_TYPES[input?.type];
  if (!type) throw new AuditError(400, `Unknown event type ${JSON.stringify(input?.type)}`);
  const event = {
    v: AUDIT_VERSION,
    id: crypto.randomUUID(),
    type: input.type,
    at: new Date().toISOString(),
    by,
    ...type.accept(input, { review }),
  };
  await fs.appendFile(path.join(dir, AUDIT_FILE), JSON.stringify(event) + '\n');
  return event;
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
