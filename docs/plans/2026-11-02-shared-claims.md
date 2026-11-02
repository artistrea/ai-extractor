# Plan: shared claims (review by source, not by record)

> **Later changes (2026-11-02):** statuses `verified`/`derived` are now `literal`/`interpreted`/`computed` (flag `derived` → `interpreted`). The "read differently" tag is gone, and the same field + words + value must be one claim even with different notes. See the CLAUDE.md implementation notes. The text below is the plan as written.

Status: **done (2026-11-02)**: phases 1–3 and 5; phase 4 dropped (not needed). Decisions settled (see end).

Phase 5 as implemented:
- Skill, README and CLAUDE.md were updated during phases 1–3.
- Fresh run (slug `m2292-skill-check`, gitignored; its build script is kept next to it): Table 3 (1–3 GHz,
  2 sub-bands × 5 deployments) plus the Table 1 noise figure, written directly in format 2 by following only the
  skill (no `migrate`, no reuse of the main build script). It validated on the first run: 90 record values from
  50 claims (36 shared), 44 verified / 34 derived / 12 n/a, checks 10 pass / 0 fail / 10 skipped (the
  feeder/no-feeder `when` branches). All 90 values equal the main (migrated) M.2292 extraction. A per-record copy
  of a shared cell is rejected with "same claim … merge them".
- Caveat: the run was done by the same agent that built the feature (it knows the design). A cold check is the
  user's own test case: `/ai-extractor …` in a fresh session.
- Skill fixes from the run: build scripts per cell, not per record; cite the header copy on the value's page when
  a table continues; generated `migrate` ids are fine as they are.

Phase 3 as implemented:
- One review screen with two views (`state.mode`), sharing the PDF pane, markers, arrows, tooltip, menu and keys.
  Not split into separate files: both views go through `items(state)` / `itemById`, so the differences are just
  the bodies (`renderSourceBody`, `renderRecordBody`). Rows are keyed by claim id (source) or field id (record).
- Switching: toolbar tabs + `V`; the selection follows (value → its claim; claim → the current record if it uses
  it, else the first that does); a hidden target resets that view's filters; URL via `history.replaceState`
  (`#/s/…` / `#/r/…`), so the PDF never reloads; last view remembered in localStorage (default by source).
- Source view: claims sorted by first value box (page, top, left), page separators, `N records` and
  `⇄ read differently elsewhere` in the row meta, filters status / used by / review (claim row state = worse of
  the claim and all its uses). Only the selected claim shows its record list (✓/✗ per record, record name opens
  the record view, hover outlines the record's own sources). Arrows only for rows on screen or focused.
- Keys by source: `y` value correct, `n` value incorrect, `a` correct for every record listed. No keys for single
  uses (buttons, or the record view).
- Not done: the record-identity hint is wired (hover a record line) but M.2292 records have no `sources` yet
  (phase 4).

Phase 2 as implemented:
- Event `verdict` v2 with `target: { claim }` or `{ use: { record, field } }`; the endpoint also takes
  `{ events: [...] }` (all-or-nothing, max 500) so one action can record several verdicts.
- Fingerprints as in the Review model table. Use `location` = value word keys + the cited contexts' word keys
  (positions, not labels/quotes) + `reading` (the claim body without sources) only when the claim has divergent
  siblings.
- `attr.review = { state (combined), claim, use }`, `claim.review`, `summary.review` = combined counts plus
  `claims` and `uses`.
- Record view: `y` posts the claim and/or use verdicts that aren't already confirmed. Undo clears the use (and
  the claim when no other record uses it). `n` = value incorrect (label shows "all N records" when shared),
  `r` = wrong for this record. One combined badge per row; the tooltip has two lines only when the states differ.
- Snapshots/diffs for outdated items: not done (optional; revisit if re-review after regeneration is painful).

Phase 1 as implemented (deviations from the text below):
- `review.json` (v4) keeps full per-record `attributes` (value, status, sources… copied from the claim, plus
  `claim` and `sharedWith`), so the viewer, export and server needed almost no change. Top-level `contexts` and
  `claims` (with `usedBy`, `divergentWith`) are added. Slim the attributes down in phase 3 if size matters.
- `summary` top-level counts are still per attribute; `summary.claims` has `total`, `shared`, `divergent` and
  per-status counts.
