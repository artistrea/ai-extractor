# ai-extractor

This project is meant to solve 1 thing, and 1 thing only.

When sourcing structured data from documents (pdf only, at least for now),
it must be easy to audit and verify whether the data is correctly sourced by someone else.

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
  needed interpretation must carry a `note`, which is shown on hover, and is marked `derived` for
  human review.
- **Values are typed data, not strings.** Each field is declared once with a unit and a
  [JSON Schema](https://json-schema.org/) (draft 2020-12, validated with Ajv) for its value. Shared
  definitions `ai-extractor:range`, `ai-extractor:integer-range` and `ai-extractor:reference` live in
  `schema/defs.schema.json`. Every record must match that schema, so the export can go
  straight into a simulation with no extra parsing pass. `"n.a."` cells become `null` with status
  `not_applicable`.
- **Cross-field checks.** `extraction.json` can declare relations between values, e.g.
  `eirp_10 == max_power_10 + antenna_gain - feeder_loss` (tolerance 0.5). A small hand-written evaluator
  runs them per record (`src/expr.js`, no `eval`). A failing check flags every value it uses. This catches
  values read from the wrong cell even when their type is fine. The viewer lists the checks per record
  with the values filled in (`59 = 46 + 16 − 3 = 59`), and hovering one highlights the values involved.
- **Statuses:** `verified` · `derived` · `flagged` · `not_found` · `not_applicable`; checks: `pass` · `fail` · `skipped`.
- **Human review is human-only.** In the viewer, a person marks each attribute *correct* or *incorrect*.
  Agents may write and rewrite `extraction.json`, but they never record verdicts. A verdict is tied to
  a fingerprint of the attribute, so if the agent changes the attribute afterwards, the verdict no
  longer counts and the attribute goes back to *needs review*. Review states:
  `unreviewed` · `outdated` (changed since it was reviewed) · `rejected` · `confirmed`.

## Human review

Every attribute in `review.json` carries a `fingerprint`: the sha256 of the attribute as the agent wrote it
(value, status, note, `derived`, sources), plus its field declaration (name, unit, schema), its record's
id/group/label/description, and the PDF's sha256. A verdict stores the fingerprint the reviewer saw.
It only counts while the fingerprint still matches. Otherwise the attribute is `outdated`.

Verdicts are appended to `extractions/<slug>/audit.jsonl`, one JSON event per line, and are never
rewritten:

```json
{"v":1,"id":"…","type":"verdict","at":"2026-11-02T18:00:00.000Z","by":"Artur","target":{"record":"1_2ghz-suburban","attribute":"antenna_height"},"fingerprint":"9f2c…","verdict":"incorrect","comment":"This is the 2 GHz column"}
```

- `verdict` is `correct`, `incorrect` or `cleared` (undo). The latest event for the current fingerprint wins.
- The only way to write events is the viewer (`POST /api/reviews/<slug>/events`). The server stamps
  `id`/`at`/`by`, and it rejects a verdict whose fingerprint no longer matches the file on disk (HTTP 409).
  So you can't confirm a value that changed after you loaded the page. There is no CLI or library
  command that writes verdicts, and the skill forbids agents from editing `audit.jsonl`. This is a policy,
  not cryptography: anyone with write access to the folder can still edit the file.
- The reviewer name is `serve --reviewer <name>`, else `$AI_EXTRACTOR_REVIEWER`, else `git config user.name`,
  else the OS user. `serve --read-only` disables writes, e.g. for sharing a viewer.
- Agents can *read* verdicts: `validate` lists `incorrect` attributes with the reviewer's comment, so the
  agent can fix them. The fix changes the fingerprint, which sends the attribute back for re-review.

## Roadmap

The long-term goal is a reusable tool that works across many projects and many documents. New capabilities
plug into two extension points, so they don't spread through the code:

1. **Audit events** (`src/audit.js`): each event type (`verdict` today) registers how to validate a
   submitted event and how to fold the log into the review. A new kind of human action is a new entry,
   with no new file format and no new endpoint.
2. **Attribute actions** (`viewer/actions.js`): each action registers its menu items (name + shortcut), a
   state badge, tooltip lines and a filter dimension. The review screen builds the ⋯ menu, the key bindings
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
- **Editing in the viewer.** Corrections made by a human, recorded as events.
- Typed export filtered by review state (e.g. only `confirmed` values), cross-record checks, a shared check
  library, and a pydantic export of checks.

## Install

Requires Node ≥ 20 (`nvm install 26 && nvm use`), then `npm install` in this repo.

**As a Claude Code skill (recommended).** Link it into your personal skills so `/ai-extractor`
works in every project:

```bash
ln -s "$(pwd)/skills/ai-extractor" ~/.claude/skills/ai-extractor
```

Or install it as a plugin (`.claude-plugin/` is included):

```
/plugin marketplace add /path/to/ai-extractor
/plugin install ai-extractor@ai-extractor
```

**As a CLI/library in a project:** `npm i -D /path/to/ai-extractor` (or a git URL), then
`npx ai-extractor …`.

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

### CLI

| Command | What it does |
|---|---|
| `prepare <pdf-or-url> [--slug s] [--title t] [--force]` | Copy the PDF into `extractions/<slug>/` and index every word |
| `find <slug> <text> [--page n]` | Print citable refs (`p12:56-57`) for text |
| `validate <slug> [--json]` | Check `extraction.json`, write `review.json`; exit 1 on problems. Also lists attributes a human marked incorrect |
| `export <slug> [--format json\|csv\|schema] [--out f]` | Typed values per record (flagged values → `null`), or the JSON Schema of that export |
| `list` | Extractions and their summaries |
| `serve [--port 4317] [--no-open] [--reviewer name] [--read-only]` | Review viewer; people mark attributes correct/incorrect there |

All commands accept `--dir <path>` (default `$AI_EXTRACTOR_DIR` or `./extractions`).

### Viewer

- **List:** one item per extraction.
- **Review:** records are grouped as chips, e.g. frequency band → deployment.
- **Markers and arrows:** each cited value has a yellow marker with a number tag matching its row. Arrows
  run from every on-screen marker to its attribute. Row/column/footnote context is outlined for the
  hovered or selected attribute.
- **Hover** a row or a marker to see the value, status, **note / logic**, and every quoted source. A
  marker shared by several attributes lists all of them.
- **Click** a row to scroll the PDF to its source, or click a marker to jump to its row. Use ↑/↓ to step
  through attributes and +/−/0 to zoom. Deep links work: `#/r/<slug>/<record>/<attribute>`.
- **Actions:** each row has a **⋯** menu (or press `M` on the selected row) listing every action with its
  shortcut, e.g. *Mark correct* `Y` and *Mark incorrect…* `N`. Shortcuts also work directly on the selected row,
  and all of them are listed under the filters. *Mark incorrect…* asks for an optional comment, which the agent
  sees in `validate`. Choosing the active verdict again undoes it. The row shows the review state as a badge. Filter by **Status** and **Review**
  (`unreviewed`, `changed`, `incorrect`, `confirmed`). **needs review** shows unreviewed + changed, and
  alt-click a filter to show only that value. With a filter on, marking a row moves the selection to the
  next one, so ↓/`y`/`n` is a fast review loop. Record chips show how many attributes still need review, and
  the list page shows progress per extraction.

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
    "status": { "antenna_height": "verified", "downtilt": "not_applicable", … }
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

### Files per extraction

```
extractions/<slug>/
  source.pdf        the cited document (sha256 recorded; not for git)
  words.json        word index with boxes (prepare)
  text/page-NNN.txt AI-readable pages with word IDs (prepare)
  extraction.json   AI output: values + citations (schema/extraction.schema.json)
  review.json       resolved boxes + statuses (validate; the viewer recomputes it on every load)
  audit.jsonl       human review log, append-only, written only by the viewer (keep it; commit it if you commit extractions)
```

### Library

```js
import { prepare, validateExtraction, findText, startServer, exportData, exportCsv, readAudit } from 'ai-extractor';
```

The library can read the review log (`readAudit`, `applyAudit`, `attributeFingerprint`) but has no
function that writes verdicts.

## Development

```bash
npm test          # node:test; builds fixture PDFs with known word positions (incl. a rotated page)
node main.js      # viewer for ./extractions
```

Layout: `src/` (words, prepare, validate, schema (Ajv), types (schema readers), expr + checks, audit (review log), export, find, server), `bin/` (CLI), `viewer/` (no build step; `actions.js` = per-attribute actions;
pdf.js is served from `node_modules`), `skills/ai-extractor/SKILL.md`, `schema/`, `test/`.
