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
| `validate <slug> [--json]` | Check `extraction.json`, write `review.json`; exit 1 on problems |
| `export <slug> [--format json\|csv\|schema] [--out f]` | Typed values per record (flagged values → `null`), or the JSON Schema of that export |
| `list` | Extractions and their summaries |
| `serve [--port 4317] [--no-open]` | Read-only review viewer |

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
```

### Library

```js
import { prepare, validateExtraction, findText, startServer, exportData, exportCsv, checkValue } from 'ai-extractor';
```

## Development

```bash
npm test          # node:test; builds fixture PDFs with known word positions (incl. a rotated page)
node main.js      # viewer for ./extractions
```

Layout: `src/` (words, prepare, validate, schema (Ajv), types (schema readers), expr + checks, export, find, server), `bin/` (CLI), `viewer/` (no build step;
pdf.js is served from `node_modules`), `skills/ai-extractor/SKILL.md`, `schema/`, `test/`.
