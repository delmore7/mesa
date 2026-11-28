# 页面结构约定：一页一目录 / 一功能一目录

> 状态：✅ 约定生效 + ✅ 迁移完成（studio 已删除；workbench 11 个页面目录：business 6 / system 4 / account 1，截至 2026-11-01；`npm run verify:layout` 全绿）
> 纲领位置：[AGENTS.md](../../AGENTS.md) 第二节（三端）与第八节（给 AI agent 的约束）
> 相关门禁：`npm run verify:layout`

---

## 0. 一句话

**一个页面 = 一个目录；目录内再按功能分文件。禁止单文件多面板。**

「单文件多面板」指的是：一个 `.tsx` 里同时用 `Tabs` / 折叠面板 / 多个 `function XxxPanel()` 
承载**多个可独立路由的功能**，且文件膨胀到需要靠注释横幅（`// ---- 组织 ----`）来分区。

---

## 1. 为什么（不是风格偏好，是可维护性硬约束）

| 问题 | 单文件多面板的后果 | 一页一目录的收益 |
|---|---|---|
| 改一处要读全部 | 808 行的 `IamManagement.tsx` 改"角色授权"必须通读组织/用户两段 | 打开 `roles/RolePermissions.tsx` 即可 |
| 冲突与 review | 两人同时改不同 Tab → 同一文件冲突 | 目录内文件互不冲突 |
| 按端裁剪 | 无法按功能粒度做死代码消除 | `routes.tsx` 只 import 需要的目录 |
| 权限粒度 | 一个路由一个权限码，Tab 无法独立授权 | 功能可独立成路由与权限码 |
| 测试定位 | 只能整页 E2E | 可对子功能做契约/组件断言 |

**与铁律的关系**：铁律 4 要求「生成物是可校验的配置」。页面结构也必须**可被机器校验**，
否则"是否单文件多面板"只能靠人肉 review —— 所以本约定配 `verify:layout`。

---

## 2. 目录形态（唯一允许的形状）

```
modu-studio/src/pages/
├── iam/                        ← 一个功能域（路由前缀 #/iam）
│   ├── index.tsx               ← 页面入口：只做编排（Tabs/布局/守卫），≤ 120 行
│   ├── organizations/
│   │   ├── index.tsx           ← 组织架构面板
│   │   ├── OrgTree.tsx
│   │   ├── OrgDetail.tsx
│   │   └── OrgFormModal.tsx
│   ├── users/
│   │   ├── index.tsx
│   │   ├── UserTable.tsx
│   │   └── UserFormModal.tsx
│   ├── roles/
│   │   ├── index.tsx
│   │   ├── RoleList.tsx
│   │   └── RolePermissionTable.tsx
│   └── components/             ← 本功能域内复用（可选）
└── datasources/
    ├── index.tsx
    ├── DataSourceTable.tsx
    ├── DataSourceFormModal.tsx
    └── QueryPanel.tsx
```

### 2.1 命名与文件职责

| 文件 | 职责 | 约束 |
|---|---|---|
| `index.tsx` | 页面编排：布局、Tab、路由参数、守卫 | **≤ 120 行**，不含表单/表格细节 |
| `<Entity>Table.tsx` | 列表渲染 | 不含写操作逻辑，动作通过 props 回调 |
| `<Entity>FormModal.tsx` | 新增/编辑表单 | 校验 + 提交，成功后 `onDone()` |
| `<Entity>Detail.tsx` | 详情展示 | 只读 |
| `components/` | 本域内复用组件 | 不得被其它功能域 import（跨域复用上提到 `packages/core/src/components/`）|

### 2.2 硬性阈值（`verify:layout` 校验）

| 规则 | 阈值 | 理由 |
|---|---|---|
| 页面文件行数 | **≤ 400 行**（`index.tsx` ≤ 120 行） | 超过即说明混入了多个关注点 |
| 目录内文件数 | ≤ 20 | 超过应再拆子目录 |
| `index.tsx` 内的 `function *Panel()` | **≤ 1 个** | 一个文件里 2 个以上 Panel = 单文件多面板 |
| `index.tsx` 内的 `<Tabs>` | ≤ 1 | 允许一层页签（功能域内导航），不允许套娃 |
| 一个文件导出的页面组件 | 1 个 | 多个导出 → 应拆文件 |

### 2.3 允许的例外（需在文件头注明理由）

