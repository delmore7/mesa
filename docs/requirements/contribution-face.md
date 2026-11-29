# 贡献面注册：一等公民 kind（贡献面 v1 · S1 契约）

> 状态：✅ **S1–S4 全部落地（2026-11-29）**：契约+校验器、外部 kind 装载（每应用表+端点兜底）、
> 数据代理读通、停用显式降级、示例在 mesa-pro 仓（modbus-kit）、`kind-plugins` 11 断言（S11 后归 Pro CI）。
> 后续面（flow-engine 等）见 §6。
> 纲领依据：architecture.md §7.3（目标宿主「贡献面：物料、数据源 kind、流程节点、分析变换、工具、
> 策略、新 IR kind——需同时注册 schema + 校验器 + 执行器」）· 铁律 9（数据源可扩展，内核零改动）·
> 铁律 8（外部系统集成优先）· A2（执行器不带底座）。
> 关联：[project-extension-contract.md](project-extension-contract.md)（T1 manifest 宿主）、
> [external-adapter-contract.md](external-adapter-contract.md)（T2 进程外协议，本面复用）。

## 0. 一句话

**"一等公民 kind" 的含义是：加一种数据源/集成不用改平台代码、不用平台发版——部署级热拔插，
不是进程内热加载任意代码。** kind 包 = 薄清单 + 外部端点；真正的通信逻辑（连接/轮询/凭据/重连）
在独立进程里，平台只登记"这个 kind 存在、端点在哪、能力是什么"。

边界（平台纪律，写死）：
- **不做**进程内热加载 kind 代码（铁律 8「不做通用沙箱」；进程内代码只给签名可信方，且是 T1 插件面）；
- **不做** kind 插件进 pack（沿用 `PACK_PLUGIN_UNSUPPORTED` 先例：pack 只带声明式数据/绑定/配方）；
- **不做**写 kind 默认开（v1 能力词表只有 read/introspect/test；写 kind 需要单独判据，与铁律 2 一致）。

## 1. 贡献块（manifest 加法字段，§6.4）

扩展清单（`.modu/extensions/<scope>/<id>.json`）新增 `contributes` 数组（加法式，不改变既有字段语义）：

```json
{
  "version": 1,
  "id": "ext.business.modbus-kit",
  "enabled": true,
  "plugins": [],
  "contributes": [
    {
      "face": "datasource",
      "kind": "modbus",
      "title": "Modbus 网关",
      "endpoint": "http://127.0.0.1:8610",
      "capabilities": ["read", "introspect"]
    }
  ],
  "note": "modbus 网关进程暴露 rest 契约（T2）；平台只登记 kind 与端点"
}
```

字段（v1 收敛，未知键/未知词一律 fail-closed）：

| 字段 | 约束 |
| --- | --- |
| `face` | 闭词表：`datasource` / `flow-engine` / `designer`（后续面：`material` / `analysis` / `tool` / `policy` / `ir-kind`，每个面独立立项） |
| `kind` | `^[a-z][a-z0-9-]{0,39}$`；**不得与内置 kind 冲突**（`packages/core/src/datasources/kinds.ts#PROVIDER_KINDS`；冲突 fail-closed，不允许插件顶掉内置 kind） |
| `endpoint` | `http(s)://` URL；**不得含 userinfo**；`flow-engine` 的 `kind:"native"`（原生引擎内置于 base）可省 |
| `capabilities` | 非空数组，v1 词表 `read` / `introspect` / `test`（`write` 不收） |
| `title` | 可选展示名 |
| `trust` | 不单独声明：贡献面是**进程外**形态，等价 external 档；`trust` 仍只约束 `plugins`（进程内部分） |

结构/一致性校验在 `modu-server/src/pluginFiles.ts`（`validateExtensionManifestObject`）：
清单内 `kind` 重复、跨清单 `kind` 重复、内置 kind 冲突均报 `PLUGIN_MANIFEST_INVALID` /
`PLUGIN_CONTRIBUTION_INVALID`。**静态扫描不执行代码**（check 只读清单，与 T1 同一纪律）。

