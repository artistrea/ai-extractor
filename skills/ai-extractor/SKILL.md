---
name: ai-extractor
description: Extract structured data from a PDF so a human can audit every value against its exact source. Use when the user asks to pull values/parameters/tables out of a PDF document (reports, standards, datasheets, recommendations) and wants them reviewable, or invokes /ai-extractor. Produces an extraction with word-level citations and opens a side-by-side review viewer.
argument-hint: "<document (path, URL or name)> <what to extract>"
---

# ai-extractor

You extract structured data from a PDF **with a citation for every value**. You never write
coordinates. You cite word IDs from an index that a tool builds. A validator then checks
that your quotes match the PDF, and a viewer shows each value next to its yellow-highlighted
source. Getting the citations right matters more than speed. A human will check your work
line by line.

## 0. Locate the tool

The CLI ships next to this skill: `<base directory of this skill>/../../bin/ai-extractor.js`.
Define it once and use it for every step below:

```bash
AIX="node <skill-base-dir>/../../bin/ai-extractor.js"
```

- If `node` is not found, load nvm first: `source ~/.nvm/nvm.sh` (Node ≥ 20).
- If `<skill-base-dir>/../../node_modules/pdfjs-dist` is missing, run `npm install --omit=dev`
  in `<skill-base-dir>/../..` once.
- If the project has `ai-extractor` installed as a dependency, `npx ai-extractor` also works.

Extractions are stored in `./extractions/<slug>/` in the **current project**. Override this with
`--dir` or `AI_EXTRACTOR_DIR`. Source PDFs must not be committed: if the project is a git
repo and `.gitignore` does not already ignore them, add `extractions/*/source.pdf` and tell
the user.

## 1. Get the document and prepare it

Find the PDF the user means. It may be a local path, a URL, or a document name you need to find
online (for an ITU-R recommendation or report, the official PDF is on itu.int). Then:

```bash
$AIX prepare <path-or-url> --slug <short-kebab-slug> --title "<document title>"
```

This copies the PDF to `extractions/<slug>/source.pdf` (with its sha256), indexes every word into
`words.json`, and writes one AI-readable file per page: `extractions/<slug>/text/page-NNN.txt`.
If it warns that pages have no text, the PDF is scanned. Tell the user that OCR is not
supported yet.

## 2. Read the indexed text

Each line of a page file looks like:

```
L013 | @62 Maximum{54} base{55} ┃@151 43/46/46{56} dBm{57} ┃@230 43/46/46{58} dBm{59}
```

- `{n}` is the word ID on that page. You cite it as `p<page>:<n>`, or a range `p<page>:<a>-<b>`.
- `┃@x` marks a large horizontal gap (a table column boundary). `x` is where the next text
  starts, in points. **Use the x positions to match cells to column headers.** Identical values
  in different columns have different IDs, so always cite the one under the right header.
- Table rows often wrap over several `L` lines. The row label continues on the following lines
  at the same `@x`.

Find text quickly with: `$AIX find <slug> "<text>" [--page N]`. It prints citable refs with the
line and x position. Read the surrounding page file before relying on a hit.

## 3. Plan the records and the typed fields

- A **record** is one thing being described, e.g. one frequency band × deployment scenario.
  Choose records to follow how the document itself categorises the data. Use `group` for the
  outer category (e.g. "1–2 GHz (Table 3)") and `label` for the inner one.
- Declare every attribute once in **`fields`** with a **type** and a **unit**. The output is
  meant to be loaded straight into simulations and spreadsheets, so values must be data, not
  prose. Every record gives every field (a value, or a `not_found` / `not_applicable` status).
- Cover what the user asked for, plus closely related values the document gives. When a
  requested value is not in the document, use `"status": "not_found"` and a `note`
  saying what you looked for and what exists instead. Never invent a value.

Choosing types (`<skill-base-dir>/../../src/types.js` is the reference):

