# 任务 M（主规划）：服务端成为唯一事实源 - scaffold 差异 / 单库 / 读写闭环 / 口令

> **状态（2026-11-03 修订）**：阶段时序已由 `N-cockpit-workbench-pg.md` 取代，本卡降为 **P1 / P2 的改动细节来源**。
> **P3 撤销**（workbench 原型已论证标准管理不做 spec 化，见 N 卡 §1.2）；**P4 收缩**为菜单/字典命令化，
> `sys.user.*` / `sys.role.*` 与 platform base、差分测试一并挂起（账号归 IAM）；P5 / P6 / P7 已并入 N 卡的 R1 / R2-A。
>
> 规划出处：用户 2026-11-03 的改造提案 + 本卡 §1 的逐条代码校验
> 前序：A–J 已交付（三期）；`L-spec-loop-mbel.md` 并入本卡 **P3.5**（不再单独排期）
> 泳道：主会话 + 后端；P1 可独立先做，P3 与 P5 可并行
> 一句话：**今天用户/角色/字典写在浏览器各自的 IndexedDB 里，服务端不知道有这些表。** 本任务把它收进服务端单库，并让 spec 与命令管道成为读写同一条路。

---

## 1. 对提案的校验结论（先纠正，再排期）

逐条对着 main `1f4860b` 核对，8 条主张里 5 条属实、2 条需修正、1 条实测否决。

| # | 提案主张 | 代码实况 | 结论 |
|---|---|---|---|
| 1 | `scaffold.ts:204` 把 `defaultSystemSpec()` 全量写进新项目 | 属实。`packages/core/src/workspace/scaffold.ts:204` 确为 `${JSON.stringify(defaultSystemSpec(), null, 2)}` | ✅ 属实 |
| 2 | 全量拷贝会压住 base 的后续修复 | 属实，且 `mergeSystemSpec` 已具备兜底语义：`system/spec.ts:343` 是 base ← project 的按 id 合并，缺字段取默认值。**正是全量拷贝让「缺字段」永不发生** | ✅ 属实，D5 方向正确 |
| 3 | `projectDb.ts` 需要加 DSN 分支 | 属实。`projectDb.ts` 全文只有 `PGlite.create`，无 DSN 路径；而 `store.ts:244` 已有 `pg.Pool` 分支。**今天开 `MODU_PG_DSN` = 骨架表进 PG、业务表仍在 PGlite**，两个库各自为政 | ✅ 属实 |
| 4 | 一进程多应用下「隔离清晰」需要一应用一库 | **需修正**。`apps.ts:154-166` 今天已经给每个应用分配独立 `dataDir`（`<data>/system` 与 `<data>/app`），多应用隔离在 PGlite 下**已经成立** | ⚠️ 理由③不成立 |
| 4b | （提案未提，但更硬）DSN 模式下的跨应用串号 | **真问题**。`MODU_PG_DSN` 是单值环境变量，多应用时全部落进同一个库；`modu_cmd_entity` 主键是 `(resource, id)`、**无 app 维度**（`store.ts:85-91`），`modu_audit_log` 同样无 app 列，而 resource 是裸表名（examples 里 `measurement`、trend 里 `modu_app.instrument`）→ 两个应用撞同名 resource 就是互相覆盖 | ❗必须补 |
| 5 | `dataProxy` 的 `schemas` 参数要扩展支持 `modu_sys` | **需修正**。`parseResource(resource, schemas?.[0] ?? "modu_app")`（`pgliteQuery.ts:38`）已支持 `schema.table` 显式前缀，写 `modu_sys.modu_sys_user` 今天就能解析。P3 缺的不是代理机制，是**表在服务端根本不存在** | ⚠️ 改动点要改写 |
| 6 | `SCHEMA_MIGRATIONS` 服务端化 | 属实。`SCHEMA_MIGRATIONS`（`system/schema.ts:20`）只被浏览器侧 `system/db.ts:121` 消费，服务端从不执行 | ✅ 属实 |
| 7 | D3 用 `$host.hashPassword(...)` 做宿主函数 + 前缀防撞 | **实测否决**，见 §1.1 | ❌ 机制不成立 |
| 8 | 口令换 argon2id，`fnv1a$` 前缀识别旧摘要 | **需修正**。服务端 `authStore.ts:10` 已经是 `scrypt$salt$hash` 且算法标记在头部；FNV 只活在浏览器侧 `security/password.ts`（被 `system/service.ts`、`system/seed.ts`、`iam/seed.ts` 使用），而 P4/P7 正好会让这条链路下线 | ⚠️ 工作量大幅缩水 |