- (Superseded by phase 2.) Verdicts were still per attribute (`target: { record, attribute }`). The attribute fingerprint now covers the
  claim (without its id), the contexts it cites, the field and the record (incl. `sources`). The 8 old M.2292
  verdicts therefore show as `outdated`. Phase 2 replaces this with claim + use verdicts.
- Unused claims/contexts are `review.warnings` (printed by `validate`). A context referenced only as another
  context's `in` counts as used.
- Export JSON gained `records[].claims` (and the export schema); CSV unchanged.
- M.2292: `build-extraction.mjs` still builds per attribute and calls `migrateExtraction` at the end (phase 4
  replaces this with named contexts/claims). Result: 319 claims (176 shared, 2 divergent), 102 contexts; CSV
  export byte-identical to before; checks 132 pass / 0 fail / 60 skipped as before. The divergence rule found
  the Table 2 BS-height case (NOTE 1 applies to macro rural only); the urban/suburban claim now has a note.

## Why

Today the unit of extraction *and* of review is the attribute (record × field). In M.2292 that is
16 × 44 = 704 things to review, but the PDF only contains far fewer distinct facts:

| M.2292 (measured 2026-11-02)                                         | count |
|----------------------------------------------------------------------|-------|
| attributes                                                           | 704   |
| distinct claims = (field, value words, value, note, status, derived) | 319   |
| … used by 1 record / 2 / 3–8 / 10–16                                 | 143 / 150 / 11 / 15 |
| distinct value spans                                                 | 181   |
| distinct context citations (row/column headers, notes, definitions)  | 102   |
| spans where records disagree on value or note for the same field     | 1 (BS height NOTE 1) |

Reviewing a shared value once and seeing every record that depends on it is cheaper, and it makes
inconsistencies (the same cell read two ways) visible instead of hidden 16 rows apart.

## Core idea

Turn `record → attribute → sources` into a graph with three node kinds:

```
contexts  (cited labels: table title, row header, column header, footnote)   — cited once
   ↑ referenced by
claims    (one value for one field, read from cited words, with its interpretation)   — reviewed
   ↑ referenced by
records   (a map field → claim; records may cite contexts for their own identity)
```

