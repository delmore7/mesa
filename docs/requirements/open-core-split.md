# 开源核心（MESA）与商业版（MESA Pro）的划分

> 状态：✅ **已实施基础切分（2026-11-28）· P1 起步（menu + model + spec/logic/date + datasource 契约已抽；契约包可构建/可 pack；license 校验已迁）· P2 起步（contract/license CLI）· 其余未完成**。本文替代早期「MCP 免费 / 闭源 MCP 不做」结论；商业层分析在 `mesa-pro`（私有，不随公开仓分发）。
> 关联：[AGENTS.md](../../AGENTS.md) 铁律 10 v2.14 · [app-integration-boundary.md](app-integration-boundary.md) · [cli-surface.md](cli-surface.md) §14 · [editions.md](editions.md) §3.3 · [agent-delivery-loop.md](agent-delivery-loop.md)（应用侧目录）· [platform-stability.md](platform-stability.md)（契约与弃用）
> 本文只定义边界与迁移顺序，不定义排期；实施前现状不变。
> **命名**：产品名 **MESA**，商业版 **MESA Pro**；新仓 `mesa` / `mesa-pro`。**代码命名空间在 0.x 仍用 `modu`**（`modu` 二进制、`.modu/`、`MODU_*`、`@modu/contracts`），1.0 再做全量改名。

## 0. 一页结论

1. 本仓（Apache-2.0）是**上游**：核心库 + 基础发行版（`modu` CLI/运行时）。
2. `mesa-pro` 是**下游**私有仓（商业发行版）：MCP + 高级内容 + license 签发器；暂不做云与计费台。
3. 两边只通过**一个公开契约包** `@modu/contracts` 与 `modu ... --json` 相连。
4. 依赖单向：`mesa-pro → contracts + modu CLI`；本仓不依赖、不包含 Pro 代码/私钥/专有内容。
5. **单一写者**：`.modu/` 配置与事实只经 `modu` CLI 写入；Pro 只编排，`.modu/mcp/context/` 除外。
6. 许可只决定 feature/pack/service，**不锁数据**；校验、门禁、缺口回流、导出、备份、审计读永久免费。
7. MCP 进 Pro 是对早期「MCP 免费」结论的变更（2026-11-28 基础切分已落地；P1/P2 未完成）；这是商业选择，不是对技术判断的推翻。

## 1. 事实基线（切分前）

| 事实 | 现状 |
|---|---|
| 仓库许可 | Apache-2.0（[LICENSE](../../LICENSE)） |
| MCP 位置 | 在仓内：`scripts/modu-mcp.mjs` / `scripts/modu-mcp-service.mjs` / `scripts/mcp-entry.mjs` |
| 分发 | `npm/*` 同时装 `modu-*` 与 `modu-mcp-*`，均为 Apache |
| 版次 | [platform/editions.json](../../platform/editions.json) community/enterprise 清单；[editions.md](editions.md) 机制冻结，§3.3 明确「MCP 不裁」 |
| License | [main.ts](../../modu-server/src/main.ts) 有 `MODU_LICENSE_FILE` + Ed25519 验签；验签实现只在原生内核（[native/index.d.ts](../../packages/native/index.d.ts)），Pro bundle 当前不含它 |
| 应用侧目录 | `.modu/workitems/`、`.modu/proposals/*`、`.modu/mcp/context/` 已有约定（[agent-delivery-loop.md](agent-delivery-loop.md)） |
| 商业分析 | 商业层分析在 `mesa-pro`（私有），不随公开仓分发 |

## 2. 关系图

```text
                 ┌──────────────────────────────────┐
                 │  @modu/contracts（Apache，公开）  │
                 │  schema / 校验器 / catalog / 验签  │
                 └───────────┬──────────────────────┘
                             │ import（semver）
        ┌────────────────────┴────────────────────┐
        │                                         │
┌───────▼──────────┐                    ┌─────────▼──────────┐
│ modu（Apache）    │◄── CLI --json ─────│ mesa-pro（私有）    │
│ 核心库 + 运行时    │   （写/冷路径）     │ MCP + 内容 + 发证    │
│ 唯一写者          │                    │ 只编排、不复制写逻辑  │
└──────────────────┘                    └────────────────────┘
```

## 3. 三个资产

| | 是什么 | 谁维护 | 对外形态 |
|---|---|---|---|
| `@modu/contracts` | 纯契约库：PageSpec/Menu/DataSource/Model/Pack/License/WorkItem/Proposal/Gap 的 schema、校验器、catalog 元数据、验签 | 本仓 | npm 包（Apache），**唯一公开 API** |
| `modu` | 核心库 + 运行时 + CLI；`.modu/` 配置与事实的**唯一写者** | 本仓 | 公开二进制 / npm（Apache） |
| `mesa-pro` | MCP + 高级内容 + license 签发；只做 agent 编排 | Pro 仓 | 私有二进制 + 签名 pack（Pro 许可） |