### 1.1 D3 的实测结论（本机 0.3.7 内核真跑）

用仓库内 vendor wasm 直接求值（`bun` + `loadKernel`，Node 22 装不动该 wasm，需 Node 24 以上）：

| 表达式 | 内核返回 |
|---|---|
| `$host.hashPassword("x")` | `{"$error":"method call 'hashPassword' is not supported on data values (expr cut: Go-reflection methods)"}` |
| `host.hashPassword("x")` | 同上（同上语义，`a.b` 恒为成员访问） |
| `host_hashPassword("x")` | `{"$error":"Jexl Function host_hashPassword is not defined."}` |
| `upper("x")` | `"X"` |

词法层对得上：`mbel/lexer/lexer.mbt:243` 把 `$` 列为合法标识符起始字符，所以 `$host` 是**一个完整标识符**；但 `.` 不是标识符字符，`$host.hashPassword(...)` 因此被解析成「数据值上的方法调用」，而方法调用在 mbel 里属于被裁掉的能力（Go reflection 面）。

结论：

1. **点号命名空间不可能**，与 mbel 评审 `0002-review-2026-11-03.md` 的「永不做」一致，不要在这个方向上花 spike。
2. 单 token 名（`host_hashPassword`）语法合法，但 UDF 的 body 只能是 MBEL 表达式，**调不到宿主代码**；想让表达式调宿主，只能走 mbel 尚未提供的 import 通道（0002 的 M2，已判定「默认不追」）。
3. 所以宿主能力的正确落点是**槽步**，而槽步机制**已经现成**：`command.ts:50` 有 `registerLogicPlugin`、`:619` 有分发、`validate.ts:465` 已有 `PLUGIN_UNREGISTERED` 检查、`validate.ts:351` 已禁止 plugin 进 batch 每行。**不需要新增 `host:` 槽步形态**。

→ D3 改为「平台注册 plugin + 表达式侧保留名治理」，见 P4。

### 1.2 另一处必须写进计划的现状

服务端**完全没有 base 逻辑层**：`loadLogicBundle`（`logicService.ts:88`）只读 `.modu/rules.json` 等项目文件，`resolveLogic`（`logic/merge.ts:33`）的调用方只有 `verify-logic.ts` 与 `formal/pbt.ts`，**生产代码零调用**。同时 `system/service.ts`（21KB，含 last-admin / 受保护角色 / adminCode 兜底）是浏览器侧实现的，服务端不认识任何 `sys.*` 命令。

→ P4 的「接线」不是改既有接线，是**首次建立 base 层**。这是本任务最大的一块新代码，人日主要花在这里和差分测试上。

---

## 2. 修订后的依赖图

```
P1 scaffold 差异（独立，零新机制，最先做，可先合）
P2 单库 + 应用级库名（D1 定稿；含多应用启动断言）
  ├─→ P3 读闭环 ───────────┐
  ├─→ P3.5 数值纪律执法（原 L1–L4）─┼─→ P4 写闭环 → P6 存量迁移 → P7 收尾
  └─→ P5 认证与口令（缩减）────────┘
```

与提案的差异只有两处，但都影响安全：

- **P2 增加「多应用 + 裸 DSN 必须拒绝启动」的断言**。否则上真 PG 的第一天就是串号事故，且是静默的（两个应用共写一行 `modu_cmd_entity`）。
- **P5 前移到 P4 之前定稿**。P4 的 `sys.user.*` 命令要写 `password_hash`，摘要方案不先定，命令里的 persist 就得返工。

