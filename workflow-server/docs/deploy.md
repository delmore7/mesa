# Deployment

## Docker Compose (API + PostgreSQL)

```bash
docker compose -f deploy/docker-compose.yml up --build
```

- API: <http://localhost:8080>
- PostgreSQL: `localhost:5432`
- Demo data is seeded on first start (`SEED_DEMO=true`).
- Migrations run in the entrypoint (`AUTO_MIGRATE=true`).

The API image is built from the repository root. The entrypoint runs
`packages/persistence/dist/cli.js migrate`, optionally seeds, then starts
`apps/api/dist/main.js`.

## Production checklist

Set at minimum:

```bash
NODE_ENV=production
AUTH_DEV_SECRET=<random-secret>        # or AUTH_JWKS_URL + AUTH_ISSUER for OIDC
CORS_ORIGINS=https://workbench.example.com
SEED_DEMO=false
RATE_LIMIT_MAX=600
RATE_LIMIT_WINDOW_MS=60000
ATTACHMENT_DIR=/var/lib/workflow/attachments
```

### 身份：对接企业 IdP（RS256/ES256 + JWKS）

默认 HS256 共享密钥仅用于本地/联调。生产对接外部身份源（如 modu 平台、企业
SSO）时切换 JWKS 模式，引擎不持任何签名密钥：

```bash
AUTH_JWKS_URL=https://idp.example.com/.well-known/jwks.json
AUTH_ISSUER=https://idp.example.com        # 必须与 token 的 iss 逐字相等
# AUTH_JWKS_URL 与 HS256 互斥（配置了 JWKS 再配 AUTH_SECRET 会拒绝启动）
```

- 密钥轮换：IdP 在 JWKS 中**追加**新 `kid`、旧 key 保留至过期窗口结束；引擎按
  标准 JWKS 缓存拉取，无需重启。
- token 的 `sub` 必须是引擎租户内的用户 id/用户名；请求体中的 actor 字段一律不信任。
- 共享密钥形态（HS256）下持密钥方可冒充任意审批人——禁止作为生产路径。

### 与业务系统同库的禁令

引擎表（`workflow_*`）与集成方业务库**禁止同库同表绑定**（跨库写 join、共享连接串、
把 `workflow_*` 表当业务投影直接读写）。集成只走 `/api/v1` 与 webhook 回传；
状态投影由集成方自建表 + 轮询/事件收敛。这条同时防「以表结构为契约」的隐性耦合。

### 排障端点

- `GET /v1/admin/outbox`：outbox 计数（pending/processing/sent/failed/dead，需 `provider:read`）；
- `POST /v1/admin/outbox/{id}/requeue`：死信重投（attempts 归零回 pending，需 `provider:write`）；
- `GET /v1/admin/timers`：定时器计数。

### Worker 进程

Outbox 投递与定时器调度支持独立进程（`apps/worker`），可与 API 分别扩缩容：

```bash
# compose 已内置 worker 服务（默认启用）；手动部署时：
DATABASE_URL=postgres://... NODE_ENV=production \
OUTBOX_WORKER=true TIMER_WORKER=true \
node apps/worker/dist/main.js
```

多副本 worker 使用 `FOR UPDATE SKIP LOCKED` 认领，互不重复；API 进程内循环用
`OUTBOX_WORKER=false TIMER_WORKER=false` 关闭（compose 默认已关）。触发器调度由
`TRIGGER_WORKER`（默认 true）+ `TRIGGER_POLL_MS`（默认 30000）控制；僵死租约由
`OUTBOX_LEASE_MS` / `TIMER_LEASE_MS`（默认 60000）控制。重试耗尽的
投递进入 `dead` 终态，通过 `POST /v1/admin/outbox/{id}/requeue` 重新排队。

### 触发器入站（Webhook）

`POST /v1/triggers/webhook/{code}` 为公开入口：触发器配置 `secret` 后请求必须带
`x-workflow-timestamp` 与 `x-workflow-signature`（同下方算法）；body 的 `data`
字段会覆盖触发器模板中的同名字段后发起实例。

### Webhook 签名

回调验真（HMAC-SHA256）：

- 全局 webhook：设置 `OUTBOX_WEBHOOK_SECRET`，投递头带
  `x-workflow-timestamp`（秒级）与 `x-workflow-signature: sha256=<hex>`，
  其中 `hex = HMAC-SHA256(secret, "<timestamp>.<body>")`；
- 通知渠道：渠道配置 `secret` 字段，同样签名头；
- 验签示例（Node）：

```js
import { createHmac } from "node:crypto";
const expected = createHmac("sha256", secret)
  .update(`${req.headers["x-workflow-timestamp"]}.${rawBody}`)
  .digest("hex");
// expected === req.headers["x-workflow-signature"].slice("sha256=".length)
// 并校验时间戳在容忍窗口（建议 ±5 分钟）内
```

## Attachment storage

Attachment bytes live outside PostgreSQL. Pick a driver with
`ATTACHMENT_STORAGE`:

