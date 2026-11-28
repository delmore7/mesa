# 任务 N（主规划·修订）：cockpit 与 workbench 落地 + PGlite 切真 PG

> 状态：**R0–R3 全部交付**（2026-11-03 开工，2026-11-04 收口：数据目录独占锁 + 单次全量 `verify:all` EXIT=0，见 §8 执行记录）。四条决策全部落定（C1 由「按计划实现」确认）。
> 本卡**取代 M 卡的阶段时序**，M 卡降为 P1/P2 的改动细节来源，其 P3 撤销、P4 收缩（见 §2）。
> 输入：`design/studio-prototype/index.html`（3015 行）、`design/workbench-prototype/index.html`（2660 行）、
> `docs/requirements/studio-cockpit.md`（P0 已定稿的 C 路径）、用户口径「PGlite 有数据崩溃」。
> 一句话：**先换掉会坏的库，再把 cockpit 做成只读评审面，把 workbench 五页接到服务端。**

---

## 1. 两份原型各自在说什么

### 1.1 studio-prototype = cockpit 的目标 UX，但越界 4 项

与 `studio-cockpit.md` §3.2 逐个对：

| 原型工作面 | 文档对应 | 判断 |
|---|---|---|
| 项目概览（进度轨、下一步、健康检查、最近变更） | 项目总览 | ✅ 采纳 |
| 变更审核（语义 diff、批准/退回/回滚、技术差异折叠） | 变更评审 + ChangeSet v1 | ✅ 采纳 |
| 权限与发布（角色 × 页面矩阵、发布前检查、版本卡） | 权限矩阵 + 发布检查 | ✅ 采纳（矩阵只读，见 §6） |
| 数据与模型（字段表、关系图、迁移记录、标准页面清单） | 数据与模型（只读） | ✅ 采纳 |
| 业务规则（句子化条件、试算、用例覆盖） | 业务规则（只读 + 测试结果） | ⚠️ 句子层越界 |
| 页面编排（画布 + 结构树 + 属性面板 + 物料面板） | 只允许「业务可理解的属性」草稿 | ❌ 越界 |

四处越界，且都是文档明确「不承诺」的：页面编排的完整画布（§3.3 只允许标题/列/筛选/动作绑定）、
规则自然语言句子层（§0 差距 6）、模型→标准页生成器（§3.3）、发布端点（D6 写死「不做发布端点」）。

原型自己在说明里也承认：「本原型不接真实 MCP / serve / 项目文件，所有按钮都是演示状态。评审通过后再讨论实现方案」。

→ **作为目标 UX 采纳，但 R2 只落只读 + 评审 + 矩阵只读。** 越界四项单独立项，不进本轮。

### 1.2 workbench-prototype = 标准管理五页，且自带一条否决结论

五页：用户、角色、菜单、数据字典、配置审计。

原型说明里那段评估原文（这是它最有价值的部分）：

> 评估结论：展示层覆盖 75–95%，写入闭环 0%。强行低码化要新增 system 资源适配器、修订铁律 2/3、补 3 个物料（约 2–3 人周），收益不抵成本。**标准管理继续留在骨架代码。**

三条理由：写入要过 service 不变式（同一字典内值唯一、删字典级联删项、内置/受保护对象拦截、每次写追加审计），
PageSpec 的 `resource.*` 只认识「资源 + 字段」，表达不了跨表约束；`modu_sys_*` 不是 `modu_app.*`，
运行期写门禁不允许 spec 直接写；权限链要走 IAM，硬接会出现「界面能点、服务端拒绝」。

我另外补两条代码侧证据：

- `pgliteQuery.ts:38` 的 `parseResource(resource, schemas?.[0] ?? "modu_app")` 只按 `schema.table` 解析，
  `modu_sys.*` 得靠显式前缀或改数据源默认 schema 才能读到，本身就不是业务资源的第一类公民。
- `system/service.ts` 21KB 里的不变式（`isAdmin` 的受保护角色兜底、`activeAdminCount` 的 last-admin、
  adminCode 解析优先级）是命令式跨表逻辑，塞进声明式 spec 只能靠新物料硬编码，等于把 service 换个地方写。

→ **采信原型结论：P3 撤销。** 五页留在骨架 React，做的是「数据源与写路径搬迁」，不是「spec 化」。

---

## 2. 与 M 卡的三条冲突（必须裁决）

| # | 冲突 | 两边主张 | 证据 | 建议 |
|---|---|---|---|---|
| C1 | 四个管理页要不要 spec 化 | M 卡 P3 说改 PageSpec V2；workbench 原型说留在骨架 React | 原型的三条理由 + 我补的两条代码证据 | **撤销 M 卡 P3**，改「搬迁数据源」 |
| C2 | 用户/角色存哪 | M 卡 P4 用 `sys.user.*` 命令写 `modu_sys_user`；AGENTS v2.6 + cockpit D3/D4 说 IAM 唯一 | AGENTS 2.3 v2.6 原文「授权统一到项目 IAM，系统骨架保留菜单与字典，旧 users/roles 表只读保留」 | **账号归 IAM**，`modu_sys_user/role` 只读保留 |
| C3 | 发布端点 | studio 原型有「发布到演示环境」按钮；cockpit D6 写「不做发布端点」 | `studio-cockpit.md` D6、§3.2 发布页「无写动作」 | **本阶段不做**，页面只展示发布检查与版本记录 |

C2 的连带影响最大，它把 P2 和 P4 的范围都改了：

- P2（系统表服务端化）只需要 `modu_sys_menu` / `modu_sys_dict` / `modu_sys_dict_item` / `modu_sys_meta` / `modu_sys_audit`；
  `modu_sys_user` / `modu_sys_role` / `modu_sys_user_role` 只读保留，作为一次性迁移的输入。
- P4 里 `sys.user.*` / `sys.role.*` 十几条命令**不需要了**，剩下的是菜单与字典的命令化（约 5 条）。

这条冲突不裁掉，R2 会同时长两套账号写入，正好是 cockpit 文档 §9 里点名的风险「IAM 与系统骨架迁移期间双写」。

### 2.1 「撤销 spec 化」到底撤什么、影响在哪

**撤的是什么（M 卡 P3 的原方案）**：把 users / roles / menus / dicts 四页从 React 组件改写为 PageSpec V2 JSON 声明——
列、筛选、表单字段、行内动作都写进 `spec.json`，由渲染器执行，读走 dataProxy，写走 `/api/cmd/:command`。
撤销 = 这五页继续由 React 实现（`packages/core/src/pages/system/`，4 个目录 15 个文件），只把**数据源与写路径**搬到服务端。

**不撤的（别误读成 PageSpec 退场）**：

- 业务页照旧全部 spec 化，`spec.json` 与 `$expr`/MBEL 的闭环（L 卡）完全不受影响；
- dataProxy、写门禁、命令管道都留着，只是管理页的写入口从"命令"改成"专用端点"；
- 安全能力一条不少：五页写入仍要过 `service.ts` 的不变式 + `.modu/.backup/` 前置备份 + 审计留痕。

**影响 1 · 页面不再可配置**。列/筛选/表单改动要发版，客户与实施改不了管理页。
反过来口径统一，不会被项目自定义改坏。这是**有意收窄**，可配置面仍在菜单、字典、字段级权限、页面菜单挂载上。

**影响 2 · 写入路径分叉，这是撤销后唯一真实的技术债**。
业务页走 `/api/cmd/:command`（命令判定），管理页走 `/api/admin/*`（端点判定），
两套入口必须共用同一个 IAM 授权器与 `data_scope`，否则会出现"命令拒绝、端点放行"。
→ 写进 R2-A 的 A2 验收：两条入口用同一组负例跑，结论必须一致。

