# packages/form-runtime

Runtime form renderer driven by `workflow-form.schema.json`.

- Shared by PC, H5 and the closed-source studio preview.
- Server is authoritative for validation and permissions; the renderer provides
  immediate feedback only.
- Uses the expression engine when the browser supports wasm js-string, otherwise
  falls back to the server batch rule endpoint.
