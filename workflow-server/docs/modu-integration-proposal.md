# modu 平台深度绑定提案（workflow 侧落地分解）

> 更新时间：2026-11-07 · 提案方：modu 低代码平台（`/Users/dexter/workspace/modu`）
> 规范源：modu `docs/requirements/workflow-binding.md` §10（**协议规范以那边为规范源**；
> 本文是 workflow 侧的对拍落地分解。两份文档同批写就，**改协议必须两边同批改**，单边修改视为漂移）。
> 前置阅读：[integration-readiness.md](integration-readiness.md)（2026-11-02 评估）——
> **其中两条结论已落后于当前代码**，见 §1 复核。
>
> 本仓库纪律（AGENTS.md）相关项：契约是唯一事实来源（`contracts/` 改动必须同步对拍用例 +
> `contracts:check`/`contracts:lint`）；不 vendor 外部源码；不引入 copyleft 运行时依赖。
> 本提案不要求改 `contracts/`（E2 是**冻结**承诺，不是契约变更）。

---

## 1. 2026-11-07 代码复核（相对 11-02 评估的增量）

| integration-readiness.md（11-02）的结论 | 2026-11-07 实测 | 证据 |
|---|---|---|
| `businessKey` 查重与契约不符（不分终态，撤回重发撞 409） | ✅ **已修复**：同 definition + 仅 `status="running"` 在途查重，终态释放单号 | `apps/api/src/instances.service.ts`（注释指向 integration-readiness.md §3.1） |
| 回传通道无签名 | ✅ **已实现**：`OUTBOX_WEBHOOK_SECRET` 配置后投递带 `x-workflow-timestamp` + `x-workflow-signature: sha256=<hex>`；未配则不签名 | `apps/api/src/outbox-worker.service.ts:140-150`、`notification-channel.service.ts:29-43`（`signPayload` = HMAC-SHA256(secret, `"<ts>.<body>"`)，配 timing-safe 比对助手） |
| 引擎只认 token `sub`（JWKS 支持未确认） | ✅ **已支持**：`AUTH_JWKS_URL` + `AUTH_ISSUER` 配置即切 RS256/ES256，且与 HS256 **互斥**（`AUTH_ISSUER` 在 JWKS 模式下必填） | `apps/api/src/auth.guard.ts:26-27`、`config.ts:39,61,84-87` |
| 重试耗尽只留 `failed` 行、无死信可见性 | 🟡 **部分就绪**：`stats()` 已有 HTTP 暴露（`controllers.ts:358`）、死信 `requeue()` 运维动作已有（attempts 归零回 pending） | `apps/api/src/outbox-worker.service.ts` |
| smoke 对审批主干（withdraw/转交/加签/webhook 回调/businessKey）覆盖为 0 | ❌ **仍待补**（`npm test` 仍只有 providers 7 + expression-mbel 7 单测；smoke 在 CI 第二 job） | 见 §3 E3 |

**结论：引擎侧协议面（身份 / 签名 / 查重 / 死信运维）基本就绪，本提案对引擎侧的要求以
「冻结现状 + 补验证 + 补文档」为主；主要工作量在 modu 侧（RS256 签发、hook 验签、编译器）。**

---

## 2. 协议规范（双侧共同实现；规范源 = modu workflow-binding.md §10.1）

### A · 身份握手（modu = IdP，workflow-server = RP）

| 项 | 约定 | 引擎侧动作 |
|---|---|---|
| 算法 | RS256（modu 签发侧新增） | ✅ 已支持（`AUTH_JWKS_URL` 即切，HS256 与 JWKS 互斥由 `config.ts` 强制） |
| JWKS 端点 | modu 提供 `GET /.well-known/jwks.json`（含 `kid`；轮换 = 追加新 key，旧 key 保留到过期窗口结束） | 无（`createRemoteJWKSet` 按标准拉取） |
| 声明 | `iss = MODU_JWT_ISSUER`（modu 新增 env）、`sub = modu iam.json users[].id`（引擎唯一信任的身份来源，请求体 actor 一概不信——现状保持）、`aud = "workflow"`（可选） | `AUTH_ISSUER` 与 modu 的 iss **逐字相等**（引擎已强制「JWKS 模式必须配 AUTH_ISSUER」） |
| 共享密钥形态 | modu 持引擎 `AUTH_SECRET` 铸 token = 平台可冒充任意审批人，**不作默认路径**；HS256 共享密钥仅限本地联调 | 生产配置禁用共享密钥形态（`config.ts` 已有 prod 缺省密钥拒绝，保持） |

### B · 事件信封与签名（引擎 → modu 回传；**引擎侧冻结为现状格式**）

```
POST <hook url>
x-workflow-event: <event_type>        -- 事件类型
x-workflow-delivery: <uuid>           -- 投递 id（幂等对账键）
x-workflow-timestamp: <unix 秒>       -- 防重放
x-workflow-signature: sha256=<hex>    -- HMAC-SHA256(OUTBOX_WEBHOOK_SECRET, "<ts>.<body>")
content-type: application/json
```

