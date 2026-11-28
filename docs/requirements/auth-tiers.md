# 权限档位：auth = none · password · org

> 状态：📋 规划落地中（2026-10-31 立项；实现与断言随本轮交付）
> 关联：[iam.md](iam.md)（平台 IAM）· [system-skeleton.md](system-skeleton.md)（项目系统管理）· [backend-reuse-and-permission.md](backend-reuse-and-permission.md)（权限路线）· AGENTS.md 2.3（v2.5 口径）

## 0. 目标 / 现状 / 差距 / 验收标准

**目标**：项目用 manifest 里的一个字段声明自己的权限档位，覆盖从「免登录极简演示」到「集团子公司组织打底」的光谱，而不是散着一堆开关或在判定链上开分支。

**现状**（2026-10-31）：
- `AuthGate`（`packages/core/src/app/App.tsx:106`）**无条件**强制登录，唯一旁路是 `?embed=1`（嵌入模式，宿主已认证）。
- 项目 `features` 里 `system` 可裁（页面/菜单消失、数据保留），但登录门禁不随它走。
- 组织模型（`parent_id + path` 物化路径）与五档 data_scope 已完整支持任意深度的组织树——**集团/子公司在模型上不缺能力**，缺的是「小项目想要更简单」的降档通道。

**差距**：不存在「免登录项目」；不存在「有账号但无行级权限语义」的中间档；`parseManifest` 是白名单解析，新增 `auth` 字段需显式登记。

**验收标准**：
1. `auth: "none" | "password" | "org"` 三档语义如下表，缺省/非法值 ≡ `org`（向后兼容）。
2. 档位只作用于 **workbench 运行端**；studio 端一律按 `org` 处理（纲领 2.3 硬规则 4 不动摇）。
3. `validateManifest` 静态校验档位与 features 的一致性（error 级），`modu validate --project=<dir>` 可跑。
4. `verify:iam` / `verify:workspace` / `verify:shell` 新增档位断言（先写断言后改实现）。
5. studio 创建工程弹窗可选档位；`ProjectCard` 展示档位。
6. 回滚：删除 manifest 的 `auth` 字段即回到 `org` 行为；`iam/tier.ts` 单文件可整体摘除。

## 1. 档位语义

| 档 | 登录门禁 | 功能权限 `can()` | 数据范围 `scopeFilterOf()` | features 约束 |
|---|---|---|---|---|
| `none` 免登录 | 跳过（仅 workbench） | 全放行 | 全量（`{ orgIds: null, ownerOnly: false }`） | **不得含 `system`**（error） |
| `password` 仅账号 | 强制 | 正常判定（casbin/权限码照常） | **强制全量**（无组织树语义） | **不得含 `org`**（error） |
| `org` 完整（默认） | 强制 | 正常判定 | 五档 data_scope 照常 | 无约束 |

语义解读：

- **`none`**：面向只读演示、嵌入式看板、个人工具。匿名访问者看到全部菜单（权限码全放行）、读到数据源允许的全部数据。写通道不受影响——运行时写门禁（`WRITABLE_DATA_SOURCE_KINDS = { mock, pglite, proxy }`，见 `packages/core/src/datasources/operations.ts:24` 与铁律 2 的 v2.5/v2.11 修订）与三层只读拦截原样生效，铁律 2/3 不因档位放宽。
- **`password`**：面向小团队。要账号（谁能进来），不要行级权限（进来的人看全量）。组织树页面随 `org` feature 一起禁用，五档 data_scope 在该档下无意义，故强制全量——这不是「忽略配置」，而是该档位**没有**组织语义。
- **`org`**：今天的完整行为。登录 + 权限码 + 角色×权限码上的五档 data_scope + 组织树。集团/子公司项目用这一档；多级组织、子公司管理员（`own_org_subtree` 用于系统页自身）都在模型能力之内，无需新机制。

## 2. 三条设计原则（为什么这样做）

1. **「没有权限体系」是权限体系的特例，不是旁路。**
   短路只发生在 `iamStore` 的三个 accessor（`useAuthenticated` / `can` / `scopeFilterOf`），casbin + data_scope 的判定链一条不改。`none` 档**不造合成用户对象**：菜单靠 `canCode → true`，命令/审计 actor 沿用既有 `anonymous` 缺省（`logic/command.ts`）。如果改成在每处判定点写 `if (tier === "none")`，服务端授权器、字段裁剪、审计三个月内就会到处重复这个 if——单一判定链会腐烂。
2. **档位是项目运行端（workbench）的属性，studio 不受影响。**
   `effectiveAuthTier(surface)` 在 studio 端一律折叠为 `org`。理由：studio 准入是纲领级硬规则（2.3 硬规则 4：只看 `super_admin` 或 `modu.studio.access`），一个 `auth: "none"` 的项目不能反向打开配置台的门。实现上以 `surface/index.ts` 的 `currentSurface()` 为准（构建期常量，两端 vite config 显式 define，见 AGENTS.md 2.2 构建入口陷阱）。