**影响 3 · spec 的覆盖边界必须落字**。要在 `studio-cockpit.md` §0 与 AGENTS 2.3 明写
「平台管理页是 spec 化的有界例外」，并给出回归条件（出现 system 资源适配器、跨表不变式可声明化时再评估）。
不写这段，后面每次评审都会重问一次"为什么这五页不 spec 化"。

**影响 4 · cockpit 的页面树要排除这五页**。否则驾驶舱列出五页却点不动。
权限矩阵里它们仍可授权，但标"不可编排"。这处差异会在 R2-B B2 与 R3 C1 各出现一次，两处都要显式处理。

**影响 5 · 账面上多 3 人日，实际净省 10 以上**。
R2-A 是 12 人日，M-P3 是 9 人日，看起来贵了 3。但 spec 化路线还欠三笔：
3 个物料（多选 select、表单错误到字段映射、system 资源适配器，原型估 2–3 人周 ≈ 10–15 人日）、
修订铁律 2/3、以及 `parseResource` 只认 `schema.table` 而 `modu_sys_*` 不是业务资源第一类公民这道坎。
所以撤销 = 用可控的搬迁风险，换掉不可控的表达力风险。

**影响 6 · 失去差分测试的对象**。M-P4 那套"旧 `service.ts` 当 oracle、新旧双跑对拍"不成立了，
回归改由 `verify:server` + 端点负例矩阵覆盖。少一套测试资产，同时也少 14 人日（已从账上减去）。

**如果不撤**：R2-A 要重排为「3 个物料 + system 资源适配器 + 铁律修订 + 四页 spec 化」，估 22–26 人日，
且风险集中在资源适配器这一层（跨表不变式一旦表达不出来，就得在 spec 里开硬编码后门，
正好违反原型自己说的「等于把 service 换个地方写」）。总工期 +12 以上。

---

## 3. PGlite 崩溃评估

### 3.1 根因不是引擎质量，是多写者

三条路径，都有代码或文档在场：

| # | 路径 | 证据 | 后果 |
|---|---|---|---|
| 1 | 跨进程打开同一个 dataDir | `deployment.md:255`「共享同一个 PGlite dataDir 换不来吞吐，只会换来损坏」；`apps.ts:57` 的查重只在**同一份清单内**生效 | 两份 serve、容器 `replicas: 2`、滚动发布新旧并存 → 静默双写 |
| 2 | 浏览器多标签共享同一个 `idb://` 库 | `system/store.ts:186` 的 `idb://modu-system-${appId}`；全仓搜不到 `BroadcastChannel` 与 `navigator.locks` | 两个标签页各开一个 PGlite 实例写同一个 IndexedDB |
| 3 | 写入过程中进程被强杀 | 单进程 WAL 无法跨进程修复；`runLock.ts` 只保护调度，不保护库文件 | 崩溃后目录可能停在半写状态 |

`deployment.md` 自己把 1 列为**禁止项**而不是上限：「这是禁止项，不是上限，因此本轮不给它压测数字」。
换句话说，这条风险一直是「写清了但不阻止」，靠外部编排自觉。

### 3.2 切 PG 是对的，但只切服务端不够

PG 之后：多写者天然安全、单写者假设消失（`StatefulSet + replicas:1 + RWO` 那套约束不再需要）、
审计与业务写同事务、备份改 `pg_dump`。这三条都是真收益，不只是防损坏。

但第 2 条路径在浏览器里，切服务端 PG **不会**碰到它。所以删除浏览器 idb 通道必须与切 PG **同批**，
否则损坏面只是从服务端平移到浏览器，而且更难发现（用户只看到数据不对，看不到进程）。

因此把 M 卡 P7 的「删浏览器 system 通道」**前移到 R1**，与切库同一个阶段交付。

### 3.3 保留 PGlite 的场合

开发与测试继续用 PGlite（`store.ts:244` 的双驱动已就绪，`verify-system` 全跑 `memory://`）。
只有**多进程/多副本/生产**必须走 DSN。这条边界要写进 `deployment.md`，与现有「一个项目目录一个进程」的约束并列。

---

## 4. 排期

### 4.0 环境模型（UAT）——决策 3 的补充需求

**结论：环境做，发布端点仍然不做。这两件事在 modu 里不是同一件事。**

- 「环境」= 部署形态：第二个应用条目、第二个库、第二个端口，读同一份配置的**副本**；
- 「发布」= 变更在环境间的**晋升动作**，走 CLI，不暴露 HTTP 端点。

所以 `studio-cockpit.md` D6「不做发布端点」与"要有个 UAT 能看能测"并不冲突：前者禁用的是一个写配置的 API，
后者要的是一条能验证再上线的路径。驾驶舱仍然只产出 ChangeSet 提案，应用与晋升都在 CLI。

三种做法，逐个否决到只剩一个：

| 方案 | 做法 | 关键代价 | 结论 |
|---|---|---|---|
| A · 同目录双实例 | 放宽 `apps.ts:52` 的目录查重，只查 dataDir | `scheduler.lock` 落在 `<projectDir>/.modu/`（`runLock.ts:274`），两实例抢锁、定时任务重复触发；seed、数据源健康检查、缓存全部重叠；最致命：配置共享，改动同时进生产，门禁意义归零 | ❌ 否决 |
| B · 派生目录 | `modu env create uat` 复制 `.modu/*.json` 到独立目录，独立 appId 与 dataDir | 5.5 人日（见下表）；配置是纯 JSON，复制成本可忽略，且天然满足 `apps.ts:52` 的查重 | ✅ 采用 |
| C · git 分支 / worktree | UAT = `uat` 分支，晋升 = merge | 机制几乎为零，但 `.modu/proposals/` 与 `.modu/audit/` 已被 gitignore（`scaffold.ts:166`），ChangeSet 不随分支走，晋升仍得重新 apply；且强制项目在 git | ⚠️ 备选，不推荐 |

选 B 的另一个理由：晋升按 **ChangeSet 粒度**回写，而不是整目录覆盖，避免把 UAT 里临时试验的改动顺手带进生产。

**环境不隔离什么**（必须写进 `deployment.md`，否则会被当成 staging 万能）：

- **账号**：决策 2 之后，workbench 改 `iam.json` 是直接落**当前实例**的文件，只有 `.modu/.backup/` 前置备份与审计兜底，
  没有"UAT 改完再晋升"这道门。这是决策 2 的代价，接受它，或者账号变更单独走"UAT 实例改 + 人工 promote"。
- **数据**：不自动同步生产数据。UAT 初始数据 = `.modu/seeds/` + 手工；需要真实数据时用已有的 `modu backup` / `restore` 手工搬一次。
- **代码**：环境隔离的是配置，不是壳与运行时版本。两边跑同一份代码。

成本：

| 项 | 落点 | 人日 |
|---|---|---|
| 环境条目派生 + 库名按 env 隔离（`MODU_PG_DSN_TEMPLATE` 的 `{app}` 天然覆盖） | R1 | 1.5 |
| ChangeSet `--target uat\|prod` 与应用目标解析 | R2-B B3 | 2 |
| `modu env promote` + `verify:env` 端到端冒烟 | R3 C4 | 2 |
| **合计** | | **5.5** |

```
R0 决策定稿（含 M-P1 scaffold 差异）                    2 人日
   │
R1 数据底座：切 PG + 删浏览器库 + 系统表进服务端 + 环境隔离   10.5 人日
   │                    │
   │                    └─→ R2-B cockpit 只读 + 变更评审（含 --target，16 人日）
   ↓
R2-A workbench 五页接服务端 + 账号收敛                 12 人日
   ↓
R3 矩阵可编辑 + 发布检查 + env promote                 11 人日
```

