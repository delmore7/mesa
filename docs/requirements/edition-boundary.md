# MESA 版次边界：开源核心 vs MESA Pro

状态：**目标边界已定，迁移中（2026-11-28）**。本文件是功能归属的唯一清单；迁移批次与保留结构在这里维护。

## 一句话

**MESA 是核心引擎；MESA Pro 是企业级运营面、高级内容与 MCP 编排面。**
基础仓不锁核心能力；Pro 卖 base 没有的能力，而不是把 base 已有功能上锁。

**迁移策略：形状先行（2026-11-28 调整）**——先把 Pro 的插件形状、目录/契约、授权矩阵定下来，具体运行时实现逐批补齐；不要求每个功能在迁移批次内立刻完成全部实现（多数据源尤其如此）。

## 归属

| 能力 | 基础仓 `mesa` | MESA Pro | 说明 |
|---|---|---|---|
| server / workbench 运行时 | ✅ | — | 单项目、自部署的基础运行面 |
| 配置/页面/逻辑/模型/数据源的**核心契约与校验** | ✅ | — | `@modu/contracts` 公开 API |
| CLI（serve/hub/check/validate/backup/restore/build…） | ✅ | — | 单写者；Pro 只编排 |
| 单项目 + 内置项目库数据源 | ✅ | — | 开箱即用 |
| **cockpit**（评审/配置面） | 仅 `--api-only` sidecar + ChangeSet 契约 | ✅ | UI/运营面在 Pro；base 数据端点暂由 base 持有（defer） |
| **审批** | `approvals.json` 契约；引擎/路由暂留 base（defer） | ✅ | Pro 操作面/UI/license；base 运行时删除待 trigger |
| **多数据源连接器** | 接口/最小示例；内置 adapter 暂留 base（defer） | ✅ | Pro 连接器产品面/凭据/健康检查；其余按需 |
| **packs**（数据包/绑定包/分发） | 仅格式契约 + `pack validate/verify` | ✅ | 安装、升级、回滚、停用/启用/移除 |
| **MCP 编排面 + context 记忆** | 仅目录/路径契约 | ✅ | `mesa-mcp`、工具面、context 实现 |
| license 签发 / pack 签名 | 仅验签 | ✅ | 签发私钥永不进 base |
| 高级 packs/行业模板/连接器 | — | ✅ | 商业内容 |
| 企业治理（SSO/SCIM/多租户/合规/审计留存） | — | ✅ | 后续 Pro 主线 |
| 校验/门禁/缺口回流/导出/备份/审计读 | ✅ 永久免费 | — | base 的承诺不改 |

## base 必须保留的结构（即使能力在 Pro）

这些是 Pro 的插入点，**不能因为功能迁移而删除**：

```
<项目>/.modu/
├── mcp/context/          # Pro 记忆，base 不读；保留目录与约定
├── proposals/            # 评审提案（cockpit/Pro 写，base CLI 可应用）
├── packs.lock.json       # pack 安装台账格式
├── approvals.json        # 审批定义格式（Pro 运行时消费）
├── connectors/            # Pro 连接器清单（base 只校验形状/引用）
└── datasources.json      # 多数据源描述符格式（Pro 连接器消费）
```

base 侧保留：

- `@modu/contracts` 中对应的**类型/校验/版本**，Pro 只依赖 contracts；
- CLI 的只读/校验入口（`validate`、`check`、`pack verify` 等）；
- 目录初始化与文档约定（`modu new` 不因 Pro 缺失而报错）；
- **长期不得**在 base 里新增 Pro 运行时（cockpit 服务、审批执行器、真实连接器、pack 安装器、MCP context 写入）。
- **当前已知例外**：审批引擎/路由、datasource adapter 工厂、cockpit 数据端点是 defer 的 base 残留，详见「运行时归属决定」；这是待删除清单，不是新增能力。

## 插件与授权（Pro 命令必须对应 license）

Pro 的能力按**插件**授权，不按“客户端有没有这个文件”授权。license payload 增加：

