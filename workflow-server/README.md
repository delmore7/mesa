# workflow-server

Open-source workflow runtime and management API for the approval-workflow product.

- **License**: Apache-2.0
- **Runtime**: Node.js 24 + TypeScript + NestJS (Fastify) + PostgreSQL + Kysely
- **Contract**: OpenAPI 3.1 in [`contracts/openapi.yaml`](contracts/openapi.yaml)
- **Status**: P1 in progress — contracts, conformance harness, runnable runtime
  slice, draft/publish authoring APIs, directory lookups, MBEL expression
  endpoints, transfer/signatory/withdraw-approval/comment/urge actions,
  Provider admin/runtime switching, the outbox worker, approval timers,
  parallel/join (including nested), integration nodes, multi-channel
  notifications and admin-lite. An offline H5 bundle remains next.

## What is open

This repository owns the runtime, the management API, identity/permission plumbing,
dictionary and provider integration, the admin-lite backend, and the public contracts.
The process designer and form designer are closed-source and live in a separate
repository; they only consume the contracts published here.

See [`docs/boundary.md`](docs/boundary.md) for the exact boundary and the non-goals.
The data model is in [`docs/architecture/erd.md`](docs/architecture/erd.md) and the
authorization rules in [`docs/architecture/permissions.md`](docs/architecture/permissions.md).
Integration readiness (what an external host can rely on today, and what is untested)
is in [`docs/integration-readiness.md`](docs/integration-readiness.md).

## Layout

```text
apps/api                 NestJS HTTP application (Fastify)
packages/engine          definition graph, form validation, safe expression subset
packages/persistence     Kysely schema, migrations, demo seed
packages/providers       directory providers: local PG + HTTP REST adapter (retry/circuit breaker)
packages/expression-mbel MBEL wasm worker adapter (source-built v0.3.7)
contracts/               OpenAPI + JSON Schemas + examples (source of truth)
conformance/             language-neutral scenarios and oracle harness
deploy/                  local PostgreSQL compose file
docs/                    boundary, ERD, permission matrix, integration readiness
```

## Quick start

### 1. PostgreSQL

```bash
docker compose -f deploy/docker-compose.yml up -d
```

Without Docker, a local test database can be served by PGlite:

```bash
npm install
node scripts/dev-pg.mjs   # listens on 127.0.0.1:5432
```

### 2. Migrate and seed

```bash
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
npm run build
npm run db:migrate
npm run db:seed
```

The demo tenant is `demo` with users u1 (李尔), u2 (王明), u3 (张三),
u4 (李四), u5 (陈强), the form `expense-form@1.0.0`, the definition
`expense-approval@1.0.0`, and the `expense_type` dictionary.

### 3. Run

```bash
DATABASE_URL=... PORT=8080 AUTO_MIGRATE=false SEED_DEMO=false npm run api:start
```

Development watch mode:

```bash
DATABASE_URL=... npm run api:dev
```

### 4. Token and smoke test

```bash
npm run api:token -- u1       # HS256 dev token, 12h
npm run api:smoke             # start → approve → complete against :8080
```

`AUTH_DEV_SECRET` defaults to `dev-only-secret-change-me` outside production.
For OIDC, set `AUTH_JWKS_URL`, `AUTH_ISSUER` and (optionally) `AUTH_AUDIENCE`;
`AUTH_ALGORITHMS` defaults to `RS256,ES256` when a JWKS URL is configured and to
`HS256` otherwise. HS256 cannot be combined with `AUTH_JWKS_URL`. Production
rejects the default dev secret. `AUTH_TENANT_CLAIM` (default `tid`) selects the
tenant claim and supports dotted paths; `AUTH_ROLE_CLAIM` (optional, e.g.
`realm_access.roles`) maps verified token roles to local role codes before
loading permissions. Per-tenant RLS remains on the P1 list.

## Attachment storage

Attachment binaries never enter PostgreSQL: `workflow_attachments` stores metadata
only and the bytes live behind a storage driver selected by
`ATTACHMENT_STORAGE`.

