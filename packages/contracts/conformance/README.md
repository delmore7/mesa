# Contracts conformance corpus

Shared cases for `@modu/contracts`; consumed by the base gate (`verify:contracts`) and intended for
MESA Pro CI to run against the same validators. This is **data, not a second implementation**.

- `menu`: `validateMenuItems` — valid arrays and invalid cases (`error` is the expected substring).
- `model`: `parseModelsFile` + `validateModelSpec` — envelope and bare-array forms.
- `datasource`: `validateDescriptorInput` — valid descriptor and rejected cases.
- `logic`: full `LogicBundle` — valid empty bundle; invalid shape cases (Pro should run these with
  `validateBundle` from the base/server context, because logic validation needs the MBEL kernel).

The cases are intentionally small and stable; add a case here before changing a contract validator,
so both repositories fail on the same input.
