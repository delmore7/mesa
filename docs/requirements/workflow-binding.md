# L3 审批引擎深度绑定：三方契约 · 物料 · 前置件

> 状态：📋 规划中（2026-11-02 定方向；**2026-11-07 复核引擎代码现状**、修正本档滞后记载并立案；
> **2026-11-11 §3 活 1/活 2 落地**——DataForm 的 `readonly`/`readonlyIf` 与 `{expr}` 条件形态、
> EditableTable 列元数据，门禁 `verify:authoring` §5/§8；
> 双侧提案包见 §10，modu 侧任务已登记 [platform/claims.json](../../platform/claims.json) L16–L19）
> **2026-11-28 口径更新（L182）**：引擎**收编进仓**（可插拔独立进程，见
> [workflow-internalization.md](workflow-internalization.md)）——本文的三方契约与验收链条原样
> 适用于"外部部署形态"；内化部署形态见 §11，绑定资产（L16–L19）两种形态全量复用
> 相关代码：`packages/core/src/spec/contracts/data.ts`（DataForm）、`packages/core/src/spec/contracts/kit.ts`（EditableTable）、
> `packages/core/src/spec/expr.ts`（`$expr` MBEL 求值）、`packages/core/src/logic/command.ts`（事务与插槽边界）、
> `packages/core/src/pages/business/external-frame/index.tsx`（唯一 iframe）、`modu-server/src/jwtAuth.ts`
> 外部对手方：`workflow-server/`（已收编进本仓，Apache-2.0，溯源见其 `VENDORED.md`）+ `workflow-workbench/`（同）
> 上游文档：[integration.md](integration.md)（L3 三类集成的总纲，本文只谈「工作流」这一条的深化）

---

## 1. 一句话

**引擎侧是流程与状态的唯一真相；平台侧做绑定与重渲染；应用侧只声明绑定，看不到引擎。**
平台不提供流程设计器，也不引入引擎的 UI 框架——引擎的表单声明（JSON Schema + `x-wf` + MBEL rules）
由平台**编译成 modu 物料**，单据渲染仍走 modu 自己那一套 React 物料。

## 2. 三方契约

| 方 | 负责 | 不负责 |
|---|---|---|
| **引擎侧** | 流程定义、节点/任务、会签·或签·加签·转交·超时、审批决定与审计、实例状态机、通知渠道 | 业务单据数据权威、modu 权限模型 |
| **平台侧** | 身份供给、实例↔记录挂接、事件回传与对账、把 definition 编译成物料、状态投影列 | 流程设计器、流程语义再造（铁律 8） |
| **应用侧** | 声明「哪个实体的哪个动作等审批」「结果落哪一列」，消费物料 | **不出现引擎 URL / token / API 路径**（同铁律 3、4） |

### 2.1 引擎契约的关键事实（实测，2026-11-02）

- 状态是封闭枚举：`InstanceStatus` = `running/completed/rejected/withdrawn/cancelled/failed`，
  `TaskStatus` = `pending/approved/rejected/transferred/cancelled/skipped`（`contracts/openapi.yaml` L4177-4181）。
  **平台侧状态列就存这六值，不自造中间态。**
- `GET /v1/instances/{id}` 返回 `InstanceDetail` = summary + `tasks[]` + `allowedActions[]`（同文件 L4270-4283）。
  **物料上的按钮由 `allowedActions` 驱动，不是由应用侧声明** —— 这是「不需要设计器也能自适应流程」的契约根据。
- 定义可编程：`POST /v1/definitions/{key}/versions/{version}`（草稿）+ `/publish`（L184、L361），
  definition schema 顶层仅 `schemaVersion/key/name/version/form/nodes/edges` 七项必填。
  引擎自己的边界文档也写死了这条：*「开源用户不买设计器，也能通过 API/JSON 独立部署并运行完整审批」*
  （`workflow-server/docs/boundary.md`）。
- 表单规则是 MBEL：`$defs.rule` = `{id, target, effect ∈ visible|required|readonly|value, expression, message, priority}`，
  `expression` 引用 `workflow-expression.schema.json`，`dialect` 是 `const "standard"`（Jexl/classic 不在契约内），
  `source ≤ 8192`，且带 `functionsVersion`（校验时所用函数文件的版本/哈希）。
- 表单数据存在引擎里：`workflow_instances.data` JSON 列，钉在 `form_version_id`
  （`packages/persistence/src/schema.ts` L216-227）。

### 2.2 由此定的两条口径（决策，2026-11-02）

1. **数据权威在 modu，引擎那份 `formData` 只当「发起时快照」**，用于审计（申请人提交那一刻填了什么），
   **永不回写 modu**。否则同一份业务数据两处真相，还带版本钉。
2. **挂接键存 instance id，不依赖 `businessKey` 反查**：引擎**没有按 businessKey 查实例的接口**（只有
   `GET /v1/instances/{id}`）。`businessKey` 仍填，用于发起侧幂等（其查重缺陷已于 2026-11-07 复核确认
   修复，见 §6；「不依赖反查」的口径仍成立）。