| Driver | When to use | Key settings |
| --- | --- | --- |
| `local` (default) | single node, development, zero dependencies | `ATTACHMENT_DIR` |
| `s3` | shared/HA deployments, backups, object lifecycle | `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` |

`s3` talks the S3 protocol, so it works with [Silo](https://github.com/pgsty/silo)
(the maintained MinIO fork distributed as `pgsty/silo`), MinIO and AWS S3. Path-style
addressing (`S3_FORCE_PATH_STYLE=true`) is the default because Silo and MinIO
serve buckets by path rather than wildcard DNS. Each object records its driver in
`workflow_attachments.storage_kind`, so switching drivers keeps old objects
readable and deletable through the fallback driver.

Local Silo, then the API pointed at it:

```bash
docker run -d --name silo -p 9000:9000 -p 9001:9001 \
  -e MINIO_ROOT_USER=silo-admin -e MINIO_ROOT_PASSWORD=silo-dev-password \
  -v "$PWD/silo-data:/data" \
  docker.io/pgsty/silo:RELEASE.2026-10-26T00-00-00Z server /data --console-address ":9001"

ATTACHMENT_STORAGE=s3 \
S3_ENDPOINT=http://127.0.0.1:9000 \
S3_ACCESS_KEY_ID=silo-admin S3_SECRET_ACCESS_KEY=silo-dev-password \
S3_BUCKET=workflow-attachments \
npm run api:start
```

`S3_CREATE_BUCKET=true` (default outside production) creates the bucket on boot;
`S3_PREFIX` nests objects under a key prefix. `GET /readyz` reports the driver and
its reachability as `attachments:local` / `attachments:s3`. Compose runs Silo under
the `s3` profile: `docker compose -f deploy/docker-compose.yml --profile s3 up -d`.

Uploads require `attachment:write`, a visible instance and a **running** instance;
downloads and listings require `attachment:read` plus instance visibility (other
callers get 404). The uploader can delete their own attachment at any time;
tenant-scoped callers can delete any attachment on a running instance. Deletes
write an `attachment.delete` audit event.

## API surface in the P0 slice

- `GET /healthz`, `GET /readyz`
- `GET /v1/me`, `GET /v1/me/permissions`
- `GET/POST /v1/definitions`, `GET /v1/definitions/{key}`, versions. The list
  accepts `category`, which matches a slash path and its whole subtree
  (`财务类` also returns `财务类/报销管理`)
- `POST /v1/definitions/{key}/versions`, `PUT`/`DELETE .../versions/{v}`,
  `POST .../validate|publish|deprecate|archive` (`If-Match` for draft edits)
- `GET/POST /v1/forms`, versions, draft/publish/archive
- `GET /v1/dictionaries`, `GET /v1/dictionaries/{code}/items`
- `GET /v1/directory/users|roles|org-units|org-units/tree`
- `POST /v1/attachments` (raw upload), `GET /v1/attachments?instanceId=`,
  `GET /v1/attachments/{id}`, `.../meta`, `DELETE /v1/attachments/{id}`
- `GET/PUT /v1/admin/providers`, `POST /v1/admin/providers/{kind}/test`
- `GET /v1/admin/outbox`, `POST /v1/admin/outbox/drain`
- `GET /v1/admin/timers`, `POST /v1/admin/timers/drain`
- `GET/POST /v1/admin/notification-channels`, `PUT/DELETE /{id}`, `POST /{id}/test`
- `GET /v1/admin/audit-events` (filters: actorId, resourceType, resourceId, action, from, to)
- `POST /v1/admin/audit-events/archive` (move events older than N days)
- `GET /v1/admin/metrics` (tenant operational overview)
- `POST /v1/instances` (supports `Idempotency-Key`)
- `GET /v1/instances` (`bucket=todo|initiated|cc|done|all`)
- `GET /v1/instances/{id}`, `/form`, `/tasks`, `/timeline`, `/cc`
- `POST /v1/instances/{id}/actions/approve|reject|withdraw|cancel`
- `POST .../actions/transfer|add-signatory|remove-signatory|withdraw-approval|urge`
- `POST /v1/instances/{id}/comments`
- `GET /v1/tasks`, `GET /v1/tasks/{id}`
- `GET /v1/workbench/summary`
- `GET /v1/notifications` (pending tasks + unread CC)
- `POST /v1/expressions/validate|evaluate` (MBEL wasm worker)
- Outbox worker (2s poll, webhook delivery, exponential retry, max 5 attempts)
- Approval timers (remind/reschedule, escalate by role/initiator/form field)
- Notification channels: webhook, Feishu, WeCom, DingTalk and email gateway,
  with event filters, templates and outbox delivery

The full engine capability matrix (control flow, org-depth assignees, task
runtime, time & events, versioning/migration, observability) lives in
`docs/capabilities.md`. Recent additions: org-leader assignees
(`initiatorLeader`/`orgUnitLeader`), instance suspend/resume, instance drafts,
running-instance version migration, schedule & HMAC-verified webhook triggers,
integration response write-back, per-node metrics with SLA overdue counts,
instance archival, stale-lease recovery, forward-cycle & conditional-parallel
design-time validation. Remaining gaps live in `docs/status.md` and
`docs/integration-readiness.md`:
external/dictionary assignee providers are wired to named HTTP identity
providers, idempotency coverage spans authoring/provider/comment/urge as well,
and conformance `--adapter=contract` runs the full 30-scenario suite against a
live server. Audit query UI and version diff are workbench/studio concerns.

## Contracts
- `packages/sdk`: generated TypeScript client pinned to `contracts/openapi.yaml`
  (regenerate with `npm run gen:sdk`; ships `CONTRACT_VERSION` and one method
  per operation).

## Contracts

```bash
npm run contracts:check   # schemas, examples, MBEL expression checks
npm run contracts:lint    # OpenAPI 3.1 references + Redocly lint
```

## Conformance

`conformance/` contains language-neutral scenarios. The old
`oct-edge-functions` implementation is used only as a black-box oracle; its code
is not copied here.

```bash
npm run conformance:check
npm run conformance:oracle -- --scenario=expense-happy-path
npm run conformance:compare -- observations/oracle observations/contract
```

The oracle run writes normalized observations plus a deviation report under
`conformance/observations/oracle/`. Known contract-vs-legacy differences are listed in
[`conformance/README.md`](conformance/README.md).

## Development database caveat

PGlite serves a single logical connection, so run the API with
`DB_POOL_MAX=1` and short pool timeouts when using `scripts/dev-pg.mjs`:

```bash
DB_POOL_MAX=1 DB_IDLE_TIMEOUT_MS=5000 DB_CONNECT_TIMEOUT_MS=2000 node apps/api/dist/main.js
```

Real PostgreSQL uses the default pool of 10. The outbox poller is opt-in:

```bash
OUTBOX_WORKER=true OUTBOX_POLL_MS=2000 OUTBOX_WEBHOOK_URL=https://... \
TIMER_WORKER=true TIMER_POLL_MS=2000 node apps/api/dist/main.js
```

Without `OUTBOX_WORKER=true`, events remain queued and can be drained through
`POST /v1/admin/outbox/drain`. Delivery retries use exponential backoff up to 5
attempts. Timers are also opt-in; without `TIMER_WORKER=true`, use
`POST /v1/admin/timers/drain`. `remind`, `escalate`, `autoApprove` and
`autoReject` are implemented; auto decisions reuse the approval transaction and
record an explicit “超时自动…” opinion.

## Deployment

Docker Compose (API + PostgreSQL) and deployment notes are in
[`docs/deploy.md`](docs/deploy.md). Optional tenant RLS is documented in
[`docs/architecture/tenant-rls.md`](docs/architecture/tenant-rls.md).

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). All commits require a DCO sign-off.