---

## 3. 阶段明细

### P1 - scaffold 只落差异（1.5 人日，独立）

**改动点**

1. `packages/core/src/workspace/scaffold.ts:204`：`defaultSystemSpec()` 全量 → `{"version": 1}`。与 `system/spec.ts:343` 的合并语义配对（缺字段取 base），这条链已经是通的。
2. `scaffold.ts:141-156` 的 README 模板同时改两处**已经说错的话**：`:150-151` 写的「数据存浏览器内的自有库（PGlite，库名 `modu-system-<id>`）」在 P2 之后失效；这句是**新建项目时写给用户看的**，属于最容易长期漂移的文案。
3. `modu-server/src/check.ts` 新增 `system.json` 分节（照 `check.ts:36-53` 的 `Section` 结构）：凡与 base 逐字段全等的条目给 warning「此文件含陈旧全量拷贝，平台对该字段的修复不会生效」。
4. `modu check --fix`：把全等条目剥离，文件收敛为纯差异。**只剥离逐字段全等的条目**，用户改过一个字段的条目原样保留。

**验收**

- 新建项目 `system.json` 少于 5 行。
- 回归探针（今天必然红）：改 `defaultSystemSpec()` 里某页的 `icon` → 用旧版全量拷贝的历史项目，经 `mergeSystemSpec` 后拿到新 `icon`。
- `npm run verify:check` 全绿；`--fix` 幂等（跑两次结果一致）。

**风险**：`check.ts` 是进二进制的交付态自检，新增分节要保证不引入 `@modu/core` 之外的浏览器依赖（现状已满足）。

---

### P2 - 真 PG 单库布局（7 人日，D1 修订版）

**目标**：一个应用 = 一个 database，内含 `modu_cmd_*` / `modu_sys_*` / `modu_app` 三组表，业务写与审计 outbox 同事务。

**改动点**

1. **应用级库名派生（新增，提案没有）**
   - 单应用：`MODU_PG_DSN` 直连，向后兼容。
   - 多应用：必须给 `MODU_PG_DSN_TEMPLATE`（形如 `postgres://u:p@h:5432/modu_{app}`）。**两者都缺时拒绝启动**并打印清楚原因。
   - 备选（不推荐）：`MODU_PG_DSN` + 自动建 `modu_<appId>` 库。要求进程有 createdb 权限，且 DSN 的库名会被隐式覆盖，排障时容易误连。
2. `modu-server/src/projectDb.ts`：`ProjectDb` 接口不变，新增 `pg.Pool` 实现（`query`/`exec`/`transaction`/`close` 四方法）。`openProjectDb` 的缓存 key 改为 `appId` 而非 dataDir（DSN 模式没有 dataDir）。
3. **消 MixedUnitOfWork**：DSN 模式下 cmd/sys/app 同库同连接，`projectDb.ts:37` 的 `asSqlDatabase` 双实例适配保留给 PGlite 开发模式。PGlite 模式是否也合并成一库，见 §5 决策 4。
4. **系统表服务端化**：`SCHEMA_MIGRATIONS` 进服务端 bootstrap，按 `modu_sys_meta.schema_version` 增量执行，每个版本一个事务。**只能追加**纪律照搬（`system/schema.ts:8` 已写明）。服务端执行器与浏览器 `system/db.ts:121` 共用同一份迁移数组，不得复制。
5. `backup.ts`：DSN 模式走 `pg_dump`/restore，PGlite 模式照旧。备份单位 = 一个应用库。
6. `metrics`：加 pool 使用率（`totalCount` / `idleCount` / `waitingCount`）。

**验收**