**不要把整个 `packages/core` 当库发出去。** core 含 React/antd/PGlite/casbin/服务端；只发纯契约，其余通过 CLI 暴露。

## 4. 六条维护规则

1. **单向依赖**：Pro → contracts + `modu` CLI；本仓永不依赖 Pro。仓内出现 `mesa-pro` 的代码引用即违规。
2. **唯一公开 API**：Pro 只能 import `@modu/contracts`；需要新能力先提升进 contracts（带一致性语料），不许 import core 内部模块。
3. **单一写者**：Pro 不直接写 `.modu/specs`、`menus.json`、`models.json`、`workitems/`、`proposals/`；一律调 `modu ... --json`。只有 `.modu/mcp/context/` 是 Pro 自己的命名空间。
4. **一份验签**：license 与 pack 的 Ed25519 验签只实现一次，放 contracts；基础 CLI 与 Pro 共用。license 规范实现已落地（2026-11-28，`packages/contracts/src/license/verify.ts`，Node `crypto.verify`），server 经 core re-export 调用；native 只保留可选助手。pack 验签仍待迁。
5. **一份语料**：contracts 里放 conformance fixtures；本仓与 Pro 仓 CI 都跑。契约变更先过语料。
6. **版本握手**：contracts 与基础 minor 对齐；`contract --json`（📋）返回契约版本、动词、schema 版本；Pro 声明支持范围，不匹配 fail-closed。

## 5. 资产归属

| 内容 | contracts | core 内部 | 基础 CLI | Pro |
|---|---|---|---|---|
| PageSpec / Menu / DataSource / Model schema + validate | ✅ | 引用 | `validate --kind`（📋） | 进程内校验 |
| catalog 元数据（物料/props） | ✅ | 引用 | `catalog --json`（📋） | 指南/提示词 |
| Pack manifest + 验签 | ✅ | 引用 | `pack` | 签名/内容 |
| License schema + 验签 | ✅ | 引用 | `license verify`（📋） | 启动校验 |
| WorkItem / Proposal / Gap schema | ✅ | 引用 | `work`/`gap`/`requirement`（📋） | 包装 CLI |
| 写盘/备份/审计/apply | ❌ | ✅ | **唯一实现** | 调 CLI |
| 数据源运行时 / PGlite / React 组件 | ❌ | ✅ | ✅ | 调 CLI |
| MCP 工具 / prompts / skill | ❌ | ❌ | 启动器 | ✅ |
| 高级 pack 内容 / 签发私钥 | ❌ | ❌ | 验签 | ✅ |

**热/冷分工**：validate/catalog/format 走 contracts 进程内；写与冷路径（apply/datasource/pack/build）走 CLI；读走公开文件布局。

## 6. 公开 API

### 6.1 `@modu/contracts`

纯、无 React 运行时、无 antd/PGlite/casbin/server。子路径（实施时可增删，但每个都必须有语料）：

- `./spec`：PageSpec 类型/校验/catalog 元数据
- `./menu`、`./datasource`、`./model`
- `./pack`：manifest + 验签
- `./license`：payload schema + 验签
- `./work`、`./proposal`、`./gap`：事实 schema
- 不含：写盘、运行时、UI、服务端。

### 6.2 `modu` CLI

已有：`validate` / `check` / `test` / `new` / `model` / `pack` / `api` / `serve` / `hub` / `mcp`。

📋 基础款需要新增（Pro 的每个工具最终都映射到其中一个）：

- 📋 `contract --json`：契约版本 + 动词 + schema 版本
- 📋 `catalog --json`：物料/属性 schema
- 📋 `validate --kind spec|menu|datasource|model|logic|test --json`
- 📋 `spec apply --json`、`menu replace --json`、`datasource upsert|test|introspect --json`、`logic apply --json`
- 📋 `work start|list|show|attach --json`
- 📋 `gap report|list --json`、`requirement submit --json`
- 📋 `build --project --json`
- 📋 `license show|verify --json`

写动词下沉是这次拆分的关键工：不做，Pro 就会复制一份写逻辑，布局与备份必漂移。

## 7. License 与 entitlement

- 签发器在 Pro 仓；私钥只在 Pro（KMS/CI secret），不进 contracts、不进本仓。
- 验签在 contracts；基础 CLI 与 Pro 共用；离线、宽限 30 天、不绑机器指纹。
- payload（公开 schema）：