- modu 侧按此格式实现验签（timing-safe + 时钟窗 `|now − ts| ≤ 300s`，先验签后查业务幂等）。
- **未配 `OUTBOX_WEBHOOK_SECRET` 则不签名**——此时回传在 modu 侧只当叫醒铃，不得当权威（对账兜底，见 C）。
- 幂等分工：modu 侧以 `dedupeBy` 列做业务幂等（与出向至少一次合成恰好一次效果），
  `x-workflow-delivery` 全量落 modu 审计作对账键；**引擎侧无需为幂等加东西**。
- 本节为**冻结承诺（E2）**：演进信封必须两边文档同批改。

### C · 对账（webhook = 叫醒铃，权威 = API 轮询）

- modu 调度器扫「投影状态列 `running` 且超龄」的行，轮询 `GET /v1/instances/{id}` 收敛；
  引擎不可达时标「未对账」。
- 引擎侧 `stats()`（outbox 计数）与 `requeue()`（死信重排）已就绪，modu 对账**不依赖**它们，仅排障用；
  部署文档应登记这两个端点（E1）。

### D · MBEL 对齐（modu 编译器前置）

- 双端 wasm SHA-256 对拍一次并留记录（两边同上游 `dimon-83/mbel` v0.3.7、哈希不同）。
- `functionsVersion` 语义对齐；modu 项目 UDF **不透传**给引擎——modu 编译期拒绝引用引擎函数面之外的函数，
  引擎侧无需改动。

---

## 3. 引擎侧任务清单（状态 2026-11-07 晚更新：E1–E4 已完成，剩 E5）

| 编号 | 内容 | 类型 | 状态 |
|---|---|---|---|
| **E1** | `AUTH_JWKS_URL` / `AUTH_ISSUER` 部署样例（`docs/deploy.md`「身份」节 + compose 样例），登记 outbox `stats()` 端点 | 文档 | ✅ 已完成（deploy.md + compose 样例） |
| **E2** | 签名信封（§2-B）冻结为现状格式；如需演进先在两边文档同批改 | 承诺 | ✅ 信封 v1 冻结（webhook-envelope.md） |
| **E3** | smoke/单测补审批主干覆盖：`withdraw`、`transfer`/加签、webhook 回调签名、businessKey 撤回重发 | 测试 | ✅ 已补：smoke 新增 37 条主干断言全 PASS，进 CI 第二 job |
| **E4** | `integration-readiness.md` 重跑更新 | 文档 | ✅ 已更新（§3.1–3.4 标注修复、§2.1(更新) 记录 37 条计数、§5 请求清单逐条标状态） |
| **E5** | MBEL wasm 双端对拍记录（与 modu 联调，产出对拍报告：语料集 + 逐例结果 + SHA-256 备案） | 联调 | ✅ 完成——两轮互补：`docs/mbel-alignment.md`（34 例原始字节）+ `docs/mbel-parity-report.md`（85 例 API 层，含 modu 语义锚点）；**84/85 逐例相等**，唯一发现 `now()` 时基不一致已裁决（规则禁用 now()，modu 侧开 claim 核实时钟钩子）。注意：引擎另有 wasm 之外的 JS 内置函数扩展（contains/startsWith 等），modu 编译器不得假设其存在 |

## 4. modu 侧对等任务（摘要；详表见 modu workflow-binding.md §10.2）

| 编号 | modu claim | 内容 |
|---|---|---|
| M1 | L16 | RS256 签发 + `/.well-known/jwks.json` + iss；缺省仍 HS256 向后兼容 |
| M2 | L17 | hook 入向验签（§2-B 格式）+ outbox 出向投递带凭据头 + 对账调度 job |
| M3 | L18 | definition.form → modu 物料编译器（子集白名单 + 编译期报错 + `formKey+formVersion` 钉版失效） |
| M4 | L19 | 待办工作台 embed 物料 + 父侧 postMessage 桥投 Bearer token |

## 5. 联合验收执行手册（引擎侧镜像）

> **规范源 = modu `docs/requirements/workflow-binding.md` §10.4**（前置条件 P1–P7、链路 J1–J5、
> 结果登记表都在那边）；本节是**引擎侧操作分解**——J 编号、判据、env 名、密钥引用名与规范源
> **逐字对拍**，改任何一条必须两边同批改，单边修改视为漂移。验收完成后两边文档各回填一行
> 「J1–J5 全 PASS（日期）」。

### 5.0 引擎侧前置（对应规范源 P2/P5/P6 + 本侧特有）