## 3. 平台侧要补的四条活（都是「契约/编译」，不是框架移植）

| # | 活 | 现状证据 | 性质 |
|---|---|---|---|
| 1 | **DataForm 字段级约束**：字段 props 开 `$expr` 口，落 `visible`/`readonly` 两个 effect 位 | ✅ **已落地（2026-11-11）**：字段新增 `readonly`（静态）与 `readonlyIf`（联动），三个联动位 `visibleIf`/`requiredIf`/`readonlyIf` 都能写**结构化条件**或 **MBEL 表达式** `{ expr }`（env 只有 `form` 一个根）；编译器把 `visible`/`required`/`readonly` 三类 effect 全部编进这三个位。原先的缺口见 `spec/contracts/data.ts` 字段 schema，门禁 `verify:authoring` §5 | 契约放宽 |
| 2 | **EditableTable 列元数据**：列要带类型/控件/必填，才能承载 rules 的 `<table>.<column>` target | ✅ **已落地（2026-11-11）**：`columns` 接受「列名」或 `{name,title,type,required,readonly,options,width,align,precision,unit}`，**字符串形态向后兼容**；`type=select` 必须有 `options`、重名列直接拒。原先 `columns: z.array(z.string())` 只有列名，门禁 `verify:authoring` §8 | 契约补元数据 |
| 3 | **控件映射表 + 编译期白名单**：`person`/`orgUnit` modu 无对应 type（现有 18 种），要么映射到 `select`/`search`，要么**编译期报错** | `data.ts` 的 type 枚举；映射与白名单见 `workflowCompiler.ts` 的 `WIDGET_MAP` / `WIDGET_UNSUPPORTED`（person/orgUnit/attachment/image/formula/description/detailTable 一律编译期失败） | 一张表 + 校验 |
| 4 | **编译器与钉版**：`definition.form`（JSON Schema 2020-12）取子集，超出显式失败；产物按 `formKey + formVersion` 失效重编 | 引擎 `workflow-form.schema.json`：`jsonSchema + uiSchema + rules[]`；已交付见 §10.2 M3（`compile-workflow` + `formFingerprint` 钉版） | 新组件 |

> 机制上不需要新造求值器：`spec/expr.ts` L10-14 已有 `$expr` = MBEL wasm 求值，且「未知 `$` 键一律报错」
> 的纪律已写明（L19-22）。引擎的 rules 表达式与 modu 用同一个方言，**source 原样透传**。
>
> **2026-11-11 落地注记**：字段条件的表达式形态键名是 `expr`，不是 `{ "$expr": … }`。
> 这一层 prop 会被 `resolveProps` 深挖，`$` 前缀键归**页面**表达式引擎（`$state` 环境），
> 而表单当前值不在页面状态里——写成 `$expr` 要么校验期判未知算子、要么运行期读到一片 undefined。
> 用不带 `$` 的 `expr` 寻址，值环境仍只有本表单（`.strict()` + 求值时只塞 `form` 一个根）。
> 另：MBEL 对**不存在的根**不报错、只判不成立（`user.x == 1` → false），所以编译期加了词法预检
> （`formRootsOf` 只认 `form`）——否则「字段莫名不显示」会被当成样式问题查。

**红线**：引擎的 Vue 渲染器（`@workflow/form-runtime`，`private: true`、只导出 `.ts/.vue` 源码）
**不进 modu 依赖树**。进了同时撞铁律 8 与两边 AGENTS.md 的依赖许可检查。

## 4. 前置件（缺一天三方不通）

> **2026-11-07 复核**：引擎侧三个「缺口」在当前代码里已补上（见 §6 复核），本表现状按当日代码实测改写。

