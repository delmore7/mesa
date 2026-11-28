# studio 向 headless 收敛（减法路线）

> 状态：✅ **已完成（2026-11-01 最后一刀）**：studio 应用已删除，只剩 workbench 一个壳；编排走 MCP
> **2026-11-02 增补**：**不复活旧 studio**（可视化编辑器路线放弃）；为实施人员另起一个**只读驾驶舱**
> `modu-cockpit`（总览 / 变更评审 / 权限矩阵只读视图 / 发布检查），配置写入仍归 headless。
> 见 [studio-cockpit.md](studio-cockpit.md)（✅ 已实现，2026-11-04 起含 P0–P3 与有界页面设计器）。
> 背景：编排的主路径已迁到 MCP（`spec_apply` / `submit_spec` / `list_specs`），studio 的「可视化编排」不再是必需；
> 目标是把 studio 收敛成一个**只剩过渡期不可替代能力**的管理壳，最终可以删除。
> 关联：[three-surfaces.md](../archive/requirements/three-surfaces.md)（端划分历史定论，📦 已归档）· [studio-scope.md](studio-scope.md) · [app-integration-boundary.md](app-integration-boundary.md)

---

## 0. 原则

1. **每一刀都必须有替代通道**：先确认 CLI/MCP/文件能完成同一件事，再删 UI；
2. **每一刀都保持门禁全绿**：typecheck / verify:shell / verify:dsl / verify:editor / verify:coverage / verify:release；
3. **不把配置入口塞进 workbench**（three-surfaces §4）：业务壳不做管理，只做业务；
4. **减法只删「入口与页面」，不动内核契约**：物料目录、spec 校验、DSL runner、IAM 模型都留在 core。

## 1. 已删（第一刀，2026-11-01）

| 页面 | 行数 | 替代通道 |
|---|---:|---|
| `pages/ai`（AI 对话生成） | ~1354 | agent + MCP `spec_apply`（AI 生成链路保留在 core，供 MCP/未来入口复用） |
| `pages/dsl-tests`（DSL 测试面板） | ~338 | `node scripts/modu.mjs test <project>`（CLI，同一份 core runner） |
| `pages/handbook`（可玩手册） | ~531 | 仓库 `docs/`（`docs/dsl-guide.md` 等），页面不再内嵌文档 |
| `pages/menu`（菜单管理） | ~561 | MCP `menu_replace`（整份替换 + 校验） |

同步清理：studio 路由与侧栏项、`ROUTE_SURFACE`/`BUILTIN_FEATURE` 登记、`#/handbook` 三个入口按钮、
`verify:dsl` 里指向已删页面的静态断言（改为断言 CLI/MCP 侧入口）。

结果：studio 页面目录 13 → 9；主 JS chunk 2.8 MB → 2.7 MB；`verify:editor` 115、`verify:coverage` 17、
`verify:shell` 34、`verify:dsl` 23 全绿。

## 1b. 第二刀（2026-11-01）：server-ops + workspace

| 页面 | 行数 | 替代通道 |
|---|---:|---|
| `pages/server-ops`（outbox/审计/调度只读面板） | ~157 | `modu apps status` + 日志 + `/api/logic/*` |
| `pages/workspace`（浏览器 FSA 打开项目目录） | ~811 | `?project=<id>&hub=<hub 地址>`（**本轮新增**：studio 也走 hub 配置源）或 `modu hub/serve --project` |

关键配套改动：`bootstrapConfig()` 的 hub 配置分支原来只对 workbench 生效，现在「没有 workspace 项目」时
**两端共用**——studio 用 `http://127.0.0.1:5188/?project=trend&hub=http://127.0.0.1:3300` 即可挂到运行中的 hub，
不再依赖浏览器选目录。`verify:shell` 的 studio 侧栏断言同步收敛（只断言数据源 + 系统组，并反向断言已下线入口不再出现）。

studio 页面目录 9 → 7；`verify:shell` 34、`verify:workspace` 75、`verify:editor` 115、`verify:coverage` 17 全绿。

## 1c. 第三刀（2026-11-01）：管理四页下线（iam / permissions / appearance / datasources）

| 页面 | 行数 | 替代通道 |
|---|---:|---|
| `pages/iam` + `pages/permissions` | ~1.9k | **`modu admin iam get/validate/set`（本轮新增）**：严格校验（引用完整性 + 凭据禁入 + 超管兜底）、`--dry-run`、原子写、`.modu/.backup/` 备份、`.modu/audit/admin.jsonl` 审计 |
| `pages/appearance`（主题） | ~0.57k | `theme.json` 手编 + `modu check`（validateTheme 已在）；`themeDiff` 移入 core（`packages/core/src/theme/diff.ts`）供校验/未来 CLI 复用 |
| `pages/datasources`（数据源） | ~3.3k | MCP `datasource_list/upsert/test`（凭据只用引用名，值在服务端 env） |