```json
{
  "customer": "ACME",
  "expiresAt": "2027-12-31T23:59:59Z",
  "limits": {
    "projects": 10,
    "plugins": ["approvals", "datasource.postgrest", "pack.finance"]
  }
}
```

- `limits.projects`：可创建项目数上限；由 Pro 的项目创建命令检查。
- `limits.plugins`：已授权插件 id；支持 `*` 通配。
- 插件 id 约定：`approvals`、`datasource.<kind>`、`pack.<id>`、`cockpit`（企业版 UI）。
- base 只提供**插件宿主接口与目录约定**（`.modu/plugins/`、`.modu/approvals.json`、多数据源描述符、packs 格式），不实现插件运行时。
- Pro 命令执行前调用 `loadEntitlements`（base `modu license verify --json` 的包装）：
  - license 缺失/无效 → 拒绝；
  - 插件未授权 → 拒绝，错误码 `PLUGIN_NOT_LICENSED`；
  - 项目数超限 → 拒绝，错误码 `PROJECT_QUOTA_EXCEEDED`。
- 严格防破解仍靠服务端配额/签发；本地 license 是**授权控制项**，不是绝对锁。
- Pro 不实现第二份验签：验证统一经 base CLI / contracts。

## 运行时归属决定（2026-11-28）

**暂缓把审批引擎、datasource adapter 工厂、cockpit 数据端点搬进 Pro**；base 仍是这些运行时的 owner。

> Pro 侧对应记录：`mesa-pro/docs/runtime-decision.md`（私有仓）；机器标志 `RUNTIME_DECISION = defer`。
> 本节的删除清单与 trigger 必须与它同步；两仓不一致时先改文档再动代码。
Pro 已有操作面/UI/连接器进程，当前没有客户要求 base 物理不包含运行时。

**2026-12-05 · F2-5 withdraw/transfer/add-sign 写委托 v1**：三者在 `MODU_RUNTIME_HOST=pro` 时也由
Pro 引擎执行（CAS + 撤回/转交/加签通知，已加签幂等成功）；approve/reject/submit 已先行委托。

**2026-12-05 · F2-5 decide 写委托 v1**：`MODU_RUNTIME_HOST=pro` 时 approve/reject 由 Pro 引擎执行
（乐观锁 CAS + 创建人/下一步/会签通知 + `onApprove/onReject` 回调经 outbox）；submit 已先行委托，
withdraw/transfer/add-sign 仍走 base。

**2026-12-05 · F2-5 submit 写委托 v1**：`MODU_RUNTIME_HOST=pro` 时 `POST /api/approvals/:id/submit`
由 Pro 引擎执行（同序闸门：进行中去重 / resourceStateWhen / 无审批人拒绝；通知/审计走 base 端口；
错误码映射回 `APPROVAL_*`）。decide/withdraw/transfer/add-sign 仍走 base，按 RT-3 顺序继续。

**2026-12-05 · F2-5 写基座**：审批实例行存储（base 现有表、raw SQL、可传事务句柄）与审计映射已落地，
真库门禁验 insert/get/list/update + 回滚；写委托路由仍关，等产品行为对账。

**2026-12-05 · F2-5 列表委托 v1（只读）**：`MODU_RUNTIME_HOST=pro` 时，`GET /api/approvals`
的可见性判定由 Pro 引擎做（base 适配器读现有表，响应形状不变）；写委托仍关着，等真事务端口。
双跑 E2E：pro 模式 requester/manager 各见 1、stranger 0；base 模式不委托。

**2026-12-05 · F2-5 引擎 v1.1 端口**：代理投票（`activeDelegation`/`delegatedFrom`）、
`withdraw` / `transfer` / `add-sign` / `delegations` 的端口已冻结；Pro 引擎对应实现 10/10 单测。