- `MODU_PG_DSN` 指向本地 PG 跑 `verify:server` 全绿；`MODU_APPS_FILE` 配两个应用 + 模板 DSN 时，两个应用各自独立的库，互不可见。
- **多应用 + 裸 DSN 启动必须失败**，错误文案点名缺哪个变量。
- **事务回归测试**（今天写不出来，本阶段必须补）：persist 中途失败 → 断言业务表、`modu_audit_log`、`modu_outbox` 三者同时回滚。
- `pg_dump` 备份能在空库 restore 后读到同样的行。

**风险**：Pool 连接上限 × 应用数叠加（`store.ts:245` 现在 `max: 10` 是硬编码，需可配）。慢查询互拖依赖已有 `timeoutMs`，要验证对 `pg.Pool` 同样生效。

---

### P3 - 读闭环（9 人日）

> ❌ **2026-11-03 撤销，不要执行。** `design/workbench-prototype/index.html` 的设计说明给出反证：
> 「展示层覆盖 75–95%，写入闭环 0%；强行低码化要新增 system 资源适配器、修订铁律 2/3、补 3 个物料（约 2–3 人周），收益不抵成本。
> 标准管理继续留在骨架代码。」三条理由（跨表不变式、`modu_sys_*` 不是 `modu_app.*`、权限链在 IAM）我已逐条对着
> `system/service.ts` 与 `pgliteQuery.ts:38` 复核，成立。
> 替代方案见 `N-cockpit-workbench-pg.md` 的 R2-A：五页留在骨架 React，只把数据源与写路径搬到服务端。
> 下文保留作为「为什么不做」的记录，不再作为任务。

**改动点**

1. 四个管理页（`packages/core/src/pages/system/{users,roles,dictionaries,menus}`，现为 4 个目录共 15 个 tsx）改为 PageSpec V2 + 数据资源指向 `modu_sys_*`。数据源声明沿用 `pglite` kind，资源写 `modu_sys.modu_sys_user` 这种显式前缀（`pgliteQuery.ts:44-46` 已支持），**dataProxy 的 schema 机制不需要改**。
2. 物料缺口：多选 select 字段类型；表单校验错误到字段的映射（写闭环复用）。`refineCatalog.ts` 是能力清单不是物料目录，别改错文件。
3. 菜单页读路径 + `resyncMenus` 触发点迁移。
4. 纪律：**spec 写不出的先不上**，宁可这页暂留硬编码，不为此给 spec 加一次性后门。

**验收**

- 四页零业务硬编码组件；`verify:provider` 断言管理页读经代理、零直连。
- studio preview（mock）与 workbench（服务端真库）同 spec 双跑一致。
- 权限码 → ACL → scope 链路在 `modu_sys_*` 上真生效（至少一条负例：无权限码读用户表 → 403）。

**注意**：登录页与「我的账号」不 spec 化，属于平台壳，走 P5。

---

### P3.5 - 数值纪律执法层（原 L1–L4，4.5 人日，P4 前置）

并入 `L-spec-loop-mbel.md` 的 L1–L4，此处只记与 P4 的接口：

- platform base 的 judge 规则里会出现金额比较与除法，**lint 不先落地，base 自己就不合规**。
- `validateLogic(bundle, { models })` 的 `models` 现在只是 id 集合（`logicService.ts:505`），拿不到列类型。base 规则要过 `DECIMAL_ACCUMULATION`，必须先扩 `ValidateLogicOptions` 加列类型通道，判据取 `models/types.ts` 的 `ModelColumnType`（`decimal` 已由任务 H 落地）。
- 保留名治理在这里做（`functions.ts` 加 `host_` 前缀与 base 函数名清单），P4 直接受益。

详细条目见 L 卡 L1–L4，不在此重复。

---

### P4 - 写闭环 + platform base（14 人日，本任务最大一块）

> ⚠️ **2026-11-03 收缩**：AGENTS v2.6 已定「授权统一到项目 IAM，系统骨架保留菜单与字典，旧 users/roles 表只读保留」，
> 因此第 1 条里的 `sys.user.*` / `sys.role.*` 那批命令**不需要建**（账号改走 IAM 写通道，见 N 卡 R2-A 的 A2）。
> 只剩菜单与字典的命令化（约 5 条），platform base 层与差分测试一并挂起。
> 第 4 条的 `unremovable`、第 5 条的 `omitWhen` 随之退出本期。D3 的 plugin 结论（§1.1 实测）仍然有效，但本轮用不上。
> 下文保留为完整设计记录，实际执行以 N 卡 R2-A 的 A2 / A3 为准。

