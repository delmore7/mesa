# MESA cutover status

This is the **MESA base** (Apache-2.0), imported from `modu@7c21499`; MCP implementation/build/gates
have moved to `delmore7/mesa-pro`.

- `modu mcp` is a pointer: it exits 1 and tells the user to use MESA Pro's `mesa-mcp`.
- `verify:binary` / `verify:npm` are MCP-free and pass locally (50/50 and 43/43); no `modu-mcp` binary
  is produced or packaged.
- Contracts: `@modu/contracts` builds dist JS+d.ts and is distributed as the public
  `contracts-v0.7.0` release tarball (tag + SHA256); it is not published to a registry.
- Shape-first migration: plugin shape/license/migration decisions are documented in
  `docs/requirements/edition-boundary.md` and the Pro repo. Runtime migration is explicitly deferred
  (see Pro `docs/runtime-decision.md`): base still owns the approval engine, datasource adapter
  factories and cockpit data endpoints.
- Node baseline is **24+** (MBEL wasm); CI runs Node 24.
- Code namespace remains `modu` for 0.x (brand-first decision). Product name: **MESA**.
- T3 trace debt: historical migration commits lack `Claim:` refs; tracked in
  `docs/requirements/trace-debt.md` (not silently ignored).