1. **纯展示小组件**（≤ 80 行、无状态、无副作用）：可留在使用它的文件内。
2. **业已收敛的单页**（如 `ExternalFrame`，28 行）：不必为拆而拆，但仍要放进 `external-frame/index.tsx` 目录。
3. **领域模型的纯函数**：属于 `packages/core/src/<domain>/`，不进页面目录。

---

## 3. 归属端（与 AGENTS.md 2.2/2.3 一致）

| 目录 | 端 | 说明 |
|---|---|---|
| `modu-studio/src/pages/**` | **studio** | 配置台页面，只被 `modu-studio/src/routes.tsx` import |
| `packages/core/src/pages/business/**` | **workbench** | 业务页（GenericList 等），只被 `modu-workbench/src/routes.tsx` import |
| `packages/core/src/pages/iam/Login.tsx` | **both** | 登录门禁两端共用 |

**新增页面必须**：
1. 建目录（`<name>/index.tsx`）；
2. 在 `docs/requirements/page-layout.md` 的归属表里登记（或直接归入既有域）；
3. 更新目标端的 `routes.tsx`；
4. `npm run verify:layout` 通过。

---

## 4. 迁移清单（已完成 ✅）

### 4.1 modu-studio

| 现状（单文件） | 行数 | 目标目录 | 拆分要点 |
|---|---|---|---|
| `pages/iam/IamManagement.tsx` | 808 | `pages/iam/` | 三个 Panel → `organizations/` `users/` `roles/` 三个子目录 |
| `pages/DataSourceManager.tsx` | 653 | `pages/datasources/` | 列表 / 表单 / 连接测试 / QueryPanel（已有 `datasources/QueryPanel.tsx`）|
| `pages/ResourceBuilder.tsx` | 584 | `pages/builder/` | 列标签编辑器 / 资源选择 / 预览 |
| `pages/Playground.tsx` | 475 | `pages/playground/` | 查询构建 / 结果表格 / 解析工具 |
| `pages/SchemaExplorer.tsx` | 456 | `pages/explorer/` | 表列表 / 列详情 / 关系图 |
| `pages/MenuBuilder.tsx` | 412 | `pages/menu/` | 菜单树 / 菜单表单 / 资源选择 |
| `pages/Handbook.tsx` | 406 | `pages/handbook/` | 六个章节各自成文件 |
| `pages/SpecPages.tsx` | 197 | `pages/pages/` | 列表 / 空态 |
| `pages/Permissions.tsx` | 172 | `pages/permissions/` | 策略编辑器 / 生效检查 / 模型展示 |

### 4.2 packages/core（workbench）

| 现状 | 行数 | 目标目录 |
|---|---|---|
| `pages/business/OrgManagement.tsx` | 632 | `pages/business/org/` |
| `pages/business/GenericList.tsx` | 328 | `pages/business/generic-list/` |
| `pages/business/Dashboard.tsx` | 245 | `pages/business/dashboard/` |
| `pages/business/GenericForm.tsx` | 210 | `pages/business/generic-form/` |
| `pages/business/GenericShow.tsx` | 156 | `pages/business/generic-show/` |
| `pages/business/ExternalFrame.tsx` | 28 | `pages/business/external-frame/` |
| `pages/SpecPageHost.tsx` | 73 | `pages/spec-host/` |
| `pages/iam/Login.tsx` | 112 | **未迁移**：仍保留在 `packages/core/src/pages/iam/Login.tsx`（`app/App.tsx` 直接 import；与 §3 一致，不算违规） |

> 迁移必须**行为不变**：只搬文件、拆函数，不改逻辑。每拆一个目录跑一次 `typecheck` + 相关门禁。

---

## 5. 验收标准

1. `npm run verify:layout` 全绿：无单文件多面板、无超行数页面、每个页面都有目录。
2. `routes.tsx` 只 import `*/index.tsx`（或目录），不 import 具体面板文件。
3. `verify:surfaces` 仍全绿（studio/workbench 产物隔离未被破坏）。
4. `check:boundaries` 仍 0 违规。
5. 拆分前后行为一致：`verify:iam` 契约 104 项（截至 2026-11-01）+ `verify:scope` 33 项不变；原浏览器层 `verify:iam:browser` 已随 studio 删除退役（替代者见 `platform/retired-gates.json`）。
6. 任一页面目录内 `index.tsx` ≤ 120 行，页面文件 ≤ 400 行。