**改动点**

1. **新建 `packages/core/src/system/logicBase.ts`**：从 `defaultSystemSpec` 派生 `sys.*` CommandSpec + judge 规则，逐条对应 `system/service.ts` 现状：
   - judge：`sys.last-admin`、`sys.self-demotion`、`sys.protected-role`（`service.ts:66-86` 的 `isAdmin` 与 `activeAdminCount` 是 oracle，含 adminCode 兜底的 subtlety）
   - validate：`sys.username-format`（`service.ts:101` 的正则）、`sys.dict-code-format`、`sys.unique-*`
   - judge：`sys.role-code-immutable`、`sys.dict-code-immutable`
   - 命令：`sys.user.create/update/delete`、`sys.role.*`、`sys.dict.*`、`sys.dict-item.*`、`sys.menu.resync`
   - sealed：`permission` / `idempotentBy` + 每条命令加 `decide`
   - **口令的写法（D3 修订版）**：`sys.user.update` 的 compute 插槽用 `{ plugin: "host.hashPassword", with: { password: "$in.password" }, into: "derived" }`。表达式里永不出现哈希调用。
2. **plugin 的三条纪律**
   - 服务端在 `CommandService.create` 里 `registerLogicPlugin` 注册 `host.hashPassword`（复用 `authStore.ts:10` 的 scrypt，见 P5 决策）。
   - `validate.ts` 里把「项目文件写了 `host.` 命名空间的 plugin」判 **error**，不是现成的 `PLUGIN_UNREGISTERED` warning。项目文件可以声明自己的 plugin，但不能指向平台命名空间。
   - `parseFunctionsFile` 拒 `host_` 前缀与 base 函数名（与 P3.5 同一份清单）。
3. **base 层接线（首次建立，见 §1.2）**：`loadLogicBundle` 增加 base 参数 → `resolveLogic(base, overrides)`，overrides 来自新文件 `.modu/logic/overrides.json`。项目自有 `rules.json` / `commands.json` 语义不变（仍是项目条目，不是覆盖）。
   - mismatches 进 `/health` 暴露。
   - `check.ts` 新增 overrides 分节：`SEALED_VIOLATION` / `OVERRIDE_TARGET_MISSING` / `UNREMOVABLE_VIOLATION` 全部顶到 `modu check`，非零退出。
4. **D2 unremovable**：`logic/merge.ts` 的 disable 分支（`:68-81`）在 `disabled.add(id)` 之前判断目标条目 `unremovable === true` → 记 `UNREMOVABLE_VIOLATION` 且**不移除**。注意它因此不进 `disabled` 集合，引用检查自然通过。
5. **D4 omitWhen**：`PersistStep` 的 update `values` 支持 `{ omitWhen: <MbelExpr> }`，求值真则该列不进 SET。**omit ≠ 置 NULL**，不受必填校验影响。若一次 update 的所有列都被 omit → 抛 `UPDATE_EMPTY_SET` 并整事务回滚，**不允许静默 no-op**（这是本改动最容易漏的坑，必须有断言）。
6. **前端**：表单提交走 `/api/cmd/:command`（`main.ts:1021` 路由已存在）；`UserFormModal` 等删除；`actor` / `currentUserId` 由服务端从 JWT 注入 ctx，不再信任前端传参。
7. **差分测试（安全网，投入不能省）**：`system/service.ts` **保留为 oracle 不删**，`scripts/verify-system.ts` 改造为双实现差分：同一随机操作序列打旧 service（浏览器语义）和新命令管道，拒绝行为 + 终态逐字段一致。PBT 复用 `scripts/formal/pbt.ts` 骨架（已有 `P3 resolveLogic` 性质）。
8. 审计兼容：旧 `AUDIT_ACTIONS` → 命令管道审计 action 的映射表，审计页兼容读两种。

