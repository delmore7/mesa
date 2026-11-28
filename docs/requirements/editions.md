# 版次（Edition）与构建期裁剪

> 状态：🟡 冻结（2026-11-18 实现后同日冻结）：**机制保留、未启用**；缺省 enterprise = 历史产物完全一致。
> **未启用期间禁止构建 `dist-community` 对外交付**——`verify:edition-build` 已转按需（改 seam/常量时手动跑），
> 冻结不等于可以绕过「先改本文件再构建」的纪律。
> 关联：[platform/editions.json](../../platform/editions.json)（版次清单）· AGENTS.md §七「版次构建纪律」·
> [deployment.md](deployment.md)（产物分层）· [release-readiness-2026-11-17.md](release-readiness-2026-11-17.md) §3（历史评估）

## 1. 目标

社区版产物（serve 二进制 `modu-<platform>` + workbench dist）**物理不含企业码实现**——判定标准是
`strings` 级别的不在场（实现标记串在产物里搜不到），不是运行时白名单。

此前只有两层不裁剪的机制：

| 机制 | 位置 | 局限 |
|---|---|---|
| `MODU_FEATURES` 启动期白名单 | `packages/core/src/features/registry.ts`（`featureAllowlist`，`verify:edition` 守护） | 代码仍在二进制里（`strings` 可命中） |
| `platform/editions.json` 版次清单 | `verify:editions` 校验清单形状 | 纯声明，无运行时消费方 |

本方案补第三层：**构建期物理裁剪**。三层叠加——构建期裁掉实现、启动期白名单兜底、清单声明口径。

## 2. 口径（2026-11-18 拍板，三条）

**企业码的定义**：`platform/editions.json` enterprise 清单里 11 个 feature
（`system / iam / org / ai / workspace / explorer / builder / menu / permissions / playground / handbook`）
的**实现**。认证、权限判定、数据代理、页面运行时是社区版也要跑的**共享运行时**，不在裁剪范围。
**权限码字符串不算企业码**——门禁断言按实现标记（组件导出名 / DDL 表名 / 路由注册串），不按权限码。

1. **system 管理面全切**。社区版没有管理页：用户/角色/字典经 CLI（`modu admin iam set`）+
   手改 `.modu/` 文件管理；`/api/system/*` 端点、启动铺底（`ensureSkeletonSeeded`）、schema 迁移
   （`migrateSystemSchema`）、`modu check` 的 system 分节全部经 seam 裁掉。共享物料里读字典的
   地方（`spec/materials/data.tsx` 的 `dictOptions`）功能降级为空选项——store 保留、水合被既有
   `isSystemFeatureEnabled` 运行时门管住，社区版快照恒空。
2. **IAM CLI 写通道保留**。`iamWrite.ts`、`admin.ts`（`iam get|validate|set|migrate` + `credential`）、
   `changeApply` 的 iam 分支留在社区版——否则社区版只能无校验手改 `iam.json`，连
   `LAST_SUPER_ADMIN` 兜底都没有。`core/iam` 执行面（casbin + data_scope 判定链）必须留。
3. **CLI 治理面全保留、不算企业码**。`admin / change / release / env / cockpit` 子命令是平台工具，
   不是 feature 面（不在 editions.json 清单里）；物理收益本就极小（cockpit 在 serve bundle 仅 1 处命中）。

## 3. 切割面（探底结论，2026-11-18）

### 3.1 前端（workbench）

| | 内容 | 理由 |
|---|---|---|
| **切** | `modu-workbench/src/routes.tsx` 的 system/org 路由与 lazy chunk（`pages/system` 31 文件 + `pages/business/org` 11 文件） | 产物 chunk 消失 |
| **切** | `packages/core/src/config/bootstrap.ts` 的 `aiStore.hydrate()`（`core/ai` 唯一 import 方，会话 id 前缀 `ai-chat` 随之消失） | ai feature 实现 |
| **切** | `packages/core/src/features/builtin.ts` 的 enterprise 11 声明 → 迁 `features/builtin-enterprise.ts`，bootstrap 内 edition 守卫动态 import | server 图与社区前端图都不再引入 |
| **留** | `core/system` 的 store/types/spec/menu（约 2k 行） | AppLayout 菜单装配与 data 物料字典读它——共享运行时；社区版 `hydrate` 被 feature 门跳过，快照恒空 |
| **留** | `core/workspace` 的 store/registry | `jsondir/adapter.ts`（datasources，社区 feature）import 它们——共享运行时；scaffold/projects 本就不在 workbench 图 |
| **留** | `core/iam` 全量 | 执行面 |

### 3.2 server

