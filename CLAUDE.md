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
  value appears in the value-source text; otherwise a `note` is required. **Statuses** (user decision,
  2026-11-02): `literal` · `interpreted` · `computed` · `flagged` · `not_found` · `not_applicable` (shown as
  "not applicable", never "n/a"). A value not in the text + note → `interpreted` by default (rewordings like
  "Single sector" → 1 can't be told apart from computations); `"computed": true` must be declared (formula /
  unit conversion); `"interpreted": true` forces review of a literal value; at most one flag, both need a note.
  `not_applicable` = the document says
  so (cite it); an inference is `not_found` + note (skill rule only, not enforced by the validator).
- **Repo is a reusable skill/library**: Claude Code plugin manifest in `.claude-plugin/`, skill in
  `skills/ai-extractor/`, CLI in `bin/`, library API in `src/index.js`. Per-document data lives in the
  consuming project's `./extractions/` (gitignored here). PDFs never go in git.
- **One review-list item per extraction**; records (e.g. band × deployment) are chips inside it.
- Viewer doesn't edit extraction data (editing may come later; keep data model friendly to it). Its only write is
  the human review log (below).
- **Human review** (done 2026-11-02): people mark attributes correct/incorrect in the viewer. **Review is human-only**
  (user requirement): no CLI/library command writes verdicts, the skill forbids agents from touching `audit.jsonl`
  or the events endpoint. Append-only `<slug>/audit.jsonl` events (`src/audit.js`), written only via
  `POST /api/reviews/<slug>/events` (same-origin JSON, Host must be localhost/IP, `--read-only` disables; body = one
  event or `{ events: [...] }`, all-or-nothing). **Two verdict targets** (phase 2 of the shared-claims plan, done
  2026-11-02): `{ claim }` (value read right; fingerprint = claim without id + cited contexts + field decl + PDF,
  *not* its users) and `{ use: { record, field } }` (record takes that claim; fingerprint = record identity incl.
  sources + field id + value/context *word positions*, + the reading when claims diverge). Matched by fingerprint
  (renames keep verdicts). Attribute state = worse of claim and use (`combineStates`). v1 events
  (`{ record, attribute }`) = legacy history only. States: `unreviewed · outdated · rejected · confirmed`; latest
  verdict on the current fingerprint wins (`cleared` = undo). Server re-checks fingerprints (409 if stale) and stamps
  `by` (`--reviewer` / `$AI_EXTRACTOR_REVIEWER` / git user.name / OS user). `validate` prints rejected claims/uses.
  Record view: `y` = claim + use correct (skips confirmed parts), `n` = value incorrect (all records), `r` = wrong for
  this record. User asked to keep the UI uncluttered: one combined badge per row; the tooltip splits value/record
  only when they differ.
- **What changed** (done 2026-11-02, README roadmap item): verdicts store `reviewed` (fingerprint basis +
  display-only claim status / use value, attached non-enumerably as `.snapshot` in validate via `attachSnapshot`,
  copied by the server in `accept`, never taken from the request). For `outdated` parts the fold adds
  `changes` (`describeChanges` in `src/changes.js`, browser-safe; null for older verdicts). Viewer tooltip lists
  them (`changeList` in `viewer/actions.js`). A use only shows a value change when it points at another claim.
- **Viewer views** (phase 3 done 2026-11-02): *by source* (default; claims in page order, selected claim lists its
  records with ✓/✗; keys `y` value correct, `n` value incorrect, `a` correct for every record) and *by record*.
  User asked for easy switching: toolbar tabs + `V`, selection follows (`switchView` in `viewer/review.js`), URL
  `#/s/<slug>/<claim>` / `#/r/<slug>/<record>/<field>`, last view in localStorage. Both views share markers/arrows/
  menu via `items(state)` / `itemById` (rows keyed by claim id or field id). Actions declare `claimItems`,
  `claimBadge`, `claimFilter`, `claimTooltip`, `useControls` next to the record-view ones; `MENU_ITEMS` is per view.
- **Extension points** (user's long-term goal: many projects, more per-attribute actions without clutter, see README
  Roadmap): new human actions = an entry in `EVENT_TYPES` (`src/audit.js`: `accept` + `fold`) and in `ACTIONS`
  (`viewer/actions.js`: `items` [name, key, run…], `badge`, `filter`, `tooltip`, `chip`). Actions live in the row's ⋯ menu
  (`viewer/menu.js`, also `M`), which shows each item's shortcut; bindings and the always-visible shortcut line are
  generated from the same `items`, so every shortcut is discoverable (user requirement: no hidden shortcuts).
  Viewer filters are generic dimensions per view (status, + `used by` in the source view, + each action's `filter` /
  `claimFilter`). Don't add one-off endpoints/files per action.
- **Better UI** (done 2026-11-02): `D` = ⋯ menu item (`detailsAction` in `viewer/actions.js`, `api.details`) that pins the
  selected row's full popup *next to its PDF marker* (user request; below the marker, inside the PDF pane; next to the
  row if there's no marker); it follows the selection and has priority over hover popups (user decision: hovering only highlights while it is open), `D`/`Esc` close it. *Value is incorrect* also takes the correct
  value: `correction` event (`src/audit.js`, `set: { value } | { value: null, status: "not_applicable" } | null`,
  Ajv-checked against the field, posted in the verdict's batch, withdrawn by the viewer when the verdict is undone or
  replaced, shown as `claim.review.correction` while the fingerprint is current, printed by `validate`). Typed input is
  read by `parseValue` (`src/types.js`, browser-safe, no decimal comma). Marker legend = overlay at the PDF's bottom left.