关键路径 `R0 → R1 → R2-A → R3` 约 **35.5 人日**；R2-B 的 16 人日从 t=2 起跑、t≈18 收，
早于 R2-A 的 t≈24.5，**不成为关键路径**。两人并行墙钟约 **36 人日**，一人串行约 **51.5 人日**。

### R0 - 决策定稿（2 人日）

1. 裁掉 §2 的三条冲突，写进 `studio-cockpit.md` §0 与 AGENTS 2.3 的 v2.6 补充段（不新开文档）。
2. M 卡 P1（scaffold 只落差异）照原样做，独立可先合。它是唯一与本次排期无关、随时能做的项。
3. ChangeSet 信封按 `studio-cockpit.md` §5.1 定稿，不再改字段。

**退出**：三份文档口径一致；`verify:docs` 绿；无代码改动。

### R1 - 数据底座（10.5 人日）

1. **应用级库名派生**（M 卡 P2 决策 1 的修订版）：单应用 `MODU_PG_DSN` 直连；多应用必须 `MODU_PG_DSN_TEMPLATE`（`{app}` 占位）；
   两者都缺时**拒绝启动**。理由：`modu_cmd_entity` 主键是 `(resource, id)` 无 app 维度，resource 又是裸表名（`store.ts:85`），
   多应用共库必串号。
2. `projectDb.ts` 加 `pg.Pool` 实现（`ProjectDb` 四方法不变），DSN 模式下 cmd/sys/app 同库同连接；
   `asSqlDatabase` 双实例适配保留给 PGlite 开发模式。
3. `SCHEMA_MIGRATIONS` 进服务端 bootstrap（现在只有 `system/db.ts:121` 消费），按 `modu_sys_meta.schema_version` 增量执行，
   只追加不改历史版本。**范围**：menu / dict / dict_item / meta / audit 五张；user / role / user_role 建表但只读保留。
4. **删浏览器 idb 通道**：`system/store.ts:186` 的 idb 路径、`system/db.ts` 的浏览器分支、`CORE_SERVER_SAFE` 清理（原 M-P7 前移）。
   → **执行时改判：顺延到 R2-A 同批**。原因：服务端点（`/api/admin/*`）在 R2-A 才存在，
   先删浏览器库会让五页变成白屏/空库，比"暂留一个会被替换的写者"更糟。R1 负责把服务端库建好并保证
   数据可写（本卡 §8 已交付），R2-A 负责切流量 + 删旧通道，一次提交里完成。
5. 备份：DSN 模式 `pg_dump` / restore，PGlite 模式照旧。
6. `metrics` 加 pool 使用率；`deployment.md` §单写者假设改写（PG 下该约束消失，PGlite 下仍是禁止项）。
7. **环境隔离落底座**（§4.0）：应用条目允许 `env: "prod" | "uat"`，库名经 `{app}-{env}` 派生；
   `modu env create <name>` 派生独立目录（复制 `.modu/*.json`，不复制 `.data/` / `.backup/` / `proposals/`）；
   `deployment.md` 新增「环境」一节，写明不隔离账号与数据（见 §4.0 末）。

**退出标准**
- 两个应用 + 模板 DSN 启动后各自独立的库；裸 DSN + 多应用**启动失败**且文案点名缺哪个变量。
- 事务回归测试：persist 中途失败 → 业务表 + `modu_audit_log` + `modu_outbox` 同时回滚（双实例模式下写不出来，本阶段必须补）。
- 浏览器侧不再有任何 PGlite 实例（`grep idb://` 清零）。
- `modu env create uat` 产出的目录能被 `apps.json` 直接加载，两个环境库名不同、`scheduler.lock` 各在各自目录。
- `verify:server`、`verify:backup`、`verify:system` 绿。

### R2-A - workbench 五页接服务端（12 人日）

| 子项 | 内容 | 人日 | 状态 |
|---|---|---|---|
| A1 账号收敛 | `modu_sys_user/role` → IAM 一次性迁移；冲突清单人工确认不自动覆盖；旧表只读 | 3 | ✅ 已交付（`iamMigrateCli.ts` + `modu admin iam migrate`，`verify:iam-migrate` 31 项） |
| A2 IAM 写通道 | 服务端提供用户/角色写入端点，语义复用 `admin.ts` 的 `iamCommand`（校验 + `--dry-run` + `.modu/.backup/` 前置备份 + 审计） | 4 | ✅ 已交付（`iamWrite.ts` 成为唯一实现，CLI 变薄壳；端点 + 页面接线闭环，`verify:iam-api` 54 项） |
| A3 菜单与字典 | `system/service.ts` 的不变式搬到服务端（字典删级联、内置/受保护拦截、排序），加 `modu.system.menu|dict.read|write` 判定 | 4 | ✅ 已交付（`systemSkeleton.ts` 370 行 + `/api/system/*` 端点，`verify:system-skeleton` 45 项） |
| A4 审计页 | 读 `modu_sys_audit` + 平台命令审计，两源合并；导出走客户端生成，不新增端点 | 1 | ✅ 已交付（`systemAudit.ts` 三源合并 + `system/audit` 页面，并入 `verify:system` 48 项） |

**写路径已拍板（决策 2）**：端点内直接复用 `iam set` 语义，页面即入口。
原型 §待评审第 5 条标的是"用户/角色保存即写 vs 只出草稿"，现取前者；与"驾驶舱自身不写配置"的张力用**作用域**解决——
驾驶舱（cockpit）不写配置，标准管理（workbench）可写 IAM。这句边界要写进 `studio-cockpit.md` §0，别留给读者猜。

**A2 落地时对拍出来的两条修正**（原计划没写）：
1. **IAM 端点不能用 IAM 权限码授权**（鸡生蛋）。原退出标准写「同一组负例打 `/api/cmd/*` 与 `/api/admin/*`
   结论一致」，但 IAM 端点没有可用的权限码——按当前 `iam.json` 判 `super_admin` 是唯一自洽做法；
   另一条入口（CLI）根本不看身份。所以验收改成**对拍两份实现**：`applyIamSet`（CLI 走它）与
   `handleIamPut`（端点走它）对同一批候选必须同结论，7 组候选已固化在 `verify:iam-api`。
2. **首次引导只走 CLI**。没有 `iam.json` 时无法判断谁是超管，端点若开放写入就是「谁先到谁占坑」；
   端点返回 409 并指向 `modu admin iam set`（要求能读写项目目录，门槛比网络身份强）。

**代价（要认）**：`iam.json` 是 git 跟踪的配置文件，页面点保存即改写当前实例的文件，只有备份与审计兜底，
没有"UAT 改完再晋升"这道门（§4.0 末已列）。要门禁就得让账号变更也走 UAT 实例 + 人工 promote。
A2 因此加了「无变化不写盘」：否则「保存」按钮每次点都产生一份内容相同的备份，真要回溯时反而找不到。

### R2-B - cockpit 只读 + 变更评审（16 人日，与 R1 并行 —— 已拍板）

| 子项 | 内容 | 人日 |
|---|---|---|
| B1 包与壳 | 新建 `modu-cockpit` 包（surface id `cockpit`，只绑 127.0.0.1），复用 workbench 的设计令牌 | 4 |
| B2 只读六面 | 项目总览 / 页面树 / 规则与测试结果 / 数据与模型 / 权限矩阵只读 / 发布检查 | 5 |
| B3 ChangeSet | 信封 + 状态机（draft→submitted→approved→applied→rolled_back/failed）+ 提案端点（只写 `proposals/` 与 `audit/`）+ `--target uat\|prod` 目标解析 | 7 |
| B4 备份补齐 | `spec_apply` / `menu_replace` / `datasource_upsert` 的前置备份（现在只有 logic 有） | 2 |

