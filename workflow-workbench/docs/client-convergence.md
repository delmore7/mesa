# 双轨客户端收敛评估（workbench 手写 client vs 契约生成 SDK）

2026-11-15 · 结论：**建议分两阶段收敛到生成 SDK，Phase 1 本仓内可独立完成，无需改契约。**

## 1. 现状（实测）

| 维度 | `packages/sdk`（server 契约生成） | `packages/client`（workbench 手写） |
| --- | --- | --- |
| 来源 | `npm run gen:sdk`，钉住 `contracts/openapi.yaml@1.0.0` | 人工维护，按 UI 需要逐个补方法 |
| 覆盖 | 110 operations（全契约） | ~64 方法（约 58%） |
| 类型 | 请求/响应全部从 OpenAPI schema 生成 | 手写 interface，与契约同名异形 |
| 漂移 | — | 已漂移 ~46 op：定义/表单生命周期写（21 ops）、字典 CRUD（10 ops）、触发器、节点指标、归档查询、批量终止、单实例 terminate、outbox requeue、通知渠道 PUT、表达式 validate/evaluate 等 |
| 风格 | 泛型 `unknown` 响应 + `RequestOptions`（idempotency/ifMatch） | 具名类型 + abort signal + mock 切换 |

漂移的直接后果在 2026-11-14 审计里已经兑现：contract 有的能力 UI 长期无入口（双层缺口），
因为「先手写类型、再手写方法、再写 UI」的成本让每个端点的接入都变成一次小工程。

## 2. 方案对比

| 方案 | 改动量 | 风险 | 备注 |
| --- | --- | --- | --- |
| A. 维持手写 client，继续逐个补 | 每次 +1 端点 × 3 处 | 持续漂移 | 现状，不可持续 |
| B. 整体切换 SDK | 所有视图改调用点 | 大 | SDK 响应是 `unknown`，丢掉现有具名类型；mock 链路要重做 |
| **C. client.ts 内部委托 SDK，对外签名不变（推荐）** | 中 | 低 | `request()` 换成 SDK 调用，方法签名/类型保持现有具名形状；一次性补齐漂移的 46 个方法 |

### 推荐路线（方案 C）

1. **Phase 1（机械收敛）**：`packages/client` 增加 `sdk.ts` 薄封装（构造 WorkflowSdk，注入 baseUrl/token/fetch）；
   `client.ts` 的 `request()` 改为经 SDK 发请求，**方法签名与返回类型不变**；具名类型继续手写（它们是 UI 的真实需要），
   但每条 interface 注释标注对应的 openapi schema 名，漂移时可 diff。
2. **Phase 2（补齐漂移面）**：把审计列出的 46 个缺失方法按 SDK 直接补上（签名=SDK，返回 unknown 的先 `as` 具名类型），
   让 client 覆盖率追平 110/110；UI 侧再按需接入口。
3. **Phase 3（可选）**：契约加 codegen 注解把响应类型也生成进 SDK，client 的手写类型退化为 re-export；
   触发条件：下次因类型不同步返工 ≥2 次。

### 约束与不变量

- mock 链路不动：`USE_MOCK` 在 `request()` 层拦截的现行为保留（Phase 1 改动点内聚合）。
- Idempotency-Key / If-Match 语义经 SDK `RequestOptions` 透传，等价于现状。
- 权限仍由服务端判定；client 只做体验降级（AGENTS.md 硬边界不变）。
- SDK 是生成物（`packages/sdk` 只读），client 是唯一手写面——收敛后仍是双仓单向依赖：
  workbench 依赖 server 的生成产物，需要把 `@workflow/sdk` 以 file:/npm 包形式引入
  （现状 server 仓内包；Phase 1 需先决定发布方式：npm private registry 或 monorepo file: 链接）。

## 3. 决策点（需要拍板）

1. **SDK 分发方式**：file: 依赖（跟着 server checkout 走，CI 需 checkout 两仓）vs 发布私有包（引入 registry）。
   建议 file: 链接 + `.gitignore` 的产物目录，与 studio 消费 form-runtime 的既有模式一致。
2. **Phase 2 的 46 个方法是否全补**：建议全补（它们就是审计「双层缺口」清单），但 UI 入口仍按 P2/P3 排期接入。

> 本文档只做评估；Phase 1 动工前按上述决策点确认。