```jsonc
{
  "version": 1, "licenseId": "lic-...", "customer": "acme",
  "product": "mesa-pro",
  "features": ["system", "iam"],
  "packs": ["industry/finance-v1"],
  "limits": { "projects": 20, "seats": 10 },
  "commercialUse": true, "issuedAt": "...", "expiresAt": "..."
}
```

- 执行点：feature 求交、pack 白名单、Pro 启动校验；付费 feature fail-closed；**数据读/导出/备份/审计永不锁**。
- 「非授权不可商用」只适用于 Pro 层（Pro EULA）；本仓 Apache 代码的商用自由不收。

## 8. 分发

- 本仓：公开 npm / 二进制（Apache）。
- Pro：私有仓；GitHub Packages 供内部/beta，外部客户走 license-keyed 下载；pack 签名分发。
- 暂不做云、托管 harness、计费/管理台；license 签发靠 CLI + 合同/发票。

## 9. 迁移顺序

| 期 | 内容 | 验收 |
|---|---|---|
| P0 | 本文 + AGENTS v2.14 + 两仓 `BOUNDARY`；冻结 MCP 新功能；列 contracts 抽取清单 | `verify:docs` 全绿；文档索引登记 |
| P1 | 抽 `@modu/contracts`（纯度门禁 + 语料）；基础 CLI 补读/校验/反馈/工作项/构建/许可动词；验签规范实现 | 契约语料两边跑；基础 CLI 负例 |
| P2 | 建 `mesa-pro` 仓；MCP 平台层改「contracts + CLI」；license 签发器；首个签名 pack；e2e 打基础二进制 | Pro 对 N-2..N 全绿；无源码 import |
| P3 | 基础仓删 MCP 产物；`mcp` 改启动器；负断言；文档收口 | 基础产物无 `modu-mcp*`；Pro 安装/升级演练 |

> P1 进展（2026-11-28）：`packages/contracts` 已建，menu + model + spec/logic/date 已迁；`verify:contracts` 守纯度与一致性。
> 数据源已拆：纯配置类型 + `operations.ts` 迁 contracts；`RegistryFactories`（依赖 `@refinedev/core` 的 `DataProvider` 与 `postgrest/types.ts` 的 `SchemaMeta`）留在 core adapter 层。
> `logic/types.ts` 已迁：`MbelFunctionDef` 先抽到 `contracts/mbel/types.ts`，`mbel/functions.ts` 只 import type，逻辑 DSL 契约不再拉 wasm/kernel。
> 契约包已可 `tsc` 构建 `dist/`（JS + d.ts），`npm pack` 不含裸 `.ts`；发布通道（私有 npm/签名下载）与 `private` 开关未定。
> license 校验已迁 contracts（Node crypto），`modu-server` 启动期改用它；native 不再是唯一路径。pack 验签待做。
> P2 起步（2026-11-28）：`modu contract --json`（版本/子路径握手）、`modu license verify|show`、`modu validate --kind menu|datasource|model`、`modu menu replace`、`modu datasource upsert`、`modu spec apply`、`modu requirement submit`、`modu catalog --json`、`modu gap list|report`、`modu logic apply`、`validate --kind logic`、`modu proposal submit`、`modu build` 已进 server CLI 与 dispatcher；`verify:contract-cli` / `verify:gap-cli` 守。
> 共享语料：`packages/contracts/conformance/contracts.json`（menu/model/datasource/logic 用例），本仓 `verify:contracts` 与 Pro CI 复用。
> 分发：`.github/workflows/contracts-release.yml`（`contracts-v*` tag → 公开 Release tarball + SHA256SUMS）；首个 release `contracts-v0.5.0` 已发布，见 [contracts-distribution.md](contracts-distribution.md)。
> Pack 签名：base `modu pack verify` + Pro `mesa-pack sign` 已落（跨仓 e2e 验过），见 [pack-signing.md](pack-signing.md)。
>
> 规划中的边界/一致性门禁在实施时注册，不在本文写 `verify:` 名字（避免文档指向不存在的门禁）。

## 10. 需要同步的文档与代码

- ✅ 本文；AGENTS.md 铁律 10 v2.14；`docs/README.md` / `docs/requirements/README.md` 登记。
- 📋 [cli-surface.md](cli-surface.md) 顶部迁移注记（已加）；[editions.md](editions.md) §3.3；[app-integration-boundary.md](app-integration-boundary.md) §1。
- 📋 实施时：`scripts/modu-mcp*` / `mcp-entry.mjs` / `modu-skill.mjs` / `build.mcp.mjs` / `npm/*/modu-mcp-*` / MCP 相关门禁迁 Pro。
- 📋 实施时：`AGENTS.md` §七 的门禁清单按迁移结果收口。
- ⛔ 本文件不改代码、不建目录、不删 MCP。

