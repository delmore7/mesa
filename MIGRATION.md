# MESA cutover status

This is the **MESA base** (Apache-2.0), imported from `modu@7c21499` with MCP removed.

- MCP sources / build / gates moved to `delmore7/mesa-pro`; `modu mcp` is a launcher that expects
  `mesa-pro`'s `modu-mcp` on `PATH` or `MODU_MCP_BIN`.
- `verify:binary` / `verify:npm` are on-demand gates that still contain MCP-era assertions; do not run
  them until the MCP-removal follow-up lands.
- P1 (2026-11-28): `packages/contracts` started; menu + model + spec/logic/date moved; `MbelFunctionDef`
  split out so `logic/types.ts` no longer pulls wasm/kernel. Datasource pure types + operations moved;
  `RegistryFactories` stays in core (Refine DataProvider + postgrest SchemaMeta). The contracts package
  now builds `dist/` (JS + d.ts) and `npm pack` contains 30 files without raw `.ts`; shared conformance corpus in `conformance/`; still private/unpublished.
  License Ed25519 verify moved to contracts (Node crypto); server uses it, native is optional. Pack signing
  still needs migration. P2 started: `modu contract --json`, `modu license verify|show`,
  `modu validate --kind menu|datasource|model`, `modu menu replace`, `modu datasource upsert`,
  `modu spec apply`, `modu requirement submit`, `modu catalog --json`, `modu gap list|report`, and
  `modu logic apply`, `validate --kind logic`, `modu proposal submit`, and `modu build` in the server CLI/dispatcher
  (`verify:contract-cli` / `verify:gap-cli`). Remaining: work/build verbs, pack signing, distribution channel.
- Node baseline is **24+** (MBEL wasm); CI runs Node 24.
- Next: finish `@modu/contracts` extraction, add CLI read/write capability verbs, then the 1.0 namespace rename
  (`mesa` / `.mesa/` / `MESA_*`).
- Code namespace remains `modu` for 0.x (brand-first decision). Product name: **MESA**.
