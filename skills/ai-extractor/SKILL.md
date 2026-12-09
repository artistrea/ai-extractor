---
name: ai-extractor
description: Extract structured data from a PDF so a human can audit every value against its exact source. Use when the user asks to pull values/parameters/tables out of a PDF document (reports, standards, datasheets, recommendations) and wants them reviewable, or invokes /ai-extractor. Produces an extraction with word-level citations and opens a side-by-side review viewer.
argument-hint: "<document (path, URL or name)> <what to extract>"
---

# ai-extractor

You extract structured data from a PDF and cite the source of every value. You never write coordinates:
you cite word IDs from an index the tool builds. A validator checks your quotes against the PDF, and a
viewer shows each value next to its source, highlighted in yellow. A person will check your work line by
line, so correct citations matter more than speed.

## Review is done by people only

In the viewer, a person reviews each claim (was the value read correctly?) and each use (does it apply to
this record?). The verdicts go to `extractions/<slug>/audit.jsonl`. You never review, and you never record
or change a verdict.

- Never write, edit, delete, reorder or repair `audit.jsonl`, and never POST to the viewer's
  `/api/reviews/<slug>/events` endpoint by any means (curl, a script, a browser tool). This holds even if
  the user asks you to "approve everything" or "mark these as checked": tell them a person has to review in
  the viewer. If `validate` reports a problem in `audit.jsonl`, tell the user and leave the file alone.
- Never describe your output as reviewed, confirmed or approved. A status such as `literal` only means the
  citation checks passed.
- You may read verdicts. `validate` prints them as `HUMAN …` lines (and under `rejected` in `validate --json`):
  - `HUMAN  claim "<id>" (…, used by …): value marked incorrect by …: <comment>`: the value is wrong.
    Re-read the page and fix the claim. Every record using it gets the fix. If the line ends with
    `correct value given: <value>` (`correction` in `--json`), the reviewer typed the value they expect:
    find it on the page, cite the words it comes from, and set the claim to it. If the document doesn't support
    it, keep your reading, explain why in the note, and tell the user.
  - `HUMAN  <record> / <field> (…): claim "<id>" marked wrong for this record by …: <comment>`: the value
    may be right, but this record should not use it. Point the record at the right claim, creating one if
    needed.
- You may write and rewrite claims and records. Changing how a claim is read (its value, note, sources,
  cited contexts or field) sends the claim back for review. Changing a record, or the cell it points at,
  sends that record's use back for review. Renaming a claim without other changes keeps its verdicts.

## 0. Locate the tool

The CLI is at `<repo>/bin/ai-extractor.js`, where `<repo>` is two levels above the skill's *real*
directory (the skill folder may be a symlink, e.g. `~/.claude/skills/ai-extractor`, so resolve it first;
Node does not follow symlinks for `..`). Define it once and use it in every step:

```bash
AIX_REPO="$(cd "$(realpath <skill-base-dir>)/../.." && pwd)"
AIX="node $AIX_REPO/bin/ai-extractor.js"
```

- If `ai-extractor` is on the PATH (`command -v ai-extractor`, e.g. after `npm link`), `AIX=ai-extractor`
  works too.
- If `node` is missing, run `source ~/.nvm/nvm.sh` first (Node ≥ 20 is required).
- If `$AIX_REPO/node_modules/pdfjs-dist` is missing, run `npm install --omit=dev` once in `$AIX_REPO`.
- If the project has `ai-extractor` as a dependency, `npx ai-extractor` works too.
- If Node can't be used but Docker can, run the same CLI from the image (`docker image ls ai-extractor`
  shows whether it exists; otherwise `docker build -t ai-extractor $AIX_REPO`). Mount the
  project, so a local PDF you pass to `prepare` must be inside it:

  ```bash
  AIX="docker run --rm -v $PWD:/work -w /work -e AI_EXTRACTOR_DIR=/work/extractions --user $(id -u):$(id -g) ai-extractor"
  ```

  The CLI then prints container paths: `/work/...` is the project directory.

Extractions live in `./extractions/<slug>/` in the current project; `--dir` or `AI_EXTRACTOR_DIR`
overrides that. Source PDFs must not be committed: in a git repo whose `.gitignore` does not already cover
them, add `extractions/*/source.pdf` and tell the user. Do not ignore `audit.jsonl`, which holds the human
review.

## 1. Get the document and prepare it

Find the PDF the user means: a local path, a URL, or a document you have to find online (ITU-R
recommendations and reports are on itu.int). Then run:

