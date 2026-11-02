This project is meant to solve 1 thing, and 1 thing only.

When sourcing structured data from documents (pdf only, at least for now),
it must be easy to audit and verify whether the data is correctly sourced by someone else.

This is more important than ever with AI tooling. The first use case I'm thinking of is
of having the AI source data from a document and then me (a human) can review it and
check exactly what the source was, to check if there was a miscommunication problem
or even a hallucination (though those are rarer nowadays).

As such, I'm thinking of saving the pdf source, then having the AI describe the text
part it took the data from in some structured format (e.g. line number + column? or character number?),
then having a simple parser in the web be able to display the pdf on the left side, the structured data
on the right side. On the left side, a yellow marker should be used to mark the exact part of the text used
as source. When it appears on the screen (e.g. when you scroll to it), there should be an arrow pointing
towards which attribute it is the source of. If the mapping needs the application of some logic/formula,
it should appear as a note when you hover either the right-side attribute or the left-side marked text.

For now, the interface should only be for displaying the data. No modifying yet, though it may be added later.

As a test case, consider this use case:
1. I give claude code the prompt, calling the skill we'll probably need: "
  /ai-extractor From ITU-R M.2292 I want you to get data for IMT BS non AAS equipment for each frequency.
  I want, for each frequency, to have all available information on IMT base station tx and rx, such as:
  - Conducted power per antenna element [dBm/bandwidth]
  - Base station height [m]
  - Base station noise figure [dB]
  - adjacent emissions;
  - etc.
"
2. I open a terminal and run something like "node main.js" or "python main.py" and get a view with a
  list of reviews, with a single item on the list. When I click on the item, the UI I previously described opens,
  and I can see where each attribute was sourced from for each separately categorized frequency.
  Another possibility is that there is more than a single item on the list, one for each frequency. I'm not sure
  which is better yet.

---

## Implementation notes (prototype, 2026-11-02)

Decisions made with the user while planning; keep them unless the user changes them:

- **Node (via nvm), not Python.** `.nvmrc` = 26. Only dependency: `pdfjs-dist` (same engine extracts
  words in Node and renders in the viewer). Load nvm with `source ~/.nvm/nvm.sh` if `node` is missing.
- **Anchors are position-based**, never text/quote-search based (text search is ambiguous for tables with
  repeated values). The AI cites word IDs (`p<page>:<id>` / ranges) from `prepare`'s index; boxes come from
  `words.json` in PDF user space; the viewer converts them with pdf.js' viewport (handles /Rotate) and places
  markers in % of the page so zoom is free.
- **The AI's `quote` is a check, not an anchor.** `validate` compares it with the cited words and checks the
  value appears in the value-source text; otherwise a `note` is required (status `derived`). `derived: true`
  forces human review for interpretive steps.
- **Repo is a reusable skill/library**: Claude Code plugin manifest in `.claude-plugin/`, skill in
  `skills/ai-extractor/`, CLI in `bin/`, library API in `src/index.js`. Per-document data lives in the
  consuming project's `./extractions/` (gitignored here). PDFs never go in git.
- **One review-list item per extraction**; records (e.g. band × deployment) are chips inside it.
- Viewer doesn't edit extraction data (editing may come later; keep data model friendly to it). Its only write is
  the human review log (below).
- **Human review** (done 2026-11-02): people mark attributes correct/incorrect in the viewer. **Review is human-only**
  (user requirement): no CLI/library command writes verdicts, the skill forbids agents from touching `audit.jsonl`
  or the events endpoint. Append-only `<slug>/audit.jsonl` events (`src/audit.js`), written only via
  `POST /api/reviews/<slug>/events` (same-origin JSON, Host must be localhost/IP, `--read-only` disables). Each
  attribute has a `fingerprint` = sha256 of canonical JSON of {raw attribute, raw field decl, record id/group/label/
  description, PDF sha256}; a verdict counts only while its fingerprint matches, else state `outdated`.
  States: `unreviewed · outdated · rejected · confirmed`; latest verdict on the current fingerprint wins
  (`cleared` = undo). Server re-checks the fingerprint on POST (409 if stale) and stamps `by`
  (`--reviewer` / `$AI_EXTRACTOR_REVIEWER` / git user.name / OS user). `validate` prints rejected ones for the agent.