- **Layout polish** (done 2026-11-02, user asked for text that follows the screen): all CSS sizes are rem over
  `html { font-size: calc(clamp(13px, 0.4vw + 9.6px, 20px) * var(--ui-scale)) }` (borders/shadows stay px;
  `.page-stack` padding stays 16px because `pdfview.js` assumes it); A−/A+ = `viewer/textsize.js`. Compact one-line
  header; one row per filter group; shortcut line folded behind `?` (button always visible); record chips moved into a
  picker popover (`[`/`]`); draggable split (`setupSplit`); progress line + `U` next to review (actions declare
  `progress`/`claimProgress`/`needsReview`/`claimNeedsReview`; `SCREEN_KEYS` entries may have `views`). `literal` is teal
  and review badges are outlined so they don't look like "confirmed". The user rejected shortening the `D` popup: the
  whole note matters more than the table under it. Popup order (user decision): name + status · value with type on the
  far right · used by (one record per line) · review state · note / logic · issues, checks, claim id, sources. `D`
  placement avoids the union of the value's markers on that page (below, above, right, left, else least overlap).
- **Frozen HTML export** (done 2026-11-04): `export --format html` / `GET /api/reviews/<slug>/export.html` / toolbar
  HTML button → one read-only file built by `src/export-html.js` from `viewer/index.html`. **The PDF is always
  embedded** (user decision: sharing the review means sharing the PDF), base64 (raw-byte windows-1252 trick rejected
  as fragile); viewer modules, pdf.js, review JSON and JSON/CSV/Schema exports are gzip+base64, unpacked with
  `DecompressionStream` into blob URLs + an import map (imports rewritten to bare `ai-extractor/<file>.js` / `pdfjs`;
  an unknown import makes the export throw). The viewer reads server-or-frozen data only through `viewer/data.js`
  (`frozen`, `loadReview`, `loadSession`, `pdfSource`, `exportHref`). From file:// Chrome refuses the blob worker and
  pdf.js uses its fake (main-thread) worker; expected.
- **Target documents** (phase 1 of `docs/plans/2026-11-11-target-documents.md` done 2026-11-11; for SHARC's
  `ngso2gso` YAML inputs). User decisions: output = the program's real input file (nested, valid against its own
  JSON Schema), one PDF per extraction that fills only the parts it has (`$defs`), several outputs per extraction,
  run settings live in a separate `assemble` file (phase 4). `targets: [{ id, schema }]` (copy in the extraction
  folder) replaces `fields`; records have `type: "<target>#<pointer>"`, `values` keyed by property, `children` for
  object properties; fields come from the type (`src/targets.js`, id `<short type>.<property>`); `required` decides
  coverage; checks need `for`. Phases 2–4 (2026-11-12): `src/outputs.js` builds outputs (not_found/n.a. left out,
  explicit `null` is a value where the target allows it, needs a note), Ajv against the type (`targetValidator`;
  `strictRequired` off for whole targets only), YAML + line map, `export --format yaml`; viewer *YAML* view (rows =
  attribute proxies with id `<record>/<field>`); `src/assemble.js` + `assemble` CLI (user decision: every value must
  be human-confirmed unless `--allow-unreviewed`; flagged/rejected/outdated/invalid always refused). Skill step 3b.
  `set: [{ path, value, note }]` next to `$from` (2026-11-12, user request: values in no document, e.g. SHARC orbit
  phasing): JSON Pointer into the output, fills only what the output leaves out (never overrides an extracted value),
  note required and written as a YAML comment; the whole document is still validated against the target.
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
- **Shared claims** (done 2026-11-02; by-table view dropped by the user, plan `docs/plans/2026-11-02-shared-claims.md`):
  `extraction.json` = `contexts` (cited labels, `kind` table/row/column, `in` parent) + `claims`
  (one value for one field; value words inline, contexts as `{ context: id }`) + `records` (`values`: field →
  claim, optional context-only `sources`). Same field + value words + value in two claims = error (must share), even
  if notes differ (user decision 2026-11-02: per-record caveats go in the one claim's note); different values from
  the same words = allowed, each needs a note. `divergentWith` stays internal (use fingerprint `reading`); the
  viewer/CLI no longer show "read differently" (user: it marked no real conflict). Statuses are per claim;
  a failing check flags the claim (in every record sharing it). `review.json` v4 keeps full per-record
  `attributes` (with `claim`, `sharedWith`, `fingerprints: { claim, use }`) plus top-level `contexts`/`claims`. No
  automatic "suspicious link" hints (user rejected them: they only re-check the agent's own labels).
- **No format versioning or migrations until v1** (done 2026-11-02, README Roadmap): `extraction.json` has no
  `format` field, there is no `migrate` command, and incompatible changes are made in place (update the existing
  extractions and their local build scripts first). Old keys are plain unknown-key errors. Tests write fixtures
  per attribute and group them with `test/helpers/attributes.js` (test-only, not a library API).
- **Never fix validation errors by removing or weakening sanity checks** (checks, tolerances, `when` guards,
  schema bounds) unless a human explicitly says so. This rule is also in the skill (user request, 2026-11-02).
- The M.2292 test extraction is regenerated by `extractions/itu-r-m2292-imt-bs-non-aas/build-extraction.mjs`
  (gitignored, local only). Viewer screenshots: `scripts/screenshot.mjs` (headless Chrome over CDP).

Commands: `npm test`, `node main.js` (viewer), `node bin/ai-extractor.js --help`,
`node scripts/screenshot.mjs <url> out.png [page-script.js]` (with the viewer running).