**2026-12-05 · F2-5 契约冻结（RuntimeContext + 端口）**：`runtimeHost.ts` 定义
`RuntimeContext`（actor/tenant/`allow()`）与审批端口（存储/事务/审计/角色组织解析/MBEL）；
base 仍是权限与存储 owner，Pro 只实现状态机。Pro 引擎 v1（list/submit/decide）见
`mesa-pro/docs/approvals-runtime.md`；接线与删除 base 旧引擎按 RT-3 顺序，删除需 trigger。

**2026-12-05 · F2-5 foundation（宿主 rt schema）**：`RuntimeHost.schema.migrations` 声明
命名空间化、追加式版本；base 的 `migrateRtSchema` 在自身迁移之后执行并记 `schema_version:<ns>`。
Pro 声明 `pro_approvals` v1（审批实例表），为引擎提供表基座——base 仍是 rt 迁移唯一 owner。

**2026-12-05 · F2-2 v1（cockpit 进程内）**：`api.ts` 导出 `createCockpitHandler`，Pro 的
`mesa-cockpit` 在同一进程里挂 base 的 cockpit 数据 handler（loopback origin/actor 规则不变），
不再起 sidecar 子进程；数据装配仍在 base，端点迁移仍 defer。

**2026-12-05 · F2-1 接缝落地**：base 新增 `modu-server/src/runtimeHost.ts`（结构对齐、无共享代码）——
datasource 的**传输**可被进程内宿主接管，`dataProxy` 的权限/数据范围/字段策略/审计仍在宿主之前执行，
宿主只替换最后一段 HTTP 转发（`forward`）。双跑开关 `MODU_RUNTIME_HOST=base|pro`（缺省 base = 旧行为）；
Pro 侧 `src/runtime/` 注入，csv 是首个进程内实现，其余 kind 仍走旧路径。

- 这是**有意 defer**，不是迁移遗漏；删除清单在 trigger 出现前不执行。
- 复核触发：客户要求 base 运行时不可见、base 阻碍 Pro 能力、合规物理分离、必须执行删除。
- 触发后试点顺序：datasource plugin host → cockpit data endpoints → approval engine。

## base 删除清单（Pro 替代绿后才动）

先列清单，**Pro 对应实现与 e2e 全绿前不删**；避免“删了 base、Pro 还没接上”。

| 区域 | 可删对象 | 保留/前置条件 |
|---|---|---|
| context | `scripts/context-memory.mjs`（已删） | `.modu/mcp/context/` 约定保留 |
| packs | `packages/core/src/pack/packOps.ts` 旧安装器（已删） | `validate/verify` + lock/signature 契约保留 |
| cockpit | `modu-cockpit/`（已删）、`pages/cockpit/**`（已删） | `modu cockpit --api-only` 数据 sidecar、contracts 保留 |
| cockpit 数据 | `modu-server/src/cockpitData.ts` / `cockpitServer.ts` / `cockpitMatrix.ts` | 先决定数据端点迁 Pro 还是长期由 base 提供；Pro UI 依赖它 |
| approvals | `modu-server/src/logicService.ts` 审批方法/状态机、`routes.ts` 审批/委托 handler、相关测试 | Pro 引擎/路由替代绿后；`.modu/approvals.json` 契约与 parse 保留 |
| datasource | `packages/core/src/datasources/factories.ts` 内置 connector 装配、`rest/supabase/pglite/jsondir` 适配器 | connector registry/接口、`.modu/connectors`、contracts 保留；先决定 plugin host |
| cleanup | 旧门禁/证据/文档 | 双仓 CI + e2e 绿 |

## 迁移顺序（每批必须两边都绿）

**原则：先形状/契约，后运行时；不要求一个批次内完成全部实现。**

