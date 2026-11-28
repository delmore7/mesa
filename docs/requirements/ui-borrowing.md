# UI 借鉴基准（borrow map）：只借交互，不借架构

> 状态：🟡 部分实现（P1–P3 已落地：SchemaGraph+侧滑详情 / 权限矩阵 custom 档 / 「我的」只读页；P4 收尾完成。本文档是唯一的借鉴登记处）
> 纲领位置：[AGENTS.md](../../AGENTS.md) 第二节（三端）、第六节（架构边界）
> 相关门禁：`npm run verify:layout` · `npm run verify:surfaces` · `npm run verify:provider` · `npm run verify:iam`

---

## 0. 一句话

**modu 的每个功能区域只允许有一个「交互基准项目」；借的是布局与流程，不借代码、不借依赖、不借信息架构。**

本登记处的产出是 `docs/README.md`、`docs/requirements/README.md` 与本文件三处登记的 borrow map；
任何新增「我们学某某项目的某某交互」必须先在这里登记（采纳点 + 拒绝点 + 铁律依据），再动手写代码。

---

## 1. 目标

1. 把外部成熟产品的交互经验**有节制地**吸收进 studio / workbench，避免交互形态漂移（同一个平台里既有 Supabase 风格又有 Directus 风格的页面混排）。
2. 每个借鉴点都有**显式拒绝清单**：防止「顺手多抄一点」越界到铁律禁区（写通道、权限双路线、端混排）。
3. 借鉴决策可追溯：后来者能查到「为什么不这样做」。

## 2. 现状

DeepWiki 调研（2026-10-31）确认五个开源基准的交互形态，其中 modu 已有相当实现基础：

| 区域 | 现有实现 | 缺口 |
|---|---|---|
| 数据源 + schema 浏览 | `modu-studio/src/pages/datasources/preview/`（表列表 + 列定义卡） | 关系图（FK 为边）、侧滑详情面板 |
| 权限矩阵 | `modu-studio/src/pages/iam/roles/`（角色 × 权限码 × 数据范围矩阵） | `custom` 档组织多选入口（数据层已支持 `scopeOrgIds`，UI 无入口）、三态快捷操作 |
| 用户 / 角色 / 组织 | studio 三分区齐全；workbench 有项目级系统管理骨架（`packages/core/src/pages/system/`） | workbench「我的组织 / 我的角色」只读个人页（`surface/index.ts` 注释里规划了个人中心，无实现） |
| workbench 运行时 | PageSpec 渲染宿主 + 物料契约已落地 | 与「块即数据视图」心智的对齐性检查 |

## 3. 总原则（五条，先立规矩再谈借鉴）

1. **借交互，不借架构、不借代码、不引依赖。** 五个基准项目都只是「交互基准」，不进 `package.json`（R4：外部 SDK 不得渗入 core；铁律 3：契约只由 modu 自己拥有）。关系图等能力用 antd + 自绘实现。
2. **一区一参照。** 每个功能区域只有一个基准；区域内不混抄第二家。引入第二个参照 = 先改本文档。
3. **冲突时铁律优先。** 基准项目交互与 AGENTS.md 铁律冲突时，进拒绝清单，不讨论。
4. **术语归一到 modu 词汇表。** 只说 PageSpec / 物料 / 数据源 / 权限码 / data_scope；禁止 block、widget、collection、granular access 等各家黑话出现在代码与文档中。
5. **视觉只有一套。** 基准只决定布局与流程；视觉全部落在 modu 自有 antd token（`packages/core/src/app/App.tsx` ConfigProvider 主题，主色随项目 manifest accentColor）。

**仲裁顺序**：铁律 > modu 既有 spec（PageSpec / 物料契约 / IAM 模型）> 区域唯一基准 > 其他项目。

## 4. 项目即作用域（横切规则）

**studio 按项目管理，每个项目独立；所有数据源、权限、规则、页面、项目用户/角色/组织全部按项目隔离。**

- studio 平台层只管「项目列表 → 打开项目」（workspace 页）；一切借鉴来的配置界面都画在**项目工作区内部**，不上翻到平台层。
- 项目数据落 `.modu/` 工程文件 + 项目 PGlite 库（`idb://modu-system-<appId>`），配置键天然按 `oct-modu:<appId>:*` 命名空间。
- workbench「一个部署 = 一个项目」（顶栏切换器已被 `BUILD_SURFACE === "studio"` 守卫裁掉，`verify:shell` 断言）。
- 平台级 IAM（谁能进 studio）与项目级骨架 IAM（项目业务账号）不共表不同步（system-skeleton.md v2.4 口径），本 borrow map 只涉及**项目级**用户/角色/组织 + workbench 只读个人视角。

## 5. borrow map（区域 → 唯一基准 → 采纳 / 拒绝）