- `local` (default) writes to `ATTACHMENT_DIR`; mount a volume and include it in
  backups. Compose mounts `workflow-attachments` at
  `/var/lib/workflow/attachments` for this.
- `s3` writes to any S3-compatible endpoint. Compose ships
  [Silo](https://github.com/pgsty/silo) (a maintained MinIO fork) under the `s3`
  profile:

```bash
# Silo + API with S3 attachments
ATTACHMENT_STORAGE=s3 \
docker compose -f deploy/docker-compose.yml --profile s3 up -d --build

# Console: http://localhost:9001 (MINIO_ROOT_USER / MINIO_ROOT_PASSWORD)
```

Environment for the `s3` driver:

```bash
ATTACHMENT_STORAGE=s3
S3_ENDPOINT=http://silo:9000        # http://127.0.0.1:9000 for a local Silo
S3_REGION=us-east-1
S3_BUCKET=workflow-attachments
S3_ACCESS_KEY_ID=<access-key>
S3_SECRET_ACCESS_KEY=<secret-key>
S3_PREFIX=                           # optional key prefix
S3_FORCE_PATH_STYLE=true             # required for Silo/MinIO
S3_CREATE_BUCKET=false               # pre-create the bucket in production
```

Notes:

- The API boots even when the object store is down; uploads then fail with
  `503 ATTACHMENT_STORAGE_UNAVAILABLE` and `/readyz` reports
  `attachments:s3` as failed. Approvals keep working.
- `workflow_attachments.storage_kind` records the driver used per object, so a
  switch from `local` to `s3` leaves earlier files readable.
- Back up the bucket (or the local volume) and PostgreSQL together: the database
  holds metadata, the store holds bytes. Restoring one without the other yields
  attachments whose content is missing.
- Nginx in the combined stack allows 25MB bodies; keep `ATTACHMENT_MAX_BYTES`
  below that or raise `client_max_body_size` to match.

For OIDC, see the README section on `AUTH_JWKS_URL`, `AUTH_ISSUER`,
`AUTH_AUDIENCE`, `AUTH_ALGORITHMS`, `AUTH_TENANT_CLAIM` and `AUTH_ROLE_CLAIM`.

## Health and migrations

- `GET /healthz` — process liveness.
- `GET /readyz` — PostgreSQL readiness.
- `npm run db:migrate` / `npm run db:seed` for non-container runs.

## Backup and restore

With PostgreSQL client tools installed:

```bash
DATABASE_URL=postgres://workflow:workflow@localhost:5432/workflow \
  ./scripts/backup.sh
# ./backups/workflow-YYYYMMDDTHHMMSSZ.dump

DATABASE_URL=postgres://workflow:workflow@localhost:5432/workflow \
  ./scripts/restore.sh ./backups/workflow-YYYYMMDDTHHMMSSZ.dump
```

`restore.sh` asks for confirmation; set `FORCE=1` for automation. The Docker
equivalent is:

```bash
docker exec workflow-postgres pg_dump -U workflow workflow > backup.sql
```

For a Compose stack, use the container-aware scripts:

```bash
COMPOSE_FILE=../workflow-workbench/deploy/docker-compose.yml \
  ./scripts/backup-compose.sh

COMPOSE_FILE=../workflow-workbench/deploy/docker-compose.yml \
  POSTGRES_DB=workflow_restore FORCE=1 \
  ./scripts/restore-compose.sh ./backups/workflow-YYYYMMDDTHHMMSSZ.dump
```

The drill was verified against a live Compose stack: dump → `createdb` →
`pg_restore` → counts matched (`users=5`, `definitions=1`).

### Scheduled backups

The combined Workbench stack includes an opt-in `backup` profile:

```bash
cd ../workflow-workbench
WORKBENCH_PORT=18088 docker compose -f deploy/docker-compose.yml \
  --profile backup up -d
```

The backup container waits for the API health check (migrations/seed done),
writes `deploy/backups/workflow-*.dump` every `BACKUP_INTERVAL_SECONDS`
(default 86400) and deletes dumps older than `BACKUP_RETENTION_DAYS`
(default 7).

Archive old audit events through `POST /v1/admin/audit-events/archive` before
long-term retention windows.

## Verified container smoke

The API image was built and started against a PostgreSQL 16 container with
`AUTO_MIGRATE=true` / `SEED_DEMO=true`; `apps/api/test/smoke.mjs` passed against
the container, including parallel, nested parallel, notifications, org tree,
metrics, audit and attachments. The Workbench image served the H5 app through
Nginx and logged in via the same-origin `/v1` proxy.

## Workbench stack

The open-source workbench repository includes a combined stack that builds the
API from `../workflow-server` and serves the H5 workbench through Nginx:

```bash
cd ../workflow-workbench
docker compose -f deploy/docker-compose.yml up --build
```

Workbench: <http://localhost:8088>. Nginx proxies `/v1`, `/healthz` and
`/readyz` to the API, so the browser uses same-origin requests
(`VITE_API_BASE=""`).
