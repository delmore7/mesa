# Contributing

## License and sign-off

This repository is Apache-2.0. By submitting a pull request you agree to the
Developer Certificate of Origin (see [`DCO`](DCO)). Every commit must be signed
off:

```bash
git commit -s -m "feat: ..."
```

## Contract discipline

- `contracts/` is the source of truth for the public API and definition formats.
- A contract change must include updated examples and, for behavioral changes,
  at least one conformance scenario.
- Breaking changes require a new API version (`/api/v2`) or an ADR-approved
  migration; never silently change the meaning of an existing field.
- Do not add `@oct-edge-fns/*`, Deno runtime dependencies, `/wf` routes or `wf_*`
  tables to this repository. The old system is an oracle only.

## Commits

Use Conventional Commits (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`).
Keep unrelated changes in separate commits.

## Quality gates

```bash
npm run test
```

CI runs the same commands. A PR is mergeable only when contracts, conformance
schemas and lint pass.