| 件 | 现状（2026-11-07 实测） | 要做什么 |
|---|---|---|
| **身份** | modu 仍签 HS256、`sub`=`user.id`（`modu-server/src/jwtAuth.ts:102-103`）；**引擎已原生支持 JWKS 验签**：`AUTH_JWKS_URL`+`AUTH_ISSUER` 配置即切 RS256/ES256 且与 HS256 互斥（workflow-server `apps/api/src/auth.guard.ts:26-27`、`config.ts:39,61,84-87`） | **只剩 modu 侧**：RS256 签发 + `/.well-known/jwks.json` 端点 + iss 声明（提案 M1 / claim L16）。反面形态（modu 持引擎共享密钥替人铸 token）= 平台能冒充任意审批人，不作为默认路径 |
| **事件回路** | 入向 hook 端点**已落**（claim L14：`POST /api/hooks/<id>`，Bearer-from-env + dedupeBy + 全量审计，`modu-server/src/hooks.ts:141-197`）；`auth.type:"hmac"` 仍只有类型（`logic/types.ts:297`）；**引擎侧已带 HMAC 签名**：`OUTBOX_WEBHOOK_SECRET` 配置后投递带 `x-workflow-timestamp` + `x-workflow-signature: sha256=<hex(HMAC(secret,"<ts>.<body>"))>`（workflow-server `apps/api/src/outbox-worker.service.ts:140-150`） | modu 侧补两件（提案 M2 / claim L17）：① hook 验签分支按引擎格式实现（timing-safe + 时钟窗）；② **出向投递带凭据头**——`runtime.ts` 的 httpDeliver 现在只发 content-type/accept，不读集成 `auth.tokenRef`，与 `examples/leave` integrations 注记不符，联邦真跑会被入向 Bearer 校验 401。幂等维持 dedupeBy（不建事件表），`x-workflow-delivery` 落审计 |
| **对账** | 调度器可用（cron/interval + catch-up + advisory lock）；引擎 outbox 已有 `stats()` HTTP 暴露（workflow-server `controllers.ts:358`）与死信 `requeue()` 运维动作 | webhook 当**叫醒铃**，权威状态由 `GET /v1/instances/{id}` 轮询收敛；modu 调度器加对账 job 扫超龄 running 行（归入 M2） |
| **嵌入** | PageSpec v2 **仍无任何 iframe/嵌入物料**；唯一 iframe 是外链菜单容器，`src`/高度写死、无 postMessage 桥（`pages/business/external-frame/index.tsx`）；子应用方向的桥与 origin 门禁已齐（`micro/embed.ts:168-169`、`micro/embedBridge.ts`） | 「待办工作台」嵌入：embed 物料 + 父侧桥投 Bearer token（提案 M4 / claim L19，独立排期） |

## 5. 命令管道：不引入等待态

`validate`/`decide` 在事务内执行，任何集成调用一律 `CALL_IN_TRANSACTION` 拒绝
（`packages/core/src/logic/command.ts` L691，理由：*外部调用无法随事务回滚*）。**这个不变量保持不动。**

因此「审批中」不建模为命令挂起，而建模为**一行投影状态 + 一条回传命令**：

```
应用侧 update 命令 ──decide 读本地状态列──▶ running 期间拒绝改单（要改先撤回）
        │
        └─ afterCommit 发起实例（enrich 段的 read 集成，HTTP，事务外）
引擎审批 ──webhook──▶ /api/hooks/workflow ──▶ POST /api/cmd/<回调命令>（idempotentBy 去重）
                                              └─ 写状态列 / 审批意见不进 modu 业务表
调度对账 ──▶ GET /v1/instances/{id} 定权威（叫醒铃可丢，对账不可省）
```

- **锁单判据是本地那一列投影状态**：本地判、事务内、零网络，正好是 `decide` 插槽允许干的事。
  陈旧窗口由对账轮询收敛。
- **「要改先撤回」**：`running` 期间申请人改了数，审批人批的是引擎快照那一版 → 分叉。
  引擎本就有 `withdraw`/`withdraw-approval` 动作与 `withdrawn` 终态，撤回后解锁、改完重发是产品化正路。
- 审批意见/时间线留在引擎（`/v1/instances/{id}/timeline`），modu 只投影状态。
- 状态机**已接进 server 运行时**（2026-11-05，claim L12）：命令级 `transition`——校验半段在 persist 前
  （`TRANSITION_ILLEGAL`/`TRANSITION_ROW_MISSING`/`MACHINE_REF_MISSING` 先于写值），写入半段在 persist 后
  （状态列唯一写入口，`logic/command.ts:1085-1128`）；`examples/leave` 为首个使用者。本地权威审批与
  「外部引擎投影」由此共用同一形状：**一行投影状态列 + 一条回传命令**。

## 6. 已发现的外部缺陷（2026-11-02 首查，2026-11-07 复核）

1. ~~`businessKey` 查重实现与契约不符~~ **✅ 已修复（2026-11-07 实测）**：`instances.service.ts` 现按
   「同 definition + 仅 `running` 在途」查重，终态释放单号，撤回重发不再撞 409（注释指向 workflow-server
   `docs/integration-readiness.md` §3.1）。§2.2 的口径降为**可选加固**：挂接键仍建议存 instance id
   （不依赖反查接口），businessKey 作发起幂等。
2. ~~回传通道无签名~~ **✅ 已实现（2026-11-07 实测）**：`OUTBOX_WEBHOOK_SECRET` 配置后投递带
   `x-workflow-timestamp` + `x-workflow-signature: sha256=<hex>`（`signPayload` = HMAC-SHA256(secret,
   `"<ts>.<body>"`)，配 timing-safe 比对助手，`notification-channel.service.ts:29-43`）；未配 secret
   则不签名。modu 侧验签（M2）直接对拍这个格式，**不另造 `x-modu-signature`**。
3. MBEL 构建不同源 → **✅ 已统一（2026-11-07 升级 v0.5.0）**：v0.3.7 时代双端各自从源码构建、
   SHA-256 不同；现双端统一为**上游 v0.5.0 提交物**（上游 v0.5.0 起自带 `tools/check_abi.mjs`
   门禁的权威产物，字节一致：`82a8f661…`）。对拍 37 条语料（含时间/duration 用例）逐字节一致
   （`workflow-server/docs/mbel-alignment.md`）。**注意宿主时钟契约变更**：v0.5.0 的 now 导入是
   i64 BigInt 毫秒（旧纳秒配方会让 now() 溢出为负）——双端内核已同批修正。任一端再升级须复跑
   对拍并同步另一端。
