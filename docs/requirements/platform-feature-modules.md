# 平台功能模块（Feature Module）规划（提案 · 2026-11-16）

> 问题：`SlotHandler` 是**代码级插件**（项目写、进程内、挂在命令插槽）。
> 但还有一类是**平台提供的、可拔插的能力**——像 NocoBase 的打印模板、通知管理那样，
> 由平台实现、按需启用。这类应该怎么规划？

## 1. 先分清三种「插件」

| 类型 | 谁写 | 跑在哪 | 开关粒度 | 典型 |
|---|---|---|---|---|
| **代码扩展** `SlotHandler` | 项目 | 进程内（命令插槽） | 项目（脚本文件） | 特殊计量、批处理 |
| **进程外服务** | 项目 / 伙伴 | 独立进程 | 部署 | REST 适配器、PDF 渲染服务 |
| **平台功能模块** | **平台** | 编进内核 / 壳产物 | **构建期 + 启动期 + 项目级** | 打印模板、通知管理、看板 |

前两种已由 [project-extension-contract.md](project-extension-contract.md) 的 T1 / T2 定义。
**本文只讲第三种**：它不是「谁写代码」的问题，而是「平台能力怎么打包、怎么开关」的问题——与 T1/T2 正交。

## 2. 现状（事实）

| 项 | 现状 | 位置 |
|---|---|---|
| 唯一开关 | `project.json.features`（项目级） | `packages/core/src/apps/types.ts:64` |
| 取值 | **闭合 union**，15 个硬编码值（dashboard/org/explorer/builder/menu/permissions/playground/pages/handbook/datasources/iam/ai/workspace/system） | 同上 `:15-30` |
| 未知值 | **不校验、静默忽略**：写 `"print"` 既不报错也不生效 | `apps/manifestFile.ts:26`（直接 `Array.isArray ? raw.features : …`） |
| 用途 | 只有路由 → feature 的菜单门控（4 条） | `app/shell/menu.ts:58` |
| 构建期 / 启动期开关 | **没有**。能力可用 = 是否编进了二进制 | — |

所以要做「可拔插」，缺的不是再加几个 `if`，而是**贡献点声明**与**三级开关**。

## 3. 契约设计

### 3.1 feature manifest：把「一个能力」写成一个声明

```ts
// packages/core/src/features/print/index.ts
export default defineFeature({
  id: "print",
  title: "模板打印",
  since: "0.1.2",                       // 文档与 check 提示用，不做运行时解析
  requires: {
    core: ">=0.1.2",
    features: ["attachments"],          // 依赖别的 feature（关掉 attachments 就不能开 print）
    external: [{ id: "render", kind: "http", optional: true }],  // 外部服务可缺省
  },
  contributions: {
    menus: [{ path: "/print/templates", title: "打印模板", permission: "print.template.read" }],
    routes: [{ path: "/print/templates", component: PrintTemplates }],
    commands: ["print.render"],         // 只声明 id，实现在本目录
    permissions: ["print.template.read", "print.render.invoke"],
    tables: ["print_template"],         // 建表/迁移随 feature 开关走
    config: { validate: (cfg) => [] },  // .modu 里的 feature 配置校验
  },
});
```

一个 feature 的贡献点只有这几类：**菜单 / 路由 / 命令 / 权限码 / 表 / 配置**。物料归组也算（`materials: ["Kanban","Gantt","MapChart"]`）。

### 3.2 三级开关（从上到下逐级收窄）

| 级 | 手段 | 作用 | 谁控制 |
|---|---|---|---|
| **构建期** | `MODU_FEATURES=core,print,notify` 构建参数 | 决定哪些模块编进二进制与壳产物（体积、授权版位） | 平台 / 发行 |
| **启动期** | 启动日志打印可用清单；`MODU_FEATURES_DISABLE=notify` 应急关停 | 运维临时关掉某个能力，**不改项目文件** | 运维 |
| **项目级** | `project.json.features`（现有机制） | 每个应用启用哪些 | 项目作者 |

三级是**交集**：项目启用 ∧ 启动未禁用 ∧ 构建时编入 → 才真正生效。

### 3.3 一致性校验（补现在的漏洞）

