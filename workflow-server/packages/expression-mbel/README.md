# @workflow/expression-mbel

MBEL adapter and wasm artifact for the workflow runtime.

Status: P1 — `MbelExpressionEngine` adapter, worker isolation with wall-clock
timeout, sentinel normalization, strict undefined handling and expression-defined
functions. Browser fallback remains P4.

Rules:

- Only the MBEL **standard** dialect is exposed. Never call `eval_jexl`.
- Always pass the execution engine argument (`"walk"`).
- Normalize `$error`, `$undef`, `$inf`, `$nan` before returning to callers.
- `$undef` is an error for conditions (fail closed).
- The wasm is built from the pinned source revision in [`wasm/BUILD.md`](wasm/BUILD.md),
  not from the upstream playground artifact.
- Do not register host callbacks (`add_transform`); expression-defined functions
  are data and remain inside the budget.
- The engine runs in a worker thread. `MBEL_TIMEOUT_MS` (default 100) bounds a call;
  a timed-out worker is terminated and recreated.
- Validation performs a checked `type(...)` pass and a strict evaluation pass so a
  missing context field fails closed (`EXPR_UNDEFINED_VALUE`).
