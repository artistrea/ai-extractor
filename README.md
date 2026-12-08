# ai-extractor

This project is meant to solve 1 thing, and 1 thing only.

When sourcing structured data from documents (pdf only, at least for now),
it must be easy to audit and verify whether the data is correctly sourced.

## Install

The CLI and the viewer run on Node or in Docker. Pick one; both read the same `extractions/` folder.

### Node

Needs Node ≥ 20 (`nvm install 26 && nvm use`). Run `npm install` in this repo, then `node main.js`
starts the viewer. In another project, `npm i -D /path/to/ai-extractor` (or a git URL) gives you
`npx ai-extractor …`.

### Docker

You don't need Node for this. The image holds the CLI and the viewer but no extraction data, so mount your
`extractions/` folder. The PDFs and `audit.jsonl` live there, and the viewer writes verdicts there.

```bash
AI_EXTRACTOR_REVIEWER="Your Name" HOST_UID=$(id -u) HOST_GID=$(id -g) docker compose up --build
# → http://localhost:4317/
```

Without compose:

```bash
docker build -t ai-extractor .
docker run --rm -p 127.0.0.1:4317:4317 -v "$PWD/extractions:/extractions" \
  -e AI_EXTRACTOR_REVIEWER="Your Name" --user "$(id -u):$(id -g)" ai-extractor
docker run --rm -v "$PWD/extractions:/extractions" ai-extractor list   # any CLI command
```

Every verdict is stamped with `AI_EXTRACTOR_REVIEWER`. The container has no git name to fall back on, so
without it verdicts would be signed by the container user, and compose refuses to start. Keep the port on
`127.0.0.1`. The viewer only saves verdicts when the browser reaches it as `localhost` or an IP address
(a guard against DNS rebinding).

### Claude Code skill

The skill uses the Node CLI, or the Docker image when Node isn't available. Link it into your personal
skills so `/ai-extractor` works in every project:

```bash
ln -s "$(pwd)/skills/ai-extractor" ~/.claude/skills/ai-extractor
```

Or install it as a plugin (`.claude-plugin/` is included):

```
/plugin marketplace add /path/to/ai-extractor
/plugin install ai-extractor@ai-extractor
```

## Use

In any project, ask Claude:

```
/ai-extractor From ITU-R M.2292 I want you to get data for IMT BS non AAS equipment for each frequency. …
```

Then review:

```bash
npx ai-extractor serve            # or: node /path/to/ai-extractor/bin/ai-extractor.js serve
# in this repo: node main.js
```

