# 对接就绪评估（modu 平台侧视角）

更新时间：2026-11-07（第二轮复核；首轮 2026-11-02）
> **2026-11-07 复核说明**：首轮评估的 ❌ 项多数已修复。逐条现状见各节内嵌的
> 「**2026-11-07**」标注；§3.1/§3.2/§3.4 已闭环，§2 覆盖计数见文末更新表。
评估人：modu 平台（`/Users/dexter/workspace/modu`）
范围：`workflow-server` 作为外部审批引擎被低码平台深度绑定时的**实现完备度**
结论标注：✅ 已验证可用 / 🟡 有实现但缺验证 / ❌ 缺失或与契约不符

---

## 1. 一句话

**2026-11-07**：首轮指出的主要缺口已闭环——`businessKey` 按契约语义修复（migration 013）、
webhook 全链路 HMAC 签名 + 信封冻结 v1（[webhook-envelope.md](integration/webhook-envelope.md)）、
审批主干（withdraw/转交/加签减签/挂起恢复/迁移/businessKey 重发/webhook 验签）已有
37 条 smoke 断言进 CI。剩余开放项：§3.3 独立 worker 形态已落地（`apps/worker`），§3.5
businessKey 反查、§3.7 embed 来源校验仍待办。可以作为生产依赖接入。

## 2. 测试现状（实测，非文档转述）

| 项 | 实测结果 |
|---|---|
| `npm test` | ✅ 通过，但只含 **14 项单测**：providers 7 + expression-mbel 7；另跑 `contracts:check`、`contracts:lint`、`conformance:check` |
| `packages/engine` | ❌ 无 `test` script（`package.json` 只有 build/clean）；`packages/engine/test` 目录为空 |
| `apps/api` | ❌ 无 `test` script。`apps/api/src` 共 **44 个文件 / 10,438 行**（instances、actions、outbox-worker、idempotency、notification-channel、providers admin、auth guard）没有单测或集成测试 |
| 行为验证 | 🟡 只有一份 `apps/api/test/smoke.mjs`（653 行）+ `test/jwt.test.mjs`，**均在 CI 第二个 job 里跑**（`.github/workflows/ci.yml` L56-81），不在 `npm test` 内 |
| conformance | 🟡 3 个场景：`expense.yaml`、`leave.yaml`、`procurement.yaml` |
| 本地复现 | 未成功：`npm run api:smoke` 需要 API 已启动 + `db:migrate`/`db:seed`（CI 才具备）。本次评估是**静态覆盖判定**，不代表 CI 红/绿 |

### 2.1 smoke 对审批主干的覆盖计数（`grep -c`，2026-11-02）

| 能力 | 计数 | 说明 |
|---|---|---|
| `reject` | 4 | 🟡 有覆盖 |
| `Idempotency` | 5 | 🟡 有覆盖 |
| `approve` | 出现在端点列表 | 🟡 有覆盖 |
| `withdraw` / `withdraw-approval` | **0** | ❌ 调用方计划用「撤回→改单→重发」作为在途改单的唯一路径，该路径无测试 |
| `transfer` | **0** | ❌ |
| `signatory`（加签/减签） | **0** | ❌ |
| `urge` | **0** | ❌ |
| `comment` | **0** | ❌ |
| `businessKey` | **0** | ❌ 而它正是外部系统的挂接键，且见 §3.1 的不一致 |
| `OUTBOX_WEBHOOK` | **0** | ❌ 回调回路完全未验证 |
| 超时/`timeout`（定时器节点） | **0** | ❌ |

**对接方最需要的四件（回调、撤回、businessKey、加签）恰好都是 0。**

## 3. 缺陷与风险

### 3.1 `businessKey` 查重实现与契约不符 ✅（2026-11-07 已修复）

- 契约：`contracts/openapi.yaml` L4206-4209 —— *"Caller-owned business identifier. **Unique per definition** when set."*
- 实现：`apps/api/src/instances.service.ts` L117-127 ——

  ```ts
  .where("tenant_id", "=", caller.tenantId)
  .where("business_key", "=", businessKey)
  ```

  只按 **租户 + business_key** 捞任意一行，**未按 definition 收窄、也不排除终态实例**，命中即
  `DUPLICATE_INSTANCE` 409。
- 后果：一个租户内，同一业务单号**终身只能有一个实例**。已 `withdrawn`/`cancelled`/`rejected` 的实例
  不释放单号 → 「撤回后改单重发」必撞 409。
- **2026-11-07**：确认为实现缺陷，已按契约修复——同 definition 收窄 + 仅 `status='running'`
  在途查重，终态释放单号（部分唯一索引，migration `013_business_key_per_definition`）。
  smoke 断言：撤回后同单号重发 201、在途重复 409。

