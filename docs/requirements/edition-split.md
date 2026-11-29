# 版本分层：插件机制全量在 Pro（S11 迁移方案）

> 状态：✅ **S11 全部落地（2026-11-29）**：接缝 + 实现物理搬迁 mesa-pro（宿主/CLI/签名/贡献面全部在 pro；base 缺省 `none`）+ 门禁分家（base 删 6 个插件语义门禁，pro 新增宿主契约 9 断言）+ **Pro 发行版启动器 `mesa-pro`**（license→claims + `MODU_EXTENSION_HOST` 注入；fail-closed；pro 启动器契约 9 断言含端到端 serve）。
> 决策依据（用户拍板）：**pro 单向依赖 base，base 不依赖 pro；基础版不是"授权后可用"，而是"没有这个能力"——插件机制全量在 mesa-pro。**
> 与 [edition-boundary.md](edition-boundary.md) 的「版本阶梯」一致；与 [contribution-face.md](contribution-face.md) §7 的过渡期授权门一致（过渡期 base 仍带实现，发行构建置 `none`）。

## 0. 一句话

**base = 内核 + 内置能力；插件机制（T1 脚本装载、清单/签名/生命周期、贡献面、外部 kind）整体属于 mesa-pro。**
base 只保留一个**不依赖 pro 的接缝**：`ExtensionHost` 接口 + 动态注入（发行启动器设置 `MODU_EXTENSION_HOST=<模块>`）。
基础版（`MODU_EXTENSION_HOST=none`）里，项目带 `.modu/scripts/` 或 `.modu/extensions/` 即显式报
「本发行版不含插件机制」——是**能力缺失**，不是授权拒绝。

## 1. 接缝（base，已落地）

`modu-server/src/extensionHost.ts`：

| 方法 | 语义 | base 过渡期 | 基础版（none） | Pro 发行版 |
| --- | --- | --- | --- | --- |
| `analyzeProject(dir)` | 静态分析（check/serve/热重载同一判定源） | 现有 pluginFiles | 有插件物料 → `PLUGIN_UNSUPPORTED_IN_EDITION` | pro 实现（含授权判定） |
| `loadProject(dir)` | 装载 server 插件（fail-closed） | 现有 loadProjectPlugins | 有物料 → 启动失败 | pro 实现 |
| `contributions(dir)` | 外部 kind / 流程引擎面 | 现有 externalKinds | 恒空 + 物料报错 | pro 实现 |
| `listManifests(dir)` | 清单只读视图 | 现有 listProjectExtensionManifests | 恒空 | pro 实现 |

- `MODU_EXTENSION_HOST`：`builtin`（过渡期缺省）| `none`（基础版）| 模块 specifier（Pro 注入点，
  模块必须导出 `createExtensionHost()`）。**base 源码零 pro 引用**——动态 import 的模块路径由发行启动器给。
- serve/check/热重载全部经接缝：`check.ts`、`logicService.create`、`precheckLogicBundle`、外部 kind 装载。

## 2. 搬迁清单（S11-S2/S3）

**实现文件 → mesa-pro（S11-S2）**

| base 文件 | 目标（pro） | 依赖处理 |
| --- | --- | --- |
| `modu-server/src/pluginFiles.ts` | `mesa-pro/src/extension/pluginFiles` | 依赖 `extensionDeps`/`extensionSignature`/`entitlements` 一并搬迁；`PROVIDER_KINDS` 走 `@modu/core` 公开导出 |
| `modu-server/src/extensionDeps.ts` / `extensionSignature.ts` | 同上 | 纯函数 + `node:crypto`，无 base 内部依赖 |
| `modu-server/src/extensionCli.ts` | `mesa-pro/src/extension/cli` | 复用 base 的 `projectConfigCli`（writeAtomic/flag）与 `iamWrite`（审计）→ 这两者在 base 公开为契约，文档记录 |
| `modu-server/src/externalKinds.ts` | `mesa-pro/src/extension/contributions` | 纯装载器 |
| `modu-server/src/entitlements.ts` | 随宿主入 pro（授权与宿主同一发行面） | base 删词表，接缝不感知授权 |
| `modu-server/src/rtSchema.ts`（?） | 不搬（B1 存储逻辑化属 base） | — |

**门禁分家（S11-S3）**

| 门禁 | 归属 | 处理 |
| --- | --- | --- |
| `verify:check` 的插件/清单段 | pro CI | base 保留非插件段；pro 新增同断言 |
| `verify:extension-cli`、`verify:plugin`、`verify:plugins-showcase`、`verify:kind-plugins`、`verify:flow-engine-face`、`verify:entitlement` | pro CI | 整体迁移；base 保留接缝门禁（none 宿主：物料即拒 / 无物料正常） |
| plugin-kit / modbus-kit 示例 + 对应 eval 任务 | pro 仓 | 已迁 `mesa-pro/examples/`；base eval 语料去掉插件任务 |

## 3. 批次与退出条件

| 批次 | 内容 | 退出条件 | 回滚 |
| --- | --- | --- | --- |
| **S11-S1 ✅** | 接缝 + `none` 宿主 + 能力缺失语义 + 门禁断言 | `MODU_EXTENSION_HOST=none`：有物料拒（非授权错误）、无物料正常；`verify:entitlement` 覆盖 | 删接缝，回到 builtin 直连（过渡期默认不变） |
| S11-S2 | 实现文件搬 mesa-pro；pro 提供 `createExtensionHost()` + 发行启动器设置 `MODU_EXTENSION_HOST` | pro 发行版插件全链路绿；base 仓库无插件实现文件 | 保留 builtin 一个版本（弃用窗口） |
| S11-S3 | 门禁/示例/eval 语料迁移；base 缺省改 `none` | base CI 无插件门禁（改接缝门禁）；pro CI 全绿 | 两版并存一个版本 |
| S11-S4 | 文档收口（AGENTS 边界段落、edition-boundary、project-extension-contract 宿主归属、README/发行说明） | 文档一致（verify:docs）+ 发行说明 | 回滚文档提交 |

## 4. 已知代价（诚实记录）

- **判定源风险**：check/serve/热重载必须走同一宿主实例（接缝已强制），pro 实现不得另写校验器；
- **社区摩擦**：基础版用户不能写业务脚本 → 产品定位变成"内核 + 内置能力"，转化靠 Pro；
- **门禁覆盖**：插件相关 6 个门禁迁 pro CI 后，base CI 不再守护插件语义（由 pro CI 接住，须同 PR 完成迁移）；
- **同步成本**：base 契约（SlotHandler ABI、manifest schema、webhook 信封）变更时，pro 宿主需同步升级（hostApi 握手已有基础）。