With Docker, use the `docker compose` or `docker run` command from [Install](#docker).

### CLI

| Command | What it does |
|---|---|
| `prepare <pdf-or-url> [--slug s] [--title t] [--force]` | Copy the PDF into `extractions/<slug>/` and index every word |
| `find <slug> <text> [--page n]` | Print citable refs (`p12:56-57`) for text |
| `validate <slug> [--json]` | Check `extraction.json`, write `review.json`; exit 1 on problems. Also lists attributes a human marked incorrect |
| `export <slug> [--format json\|csv\|schema\|html] [--out f]` | Typed values per record (flagged values → `null`), the JSON Schema of that export, or a frozen HTML copy of the review |
| `list` | Extractions and their summaries |
| `serve [--port 4317] [--no-open] [--reviewer name] [--read-only]` | Review viewer; people mark attributes correct/incorrect there |

All commands accept `--dir <path>` (default `$AI_EXTRACTOR_DIR` or `./extractions`).

### Viewer

- **List:** one item per extraction.
- **Two views**, switched with the **By source / By record** tabs in the toolbar or `V`. Switching keeps your
  place (a selected value opens its claim and back), and the URL follows (`#/s/<slug>/<claim>`,
  `#/r/<slug>/<record>/<field>`). The viewer remembers the last view you used; it starts with **by source**.
  - **By source:** every value once, in page order (with page separators), whichever records use it. Filter by
    status, *used by* (one record / several) and review state. Select a value to list the
    records using it, each with ✓/✗ (does the value apply to this record?); click a record name to open it in
    the record view. Keys: `Y` value is correct, `N` value is incorrect (all records using it), `A` correct for
    every record listed (the fast path).
  - **By record:** one record at a time. The record picker at the top (‹ *group · record* ▾ ›) opens the list of
    every record, grouped (e.g. frequency band → deployment), with how many attributes each still needs
    reviewed. `[` / `]` go to the previous / next record.
- **Markers and arrows:** each cited value has a light gray marker (yellow for the hovered or selected value, so it never looks like context) with a number tag matching its row. Arrows
  run from every on-screen marker to its attribute. Row/column/footnote context is outlined for the
  hovered or selected attribute.
- **Hover** a row or a marker to see the value, status, **note / logic**, and every quoted source. A
  marker shared by several attributes lists all of them. From the keyboard, `D` (also in the **⋯** menu) shows
  the same popup for the selected row, pinned next to its marker in the PDF. It follows the selection
  (↑/↓), hovering other rows or markers doesn't replace it, and `D` or `Esc` closes it.
- **Legend:** what the marker styles mean is an overlay at the bottom left of the PDF.
- **Layout:** text size follows the window (16px at 1600px wide, 13–20px), and **A− / A+** in the toolbar
  adjust the interface text on top of that (the PDF keeps its own zoom). Drag the divider (the ⋮ grip) between the PDF and
  the data to resize them, and double-click it to reset. Both are remembered by the browser.
- **Progress:** the header shows how many rows are reviewed (by record: this record, with every record in
  the hover text). `U` jumps to the next row that still needs review (unreviewed or changed) among the rows
  the filters show, continuing into the following records in the record view.
- **Badges:** the validator's status is a solid pill (`literal` is teal); a human verdict is an outlined badge
  with an icon (✓ confirmed is green).
- **Click** a row to scroll the PDF to its source, or click a marker to jump to its row. Use ↑/↓ to step
  through rows and +/−/0 to zoom.
- **Actions:** each row has a **⋯** menu (or press `M` on the selected row) listing every action with its
  shortcut. By record: *Mark correct* `Y` (confirms the value and that it applies to this record), *Value is incorrect…* `N`
  (rejects the claim, so for every record using it; the label says how many), *Wrong for this record…* `R`
  (rejects only this record's use). Shortcuts also work directly on the selected row, and all of them are listed
  in the shortcut line under the filters, which `?` (or the **? shortcuts** button) shows or hides. The two "incorrect" actions ask for an optional comment, which the agent sees in `validate`.
  *Value is incorrect* also takes the **correct value** (optional), typed for the field: `46`, `46 dBm`, `3–5`,
  `≥ 3`, `yes`, `-45, 45`, an enum value, `n.a.` (not applicable), or JSON. The form previews how it reads it,
  and the server checks it against the field's schema. The tooltip and `validate` show it.
  Choosing the active verdict again undoes it. The tooltip shows the value's and this record's review separately
  when they differ. The row shows the review state as a badge. Filter by **Status** and **Review**
  (`unreviewed`, `changed`, `incorrect`, `confirmed`). **needs review** shows unreviewed + changed, and
  alt-click a filter to show only that value. With a filter on, marking a row moves the selection to the
  next one, so ↓/`y`/`n` (or `U`/`y`/`n`) is a fast review loop. The list page shows progress per extraction.

### Typed export

```bash
npx ai-extractor export itu-r-m2292-imt-bs-non-aas > bs.json          # or --format csv
npx ai-extractor export itu-r-m2292-imt-bs-non-aas --format schema > bs.schema.json
```

```jsonc
{
  "fields": [{ "id": "cell_radius_range", "name": "Cell radius range", "unit": "km",
               "schema": { "$ref": "ai-extractor:range", "properties": { "min": { "minimum": 0 } } } }, …],
  "records": [{
    "id": "1_2ghz-suburban", "group": "1–2 GHz (Table 3)", "label": "Macro suburban",
    "values": {
      "antenna_height": 30,
      "cell_radius_range": { "min": 0.5, "max": 3 },
      "polarization_slant": [-45, 45],
      "pattern_params": { "ka": 0.7, "kp": 0.7, "kh": 0.7, "kv": 0.3 },
      "aclr": { "publisher": "3GPP", "document": "TS 36.104", "version": "11.2.0", "section": "6.6.2" },
      "downtilt": null, …
    },
    "status": { "antenna_height": "literal", "downtilt": "not_applicable", … }
  }]
}
```

In the CSV, units go in the headers (`antenna_height [m]`), and ranges and objects are split into
sub-columns (`cell_radius_range.min [km]`, `pattern_params.ka`).

`--format schema` describes the JSON export as a standalone JSON Schema: the shared definitions are inlined
and each value is nullable. Use it to generate types, for example
`uvx datamodel-code-generator --input bs.schema.json --input-file-type jsonschema` for pydantic models.
`unit` is an annotation keyword, so a strict validator needs it registered (Ajv: `addKeyword("unit")`).
The viewer has JSON/CSV/Schema buttons too.

### Target documents (a program's input file)

When the data feeds a program whose input has a JSON Schema (a simulator's parameter file, say), an extraction can
fill that schema directly instead of declaring its own fields. Copy the schema into the extraction folder and
type the records with its object types:

```jsonc
{
  "targets": [{ "id": "sharc", "schema": "targets/ngso2gso_params.schema.json" }],
  "claims": [{ "id": "8a.incl", "field": "orbit.inclination_deg", "value": 53, "sources": [/* … */] }, /* … */],
  "records": [
    { "id": "sys", "label": "System", "type": "sharc#/$defs/ngso_system",
      "values": { "label": "…", "n_co_channel": "…" }, "children": { "orbits": ["shell-a"] } },
    { "id": "shell-a", "label": "Shell A", "type": "sharc#/$defs/orbit", "values": { "inclination_deg": "8a.incl" } }
  ],
  "outputs": [{ "id": "ngso", "record": "sys" }]
}
```

- A record's fields are its type's non-object properties, with the target's own schema and description. Claims
  name them `<type>.<property>`. Object properties are child records, so records form trees, and `outputs` name
  the roots.
- The target's `required` decides what a record must give. `not_found` / `not_applicable` values are left out of
  the output. `null` is a real value where the target allows it (with a note). Checks take `"for": "<type>"`.
- `validate` builds every output and checks it against its type (`OUTPUT` lines when the document doesn't give a
  complete object). The viewer opens in a **YAML** view: the output as the program reads it, with each value line
  marked, linked to its source and reviewable like any other row. `export --format yaml` writes it.
- One PDF fills only the parts it describes. The whole input file is put together by `assemble`, from a file a
  person writes, which holds the run settings no document gives:

```yaml
# usasat.assemble.yaml
target: https://sharc.local/schemas/ngso2gso_params.schema.json   # the target's $id
document:
  ngso2gso:
    version: 2
    scenario_name: usasat
    seed: 125
    ngso_systems:
      - $from: usasat-ngso-8                     # an extraction's output
        output: ngso
        set:                                     # values no document gives, from a person
          - { path: /orbits/0/phasing_deg, value: 71.09, note: "Provided by the user (ITU filing)." }
    gso_links: [ … ]
```

`set` fills only places the output leaves out (JSON Pointer into the output); it never overrides an extracted
value. Its `note` is required and is written as a comment above the value in the built file.

```sh
npx ai-extractor assemble usasat.assemble.yaml --out usasat.yaml   # --allow-unreviewed for a draft
```

`assemble` validates the result against the target schema and adds a provenance comment above every block it
fills. It refuses flagged, incorrect and changed-since-review values and invalid outputs, and also values nobody
has confirmed yet, unless `--allow-unreviewed` is passed (the file then says so in its header).

### Frozen HTML review

```sh
npx ai-extractor export itu-r-m2292-imt-bs-non-aas --format html --out bs-review.html
```

Writes one self-contained, read-only file (viewer, review states at export time, the PDF, and the
JSON/CSV/Schema exports) that opens from disk in a browser with no server, so you can archive a review or
send it to someone. The viewer's HTML button downloads the same file. The PDF is always embedded (base64),
so the file is about 1.33× the PDF plus ~1 MB. The toolbar shows "frozen <date>"; its tooltip gives who
exported it and the PDF's SHA-256. Marking is disabled. pdf.js' optional assets (CMaps, standard fonts,
WASM decoders) are not included, so PDFs that need them fall back to system fonts and JS decoders.

### Files per extraction

```
extractions/<slug>/
  source.pdf        the cited document (sha256 recorded; not for git)
  words.json        word index with boxes (prepare)
  text/page-NNN.txt AI-readable pages with word IDs (prepare)
  extraction.json   AI output: contexts, claims (values + citations), records → claims (schema/extraction.schema.json)
  targets/          copies of target JSON Schemas (extractions with "targets")
  review.json       resolved boxes + statuses (validate; the viewer recomputes it on every load)
  audit.jsonl       human review log, append-only, written only by the viewer (keep it; commit it if you commit extractions)
```

### Library

```js
import { prepare, validateExtraction, findText, startServer, exportData, exportCsv, readAudit } from 'ai-extractor';
```

The library can read the review log (`readAudit`, `applyAudit`, `claimFingerprint`, `useFingerprint`) but has no
function that writes verdicts.

## How it works

```
PDF ──prepare──▶ words.json + text/page-NNN.txt      every word gets an ID and an exact box
                        │
                AI reads the pages, writes extraction.json citing word IDs (never coordinates)
                        │
            ──validate──▶ review.json                IDs → boxes, quotes checked, value checked
                        │
             ──serve───▶ viewer                      PDF left, data right, yellow markers, arrows
```

- **Anchors are positions, not text search.** Each value cites word IDs. The IDs resolve to boxes in
  PDF page coordinates, so identical text in a table ("46 46 46") is never ambiguous, and the boxes
  don't depend on any renderer.
- **The AI is checked, not trusted.** Each citation carries the quote the AI claims it read. The
  validator compares it with the real words and checks that the value appears in them. A value that
  needed judgement must carry a `note`, which is shown on hover, and is marked `interpreted` (or
  `computed`, for a declared formula or unit conversion) for human review.
- **Shared claims, not repeated values.** `extraction.json` holds *contexts* (table titles,
  row/column headers, notes, each cited once), *claims* (one value for one field, with its citations), and
  *records* that map every field to a claim. When several records take a value from the same cell, they
  point at the same claim. That's enforced: two claims with the same field, words and value are an error
  (even with different notes), and two claims taking *different* values from the same words both need a note.
  In M.2292, 704 record values come from 318 claims.
  Review by source/claim is planned in `docs/plans/2026-11-02-shared-claims.md`.
- **Values are typed data, not strings.** Each field is declared once with a unit and a
  [JSON Schema](https://json-schema.org/) (draft 2020-12, validated with Ajv) for its value. Shared
  definitions `ai-extractor:range`, `ai-extractor:integer-range` and `ai-extractor:reference` live in
  `schema/defs.schema.json`. Every record must match that schema, so the export can go
  straight into a simulation with no extra parsing pass. `"n.a."` cells become `null` with status
  `not_applicable`.
- **Cross-field checks.** `extraction.json` can declare relations between values, e.g.
  `eirp_10 == max_power_10 + antenna_gain - feeder_loss` (tolerance 0.5). A small hand-written evaluator
  runs them per record (`src/expr.js`, no `eval`). A failing check flags every claim whose value it uses (in every
  record that shares that claim). This catches
  values read from the wrong cell even when their type is fine. The viewer lists the checks per record
  with the values filled in (`59 = 46 + 16 − 3 = 59`), and hovering one highlights the values involved.
- **Statuses:** `literal` · `interpreted` · `computed` · `flagged` · `not_found` · `not_applicable`; checks: `pass` · `fail` · `skipped`.
- **Human review is human-only.** In the viewer, a person reviews two things: each *claim* (is the value
  correctly read from those words, for this field?) and each *use* (does that value apply to this record?).
  A shared claim is reviewed once for every record that uses it, but a right value can still be wrong for
  some of its records, so uses are reviewed separately. Agents may write and rewrite `extraction.json`, but
  they never record verdicts. Review states: `unreviewed` · `outdated` (changed since it was reviewed) ·
  `rejected` · `confirmed`. A record's value is confirmed when both its claim and its use are.

## Human review

Verdicts are tied to fingerprints (sha256 of canonical JSON), and only count while the fingerprint still matches.
Otherwise the claim or use is `outdated`:

- **Claim fingerprint:** the claim as written (value, status, note, `interpreted` / `computed`, sources; not its id), the
  contexts it cites, its field declaration (name, unit, schema), and the PDF's sha256. It does not include which
  records use it, so a new record using a confirmed claim doesn't reopen the claim. It only adds an unreviewed use.
- **Use fingerprint:** the record (id, group, label, description, its own sources and their contexts), the field
  id, and *where* the claim's value comes from (value words and context words), not how it was read. Fixing a
  misread value (same cell) reopens the claim but keeps the confirmed uses. Pointing a record at another cell
  reopens that use. When two claims read the same words differently, which reading the record takes is part
  of the use.
- Verdicts are matched by fingerprint, so an agent renaming a claim without changing it keeps its verdicts.
- **What changed.** Each verdict (except `cleared`) also stores `reviewed`, a snapshot of what was judged (the
  fingerprint's input, plus the claim's status and the use's value). The server takes it from its own copy of
  the extraction, never from the request. When a claim or use is `outdated`, the review lists the differences
  between that snapshot and the current version: value, status, note, declared flags, citations, contexts,
  field declaration, or for a use the record, value words and context words (`review.changes`, from
  `src/changes.js`). The viewer's tooltip shows them as before → after. Verdicts recorded before this existed
  are still `outdated`, with `changes: null` ("no details").

Verdicts are appended to `extractions/<slug>/audit.jsonl`, one JSON event per line, and are never
rewritten:

```json
{"v":2,"id":"…","type":"verdict","at":"2026-11-02T18:00:00.000Z","by":"Artur","target":{"claim":"t3.height.suburban"},"fingerprint":"9f2c…","verdict":"correct"}
{"v":2,"id":"…","type":"verdict","at":"2026-11-02T18:00:05.000Z","by":"Artur","target":{"use":{"record":"2_3ghz-suburban","field":"antenna_height"}},"fingerprint":"41ab…","verdict":"incorrect","comment":"This is the 1–2 GHz figure"}
```

- `verdict` is `correct`, `incorrect` or `cleared` (undo). The latest event for the current fingerprint wins.
- A `correction` event holds the correct value a reviewer entered for a claim, in the same batch as the
  `incorrect` verdict: `{"type":"correction","target":{"claim":"…"},"fingerprint":"…","set":{"value":25}}`
  (`"set":{"value":null,"status":"not_applicable"}` for "not applicable", `"set":null` to withdraw it, which
  the viewer does when the verdict is undone or replaced). The value must match the field's schema. It shows
  as `review.correction` while the claim is unchanged. The agent still edits `extraction.json` itself and cites
  the words, and once the claim changes the old correction stops showing.
- The only way to write events is the viewer (`POST /api/reviews/<slug>/events`, one event or
  `{ "events": [...] }` recorded all-or-nothing). The server stamps `id`/`at`/`by`, and it rejects a verdict
  whose fingerprint no longer matches the file on disk (HTTP 409).
  So you can't confirm a value that changed after you loaded the page. There is no CLI or library
  command that writes verdicts, and the skill forbids agents from editing `audit.jsonl`. This is a policy,
  not cryptography: anyone with write access to the folder can still edit the file.
- Events from before shared claims (`target: { record, attribute }`) are shown as history on the matching use
  but no longer count.
- The reviewer name is `serve --reviewer <name>`, else `$AI_EXTRACTOR_REVIEWER`, else `git config user.name`,
  else the OS user. `serve --read-only` disables writes, e.g. for sharing a viewer.
- Agents can *read* verdicts: `validate` lists rejected claims (with the records that use them) and rejected
  uses, with the reviewer's comment, so the agent can fix them. The fix changes the fingerprint, which sends
  it back for re-review.

## Roadmap

The long-term goal is a reusable tool that works across many projects and many documents. New capabilities
plug into two extension points, so they don't spread through the code:

1. **Audit events** (`src/audit.js`): each event type (`verdict` and `correction` today) registers how to validate a
   submitted event and how to fold the log into the review. A new kind of human action is a new entry,
   with no new file format and no new endpoint.
2. **Row actions** (`viewer/actions.js`): each action registers its menu items (name + shortcut), a
   state badge, tooltip lines and a filter dimension, for record rows (`items`, `badge`…) and claim rows
   (`claimItems`, `claimBadge`…), plus controls on a claim's record list (`useControls`). The review screen builds the ⋯ menu, the key bindings
   and the shortcut list from the same item declarations, so no shortcut is undocumented, and clashing keys
   are reported in the console.

Planned, not built yet:

- **Resolve a reference from another document.** Values like "see 3GPP TS 36.104 § 6.6.2" become a link to
  another extraction (possibly in another project), and the value is resolved there with its own citations.
- **Multi-user review.** Require N independent verdicts per attribute, possibly with reviewers not seeing
  each other's verdicts first, to reduce bias and single-reviewer errors. The event log already records `by`
  per verdict, so this only changes how verdicts fold into a state.
- **Ask an agent from the browser.** A per-attribute chat/request popup ("this is the wrong column") that
  becomes an event the agent picks up. The agent edits `extraction.json`, and the human re-reviews.
- **Editing in the viewer.** Corrections made by a human, recorded as events. The `correction` event
  (a value entered with *Value is incorrect*) is the start: editing would add more keys to its `set`.
- **Several PDFs in one extraction.** One extraction can cite more than one PDF, so citations, markers and
  the viewer need to know which document each word belongs to. When a value is a reference to another
  document that is also part of the extraction (see above), the reference field can hold a *resolved*
  reference: the value read from the other PDF, with its own citations, plus the reference that led there.
- **Reuse reviewed readings across extractions.** Extractions that cite the same PDF share the claims a
  human already confirmed (the value was read right from those words), so they aren't reviewed again. Only
  the claim side carries over. Whether a record should use that claim still gets reviewed in each extraction.
- **Document search (RAG).** Given what the user wants to extract, score which documents in a collection
  are likely to be useful, and automatically check each candidate to confirm whether it is.
- **Local low-cost model.** Use a small language model running locally for data extraction, for the RAG
  search above, and for traversing documents (and the documents they reference) to find the useful ones.
- **Caller-chosen locations.** Let the caller say where extraction files are written (`prepare`, `validate`)
  and where they are read from (`serve`, `export`, `list`…), separately and per call, from both the CLI and
  the library API. Today one root (`--dir` / `$AI_EXTRACTOR_DIR` / `./extractions`) does both.
- **Embeddable viewer.** Make the UI usable as a component in other projects, with well-defined component
  interfaces (data in, review events out) and TypeScript definitions for them.
- **Versioned extractions and chained migrations (from v1).** Every extraction has an explicit version
  field. Until the project has git tags or another explicit versioning scheme, its value is always `0`.
  After that, `migrate` reads it and applies the steps from that version to the current one.
- Typed export filtered by review state (e.g. only `confirmed` values), cross-record checks, a shared check
  library, and a pydantic export of checks.

## Development

```bash
npm test          # node:test; builds fixture PDFs with known word positions (incl. a rotated page)
node main.js      # viewer for ./extractions
```

Layout: `src/` (words, prepare, validate, schema (Ajv), types (schema readers), expr + checks, audit (review log), export, find, server), `bin/` (CLI), `viewer/` (no build step; `actions.js` = per-attribute actions;
pdf.js is served from `node_modules`), `skills/ai-extractor/SKILL.md`, `schema/`, `test/`.