### 3.2 回调通道无签名 ✅（2026-11-07 已修复）

- `apps/api/src/outbox-worker.service.ts` L17 只有一个进程级 `OUTBOX_WEBHOOK_URL`；全仓 `apps/api/src`
  搜 `hmac`/`signature` 无命中（只有 "signatory" 一词的误命中）。
- envelope（L112-120）以明文头 `x-workflow-event`/`x-workflow-delivery` 投递，接收方无法验真。
- 影响：回调能驱动对接方的业务写库。没有签名，对接方只能把通知降级为「叫醒铃」，另建轮询对账定权威——
  多花的正是双方都想要的实时性。
- **2026-11-07**：已实现 `x-workflow-timestamp` + `x-workflow-signature: sha256=<hex>`
  （HMAC-SHA256(secret, `"<ts>.<body>"`)，timing-safe 比对助手），全局 webhook
  （`OUTBOX_WEBHOOK_SECRET`）与通知渠道（渠道级 `secret`）双路径；信封格式冻结 v1
  并带 `x-workflow-envelope-version` 头，规范见 [webhook-envelope.md](integration/webhook-envelope.md)。
  smoke 断言：投递到达 ≤15s、签名可验、时钟窗 ≤300s、版本头正确。

### 3.3 outbox 无死信、worker 不独立 ✅（2026-11-07 已修复）

- 重试耗尽后行留在 `workflow_outbox` 且状态仍是 `failed`（`packages/persistence/src/schema.ts` L474 枚举
  只有 `pending/processing/sent/failed`），无死信表/无 `dead` 状态；耗尽的行靠 `attempts=10` 从 claim 里排除
  （`outbox-worker.service.ts` L82-84、L290-308）。
- `apps/worker/` 是**空目录**；投递与定时器都跑在 API 进程内，靠 `OUTBOX_WORKER` 开关
  （`outbox-worker.service.ts` L26-33）。运维上无法单独扩/重启投递器。
- `/v1/admin/outbox[/drain]` 提供了手工排空，是有效的兜底，但不能替代死信可见性。

### 3.4 系统间身份只有「冒充用户」一种形态 ✅（2026-11-07 已确认支持）

- 服务端只信 JWT `sub`（`apps/api/src/auth.guard.ts` L30-74；`openapi.yaml` L19-20 明确请求体 actor 不可信），
  默认 `hs256` + 共享密钥（`config.ts` L34、L59-63）。
- 对第三方平台而言：要么持共享密钥替每个用户铸 token（等于拿到冒充任意审批人的能力），
  要么让平台成为可验的 IdP。后者已支持（`rs256/es256` via `AUTH_JWKS_URL`，
  `apps/api/src/auth-token.ts` L21-38、`auth.guard.ts` L27），**建议文档化「如何把 modu 这类平台配成 IdP」**，
  并考虑补一个 client-credentials 式的系统身份（当前无 API token / OAuth 概念）。
- `apps/api/src/dev-login.service.ts` L25-31 在 prod 关闭、且未进契约——请确认这是有意保留的开发后门形态。

### 3.5 缺按业务键反查 🟡

`GET /v1/instances` 的过滤参数（`openapi.yaml` L2170-2192）不含 `businessKey`，`q` 只对 title 做 ilike
（`instances.service.ts` L648）。对接方因此必须持久化 instance id。请求：列表加 `?businessKey=` 精确匹配。

### 3.6 嵌入式表单渲染器不可分发 🟡

`@workflow/form-runtime` 与 `@workflow/embed` 均 `private: true`、版本 `0.0.0`，前者只导出 `.ts/.vue` 源码
（`package.json` exports 指向 `./src/index.ts`），只能在 Vue3 + 同依赖单体里消费；`workflow-workbench/Dockerfile`
L6、L10 只构建 `@workflow/pc`，**不发布 embed 产物**。
（modu 侧已决定**不引入**该渲染器，改为把 definition JSON 编译成自己的物料——见
`modu/docs/requirements/workflow-binding.md` §3。此项只是说明：如果别的宿主想要表单渲染，目前拿不到可分发件。）

### 3.7 嵌入握手缺来源校验 ✅（2026-11-07 已修复）

`workflow-workbench/apps/pc/src/App.vue` L16 只校验 `event.source === window.parent`，**未校验 `event.origin`**，
且回信用 `"*"`；`deploy/nginx.conf` 无 `frame-ancestors`/CSP。宿主注入 `workflow:configure {token}` 这条通道
对任意父页开放。

- **2026-11-07**：已实现来源门禁——PC 构建变量 `VITE_EMBED_ALLOWED_ORIGINS`（逗号分隔白名单），
  配置后仅白名单父页可投递 `workflow:configure`（token 注入通道）；未配置时兼容放行但控制台告警，
  **回信一律定向 `event.origin` 而非 `"*"`**（embed-ready 按 referrer origin 定向）。
  配套 nginx `frame-ancestors` CSP 样例与 README Embedding 节说明。modu M4 部署时将其 origin
  加入白名单即可。