4. 引擎侧测试面：**✅ 已补（2026-11-07）**——smoke 新增 37 条审批主干断言（withdraw/transfer/
   加签减签/suspend-resume/migrate/businessKey 重发/webhook 信封验签）进 CI 第二 job；
   `packages/engine` 亦补 7 项单测。`integration-readiness.md` 已重跑更新（见 §10.3 E4）。

## 7. 分期

| 阶段 | 内容 | 判据 |
|---|---|---|
| P0-a | 身份路线定稿（modu 作 IdP，引擎走 RS256+JWKS）——**引擎侧已就绪（配置级），只剩 modu 侧 M1**（claim L16） | 引擎能验 modu 签的 token，且 modu 不持对方共享密钥 |
| P0-b | 表单约束——modu 侧字段约束**已随 I 卡落地**（`min/max/step/precision/pattern/maxLength/unit/currency` + `requiredIf/visibleIf` 只读 `$form`）；**2026-11-11 补齐 `readonly`/`readonlyIf` 与 `{expr}` 条件形态**（§3 活 1），三个 effect 位齐 | 见 P2 |
| P1 | 事件回路硬化：modu 验签（按引擎签名格式）+ 出向投递带凭据头 + 对账调度（claim L17，M2）；引擎侧签名已就绪 | §8 验收 3、4 |
| P2 | definition → 物料编译器（§3 的 3、4 项）+ 钉版失效 + MBEL 双端对拍（claim L18，M3） | 超出子集**报错**，不静默丢字段 |
| P3 | 待办工作台嵌入（iframe 物料 + 父侧 postMessage 桥）（claim L19，M4） | §8 验收 5 |

## 8. 验收标准

1. 应用侧项目配置里**搜不到**引擎的 URL、token、API 路径（只有引用名）。
2. 同一份引擎 definition JSON，平台渲染出的表单与流程声明**逐字段一致**；不支持的构造在编译期失败并列出字段名。
3. `running` 单据的 update 命令被服务端拒绝（不是前端 disabled），拒绝原因指向状态列。
4. 回传通知重放 100 次，modu 状态列只落一次有效变更（幂等），且伪造/未签名通知被拒。
5. 从 modu 菜单进入待办工作台无需二次登录；未在白名单的域无法被嵌入。
6. 引擎不可用时，modu 已有单据照常可读，状态标为「未对账」而非「无信号」。

## 9. 明确不做

- 流程设计器 / 节点画布（撞铁律 8；且唯一可参照的 `workflow-studio` 是 Proprietary、**不可商用**）。
- 引入引擎的 Vue 渲染器或其组件库。
- 命令管道的等待态 / 挂起恢复（§5）。
- 在 modu 侧再造一套审批语义（会签、或签、加签…）。
- 同库同表绑定：`packages/persistence/src/schema.ts` L452-481 现留有从引擎抄来的
  `workflow_approvals`/`workflow_outbox`/`workflow_idempotency_keys` 等表结构（2026-10-30 抄入，仅被
  `packages/providers/src/pg.ts` 目录 provider 消费）。**不要把它当集成捷径**——那是把铁律 8 从后门放掉，
  会长出第二套流程真相；后续应清理或显式标注为「外部引擎 schema 样本，勿用于落库」。

---

## 10. 双侧提案包（2026-11-07 立案）

> **引擎侧落地状态（2026-11-07）**：E1-E5 全部完成。规范源迁移至
> `workflow-server/docs/integration/webhook-envelope.md`（v1 冻结，含
> `x-workflow-envelope-version` 头）；MBEL 双端对拍 34/34 一致
> （`workflow-server/docs/mbel-alignment.md`）。M1-M4 仍在 modu 侧。

> 引擎侧对拍文档：`workflow-server/docs/modu-integration-proposal.md`（与本文 §10 **同批写就**；
> 协议规范**规范源已迁移至引擎侧**：`workflow-server/docs/integration/webhook-envelope.md`（2026-11-07 起冻结 v1）；本文 §10.1 保留为引用与对拍记录——**改协议必须两边同批改**，单边修改视为漂移）。
> modu 侧任务已登记 claims.json **L16–L19**（状态 open；动工时提交信息单独一行 `Claim: L16` 等引用）。

### 10.1 协议规范（双侧共同实现；规范源 = 引擎侧 webhook-envelope.md，本文为引用与对拍记录）

**A · 身份握手（modu = IdP，引擎 = RP）**