## 2. 生命周期（S2/S3 目标，本文件只定契约）

```
声明（contributes）→ 校验（结构 + 内置冲突 + 跨清单重复）→ 安装/启用（modu extension，备份+审计）
→ 装载（S2：已启用清单的 contributes 进外部 kind 表）→ 停用 → 引用方显式降级
```

- **装载期**：serve 启动时把已启用清单的 `contributes[face=datasource]` 注册进 datasources
  registry 的**外部 kind 表**（内置优先；同名冲突 fail-closed）；
- **解析**：`datasources.json` 里的 `kind` 先查内置，再查外部表；都无 → `DATASOURCE_KIND_UNKNOWN`；
- **停用/卸载**：停用清单 → 外部 kind 表移除 → 项目引用它时返回 `DATASOURCE_KIND_UNKNOWN`
  （显式错误，不静默降级到别的 kind）；
- **热性**：平台进程不重启、连接器进程独立升级；清单变更本身需要重启 serve 装载
  （配置装载在启动期，既有口径；"改清单零重启"是 S3 可选观察器，不承诺）。

## 3. 执行器（S2）：外部 kind 的 provider

外部 kind 的 `buildProvider` 是**薄转发器**：把数据源请求按 T2 rest 契约（
[external-adapter-contract.md](external-adapter-contract.md)：分页三风格 / 响应四形态 / 认证三选一）
转发给 `endpoint`，响应归一成与内置 kind 相同的行集/结构形状。由此：

- 铁律 9 成立：新增一个外部 kind = 清单 + 端点，内核零改动；
- 权限/审计不变：读路径仍过数据代理的权限判定与审计（外部 kind 不新增权限系统）；
- 凭据：`authRef` 引用的凭据只经服务端转发，不进项目文件明文。

## 4. 门禁（S3 目标）

「kind-plugins 门禁」（S3 落地后登记为 verify 条目）：起 mock 连接器进程（内存寄存器表冒充 modbus 网关）→ 登记 contributes →
`datasources.json` 引用 → 代理读通（数据来自外部 kind）→ 停用 → `DATASOURCE_KIND_UNKNOWN` →
未登记 kind 拒绝 → 凭据不落明文 → 内置 kind 冲突拒绝 → 跨清单重复 kind 拒绝。

S1 的现有门禁：`verify:check` 扩展段断言贡献块校验（合法接受 / face / kind / endpoint / 能力词 /
内置冲突 / 跨清单重复）。

## 5. 现状与下一步

| 阶段 | 状态 |
| --- | --- |
| S1 契约 + 贡献块校验器 | ✅ 2026-11-29（本文 + `validateExtensionManifestObject`） |
| S2 注册与解析（每应用外部 kind 表 + 数据源端点兜底 + 允许 `kind` 走 HTTP 上游） | ✅ 2026-11-29（`modu-server/src/externalKinds.ts` + `dataProxy` 外部 kind 通道） |
| S3 生命周期与 kind-plugins 门禁 | ✅ 2026-11-29（停用即消失显式降级；`verify:kind-plugins` 11 断言） |
| S4 示例（mesa-pro 仓的 modbus-kit：mock 网关 + contributes 清单 + 派生脚本） | ✅ 2026-11-29（kind-plugins 真跑；S11-S3 随插件机制迁 mesa-pro） |

## 6. 后续面：flow-engine（工作流引擎，贡献面 v2 · 契约草案）

工作流内化的现状（见 [workflow-internalization.md](workflow-internalization.md)）：引擎是 **T2 进程外服务**
（vendored 树、独立进程、经 hook 端点/outbox 轮询/对账三者交互），存在性由 env + `.modu/` 文件隐式门控。
把它升格为贡献面**不是把它做成 datasource kind**（数据面是读数据，引擎是出站执行依赖），而是新增
`face: "flow-engine"`：

```json
{ "contributes": [{ "face": "flow-engine", "id": "camunda", "title": "Camunda",
  "endpoint": "http://127.0.0.1:8080", "capabilities": ["start", "complete", "reconcile", "outbox"] }] }
```