## 4. 已验证可对接（无需改动）

| 能力 | 证据 |
|---|---|
| 状态与动作是数据、不是约定 | `InstanceStatus` 六值、`TaskStatus` 六值（`openapi.yaml` L4177-4181）；`InstanceDetail.allowedActions`（L4270-4283）——宿主 UI 可自适应流程，无需设计器 |
| definition 可编程发布 | `POST /v1/definitions/{key}/versions/{version}` + `/publish`（L184、L361）；schema 顶层七项必填。与 `docs/boundary.md`「不买设计器也能通过 API/JSON 部署运行完整审批」一致 |
| 幂等 | `Idempotency-Key`（8-128 字符、24h 重放原结果，`openapi.yaml` L3066-3075、`apps/api/src/idempotency.ts` L26）；冲突语义明确：异体 409 `IDEMPOTENCY_KEY_REUSED`、并发 409 `IDEMPOTENCY_IN_PROGRESS`（L72-80）。**已实现且已进 smoke** |
| 事务型 outbox | `workflow_outbox` 在状态事务内入队（`packages/persistence/src/schema.ts` L464-478；`apps/api/src/engine-host.service.ts` L845-864），at-least-once（claim/mark，`outbox-worker.service.ts` L52-99）。**投递语义对，缺的是签名** |
| 表达式内核同源 | MBEL v0.3.7，`packages/expression-mbel/wasm/BUILD.md` 钉 commit `0cf0b904`、target wasm-gc、Apache-2.0；`$defs.expression.dialect` 为 `const "standard"`。与 modu 同 tag（modu 产物 `mbel-0.3.7-LI7QUSGV.wasm`），但 **SHA-256 不同**（`78e58986…` vs `91071c7e…`）→ 跨端复用 source 前需一次双端对拍，并对齐 `functionsVersion` |
| 审计与时间线 | `/v1/instances/{id}/timeline`、`/v1/admin/audit-events`（含归档）——审批意见留在引擎，宿主不必复制 |

## 5. 请求清单（按优先级）

| # | 请求 | 阻塞什么 | 状态（2026-11-07） |
|---|---|---|---|
| 1 | §3.1 businessKey 排除终态 | 撤回重发能否复用单号 | ✅ 已修复（migration 013 + smoke） |
| 2 | webhook 签名（HMAC） | 回调可信写库触发 | ✅ 已实现（信封 v1 冻结，webhook-envelope.md） |
| 3 | withdraw/transfer/加签/businessKey/webhook smoke | 主干可信度 | ✅ 已补：smoke 新增 37 条主干断言进 CI 第二 job |
| 4 | `GET /v1/instances?businessKey=` 反查 | 省一层 id 持久化 | ❌ 未做，见 §3.5 |
| 5 | 死信可见性 + 独立 worker | 运维收敛 | ✅ `dead` 状态 + requeue 端点 + `apps/worker`（SKIP LOCKED + 僵死租约回收） |
| 6 | 宿主作 IdP（RS256/JWKS）接入文档 | 冒充路径 | ✅ docs/deploy.md「身份」节 + compose 样例；JWKS 模式引擎侧原生支持 |

## 2.1（更新）smoke 主干覆盖计数（2026-11-07）

`grep -c "trunk/" apps/api/test/smoke.mjs` = 37 条断言，全部 `PASS`：
businessKey（在途 409 / 撤回释放重发 201 / 非发起人撤回 403）、suspend-resume
（挂起阻断审批 409 / 重复挂起 409）、migrate（跨版本 200 / 同版本 409）、
batch-terminate（逐条结果）、转办/加签/减签（mode=all 全链路至 completed）、
webhook 信封（到达 ≤15s / HMAC 验签 / 时钟窗 / 版本头 / delivery id）。
命令：`API_BASE_URL=… SMOKE_WEBHOOK_SECRET=… npm run api:smoke`（webhook 链需服务端
以 `OUTBOX_WEBHOOK_URL/SECRET` 启动，CI 第二 job 已配置）。

## 6. 许可提示（跨仓库方案判断）

`workflow-server` / `workflow-workbench` 为 Apache-2.0（可商用，含 SaaS 与私有化收费）；
`workflow-studio` 为 **Proprietary，不可商用**，且不得随开源产物发布（`workflow/AGENTS.md` §1）。
因此任何对外交付方案里的「流程设计能力」只能来自 JSON/API 路径，不能来自设计器；
modu 侧已据此明确**不做流程设计器**（`modu/docs/requirements/workflow-binding.md` §9）。
