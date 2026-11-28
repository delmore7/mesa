# Tenant RLS

`migration 008` enables PostgreSQL row-level security on every table that has a
`tenant_id` column. The policy is:

```sql
tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
```

## Enabling

1. Run migrations as the database owner. Migration 008 creates the
   `workflow_app` role when the current role can `CREATE ROLE`, grants it table
   and sequence access, and adds `tenant_isolation` policies.
2. Start the API with:

```bash
RLS_ENABLED=true
RLS_ROLE=workflow_app
```

3. Authenticated HTTP requests run in a transaction that executes:

```sql
SET LOCAL ROLE workflow_app;
SELECT set_config('app.tenant_id', '<tenant>', true);
```

`DatabaseService` exposes that transaction through `AsyncLocalStorage`, so
controllers and repository code use the RLS-scoped connection without passing
the tenant around.

## Verified

- `RLS_ENABLED=true` passes the full API smoke suite.
- Direct SQL as `workflow_app`:
  - tenant `1111…` → 150 instances;
  - tenant `2222…` → 0 instances.

## Boundaries

- Auth resolution and migrations/seed use the root connection (owner) before the
  request transaction starts.
- Outbox/timer workers use the root connection because they intentionally scan
  all tenants; they do not switch to `workflow_app`.
- If the app role cannot be created (non-superuser migration), create it
  separately and grant table/sequence permissions before enabling RLS.