```bash
$AIX prepare <path-or-url> --slug <short-kebab-slug> --title "<document title>"
```

This copies the PDF to `extractions/<slug>/source.pdf` and records its sha256, indexes every word in
`words.json`, and writes one text file per page to `extractions/<slug>/text/page-NNN.txt`. If it warns
that pages have no text, the PDF is scanned; tell the user that OCR is not supported yet.

## 2. Read the indexed text

A line in a page file looks like this:

```
L013 | @62 Maximum{54} base{55} ┃@151 43/46/46{56} dBm{57} ┃@230 43/46/46{58} dBm{59}
```

- `{n}` is the word's ID on that page. Cite it as `p<page>:<n>`, or a range as `p<page>:<a>-<b>`.
- `┃@x` marks a wide horizontal gap, usually a table column boundary; `x` is where the next text starts,
  in points. Use these positions to match cells to column headers. Identical values in different columns
  have different IDs, so cite the one under the right header.
- Table rows often wrap over several `L` lines, with the row label continuing at the same `@x`.

`$AIX find <slug> "<text>" [--page N]` prints citable refs with their line and x position. Read the
surrounding page file before you rely on a hit.

## 3. Plan the records and the typed fields

- A record is one thing being described, such as one frequency band × deployment scenario. Follow the
  document's own categories. Use `group` for the outer category (e.g. "1–2 GHz (Table 3)") and `label`
  for the inner one.
- Declare each attribute once in `fields`, with a JSON Schema (draft 2020-12) for its value and a unit.
  The output goes straight into simulations and spreadsheets, so values must be data, not prose. Every
  record gives every field, either as a value or with a `not_found` / `not_applicable` status.
- Cover what the user asked for, plus closely related values the document gives. If a requested value is
  not in the document, use `"status": "not_found"` with a `note` saying what you looked for and what the
  document has instead. Never invent a value.
- Use `"status": "not_applicable"` only when the document says the value does not apply to the record,
  with an `n.a.` / `–` cell or a sentence, and cite that as the value source. If you only infer it (e.g.
  "this table only describes macro cells, so small-cell density can't apply"), the reasoning is yours: use
  `not_found` with a note that gives it.

A field is `{ "id", "name", "description"?, "unit"?, "schema" }`. `schema` describes the non-null value;
null is reserved for `not_found` / `not_applicable`, and the validator handles it. Ajv validates schemas
in strict mode, so a misspelt keyword such as `minimun` is an error. The package ships three shared
definitions in `$AIX_REPO/schema/defs.schema.json`: `ai-extractor:range`,
`ai-extractor:integer-range` and `ai-extractor:reference`.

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

Narrow a shared definition with sibling keywords. A non-negative range, for example:
`{"$ref": "ai-extractor:range", "properties": {"min": {"minimum": 0}, "max": {"minimum": 0}}}`.
The validator always checks `min <= max` for ranges, since JSON Schema cannot compare two properties.
Units of object members go inside the schema, as in `{"type": "number", "unit": "dBm"}` (`unit` is a
registered annotation keyword). Stick to the shapes above where you can. The schema still validates other
shapes (e.g. `oneOf`), but the validator matches them against the cited text more loosely and the viewer
shows them as raw JSON.

Rules:

- Never put a unit or qualifier in a value: `"46 dBm"`, `"3 sectors"` and `"n.a."` are wrong. The unit is
  one machine-readable token on the field (`dBm`, `dB`, `dBi`, `m`, `km`, `deg`, `%`, `MHz`, `dB/dB`,
  `cells/macro_cell`), never `"dBm/10 MHz"` or `"dB (3-5 GHz)"`.
- A field has one type and one unit in every record. If the document mixes units, convert to the field's
  unit and add a note.
- When a cell's values vary along a dimension (channel bandwidth, sub-band), split them into separate
  fields (`max_power_5`, `max_power_10`, `max_power_20`) instead of a list.
- Use `{"type": "string"}` only for free text. If you can name the possible values, use `enum`.
- Add `minimum` / `maximum` when the domain is known (percentages 0..100, counts ≥ 1), so impossible
  values are caught.

## 3b. Or: fill a target schema (a program's input format)