| 情形 | 今天 | 改后 |
|---|---|---|
| 项目写了不存在的 feature 名 | 静默忽略 | `modu check` **error `FEATURE_UNKNOWN`** |
| 项目启用了未编进二进制的 feature | 静默失效 | `modu check` **error `FEATURE_NOT_BUILT`**；`serve` **拒绝启动**（fail-closed） |
| 启动期禁用但项目启用了 | 无 | 启动日志 warn + 该 feature 的路由 404；**不拒绝启动**（运维应急优先） |

### 3.4 关闭语义（关闭 ≠ 卸载）

- 关掉 = 不注册菜单/路由/命令/权限码 → 端点返回 **`404 FEATURE_DISABLED`**（明确错误码，不是空 404）
- **表与数据不动**：关闭时不删表、不删数据；迁移只在启用时执行（重新启用即可用）
- 外部依赖：`external.optional=true` → 允许启动，功能页显示「未配置渲染服务」（**degraded**）；
  `optional=false` → fail-closed。**「未配置」与「不可用」必须区分**，否则排障会误判

### 3.5 版本策略

- feature **与内核同版本号**、同一个二进制发布；**不做 feature 独立版本矩阵**。
  这是「稳定」的核心：NocoBase 的插件×内核矩阵是它灵活性的代价，我们不接这个代价。
- `since` / `requires.core` 只用于 `check` 提示与文档，不做运行时 semver 解析（0.x 阶段 YAGNI）。

## 4. 与 NocoBase 的差别（为什么不做运行时装包）

| | NocoBase | modu |
|---|---|---|
| 安装 | 运行时装 npm 包 | **构建期编入** |
| 版本矩阵 | 插件 × 内核 | 单一版本 |
| 第三方插件 | 支持 | 不支持（走 T1/T2） |
| 开关 | 后台点一下 | 三级开关（构建/启动/项目） |
| 换来 | 生态大 | 单文件二进制、零版本矩阵、功能清单可审计 |

## 5. 落地规划

| 期 | 内容 | 估时 | 依赖 |
|---|---|---|---|
| **F0 契约与收编** | `defineFeature` + `featureRegistry` + `modu check` 两条 error + 把现有 15 个 BuiltinFeature 收编（只声明 id/menus/routes，实现不动）+ `modu doctor` 打印可用清单 | 1 周 | — |
| **F1 新能力出生即 feature** | 通知（M2）/ 打印（M3）/ 看板甘特地图（M7）从第一天就写成 module，不做「先实现再收编」 | 随各里程碑 | M2/M3/M7 |
| **F2 构建期裁剪** | `MODU_FEATURES` 构建参数 → 产物变小；按发行版裁剪（社区版/企业版位） | 1 周 | 模块数 ≥ 8 时再做 |

**顺序上的关键**：F0 必须在 M2/M3/M7 **之前或同期**。否则新能力先长成散落的 `if`，再收编就是返工。

## 6. 验收

1. `project.json.features` 写 `"print"` 但二进制未编入 → `modu check` 报 `FEATURE_NOT_BUILT`，`serve` 拒绝启动。
2. 编入了 print、项目未启用 → 路由返回 `404 FEATURE_DISABLED`，菜单里不出现「打印模板」。
3. 启用 print、渲染服务未配置 → 页面提示「未配置渲染服务」（degraded），登录/列表等其他功能不受影响。
4. `MODU_FEATURES_DISABLE=print` 启动 → 启动日志 warn，print 路由 404，其余正常。
5. `modu doctor` 打印：已编入的 feature 清单、每个 feature 的贡献点数量、总产物体积。

## 7. 不做什么

| 不做 | 理由 |
|---|---|
| 运行时装包 / 第三方插件市场 | 与「单文件二进制 + 内核稳定」直接冲突 |
| feature 独立版本号 | 引入版本矩阵，是生态的代价，不是稳定 |
| 服务端热插拔 | 与 `commands`/`models` 一致：改配置重启，行为可预测 |
| feature 内子能力开关（如打印的「按钮」与「模板管理」分开） | YAGNI：整包开关 + 配置项够用，子开关会让状态爆炸 |