| 批次 | 已完成（形状/切口） | 后续实现 |
|---|---|---|
| 1. context | base 只留 `.modu/mcp/context/`；Pro `context_*` 工具 | 收口文档/权限 |
| 2. packs | base 只留格式 + `pack validate/verify`；Pro 全生命周期 + license | 收口平台证据/旧测试 |
| 3. cockpit | base 删 `modu-cockpit` 包与 UI 页面；Pro UI + API-only sidecar | 数据端点迁移 defer（trigger 见运行时章节） |
| 4. approvals | `approvals.json` 契约 + Pro CLI/MCP 操作面 + license | 引擎/路由迁移 defer（trigger 见运行时章节） |
| 5. 多数据源 | `.modu/connectors/` 契约 + 发现面 + Pro 连接器子集（CSV/GraphQL/SQLite/MQTT/Redis） | 其余连接器按需；base adapter 删除 defer |
| 6. 清理 | docs/claims/CI 对齐 | base 旧运行时删除 |
6. **收尾**：删 base 的 Pro 文档/示例/测试，更新 gates、README、契约语料、发布说明。

## 硬约束

- **不破坏已公开的 base 承诺**：校验、门禁、缺口、导出、备份、审计读永久免费。
- **Pro 不 import base 源码**：只经 `@modu/contracts`、`modu ... --json`，以及构建期组合的 base
  runtime API 产物（`modu-server/dist/modu-api.mjs`：`runCli` / `setExtensionHostOverride` / `cliVersion`）。
  产物是 Apache，编进商业二进制时附 LICENSE/NOTICE；Pro 仍不 import base 内部模块。
- **单写者**：`.modu/` 仍由 base CLI 写；Pro 只写 `.modu/mcp/context/`。
- **删除前先有 Pro 对应实现与测试**：不允许 base 删了、Pro 没接，留下空洞。

## 逐文件删除清单（S6，2026-11-29 盘点；触发器见「运行时归属决定」，Pro 替代未绿前不删）

> Pro 可接管最小接口见 `mesa-pro/docs/interfaces.md`（§3 cockpit 端点 / §4 审批 / §5 多数据源）；
> 本清单是它的 base 侧镜像——每个接管面列出「删 / 留 / 拆」的逐文件处置。机器可读账本在 Pro
> （`src/plugins/interfaces.mjs`）；两仓每批次退出时同步复核（mesa-doc rollout-plan G3）。

### A · approvals 引擎/路由（pilot 顺序第 3，状态机最重，最后搬）

| 对象 | 处置 | 说明 |
|---|---|---|
| `modu-server/src/routes.ts` 的 approval 端点装配（approvalDefinitions / approvalsGet / approvalSubmit / approvalDecide / delegations） | 删 | 端点迁 Pro 引擎；URL 与语义按 interfaces.md §4 冻结 |
| `modu-server/src/store.ts`：`modu_approval_instance` DDL + createApproval / getApproval / listApprovals / findActiveApproval / updateApprovalIfPending / updateApproval 等方法 | 删 | 引擎运行态；`.modu/approvals.json` 契约不受影响 |
| `modu-server/src/logicService.ts`：approvals 装载、approvalSteps 状态机、SLA 定时器、approval.callback 事件 | 删 | 引擎主体；`approval.callback` 语义按 interfaces.md 冻结后由 Pro 重建 |
| `packages/core/src/logic/approvals.ts`（parseApprovalFile / ApprovalDef / ApprovalStepState） | **留** | contracts，Pro 接管后仍消费 |
| `modu_approval_instance` 存量数据 | 迁 | 数据随引擎搬（B1 后属 rt 段，随 rt 迁移器归段） |
| 门禁：verify:runtime 审批段 / verify:scope 审批数据范围用例 | 拆 | Pro 引擎过同样口径（双仓 e2e） |

### B · cockpit 数据端点（pilot 顺序第 2，只读优先）

| 对象 | 处置 | 说明 |
|---|---|---|
| `modu-server/src/cockpitServer.ts`（/api/cockpit/project、/api/cockpit/page/:id、/api/changes*、/api/attention 端点装配） | 删 | UI 已在 Pro；端点契约按 interfaces.md §3 |
| `modu-server/src/cockpitData.ts` / `cockpitMatrix.ts` | 拆 | 数据装配随端点迁；与 base 读面共享的查询函数先抽公共再搬 |
| `modu-server/src/proposalApi.ts`（HTTP 提案端点） | 删 | 端点迁 Pro |
| `modu-server/src/proposalStore.ts` + `modu change` CLI | **留** | ChangeSet 通道是单一写者底座，base CLI 共用；只有 HTTP 面迁走 |
| `modu-server/src/workItems.ts` | **留** | work/attention 是 base 语义（`modu work` CLI），cockpit 只读它 |
| `modu-server/src/cockpitCli.ts`（--api-only sidecar 装配） | 拆 | 数据端点迁走后 sidecar 退役；启动器形态随 Pro 决策 |
| 门禁：studio-cockpit.md 对拍段 / 相关 verify 段 | 拆 | Pro UI + Pro 数据端点过双仓 e2e |