配套：studio 侧栏收敛为「页面编排」一项；`面包屑`/`surface`/`BUILTIN_FEATURE` 清理；
`verify:surfaces` 改为「已删管理页在两端产物都不许出现」+「studio 页面只剩编排三件套」；
新增门禁 `verify:admin`（15 项：校验/拒绝/dry-run/备份/审计）。

studio 页面目录 7 → 3（`editor` / `pages` / `builder`）；studio 主 JS chunk 2.7 MB → **2.6 MB**（省的是维护面，不是带宽）。

## 1d. 收敛之后（2026-11-02）：不回头，另开驾驶舱

删除 studio 是**减法**，不等于「配置永远只能命令行」。实施人员需要的是**看得懂现状 + 审得清变更**，
不是再养一个可视化编辑器。因此新增 `modu-cockpit`，但把边界钉死：

| 事项 | 旧 studio（已删） | 新 cockpit（📋 规划） |
|---|---|---|
| 定位 | 配置生产工具（编辑页面/组织/数据源） | 只读驾驶舱 + 变更评审 + 发布检查 |
| 写配置 | 直接写 store / ConfigSource | **不写**；只产出 ChangeSet 草稿与提案 |
| 权限矩阵 | 可编辑（写回 IAM） | **只读视图**（数据来自 `.modu/iam.json`） |
| 与 MCP 关系 | 「外部提案」页消费 sidecar | 原生消费 change 提案（sidecar 只读 + 提案端点） |
| 产物 | 独立大包（2.6 MB+） | 独立小包，workbench 产物不得包含 |

所以本文的减法结论仍然成立：**配置写入只有 headless 三条通道**；cockpit 是读与评审，不是第二条写路径。

## 2. 剩余 3 页与各自的阻塞

| 页面 | 现在的用途 | headless 替代 | 阻塞/缺口 |
|---|---|---|---|
| `editor` + `pages` | 可视化编排、spec 列表 | MCP `spec_apply/submit_spec/list_specs/get_spec` | 需先退休/改写 `verify:editor`（115 项依赖编辑器内部模型）与 `verify:coverage`（UI 覆盖 ⊇ DSL 口径）；业务页上 `#/builder`/`#/pages` 的入口按钮要一并清理 |
| `builder` | 资源/页面生成 | 模型 DSL + 生成内核（`.modu/models.json`） | 同上；另外 5 处业务页「新建/编辑」按钮指向它 |

## 3. 刀次记录（全部完成）

| 刀次 | 内容 | 状态 |
|---|---|---|
| 第一刀 | `ai` / `dsl-tests` / `handbook` / `menu` | ✅ 2026-11-01 |
| 第二刀 | `server-ops` / `workspace`（studio 改走 hub 配置源） | ✅ 2026-11-01 |
| 第三刀 | `iam` / `permissions` / `appearance` / `datasources`（新增 `modu admin iam`） | ✅ 2026-11-01 |
| 最后一刀 | 删 `modu-studio` 整包 + `editor`/`pages`/`builder`；`verify:editor`/`verify:coverage` 替换为 `verify:authoring`；清业务页 5 处 `#/builder` 入口；`build:studio` 移出构建链 | ✅ 2026-11-01 |

最后一刀的实际改动：
- 删除 `modu-studio/`（13 个页面目录 → 0）、`scripts/verify-editor.ts`、`verify-coverage.ts`、
  `verify-*-browser.mjs`（studio 专属浏览器门禁）与 `shoot-iam.mjs`；
- 新增 `verify:authoring`（catalog 级 16 项：物料目录完整性 / validateSpec 拒收未知物料与属性 / 顶层形状）；
- `verify:surfaces` 改为单壳契约（18 项：无 studio 目录、产物不含管理入口、业务页无作者入口、无命令执行器）；
- `verify:layout` 只覆盖 workbench 与 core 共享页；`workspaces` 去掉 `modu-studio`；`dev`/`build` 默认 workbench；
- 业务页去掉 `#/builder` / `#/pages` 入口（dashboard、generic-list×2、NotFound），`SpecPageHost` 去掉编辑态 chrome。

## 4. 最终删除 studio 的条件（checklist）

- [x] IAM 写通道落地（`modu admin iam`：校验 / dry-run / 备份 / 审计 / 超管兜底）
- [x] 凭据录入的 headless 形态明确（MCP datasource_* + 服务端 env 引用名，密钥不进 `.modu/`）
- [x] 主题可校验（`modu check` 覆盖 validateTheme；diff 已进 core）
- [ ] `verify:editor` / `verify:coverage` 已改口径或退役，且覆盖度由 MCP 侧断言
- [ ] 业务页不再有 `#/builder`、`#/pages` 等配置入口
- [ ] `build` 链去掉 `build:studio`，`verify:shell` 只断言 workbench 端