| | 内容 | 理由 |
|---|---|---|
| **切** | `/api/system/*` 端点（main.ts 的 iam GET/PUT + skeleton/menus/dicts/credential/audit 路由块 → 搬 `systemRoutes.ts` 进 seam） | 管理面（拍板 ①） |
| **切** | 启动铺底 `ensureSkeletonSeeded` 循环（main.ts） | system 骨架不存在 |
| **切** | `migrateSystemSchema`（logicService.ts） | 不建 `modu_sys_*` 表 |
| **切** | `modu check` 的 system 分节（checkSystem.ts 进 seam） | 社区版项目不该有 system.json |
| **留** | `iamWrite.ts` / `admin.ts` / `changeApply` iam 分支 / `iamFile.ts` / `core/system/iamMigrate.ts` | 拍板 ② |
| **留** | cockpit/change/release/env 子命令 | 拍板 ③ |

### 3.3 明确不裁

> **2026-11-27 更新（2026-11-28 已实施基础切分）**：MCP 已迁入 `mesa-pro`（MESA Pro），本文「明确不裁 MCP」一条随迁移失效。见 [open-core-split.md](open-core-split.md)。

- **`modu-mcp`（历史）**：MCP 已迁 MESA Pro；base 不再产出该二进制。原 `scripts/mcp-entry.mjs` 静态 import `workspace/scaffold.ts`（`project_create`
  需要工程骨架）与 `ai/prompt.ts`，与工具面纠缠——本期不动（📋 follow-up）。
- **cockpit 壳**：`modu-cockpit/vite.config.ts` 显式 `VITE_EDITION="enterprise"`——它是评审面，独立产物、不进 serve 二进制。
- explorer/builder/playground/handbook 页面已删（2026-11-11），只剩 builtin 声明，随声明一起切。

## 4. 机制

```
MODU_EDITION=community（构建期 env，缺省 enterprise = 历史产物完全一致）
  ├─ workbench: vite define import.meta.env.VITE_EDITION → BUILD_EDITION 三元式 DCE（BUILD_SURFACE 同款先例）
  │             community outDir = dist-community（不 clobber 标准 dist）
  ├─ server:   esbuild define __MODU_BUILD_EDITION__ + resolve plugin 把 seam 模块重定向到 stub
  │             community outdir = dist-community（wasm/vendor 拷贝随 outdir）
  └─ binary:   build.binary.mjs --edition community → 包装 dist-community/modu.mjs + dist-community 壳
```

- **常量**：`BUILD_EDITION` 在 `packages/core/src/surface/index.ts`（字面量表达式 + 可选链，Node/测试态
  自然回退 enterprise）；server 侧 `modu-server/src/edition.ts` 读 `__MODU_BUILD_EDITION__`
  （`typeof` 守卫 + 缺省 enterprise，`version.ts` 先例）。
- **seam**：`modu-server/src/enterpriseSurface.ts`（真实现聚合）+ `enterpriseSurface.stub.ts`（同签名
  no-op）。消费方（main.ts / logicService.ts / check.ts）**无条件调 seam**，不散撒 `if (edition)`——
  依赖动态 import 的 DCE 在 esbuild 单文件 bundle 下不可靠（audit 实证），模块替换必须在构建期。
- **运行时兜底**：`applyEditionFeatureCeiling()`（`modu-server/src/edition.ts`，cli.ts 分发前调用）——
  community 时把 `MODU_FEATURES` 与 community 集合求交，越界 feature 走既有 `FEATURE_DISABLED`
  （防「社区二进制 + `MODU_FEATURES=system`」把运行时白名单当旁路）。
- **自报**：`/health.edition` 字段（门禁与排障用）。

## 5. 验收（`verify:edition-build`，自包含构建两版）

1. 社区 workbench bundle 不含实现标记：`SystemManagement` / `OrgManagement`（routes 属性名，minify
   不吃）、`ai-chat`、页面唯一 UI 串；企业版产物**正向对照**含全部标记（防门禁自我证伪）。
2. 社区 server bundle 不含 seam 内串：`modu_sys_*` DDL、`/api/system/skeleton` 路由串、
   `系统骨架表已升级` 铺底日志；企业版正向对照。
3. smoke：`node dist-community/modu.mjs serve --project <临时项目>`（auth: password）→
   `/health.edition === "community"`、登录成功（鉴权链在）、含 `system` feature 的 manifest 被
   `FEATURE_DISABLED` 干净拒绝。
4. 不默认跑 bun compile——三平台二进制由同一 `modu.mjs` 编出，bundle 级断言已覆盖物理形态。

## 6. 回滚与边界

- **回滚**：不设 `MODU_EDITION` 重构建 = 现状产物（enterprise）；摘除 seam/常量即回到单版本形态。
  无数据迁移。
- **兼容**：已铺过 `modu_sys_*` 表的存量项目在社区版二进制下 feature 被 ceiling 拒
  （`FEATURE_DISABLED`，数据保留）——需要管理面的项目用 enterprise 二进制。
- **边界**：MCP 已迁 MESA Pro，base 无 `modu-mcp`；npm 包分版（community/enterprise 双包线）待商业发布立项；
  license 不携带 feature/edition 的欠账不变（release-readiness §3 P1）。