**验收**

- 差分测试全绿，重点钉住两个 subtlety：adminCode 解析（`service.ts:60-71` 的「受保护角色 code 优先于默认 sys_admin」）、受保护角色兜底。
- `disable sys.last-admin` → UNREMOVABLE_VIOLATION；override 改 `permission` → SEALED_VIOLATION；项目函数冒名 `host_*` 或 base 函数名 → 校验报告拒绝。
- `modu_sys_user.password_hash` 全部是 P5 决定的摘要格式，无一条 `fnv1a$`。
- 表达式层没有任何 `hashPassword` 调用（静态断言：base 与项目逻辑里 grep 不到）。

**风险**：service 层的边角逻辑重写走样。成本主要在测试资产不在实现，预估实现 6 人日、测试 8 人日。

---

### P5 - 认证与口令硬化（3 人日，缩减版）

**改动点**

1. **口令摘要决策先定**（§5 决策 3）。服务端 `authStore.ts` 已是 `scrypt$salt$hash`（`node:crypto` 的 `scryptSync`），算法标记在头部、可平滑替换。**建议不动算法，只补一条**：`scryptSync` 当前用默认参数，补 `N/r/p` 显式常量并写进注释，避免 Node 升版改变默认值导致旧摘要验不过。
2. 浏览器侧 FNV（`security/password.ts`）**不做就地升级**，因为它随 P7 一起下线。P6 迁移时按 `fnv1a$` 前缀识别旧摘要，首次登录验证通过后用服务端 scrypt 重算并清 `must_reset`。种子 admin 首登强制改口令。
3. 登录页接 `jwtAuth.ts`（HS256 + OIDC 地基已完整，含 `MODU_AUTH_DISABLED` 逃生口与 ephemeral secret 提示），`loginGuard` 防爆破对 sys 用户生效。
4. 铁律 7 的 casbin 占位（`logicService.ts:4`）→ 接 IAM 后换 enforce，`sys.*` 权限码进 ACL。

**验收**

- `verify-system.ts:176` 的 `password_hash.startsWith("fnv1a$")` 断言改红后绿（天然探针，说明摘要路径确实换了）。
- 旧 FNV 库能登录一次并自动升级，第二次登录读到的已是 scrypt。
- 登录失败 5 次触发限流，文案不泄露「用户存在与否」。

---

### P6 - 存量数据迁移（4 人日）

- 浏览器 `idb://` → 服务端 PG：浏览器端用 PGlite 的 dump 能力导出 → `modu migrate-db <project>` 在服务端执行，逐应用一次性。
- 服务端文件版 PGlite 存量 → `pg_dump` / restore 直迁。
- 摘要转换在迁移里做（读 `fnv1a$` → 标记 `must_reset`，**不尝试反推口令**）。
- 迁移即冒烟：迁完跑读闭环四页 + 一次写命令（审计落库验证）。
- 新门禁 `verify:migration`（在 `tasks/` 下可写实名，进 `docs/` 前必须先落到 `package.json`）。

---

### P7 - 收尾（3 人日）

- 删浏览器 system DB 通道：`system/store.ts:186` 的 `idb://modu-system-${appId}` 与 `system/db.ts` 的浏览器路径、`CORE_SERVER_SAFE` 清理。
- `service.ts` oracle 在差分测试转 PBT 常驻后归档（**P4 差分全绿前不删**）。
- 文档：`AGENTS.md` 架构表、`business-logic.md`（omit / unremovable / base 接线三处决策）、`studio-scope.md`、`server-runtime.md` §4（D1 定稿）。
- `backup` / `metrics` 补 PG 模式覆盖。

---

## 4. 产能账

