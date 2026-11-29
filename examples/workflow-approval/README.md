# workflow-approval · 工作流审批（引擎版）

> 平台里"审批"有两个层次，**别混淆**：
>
> | 层次 | 载体 | 谁跑 | 示例 |
> | --- | --- | --- | --- |
> | **本地审批**（内置引擎） | `.modu/approvals.json`（顺序/条件/SLA/撤回/转交） | modu 进程内（base 即含，Pro 也有） | [`examples/approval`](../approval/README.md) |
> | **引擎审批**（本例） | 外部工作流引擎（本仓 vendored `workflow-server/`） | 独立进程 + HTTP API；modu 经 **hook 回调**（主路径）+ **reconcile 对账**（兜底）交互 | `examples/workflow-approval` |
>
> 选型：流程短、审批人规则简单 → 本地审批（零外部依赖）；需要 BPMN 级流程（多分支/并行/定时/表单引擎）→ 引擎审批。

## 一键跑通（真回路，零 docker 零外网）

```bash
npm run workflow:install        # 一次性：vendored 引擎依赖
node scripts/run-workflow-approval-example.mjs
```

脚本做的事（与 `npm run verify:workflow` 同一套接线，固定端口）：

```
PGlite socket(:37668) → 引擎 migrate+seed → 引擎 api(:37666，JWKS 指 modu、webhook 指 modu hook)
→ modu serve(:37667，HMAC hook 落 modu_app.wf_events) → 发起 expense-approval
→ 主管(u5)/财务(u4) 两级审批 → completed → 引擎 outbox HMAC 回调 → 直查真表核行
```

成功输出：实例 id、`status: "completed"`、`modu_app.wf_events` 四条事件（started / task.approved ×2 / completed）。

## 手动开启（步骤与环境）

1. **引擎数据**（Postgres 协议；本机用 PGlite socket 即可，生产用真 PG）：
   ```bash
   cd workflow-server
   PGLITE_PORT=37668 PGLITE_DIR=/tmp/wf-pg node scripts/dev-pg.mjs &
   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:37668/postgres npm run db:migrate
   DATABASE_URL=... npm run db:seed        # 含已发布定义 expense-approval
   ```
2. **引擎 api**（RS256：JWKS 指向 modu 作 IdP；outbox 投 HMAC webhook）：
   ```bash
   PORT=37666 DATABASE_URL=... \
   AUTH_JWKS_URL=http://127.0.0.1:37667/.well-known/jwks.json AUTH_ISSUER=mesa-workflow-approval AUTH_ALGORITHMS=RS256 \
   OUTBOX_WEBHOOK_URL=http://127.0.0.1:37667/api/hooks/wf-callback OUTBOX_WEBHOOK_SECRET=dev-secret \
   OUTBOX_WORKER=true TIMER_WORKER=false TRIGGER_WORKER=false \
   npm run start -w @workflow/api
   ```
3. **modu serve**（本示例项目；hook 密钥同源）：
   ```bash
   MODU_PROJECT_DIR=examples/workflow-approval VITE_PORT_SERVER=37667 MODU_AUTH_DISABLED=1 \
   MODU_JWT_PRIVATE_KEY_FILE=/tmp/id.pem MODU_JWT_PUBLIC_KEY_FILE=/tmp/id.pub \
   WORKFLOW_HOOK_SECRET=dev-secret node --no-warnings modu-server/src/cli.ts serve
   ```
4. **发起 + 审批**（token 由 modu 私钥签发，引擎用 JWKS 验）：
   ```bash
   POST http://127.0.0.1:37666/v1/instances          Authorization: Bearer <token>
     Idempotency-Key: example-1
     { "definitionKey": "expense-approval", "businessKey": "WF-1", "title": "示例",
       "formData": { "type": "travel", "reason": "示例", "amount": 100, "occurredAt": "2026-11-29", "backup": "<u5-id>" } }

   GET  http://127.0.0.1:37666/v1/instances/<id>      # 取待办 task.id
   POST http://127.0.0.1:37666/v1/instances/<id>/actions/approve
     { "taskId": "<pending>", "opinion": "通过" }     # 依次以 u5（主管）、u4（财务）身份
   ```
   终态 `completed` 后，引擎 outbox 会把 `instance.started / instance.task.approved / instance.completed`
   经 HMAC 回调到 `POST /api/hooks/wf-callback`，落 `modu_app.wf_events`。签名被篡改 → 401 不落库。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `.modu/hooks.json` | 入向回调：`wf-callback` → `modu_app.wf_events`；`signature.secretRef=WORKFLOW_HOOK_SECRET`；键映射 `eventType/aggregateId/occurredAt` |
| `.modu/integrations.json` | `wf.instance.read`（对账轮询，endpoint 含 `{instanceId}`）/ `wf.instance.start`（可选：由命令发起实例的模板） |
| `.modu/reconcile.json` | 兜底对账：`wf_approvals` 投影表按 `instance_id` 轮询引擎权威状态（待办/运行中才轮询） |
| `.modu/models.json` | `wf_events`（回调事件真表）+ `wf_approvals`（投影/对账表） |

## Pro 发行版下

工作流引擎属于 base（vendored，与 Pro 插件机制无关）；Pro 发行版里同样这样开启，只是启动命令换成
Pro 启动器（顺带拿到插件机制与授权）：

```bash
node mesapro/…/src/launcher/cli.mjs serve --project examples/workflow-approval \
  --license ./license.txt --public-key <base64>
```

（引擎侧 env 同上；`MODU_EXTENSION_HOST` 由启动器注入，不影响审批回路。）

## 验证

- `npm run verify:workflow` —— 30 断言（vendored 静态 + 双进程回路 + HMAC 负例 + 引擎 outbox 落账）。
- `node scripts/run-workflow-approval-example.mjs` —— 本示例的一键回路（上面）。
