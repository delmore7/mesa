# 工作流引擎内化（决策 · 2026-11-28，L182/L183/L184）

> **一句话**：复杂流程引擎从"外接"改为"**收编进仓、可插拔部署、分阶段融合**"——收编不是重写：
> Apache-2.0 的 workflow-server / workflow-workbench 原样迁入 Mesa 顶层，冻结 HTTP 契约不变，
> L16-L19 已交付的绑定资产全量复用；进程外适配器路线保留为替代部署形态。

## 0. 为什么反转（用户决策 2026-11-28）

原口径（[workflow-binding.md](workflow-binding.md)、铁律 8）是"复杂流程不自建，接外部引擎"。
现改为完全内化，理由：

1. **血缘零摩擦**：引擎与 modu 同为 Node 24/ESM/TS 5.9；同一 MBEL v0.5.0 wasm（双方 BUILD.md
   钉同一 SHA-256）；webhook HMAC 信封与 `modu-server/src/webhookSignature.ts` 是同一冻结格式；
   PG outbox `FOR UPDATE SKIP LOCKED` 与 `modu_outbox` 同款模式——绑定期做的就是"把两套对齐"，
   现在对齐已完成，内化不再有语义缝隙。
2. **绑定资产不浪费**：L16（IdP RS256/JWKS）、L17（hook HMAC + 对账调度）、L18（definition→物料
   编译器）、L19（embed 桥）全部继续复用；进程外部署形态下它们原样工作。
3. **许可证干净**：workflow-server / workflow-workbench 都是 Apache-2.0；studio 专有且其自身
   AGENTS.md 硬边界禁止进开源仓——不收编，保持 API 客户端对接（"闭源设计器是开源后端的客户端"）。
4. **可插拔**：引擎是独立进程/独立 npm 工程，不进 modu-server 产物；不启用 = 零存在。

## 1. 三仓盘点结论（探底 2026-11-28）

| 仓 | 许可 | 规模 | 处置 |
|---|---|---|---|
| workflow-server | Apache-2.0 | ~32.5k 行（api 16k / contracts 7.8k / engine+persistence 3.7k / conformance 3.5k） | **收编** `workflow-server/` |
| workflow-workbench | Apache-2.0 | ~23k 行（pc/h5/embed + form-runtime/ui/client） | **收编** `workflow-workbench/` |
| workflow-studio | 专有（all rights reserved） | ~13k 行（Vue Flow 设计器） | **不进仓**；经 `POST /v1/definitions` 等 API 对接 |

关键事实：34 张 `workflow_*` 表（Kysely + PostgreSQL，16 个迁移）；api 服务层 ~16k 行**无单测**
（行为靠 smoke 1108 行 + conformance 10 场景兜底）——这是"分阶段"的硬理由；双表达式求值器
（MBEL wasm 公开面 + 自研 JS 求值器管边条件/表单规则）必须**成对迁移**（已是同一仓）；
`dev-pg.mjs` 提供 PGlite socket 的 Postgres 协议端点——**零 docker、零外网可真跑**。

## 2. 分层路线

### M1 收编（L183，已交付）

- `workflow-server/`、`workflow-workbench/` vendored 进 Mesa 顶层；`VENDORED.md` 钉上游 commit。
- **不进根 workspaces**：依赖树（NestJS/Kysely/@aws-sdk/Vue/@vue-flow/playwright）不污染主
  lockfile，`typecheck --workspaces` 不扫它，check-boundaries 固定扫描路径不碰它。M3 再定并轨。
- 已删除上游死目录 `packages/contracts/`；workbench 侧 studio 的 `file:` 耦合随 studio 留在上游。
- 根编排：`workflow:install` / `workflow:test` / `workflow:migrate`。

### M2 可插拔部署（L184，已交付）

- 部署形态两选（同一契约、同一绑定）：
  1. **单机回环（Mesa 缺省叙事）**：`dev-pg`（PGlite socket）→ `db:migrate` → `api:start`；
     modu 以 IdP 出签（`MODU_JWT_PRIVATE_KEY_FILE` + `/.well-known/jwks.json`，L16），
     engine `AUTH_JWKS_URL` 指向它；回调走 modu `/api/hooks/<id>`（L17 HMAC 验签）；
     对账走 reconcile.json（L17 调度）；definition 用 `modu compile-workflow` 编译（L18）。
  2. **外部部署（原 workflow-binding 形态）**：docker compose（postgres/api/worker）+ 远端 modu；
     绑定配置不变。