| 项 | 约定 |
|---|---|
| 算法 | **RS256**（modu 签发侧新增；引擎已支持 RS256/ES256——`AUTH_JWKS_URL` 配置即切且与 HS256 互斥） |
| JWKS 端点 | modu 提供 `GET /.well-known/jwks.json`（含 `kid`；轮换 = 追加新 key，旧 key 保留到过期窗口结束） |
| 声明 | `iss = MODU_JWT_ISSUER`（新增 env；引擎侧 `AUTH_ISSUER` 必须与之**逐字相等**，引擎已强制该约束）、`sub = iam.json users[].id`（引擎唯一信任的身份来源，请求体 actor 一概不信）、`aud = "workflow"`（可选） |
| 引擎侧配置 | `AUTH_JWKS_URL=https://<modu>/.well-known/jwks.json` + `AUTH_ISSUER=<同上>`，**零代码改动** |
| 反面形态 | modu 持引擎共享密钥替人铸 token = 平台能冒充任意审批人——**不作为默认路径**（现有 HS256 共享密钥仅限本地联调） |

**B · 事件信封与签名（引擎 → modu；modu 出向对其他订阅方采用同一形状）**

```
POST <hook url>
x-workflow-event: <event_type>        -- 事件类型
x-workflow-delivery: <uuid>           -- 投递 id（幂等对账键，落审计）
x-workflow-timestamp: <unix 秒>       -- 防重放
x-workflow-signature: sha256=<hex>    -- HMAC-SHA256(secret, "<ts>.<body>")
x-workflow-envelope-version: 1        -- 信封版本（v1 固定；v1 起按引擎侧 envelope.md §6 演进）
content-type: application/json
```

- 格式**以引擎现状为准**（`outbox-worker.service.ts:140-150` + `notification-channel.service.ts:29-31`），
  modu 验签适配它；引擎侧冻结此格式，演进必须两边文档同批改。
- 校验次序：先验签（timing-safe 比对 + 时钟窗 `|now − ts| ≤ 300s`，窗外或坏签名一律 401），后查 dedupeBy。
- secret：双侧各持一份；modu 侧从 hook 配置 `tokenRef` 指向的 env 解析（入站同步路径，异步凭据后端
  不适用——L14 纪律不变）；引擎侧 `OUTBOX_WEBHOOK_SECRET`。**未配 secret 不签名**——此时回传只当
  叫醒铃，不得当权威（对账兜底）。
- 幂等：维持 dedupeBy 列（业务幂等）+ `x-workflow-delivery` 全量落审计（对账键），**不建独立事件表**
  （L14 口径：出向至少一次 + 入向 dedupeBy = 恰好一次；独立事件表待真实对账需求出现再议）。

**C · 对账（终态事件为主，权威轮询兜底；2026-11-29 J4-3 落地后的语义）**

- 主路径：引擎终态事件（`instance.completed` / `instance.failed`）出进程走 outbox 信封 → hook 回调收敛投影列；
- webhook 丢失/迟到不影响正确性：权威状态 = `GET /v1/instances/{id}`。对账 job 降为**兜底巡检**：
  扫投影状态列为 `running` 且超龄（可配，缺省 10 分钟）的行 → 轮询引擎 → 收敛；
  引擎不可达时标**「未对账」**而非「无信号」（§8 验收 6）。
- 引擎 outbox 死信可见性已有（`stats()` HTTP 暴露 + `requeue()` 运维动作），modu 对账 job 不依赖它，仅排障用。

**D · MBEL 对齐（M3 前置）**

- 双端 wasm SHA-256 对拍一次并留记录（两边同上游 v0.3.7 不同哈希，见 §6.3）。
- `functionsVersion` 语义对齐；modu 项目 UDF **不透传**给引擎——编译期拒绝引用引擎函数面之外的函数。

### 10.2 modu 侧任务（已立卡；状态 2026-11-07 全量交付后更新）

| 编号 | claim | 内容 | 状态 |
|---|---|---|---|
| M1 | L16 | RS256 签发（私钥 `*_FILE` 注入，不进配置）+ JWKS 端点 + iss 声明；缺省仍 HS256（向后兼容，二进制部署零迁移） | ✅ 已交付（verify:runtime 5g + verify:iam-api RS256 全链） |
| M2 | L17 | ① hook 验签（§10.1-B 格式）② **出向投递带凭据头**（SecretStore 三后端，解析失败不降级匿名）③ 对账 job（ReconcileWorker：`.modu/reconcile.json`，只碰 pending 行 + 回写状态守卫，引擎不可达标「未对账」） | ✅ 全部已交付（verify:runtime 5e/5f/5h + verify:iam-api） |
| M3 | L18 | definition→物料编译器（`spec/workflowCompiler.ts` + `modu.mjs compile-workflow`）：子集映射、超子集**报错**列字段/规则、`formFingerprint` 钉版失效 | ✅ v1 已交付（verify:authoring §7）；**运行时渲染对拍**（§8 验收 2 完整形态）待 E5 MBEL 对拍 + 联调 |
| M4 | L19 | embed 物料（`Embed`，allowDomains 逐字 origin 白名单）+ 父侧桥（`micro/embedHost.ts`，token 只经 postMessage 不落 URL）+ workbench 注册凭据来源 | ✅ 已交付（verify:authoring §6）；与 workflow-workbench 嵌入组件的**实链对测**属引擎侧联调 |
| 顺带 | L4 | package-lock 残留 `../workflow/workflow-server` link 条目清理 | ✅ 已交付（联调前清完） |

