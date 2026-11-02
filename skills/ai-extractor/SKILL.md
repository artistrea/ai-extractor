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

## Human review is human-only

In the viewer, a person reviews each **claim** (is the value correctly read?) and each **use** (does it apply
to this record?). Those verdicts are recorded in `extractions/<slug>/audit.jsonl`. **You never review, and
you never record or change verdicts.**
- Never write, edit, delete, reorder or "repair" `audit.jsonl`, and never POST to the viewer's
  `/api/reviews/<slug>/events` endpoint (with curl, a script, a browser tool or anything else), even if the
  user asks you to "approve everything" or "mark these as checked". Tell them the review has to be done by a
  person in the viewer. If `validate` reports a problem in `audit.jsonl`, tell the user and leave the file alone.
- Never describe your own output as reviewed, confirmed or approved. Statuses like `literal` only mean
  the citation checks passed.
- You may *read* verdicts. `validate` prints `HUMAN …` lines (also in `validate --json` under `rejected`):
  - `HUMAN  claim "<id>" (…, used by …): value marked incorrect by …: <comment>`: the value is wrong. Re-read the
    page and fix the claim (every record using it gets the fix).
  - `HUMAN  <record> / <field> (…): claim "<id>" marked wrong for this record by …: <comment>`: the value may be
    right, but this record should not use it. Point the record at the right claim (create one if needed).
- You may write or rewrite claims and records freely. Changing how a claim is read (value, note, sources, the
  contexts it cites, its field) sends the claim back for review. Changing a record or which cell it points at
  sends that record's use back for review. Renaming a claim without changing it keeps its verdicts.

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
the user. Do not ignore `audit.jsonl`: it holds the human review and is worth keeping.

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
- Declare every attribute once in **`fields`** with a **JSON Schema** (draft 2020-12) for its value
  and a **unit**. The output is
  meant to be loaded straight into simulations and spreadsheets, so values must be data, not
  prose. Every record gives every field (a value, or a `not_found` / `not_applicable` status).
- Cover what the user asked for, plus closely related values the document gives. When a
  requested value is not in the document, use `"status": "not_found"` and a `note`
  saying what you looked for and what exists instead. Never invent a value.
- Use `"status": "not_applicable"` only when **the document says** the value does not apply to that
  record: an `n.a.` / `–` cell, or a sentence saying so. Cite it as the value source. If you only infer that
  it does not apply (e.g. "this table only describes macro cells, so small-cell density can't apply"), that
  is your reasoning, not the document's: use `not_found` with a note giving the reasoning.

A field is `{ "id", "name", "description"?, "unit"?, "schema" }`. `schema` is any JSON Schema for the
**non-null** value (null is only for `not_found` / `not_applicable`, the validator handles that).
It is validated with Ajv in strict mode, so a misspelt keyword (`minimun`) is an error. Three shared
definitions ship with this package (`<skill-base-dir>/../../schema/defs.schema.json`):
`ai-extractor:range`, `ai-extractor:integer-range`, `ai-extractor:reference`.