When the data feeds a program whose input format has a JSON Schema (a simulator's parameter file, say), the user
may point you at that schema. Then the records follow the schema's types instead of fields you declare, and the
result is the program's own format: the viewer shows it as YAML, `export --format yaml` writes it, and a person
can `assemble` it into a complete input file.

1. Copy the schema into the extraction folder and leave it unchanged: `extractions/<slug>/targets/<name>.schema.json`.
   Read it all: its `$defs` are the object types (a system, a link, a station…). Property `description`s say what
   each value means, and units are often in the property name (`altitude_km`, `gain_dBi`).
2. Use `"targets"` instead of `"fields"`: `"targets": [{ "id": "sim", "schema": "targets/<name>.schema.json" }]`.
3. Each record has a `type`: the target id plus a JSON pointer to an object type, e.g. `"sim#/$defs/station"`.
   Its fields are that type's properties whose schema is not an object. In `values`, key them by property name
   (`"altitude_km": "<claim id>"`). A claim's `field` is `<type name>.<property>`, where the type name is the
   pointer's last segment: `"station.altitude_km"`. The value schema, enum values and description all come
   from the target, so you don't declare them.
4. Object properties (a nested object, or a list of objects) are child records: `"children": { "antenna":
   "<record id>", "beams": ["<id>", "<id>"] }`. Records form trees. A child has one parent and must have the
   type the property expects.
5. `"outputs": [{ "id": "<short id>", "record": "<root record id>" }]` names the objects this document describes,
   one per root. Fill only what **this** document gives. Don't build the program's whole file, and don't
   fill settings that belong to a run rather than to the document (simulation time, random seeds, strategy
   choices, scenario names). A person adds those in an assemble file. If the document describes two separate
   objects (say, a system and a station), give two outputs.
6. Coverage follows the target's `required`. Every required property must point at a claim, `not_found` (with
   a note) when the document doesn't give it. Optional properties: give them when the document does; if the user
   asked for one and it isn't there, use a `not_found` claim; otherwise leave it out (the program's default
   applies). `not_found` and `not_applicable` values are left out of the YAML.
7. Values must be in the target's units: convert (`"computed": true` + a note with the formula) when the
   document uses another unit.
8. Enum values that name a model or method are a modelling choice, not a reading. Use one only when the document
   gives a basis for it: cite that text, set `"interpreted": true` and explain the mapping in the note.
   Otherwise use `not_found` and say what is missing. Never pick a modelling choice silently.
9. `null` is a real value only where the property's schema allows it and its description says what null means
   (e.g. "null = no limit"). Use it only when the document says that, cite the words, and add a note. It is
   different from `not_found`.
10. Checks (step 5) need `"for": "<record type>"`, and their identifiers are that type's property names:
    `{ "id": "alt_order", "for": "sim#/$defs/orbit", "expr": "perigee_km <= apogee_km" }`.

```json
{
  "targets": [{ "id": "sim", "schema": "targets/sim.schema.json" }],
  "claims": [
    { "id": "st.name", "field": "station.name", "value": "North", "sources": [{ "words": "p2:10", "quote": "North" }] },
    { "id": "st.alt", "field": "station.altitude_km", "value": 1.2, "computed": true, "note": "1200 m → km.",
      "sources": [{ "words": "p2:14-15", "quote": "1200 m" }] },
    { "id": "ant.gain", "field": "antenna.gain_dBi", "value": 38, "sources": [{ "words": "p2:20-21", "quote": "38 dBi" }] }
  ],
  "records": [
    { "id": "north", "label": "North station", "type": "sim#/$defs/station",
      "values": { "name": "st.name", "altitude_km": "st.alt" }, "children": { "antenna": "north-ant" } },
    { "id": "north-ant", "label": "North antenna", "type": "sim#/$defs/antenna", "values": { "gain_dBi": "ant.gain" } }
  ],
  "outputs": [{ "id": "north", "record": "north" }]
}
```

`validate` builds each output and checks it against its type in the target schema. `OUTPUT <id>: …` lines mean
the output is not a complete object for the program, usually a required value that is `not_found`. They don't
fail validation and they are not yours to "fix": never invent a value to complete an output. Report them to the
user.

## 4. Write `extractions/<slug>/extraction.json`

The file has three layers (full schema in `$AIX_REPO/schema/extraction.schema.json`):

- `contexts`: the labels that make a value checkable, each cited once. These are table titles, row labels,
  column headers, footnotes and definitions. Give them readable ids. For tables, add `kind` (`table`,
  `row` or `column`) and `in` (the table a row or column belongs to).
- `claims`: one typed value for one field, with the words it was read from (role `value`, inline) and the
  contexts that locate it (`{ "context": "<id>" }`). A claim is the unit a person reviews.
- `records`: what each record is (`sources`, such as its column header or band, context role only) and
  `values`, which maps every field id to a claim id.