- **Extension points** (user's long-term goal: many projects, more per-attribute actions without clutter, see README
  Roadmap): new human actions = an entry in `EVENT_TYPES` (`src/audit.js`: `accept` + `fold`) and in `ACTIONS`
  (`viewer/actions.js`: `items` [name, key, run…], `badge`, `filter`, `tooltip`, `chip`). Actions live in the row's ⋯ menu
  (`viewer/menu.js`, also `M`), which shows each item's shortcut; bindings and the always-visible shortcut line are
  generated from the same `items`, so every shortcut is discoverable (user requirement: no hidden shortcuts).
  Viewer filters are generic dimensions (status + each action's `filter`). Don't add one-off endpoints/files per action.
- pdf.js 6 removed `PageViewport.convertToViewportRectangle`; use `convertToViewportPoint` on two corners.
- **Values are typed** (user request, 2026-11-02: string values would need another stochastic pass
  before use in simulations). `extraction.json` declares `fields` once as `{ id, name, description?, unit?, schema }`;
  every record gives every field. **`schema` is JSON Schema 2020-12** for the non-null value, validated by Ajv
  (`src/schema.js`, Node only: strict mode except `strictTypes`, `unit` registered as an annotation keyword).
  Shared defs in `schema/defs.schema.json`: `ai-extractor:range`, `ai-extractor:integer-range`, `ai-extractor:reference`
  (`$id`s, resolved offline). `min <= max` for ranges is a built-in rule (`rangeIssues`). `src/types.js` stays
  browser-safe (viewer loads `/lib/types.js`): it only *reads* schemas (`shapeOf`) for rendering, literal-part
  checks and CSV columns; unknown shapes (`oneOf`…) fall back to walking the value. Units are a single token on
  the field (or `unit` inside object-property schemas), never in values. `"n.a."` → `status: "not_applicable"`,
  value `null`. `ai-extractor export --format json|csv|schema` (`schema` = standalone JSON Schema of the JSON export).
- **Cross-field checks** (done 2026-11-02, plan `docs/plans/2026-11-02-jsonschema-and-checks.md`): top-level
  `checks: [{ id, name?, expr, when?, tolerance?, note?, sources? }]`. Hand-written parser/evaluator in `src/expr.js`
  (browser-safe, no `eval`); compile + per-record run in `src/checks.js`. Static problems are structural errors.
  Refs must be numeric (`numericPathProblem` in types.js). A null/n.a./flagged ref → `skipped`. `fail` flags the
  attributes whose values the expr uses. All checks see pre-check statuses, so order doesn't matter. Per-record
  results in `record.checks`, definitions in `review.checks`, counts in `summary.checks`. Viewer: Checks section,
  hover highlights the fields involved and shows check sources. Per-record only: no cross-record checks and no
  shared check library yet. The pydantic export of checks is not done (ask the user first).
- **Never fix validation errors by removing or weakening sanity checks** (checks, tolerances, `when` guards,
  schema bounds) unless a human explicitly says so. This rule is also in the skill (user request, 2026-11-02).
- The M.2292 test extraction is regenerated by `extractions/itu-r-m2292-imt-bs-non-aas/build-extraction.mjs`
  (gitignored, local only). Viewer screenshots: `scripts/screenshot.mjs` (headless Chrome over CDP).

Commands: `npm test`, `node main.js` (viewer), `node bin/ai-extractor.js --help`,
`node scripts/screenshot.mjs <url> out.png [page-script.js]` (with the viewer running).