R2-B **不依赖 R1**：它读的是项目目录与提案文件，写的是 `proposals/` 与 `audit/`，与数据库无关。
这是本排期里唯一的真正并行点，**已拍板并行，需要第二个执行体**。

B3 的 `--target` 是 §4.0 环境模型的落点：审批通过后先 apply 到 uat 目录，UAT 实例上点得通、测得动，
再由 R3 的 `modu env promote` 晋升到 prod。驾驶舱自始至终不碰 prod 文件。

**退出标准**：驾驶舱产物不含业务页面；无任何直写 `.modu/*.json` 的请求；混合 ChangeSet（页面 + 规则 + 权限）可提交、批准、退回；
应用与回滚仍走 CLI/MCP；审计可按 `changeSetId` 聚合。

### R3 - 矩阵可编辑 + 发布检查 + 环境晋升（11 人日）

| 子项 | 内容 | 人日 |
|---|---|---|
| C1 矩阵编辑 | 勾选 → 候选 `iam.json` → ChangeSet → `admin iam set --dry-run` → 落文件（cockpit 自身不写）；平台五页标"可授权、不可编排"（C1 影响 4） | 4 |
| C2 发布检查 | 六项检查（配置校验/迁移/未审变更/规则用例/权限覆盖/只读保护）+ 版本记录与备注 | 3 |
| C3 文档与门禁 | AGENTS 架构表、`studio-cockpit.md` 状态翻「已实现」、三个门禁注册实名 | 2 |
| C4 环境晋升 | `modu env promote <env>`：按已批准 ChangeSet 粒度回写 prod 目录，写审计带 `env` 与 `changeSetId`；`verify:env` 端到端冒烟（uat 应用 → 看得到 → 测得动 → promote → prod 生效） | 2 |

**退出标准**：矩阵无第二存储（与 `rolePermissions` 双向一致）；删除类权限码不出现；配置类码不进业务矩阵；
发布检查能阻断未审变更；**发布端点仍不存在**，但"改 → UAT 看 → 晋升"这条路径跑通且 `verify:env` 绿。

---

## 5. 产能账

| 阶段 | 人日 | 前置 | 可否并行 |
|---|---|---|---|
| R0 | 2 | 无 | 否 |
| R1 | 10.5 | R0 决策 1 | 否（关键路径） |
| R2-A | 12 | R1、R0 决策 2 | 与 R2-B 并行 |
| R2-B | 16 | R0 决策 3 | 与 R1/R2-A 并行（已拍板） |
| R3 | 11 | R2-A、R2-B | 否 |
| **合计** | **51.5** | 墙钟约 36（两人） | — |

与 M 卡（46）相比净增 5.5，全部来自 §4.0 的环境模型（拍板 3 的补充需求），其余仍是替换关系：
P3 的 9 人日（spec 化）没了，换来 workbench 五页的 12 人日（搬迁）；P4 的 14 人日（base 逻辑层 + 差分测试）缩到 A2/A3 的 8 人日；
新增 R2-B 的 16 人日（cockpit + 环境目标解析）。

**被砍掉的**：platform base 逻辑层（`systemLogicBase`）与 M 卡 P4 的差分测试。理由是账号归 IAM 之后，
`sys.user.*` 那批命令不存在了，剩下的菜单/字典命令用服务端 service 的不变式足够，不需要为五条命令建一层 base 逻辑 + 差分 oracle。
这是本轮最大的一笔减法，也意味着 `logic/merge.ts` 的 `unremovable` / `omitWhen` 不在一期范围内（见 §7）。

---

## 6. 拍板记录（4 条已定，全部落地）

| # | 议题 | 结论（2026-11-03） | 落到哪 |
|---|---|---|---|
| 1 | **C1 撤销 spec 化** | **已定：撤**。撤的是"四页改 PageSpec 声明"，不撤 PageSpec 本身；净省 10+ 人日，代价是页面不可配置、写入路径分叉。五页留骨架 React，只搬数据源与写路径 | R2-A 全阶段（已交付） |
| 2 | 用户/角色写路径 | **端点内直接复用 `iam set` 语义**，页面即入口。张力用作用域解：cockpit 不写配置，workbench 可写 IAM | R2-A A2（已交付） |
| 3 | 发布端点 | **本阶段不做**；同时**要做 UAT 环境**。两者不冲突——禁的是写配置的 API，要的是"能看能测再晋升"的路径，晋升走 CLI。方案 B 派生目录，5.5 人日 | §4.0、R1-7、R2-B B3、R3 C4（已交付） |
| 4 | 并行度 | **R2-B 与 R1/R2-A 并行**，需第二个执行体，墙钟 36 人日（不并行则 51.5） | 全排期（实际单人顺序执行，见 §8） |

四条全部落地，无待决项。执行期三处改判记在 `docs/requirements/studio-cockpit.md` §8.2 与 §8 的
「执行期改判」段（删浏览器 idb 的时机、`modu check` 与发布检查不重合的部分、旧布局 `.modu/pages/` 的处理方式）。

---

## 7. 本轮不做（明确挂起）

1. 页面编排画布与属性面板（原型 §页面编排），只做只读预览。
2. 规则自然语言句子层与规则编辑，只做只读 + 测试结果展示。
3. 模型→标准页一键生成器。
4. **发布端点（HTTP）**。环境本身要做（§4.0），不做的只是那个"点一下就写生产配置"的 API；晋升走 `modu env promote`。
   同时不做环境间的数据同步（UAT 数据靠种子 + 手工 `modu backup`/`restore`）。
5. `systemLogicBase` 平台 base 逻辑层、`unremovable`、`omitWhen`（随 M 卡 P4 一起挂起）。
6. 数值纪律 lint（M 卡 P3.5）与 mbel 相关的 L 系列，与本次排期无依赖，单独立项按原卡推进。

### 7.1 挂起项收益复评（2026-11-04，R0–R3 收口后）

复评依据两条新事实：**① main worktree 在途的真 PG DSN 工作**（pg_dump 备份 / `verify-pg-tx` 单事务 / 连接池预算，2026-11-03）——P4 验收条件「上真 PG 后合并回单事务」的底座已由它铺好；**② mbel 审稿反馈已定稿**（`docs/requirements/mbel-numeric-review-feedback.md`：schema 感知 lint 从可选升级为唯一执法点，P4 结构保留）。

| 挂起项 | 收益变化 | 判断 |
|---|---|---|
| M-P4 `systemLogicBase` 逻辑写闭环 | **上升**。底座（真 PG 单事务）在途、上游审稿背书结构、解锁业务逻辑写路径——三项汇合在同一时间窗 | **下一轮首位**。与在途 DSN 工作合流后立项，验收口径直接引用 `verify-pg-tx` |
| 数值纪律 lint（M-P3.5） | **形态变了**。按 mbel 审稿不再是独立卡，并入 P4 主体结构 | 随 P4 走，不再单独立项 |
| 页面编排画布 / 规则句子层 / 模型→标准页生成器（cockpit 越界三项） | 不变。只读驾驶舱刚交付，**还没有真实使用反馈**支撑「值得越界」的判断 | 维持挂起。先让只读评审面跑一段时间，拿使用摩擦立项，避免为假想需求建画布 |
| 发布 HTTP 端点 | 不变。本就是纪律性否决（误点写生产），收益从未成立 | 永久挂起除非出现多环境批量晋升的真实运维负担 |
| 环境间数据同步 | 暂不变。「改 → UAT 看 → 晋升」已跑通，手工 backup/restore 够用 | 维持挂起。触发条件：UAT 开始接真业务数据验证、手工搬运成为周级别负担时再立项 |

---

## 8. 执行记录（2026-11-03 开，R0–R3 全量交付）

### R0 已交付