| # | 区域（端） | 唯一基准 | 采纳 | 拒绝（理由） |
|---|---|---|---|---|
| 1 | studio 整体导航 / 配置中心心智 | **NocoBase** | 双层导航：平台层只管项目清单；**项目层才是配置中心**，左侧分区即功能域 | ✂️ 使用/配置一键切换（三端硬规则：modu 是两个构建入口不是一个开关）；✂️ 插件微内核前端（modu 已有 feature/物料注册，铁律 5、R1–R5） |
| 2 | 数据源 + schema 浏览（studio） | **Supabase Studio** | 项目内数据源列表 → 只读表格化 schema 浏览 + 侧滑字段/表详情（Drawer）+ SchemaGraph 关系图（表为节点、FK 为边，自绘 SVG） | ✂️ 行内编辑、写通道（铁律 2：接入数据源只读）；✂️ RLS policy 编辑器（铁律 7：RLS 仅租户兜底）；✂️ 引入 @xyflow/react 等图库依赖（原则 1） |
| 3 | 规则 / 业务逻辑（studio） | modu 自有（MBEL）+ NocoBase 心智 | 规则面板按**数据源**分组展示（借 NocoBase「块绑定 collection」的组织方式）；规则仍是 spec，走校验→diff→应用 | ✂️ 自动化画布（铁律 8：工作流是外部系统，走集成不重造） |
| 4 | 权限矩阵（studio 配置 + workbench 消费） | **Directus** | **studio**：resource × action 矩阵（域→分组→叶子三级）、三态快捷操作（授予/未授予/自定义）、`custom` 档打开组织多选抽屉（产出 `scopeOrgIds`，走既有 `grant()`，编译进 filter builder）、字段级信息随列展示；**workbench**：同一套权限码驱动菜单/按钮渲染（`useCan` / `iamStore.can`，已有）+ 「我的权限」只读视图 | ✂️ Directus 权限存储格式（modu 只有 casbin + data_scope 单一路线，铁律 7）；✂️ `app_access`/`admin_access` 双语义（modu 只有 super_admin + modu.studio.access） |
| 5 | 用户 / 角色 / 组织（studio 配置 + workbench 只读） | **Directus** | **studio**：项目级用户/角色/组织管理界面增强（角色列表卡片化、用户列表按角色过滤）；**workbench**：「我的」（`#/account`）只读页——我的角色 / 我的组织 / 我的权限码 | ✂️ 授权修改出现在 workbench（2.3 硬规则 2）；✂️ 与平台 IAM 共表或同步（system-skeleton.md v2.4 两条判定标准） |
| 6 | workbench 运行时 | **NocoBase**（渲染心智）+ Appsmith（双态心智，仅概念） | 块即数据视图：PageSpec 运行时按「数据块绑定数据源」组织渲染；编辑态/运行态严格分离，workbench 产物零编排代码（`verify:surfaces` 守护） | ✂️ NocoBase 前端插件内核；✂️ 任何编辑器代码进 workbench bundle |

**明确出局**：页面编排器不设借鉴基准（用户 2026-10-31 拍板「页面编排器明确不要」——现有 `modu-studio/src/pages/editor/` 保持现状，不引入 Appsmith/ToolJet/lowcode-engine 的编辑器交互改造）。

## 6. 落地分期（P1–P4）

| 期 | 内容 | 基准 | 验收 |
|---|---|---|---|
| P0 ✅ | 本文档 + 三处登记 | — | 已完成（2026-10-31） |
| P1 ✅ | 数据源 schema 只读浏览：`SchemaGraph`（自绘 SVG，FK 为边）+ `TableDetailDrawer` 侧滑详情（`modu-studio/src/pages/datasources/preview/`） | Supabase Studio | 两端 typecheck 绿；纯元数据渲染零请求；`verify:provider` 于终验跑 |
| P2 ✅ | 权限矩阵补全：下拉三态（未授予/直接档位/自定义组织）+ `ScopeDrawer` 组织多选（产出 `scopeOrgIds`，走既有 `grant()`）；workbench 门控链确认完整（useCan/菜单/路由三层已有） | Directus | 两端 typecheck 绿；`verify:iam` 于终验跑 |
| P3 ✅ | 「我的」（`#/account`，`packages/core/src/pages/account/`，双端共享只读）+ ShellHeader 下拉入口 + studio 用户列表 `RoleFilter` 按角色过滤 | Directus | 两端 typecheck 绿；已纳入 `verify:layout` PAGE_ROOTS |
| P4 ✅ | 一致性收尾：新文件头标注「交互基准」、术语清扫（零命中）、本文档状态更新 | — | 终验命令于下节列全 |

## 7. 验收标准

1. `npm run verify:layout` / `verify:surfaces` / `verify:provider` / `verify:iam` / `verify:system` 全绿。
2. P1–P4 涉及的新页面均为一页一目录（`<name>/index.tsx`），index ≤ 120 行、页面文件 ≤ 400 行。
3. 新增代码零新依赖、零非 GET 请求、零明文凭据。
4. 仓库内 grep 不到 block/widget/collection/granular 等外来术语（新增代码范围）。
5. 本文档的状态行随实现进度更新。

## 8. 已知边界

- 基准项目在演进，modu 借的是**快照**（本文档登记时点的交互形态），不跟版本。
- **Yao（YaoApp/yao）**：UI 交互层无可借鉴（无可视化编辑器）；其「模型 DSL → 自有库迁移」与「可编程边界」已立项为独立需求，见 [project-model-and-programmability.md](project-model-and-programmability.md)。
- 字段权限（`modu_field_policy`）依赖 server 字段裁剪落地，P2 只做展示层信息，不造存储。
- SchemaGraph 为自绘轻量实现（分层列布局），不追求图编辑能力（只读铁律下的浏览足够）。
