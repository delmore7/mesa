# Contributing

This repository is Apache-2.0. All commits require a DCO sign-off (`git commit -s`).

## Rules

- The workbench is a **client**. Permissions, final validation and state transitions
  are decided by `workflow-server`; never implement an authorization check here as
  the only gate.
- Consume the published `@workflow/sdk` and contract schemas. Do not copy schemas
  or duplicate API models.
- Do not add designer code (canvas, node palette, form canvas). That belongs to the
  closed-source `workflow-studio` repository.
- Every user-visible behavior change needs a test and, for runtime forms, a fixture
  that is also used by the server contract check.

## Quality gates

```bash
npm run check
```

CI runs the same check plus license/header hygiene.