| 项 | 落点 | 验证 |
|---|---|---|
| scaffold 只落差异 | `workspace/scaffold.ts`：`system.json` 出厂 `{"version":1}`，新增 `NewProjectInput.system`（只写用户改过的字段） | `verify:workspace` 89 项（新增 6 条：出厂是纯差异 / <5 行 / 传全量 base 被完全剥离 / 改过 icon 的页面保留 / 剥离不改合并结果） |
| 漂移检测与 `--fix` | 新增 `system/diff.ts`（`stableStringify`/`stableEqual`/`stripBaseEntries`）+ `modu-server/src/checkSystem.ts`；`modu check` 增加 `system.json` 分节与 `--fix` | 新增 `verify:system-diff` 20 项（含「剥离前后合并结果必须一致」硬断言、`--fix` 幂等、只剥拷贝保留真差异） |
| 决策落文档 | `AGENTS.md` 2.3 增 **v2.7**（平台页不 spec 化 / 写入路径作用域 / 环境分层）；`studio-cockpit.md` D6 两条补充；`deployment.md` 增「真 PG 模式」与「环境分层」两节 | `verify:docs` D1/D2/D4 绿（D3 是既有失败，指向仓库外 trend 路径） |
| 校验对象改成「合并后」 | `system/store.ts` 的 `readSpec()` 从校验 raw 改为校验 `mergeSystemSpec(raw)`。**不改这处 R0 就是净回退**：出厂文件只有 `{"version":1}`，校验 raw 会弹四个错误（title/pages/dictionaries/seed 不能为空）在界面上 | `verify:system` 48 项 + `tsc -p modu-workbench` 0 错误 |

**踩到的坑（值得记）**：`stripBaseEntries` 不能按「chunk 以 `--` 开头就丢」处理分号切分——
DDL 注释写在两条语句之间，切完分号后注释落进**下一条**语句开头，会把那条 `create table` 一起丢掉，
表现是「迁移报告成功、表却没建」。现改为先删整行注释再切分，并由 `verify:system` 的 J 段钉住（八张表齐全）。

### R1 已全部交付

| 项 | 落点 | 验证 |
|---|---|---|
| 应用级 DSN 派生 + 多应用拒绝启动 | 新增 `modu-server/src/dsn.ts`（纯函数，可脱离原生绑定单测）；`apps.ts` 转发并在 `startApps` 校验；`main.ts` 热加载按**整份新清单**复检（`applyReload` 是逐个 `startApps([entry])`，单元素列表看不出共库） | 新增 `verify:dsn` 18 项：模板展开 / 模板优先 / 多应用裸 DSN 拒绝且报错可操作 / `{app}` 不在库名段（含 `?application_name=` 陷阱）判定撞库 |
| 项目库支持 `pg.Pool` | `projectDb.ts`：`openProjectDb(key, dataDir, dsn?)` 双驱动，缓存键带驱动前缀；PG 侧 bootstrap `create schema if not exists modu_app` | `tsc -p modu-server` 0 错误；`verify:system` 48 项 |
| 系统骨架表进服务端 bootstrap | 新增 `modu-server/src/systemSchema.ts`；`CommandService.create` 在 `openServerDb` 之后增量执行 `SCHEMA_MIGRATIONS`（按 `modu_sys_meta.schema_version`，每版一事务） | `verify:system` J 段：八张表齐全 + 版本落库 + 重复执行空操作 |
| **R1-4 备份走 `pg_dump`** | 新增 `modu-server/src/backupPg.ts`（DSN 解析 → libpq 环境变量 → `pg_dump -Fc` / `pg_restore --single-transaction`）；`backup.ts` 按「有没有 DSN」分派，载体类型扩为 `system|app|pg`；容器/清单格式与 PGlite 模式共用 | 新增 `verify:backup-pg` 36 项。三条硬断言：缺 `pg_dump` 必须 `ok:false` 且**不落空备份文件**；DSN 里的口令只进 `PGPASSWORD` 环境变量、**不上 argv**（`ps` 可见）；PG 备份恢复进未配 DSN 的项目**拒绝**而不是建空库 |
| **R1-5 pool 使用率** | `projectDb.ts` 登记活池 + `poolStats()`；`metrics.ts` 出 `modu_pg_pool_connections{app,state=total/idle/waiting/max}`；`GET /metrics` 接线 | `verify:observability` U 段新增 7 条：PGlite 模式整族省略 / 全 0 的池仍输出 / `waiting` 保留数值不压成 0-1 / 多应用按 app 名稳定排序 |
| **R1-6 `modu env create/list`** | 新增 `modu-server/src/envs.ts` + `envCli.ts`，`cli.ts` 挂 `modu env`。派生目录 + 复制配置 + 改写 appId；`.data`/`.backup`/`audit`/`proposals`/`.snapshots`/`scheduler.lock` 一律不复制；`.modu/envs.json` 登记。`modu check` 新增 `envs.json` 分节（`checkSystem.ts:envsSection`） | 新增 `verify:env` 49 项。重点：库不跟着走、appId 必须改（否则模板 DSN 展开出同一个库）、同名环境拒绝覆盖、`dry-run` 零写盘、`list` 标 missing 且不回显口令；`modu check` 三种跨目录失配（目录被删 / id 被改回父项目 / appId 不一致）各有正反例 |

### R2-A 已全部交付（IAM 写入闭环 + 五页切端点 + 审计页）

| 项 | 落点 | 验证 |
|---|---|---|
| IAM 写入唯一实现 | 新增 `modu-server/src/iamWrite.ts`：`validateIamAuth` / `countSuperAdmins` / `isSuperAdmin` / `summarizeIam` / `readIam` / `applyIamSet`（校验 → 备份 → 原子写 → 审计，状态码 400/404/500/200） | — |
| CLI 改为薄壳 | `admin.ts` 只剩参数解析与打印，校验/备份/写全部改调 `applyIamSet`；`verify:admin` 15 项保持全绿（行为未变） | `verify:admin` |
| 管理页端点 | 新增 `modu-server/src/systemApi.ts`（**纯函数 handler**，不绑 Fastify）+ `main.ts` 注册 `GET|PUT /api/system/iam` 与 `/api/app/<appId>/system/iam`。判定：`super_admin`（当前 iam.json）；首次引导 409 只走 CLI | 新增 `verify:iam-api` 54 项。含**两入口逐条对拍**（7 组候选，`applyIamSet` vs `handleIamPut` 结论必须一致） |
| 端点四条纪律 | ① 无身份 401；② 非超管 403；③ 现有文件坏了 409 且不覆盖；④ 内容无变化不写盘（否则「保存」按钮把 `.backup/` 堆满同内容文件） | 同上（每条都有正反例） |
| **A1 账号收敛** | 新增 `modu-server/src/iamMigrateCli.ts` + `modu admin iam migrate`：把骨架用户表的 `sys_user` 行收敛进 `iam.json`，冲突（同名不同 id / 超管为空 / 口令字段残留）逐条报而不猜 | 新增 `verify:iam-migrate` 31 项：幂等、二次执行零写盘、超管缺失拒绝落盘 |
| **A3 菜单与字典服务端化** | 新增 `modu-server/src/systemSkeleton.ts`（370 行，把 `system/service.ts` 的不变式搬到服务端：菜单树不许成环、父节点必须先存在、字典键唯一、删除被引用项拒绝）+ `main.ts` 注册 `/api/system/menus`、`/api/system/dictionaries`（GET/PUT/DELETE） | 新增 `verify:system-skeleton` 45 项：四条不变式各有正反例 + 服务端与浏览器侧同一批候选同结论 |
| **A4 审计页** | 新增 `modu-server/src/systemAudit.ts`：三源合并（`modu_sys_audit` 表 / `admin.jsonl` 平台命令审计 / `proposals/` 提案审计），按时间倒序、支持 `keyword`（只查 action/entity/entityId）与分页 | 并入 `verify:system` 48 项与 `verify:system-skeleton` 45 项 |
| **五页切端点 + 删浏览器 idb** | `pages/system/` 五页（用户/角色/菜单/字典/审计）改调上面两组端点；`system/repository.ts` 走服务端连接；**`packages/core/src/system/db.ts` 整文件删除**，`store.ts` 的 `idb://` 分支移除 | `tsc -p modu-workbench` 0 错误；`check:boundaries` R6a/R6b 0 违规（`system/` 归入 `CORE_SERVER_SAFE`） |

