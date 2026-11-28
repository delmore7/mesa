# Conformance

Semantic scenarios shared by the legacy implementation (oracle) and the new
`workflow-server` implementation. The harness is intentionally independent of
either codebase: it speaks HTTP, normalizes responses into one vocabulary, and
compares observations.

The oracle is **not** the specification. Scenarios encode the frozen contract;
running them against the legacy system records where the old behavior diverges.
Those divergences must be resolved in favor of the contract, not copied.

## Layout

```
conformance/
  schema/scenario.schema.json   scenario suite schema (JSON Schema 2020-12)
  fixtures/default.json         people directory used by all suites
  scenarios/*.yaml              semantic scenarios (30)
  runner/load.mjs               load + schema validation
  runner/check.mjs              static checks (ids, actors, required fields)
  runner/normalize.mjs          status/action/error normalization
  runner/oracle.mjs             legacy `/wf` HTTP adapter
  runner/run.mjs                execute suites, write observations
  runner/compare.mjs            diff two observation trees
  observations/<adapter>/       generated observations (git-ignored by default)
```

## Commands

```bash
npm run conformance:check
npm run conformance:oracle
npm run conformance:oracle -- --suite=expense --scenario=expense-happy-path
npm run conformance:contract
npm run conformance:contract -- --suite=expense --base-url=http://127.0.0.1:8090
npm run conformance:compare -- observations/oracle observations/contract
```

`conformance:oracle` expects the legacy dev host:

```bash
cd ../oct-edge-functions
PORT=18082 DENO_ENV=development deno run --allow-all dev-host/main.ts
```

`conformance:contract` runs the same suites against a live `workflow-server`:

```bash
npm run dev:pg &
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
PORT=8090 AUTO_MIGRATE=true SEED_DEMO=true AUTH_DEV_SECRET=dev-secret \
RATE_LIMIT_MAX=100000 npm run start -w @workflow/api
npm run conformance:contract   # default base URL http://localhost:8090
```

The contract adapter (`runner/contract.mjs`) provisions fixtures and suite
definitions (`definitions/*.json`) through the public API, resolves
`source:"user"` refs to real user ids, computes oracle-derived form fields
(`leave.days`, `procurement.totalCost`), and expresses the oracle's
「相同申请去重」 via `businessKey` (stable hash of the start data plus a per-run
nonce; the server enforces per-definition uniqueness over running instances).
Pass `--strict` in CI: it exits 1 on any deviation (current baseline: 30/30
scenarios, 236 checks, 0 deviations).

Options:

| Option | Meaning |
| --- | --- |
| `--base-url=<url>` | Adapter base URL (default `http://localhost:18082`, or `ORACLE_BASE_URL`) |
| `--suite=<name>` | Run one suite; repeatable |
| `--scenario=<id>` | Run one scenario; repeatable |
| `--no-reset` | Keep existing oracle runs instead of `POST /wf/_demo/reset` |
| `--out=<dir>` | Observation directory (default `observations/<adapter>`) |
| `--strict` | Exit 1 when contract expectations fail |

Without `--strict` the runner exits 0 after writing observations even when
there are deviations. This is deliberate during the P0 Oracle phase: the output
is a deviation report. Use `--strict` against the new implementation.

`compare` exits 1 with `--strict` when two observation trees differ.

## Scenario format

```yaml
schemaVersion: "1.0"
suite: expense
fixtures: default
scenarios:
  - id: expense-happy-path
    title: 费用报销两级审批通过
    definition: expense-approval
    start:
      actor: u1
      data: { applicant: u1, type: travel, reason: ..., amount: 860, backup: u5 }
      expect: { status: running, currentNodeId: approve-mgr }
    steps:
      - id: manager-approves
        action: approve
        actor: u5
        opinion: 同意
        expect: { status: running, currentNodeId: approve-fin }
    expect:
      status: completed
      currentNodeId: end
      timelineActions: [started, approved, approved, cc, completed]
      views:
        u5: { done: true, todo: false }
```

- `steps[].node` is optional; the adapter uses the instance's current node.
- `expect.error` is a canonical error code, or `null` when no error is expected.
- `expect.timelineActions` is the **entire** normalized timeline; use
  `timelineIncludes` for partial assertions.
- `expect.views` is evaluated against this scenario's instance only, so demo
  seed data and other scenarios do not interfere.
- `action: start` inside `steps` re-submits the start request; it does not
  replace the scenario instance.
- `action: view` checks inbox membership (`expect.included`).
- `context.applicantSub` documents the token subject the new implementation
  should use. The oracle has no auth, so its `data.applicant` stands in for the
  token subject; the contract implementation must take the applicant from the
  token, not from form data.

## Normalization

Instance statuses: `waiting|active|running|pending → running`, `terminated →
cancelled`, everything else passes through.

Timeline actions: `submit|start → started`, `approve → approved`, `reject →
rejected`, `complete → completed`, `cancel → cancelled`, `withdraw →
withdrawn`, `modify → modified`, `transfer → transferred`; `cc`,
`add-signatory`, `remove-signatory`, `withdraw-approval` pass through.

Canonical error codes used by scenarios:

| Code | Meaning |
| --- | --- |
| `OPINION_REQUIRED` | The approval node requires an opinion |
| `NOT_PENDING_APPROVER` | Actor is not the current approver/pending signer |
| `INSTANCE_STATE_CONFLICT` | Action is invalid in the current instance state |
| `FORBIDDEN` | Actor may not perform the action on this instance |
| `VALIDATION_ERROR` | Request or form data failed validation |
| `DUPLICATE_INSTANCE` | Deduplication (`settings.dedup`) rejected the start |
| `UNSUPPORTED_OPERATION` | Operation not supported for this node/workflow |
| `NOT_FOUND` | Instance or resource not found |

The contract implementation may return its own `Problem.code`; the adapter
prefers a string `code` from the response body, so those codes should match the
table above.

## Known oracle deviations (recorded by this harness)

These are intentional mismatches; scenarios assert the contract behavior.

1. Wrong approver is accepted at `expense-approval.approve-mgr`; contract
   returns `NOT_PENDING_APPROVER`.
2. `reject` without `target` rolls back and stays running; contract terminates
   the instance as `rejected`.
3. `transfer` / `add-signatory` / `remove-signatory` only work on `sequence`
   nodes; contract allows them on any approval node.
4. A completed instance can still be withdrawn within the configured window;
   contract only allows withdrawal while running.
5. `settings.dedup=once` is not enforced; contract returns
   `DUPLICATE_INSTANCE`.
6. Unknown form fields are accepted; contract returns `VALIDATION_ERROR`.
7. `modify` (销假) exists only in the legacy implementation and is not part of
   the frozen contract yet; it is excluded from the scenarios until the
   contract adds it.
8. `>3` day leave routes directly to HR and bypasses the manager node. This is
   a property of the imported definition, not a runtime deviation; the scenario
   asserts the definition's routing.

## Adding scenarios

1. Add a scenario to the relevant suite (or a new suite file).
2. Use fixture people from `fixtures/default.json`; add new people there.
3. Run `npm run conformance:check`.
4. Run against the oracle and inspect the observation under
   `observations/oracle/<suite>/<id>.json`.
5. If the oracle disagrees with the contract, document the deviation here and
   encode the contract expectation — do not weaken the expectation.
