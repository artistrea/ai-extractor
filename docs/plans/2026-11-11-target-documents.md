# Plan: target documents (extract into an existing JSON Schema, review as YAML)

Status: **done (2026-11-12)**, phases 1–5. Open items for the user are at the end of "Real run".

Real run (phase 5):
- A fresh agent (no access to SHARC or this conversation), given only the skill, the PDF and SHARC's schema, extracted
  `extractions/fcc-epfd-comments-2025-07-28` in one pass (~93k tokens, 10 tool calls): 90 records, 150 claims, 35
  outputs (5 `ngso_system`s, one per Table 5 scenario with Scenario 1 split by band, and 10 GSO links × 3 earth
  stations), 0 flagged, 80 checks pass, no OUTPUT lines.
- Compared afterwards with SHARC's `scenarios/scenario_base.yaml` (Scenario 3): the NGSO system matches (Nco 8, PFD
  −115, avoidance 2°, all four shells: planes, sats/plane, inclination, altitudes; only the shell order and the label
  "Kuiper" vs "USASAT-NGSO-8" differ). Phasing is `not_found` (it is not in the PDF; SHARC's values came from ITU data).
  GSO links: 100 fields compared, the only difference is `added_loss` 3 (the agent's reading of the document's "3 dB EIRP
  back-off") vs unset (0) in `scenario_base.yaml`. SHARC's own `exemplo_completo.yaml` uses 3.0. Earth stations match
  ("Kansas City" vs "Kansas" label).
- `extractions/fcc-scenario3.assemble.yaml` (run settings copied from `scenario_base.yaml`) → refused without the flag
  (451 unreviewed values); with `--allow-unreviewed` → `extractions/fcc-scenario3.yaml`, which SHARC (docs branch)
  loads, validates (1 system, 30 links, 4 orbits) and runs for 2 steps.
- Open for the user: (1) `added_loss` 3 vs 0. (2) Values that are in *no* document (phasing) currently fall back to the
  program's default (SHARC: 7.5°); there is no way to set them in the assemble file inside a `$from` block. Options: an
  extraction of the ITU filing data, or explicit, visible overrides in the assemble file. Not built. (3) The
  `strictRequired` relaxation for whole targets (phase 2).

Phase 4 as implemented:
- `src/assemble.js` (`assemble`, `assembleFile`), CLI `ai-extractor assemble <file> [--out] [--allow-unreviewed]`.
  The assemble file is `{ target: <$id>, document: … }`. `{ $from: <slug>, output?: <id> }` mappings anywhere under
  `document` are replaced by the output's value (`output` may be omitted when the extraction has one output). Any
  other `$` key is an error.
- Gate (user decision): every attribute of every record in the output's tree must be confirmed by a person,
  including values left out as not found (leaving one out is also a claim). `--allow-unreviewed` lifts only
  that requirement. Flagged, rejected (incorrect, with or without a correction) and changed-since-review values,
  and outputs with target errors, are always refused. Problems come with viewer links.
- The whole document is validated against the target root (`#`) with the same target Ajv. Extractions must use
  byte-identical copies of the target (same sha256) and a target with the assemble file's `$id`.
- Output: the edited `document` node, so the person's comments and formatting of hand-written parts are kept,
  with a provenance comment above each replaced block and a header listing the extractions (plus a warning
  line when unreviewed values were allowed). Nothing is written to the extractions.
- Checked with SHARC (docs branch, its own `.venv`): an assembled file loads, passes `validate("ngso2gso")` and runs
  2 steps.

Phase 3 as implemented:
- Third view "YAML" (`#/y/<slug>/<output>/<record>%2F<field>`), the default for extractions with outputs. Their last
  view is remembered separately (`ai-extractor.view.typed`), so flat extractions keep their own default. `V` cycles
  YAML → by source → by record.
- Rows are proxies of the record's attributes (`Object.create`, `id` = `<record>/<field>`, `field` = the field id), so
  review state, sources, menu, `y`/`n`/`r`, `D` and `U` work unchanged. `actions.js` posts uses with
  `attr.field ?? attr.id`. `MENU_ITEMS.yaml` = the record view's items.
- The pane is the output's YAML line by line, indentation kept, keys tinted. Value lines are rows (marker number, note
  and check badges, status pill, review badge, ⋯). Structure lines are plain text, and so are values hidden by
  filters (kept dim so the YAML still reads whole). Hovering a list item / nested object line shows that record's
  name and outlines its own sources.
- Output picker (select + ‹ › / `[` `]`) when there are several outputs. Target errors are listed above the YAML.
- The record picker groups typed records by type name (when a record has no `group`).
- Checks are not listed in the YAML view (the ✓/✗ badges on rows are); the record view still lists them.

User decisions on 2026-11-12 (answers to the open questions):
- `assemble` requires every value confirmed by default; a flag explicitly turns that off (instead of `--confirmed-only`).
- `null` is a real value, different from not found / not applicable / flagged.
- The real run's extraction, assemble file and assembled YAML go in this repo's gitignored `extractions/`. The source
  is `~/Downloads/2025-07-28 - FCC - EPFD - Comments.pdf`; the extraction runs in a fresh agent context and is compared
  with SHARC's own parameters (taken from the same document) only afterwards. SHARC must be able to load the output.

Phase 2 as implemented:
- `src/outputs.js`: `buildOutputs` (claim values in target property order; not_found / not_applicable left out; explicit
  null written; flagged values written with a `# flagged: …` comment), Ajv against the output's type
  (`targetValidator` in `src/schema.js`, one Ajv per target sha), `toYaml` (scalar lists inline) and `exportYaml`.
- `review.outputs[]` = `{ id, record, type, value, errors: [{ path, message }], yaml, lines }`. `lines` =
  `{ line, end, path, record, field, claim }` for values and `{ line, end, path, record, child: true }` for child
  records (0-based; a list item's first value shares its line with the child entry).
- Output errors are printed by `validate` as `OUTPUT` lines but don't fail it (the extraction is fine; the document just
  doesn't give a complete object).
- **Null as a value:** in a typed field whose target property accepts null, `value: null` (without a declared status)
  is a real value. It needs a note (null never appears literally) and is then `interpreted`. For other fields null
  still means "use not_found / not_applicable".
- **Strictness:** whole-target validation turns Ajv's `strictRequired` back off (its default). SHARC's schema uses the
  standard `if: … then: { required: [selection_strategy] }`, and that lint rejects it. It only checks how the schema is
  written, and every data check is unchanged. Field schemas keep full strict mode. *Confirm with the user.*
- Export: `--format yaml [--output <id>]`, `GET …/export.yaml`, toolbar YAML button (typed only), YAML in the frozen
  HTML export; the JSON export gains `outputs` (`{ id, record, type, value, errors }`).

Phase 1 as implemented:
- `src/targets.js`: `declareTargets`, `makeTypeResolver` (type ref → fields, child slots, required), `inlineRefs`,
  `loadTargets` (Node; path must stay inside the extraction folder, sha256 recorded). `validate.js` runs in typed
  mode when `targets` is present.
- Field ids use the **short type name** (last pointer segment: `orbit.inclination_deg`). Two types with the
  same short name in one extraction are an error; there is no way to rename them yet. Only types that some record
  or check uses produce fields (`review.fields`, in first-use order); each has `type` and `property`.
- A field's schema is the property schema with local `$ref`s inlined. `title`/`description`/`unit` move to the
  field. A `$ref` with only annotations beside it is merged; with other keywords it becomes `allOf`. External and
  recursive refs inside a field are errors. SHARC's schema compiles under strict Ajv as it is (six types checked).
- A type must be named by its own pointer (`sharc#/$defs/system`), not a pointer to a `$ref`. Children are
  checked by type, single parent, no self or cycles. An output must be a root. A record that is neither an output
  nor a child is a warning, and so is an extraction with no outputs.
- Checks: `for` is the full type ref (same form as records) and is required in typed extractions; refs are
  property names. `review.checks[].fields` stay declared field ids, so the viewer highlights as before.
- Use fingerprints of typed records add `type` and `parent` (flat extractions unchanged).
- `review.json` adds `targets` (no schema body), `types`, `outputs` (`{ id, record, type }`, not built yet),
  `records[].type/children/parent` and `attributes[].property`.
- Export: JSON lists only the record's type's fields. CSV and the export Schema refuse typed extractions; the
  viewer and the HTML export leave them out. `schema/extraction.schema.json` describes the new keys.
- Tests: `test/targets.test.js` (synthetic target, not SHARC's). End to end: a synthetic USASAT filing PDF with
  the real SHARC schema validates, exports to JSON/HTML, and renders in both existing views.

## Why

The first real follow-up use case is SHARC simulation parameters (`ngso2gso` input files, schema and examples in
`~/projects/Radio-Spectrum/SHARC`, branch `docs/ngso2gso-params`, `scenarios/ngso2gso_docs/`). The person who
uses the data is a programmer. They know the simulator's YAML, not our "readable" record rows. Two things follow:

1. **The output must be the program's real input format.** It should be nested, valid against the program's own
   JSON Schema, and runnable as it is. A flat table of records × fields that someone still has to copy by hand
   into a YAML file isn't enough.
2. **The review pane should show that format.** The right side shows the YAML itself, and each value that came
   from the PDF keeps its marker, arrow, status and review badge.

## Decisions (with the user, 2026-11-11)

- **The real target file, not a YAML rendering of flat records.**
- **One PDF per extraction (no multi-PDF yet).** A single PDF must not be forced to cover the whole target file.
  An NGSO filing may or may not contain GSO earth-station data, for example. So **an extraction fills parts of
  the target schema (its `$defs`), not the whole document.**
- **An extraction can have several outputs** (option (a)). One filing can give an `ngso_system` and,
  if it has the data, a `gso_link`, from a single agent run and a single review list.
- **The whole file is built in a separate, thin step** (`assemble`). That step holds the run settings that
  no PDF gives (`seed`, `max_t_s`, `batch_size`, `selection_strategy`…). Extractions hold no hand-typed constants.
  Every value in an output is a claim; a value the document doesn't give is `not_found`.
- Not decided yet: whether `assemble` accepts values nobody has reviewed (see Open questions).

## Design

### Targets and typed records

The template idea from the discussion (a YAML skeleton with `{ claim: … }` holes) ran into a limit in the current
model: `fields` are declared once and **every record gives every field**. An orbit shell and an NGSO system have
different fields. A template would also restate, field by field, types the target schema already has.

So instead, **records are typed by the target schema**, and the "template" is just the record tree:

```jsonc
// extraction.json (new keys; contexts/claims unchanged)
{
  "targets": [
    { "id": "sharc", "schema": "targets/ngso2gso_params.schema.json" }   // copied into the extraction dir
  ],
  "records": [
    { "id": "usasat-8", "type": "sharc#/$defs/ngso_system",
      "values":   { "label": "c-label", "n_co_channel": "c-nco", "gso_protection_avoidance_angle": "c-gpa" },
      "children": { "tx_model": "usasat-8-tx", "orbits": ["shell-8a", "shell-8a-2", "shell-8b", "shell-8c"] } },
    { "id": "usasat-8-tx", "type": "sharc#/$defs/tx_model",
      "values": { "model": "c-model", "pfd_at_ref_bandwidth_dBW_m2": "c-pfd" } },
    { "id": "shell-8a", "type": "sharc#/$defs/orbit",
      "values": { "n_planes": "c-8a-planes", "sats_per_plane": "c-8a-spp", "inclination_deg": "c-8a-inc", ... } }
  ],
  "outputs": [
    { "id": "ngso", "record": "usasat-8" },
    { "id": "gso-miami", "record": "jupiter-97w-miami" }   // only if the filing has it
  ]
}
```

Rules:

- **Fields come from the target.** For a record of type `T`, each property of `T` whose schema isn't an
  object (or an array of objects) is a field. Its id is the property name. Its schema is the property's schema
  (`$ref` into the target, compiled by Ajv). Its name/description come from the property's `title`/`description`,
  and its unit from a `unit` keyword if the target has one (SHARC puts units in property names, so it has none).
  Claims name their field as `<type>.<property>`, e.g. `sharc#/$defs/orbit.inclination_deg`. There is a short
  alias if that's too long; the alias format is decided in phase 1.
- **Object properties are child records** (`children`), whether they `$ref` a def or are inline objects (the
  type is then the JSON pointer to that schema). An array of objects is a list of child records. Records form a
  tree: a child has exactly one parent. A cycle or a shared child is a structural error, and a typed record
  that's neither an output nor anyone's child is a warning.
- **Coverage follows the target's `required`, not "every field".** Required properties must be given (as a
  claim, possibly `not_found`). Optional properties may be left out, which means "not extracted". In the output,
  a left-out property is simply absent, so the program's own default applies, which is what SHARC wants for
  `center_freq_GHz`.
- **Null values are left out of the output.** A claim that is `not_found` or `not_applicable` (value `null`)
  produces no key. If that key is required, the output fails target validation (below). That's the intended
  signal: the PDF lacks a required value.
- Flat extractions (top-level `fields`, untyped records, e.g. M.2292) keep working unchanged. An extraction
  either uses `fields` or `targets`. Mixing them in one extraction is an error for now.
- **Checks** get an optional `for: "<type>"`. Refs resolve to that type's fields, and the check runs on each
  record of that type (e.g. `perigee_alt_km <= apogee_alt_km` for every orbit). Untyped checks stay as they are.
  Still per record only: no cross-record checks.
- **The target schema is copied into the extraction** (`targets/…`, sha256 recorded in `review.json`), so
  reviews, `validate` and the frozen HTML export never depend on another repo's working tree. Ajv loads it under
  its own `$id`. It must compile under our strict Ajv. Check SHARC's schema in phase 1; if strict mode rejects
  something legitimate, *ask* before loosening anything.

### Outputs

- `validate` builds each output: it starts at the output record, puts claim values at their properties and
  child records at theirs, then validates the result with Ajv against the record's type. **Target-schema
  errors are not structural errors.** The extraction is still valid; it just doesn't give a complete
  `ngso_system`. They're stored in `review.outputs[i].errors`, printed by `validate`, shown in the viewer, and
  they block `assemble`.
- Values are the claim values. A human correction (`claim.review.correction`) is **not** used in the output
  (it isn't sourced). It is still printed and shown, and it blocks `assemble` the same way a rejection does.
- `review.json` gains `outputs: [{ id, record, type, value, errors, yaml, lines }]`:
  - `yaml` is the text from the `yaml` package (new dependency; eemeli/yaml, the standard JS YAML library).
  - `lines` maps each scalar line to `{ path, record, field }` (from the document's node ranges).

  Because the server does this work, the viewer needs no YAML library, and the frozen export keeps working.
- `export --format yaml` writes the outputs (one YAML document per output, `---` separated, a comment naming
  each). `--output <id>` picks one. `export --format json` gains `outputs`.

### Viewer: YAML view

- **A third view, "YAML", next to *by source* and *by record*** (tab + `V` cycles; URL `#/y/<slug>/<output>/<path>`).
  It's the default view for extractions that have outputs.
- The pane is the output's YAML, monospace, with the line structure kept. An output picker works like the
  record picker (`[`/`]`) when there is more than one output. Each line with a value is a row keyed by
  `(record, field)`, the same key as a record-view row. Markers, arrows, popups, `D`, the ⋯ menu and the keys
  (`y`/`n`/`r`) are reused through `items(state)` / `itemById`, with no new review events and no new endpoints.
  Verdicts are the existing claim + use verdicts.
- Structure lines (keys of child objects, `- ` list items) have no marker. A list item / child object line can
  show the child record's combined review state on hover, nothing more (user asked for an uncluttered UI).
- Statuses show as the usual badge at the end of the line, right-aligned so the YAML stays readable. A
  property that is left out shows nothing, because the line doesn't exist. Required-but-null values make the
  output invalid, and the errors list sits above the YAML with each error linked to its path.
- *By record* lists the records grouped by type. *By source* is unchanged.

### `assemble`: the whole target file

Lives in the consuming project (e.g. SHARC), written by a person:

```yaml
# scenarios/usasat8_vs_gso.assemble.yaml
target: https://sharc.local/schemas/ngso2gso_params.schema.json
document:
  ngso2gso:
    version: 2
    scenario_name: usasat8_vs_gso
    seed: 125
    max_t_s: 1000000.0
    selection_strategy: RAND
    minimum_elevation: 35.0
    ngso_systems:
      - { $from: usasat-ngso-8, output: ngso }
    gso_links:
      - { $from: usasat-ngso-8, output: gso-miami }
      - { $from: jupiter-97w-link-budget }        # output may be omitted when there is exactly one
```

`ai-extractor assemble <file> [-o out.yaml] [--extractions <dir>]`:

- Replaces each `{ $from, output? }` with that output's value. `$`-prefixed keys are reserved, so a real key
  named `from` can't be mistaken for a reference.
- Validates the whole document against `target` (resolved from the extractions' copied schemas, which must
  all have the same sha for that `$id`; otherwise it's an error).
- **Refuses** if any referenced output has target errors, or uses a claim/use that is `rejected`, `outdated`
  or `flagged`, or has a correction. The message lists each one with its viewer URL.
- Writes a provenance comment above each `$from` block (`# from usasat-ngso-8/ngso: 41 values, 39 confirmed,
  2 unreviewed`) and a header that names the assemble file. The output is a normal YAML file; SHARC needs no
  change.
- Writes nothing to the extractions (review stays human-only; `assemble` only reads).

## Phases

1. **Targets + typed records** (`src/validate.js`, `src/schema.js`, new `src/targets.js`): `targets`, record
   `type`/`children`, derived fields, coverage by `required`, tree checks, checks `for`. Tests use a small
   synthetic target schema in `test/fixtures/` (not SHARC's), and SHARC's schema is checked by hand against strict
   Ajv. `review.json` carries the derived field declarations (with `$ref`s resolved inside the target, so the
   browser's `shapeOf` sees plain schemas).
2. **Outputs**: build + Ajv against the type, `review.outputs` with `yaml`/`lines`, `export --format yaml`, JSON
   export `outputs`. `yaml` dependency.
3. **Viewer YAML view**: tab, rendering, line rows on the existing items/markers/menu/keys, output picker, errors,
   record view grouped by type. Screenshots with `scripts/screenshot.mjs`. Frozen HTML export still works.
4. **`assemble`**: CLI + library function, refusal rules, provenance comments. Tests with two synthetic
   extractions.
5. **Skill + README**: how to choose record types from a target, `not_found` vs leaving an optional property out,
   one run per PDF with several outputs, and when a value isn't in the document at all (`not_found` + note; the
   assemble file supplies run settings). Then a real run on a USASAT-NGSO-8 filing PDF (**the user needs to
   provide it**), assembled with a GSO link from the same or another document.

## Open questions

- ~~Field-id alias~~: decided in phase 1, short type name (`orbit.inclination_deg`), error on clash.
- **Unreviewed values in `assemble`:** allow with a count in the provenance comment (proposed), or require every
  value confirmed (`--confirmed-only` flag either way)? Ask the user before phase 4.
- **Null that means something:** SHARC uses `null` on purpose in places (`alt_m: null` = take altitude from
  topography, `t_max: null` = no limit). With "null claims are left out", a document that explicitly says
  "altitude from terrain data" can't produce `null`. Only matters if a real document says so; revisit then.
- **Scenario view** (the assembled file in the viewer, each `$from` block linking to its extraction) and
  **multi-PDF extractions**: not in this plan.
- **Units:** SHARC fixes units in property names (`perigee_alt_km`). A document giving metres means a `computed`
  claim (unit conversion, with a note), as today. Nothing new, but the skill should say it.
