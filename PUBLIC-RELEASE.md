# Public release checklist

- [x] CI green on `main` (secret scan / docs / contracts / contract CLI / boundaries / typecheck).
- [x] Commercial strategy analysis moved to `mesa-pro/docs/commercial-boundary.md`.
- [x] `verify:secrets`: 1504 tracked files, no high-confidence secrets.
- [x] No MCP server/launcher source in the base tree (`git ls-files | grep -i mcp` is empty).
      The former `scripts/mcp-context.mjs` is base-only knowledge tooling and was renamed to
      `scripts/context-memory.mjs`; MCP context tools live in Pro.
- [x] `docs/requirements/open-core-split.md` §15 reviewed: repo names/visibility and the Pro boundary
      are intentional; base never imports Pro code or private keys.
- [x] `platform/claims.json` / `platform/gaps.json` reviewed: capability ledgers only; the word
      “客户” appears in generic requirement text, no customer names/data.
- [x] Contracts distribution: private release `contracts-v0.3.0` (tarball + SHA256SUMS);
      see `docs/requirements/contracts-distribution.md`. Still private/unpublished to registries.
- [ ] GitHub admin: Settings → General → Danger Zone → Change visibility → Public.
- [ ] Old `delmore7/modu`: archive (admin) after the banner commit.

## Admin actions (dimon-83 has write, not admin)

1. `delmore7/mesa` → Settings → General → Danger Zone → Change visibility → **Public**; type the repo
   name to confirm. After flip, verify:
   - `gh repo view delmore7/mesa --json visibility` → `PUBLIC`
   - `git ls-remote https://github.com/delmore7/mesa.git` works without auth
   - the latest `ci` run on `main` is green
   - `https://github.com/delmore7/mesa/releases` shows only the private contracts release if intended
2. `delmore7/modu` → Settings → General → Danger Zone → **Archive this repository** (read-only).
   The README banner points at `mesa` / `mesa-pro`.
3. Optional after flip: enable branch protection on `main` (require the `ci` check).

## What is intentionally still private

- `delmore7/mesa-pro` (MCP, license issuer, proprietary packs) and the `contracts-v0.3.0` release asset.
- `@modu/contracts` is `private` in `package.json`; distribution is the private release tarball.