| 阶段 | 人日 | 前置 |
|---|---|---|
| P1 | 1.5 | 无 |
| P2 | 7 | D1 定稿 |
| P3 | 9 | P2 |
| P3.5 | 4.5 | 无（可与 P1 并行） |
| P4 | 14（实现 6 + 测试 8） | P2、P3、P3.5、D2–D4 |
| P5 | 3 | P2；与 P3 并行 |
| P6 | 4 | P4、P5 |
| P7 | 3 | P6 |
| **合计** | **约 46 人日** | 关键路径 P2 → P3 → P4 → P6 → P7 |

关键路径串行约 36 人日，P3.5 与 P5 可切出去并行。提案没给总量，这个数字第一次给出，任何新增需求先问它换掉上面哪一项。

---

## 5. 需要拍板（4 条）

**决策 1 - 多应用 DSN 规则**。建议：单应用用 `MODU_PG_DSN` 直连，多应用强制 `MODU_PG_DSN_TEMPLATE`（`{app}` 占位），两者都缺时拒绝启动。备选是自动建 `modu_<appId>` 库，但要 createdb 权限且隐式覆盖 DSN 库名。**如果你预期单机几十个应用**，模板方案仍然成立，只是库数量多，靠 ops 管理；若嫌库多，唯一替代是加 `app_id` 列改所有骨架表主键，那是另一个量级的改动。

**决策 2 - D3 改为 plugin**。`$host.` 已实测不可行（§1.1），宿主函数只能走槽步。这等于接受 mbel 的结论：**不变量不得依赖宿主调用**。请确认按此推进，不必再做 spike。

**决策 3 - 口令是否换 argon2id**。建议**不换**：服务端 scrypt 已满足内存硬化，换算法要引依赖或 wasm，收益接近零；真正要修的是参数显式化 + 浏览器 FNV 链路下线。若你有合规口径要求 argon2id（如等保某条），现在说，P4 的 persist 写法要一起改。

**决策 4 - PGlite 模式是否也合并成一库**。DSN 模式必然单库；PGlite 模式今天仍是 `system` + `app` 两个 dataDir。合并的收益是开发态也能测「审计与业务同事务」，代价是 PGlite 同 dataDir 不能开第二连接，得改成一实例多 schema 并调整 `openServerDb` / `openProjectDb` 的职责边界。建议**合并**，否则事务铁律只在生产成立、开发态永远测不出来。

---

## 6. 与既有任务卡的关系

| 卡 | 关系 |
|---|---|
| A–J | 已交付，本卡不改其状态与白名单。P3 复用 D/E 的 embed 与字段策略，P4 复用 F 的聚合口径 |
| H-decimal-type | `ModelColumnType` 已含 `decimal`，是 P3.5 数值 lint 的判据来源，不改它 |
| I-form-constraints | 表单约束已落 11 个可选键；P4 的 persist 校验走同一套，不新增物料 |
| L-spec-loop-mbel | **并入本卡 P3.5**；L6（host step）改为复用现成 `plugin`，不新增槽步形态 |

## 7. 守护命令（每阶段出口）

```
npm run typecheck
npm run verify:server        # P2（DSN 模式）、P3（读闭环）
npm run verify:system        # P4 差分（改造后）
npm run verify:logic         # P3.5（lint）、P4（unremovable/防遮蔽）
npm run verify:provider      # P3 只读
npm run verify:check         # P1（system.json 节）、P4（overrides 节）
npm run verify:backup        # P2（pg_dump）、P7
npm run check:boundaries
# P6 新增 verify:migration（落地前不得写进 docs/，verify-docs D2 会判漂移）
```

## 8. 全程不做

1. 不双写，不保留两套管理页的并行期之外的任何东西。
2. 不在浏览器 PGlite 上先建读闭环再返工。
3. 不静默处理 mismatches，所有 SEALED / UNREMOVABLE / 防遮蔽违规必须出现在 `modu check` 与 studio 警告条。
4. `service.ts` 在差分测试全绿前不删。
5. 不为宿主能力去碰 mbel import 通道，不为点号命名空间做 spike。
6. 不在表达式层调用宿主函数（哈希、时间、随机数一律走槽步）。