> **双侧剩余项只剩联调**（无编码项）：引擎侧 E1-E5 已全部完成（2026-11-07）——E5 MBEL 双端对拍
> **34/34 语料原始输出逐字节一致**（`workflow-server/docs/mbel-alignment.md`，runner
> `scripts/mbel-corpus.mjs`）→ M3 的运行时渲染对拍前置已解除。下一步按 §10.4 联合验收
> （身份/签名/对账三条已在门禁里预演过 loopback 形态）。

### 10.3 引擎侧任务（对拍文档已给 workflow）

| 编号 | 内容 | 现状（2026-11-07 引擎侧回报） |
|---|---|---|
| E1 | `AUTH_JWKS_URL`/`AUTH_ISSUER` 契约冻结 + 部署样例写进引擎 deploy 文档 | ✅ 完成（deploy.md「身份」节 + compose 样例段） |
| E2 | 签名信封（§10.1-B）冻结为现状 | ✅ 完成（v1 冻结于 `docs/integration/webhook-envelope.md`，规范源在引擎侧；投递带 `x-workflow-envelope-version: 1`） |
| E3 | smoke/单测补审批主干覆盖：`withdraw`、`transfer`/加签、webhook 回调签名、businessKey 撤回重发 | ✅ 完成（37 条 trunk 断言进 CI 第二 job；本地实测全绿；顺带修正引擎侧发现的减签契约形状偏差） |
| E4 | `integration-readiness.md` 重跑更新 | ✅ 完成（12 处 2026-11-07 标注；§3.1/3.2/3.3/3.4 闭环） |
| E5 | MBEL wasm 双端对拍记录（§10.1-D） | ✅ 完成——两轮互补：第一轮 34 例原始字节对拍（引擎 `docs/mbel-alignment.md` + `scripts/mbel-corpus.mjs`）；第二轮 85 例 API 层对拍（引擎 `docs/mbel-parity-report.md` + `scripts/mbel-parity.mjs`，含 modu 语义锚点全集 + 规则风格语料）——**84 例相等**，唯一发现 `now()` 时基不一致已裁决（规则禁用 now()；modu 侧 claim L20 核实时钟钩子）。⚠ 第一轮边界：引擎另有 wasm 之外的 JS 内置函数扩展（contains/startsWith 等），modu 编译器不得假设其存在 |

### 10.4 联合验收执行手册（2026-11-07 定稿；规范源=本节，引擎侧镜像=workflow-server/docs/modu-integration-proposal.md §7）

> **同步纪律**：本节与引擎侧文档 §7 的 **J 编号、判据、env 名、密钥引用名逐字对拍**——改任何一条必须
> 两边同批改，单边修改视为漂移（与 §10.1 协议同一条纪律）。验收完成后两边文档各回填一行
> 「J1–J5 全 PASS（日期）」；任一 FAIL/BLOCKED → 记录进两边文档同一张表，回炉后重跑该链。

#### 10.4.0 前置条件（全部就绪才开始，缺一项即 BLOCKED）