## 11. 不做什么

- 不把既有 Apache 代码搬去私仓再闭源（对已接收方无效）。
- 不在本仓加「非授权不可商用」条款。
- 不让 Pro 直接写平台配置/事实；不让 Pro 成为唯一入口。
- 不承诺本地硬上限、不做静默遥测。
- 不给校验/门禁/缺口回流/数据导出/备份/审计读加 license 门槛。
- 暂不做云、托管 harness、计费台。

## 12. 风险与取舍

- **墙薄**：没有云，Pro 卖的是 MCP 编排 + 高级内容 + 许可；基础 CLI + 通用 agent 仍可绕开。这是选型代价。
- **基础款必须真能用**：手写 `.modu/*.json` + 现有 CLI + 新增 read/validate 动词；否则免费版是空壳。
- **企业 feature 仍是软墙**：它们在 Apache 仓、runtime license 可绕过；硬墙只能以后重写/双许可。
- **MCP 迁移成本**：工具从进程内改子进程，最大的工期风险；先补 CLI 动词再搬。
- **契约抽取是宽改动**：import 面大，但机械；先加纯度/边界门禁再搬。
- **Apache 历史**：MCP 旧代码对已接收方仍是 Apache；Pro 是新增代码。

## 13. 未决（架构）

1. pack 签名密钥与 license 签名密钥是否分开（建议分开）。
2. `editions.json` 构建期裁剪是否保留为兜底（建议保留冻结，不删）。

> Pro 产品名/定价/许可范围/分发渠道在 `mesa-pro` 私有仓维护，不随公开仓分发。

## 14. 相关

- 商业层分析：`mesa-pro`（私有仓，不随公开仓分发）
- [agent-delivery-loop.md](agent-delivery-loop.md)（应用侧目录与权威矩阵）
- [app-integration-boundary.md](app-integration-boundary.md)（铁律 10 两条入口）
- [platform-stability.md](platform-stability.md)（契约面/弃用）
- [cli-surface.md](cli-surface.md)（命令面）
- [editions.md](editions.md)（版次机制）

## 15. 仓库切分（MESA，2026-11-27 拍板）

| 仓库 | 可见性 | 许可 | 内容 |
|---|---|---|---|
| `delmore7/mesa` | 先 private，CI/清史后转 public | Apache-2.0 | 核心库 + 基础发行版 + contracts（P1）+ 文档/示例/平台台账；无 MCP/Pro 内容/私钥 |
| `delmore7/mesa-pro` | private | Proprietary | MCP + 高级内容 + license 签发 + e2e + `BOUNDARY.md` |
| `delmore7/modu` | 归档只读 | Apache（历史） | README 指向新仓；npm `modu-platform` deprecate |

**拍板**：Fresh start（新仓首个 commit 是快照，不迁旧 history）；品牌先行（代码命名空间 0.x 仍 `modu`，1.0 再改）；旧仓归档；`mesa` 先 private staging。

**基线**：`main @ ec71333`（v0.3.0）+ 本文档。当前工作区在 `feat/lab-compliance-full`，比 main 落后 11 个提交；切分前的 WIP 已保存在 `wip/pre-mesa-cutover`（不直接合并——它基于旧分支，整树合并会回退 main 的 IAM 双源/AI CLI 等 11 个提交）。

**步骤**：

1. 从 `main` 生成快照；把本文档与 MESA 品牌改动带上。
2. 审计：secrets、私钥、`.env`、`.modu/.data`、Pro 内容。
3. 建 `mesa`（先 private）与 `mesa-pro`（private）；默认 `main`、保护分支。
4. `mesa` 首个 commit：排除 `scripts/modu-mcp*` / `mcp-entry.mjs` / `modu-skill.mjs` / `modu-server/build.mcp.mjs` / `npm/*/modu-mcp-*` / MCP 门禁；CI 先跑文档/类型/边界门禁。
5. `mesa-pro` 首个 commit：MCP 源 + license 签发骨架 + packs 占位 + `BOUNDARY.md` + `LICENSE-COMMERCIAL`；只依赖 contracts + `modu` CLI，不 import 源码。
6. 旧仓 README banner + archive；npm deprecate；新仓首个 tag。
7. 后续：P1 contracts 抽取；P2 MCP 子进程化；1.0 命名空间改名（`mesa` 二进制、`.mesa/`、`MESA_*`）。

**权限**：当前 gh 登录 `dimon-83`；新仓 owner 为 `delmore7`，建仓前确认有 create 权限；无权限时先在 `delmore7` 加 collaborator/org owner，或改 `dimon-83`。
