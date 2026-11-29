# 贡献面注册：一等公民 kind（贡献面 v1 · S1 契约）

> 状态：🟡 **S1 已落地（2026-11-29，契约 + 贡献块校验器）；S2 注册 / S3 生命周期与门禁 / S4 示例未开工**。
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
| `face` | 闭词表 v1：`datasource`（后续面：`material` / `flow-engine` / `analysis` / `tool` / `policy` / `ir-kind`，每个面独立立项） |
| `kind` | `^[a-z][a-z0-9-]{0,39}$`；**不得与内置 kind 冲突**（`packages/core/src/datasources/kinds.ts#PROVIDER_KINDS`；冲突 fail-closed，不允许插件顶掉内置 kind） |
| `endpoint` | `http(s)://` URL；**不得含 userinfo**（凭据只存引用 `authRef` / `*_FILE`） |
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
| S2 注册与解析（外部 kind 表 + provider 转发） | 未开工 |
| S3 生命周期与 kind-plugins 门禁 | 未开工 |
| S4 示例（modbus 网关 mock 项目：mock 网关 + 派生脚本） | 未开工 |
