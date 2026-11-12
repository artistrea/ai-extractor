# Plan: extraction without Claude Code (deterministic pipeline + local model)

Status: **not started (2026-11-06)**. Discussion only; no code yet. Next step: phase 1 (see end).

## Why

Running `/ai-extractor` in Claude Code is costly. Most of the cost is the agent loop (reading pages, writing a
build script, re-running `validate`), not the extraction itself. The goal is an `ai-extractor extract` command
that produces the same `extraction.json` (same format, same viewer, same human review) with a local model (or a
cheap API model) doing only the parts that need judgement.

## Key insight: for the real use case, most of the work is geometry

Analysis of the M.2292 TDD extraction (`extractions/itu-r-m2292-imt-tdd`, closest to the real use case):

- 20 records (band × deployment), 66 fields, 387 claims, used 1,320 times; 13 checks.
- **342 / 387 claims (88%) are table cells** (row context + column context). The other ~45 come from prose
  (§ 5.1.9 TDD power reduction, "typical" values in § 1, notes).
- Value types: 254 number, 28 reference, 16 range, 8 array, 12 string, 3 object, 35 not_found, 31 not_applicable.
- The build script (744 lines, hand-written by the agent) mostly encodes a per-document *plan*: tables in scope,
  row → field, column → record, band splits, notes.
- The hard part is a handful of document-wide decisions (from the extraction notes): no AAS data in the report;
  only Table 1 separates FDD/TDD, so Tables 2–4 are read as TDD; Table 3 split into 1–2 / 2–3 GHz; BS class mapped
  to deployment (macro → macro, small cell outdoor → micro, indoor → pico/femto); Table 1 rows with only note
  markers become 3GPP references.

The page text already shows the grid (`text/page-011.txt`):

```
L019 | @62 Antenna{162} height{163} ┃@172 30{164} m{165} ┃@251 30{166} m{167} ┃@330 25{168} m{169} ...
L020 |                                     ┃@239 (1-2{174} GHz){175} ┃@319 (1-2{176} GHz){177}
L024 | @62 Downtilt{197} ┃@162 3{198} degrees{199} ┃@241 6{200} degrees{201} ┃@318 10{202} ┃@410 n.a.{204}
```

So: rebuild table grids from positions, and word-ID citations come for free. The model never has to copy word
IDs (the fragile part for small models).

## Pipeline

1. **`prepare`**: exists.
2. **Table reconstruction (no LLM).** Find `TABLE N` captions; columns from header x positions + `┃@x` gaps;
   rows from row-label y bands. ITU tables have ruling lines: pdf.js operator list exposes them, more reliable than
   gaps for cell borders. Output per table: cells `{ words, rowLabelWords, colHeaderWords }` → directly the
   `contexts` and claim value words. Merged cells (e.g. the modulation cell over 4 columns) = one cell under
   several headers → shared claim (same as today).
   - Prefer standards: try an existing extractor first (pdfplumber, Camelot, Docling) for cell boxes and map the
     boxes back to word IDs; write our own on top of `words.json` only if they don't cope with ITU/3GPP layouts.
   - Tables continuing on the next page with repeated headers: one context per header copy (skill rule).
3. **Cell value parsing (no LLM).** One parser per schema shape (shapes already read by `src/types.js`
   `shapeOf`): `30 m` → number + unit check; `0.5-3 km`, `> 3 km`, `<1 per` → range; `n.a.` → not_applicable;
   `3 sectors` / `Single sector` → integer; `Linear/±45` → enum + list; `See 3GPP TS 36.104 v.11.2.0, § 6.6.2` →
   reference; unit conversion table. Unparseable → step 5.
4. **Per-document plan (the only real judgement).** A small JSON file: tables in scope, row label → field,
   column → record (+ `group`/`label`), band splits (e.g. Table 3 → 1–2 / 2–3 GHz using the `(1-2 GHz)` lines),
   scope notes. Produced by one call to a strong model, by the local model, or by hand, and confirmed once.
   - **Field template** per project (IMT BS/UE parameters) with **row-label aliases** ("Antenna height",
     "Conducted power per antenna element", …), so row → field is mostly lookup; the model only handles unseen
     labels. Templates also hold the field schemas/units.
5. **Local model, for the rest only.** Odd cells (two values in one cell, footnote markers like "(5), (17)"),
   footnote/reference resolution, prose-sourced values. One cell or paragraph per call + the field schema,
   constrained JSON output (Ollama `format`, llama.cpp grammars, vLLM guided decoding). Result is `interpreted`
   with a note.
   - Citation for prose: the model returns line ranges + the first/last words of its passage; the tool resolves
     word IDs **inside those lines, in that text column** (position-constrained, so still a position-based anchor,
     not a free text search).
6. **Checks in the template** (EIRP budget, average EIRP, …), so every new document gets them. They catch values
   read from the wrong cell, the main risk of geometric parsing. Failures → back to the model (with the
   `validate` error) or to the human. Never loosen a check (CLAUDE.md rule).
7. **Validate + repair loop**: `validate`, feed errors per claim back to the model, 2–3 retries, then leave it to
   the reviewer (`not_found` + note or flagged), never weaken checks.
8. **Command**: `ai-extractor extract <pdf> --template <name> [--plan plan.json] --model ollama:<model>`, writes a
   normal extraction the viewer opens unchanged. Model backend is a setting (local or cheap API model; the latter
   gives a quality baseline).

## Where a local model will struggle

- **`not_found` (35 claims).** Saying a value is *absent* needs whole-document understanding. The pipeline can
  report "no row matched this field"; the explanation (e.g. "no AAS parameters, needs another document") is
  plan-level, by a strong model or the human.
- **Applicability decisions** (Tables 2–4 read as TDD, class → deployment mapping): plan, not per-cell.
- Model size: probably ~14–32B open-weights with ≥ 32k context for reliable structured output. Not benchmarked.

## Benchmark (already available)

- `extractions/itu-r-m2292-imt-tdd`: 387 claims with exact word IDs; 46 attribute values human-confirmed
  (`audit.jsonl`, 27 of 387 claims). `prev-extractions/` has earlier runs.
- Metric: per table claim, same value **and** same value words as the reference; separately, same contexts.

## Literature-review case (secondary)

From `extractions/kate-2026-mid60-validation` (one record per article, mostly summary text fields):
- Fixed template (`templates/lit-review.json`): fields + per-field instruction ("≤ 40 words, from abstract or
  Discussion") + section hints (`["Limitations", "Strengths and Limitations"]`).
- One model call per field on the relevant section (heading detection from font size/position in `words.json`),
  not per page. Two-column layouts: the column-following `span` helper from that build script belongs in the tool.
- Summaries are always `interpreted`; the passage highlight lets the reviewer judge them.
- Watch out for PDFs whose text is drawn as outlines (the first Kate preprint): no words, needs OCR.

## Phases

1. **Table reconstruction + value parsing, no model**, run on M.2292; measure against the 342 table claims.
   This number decides how much is left for a model before choosing one.
2. Field template + plan file format; build an M.2292 extraction from template + hand-written plan; compare.
3. Model adapter (Ollama first) for odd cells, unseen row labels and prose values, with the position-constrained
   citation resolver.
4. Validate/repair loop and the `extract` command.
5. Plan generation by a model (strong once vs local) and a second ITU/3GPP document as a cold test.

## Open questions

- Hardware available (GPU / RAM) and whether Ollama or llama.cpp is already installed → which models are realistic.
- Which documents come next (more ITU-R reports, 3GPP specs)? Decides the template's aliases and the table layouts
  to support.
- Existing table extractor vs our own grid builder (decide after trying one in phase 1).