### C · datasource adapter 工厂（pilot 顺序第 1，切口最薄）

| 对象 | 处置 | 说明 |
|---|---|---|
| `packages/core/src/datasources/factories.ts` 的第三方 kind 注册块 | 拆 | 内置 `mock / pglite / proxy / rest`（铁律 2 可写集 + facade）留 base；第三方 kind 注册随连接器迁 Pro，逐 kind 记账 |
| `packages/core/src/datasources/registry.ts` / `types.ts` / `kinds.ts` / `writeGate.ts` / `auth.ts` / `tokens.ts` / `operations.ts` / `store.ts` / `connector.ts` | **留** | registry/接口/写门禁 = Pro 插入点（数据源可扩展内核零改动，铁律 9） |
| `packages/core/src/datasources/mock/`、`proxyProvider.ts` | **留** | 内置演示与 facade 不上锁 |
| `.modu/connectors/` 清单 + `modu connector list/show/validate` 发现面 | **留** | Pro 连接器消费的发现面（免费承诺） |
| 门禁：verify:runtime 数据源段按 kind 裁剪 | 拆 | 未实现 kind 明确报「未授权/未实现」，不静默假装可用（interfaces.md §5） |

### 复核纪律

- 本清单是**计划态**：任何一行在 Pro 替代（含测试 / 双仓 e2e）未绿前不得动手（触发器见「运行时归属决定」）；
- 每行动手时：本表改状态 → 上方归属表改行 → Pro `src/plugins/interfaces.mjs` 账本同步 → 双仓 e2e 绿；
- 「删」的对象删除后不得留悬空引用（verify:docs 退役引用检查 + check:boundaries 兜底）。

## 版本阶梯（2026-11-29 S10 定案）

**pro 是 base 的更大集合**：基础版 = 内核 + 内置能力，**不含插件机制**；Pro = 完整插件机制 + 生态件 +
商业面。实现方式：同一代码库、两套发行授权（entitlement claims），机制代码单一实现（唯一判定源、
开源可审计），**不复制两份宿主**。

| 能力 | 基础版（community） | Pro（license claims） |
|---|---|---|
| 页面 / 模型 / 命令 / 规则 / 流程投影 / 分析 / 记忆 / 备份迁移 / 网关 / 多应用 | ✅ | ✅ |
| 插件机制（T1 脚本装载 + `modu extension` 管理） | ❌ `extension.scripts` | ✅ |
| 签名信任档（signed 进程内插件） | ❌ `extension.signed` | ✅ |
| 贡献面（外部 datasource kind / 流程引擎面） | ❌ `contribution.datasource` / `contribution.flow-engine` | ✅ |
| pack 安装/分发、连接器、MCP、cockpit | ❌（PACK_PRO_ONLY 等既有边界） | ✅ |

- seam：`modu-server/src/entitlements.ts`（词表 + `resolveEntitlements`）；pro 的 license 校验器注入
  `MODU_ENTITLEMENT_TIER` / `MODU_ENTITLEMENT_CLAIMS`（base 不读 license 文件格式，单向依赖不变）；
- 判定单一源：插件的授权判定只在 `analyzeProjectPlugins`（check / serve / 热重载同口径）+
  `modu extension` 入口；fail-closed 且消息直说升级路径；
- 门禁：`verify:entitlement`（Community 拒绝 / Pro 放行 / 细粒度 claims / serve 同一判定 / CLI 门）。