- **Two things get reviewed, separately** (decided 2026-11-02): the **claim** ("this value is correctly read
  and interpreted from these words, for this field", once, however many records use it) and each **use**
  ("record r takes claim c for field f"). A claim can be right and still be assigned to some wrong records.
- **An attribute (record, field) no longer exists in the file.** It is derived: `records[r].values[f]` →
  claim. Its review state combines its claim's state and its use's state (see Review model).
- **"Review by table" and "review overlaps" are two views over this graph**: claims grouped by their
  shared contexts (table → rows × columns), and claims used by more than one record.

## Data model (`extraction.json`, format version 2)

```jsonc
{
  "format": 2,
  "title": "…", "prompt": "…", "createdAt": "…", "createdBy": "…", "notes": "…",
  "fields": [ /* unchanged: { id, name, description?, unit?, schema } */ ],
  "checks": [ /* unchanged */ ],

  "contexts": [
    { "id": "t3",            "words": "p12:1-9",  "quote": "TABLE 3 Deployment-related parameters for bands between 1 and 3 GHz", "kind": "table" },
    { "id": "t3.col.rural",  "words": ["p12:13", "p12:19"], "quote": "Macro rural", "kind": "column", "in": "t3" },
    { "id": "t3.row.height", "words": "p12:40-42", "quote": "Antenna height", "kind": "row", "in": "t3" }
  ],

  "claims": [
    {
      "id": "t3.height.rural",
      "field": "antenna_height",
      "value": 30,
      "sources": [
        { "role": "value", "words": "p12:44-45", "quote": "30 m" },
        { "context": "t3.row.height" },
        { "context": "t3.col.rural" }
      ]
      // + note?, derived?, status? ("not_found" | "not_applicable") exactly as attributes today
    }
  ],

  "records": [
    {
      "id": "1_2ghz-macro-rural", "group": "1–2 GHz (Table 3)", "label": "Macro rural",
      "sources": [ { "context": "t3.col.rural" }, { "role": "context", "words": "p12:3-7", "quote": "1 and 3 GHz", "label": "band" } ],
      "values": { "antenna_height": "t3.height.rural", "…": "…" }
    }
  ]
}
```

Rules (all enforced by `validate`):

1. `values` must map **every** declared field to an existing claim whose `field` matches the key.
   Replaces "every record gives every field".
2. **Claims must be shared when they can be.** Two claims with the same `field`, the same value words
   (as a set) and the same value/note/status/derived are a structural error: "merge `a` and `b`".
   This makes deduplication canonical, so the review reduction doesn't depend on the agent's diligence.
3. **Divergence is explicit.** Two claims with the same field and value words but a different value or
   note are allowed, but each must have a `note` and both get a `divergent` marker in the review
   (shown together in the viewer). That's the BS-height case.
4. A claim nobody uses is a warning (dead data), not an error.
5. `sources` entries are either inline citations (as today) or `{ "context": "<id>" }` (optionally with
   `label` to override). A context is resolved and quote-checked once. `role: "value"` can't be a context
   ref: values are always cited inline on the claim.
6. Contexts: `{ id, words, quote, kind?, label?, in? }`. `kind` is free text, but `table` / `row` / `column`
   drive the table view; `in` points at a parent context (row/column → table). Unknown `in` = error, cycles = error.
7. Record `sources` (optional, context role only) say what the record *is* (its column, band, scenario).
   Displayed (highlighted next to the claim's sources) when reviewing a use, so the reviewer sees both
   "what this record is" and "where the value came from" at once. No verdict of their own: record identity
   is judged inside each use verdict.

Claim and context ids are agent-chosen, stable, readable (`t3.height.rural`). Records keep their ids.

(An automatic "suspicious link" hint, comparing the record's column context with the claim's, was considered
and dropped on 2026-11-02: it relies on structure the agent declares itself, so it can't catch the agent's
own mistakes. Use verdicts cover the same ground.)

## Review model

Two verdict targets, one event type (`verdict` v2), both written only by the viewer server:

| target | question the reviewer answers | fingerprint (sha256 of canonical JSON) |
|---|---|---|
| `{ claim: "<id>" }` | Is this value correctly read and interpreted from these words, for this field? | `{ v: 2, kind: "claim", document sha256, field declaration (raw), claim without its id, the contexts it references (raw) }`. Does **not** include who uses it. |
| `{ use: { record, field } }` | Should this record take this claim for this field? | `{ v: 2, kind: "use", document sha256, record { id, group, label, description, sources (contexts resolved) }, field id, the claim's *location*: value words + contexts (not its value or note) }` |

- A use's fingerprint holds where the claim's value comes from, not how it was read. Fixing a misread value
  (30 → 35, same cell) sends the claim back for review but keeps its 16 confirmed uses. Pointing a record at
  a different cell sends that use back.
- Adding a record that uses an already confirmed claim creates one new unreviewed *use*. The claim stays
  confirmed.
- **Derived attribute state** (record, field): `rejected` if the claim or the use is rejected, else
  `outdated` if either is outdated, else `unreviewed` if either is unreviewed, else `confirmed`.
  Export `--only confirmed` and the record chips use this.
- **Verdicts match by fingerprint, not by id.** The fingerprint already pins the content, so a claim
  the agent renames without changing it keeps its verdict. `target` is kept for history and display.
  Fold: a target's state = latest verdict on its current fingerprint; `outdated` if an earlier event on the
  same target id had another fingerprint.
- **"What changed" for outdated targets (phase 2, optional).** When it records a verdict, the server stores
  the fingerprinted payload in `<slug>/snapshots/<fingerprint>.json`. It's content-addressed, written by the
  server only, and isn't a verdict. The viewer diffs it with the current payload ("value 30 → 35",
  "now cites column *Macro suburban*").
- `server.js`: unchanged endpoint; `EVENT_TYPES.verdict` changes its `accept` / `fold`.
- **Old v1 events** (`target: { record, attribute }`) can't match, because the fingerprint scheme changed.
  They show as *legacy history* on the matching use ("previously confirmed by X on …, before shared claims")
  while the state stays `unreviewed`. No tool rewrites `audit.jsonl` (human-only rule). The M.2292 log has
  8 events.

### Where each verdict is given

- **By-source view** (default): the selected claim has ✓/✗ for the claim itself, and under it the list of
  records using it, each with its own ✓/✗ for the use. "Confirm all uses" is a bulk action, but each use is
  its own event, so you can confirm 14 and reject 2. When a use is selected, the PDF highlights the record's
  own sources (its column header, band) next to the claim's value, so the binding can be checked there.
- **By-record view**: ✓ on an attribute records both verdicts (claim correct and this use correct), because
  "this value is right for this record" asserts both. ✗ opens the comment form with a choice: *value is wrong*
  (rejects the claim and flags it for all N records) or *wrong for this record* (rejects the use only).
  Both choices are menu items with their own keys, so the shortcuts are discoverable as usual.
- Already-confirmed parts aren't asked again: in the record view, if the claim is already confirmed, ✓ only
  records the use, and the row says "value confirmed by X; confirm it applies here".

## Statuses and checks

- Status (`verified` / `derived` / `flagged` / `not_found` / `not_applicable`) is computed **per claim**,
  exactly as `reviewAttribute` does today (extract that function, it barely changes).
- Checks stay per record and see per-record values (resolved through `values`). A failing check flags the
  **claims** whose values it used, with the issue naming the record:
  `Check eirp_budget_10 fails in record 1_2ghz-macro-rural: …`. One wrong cell feeding 16 records fails
  in 16 records and shows as one flagged claim with 16 reasons, which is the signal we want.
- `summary` counts claims and derived attributes separately (`summary.claims.verified`, …,
  `summary.attributes.*`), plus `summary.review` per claim.

## `review.json` (REVIEW_VERSION 4)

```jsonc
{
  "contexts": [{ "id", "kind", "label", "in", "quote", "text", "status", "rects" }],
  "claims": [{ "id", "field", "value", "unit", "note", "derived", "status", "issues", "sources",
               "usedBy": ["record ids"], "divergentWith": ["claim ids"], "fingerprint", "review" }],
  "records": [{ "id", "label", "group", "description", "sources",
                "attributes": [{ "id": "<field>", "claim": "<claim id>", "fingerprint", "review", "state" }],
                "checks": [...] }],
  …everything else as today
}
```

Records keep an `attributes` array (one entry per use: field → claim, the use fingerprint and verdict, and the combined state) so the record view and export stay
simple. Values, sources, status are looked up on the claim (no duplication in review.json).

## Viewer

Three modes on the review screen, sharing the PDF pane, markers, arrows, hover notes and the ⋯ menu:

1. **By source (new default).** Claims ordered by their first value word (page, then y, then x).
   Claims citing the same value span are grouped (one cell → `power_5/10/20`, or a divergent pair). Each row:
   field name, value + unit, status, review badge, and the records using it as chips (each chip shows its use state).
   ✓/✗ (`y`/`n`) act on the claim; uses are reviewed in the list under the selected claim (see Review model).
   Filters: status, claim review state, "has unreviewed/rejected uses", "shared (used by > 1)", "divergent".
2. **By table** (dropped, see Phases). For each `table` context: a grid with its `row` contexts as rows and `column` contexts
   as columns, each cell showing the claim(s) citing that row+column (status colour, value). A claim spanning
   several columns (merged cell) spans those cells. Clicking a cell selects the claim (highlight + arrow);
   clicking a column header highlights every record that cites that column context and every claim they use
   *outside* it. That is how you review "all parameters from this table are sourced correctly" in one place.
   Claims without table contexts (text paragraphs, document-wide values) are listed below the grids.
3. **By record (today's view).** Each attribute row shows its claim and its combined state; ✓/✗ work as
   described in Review model (✓ = claim + use, ✗ = "value wrong" or "wrong for this record").

Actions stay in `viewer/actions.js`; `attr` in the action API becomes a *claim* (`attr.recordId` →
`claim.usedBy`). The action registry keeps working, only the target type changes.

## Export

Unchanged output shape (record rows with typed values; that's what simulations consume), plus:
- `records[].claims: { field: claimId }` in JSON so downstream tools can trace back.
- `--only confirmed` (Roadmap item) becomes easy and meaningful: value = null unless its claim is confirmed.
- CSV and `--format schema`: unchanged columns; schema gains the `claims` map.

## Migration

- `ai-extractor migrate <slug>` (and `migrateExtraction(v1) → v2` in the library, pure, tested): deterministic
  conversion of a format-1 `extraction.json`:
  1. Contexts: dedupe all `role: "context"` sources by (words set, quote, label) → contexts with generated
     ids (`ctx-<page>-<firstword>`); `kind` inferred from `label` (`row*` → row, `column*` → column,
     `table title` → table), otherwise left as label only. No `in` (unknown without reading the page).
  2. Claims: group attributes by (field, value words set, value, note, status, derived); merged claim's
     contexts = union of the group's contexts. Id = `<field>.<first record id>` (readable, unique).
  3. Records: `values` map; no record `sources` (the agent can add them later).
  Writes `extraction.json` (keeps a `extraction.v1.json` backup), never touches `audit.jsonl`.
- After migrating, the agent should pass over the result with the skill: name contexts and claims properly,
  add `in` / record sources so the table view works and uses show the record identity. For M.2292 that's done in
  `build-extraction.mjs` (rewrite it to emit v2 directly: the `table1..table4` builders already think in
  table cells, which map 1:1 to claims).
- `validate` on a format-1 file: structural error "run `ai-extractor migrate <slug>`". One format only,
  no dual code paths.

## Skill changes (`skills/ai-extractor/SKILL.md`)

- New step order: plan records + fields → **declare contexts** (each table, its row and column headers,
  notes) → **write claims** (one per cell / fact per field) → **map records** to claims.
- "If two records take a field from the same words with the same reading, they must share one claim.
  If they read the same words differently, write two claims, each with a note saying why (they will be
  shown side by side)."
- "Cite the record's own identity (its column header, band) in `record.sources`."
- Human-only review section: verdicts are per claim; changing a claim *or who uses it* sends it back for
  review. Hand-over lists changed claims, not attributes.
- `validate` prints rejected claims with their users.

## Code changes (by file)

| file | change |
|---|---|
| `schema/extraction.schema.json` | format 2: `contexts`, `claims`, `records[].values`, `records[].sources` |
| `src/validate.js` | resolve contexts once; `reviewClaim` (ex-`reviewAttribute`); dedupe + divergence rules; build `usedBy` and per-use entries; resolve per-record values for checks; summaries |
| `src/checks.js` | `runChecks` takes per-record resolved values; failing check returns the claim ids to flag |
| `src/audit.js` | `claimFingerprint` + `useFingerprint`; `verdict` v2 with claim/use targets, accept/fold by fingerprint, combined attribute state; legacy-history fold for v1 events; snapshots write on accept |
| `src/server.js` | serve `snapshots/<fp>.json` read-only for diffs; write snapshot with the event |
| `src/migrate.js` (new), `bin/` | `migrate` command |
| `src/export.js` | resolve values through claims; `claims` map; `--only confirmed` |
| `viewer/review.js` | split into `views/source.js`, `views/table.js`, `views/record.js` + shared selection/markers (it's 831 lines already) |
| `viewer/actions.js` | targets = claim or use; record view: ✓ = both, ✗ = "value wrong" / "wrong for this record" |
| `test/*` | fixtures in v2; tests for dedupe error, divergence, fingerprints (value fix → claim outdated, uses kept; repointed record → that use outdated; new record → only a new use; rename → kept), record-view ✓ = two events, legacy events, migrate round-trip (v1 → v2 gives same per-record values/statuses as before) |

## Phases

1. **Model + validate + migrate** (no viewer change beyond adapting the record view to the new review.json).
   Acceptance: M.2292 migrated, `validate` passes, per-record values and statuses equal to before migration
   (test compares exports), ~319 claims.
2. **Claim and use verdicts + fingerprints** (snapshots/diffs optional), record view gives both.
3. **By-source view** (default), with use lists, filters, divergent/shared markers.
4. ~~**By-table view**~~ **Dropped (2026-11-02, user decision).** The by-source view already lists values in page
   order (a table's values are adjacent) and highlights each value's row/column headers, so a grid would repeat it.
   Renaming the generated M.2292 ids and adding record identity sources were only needed for that view.
5. Skill + README + CLAUDE.md notes, then regenerate M.2292 from the skill's instructions on a fresh run
   to check an agent actually produces shared claims without the migrate tool.

## Decisions (2026-11-02)

1. Claim and use are **separate verdicts**. A claim can be right while some of its uses are wrong. The record
   view gives both in one action because there they're one question.
2. **No separate verdict on record identity.** `record.sources` are shown while you review a use.
3. **Default view: by source.**
4. **No automatic "suspicious link" hint** (see Review model).
