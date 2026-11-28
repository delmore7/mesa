# Public release checklist

- [x] Minimal CI green (secret scan / docs / boundaries / typecheck; run 46088154670).
- [x] Commercial strategy analysis moved to `mesa-pro/docs/commercial-boundary.md`.
- [x] `verify:secrets`: 1467 tracked files, no high-confidence secrets.
- [ ] Review `docs/requirements/open-core-split.md` §15 (repo names/private boundaries are intentional).
- [ ] Confirm `platform/claims.json` / `platform/gaps.json` contain no customer data (they are capability ledgers).
- [ ] GitHub admin: Settings → General → Danger Zone → Change visibility → Public.
- [ ] Old `delmore7/modu`: archive (admin) after the banner commit.
