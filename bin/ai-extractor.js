#!/usr/bin/env node
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { prepare } from '../src/prepare.js';
import { validateExtraction } from '../src/validate.js';
import { findText } from '../src/find.js';
import { formatValue } from '../src/types.js';
import { exportData, exportCsv, exportSchema } from '../src/export.js';
import { exportYaml } from '../src/outputs.js';
import { assembleFile } from '../src/assemble.js';
import { exportHtml } from '../src/export-html.js';
import { defaultReviewer } from '../src/audit.js';
import fs from 'node:fs/promises';
import { startServer } from '../src/server.js';
import { FILES, defaultRoot, listSlugs, extractionDir, readJson, writeJson, exists } from '../src/store.js';

const HELP = `ai-extractor — auditable structured-data extraction from PDFs

Usage:
  ai-extractor prepare <pdf-path-or-url> [--slug <slug>] [--title <title>] [--force]
      Copy the PDF into <dir>/<slug>/ and index every word (words.json, text/page-NNN.txt).
  ai-extractor find <slug> <text> [--page <n>] [--limit <n>]
      Print citable word references (p<page>:<from>-<to>) for text in the document.
  ai-extractor validate <slug> [--json]
      Check extraction.json citations against the PDF and write review.json.
      Exits 1 if anything is flagged or the file is malformed.
      Also lists claims (values) and record links a human reviewer marked incorrect (with their comment).
  ai-extractor export <slug> [--format json|csv|schema|yaml|html] [--out <file>] [--output <id>] [--reviewer <name>]
      Typed values per record (fields declare a JSON Schema + unit). Flagged values are exported as null.
      --format yaml (extractions with "targets"): the outputs as target documents, one YAML document each
      (--output <id> for one). Not found / not applicable values are left out; flagged ones carry a comment.
      --format schema: JSON Schema of the JSON export (for datamodel-code-generator, json-schema-to-typescript…).
      --format html: the review as one frozen, read-only HTML file (viewer + review state + PDF) that opens
      without a server. --reviewer names who exported it (default as for serve).
  ai-extractor assemble <file.assemble.yaml> [--out <file>] [--allow-unreviewed]
      Build a program's whole input file: the assemble file's "document" with each { $from: <slug>,
      output: <id> } replaced by that extraction's output, checked against the "target" JSON Schema.
      Refuses values that are flagged, marked incorrect, changed since review or not reviewed by a person
      (--allow-unreviewed lifts only the last one), and outputs not valid against their type.
  ai-extractor list
      List extractions and their verification summary.
  ai-extractor serve [--port <n>] [--host <h>] [--no-open] [--reviewer <name>] [--read-only]
      Start the review viewer (default http://127.0.0.1:4317/). People mark attributes
      correct/incorrect there; verdicts go to <slug>/audit.jsonl. There is no command to write
      verdicts: review is human-only. Reviewer name: --reviewer, $AI_EXTRACTOR_REVIEWER,
      git user.name, or the OS user. --read-only disables marking.

Common options:
  --dir <path>   Extraction workspace (default: $AI_EXTRACTOR_DIR or ./extractions)
  -h, --help     Show this help
`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string' },
    slug: { type: 'string' },
    title: { type: 'string' },
    force: { type: 'boolean', default: false },
    page: { type: 'string' },
    limit: { type: 'string' },
    json: { type: 'boolean', default: false },
    format: { type: 'string', default: 'json' },
    output: { type: 'string' },
    out: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string' },
    'no-open': { type: 'boolean', default: false },
    reviewer: { type: 'string' },
    'read-only': { type: 'boolean', default: false },
    'allow-unreviewed': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const [cmd, ...args] = positionals;
const root = opts.dir ? path.resolve(opts.dir) : defaultRoot();