3. **档位是声明，不是构建开关。**
   一份 shell 产物承载三档行为，档位随项目 `.modu/project.json` 走（可 diff、可版本化，铁律 4 同哲学）。禁止用 `BUILD_SURFACE` 式的条件编译表达档位；`none` 档与 `?embed=1` 的区别：embed 是「宿主已认证的嵌入会话」，`none` 是「本项目根本不需要认证」——前者是会话属性，后者是项目属性。

## 3. 实现落位

| 位置 | 内容 |
|---|---|
| `packages/core/src/apps/types.ts` | `AuthTier` 类型；`AppManifest.auth?: AuthTier` |
| `packages/core/src/apps/manifestFile.ts` | `parseManifest` 解析 `auth`（缺省/非法 → `"org"`）；纯函数 `validateManifest(manifest)`：档位枚举、none⇒无 `system`、password⇒无 `org`（error） |
| `packages/core/src/iam/tier.ts` | **新增**。`effectiveAuthTier(surface = currentSurface())`：读 `getApp().auth`，studio 端折叠为 `org`。surface 作参数便于 Node 断言注入 |
| `packages/core/src/iam/store.ts` | `useAuthenticated` / `can` / `scopeFilterOf` 三处按档位短路；其余判定函数（`currentIsSuperAdmin` / `canAccessStudio` / `hasPermission`）**不改** |
| `packages/core/src/workspace/scaffold.ts` | `buildProjectManifest` 显式写 `auth`（默认 `"org"`） |
| `packages/core/src/app/App.tsx` | `AuthGate` 保持走 `useAuthenticated()` 单入口（档位短路在 store 内），更新注释 |
| ~~`modu-studio/src/pages/workspace/ProjectActions.tsx`~~ | 工作区页已于 2026-11-01 随 headless 收敛删除；建项目改走 MCP `project_create`（档位由 manifest 显式给） |
| ~~`modu-studio/src/pages/workspace/ProjectCard.tsx`~~ | 同上（页面已删除） |
| `scripts/modu.mjs` | `check --project <dir>`：跑 `validateManifest` + 交叉校验（`none` 档 + `datasources.json` 含非 mock 数据源 → warning：匿名部署建议只读演示源） |

不落位（边界）：
- **server 端只消费档位做「准入」，不改授权链**（2026-11-05 追平：此前写「server 端不消费档位」，与 v2.11 ③ 后的代码不符）。
  事实源 `modu-server/src/projectConfig.ts:104` `readProjectAuthTier()`（非法/缺省 ≡ `org`），三处消费：
  ① 管理面端点（`main.ts:550`：`none` 放行、其余档要求已认证且 `super_admin`/`modu.studio.access`）；
  ② 附件通道（`attachments.ts:113` 匿名可上传/下载）；③ cockpit 快照的 `authMode`（`cockpitData.ts:439`）。
  **命令与数据判定不因档位分叉**：casbin + data_scope 一条链，`auth.ts` 的 `anonymous` 拒绝、
  `MODU_AUTH_DISABLED` 逃生舱语义不变。`npm run verify:iam-api` 钉 password/none 两档的双入口结论。
- **studio 端不做 manifest 编辑表单**。创建时选档 + 直接编辑 `project.json`（可 diff）已覆盖需求；编辑 UI 待真实诉求。

## 4. 与其他模块的边界

- **system 骨架**（[system-skeleton.md](system-skeleton.md)）：`none` 档禁止 `system` feature——系统管理页绝不允许匿名可达。`password` 档允许 `system`（管理员登录后照常管理用户/角色/字典）。
- **嵌入**（[embedding.md](embedding.md)）：`?embed=1` 旁路与档位正交。嵌入一个 `org` 档项目时宿主负责认证（现状语义不变）；嵌入 `none` 档项目两者都不设门，行为一致。
- **casbin UX**（`permission/store.ts`）：与档位无关，不消费 `auth` 字段。
- **数据源**：档位不改变任何数据访问通道的读写策略；只读三层拦截与运行时写门禁先于档位生效。

## 5. 验收（verify 守护）

| 断言 | 脚本 |
|---|---|
| 双 surface × 三档 accessor 矩阵：none 放行/全量、password scope 强制全量、org 全不变、studio 端 none 不生效 | `verify:iam`（G 节） |
| `parseManifest` auth 用例（缺省→org、非法→org、合法透传）；scaffold 默认值；`validateManifest` 三条规则 | `verify:workspace` |
| `none` 档菜单对匿名可见性：业务菜单出、系统菜单因 feature 禁止不出 | `verify:shell` |

## 6. 回滚

- 项目级：删除 `.modu/project.json` 的 `auth` 字段（或改回 `"org"`），行为立即回 `org`。
- 代码级：`iam/tier.ts` 单文件摘除 + store 三处短路还原 + `parseManifest`/`scaffold` 两处字段删除；无数据迁移（档位不落任何库，只随 manifest 声明）。