| # | 条件 | 引擎侧操作 |
|---|---|---|
| P2 | 引擎预检绿 | `API_BASE_URL=<engine> SMOKE_WEBHOOK_SECRET=<值> npm run api:smoke`——37 条 trunk 断言全 PASS，输出贴进记录表 |
| P5 | 身份对接 | `AUTH_JWKS_URL=https://<modu-host:port>/.well-known/jwks.json` + `AUTH_ISSUER=https://modu-accept.local`（与 modu 侧 P4 **逐字相等**）；**不配 `AUTH_SECRET`**（JWKS 模式与 HS256 互斥，`config.ts` 强制；生产缺省密钥同样被拒） |
| P6 | 回传密钥 | `OUTBOX_WEBHOOK_URL=https://<modu-host:port>/api/hooks/wf-callback` + `OUTBOX_WEBHOOK_SECRET=<值>`——值与 modu hook 的 `signature.secretRef` 解析值**同值**；只走 env 注入，不进 compose 明文以外的任何文件/文档 |
| — | 定义发布 | 验收用 definition（conformance 的 expense/leave 或专用件）经 `POST /v1/definitions/{key}/versions/{version}` 草稿 + `/publish` 发布；发布记录（key@version）写进记录表 |

### 5.1 引擎侧在各链里的动作

> **执行视角（与规范源 §10.4.1 同批补）**：J1–J4 可由 modu 侧单一操作者完成——引擎在本阶段是
> 已配置的黑盒服务，引擎侧只剩「env 配置 + 起停」的机械动作（本节所列）；J5-2 渲染对照与 Embed
> 实链对测必须 workflow-workbench UI 在浏览器在场。引擎侧终端在验收期间保持 logs + psql 跟随：
> PASS 不需要引擎侧判定，**FAIL 的诊断需要**（outbox 表 / 投递日志 / JWKS 拉取日志都在引擎侧）。

**J1 身份链（modu = IdP）**
- J1-2：**引擎执行**——用 modu 登录 token 调 `GET /v1/instances/{id}` → 200（`auth.guard` 经 JWKS 验签）；
- J1-3：**引擎执行**——改 issuer 或签名的 token → 401；
- J1-4：**引擎配合**——确认本侧未向 modu 分发任何共享密钥（`AUTH_SECRET` 未配置即自然成立）。

**J2 审批全链**
- J2-2：**引擎执行**——workbench 或 API 确认实例 `running` → approve → `completed`；
- J2-3：**引擎观测**——outbox 投递日志：信封带 `x-workflow-timestamp`/`x-workflow-signature`/`x-workflow-delivery`，且对端 2xx；投递失败看 `stats()` 与 `requeue()`；
- 引擎侧故障预案：modu 侧 hook 拒收（401）时先查密钥同值性（P6）与时钟偏移（时钟窗 ±300s）。

**J3 签名防护（引擎扮演攻击者）**
- J3-1/J3-2/J3-3：**引擎执行**——向 modu hook 分别发无签名 / 坏签名 / 过期时间戳（ts−1h）信封，各记录 modu 返回码（期望 401）；
- J3-4：**引擎执行**——正确签名信封原样重发 → 期望 200 duplicate（modu 不应产生第二行）。

**J4 对账链**
- J4-1：**引擎执行**——`OUTBOX_WEBHOOK_URL` 置空或 `OUTBOX_WORKER=false` 重启（事件只落 `workflow_outbox` 表）；
- J4-2：**引擎执行**——完成一笔新审批（此时投递关闭）；
- J4-4：**引擎执行**——停引擎进程（模拟不可达），配合 modu 侧观测「未对账」；
- J4-5：**引擎执行**——恢复进程；如引擎侧有积压投递，确认恢复后补投**不破坏** modu 侧已由对账收敛的状态
  （dedupeBy 应吞掉迟到投递——这正是「出向至少一次 + 入向幂等 = 恰好一次」的真链验证）。

**J5 编译一致性**
- J5-1/J5-3：modu 侧为主；**引擎配合**——提供 conformance definition 原件与任何字段变更（J5-3 重编演示用）；
- J5-2：双端渲染对照——引擎侧出 form 渲染结果（workbench 截图或表单 JSON），与 modu DataForm 逐字段比；
  已声明近似（section 拍平、multiSelect→tags、7 种无对应控件编译期报错）不算 FAIL。

### 5.2 结果登记（与规范源 §10.4.2 同一张表，两边各填一份）

| 链 | 判定（PASS/FAIL/BLOCKED） | 日期 | 证据位置 | 备注 |
|---|---|---|---|---|
| J1 身份 | — | — | — | — |
| J2 审批全链 | — | — | — | — |
| J3 签名防护 | — | — | — | — |
| J4 对账 | — | — | — | — |
| J5 编译一致性 | — | — | — | — |

## 6. 不做（重申边界，防范围回潮）

- modu 侧不做流程设计器 / 节点画布（唯一参照 `workflow-studio` 是 Proprietary，不可商用）。
- 引擎 Vue 渲染器 `@workflow/form-runtime`（private、只导出 `.ts/.vue` 源码）**不进 modu 依赖树**
  ——单据渲染走 modu 自有 React 物料，引擎 definition 由 modu 编译器取子集转译。
- modu 侧不再造审批语义（会签 / 或签 / 加签 / 转交 / 超时升级 / 待办 inbox）——这些是引擎职责；
  modu 只投影状态列与消费 `allowedActions[]`。
- 同库同表绑定不作为集成捷径（modu `packages/persistence` 里留存的 `workflow_*` 表样本勿用于落库）。