**执行期改判（R1-4 原计划删浏览器 idb）**：改为在 R2-A 与五页切端点同批提交——R1 阶段服务端
端点还不存在，先删会让五页白屏或落到空库。

### R2-B 已交付（cockpit 只读六面 + ChangeSet 引擎，16 人日）

| 项 | 落点 | 验证 |
|---|---|---|
| B1 包与壳 | 新建 `modu-cockpit/`（`package.json` / `tsconfig.json` 只 include `cockpit/` 与 `proposal/` 类型 / `vite.config.ts` 端口 5191、preview 6191）；新增 `vite-plugins/cockpitApi.ts`（**只接管 `/api/*`**，其余 `next()` 交回 Vite，否则 dev 白屏）；`ports.ts` 增 `DEV_PORTS.cockpit` / `PREVIEW_PORTS.cockpit` | `npm run build:cockpit` 通过；`verify:surfaces` 新增 cockpit 段 |
| B1 壳的关键约束 | `modu-cockpit/src/main.tsx` **不 import `App.tsx`、不装 `bootstrapConfig`、不引 `spec-host`**——产物里根本没有低码运行时。这比条件编译硬：少一行 import 就少一个渲染器 | `verify:changeset` 静态断言 + `verify:surfaces` 第 6/7 段（产物级） |
| B2 只读六面 | 新增 `modu-server/src/cockpitData.ts`（约 500 行）`buildSnapshot()`：`pages`（页面树 + 文件体积 + 挂没挂菜单 + 能否作提案 target）/ `logic`（规则与测试结果）/ `data`（模型与数据源，**只报 `hasCredential` 不回显引用名**）/ `permissions`（含 `iam` 原文与 `iamHash`，供矩阵编辑拼候选文件）/ `overview` / `release`；`GET /api/cockpit/project[?section=]` | `verify:changeset`「六面快照」段 |
| B2 两处刻意的拒绝 | ① `specProblems()` 只做结构检查，**不跑完整 `validateSpec`**（那需要物料目录，驾驶舱拿不到）；② `.modu/pages/` 旧布局**报计数 + 迁移指引**，不静默读也不静默忽略 | 同上（旧布局断言在 pages 段） |
| B3 信封与状态机 | 新增 `packages/core/src/proposal/changeSet.ts`（约 480 行）：`CHANGE_ITEM_KINDS` 8 类、`CHANGE_TRANSITIONS`（唯一状态机表）、`validateChangeSet()`、`advance()`（**纯函数不碰磁盘**）、`canonicalForHash()`。三道越界判定合在 `targetProblem()`：绝对路径含盘符 / `..` 段 / 反斜杠，且必须落在 `.modu/` 下 | `verify:changeset` 信封 + 状态机两段 |
| B3 目标解析 | 新增 `packages/core/src/proposal/target.ts`：`PROD_TARGET = "prod"` 是内置目标（= 项目目录），登记同名环境视为冲突；`--target` 找不到环境**报名字 + 给 `modu env create` 指引，不退回 prod** | 同上「target 解析」段 |
| B3 提案端点（只有两条） | 新增 `proposalStore.ts`（`MAX_CHANGESET_BYTES = 8 MB`、坏文件标 `broken` 不丢弃、同 id 409、原子写、审计 `entityId = changeSetId`）+ `proposalApi.ts`（`GET|POST /api/changes`、`GET /api/changes/:id`、`POST /api/changes/:id/decision`）+ `cockpitServer.ts` 路由 | 同上「提案端点」段 |
| B3 只做 approve/reject | `DECISION_ACTIONS` 只放 `approve|reject`；点 `apply` 回 400 并明说去 `modu change apply`；`reject` 必须带 note；`body.by` 与身份不一致拒绝。**「点一下就写生产」在端点这一层就不存在** | 同上（每条有正反例） |
| B3 sidecar 四道门 | `cockpitServer.ts`：① `listen(port, "127.0.0.1")` 且**不提供改 host 的参数**；② Origin 白名单（只放 `127.0.0.1/localhost/::1`，拒 `*` 与跨源）；③ POST 必须 `application/json`（跨站表单构造不出来，415）；④ 请求体上限 8 MB + 1 KB（先看 `content-length` 再累计）+ 静态路径穿越防护 | 同上「sidecar 真服务」段（端口 0 起真 HTTP 跑通） |
| B3 应用器与回滚 | 新增 `changeApply.ts`：预检逐项 `beforeHash` 不符即**整批停止**（不是跳过该项）→ 顺序写（每项先 `backupTarget()` 落 `.modu/.backup/<kind>/`）→ 失败 `rollbackFiles()` 并落 `failed`（可重试）→ 记录 `.modu/proposals/.applied/<id>.json`；`rollbackChangeSet()` 三道前置（状态 / 有记录 / 内容未漂移） | 同上「应用器与回滚」段 |
| B4 前置备份补齐 | `scripts/modu-mcp.mjs` 新增 `backupBefore(absolute, kind)` + `writeProjectJson(fileName, value, kind)`：`spec_apply` → `page`、`logic_apply` → `logic`、`menu_replace` → `menu`、`datasource_upsert` → `datasource`；四个写工具加可选 `changeSetId`（写进 `summarizeArgs().base`，审计能按提案聚合） | `node --check scripts/modu-mcp.mjs`；`verify:mcp` 在本机受 wasm 限制跑不出结论（见下「环境限制」） |

**B3 的一处张力，写在代码注释里**：状态机保留 `apply` 动作（应用器要用 `advance()`），但端点只暴露两个决策。
这两件事必须分开实现——否则「为了状态机完整」很容易顺手把应用也开成 HTTP。

### R3 已交付（矩阵编辑 + 发布检查 + 环境晋升，11 人日）

| 项 | 落点 | 验证 |
|---|---|---|
| C1 矩阵编辑 | `pages/cockpit/permissions.tsx`：勾选 → 与 `permissions.iam` 求差集 → 拼候选 `iam.json` → 提交提案（`beforeHash: permissions.iamHash`）。**驾驶舱不写任何配置文件**，落盘仍走 `modu admin iam set`；平台五页标「可授权、不可编排」（`CockpitMatrixRow.orchestratable`） | `verify:changeset` 矩阵段 + `verify:surfaces` 产物含「权限矩阵」 |
| C2 发布检查六项 | 新增 `cockpitRelease.ts`：「配置校验 / 迁移 / 未审变更 / 规则用例 / 权限覆盖 / 只读保护」固定顺序；`fail` 阻断、`warn` 放行但提示；`unreviewedCheck` 有 pending → fail、approved → warn、broken → fail | `verify:changeset`「发布检查」段 |
| C2 版本记录 | `releaseCli.ts` + `modu release show|note`：有 `fail` 时**默认拒绝**记版本，`--force` 才能压且审计记 `result: "rejected"`（压过去这件事本身要留痕） | 同上 |
| C3 文档与门禁实名 | `AGENTS.md` 2.2 端表 cockpit 行去掉「规划中」并写验收口径、2.3 两条补充段改「已实现」+ 应用/晋升走 CLI；`studio-cockpit.md` 状态翻「✅ 已实现」、§8 重写为已落地（五主题 + 落在哪个 section）、新增 §8.1 实现落点表与 §8.2 三处执行期改判；新增门禁 `verify:changeset` 进 `verify:all` | `verify:docs`（仅既有 D3 失败：指向仓库外 `trend` 路径） |
| C4 环境晋升 | 新增 `envPromote.ts` + `modu env promote <env> [--id <changeSetId>]`：**只晋升该环境已应用的提案**，内容从 UAT 目录取（允许 UAT 上再微调），prod 侧仍按提案 `beforeHash` 校验，不符**跳过并报因**；写前备份；审计带 `from: env, to: "prod"` 与 `changeSetId` | `verify:changeset`「env promote」段 + `verify:env` 49 项 |

