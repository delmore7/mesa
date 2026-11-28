# MESA cutover status

This is the **MESA base** (Apache-2.0), imported from `modu@7c21499` with MCP removed.

- MCP sources / build / gates moved to `delmore7/mesa-pro`; `modu mcp` is a launcher that expects
  `mesa-pro`'s `modu-mcp` on `PATH` or `MODU_MCP_BIN`.
- `verify:binary` / `verify:npm` are on-demand gates that still contain MCP-era assertions; do not run
  them until the MCP-removal follow-up lands.
- P1 (2026-11-28): `packages/contracts` started; menu + model + spec/logic/date moved; `MbelFunctionDef`
  split out so `logic/types.ts` no longer pulls wasm/kernel. Datasource descriptor is still coupled to
  `@refinedev/core` (DataProvider) and `postgrest/types.ts` (SchemaMeta), so it needs decoupling first.
  Remaining: datasource/pack/license, package build/publish, CLI verbs.
- Next: finish `@modu/contracts` extraction, add CLI read/write capability verbs, then the 1.0 namespace rename
  (`mesa` / `.mesa/` / `MESA_*`).
- Code namespace remains `modu` for 0.x (brand-first decision). Product name: **MESA**.