| # | 端 | 条件 | 检查办法 |
|---|---|---|---|
| P1 | 双端 | 代码到位：modu 侧 main 分支含 L16/L17/L18/L19；引擎含 E1–E5（E5 报告两份都在） | modu `git log`；引擎 `docs/mbel-alignment.md`+`mbel-parity-report.md` 在场 |
| P2 | 引擎 | 引擎侧预检绿：`API_BASE_URL=… SMOKE_WEBHOOK_SECRET=… npm run api:smoke`（37 条 trunk 断言，E3） | 引擎侧贴 smoke 输出 |
| P3 | 双端 | 验收环境：引擎起在 `<engine-host:port>`（本机双进程或引擎 deploy.md compose 样例）；modu serve 起演示项目（验收专用目录，**不入 examples/**——用 leave 复制改名，避免污染案例纪律） | 双方 `/health` 200 |
| P4 | modu | RS256 就绪：`MODU_JWT_PRIVATE_KEY_FILE`/`MODU_JWT_PUBLIC_KEY_FILE` 成对 + `MODU_JWT_ISSUER=https://modu-accept.local`（验收专用 iss，两边文档同值）；`curl :port/.well-known/jwks.json` 200 且 `/health.observability.jwtAlg=RS256` | curl 输出 |
| P5 | 引擎 | `AUTH_JWKS_URL=https://<modu-host:port>/.well-known/jwks.json` + `AUTH_ISSUER=https://modu-accept.local`（与 P4 逐字相等）；`AUTH_SECRET` **不配**（JWKS 模式与 HS256 互斥，引擎 config 强制） | 引擎启动日志 |
| P6 | 双端 | 回传密钥同值分发：`OUTBOX_WEBHOOK_SECRET`（引擎）= `MODU_HOOK_WF_TOKEN` 所在 hook 的 `signature.secretRef` 解析值（modu env）——**值不进任何配置文件/清单/文档**，双方各自 env 注入，本手册只记引用名 | 双侧各自 `env | grep -c` 不落值 |
| P7 | modu | 演示项目四键就位：`hooks.json`（wf-callback：`signature.secretRef` + `fields` + `dedupeBy`）、`reconcile.json`（wf-requests 条目）、`integrations.json`（发起用 afterCommit 写集成 + 对账用 read 集成，endpoint 都指向引擎）、`models.json`（审批投影表：`status`/`instance_id` 列） | `node scripts/modu.mjs check --project <目录>` 绿 |
| P7+ | modu | **可跑示例**：`examples/workflow-approval`（项目四键 + README 手动步骤 + 一键脚本 `node scripts/run-workflow-approval-example.mjs`：dev-pg → 引擎 → modu serve → 两级审批 completed → HMAC 回调落真表）；本地审批对照见 `examples/approval` | ✅ 2026-11-29（脚本实测回路走通） |

#### 10.4.1 验收链（J1–J5；每链一张记录表：步骤 / 期望 / 实际 / 证据 / 判定）

> **执行视角（2026-11-07 补）**：**J1–J4 的全部驱动动作可由 modu 侧单一操作者完成**——引擎作为
> 已配置的黑盒服务（P5/P6 的 env 配置与起停是机械操作，不需要引擎侧编码知识），approve 等动作
> 直接 curl 引擎 REST API。**J5-2 渲染对照与 Embed 实链对测除外**——它们需要 workflow-workbench
> 的 UI 在浏览器在场，curl 拿不到「引擎怎么渲染表单」。另：PASS 可从 modu 侧判定，**FAIL 的诊断
> 不能**——引擎侧终端保持 logs + psql 跟随（outbox 表 / 投递日志 / JWKS 拉取日志在引擎侧）。

**J1 · 身份链（modu = IdP）**

| 步骤 | 操作方 | 期望 |
|---|---|---|
| J1-1 | modu | `POST /api/auth/login` 取 modu 的 token（RS256 签发，`alg=RS256`、`iss=https://modu-accept.local`） |
| J1-2 | 引擎 | 用该 token 调引擎任一需鉴权 API（如 `GET /v1/instances/{id}`）→ **200**（引擎 `auth.guard` 经 `AUTH_JWKS_URL` 验签通过） |
| J1-3 | 引擎 | 用**改过 issuer 或签名**的 token 调同一 API → **401**（`AUTH_ISSUER` 逐字相等的对称约束） |
| J1-4 | 双端 | 确认 modu 侧**从未配置** `AUTH_SECRET`/引擎密钥（`grep` modu 项目 env 与文档）——反面形态（共享密钥铸 token）未出现 |

判据：J1-2 通过 + J1-3 被拒 + J1-4 检查通过。对应 §8 验收 1 的身份半边。

**J2 · 审批全链（发起 → 引擎审批 → 回传 → 投影收敛）**

| 步骤 | 操作方 | 期望 |
|---|---|---|
| J2-1 | modu | 执行演示项目发起命令（afterCommit 集成调引擎发起实例 API）→ modu 业务行落库，`status=running`，`instance_id` 存引擎实例 id |
| J2-2 | 引擎 | 引擎侧确认实例 `running`（workbench 或 API）；执行 approve → 实例终态 `completed` |
| J2-3 | 引擎 | outbox 投递带签名信封回调 modu 的 hook 端点（`x-workflow-timestamp`/`x-workflow-signature`/`x-workflow-delivery`）→ 2xx |
| J2-4 | modu | 投影状态列变 `completed`；审计含 `hook.wf-callback` ok 条目且 `inputSummary` 带 `delivery=`；`running` 期间对同一单执行 update 命令 → **被服务端拒**（§8 验收 3，不是前端 disabled） |
| J2-5 | modu | 应用侧配置检查：演示项目 `.modu/` 里**搜不到**引擎 URL/token 明文（只有引用名与集成声明）——§8 验收 1 |

判据：J2-1…J2-5 全过。这是 §10.1-B/C 的端到端正例。

**J3 · 签名防护（回传不可伪造）**

| 步骤 | 操作方 | 期望 |
|---|---|---|
| J3-1 | 引擎（模拟攻击者） | 向 modu 的 hook 端点发**无签名**信封 → 401 `HOOK_SIGNATURE_INVALID` + 审计 rejected |
| J3-2 | 引擎 | 发**坏签名**（错误密钥计算）→ 401 + 审计 |
| J3-3 | 引擎 | 发**过期时间戳**（ts − 1h）→ 401 `HOOK_SIGNATURE_EXPIRED` + 审计 |
| J3-4 | 引擎 | 把**正确签名**的原信封重发一次 → 200 duplicate、modu 行数不变（dedupeBy，恰好一次） |

判据：J3-1…J3-3 全拒且留痕，J3-4 幂等。对应 §8 验收 4。

**J4 · 对账链（webhook 是叫醒铃，不是权威）**

| 步骤 | 操作方 | 期望 |
|---|---|---|
| J4-1 | 引擎 | 停掉 webhook 投递（`OUTBOX_WEBHOOK_URL` 置空或 `OUTBOX_WORKER=false` 重启）——引擎侧事件只落表 |
| J4-2 | 双端 | 完成一笔新审批（发起 → approve）；modu **收不到**回调，状态列停留 `running` |
| J4-3 | modu | 对账 worker 在一个周期内（`reconcile.json` 的 `olderThanSeconds` 到期后）轮询 `GET /v1/instances/{id}` → 状态列收敛 `completed`（**兜底巡检收敛**；主路径见 J4-6——2026-11-29 J4-3 落地后语义改写） |
| J4-4 | 引擎 | 让引擎整个不可达（停进程）→ modu `/health.observability.reconcile.entries[].lastError` 非空（**未对账**可观测），投影列保持 `running` 不猜终态（§8 验收 6：是「未对账」不是「无信号」） |
| J4-5 | 引擎 | 引擎恢复 → 下一对账周期收敛；引擎 outbox `stats()`/`requeue()` 可用于排障（E5 侧 facts） |
| J4-6 | 双端 | **主路径（2026-11-29 J4-3 落地）**：实例到终态 → 引擎 outbox 发 `instance.completed` / `instance.failed`（信封 v1 兼容追加）→ 经 hook 端点回调收敛投影列；`modu_app.wf_events` 有 `event_type = instance.completed` 且 aggregate_id 对得上（verify:workflow 步 8 断言） |

判据：J4-3 兜底收敛 + J4-4 如实可见 + J4-6 主路径事件在案。对应 §10.1-C。

**J5 · 编译一致性（声明层 + 渲染层；与「渲染对拍」合并执行）**

| 步骤 | 操作方 | 期望 |
|---|---|---|
| J5-1 | modu | 取引擎 conformance 真定义（expense/leave）→ `node scripts/modu.mjs compile-workflow <definition.json> --out/--meta` → 产物过 validateSpec；`formFingerprint` 记录在案 |
| J5-2 | 双端 | 同一 definition 双端渲染逐字段一致（引擎 form 渲染器 vs modu DataForm）：字段清单/label/必填/min-max/条件显隐——已知近似（section 拍平、multiSelect→tags、7 种无对应控件报错）按编译器声明记录，不算 FAIL |
| J5-3 | modu | 修改 definition 任一字段 → 重编指纹变化（`compileStaleness` 检出），演示「钉版失效重编」闭环 |

判据：J5-1/J5-3 通过 + J5-2 逐字段对照表无未声明差异。对应 §8 验收 2（Embed 实链对测是**另一项独立对测**，对应 §8 验收 5，不在 J1–J5 内——待 workflow-workbench 嵌入组件协议对齐后单独执行）。

#### 10.4.2 结果登记（两边同表）

| 链 | 判定（PASS/FAIL/BLOCKED） | 日期 | 证据位置 | 备注 |
|---|---|---|---|---|
| J1 身份 | — | — | — | — |
| J2 审批全链 | — | — | — | — |
| J3 签名防护 | — | — | — | — |
| J4 对账 | — | — | — | — |
| J5 编译一致性 | — | — | — | — |

> 全 PASS → 本文件头部状态与引擎侧提案文档各加一行「联合验收完成（日期）」；E5 之后的四项联调里，
> Embed 实链对测单独走（协议对齐未知数），不阻塞本手册的 J1–J5。

## 11. 内化部署形态（2026-11-28，L182/L184）

引擎已收编进仓（`workflow-server/` + `workflow-workbench/`，溯源见各自 `VENDORED.md`；决策与分层
路线见 [workflow-internalization.md](workflow-internalization.md)）。本文 §1–§10 的契约、口径与
验收链条**原样适用于进程外部署形态**；内化形态的差异只有一处——**引擎进程与 modu 同机部署**，
绑定链路不变、跳数不变，只是网络拓扑从"跨主机"变"回环"：

| 环节 | 外部部署（§1–§10） | 内化部署（缺省叙事） |
|---|---|---|
| 引擎部署 | docker compose（postgres/api/worker） | `workflow:install` → `dev-pg`（PGlite socket）→ `db:migrate` → `api:start` |
| 身份 | 同左（modu IdP，`AUTH_JWKS_URL` 指 modu） | 同左（回环指向；RS256/JWKS 全复用，L16） |
| 回调 | engine → modu `/api/hooks/<id>`（HMAC，L17） | 同左（回环；M3 候选：Outbox `localHandler` 省一跳，双跑后再切） |
| 编译/嵌入/对账 | L18/L19/L17 原样 | 同左 |
| `modu_app.*` 投影列 | 同左 | 同左（§2.2 口径 1/2 不变） |

门禁：`verify:workflow`（双层：零网络契约层 + 双进程回路层——IdP 签发 → JWKS 验签 → 幂等发起 →
HMAC 回调 → 状态列 transition → reconcile 收敛）。studio（专有）不进仓，经发布 API 对接，
"闭源设计器是开源后端的客户端"边界不变。