**C4 的口径**：晋升不是「把 UAT 目录覆盖到 prod」，而是「把这批已批准、已在 UAT 生效的条目，按条目粒度写回 prod」。
所以 UAT 里与提案无关的临时改动不会被带走——这是刻意的，UAT 就是拿来乱试的。

### 本轮刻意没做（不是漏项，是 §7 的挂起清单）

1. **发布 HTTP 端点**仍然不存在。要的「改 → UAT 看 → 晋升」路径已跑通，禁的「点一下就写生产配置」的 API 依然没有。
2. 页面编排画布、规则自然语言句子层、模型→标准页生成器：只读，不编辑。
3. 环境间数据同步：UAT 数据靠种子 + 手工 `modu backup`/`restore`。

### 门禁与回归（本机 Node 24 全量实跑）

| 门禁 | 结果 |
|---|---|
| **`verify:all`（全量，Node 24）** | **EXIT 0，0 项失败**（第一次在这台机器上跑出完整结论） |
| `verify:changeset`（新增，9 组） | **152 项通过**（含真起 sidecar 走 HTTP 端点、应用/回滚、env promote、release note、旧布局提示、页面设计器 page 端点、catalog 契约与草稿提案） |
| `verify:surfaces`（扩成双壳） | **37 通过 / 0 失败**（新增「两个产物互不包含」14 条） |
| `verify:server`（产物态，此前被 wasm 挡住） | **14 通过 / 0 失败** |
| `verify:check` / `verify:mcp` / `verify:observability`（此前被 wasm 挡住） | 16 / 83 / 70，全绿 |
| `verify:shell` | 34（写死的「四个分区」改为按 spec 取数） |
| `verify:system` / `verify:model` | 48 / 44 |
| `verify:iam-api` / `verify:iam-migrate` / `verify:system-skeleton` | 54 / 31 / 45 |
| `verify:env`（+3 条 tests 断言） | 52 |
| `verify:workspace` / `verify:system-diff` / `verify:admin` / `verify:docs` | 89 / 20 / 15 / **D1–D4 全绿** |
| `check:boundaries` | 合计违规 0 处 |
| `tsc -p modu-server` / `-p modu-workbench` / `-p modu-cockpit` | 0 错误 |

CLI 冒烟（真跑过，不是纸面）：`modu change list`、`modu release show`、`modu env list`、
`modu cockpit --project <目录> --port 5199` 起真服务并 `curl /api/cockpit/project` 拿到快照。

### UAT 闭环实测（2026-11-03，端到端跑通）

拿 `examples/water-quality` 的副本当「真实项目」，走了一遍完整路径，每步都有硬读数：

| 步 | 命令 | 结果 |
|---|---|---|
| 1 | `modu env create uat --project <项目>` | 派生目录 + 改 appId；复制 6 项（含 `tests/`） |
| 2 | 造一份**已批准**提案（改 `.modu/rules.json`：3 条 → 4 条） | 落 `.modu/proposals/changes/cs-20261103-uat-demo.json` |
| 3 | `modu change apply --id <id> --target uat` | 写 UAT 的 `rules.json` + 备份到 `.modu/.backup/logic/` |
| 4 | 起 UAT 实例 + prod 实例（同一份产物、不同数据目录） | UAT `health.logic.rules = 4`、prod `= 3`；UAT 的 bundle 里能读到新规则 id，prod 读不到；两侧命令数都是 2 |
| 5 | `modu check --project <uat 目录>` | 通过（rules 4 · 0 错误）——「测得动」 |
| 6 | `modu env promote uat --project <项目>` | 晋升 1 个文件到 prod，prod 侧写前备份 |
| 7 | 再起 prod 实例 | `health.logic.rules = 4`，bundle 里出现新规则 id |

**这一步抓出两个真缺陷，都已修**：

1. **`env create` 漏复制 `tests/`**（`CONFIG_DIRS` 只有 `specs/logic/seeds`）。测试工件是可 git、可评审的声明，
   驾驶舱的「规则与测试结果」与发布检查的「规则用例」都读它。漏复制的后果是 UAT 上用例数恒为 0、
   发布检查在 UAT 恒红——那 UAT 就回答不了「这批改动能发布吗」。已加 `tests` 并补 3 条断言（`verify:env` 52）。
   同时把旧布局 `pages/` 的跳过原因从「不是配置目录」改成「旧布局：页面现在读 `.modu/specs/`」——原措辞会让人
   以为页面本来就不该跟着环境走。
2. **`verify:server` 在冷启动上自伤**（详见下节）。改完后 14/14 首次全绿。

**一个环境坑（值得记）**：本机注入了 `HTTP_PROXY`，连 `127.0.0.1` 也会被判给代理，`fetch` 拿到的是代理的 502。
验证本机服务时要么 `curl --noproxy '*'`，要么用 `node:http` 直连。诊断时差点把「代理 502」当成「实例起不来」。



### 环境限制与解法（wasm 段已不再是盲区）

全局 Node 是 22.22.2，而 `modu-server` 声明 `node >= 24`；MBEL 内核（wasm-gc）在 22 上无法实例化
（`WebAssembly.instantiate(): Import #1 module="_" ...`，错误信息本身写着 Node 24+）。
Homebrew 里的 node 26 三个版本都因缺 `libllhttp.9.4.dylib` 起不来，`bun` 只能跑内核探针、跑不了 serve。

**已解**：下载官方 `node-v24.22.2-darwin-arm64.tar.gz`（官方 SHASUMS 校验通过），解压到
`~/.workbuddy/binaries/node/versions/24.22.2-local/`，**不动 `current` 软链**，用的时候前置 PATH：

```sh
export PATH="$HOME/.workbuddy/binaries/node/versions/24.22.2-local/bin:$PATH"   # node -v → v24.22.2
```

下载走官方站只有约 50 KB/s（240s 只下到 12 MB），改从 npmmirror 镜像取包、用官方 SHASUMS 校验，
几秒完成。有了它，`verify:all` 在这台机器上第一次跑出完整结论（EXIT 0）。

本轮新增/改动的八条门禁（`verify:system-diff` / `verify:dsn` / `verify:backup-pg` / `verify:env` /
`verify:iam-api` / `verify:iam-migrate` / `verify:system-skeleton` / `verify:changeset`）仍然是
**不依赖 wasm、不起服务**的设计（合计 396 项断言）——这条纪律不因为「本机现在能跑 wasm」就放松：
换一台没有 Node 24 的机器时，这些门禁还得能给出结论。

`verify:changeset` 是唯一「起服务」的例外，但它起的是**驾驶舱 sidecar**（纯 node:http + 文件读写，
端口传 0 让内核分配），不碰 MBEL 内核。这条边界要守住：驾驶舱与提案引擎不引入任何 wasm 依赖。

### 坑四：PGlite 数据目录的冷启动竞争（会让数据目录报废）

这是本轮唯一一个「数据安全」级别的发现，用三组对照实验定性（同一份产物、同一个 Node）：