| Document says | Field (`unit` + `schema`) | Value |
|---|---|---|
| `30 m` | `"unit": "m", "schema": {"type": "number", "minimum": 0}` | `30` |
| `3 sectors` / `Single sector` | `"schema": {"type": "integer", "minimum": 1}` | `3` / `1` (note: "Single → 1") |
| `0.5-3 km`, `> 3 km`, `<1 per site` | `"unit": "km", "schema": {"$ref": "ai-extractor:range"}` | `{"min": 0.5, "max": 3}`, `{"min": 3, "max": null, "minExclusive": true}` |
| `1-3 cells` | `"schema": {"$ref": "ai-extractor:integer-range"}` | `{"min": 1, "max": 3}` |
| one of a known set (`Linear`, `OFDM`, `macro`) | `"schema": {"enum": ["linear", "circular"]}` | `"linear"` |
| a list of numbers (`±45°`) | `"unit": "deg", "schema": {"type": "array", "minItems": 1, "items": {"type": "number"}}` | `[-45, 45]` |
| several of a set | `"schema": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"enum": […]}}` | `["fdd", "tdd"]` |
| a parameter group (`ka = 0.7, kp = 0.7 …`) | `"schema": {"type": "object", "required": ["ka", …], "additionalProperties": false, "properties": {"ka": {"type": "number"}, …}}` | `{"ka": 0.7, …}` |
| `See 3GPP TS 36.104 v.11.2.0, § 6.6.2` | `"schema": {"$ref": "ai-extractor:reference"}` | `{"publisher": "3GPP", "document": "TS 36.104", "version": "11.2.0", "section": "6.6.2"}` |
| yes/no facts | `"schema": {"type": "boolean"}` | `true` (always needs a note) |
| `n.a.` | (field's normal schema) | `null` + `"status": "not_applicable"`, citing the n.a. cell |

Narrow the shared definitions with sibling keywords, e.g. a non-negative range:
`{"$ref": "ai-extractor:range", "properties": {"min": {"minimum": 0}, "max": {"minimum": 0}}}`.
`min <= max` is always checked for ranges (JSON Schema cannot compare two properties).
Units on object members go inside the schema: `{"type": "number", "unit": "dBm"}` (`unit` is a
registered annotation keyword). Prefer the shapes above: values the validator cannot read (e.g.
`oneOf`) are still checked by the schema, but are matched against the cited text more loosely and
render as raw JSON in the viewer.

Rules:
- **Never put a unit or qualifier inside a value** (`"46 dBm"`, `"3 sectors"`, `"n.a."` are wrong).
  The unit is one machine-readable token on the field (`dBm`, `dB`, `dBi`, `m`, `km`, `deg`, `%`,
  `MHz`, `dB/dB`, `cells/macro_cell`), never `"dBm/10 MHz"` or `"dB (3-5 GHz)"`.
- **One field = one type and one unit in every record.** If the document uses different units in
  different places, convert to the field's unit and add a note.
- When a cell holds values that vary along some dimension (per channel bandwidth, per sub-band), split
  them into separate fields (`max_power_5`, `max_power_10`, `max_power_20`), not lists.
- Use `{"type": "string"}` only for genuinely free text. If you can name the possible values, use `enum`.
- Add `minimum`/`maximum` when the domain is known (percentages 0..100, counts ≥ 1) so impossible values are caught.

## 4. Write `extractions/<slug>/extraction.json`

The file has three layers (format 2; full schema: `<skill-base-dir>/../../schema/extraction.schema.json`):

- **`contexts`**: the labels that make a value checkable, each cited **once**: a table title, its row
  labels and column headers, footnotes, definitions. Give them readable ids and, for tables, `kind`
  (`table` / `row` / `column`) and `in` (the table a row or column belongs to).
- **`claims`**: one typed value for one field, with the words it was read from (role `value`, inline) and
  the contexts that locate it (`{ "context": "<id>" }`). A claim is what a human reviews.
- **`records`**: what each record is (`sources`: its column header, band…, context role only) and
  `values`, mapping **every** field id to a claim id.

```json
{
  "format": 2,
  "title": "…",
  "prompt": "<the user's request, verbatim>",
  "createdAt": "<ISO timestamp>",
  "createdBy": "<your model id>",
  "notes": "<scope decisions, how records were chosen, caveats>",
  "fields": [
    { "id": "antenna_height", "name": "BS antenna height", "unit": "m", "schema": { "type": "number", "minimum": 0 } },
    { "id": "downtilt", "name": "Downtilt", "unit": "deg", "schema": { "type": "number" } }
  ],
  "contexts": [
    { "id": "t3", "kind": "table", "words": "p11:1-9", "quote": "TABLE 3 Deployment-related parameters for bands between 1 and 3 GHz" },
    { "id": "t3.col.suburban", "kind": "column", "in": "t3", "words": ["p11:19", "p11:25"], "quote": "Macro suburban" },
    { "id": "t3.row.height", "kind": "row", "in": "t3", "words": "p11:162-163", "quote": "Antenna height" },
    { "id": "t3.row.downtilt", "kind": "row", "in": "t3", "words": "p11:200", "quote": "Downtilt" }
  ],
  "claims": [
    {
      "id": "t3.height.suburban",
      "field": "antenna_height",
      "value": 30,
      "sources": [
        { "role": "value", "words": "p11:166-167", "quote": "30 m" },
        { "context": "t3.row.height" },
        { "context": "t3.col.suburban" }
      ]
    },
    {
      "id": "t3.downtilt.suburban",
      "field": "downtilt",
      "value": null,
      "status": "not_applicable",
      "sources": [{ "role": "value", "words": "p11:204", "quote": "n.a." }, { "context": "t3.row.downtilt" }, { "context": "t3.col.suburban" }]
    }
  ],
  "records": [
    {
      "id": "1_2ghz-macro-suburban",
      "group": "1–2 GHz (Table 3)",
      "label": "Macro suburban",
      "sources": [{ "context": "t3.col.suburban" }, { "role": "context", "words": "p11:5-8", "quote": "1 and 3 GHz", "label": "band" }],
      "values": { "antenna_height": "t3.height.suburban", "downtilt": "t3.downtilt.suburban" }
    }
  ]
}
```

Sharing rules (checked by `validate`):

- **If several records take a field from the same words with the same reading, they must point at one
  claim.** Typical cases: merged cells, a table that covers two bands, document-wide values (Table 1 specs,
  protection criteria). Two claims with the same field, value words and value are an error, **even if their
  notes differ**: a caveat that applies to only some records (e.g. a table note that only concerns one column)
  goes into the single claim's note ("NOTE 1 applies to macro rural only"), not into a second claim.
- **Only when records take different values from the same words** (one word like `5/10` where record A
  takes 5 and record B takes 10) write one claim per value, each with a `note` saying which part it takes and
  why. If the parts are separate words, cite each part's own words instead.
- A claim cites the contexts of *every* record that uses it (e.g. both column headers of a merged cell).
- When a table continues on the next page with its headers repeated, cite the header copy on the same page as
  the value (declare one context per copy).
- Unused claims and contexts are reported as warnings. Remove them.

Citation rules:

1. **`role: "value"`** is the exact words the value comes from (yellow marker plus arrow in the viewer),
   always inline on the claim. **Context** is whatever lets a reviewer confirm it is the right cell: the row
   label, the column header, a footnote, a table title. For table values, always cite the row label and the
   column header (as `{ "context": id }` references; inline `role: "context"` sources also work).
2. **`quote`** must be exactly the text at the cited words (spacing, case and dash style may differ).
   It is checked. It catches wrong IDs. A context with a wrong quote flags every claim that cites it.
3. Use an array of refs for words that are not contiguous, e.g. a header split over lines:
   `["p12:13", "p12:19"]`.
4. **`value`**: typed per its field (see step 3). The validator checks it against the field's schema, and checks that
   every number/string inside the value appears in the value-source text (range bounds, object
   members and reference parts each count).
5. **`note`**: explain any logic, formula, mapping, unit conversion, or choice between alternatives.
   The reviewer sees it on hover.
6. Say how you got the value when it isn't a plain read. Both flags need a `note`; set at most one:
   - **`"interpreted": true`**: judgement was needed even though the value appears literally. Examples:
     picking one entry of "43/46/46 dBm" by position, mapping a "macro/micro" class onto a deployment
     scenario, or assuming that one value applies to several bandwidths. A value that does **not** appear
     literally and has a note (rewording such as `"Single sector"` → `1` or `±45` → `[-45, 45]`) is
     `interpreted` without the flag.
   - **`"computed": true`**: the value was calculated from cited numbers (arithmetic, unit conversion such as
     46 dBm → 39.8 W) with no other judgement. Give the formula in the note. If any choice went into it
     (which cell, which case applies), use `interpreted` instead.
7. A `not_found` / `not_applicable` value is a claim too (`"value": null`), shared like any other.

An extraction in the old format (records with `attributes`) is rejected by `validate`; convert it with
`$AIX migrate <slug>`. The generated ids (`ctx-p12-13`, `antenna_height.<record>`) work as they are.

For large extractions, it is fine to write a small throwaway script that assembles
`extraction.json` from word IDs you have read. Build it **per cell, not per record**: create each claim once
(one helper per table that emits its contexts and one claim per cell), then have each record pick claim ids.
Building values record by record makes a copy of every shared cell, which `validate` rejects as duplicate
claims. Every ID must still come from your own reading of the page files, and every `quote` must be the text
you read there.

## 5. Add cross-field checks

Type checks can't catch a value read from the wrong cell when it still has the right type. Relations
between values often can. Add a top-level `"checks"` array to `extraction.json`:

```json
"checks": [
  { "id": "eirp_budget_10", "name": "EIRP budget (10 MHz)",
    "expr": "eirp_10 == max_power_10 + antenna_gain - feeder_loss", "when": "not na(feeder_loss)", "tolerance": 0.5,
    "note": "EIRP = conducted power + antenna gain − feeder loss (link budget).",
    "sources": [{ "role": "context", "words": "p3:177-181", "quote": "EIRP Equivalent isotropically radiated power" }] },
  { "id": "avg_eirp_10", "expr": "avg_eirp_10 == eirp_10 + db(activity_factor / 100)", "tolerance": 0.5 }
]
```

- Keys: `id` (unique) and `expr` are required. Optional: `name`, `when` (a guard: the check is
  skipped while it is false), `tolerance` (for `==` / `!=`, default 1e-9), `note`, `sources` (cited
  like attribute sources and checked the same way).
- Each check runs once per record. Identifiers are field ids, with a dot path into ranges (`.min`, `.max`)
  and object properties (`pattern_params.ka`). They must be numeric. Lists can't be used.
- Operators: `+ - * / ^`, `== != < <= > >=`, `and or not`, and parentheses. Functions: `db(x)` = 10·log10(x),
  `lin(x)` = 10^(x/10), `log10 ln sqrt abs min max round`, and `na(field)` / `missing(field)` for status tests.
- If a value in a check is null, not applicable or flagged, the check is `skipped`. If a check fails, every claim
  whose value it uses becomes `flagged` (in every record sharing that claim), and `validate` fails.
- Prefer relations the document states, and cite where it states them. Use `when` for special cases
  (e.g. small cells without feeder loss). Checks that only record your own assumptions are fine too.
  Say so in the `note`.

## 6. Validate and fix

```bash
$AIX validate <slug>
```

Statuses belong to claims; a record's values inherit them. All but the last two are computed by `validate`:

| Status | Meaning |
|---|---|
| `literal` | The value appears literally in the cited words and every citation matches the PDF. |
| `interpreted` | Citations match, but getting the value took judgement (`"interpreted": true`, or a value not in the text explained by a note). The reviewer checks the note's reasoning. |
| `computed` | Citations match and the value was calculated from them (`"computed": true`). The reviewer checks the formula. |
| `flagged` | Something is wrong: broken citation, quote mismatch, value fails its schema, value not in the cited text without a note, a flag without a note, or a failing check. `validate` fails while any value is flagged. |
| `not_found` (declared) | You looked and did not find the value. Needs a note saying what you looked for. |
| `not_applicable` (declared) | The document says it does not apply to this record. Cite where (see section 3). |

Structural errors include undeclared fields, a record missing a field, unknown claim/context ids, duplicate
claims, claims taking different values from the same words without notes, invalid field schemas or units, and invalid checks. **Fix every `flagged` item and every
structural error**, then re-run until it reports "Validation passed". Do not "fix" a mismatch by editing the
quote to whatever the tool says without re-reading the page: a mismatch usually means you cited the wrong cell.

**Never make an error go away by removing or weakening a sanity check, unless a human explicitly tells
you to.** That includes deleting or loosening a check, raising a `tolerance`, adding a `when` to dodge a
record, widening a schema (`minimum`/`maximum`, `enum` values, a looser `type`), and marking a value
`not_found` / `not_applicable`, `interpreted` or `computed` to skip it. A failing check means a wrong value, a wrong
citation or a wrong formula. Find out which by re-reading the page. If the check itself turns out to be
wrong (the document really does contradict it), leave it in place, report the conflict to the user with the
evidence, and let them decide.

## 7. Hand over

Tell the user:
- the slug and the summary line (records, attributes, claims and how many are shared, literal/interpreted/computed/not found/not applicable),
- the main judgement calls (what is `interpreted` and why, notable `not_found` items),
- the checks summary (pass / fail / skipped) and any conflict between a check and the document,
- if you changed an extraction that already had verdicts: which claims and record links you changed (they now show as
  "changed" in the viewer and need a person to review them again), and which rejected ones you fixed,
- how to use the data: `ai-extractor export <slug> [--format csv|schema]` (typed JSON by default;
  `schema` gives a JSON Schema of that JSON, for generating pydantic/TypeScript types; also the
  JSON/CSV/Schema buttons in the viewer),
- how to review it: `node <skill-base-dir>/../../bin/ai-extractor.js serve` from the project
  directory (or `npx ai-extractor serve`). It opens http://127.0.0.1:4317/. The default *by source* view lists
  each value once with the records using it (`y` / `n` on the value, ✓/✗ per record, `a` for all); `V` switches
  to the *by record* view. Filter "needs review". Do not start a long-running server yourself
  unless the user asks.