async function main() {
  if (opts.help || !cmd || cmd === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  switch (cmd) {
    case 'prepare': {
      if (!args[0]) throw usage('prepare needs a PDF path or URL');
      const r = await prepare({ source: args[0], slug: opts.slug, title: opts.title, root, force: opts.force });
      console.log(`Prepared "${r.slug}" in ${r.dir}`);
      console.log(`  ${r.document.numPages} pages, ${r.wordCount} words, sha256 ${r.document.sha256.slice(0, 12)}…`);
      if (r.emptyPages.length) {
        console.log(`  WARNING: no text on page(s) ${r.emptyPages.join(', ')} (scanned images are not supported yet)`);
      }
      console.log(`  Read:  ${path.join(r.dir, FILES.textDir)}/page-NNN.txt`);
      console.log(`  Write: ${path.join(r.dir, FILES.extraction)}`);
      return 0;
    }
    case 'find': {
      const [slug, ...q] = args;
      if (!slug || !q.length) throw usage('find needs <slug> <text>');
      const words = await readJson(path.join(extractionDir(root, slug), FILES.words));
      const hits = findText(words, q.join(' '), {
        page: opts.page ? Number(opts.page) : undefined,
        limit: opts.limit ? Number(opts.limit) : 50,
      });
      if (opts.json) {
        console.log(JSON.stringify(hits, null, 2));
      } else if (!hits.length) {
        console.log('No matches.');
      } else {
        for (const h of hits) {
          console.log(`${h.ref.padEnd(16)} ${JSON.stringify(h.text)}  (L${h.line}, x=${h.x}, y=${h.y})`);
          console.log(`${''.padEnd(16)} line: ${h.lineText}`);
        }
      }
      return hits.length ? 0 : 1;
    }
    case 'validate': {
      const slug = args[0];
      if (!slug) throw usage('validate needs <slug>');
      const { review, errors } = await validateExtraction({ slug, root });
      if (opts.json) {
        const outputs = review?.outputs?.map((o) => ({ id: o.id, record: o.record, errors: o.errors }));
        console.log(JSON.stringify({ errors, summary: review?.summary, flagged: flaggedList(review), rejected: rejectedList(review), ...(outputs ? { outputs } : {}) }, null, 2));
      } else {
        printValidation(slug, review, errors);
      }
      const bad = errors.length > 0 || !review || review.summary.flagged > 0;
      return bad ? 1 : 0;
    }
    case 'export': {
      const slug = args[0];
      if (!slug) throw usage('export needs <slug>');
      if (!['json', 'csv', 'schema', 'yaml', 'html'].includes(opts.format)) throw usage('--format must be json, csv, schema, yaml or html');
      const { review, errors } = await validateExtraction({ slug, root, write: false });
      if (!review) throw new Error(errors.join('\n'));
      if (errors.length || review.summary.flagged) {
        console.error(`warning: ${slug} has ${errors.length} errors and ${review.summary.flagged} flagged values (exported as null); run "validate"`);
      }
      const text =
        opts.format === 'html'
          ? await exportHtml({ root, slug, review, exportedBy: opts.reviewer ?? defaultReviewer() })
          : opts.format === 'csv'
          ? exportCsv(review)
          : opts.format === 'yaml'
          ? exportYaml(review, { only: opts.output ?? null })
          : JSON.stringify(opts.format === 'schema' ? exportSchema(review) : exportData(review), null, 2) + '\n';
      if (opts.out) {
        await fs.writeFile(opts.out, text);
        console.error(`Wrote ${opts.out}`);
      } else process.stdout.write(text);
      return 0;
    }
    case 'assemble': {
      const file = args[0];
      if (!file) throw usage('assemble needs <file.assemble.yaml>');
      const res = await assembleFile(path.resolve(file), { root, allowUnreviewed: opts['allow-unreviewed'] });
      for (const e of res.errors) console.error(`ERROR  ${e}`);
      const byReason = new Map();
      for (const p of res.problems) {
        if (!byReason.has(p.reason)) byReason.set(p.reason, []);
        byReason.get(p.reason).push(p);
      }
      for (const [reason, list] of byReason) {
        console.error(`${reason.toUpperCase()} (${list.length})`);
        for (const p of list.slice(0, 20)) {
          const where = p.record ? `${p.extraction} / ${p.record} / ${p.field}` : p.extraction ? `${p.extraction} / ${p.output}` : 'document';
          console.error(`  ${where}: ${p.detail}${p.link ? `  ${p.link}` : ''}`);
        }
        if (list.length > 20) console.error(`  … and ${list.length - 20} more`);
      }
      if (byReason.has('unreviewed')) console.error('Values must be confirmed by a person in the viewer first (or pass --allow-unreviewed to build a draft).');
      if (!res.yaml) {
        console.error('Not assembled.');
        return 1;
      }
      if (opts.out) {
        await fs.writeFile(opts.out, res.yaml);
        console.error(`Wrote ${opts.out}`);
      } else process.stdout.write(res.yaml);
      return 0;
    }
    case 'list': {
      const slugs = await listSlugs(root);
      if (!slugs.length) console.log(`No extractions in ${root}`);
      for (const slug of slugs) {
        const dir = extractionDir(root, slug);
        if (!(await exists(path.join(dir, FILES.extraction)))) {
          console.log(`${slug}  (prepared, no extraction.json yet)`);
          continue;
        }
        const { review, errors } = await validateExtraction({ slug, root, write: false }).catch((e) => ({
          review: null,
          errors: [e.message],
        }));
        if (!review) console.log(`${slug}  INVALID: ${errors[0]}`);
        else console.log(`${slug}  ${summaryLine(review.summary)}${errors.length ? `  (${errors.length} errors)` : ''}`);
      }
      return 0;
    }
    case 'serve': {
      const { url } = await startServer({
        root,
        port: opts.port ? Number(opts.port) : 4317,
        host: opts.host ?? '127.0.0.1',
        readOnly: opts['read-only'],
        reviewer: opts.reviewer,
      });
      console.log(`ai-extractor viewer: ${url}${opts['read-only'] ? '  (read-only)' : ''}`);
      console.log(`Serving extractions from ${root}  (Ctrl+C to stop)`);
      if (!opts['no-open']) openBrowser(url);
      return new Promise(() => {}); // run until killed
    }
    default:
      throw usage(`Unknown command "${cmd}"`);
  }
}

function summaryLine(s) {
  return `${s.records} records, ${s.attributes} attributes${s.claims ? ` from ${s.claims.total} claims (${s.claims.shared} shared)` : ''}: ${s.literal} literal, ${s.interpreted} interpreted, ${s.computed} computed, ${s.flagged} flagged, ${s.not_found} not found, ${s.not_applicable ?? 0} not applicable${
    s.checks && s.checks.pass + s.checks.fail + s.checks.skipped ? `; checks: ${s.checks.pass} pass, ${s.checks.fail} fail, ${s.checks.skipped} skipped` : ''
  }${
    s.review ? `; human review (values): ${s.review.confirmed} confirmed, ${s.review.rejected} incorrect, ${s.review.outdated} changed since review, ${s.review.unreviewed} unreviewed${s.review.claims ? ` (claims: ${s.review.claims.confirmed} of ${s.claims.total} confirmed)` : ''}` : ''
  }`;
}

/**
 * What a human marked incorrect (still current: fixing it makes the verdict "outdated"): claims whose value is
 * wrong (for every record using them), and uses (a record pointing at the wrong claim).
 */
function rejectedList(review) {
  if (!review) return [];
  const out = [];
  for (const c of review.claims ?? []) {
    if (c.review?.state !== 'rejected') continue;
    const l = c.review.latest;
    const fix = c.review.correction;
    out.push({ claim: c.id, name: c.name, usedBy: c.usedBy, by: l.by, at: l.at, comment: l.comment, ...(fix ? { correction: fix.set } : {}) });
  }
  for (const r of review.records) {
    for (const a of r.attributes) {
      if (a.review?.use?.state !== 'rejected') continue;
      const l = a.review.use.latest;
      out.push({ record: r.id, attribute: a.id, claim: a.claim, name: a.name, by: l.by, at: l.at, comment: l.comment });
    }
  }
  return out;
}

function flaggedList(review) {
  if (!review) return [];
  const out = [];
  for (const r of review.records) {
    for (const a of r.attributes) {
      if (a.status === 'flagged') out.push({ record: r.id, attribute: a.id, name: a.name, issues: a.issues });
    }
  }
  return out;
}

function printValidation(slug, review, errors) {
  for (const e of errors) console.log(`ERROR  ${e}`);
  if (!review) return;
  for (const f of flaggedList(review)) {
    console.log(`FLAG   ${f.record} / ${f.attribute} (${f.name})`);
    for (const i of f.issues) console.log(`         - ${i}`);
  }
  for (const w of review.warnings ?? []) console.log(`WARN   ${w}`);
  // Not a validation failure: the extraction is fine, the document just doesn't give a complete target object.
  for (const o of review.outputs ?? []) for (const e of o.errors) console.log(`OUTPUT ${o.id}: ${e.path.join('.') || '(top level)'}: ${e.message} (not valid against ${o.type})`);
  const checkNames = new Map((review.checks ?? []).map((c) => [c.id, c.name]));
  for (const r of review.records) {
    for (const c of r.checks ?? []) if (c.status === 'fail') console.log(`CHECK  ${r.id} / ${checkNames.get(c.id) ?? c.id}: ${c.detail}`);
  }
  for (const x of rejectedList(review)) {
    const field = review.fields?.find((f) => f.id === review.claims?.find((c) => c.id === x.claim)?.field);
    const fix = x.correction && `correct value given: ${x.correction.status === 'not_applicable' ? 'not applicable' : formatValue(field, x.correction.value)}`;
    const said = [x.comment, fix].filter(Boolean);
    const why = said.length ? `: ${said.join('; ')}` : ' (no comment)';
    if (x.record) console.log(`HUMAN  ${x.record} / ${x.attribute} (${x.name}): claim "${x.claim}" marked wrong for this record by ${x.by}${why}`);
    else console.log(`HUMAN  claim "${x.claim}" (${x.name}, used by ${x.usedBy.join(', ') || 'no record'}): value marked incorrect by ${x.by}${why}`);
  }
  console.log(`${slug}: ${summaryLine(review.summary)}`);
  console.log(errors.length || review.summary.flagged ? 'Validation FAILED.' : 'Validation passed. Wrote review.json.');
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const argv = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, argv, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* no browser available; the URL is printed above */
  }
}

function usage(msg) {
  const e = new Error(`${msg}\n\n${HELP}`);
  e.usage = true;
  return e;
}

// Exit only after stdout is flushed: process.exit() would truncate large piped output.
const exitAfterFlush = (code) => process.stdout.write('', () => process.exit(code));

main().then(
  (code) => exitAfterFlush(code ?? 0),
  (e) => {
    console.error(e.usage ? e.message : `Error: ${e.message}`);
    process.exit(e.usage ? 2 : 1);
  },
);