| 场景 | 结果 |
|---|---|
| 单实例起停三次（串行） | 每次都 READY |
| 两个实例并发打开**已初始化**的库 | 都 READY，之后单起也 READY |
| 两个实例并发打开**空目录**（冷启动） | **两个都起不来，之后单起也 `Aborted()`** |

损坏点在 `.data/system` 的 PGlite 集群（错在 wasm 内部的 PG 启动阶段，源码态也只打 message，
得直接调 `openProjectDb` 才拿得到堆栈）。与本轮改动无关，是 PGlite 单写者语义在「目录还没有稳定结构」
时的表现。

**已经修的一半**：`verify:server` 原来让「源码态」与「产物态」并行跑在同一个项目目录上
（只为容忍 `schedulerLeader` 两侧不同，而那个字段早被 normalize 归零了），而它每次都在干净目录上跑——
正好落在冷启动竞争窗口里，于是每次跑都把示例项目的 `.data` 写废、「独立分发」长期假红。
现在每个实例一份项目副本（各带独立 `.data`），`/health.datasources` 里的绝对 dataDir 归一成 `<project-dir>`。

**还没修的一半**：两个 `serve` 进程同时指向同一个**空**项目目录仍会把库写坏，而运行期没有任何提示。
**2026-11-04 拍板选 A，已修**：新增 `modu-server/src/dataLock.ts`，`serve` 启动时按**数据目录**
取独占锁（缺省 `<项目>/.modu/.data.lock`），第二个实例**拒绝启动**（退出码 1，日志给持锁 pid /
锁路径 / 三步走）。陈旧判据用 **pid 探活**而不是 `runLock.ts` 的 TTL：持锁进程活得好好的，
凭什么每 30 秒证明一次；反过来 `kill -9` 后重启要白等 30 秒租约，对启动是死等。

四条落地细节：

1. **锁按数据目录取，不按项目目录**：不同项目目录配了同一个 `dataDir`（`MODU_APPS` 的 `dataDir` 字段）
   同样会互相写坏，而 `validateAppEntry` 的查重只在同一份清单内生效。
2. **DSN 模式跳过**：真 PG 不碰本地目录，本身就是多实例的正确做法——拒绝启动的提示里直接给出这条路。
3. **跨主机一律拒绝**：锁记录带 `hostname`，共享卷上的 pid 无法判活，猜错的代价是坏库。
   `pid` 被复用时会误拒——刻意选误拒（误放会写坏库），日志给了锁路径与解除办法。
4. **`modu restore` 复用同一判据**：恢复要 `rmSync` 数据目录，serve 在跑就拒绝
   （`findLiveLockHolder`，只读探测，不参与获取）。

门禁：`verify:instance-lock` 57 → **84 项**（新增 E 段 27 项：真起两个 serve 验拒绝启动、
`SIGKILL` 后接管、跨主机分支、`MODU_DATA_LOCK=off`、DSN 跳过）；`verify:backup` 29 → **34 项**（B10 恢复保护）。

### 三个坑（值得记进规范）

**坑一：`env.ts` 顶掉 `env.d.ts`（同名冲突）**

`modu-server/src/env.ts` 与同目录既有的 `env.d.ts` **同名**。TypeScript 遇到同名 `.ts` 与 `.d.ts`
会把后者排除出 program，于是那里面声明的 `*?url` 与 `WebAssembly` 全局整段失效——
症状是 `packages/core/src/mbel/kernel.ts` 报「找不到 wasm?url」「Cannot find name 'WebAssembly'」，
看起来像 mbel 坏了，实际是新增文件把 d.ts 顶掉了。已改名 `envs.ts` 并在文件头写明原因。

**坑二：写测试时用 `draft` 提案去测 target 解析**

`--target` 解析在 `applyChangeSet` 里，而它前面还有一道状态门（必须是 `approved`）。
拿一份 `draft` 提案去断言「未登记环境要报名字」，命中的永远是状态门，断言看似通过实则没走到 target。
后来改成先建一份提案并真的批准过再测。**教训：测错误分支时要确认命中的是哪一道门**，
否则「报错文案对上了」只是巧合（这里两条错误都是「名字 + 下一步指引」的格式）。

**坑三：审计记录的 `entity` 只有 `"proposal"`**

`releaseCli.ts` 记版本时要写 `entity: "release"`，类型不放行。当时的诱惑是改成 `"proposal"` 蒙过去——
那样配置审计页按 `entity` 过滤就再也分不出发发布记录。正解是把 `ProposalAuditEntry.entity`
放宽成 `"proposal" | "release"` 并注释理由：`entityId` 仍是 `changeSetId`，
所以按提案聚合不受影响，同时「这是发布记录」这件事在数据里留得住。

**坑五（2026-11-04）：`verify:apps` 的 20s 就绪超时在负载高的机器上假红**

补完数据目录锁后跑全量，`verify:apps` 稳定红 13 项（`appa/appb serve 就绪`、`fetch failed`）。
排查顺序值得记下来，因为**差点误判成自己刚写的锁**：

1. 单跑 `npm run verify:apps` → 47 项全绿；先 `rm -rf .modu/verify-apps` 再单跑 → 还是绿。
2. 关掉新代码 `MODU_DATA_LOCK=off npm run verify:all` → **同样 13 项红**。这一步排除了「锁导致」。
3. 量冷启动：全新项目 `serve` 到 `/health` 200 实测 **34s**，而启动器 `READY_TIMEOUT_MS` 是 **20s**。

根因：**冷启动要现建两个 PGlite 集群**（system + app），机器上同时开着 IDE / 容器 / 微信时
耗时远超 20s；而全量跑完前 30 多个门禁之后机器最忙，于是只有「在 verify:all 里」才必红。
已把缺省放宽到 60s 并支持 `MODU_APPS_READY_TIMEOUT_MS` 覆盖（真挂住的进程不会因为等更久而回话，
所以放宽不掩盖真故障）。**教训：门禁红在「刚改的那块」附近时，先做一次「关掉新代码还红不红」的对照**，
否则很容易去改本来正确的代码。

### B2 已交付（2026-11-05：设计器真实数据预览 + 新建页面）

| 交付 | 内容 | 门禁 |
|---|---|---|
| 真实数据预览 | preview.html 启动时只读 `GET /__modu/config`（端点：`?hub=/?server=/?project=` → 缺省 hub 注入的 `__MODU_SERVER_URL__`，多应用用 `__MODU_APP_ID__` 拼 app 前缀），水合 datasources/models/resources/specs/theme 子集，`registerAllProviderFactories` + `toRefineProviders` 渲染真实数据（proxy 只发 GET）；失败回退空 provider。不变式：不传 `runCommand`（命令在预览零副作用）、`isWritableDataSource=false`、不水合 iam/menus、无凭据不登录（chip 明示三种数据模式） | `verify:changeset` 预览静态断言 |
| 新建页面 | 页面树「新建页面」→ `#/design/+new`（`+` 不在 pageId 字符集，无碰撞）；空白草稿 = stack 根 + 契约默认 props；id 校验 + sidecar 查重（200 占用/404 可用）；提交 `kind:"page"` ChangeSet `beforeHash:null`；applier/promote 的 create 语义是既有能力，服务端零改动。**不联动菜单**（menus.json 整文件覆盖语义，挂菜单走 headless 通道） | `verify:changeset` 段 5/8 补 beforeHash:null 的 apply/rollback/promote 断言 |

口径登记：AGENTS.md v2.10、studio-cockpit.md §3.5。apply 侧仍不做 spec 校验（CORE_SERVER_SAFE
白名单禁止 server 引 zod/catalog），门禁在设计器 `validateSpec` + `modu check --project`。