- **verify:workflow 双层门禁**（`scripts/verify-workflow.mjs`）：
  - 零网络层：`workflow:test`（contracts:check + conformance:check + node:test 单测）；
  - 回路层（真跑双进程）：modu IdP 签 token → engine JWKS 验签 → `Idempotency-Key` 发起实例 →
    engine webhook HMAC 回调 modu 侧 `/api/hooks/<id>` → modu 状态列 `transition` → reconcile 对账收敛；
  - 登记 `verify-all` EXCLUDED（双进程 + 端口 + PGlite socket；零网络层由 workflow:test 常跑）。

### M3 融合批次（2026-11-29 部分落地；M3.2/M3.3 待前置件）

按收益排序的候选（每项独立立项 + Claim）：

1. **回调省一跳**：✅ **已落地（2026-11-29，真 PG 同机形态）**——`modu-server/src/wfOutboxBridge.ts`
   （`MODU_WF_OUTBOX_DSN` + `MODU_WF_OUTBOX_HOOK_ID` 开关）：直连引擎库租约式认领
   `workflow_outbox`（单条 UPDATE，无行锁等待），进程内走 hook 管线（同一映射 / dedupeBy+upsert
   幂等 / HMAC 同 §10.1-B），retry/死信复用引擎侧字段；运行态进 `/api/apps` 每应用段。
   **实测限制**：PGlite socket（dev 回环）上跨连接写操作**永久阻塞**（engine 的 Kysely 会话持写、
   其它连接的 UPDATE 永不返回，`for update skip locked` 与 statement_timeout 均无法解）——
   dev 回环形态不用桥，走引擎 HTTP 回调（M2 缺省叙事）；verify:workflow 回路层即此形态
   （30 断言含引擎 outbox 落账核行）。双跑：桥与引擎 HTTP worker 可并行（`status='pending'`
   条件认领 + hook 幂等，重复投递无害）。
2. **身份 DI**：同进程形态下 token 往返替换为 `resolveActor` 依赖注入（`registerSystemRoutes`
   模式）；JWKS/RS256 保留给真正外部消费者。**待件：同进程融合形态拍板**（M3.3 同）。
3. **persistence 并轨**：Kysely/pg → modu 侧 store 与迁移体系（骨架库裸表 `modu_wf_*`）、34 表迁移
   重写、PGlite 双跑——**最大重写面**，需要 engine api 层先补单测才可动（§4 前置件不变）。
4. **版次归属拍板**：✅ **已拍板（2026-11-29，拍板记录 #2「全做并归 mesa」）**——版次缝取
   **enterpriseSurface 缝**（本文默认倾向采纳）；M1/M2 阶段引擎不进 modu-server 产物，版次闸
   仍无对象，融合形态落地时生效。

## 3. 口径修订（随本决策生效）

- **铁律 8**：加"收编例外"——外部系统只集成、不重造；**已收编的引擎不算重造**（代码原样迁入，
  有上游 commit 溯源），内化后它不再是"外部系统"，但其**契约冻结纪律不变**（openapi/JSON Schema
  是唯一真相源，modu 侧编译器/嵌入物只消费不复制）。
- **workflow-binding.md**：新增内化部署形态章节；三方契约表原样适用于进程外形态；两处 §2.2 口径
  （数据权威在 modu、挂接键存 instance id）**内化后依然成立**。
- **approval-plugin-layering.md §4**：不变量 3 改双形态口径（本地 DSL 与外部引擎**或内化引擎**
  共用"一行投影状态列 + 一条回传命令"）。

## 4. 明确不做（本周期）

- studio 不进仓（专有 + 自身硬边界）；AGPL 的 silo 存储不进仓（S3 协议外置，同上游 NOTICE）；
- 不做 BPMN 2.0 / 通用低代码 / Redis·Kafka / 多 region（引擎自身 12 条 non-goals 继续有效）;
- 不重写 engine api 服务层（16k 行零单测，先补测试再动；M3.3 的前置件）;
- 不把 vendored 依赖树并进根 lockfile（M3 并轨判据：引擎 api 层有单测 + 融合形态拍板）。

## 5. 验收（本批）

1. `workflow:install && workflow:test` 全绿（vendored 契约/单测/场景在 Mesa 仓内可复现）。
2. `verify:workflow` 双层绿：零网络层 + 回路层（双进程真跑，HMAC 验签、幂等发起、状态列
   transition、对账收敛逐项断言）。
3. 文档口径三处落档 + claims L182/L183/L184 + `verify:trace`/`verify:docs` 绿。
4. base 既有门禁零回归（vendored 不进 workspaces，typecheck/test/boundaries 不受影响）。