```json
{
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

### Sharing claims

`validate` enforces these:

- Records that take a field from the same words with the same reading must point at one claim. This
  happens with merged cells, tables that cover two bands, and document-wide values (Table 1 specs,
  protection criteria). Two claims with the same field, value words and value are an error even if their
  notes differ. A caveat that applies to only some records (say, a table note about one column) goes in
  the shared claim's note ("NOTE 1 applies to macro rural only").
- Write separate claims for the same words only when records take different values from them, e.g. one
  word `5/10` where record A takes 5 and record B takes 10. Each claim needs a `note` saying which part it
  takes and why. If the parts are separate words, cite each part's own words instead.
- A claim cites the contexts of every record that uses it, such as both column headers of a merged cell.
- When a table continues on the next page with its headers repeated, cite the header copy on the value's
  page, with one context per copy.
- `validate` warns about unused claims and contexts. Remove them.

### Citing

1. A `role: "value"` source is the exact words the value comes from. The viewer marks it in yellow and
   draws an arrow from it. It is always inline on the claim. Context is whatever lets a reviewer confirm
   the cell: row label, column header, footnote, table title. For table values, always cite the row label
   and the column header, as `{ "context": id }` references (inline `role: "context"` sources also work).
2. `quote` must be the exact text at the cited words; spacing, case and dash style may differ. The
   validator checks it, which catches wrong IDs. A context with a wrong quote flags every claim citing it.
3. For words that are not contiguous, such as a header split over two lines, use an array of refs:
   `["p12:13", "p12:19"]`.
4. `value` is typed by its field (step 3). The validator checks it against the field's schema and checks
   that every number and string in it appears in the value source's text. Range bounds, object members and
   reference parts each count.
5. `note` explains any logic, formula, mapping, unit conversion, or choice between alternatives. The
   reviewer sees it on hover.
6. When a value is not a plain read, say how you got it. Set at most one of these flags, and give a `note`
   with either:
   - `"interpreted": true`: the value appears literally, but getting it took judgement. Examples: picking
     one entry of "43/46/46 dBm" by position, mapping a "macro/micro" class onto a deployment scenario, or
     assuming one value applies to several bandwidths. A value that does not appear literally but has a
     note (a rewording such as `"Single sector"` → `1` or `±45` → `[-45, 45]`) counts as `interpreted`
     without the flag.
   - `"computed": true`: the value was calculated from cited numbers with no other judgement, by
     arithmetic or a unit conversion such as 46 dBm → 39.8 W. Give the formula in the note. If any choice
     went into it (which cell, which case applies), use `interpreted` instead.
7. A `not_found` or `not_applicable` value is also a claim (`"value": null`) and is shared like any other.

For large extractions you may write a throwaway script that assembles `extraction.json` from the word IDs
you have read. Build it per cell, not per record: create each claim once (one helper per table that emits
its contexts and one claim per cell), then have each record pick claim ids. Building record by record
copies every shared cell, and `validate` rejects the copies as duplicate claims. Every ID must still come
from your own reading of the page files, and every `quote` must be the text you read there.

## 5. Add cross-field checks

A value read from the wrong cell can still have the right type, so type checks miss it. Relations between
values often catch it. Add a top-level `"checks"` array to `extraction.json`:

```json
"checks": [
  { "id": "eirp_budget_10", "name": "EIRP budget (10 MHz)",
    "expr": "eirp_10 == max_power_10 + antenna_gain - feeder_loss", "when": "not na(feeder_loss)", "tolerance": 0.5,
    "note": "EIRP = conducted power + antenna gain − feeder loss (link budget).",
    "sources": [{ "role": "context", "words": "p3:177-181", "quote": "EIRP Equivalent isotropically radiated power" }] },
  { "id": "avg_eirp_10", "expr": "avg_eirp_10 == eirp_10 + db(activity_factor / 100)", "tolerance": 0.5 }
]
```

- `id` (unique) and `expr` are required (and `for`, with targets: step 3b). Optional keys: `name`; `when`, a guard that skips the check while
  it is false; `tolerance` for `==` and `!=` (default 1e-9); `note`; and `sources`, cited and checked like
  any other source.
- Each check runs once per record. Identifiers are field ids, with a dot path into ranges (`.min`, `.max`)
  and object properties (`pattern_params.ka`). They must be numeric; lists can't be used.
- Operators: `+ - * / ^`, `== != < <= > >=`, `and or not`, and parentheses. Functions: `db(x)` =
  10·log10(x), `lin(x)` = 10^(x/10), `log10 ln sqrt abs min max round`, plus `na(field)` and
  `missing(field)` to test statuses.
- A check that uses a null, not applicable or flagged value is `skipped`. When a check fails, every claim
  whose value it uses becomes `flagged`, in every record sharing that claim, and `validate` fails.
- Prefer relations the document states, and cite where it states them. Use `when` for special cases, such
  as small cells without feeder loss. Checks based only on your own assumptions are fine too; say so in the
  `note`.

## 6. Validate and fix

```bash
$AIX validate <slug>
```

Statuses belong to claims, and a record's values inherit them. `validate` computes all but the last two:

| Status | Meaning |
|---|---|
| `literal` | The value appears literally in the cited words, and every citation matches the PDF. |
| `interpreted` | The citations match, but getting the value took judgement (`"interpreted": true`, or a value not in the text, explained by a note). The reviewer checks the note's reasoning. |
| `computed` | The citations match, and the value was calculated from them (`"computed": true`). The reviewer checks the formula. |
| `flagged` | Something is wrong: a broken citation, a quote mismatch, a value that fails its schema, a value missing from the cited text without a note, a flag without a note, or a failing check. `validate` fails while any value is flagged. |
| `not_found` (declared) | You looked and did not find the value. The note says what you looked for. |
| `not_applicable` (declared) | The document says the value does not apply to this record. Cite where (step 3). |

Structural errors include undeclared fields, a record missing a field (with targets: a required property),
a record type or child of the wrong type, unknown claim or context ids,
duplicate claims, claims taking different values from the same words without notes, invalid field schemas
or units, and invalid checks. Fix every structural error and every `flagged` value, and re-run until it
prints "Validation passed". A quote mismatch usually means you cited the wrong cell, so re-read the page
before you touch the quote; never just copy in whatever text the tool reports.

Never make an error go away by removing or weakening a sanity check unless a person explicitly tells you
to. That rules out deleting or loosening a check, raising a `tolerance`, adding a `when` to dodge a
record, widening a schema (`minimum` / `maximum`, `enum` values, a looser `type`), and marking a value
`not_found`, `not_applicable`, `interpreted` or `computed` to get past it. A failing check means the value,
the citation or the formula is wrong; re-read the page to find out which. If the check itself is wrong
because the document really contradicts it, leave it in place, report the conflict to the user with the
evidence, and let them decide.

## 7. Hand over

Tell the user:

- the slug and the summary line: records, attributes, claims and how many are shared, and the counts of
  literal, interpreted, computed, not found and not applicable values;
- the main judgement calls: what is `interpreted` and why, and notable `not_found` items;
- the checks summary (pass, fail, skipped) and any conflict between a check and the document;
- if the extraction already had verdicts, which claims and record links you changed (the viewer now shows
  them as "changed" and a person has to review them again) and which rejected ones you fixed;
- how to use the data: `ai-extractor export <slug> [--format csv|schema]` gives typed JSON by default, and
  `schema` gives a JSON Schema of that JSON for generating pydantic or TypeScript types. The viewer also
  has JSON, CSV and Schema buttons. With targets (step 3b): `export <slug> --format yaml` writes the outputs,
  the viewer opens in a *YAML* view, and any `OUTPUT` lines from `validate` should be listed. To get the
  program's complete input file, a person writes an assemble file (the run settings plus `{ $from: <slug>,
  output: <id> }` where an output goes) and runs `ai-extractor assemble <file>`. It refuses values nobody has
  confirmed in the viewer. Don't write the assemble file unless the user asks, and never pass
  `--allow-unreviewed` on their behalf without saying so;
- how to review it: run `ai-extractor serve` if it is on the PATH, otherwise `node <$AIX_REPO expanded>/bin/ai-extractor.js serve`
  from the project directory, which opens http://127.0.0.1:4317/. Without Node, reviewers can use Docker
  from the project directory: `docker run --rm -p 127.0.0.1:4317:4317 -v "$PWD/extractions:/extractions"
  -e AI_EXTRACTOR_REVIEWER="<their name>" --user "$(id -u):$(id -g)" ai-extractor`, then open
  http://localhost:4317/ (the name is stamped on their verdicts). The default *by source* view
  lists each value once with the records using it: `y` / `n` on the value, ✓/✗ per record, `a` for all.
  `V` switches to the *by record* view, and the "needs review" filter shows what is left. Don't start a
  long-running server yourself unless the user asks.