- **适配器契约**（engine adapter，三件套）：`start / submit / queryInstance`（出站调用）+
  **webhook 信封 v1**（入向，已冻结）+ `outbox`（可选：引擎有 outbox 表则轮询桥可用；没有则走纯 HTTP 回调）
  + `reconcile`（对账源，视为必选的能力之一，缺了就显式降级为纯 webhook 模式）；
- **默认实现** = 现有 vendored 引擎（行为不变；未声明 = 现状门控照常）；
- **边界（写死）**：不做进程内加载引擎代码（融合形态是独立的 M3.2/M3.3 决策，与 kind 化正交——
  kind 模型天然要求有端点）；不重造 BPMN；引擎不发身份、不进权限系统（A2 一条不变）；
- **前置**：S2/S3 的注册与生命周期机制已落地（本批完成）；适配器接口抽取 = 把 `wfOutboxBridge` 的
  表形状依赖收进默认适配器、`reconcile` 变成能力项；
- **门禁**：mock engine（HTTP 信封 + 对账端点）→ 登记 → 实例推进 → 回调落 modu → 停用 → 引擎能力关闭。

**v1 已落地（2026-11-29）**：`face:"flow-engine"` 进入清单校验词表（能力词表按面：start/complete/reconcile/outbox；`kind:"native"` 不要求端点），`face:"designer"`（能力词表 process/form）承载流程/表单设计器；
每应用至多一个启用声明（重复 fail-closed），装载进 `/api/apps` 的 `flowEngine`（kind/title/endpoint/capabilities/manifestId），
停用即消失（null = 零存在）；门禁 `verify:flow-engine-face` 8 断言。
**本批不改动**出站/回调/对账接线（webhook 信封、`wfOutboxBridge`、`reconcile` 维持现状）——适配器抽取是后续批次：
把 outbox 表形状依赖收进默认适配器、reconcile 变能力项。

## 7. 商业授权门（S10：机制在 base、授权在 pro）

可插拔的**机制**（manifest/校验/装载/签名验证/门禁）在 base——单一判定源、可审计、开源可用；
**授权**决定"谁能用、能用到什么程度"，由 pro 注入（license → claims）。

| 能力名（claim） | 基础版（community，缺省） | Pro / Enterprise | 说明 |
| --- | --- | --- | --- |
| `extension.scripts` | ❌ | ✅ | T1 项目脚本装载（`.modu/scripts/` server 插件）+ `modu extension` 管理动词 |
| `extension.signed` | ❌ | ✅ | signed 信任档进程内插件 |
| `contribution.datasource` | ❌ | ✅ | 外部数据源 kind 贡献面 |
| `contribution.flow-engine` | ❌ | ✅ | 流程引擎面 |

**版本阶梯**：基础版（community）= 内核 + 内置能力，**不含插件机制**（脚本/贡献面/签名全部 fail-closed，
`modu extension` 返回 `ENTITLEMENT_REQUIRED`）；Pro = 基础版 + 完整插件机制与生态（T1 脚本 + 签名 +
两个贡献面 + pack 安装/连接器/MCP/cockpit）。这正是「pro 是 base 的更大集合」的落地方式：
**同一代码库、两套发行授权**——机制代码单一实现（可审计），发行档位决定插件面开不开。

- **seam**：`modu-server/src/entitlements.ts`（`ENTITLEMENT_CLAIMS` 词表 + `resolveEntitlements`）；
  pro 的 license 校验器把结果注入 `MODU_ENTITLEMENT_TIER` / `MODU_ENTITLEMENT_CLAIMS`
  （或在宿主里注入同接口实现）——base 不认识 license 文件格式；
- **单一判定源**：授权判定只在 `analyzeProjectPlugins` 一处（check / serve / 热重载同口径）；
  缺授权 = `PLUGIN_ENTITLEMENT_REQUIRED` fail-closed，消息直说升级路径，绝不静默降级；
- **门禁**：授权门禁（Community 拒绝 / Pro 放行 / 细粒度 claims / serve 同一判定）随宿主迁 Pro（原 verify:entitlement）。
