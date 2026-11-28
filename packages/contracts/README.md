# @modu/contracts

Pure contracts shared by the MESA base and MESA Pro.

- Source: `packages/contracts/src/**/*.ts` (relative imports only; no React/PGlite/casbin/server code).
- Build: `npm run build -w @modu/contracts` → `dist/**/*.js` + `dist/**/*.d.ts`.
- Subpaths: `menu/*`, `model/*`, `spec/*`, `mbel/*`, `logic/*`, `datasource/*`, `license/*`, `cockpit/*`, `approvals/*`.
- Conformance corpus: `conformance/contracts.json` (menu/model/datasource/logic cases; Pro CI reuses it).
- Conformance/purity gate: `npm run verify:contracts` (also builds the package and checks `npm pack` contents).

The package is `private` in `package.json` (not in a registry). Distribution is the public release
tarball (`contracts-v0.6.0`), which is intended for MESA Pro to pin and verify by SHA256.