| Document says | Field | Value |
|---|---|---|
| `30 m` | `{"type": "number", "unit": "m"}` | `30` |
| `3 sectors` / `Single sector` | `{"type": "integer", "min": 1}` | `3` / `1` (note: "Single → 1") |
| `0.5-3 km`, `> 3 km`, `<1 per site` | `{"type": "range", "of": "number", "unit": "km"}` | `{"min": 0.5, "max": 3}`, `{"min": 3, "max": null, "minExclusive": true}` |
| `1-3 cells` | `{"type": "range", "of": "integer", …}` | `{"min": 1, "max": 3}` |
| one of a known set (`Linear`, `OFDM`, `macro`) | `{"type": "enum", "values": ["linear", "circular"]}` | `"linear"` |
| several of a set / list of numbers (`±45°`) | add `"multiple": true` | `[-45, 45]` |
| a parameter group (`ka = 0.7, kp = 0.7 …`) | `{"type": "object", "properties": {"ka": {"type": "number"}, …}}` | `{"ka": 0.7, …}` |
| `See 3GPP TS 36.104 v.11.2.0, § 6.6.2` | `{"type": "reference"}` | `{"publisher": "3GPP", "document": "TS 36.104", "version": "11.2.0", "section": "6.6.2"}` |
| yes/no facts | `{"type": "boolean"}` | `true` (always needs a note) |
| `n.a.` | (field's normal type) | `null` + `"status": "not_applicable"`, citing the n.a. cell |

Rules:
- **Never put a unit or qualifier inside a value** (`"46 dBm"`, `"3 sectors"`, `"n.a."` are wrong).
  The unit is one machine-readable token on the field (`dBm`, `dB`, `dBi`, `m`, `km`, `deg`, `%`,
  `MHz`, `dB/dB`, `cells/macro_cell`), never `"dBm/10 MHz"` or `"dB (3-5 GHz)"`.
- **One field = one type and one unit in every record.** If the document uses different units in
  different places, convert to the field's unit and add a note.
- When a cell holds values that vary along some dimension (per channel bandwidth, per sub-band), split
  them into separate fields (`max_power_5`, `max_power_10`, `max_power_20`), not lists.
- Use `string` only for genuinely free text. If you can name the possible values, use `enum`.
- Add `min`/`max` when the domain is known (percentages 0..100, counts ≥ 1) so impossible values are caught.

## 4. Write `extractions/<slug>/extraction.json`

Format (full schema: `<skill-base-dir>/../../schema/extraction.schema.json`):

```json
{
  "title": "…",
  "prompt": "<the user's request, verbatim>",
  "createdAt": "<ISO timestamp>",
  "createdBy": "<your model id>",
  "notes": "<scope decisions, how records were chosen, caveats>",
  "fields": [
    { "id": "antenna_height", "name": "BS antenna height", "type": "number", "unit": "m", "min": 0 },
    { "id": "downtilt", "name": "Downtilt", "type": "number", "unit": "deg" }
  ],
  "records": [
    {
      "id": "1_2ghz-macro-suburban",
      "group": "1–2 GHz (Table 3)",
      "label": "Macro suburban",
      "attributes": [
        {
          "id": "antenna_height",
          "value": 30,
          "sources": [
            { "role": "value", "words": "p11:166-167", "quote": "30 m" },
            { "role": "context", "words": "p11:162-163", "quote": "Antenna height", "label": "row" },
            { "role": "context", "words": ["p11:19", "p11:25"], "quote": "Macro suburban", "label": "column" }
          ]
        },
        {
          "id": "downtilt",
          "value": null,
          "status": "not_applicable",
          "sources": [{ "role": "value", "words": "p11:204", "quote": "n.a." }]
        }
      ]
    }
  ]
}
```

Citation rules:

1. **`role: "value"`** is the exact words the value comes from (yellow marker plus arrow in the viewer).
   **`role: "context"`** is whatever lets a reviewer confirm it is the right cell: the row label, the
   column header, a footnote, a table title. For table values, always cite the row label and the column header.
2. **`quote`** must be exactly the text at the cited words (spacing, case and dash style may differ).
   It is checked. It catches wrong IDs.
3. Use an array of refs for words that are not contiguous, e.g. a header split over lines:
   `["p12:13", "p12:19"]`.
4. **`value`**: typed per its field (see step 3). The validator checks the type, and checks that
   every number/string inside the value appears in the value-source text (range bounds, object
   members and reference parts each count).
5. **`note`**: explain any logic, formula, mapping, unit conversion, or choice between alternatives.
   The reviewer sees it on hover.
6. **`derived: true`** (requires a `note`): use it when interpretation was needed even though the value
   appears literally. Examples: picking one entry of "43/46/46 dBm" by position, mapping a "macro/micro"
   class onto a deployment scenario, or assuming that one value applies to several bandwidths. If the
   value does not appear literally (e.g. a computed or converted number), a `note` is mandatory and
   the status becomes `derived` automatically.
7. A value shared by several records (merged cells, document-wide tables) is cited in each record
   with the same words. That is expected.

For large extractions, it is fine to write a small throwaway script that assembles
`extraction.json` from word IDs you have read. Every ID must still come from your own reading
of the page files, and every `quote` must be the text you read there.

## 5. Validate and fix

```bash
$AIX validate <slug>
```

Statuses: `verified` (literal match), `derived` (citations OK, logic needs human review),
`flagged` (broken citation, quote mismatch, wrong type, or value not in the cited text without a note),
`not_found`, `not_applicable`. Structural errors include undeclared fields, a record missing a field,
and malformed field specs or units. **Fix every `flagged` item and every structural error**, then re-run until it
reports "Validation passed". Do not "fix" a mismatch by editing the quote to whatever the
tool says without re-reading the page: a mismatch usually means you cited the wrong cell.

## 6. Hand over

Tell the user:
- the slug and the summary line (records, attributes, verified/derived/not found),
- the main judgement calls (what is `derived` and why, notable `not_found` items),
- how to use the data: `ai-extractor export <slug> [--format csv]` (typed JSON by default; also
  the JSON/CSV buttons in the viewer),
- how to review it: `node <skill-base-dir>/../../bin/ai-extractor.js serve` from the project
  directory (or `npx ai-extractor serve`). It opens http://127.0.0.1:4317/. Do not start a
  long-running server yourself unless the user asks.
