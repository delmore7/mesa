# Public release checklist

- [x] CI green on `main` (secret scan / docs / contracts / contract CLI / boundaries / typecheck).
- [x] Commercial strategy analysis moved to `mesa-pro/docs/commercial-boundary.md`.
- [x] `verify:secrets`: 1504 tracked files, no high-confidence secrets.
- [x] No MCP server/build source or `modu-mcp` artifact remains in the base tree; docs may mention
      the historical migration. `modu mcp` only points to MESA Pro.
- [x] `docs/requirements/open-core-split.md` §15 reviewed: repo names/visibility and the Pro boundary
      are intentional; base never imports Pro code or private keys.
- [x] `platform/claims.json` / `platform/gaps.json` reviewed: capability ledgers only; the word
      “客户” appears in generic requirement text, no customer names/data.
- [x] Contracts distribution: public release `contracts-v0.7.0` (tarball + SHA256SUMS);
      see `docs/requirements/contracts-distribution.md`. Not published to a registry.
- [ ] GitHub admin: Settings → General → Danger Zone → Change visibility → Public.
- [ ] Old `delmore7/modu`: archive (admin) after the banner commit.

## Admin actions (done 2026-11-28)

1. `delmore7/mesa` → public; verified anonymously (visibility=PUBLIC, Apache-2.0, README/asset 200).
2. `delmore7/modu` → archived; verified `isArchived: true`.
3. Optional: enable branch protection on `mesa` `main` (require the `ci` check).

## What is intentionally still private

- `delmore7/mesa-pro` (MCP, license issuer, proprietary packs).
- `@modu/contracts` is `private` in `package.json` (not in a registry). Because `mesa` is public, the
  `contracts-v0.7.0` release asset is public too; contracts are Apache-2.0 and meant to be consumable.
