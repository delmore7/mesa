# P0 委派任务包（qoder / workbuddy / trae）

> 用途：把平台 P0 的三个独立缺口切成互不重叠的任务，各交给一个 GUI 子 agent 执行。
> 约束：每个 agent **只做自己那一包**；不改别的包的文件；不 commit；不跑全量 `verify:all`。

## 为什么这样切

| 包 | 负责 | 主要文件 | 规模 | 互相依赖 |
|---|---|---|---|---|
| A | outbox 投递挂载 | `modu-server/src/logicService.ts`、`runtime.ts`、`scripts/verify-runtime.ts` | ~150 行 | 无 |
| B | 调度 cron/时区/失败告警 | `modu-server/src/runtime.ts`、`scripts/verify-runtime.ts` | ~180 行 | 与 A 同文件不同区域，**A 先合入** |
| C | `/health` 可观测 + 登录限流 | `modu-server/src/main.ts`、`scripts/verify-server.ts` / 新增 `verify:ratelimit` | ~120 行 | 无 |

A 与 B 都改 `runtime.ts`，建议顺序：A 先、B 后；若并行，A 只加类与导出，B 只加调度器字段，冲突面控制在 import 段。

## 配额策略（不死薅）

- 每包**一轮**：给足上下文与验收命令，要求 agent 一次交付「diff + 门禁输出」；
- 不接受「先问再改」的多轮往返：任务包已写死文件范围与验收；
- 任一包失败：**不原样重试**，先由主会话定位（跑门禁看错误），再把「错误 + 精确修复点」作为第二轮唯一输入；
- 三个 agent 各一包，**不互相 review**（review 由主会话做，避免再烧配额）。

## 回收标准

每个 agent 必须返回：
1. `git diff --stat`；
2. 自己那包的门禁命令与输出（A/B：`npm run verify:runtime`；C：`npm run verify:server` + 新增门禁）；
3. 是否触碰了包外文件（必须为「否」）。

任一条不满足 → 视为未交付，由主会话接手补齐。

---

# 第二轮任务包（三期 6 周 · 关系读 / 聚合 / 表单约束）

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md)（提案 v2）
> **本期不含审批**：审批引擎是外部仓库 `~/workspace/workflow`，无集成计划，见规划 §7。
> 第一轮三包（A / B / C）**已落地**：outbox worker 与调度器已在 `logicService.ts` 装配，`/health` 与登录限流已在 `main.ts` + `rateLimitStore.ts`。

## 泳道与顺序（关键路径）

| 包 | 负责 | 周 | 主要文件 | 依赖 |
|---|---|---|---|---|
| D | 人1 服务端 | W1 | `pgliteQuery.ts`、`dataProxy.ts`、新增 `verify-embed.mjs` | 无 |
| E | 人2 前端 | W2 | `ValueCell.tsx`、`spec/runtime.ts`、`proxyProvider.ts` | D |
| F | 人1 服务端 | W3 | `pgliteQuery.ts`、`dataProxy.ts`、`postgrest/query.ts`、新增 `verify-agg.mjs` | D |
| H | 人1 服务端 | W4 | `models/types.ts`、`models/migrate.ts`、`projectDb.ts`、`verify-model.ts` | F |
| G | 人2 前端 | W5 | `materials/dataSource.tsx`、`materials/data.tsx`（表尾区）、`verify-agg.mjs` 追加 | F、H |
| I | 人2 前端 | W6 | `spec/contracts/data.ts`、`materials/data.tsx`（DataForm 区）、`verify-authoring.ts` | G |
| J | **主会话** | W6 末 | `verify-perf.mjs`、`perf-baseline.json`、`deployment.md`、`capabilities.json`、roadmap | D–I |

```
人1（服务端）： D ──▶ F ──▶ H ─────────▶ J
人2（前端）  ：     E ────────▶ G ──▶ I
                      ▲           ▲
                      └ D         └ F、H
```

关键路径是 `D → F → H → J`（服务端串行），前端 `E/G/I` 靠后跟。1 人情形 = 这条链拉长到约 6–7 周，**不要**用砍 J 来换进度。

## 同文件冲突处置（本轮比第一轮多）

本轮有 4 处同文件重叠，规则统一是**串行 + 只追加**，不靠约定并行：

| 文件 | 涉及包 | 规则 |
|---|---|---|
| `pgliteQuery.ts` + `dataProxy.ts` | D、F | 同泳道串行 D→F；F 只改 count/agg 分支，不碰 D 的 `OPERATORS` 与解析阶段 |
| `verify-embed.mjs` | D、E | E 只追加前端断言段，不重排 D 的两条安全断言 |
| `verify-agg.mjs` | F、G | G 只追加等价性语料段 |
| `materials/data.tsx` | G、I | G 只改表尾合计与统计区；I 只改 `DataForm` 字段渲染区；串行 G→I |

⚠️ **根 `package.json` 只允许 D 与 F 两个包改动**（各自注册自己的新门禁并串进 `verify:all`），其余包一律不碰。这是防止并行改 script 段造成冲突。

## 本轮特有约束

1. **安全断言先行**：D 的第 0 步要求先写出两条越权断言并跑红再实现，交付必须带红输出。这不是流程洁癖——embed 的两个旁路面（字段权限、数据范围）是本期唯一可能造出真漏洞的地方。
2. **三态不折叠**：E 里被拒的关联值必须显式渲染「无权限」，不得渲染成空串或「—」（纲领级口径）。
3. **能力 ≠ 允许留着旧路径**：F 提供聚合能力后，G **必须**删掉 `reduce` 客户端求和。只做 F 不做 G = 缺口原样存在，这是规划风险 R2。
4. **门禁实名纪律**：`verify-docs` 的 D2 会扫 `docs/**` 与 `platform/` 下除 `tasks/` 外的所有 md，把 `package.json` 里不存在的门禁名判成漂移。**任务卡可以说实名（本目录不扫），roadmap 只能说「待建 X 门禁」**，直到 J 在脚本落地后统一收口。
5. 沿用第一轮的配额策略与回收标准：每包一轮、不 commit、不跑 `verify:all`、不改包外文件、`git diff --stat` + 门禁输出 + 是否越界三件套交回主会话。

## 产能账（为什么要留 J）

D 8 + E 3 + F 5 + H 5 + G 6 + I 8 ≈ **35 人日**，两人 6 周 = 60 人日。多出的约 25 人日**已写死去处**：J 的容量实测（8）+ 三个场景页做成常驻回归资产（6）+ 缓冲（其余）。任何新增需求先问「它换掉的是这三项里的哪一项」。


## 第二轮交付状态（2026-11-02 主会话收口）

| 包 | 状态 | 门禁实名 | 备注 |
|---|---|---|---|
| D | ✅ | `verify:embed` | 两条越权断言先红后绿；四道 embed 闸门落地 |
| E | ✅ | `verify:embed`（追加段） | 被拒关联值显式标记，未折叠成空值 |
| F | ✅（服务端侧） | `verify:agg` | **偏差**：入站口径是查询控制键 `?count=`，不是 `Prefer` 头（`/api/data` 收不到请求头）；转发外部上游才换回标准 `Prefer` |
| G | ✅ | `verify:agg`（等价语料段） | 客户端 `reduce` 求和已删（前端三包里剩余 7 处 `.reduce(` 全是元数据计数——表数量、字典项数、测试调用数，没有一处对业务行求和）。口径覆盖三段：等价语料（§6）、经真实 serve 到 provider（§8）、界面文案（§9）。**唯一留给按需门禁的是真 chromium 端到端**——`verify:datastat:browser` 刻意不进 `verify:all`（见 AGENTS §七），所以「用户看到的数字」这层不是每次全量都跑 |
| H | ✅ | `verify:model` | **越界登记**：动过 `packages/core/src/models/db.ts`（类型往返必需），已如实记在交付说明 |
| I | ✅ | `verify:authoring` / `verify:check` | **偏差**：落地 **11** 个可选键（规划正文那张表本来就是 11 项，「8 个」是同文档口径不一致） |
| J | ✅ | `verify:perf`（第 6 节） | 容量口径写进 `deployment.md`；矩阵 40→43；roadmap §9.2 门禁实名收口 |

**J 收口时发现的两件「没人认领就等于没做」的事**（登记，不在 J 内顺手补）：

1. **F2（计划外缺口）**：`main.ts:834` 不透传 `content-range`、`proxyProvider.ts:185` 的 `total = rows.length` —— 服务端能算真实总数，
   传输层拿不到。修它只需两行，但必须补一条**端到端**断言（`verify:agg` 只在代理层测，正因此漏掉了 F2）。需用户批准越出 F 卡边界。
2. **规划 §9.6 文档清单 4 项未做**（`materials-gap-analysis.md` 的 `useMany` 翻案、`dsl-guide.md` 取数语法一节、
   `project-model-and-programmability.md` 类型集缺 `decimal`、`server-runtime.md`/`datasources.md` 读路径）——
   七张卡都没把它们列进白名单，于是谁都没改。与本轮门禁纪律同一条教训：**清单不落到某一张卡上，就会自然蒸发**。

---

# 第二轮追加交付（2026-11-02 主会话，用户批准「往下后」）

上面那两件事**都已做掉**，外加四项计划外延伸。它们不属于 D–J 任何一张卡的白名单，因此全部由主会话执行、逐条登记：

| 项 | 状态 | 落点 | 门禁 |
|---|---|---|---|
| F2 传输层 | ✅ | `main.ts:846` 写回 `content-range`（没问总数时不补）+ `main.ts:313` CORS `expose-headers` + `proxyProvider.ts:272` 读头取真实总数 | `verify:agg` H3/H4/H6/H8/H10（头）+ H9/H19（CORS）+ H11/H13（provider 拿真数），全部在**真实 `serve` 进程**里跑 |
| 键集分页（keyset） | ✅ | `pgliteQuery.ts` 游标编解码与 `CURSOR_MISMATCH`/`PAGING_CONFLICT`、`dataProxy.ts` 三态游标、`spec/types.ts` 的 `cursorFrom`/`cursorInto`、`runtime.ts` 链尾不重取 | `verify:agg` K2–K18（游标链完整性 + 非法游标处置 + 注入面）+ H14–H21（头的三态）+ H22–H25（页面运行时三态）；`verify:perf` 同深度对照 11.7ms ↔ 19.0ms |
| 容量补测 | ✅ | `verify-perf.mjs` §7 HTTP 层、读写混合、命令并发、多进程、长跑 RSS | 数字进 `deployment.md` §容量口径；RSS **不进毫秒台账**（只作断言） |
| 单写者假设 | ✅ 只写清边界，未解除 | `deployment.md` §单写者假设 + 外部编排接口口径 | 见 roadmap §8.1 行 ②；`runLock.ts` / `apps.ts` 未改 |
| trend 侧收益与迁移计划 | ✅ | 写在应用仓库 `/Users/dexter/workspace/trend/MODU.md` §10（四类迁移点 + 合并窗口影响表），roadmap §12 指向它 | trend 三条验收全绿（模型 31/31、9 specs 0 error、logic 5 块通过） |
| 文档收口（§9.6 那 4 项） | ✅ | `materials-gap-analysis.md`、`dsl-guide.md`、`project-model-and-programmability.md`、`server-runtime.md`、`datasources.md`、`platform-capability-matrix.md`、`capabilities.json` | `verify:docs`（D1–D4）+ `verify:positioning` |

**同文件冲突规则的实况修正**：G 卡的白名单写了 `materials/data.tsx`（表尾区），但 `DataTable` **从来没有表尾合计**，
所以 G 实际只改了 `dataSource.tsx` 的 `DataStat` 一处（`git diff` 只有一对 `reduce` 被删）。
能力矩阵与 roadmap §5.3 原文的「`DataStat`/`DataTable` 表尾合计」写法已在矩阵 §8 偏差表登记为**过度主张**。

## 第三轮欠账：三个 P1（2026-11-03 全部修完；分支落地后同日合入 main `9249818`，合并后全量门禁退出 0）

外部评审提出后逐条复现（探针当时在 `/tmp`，**收口动作 = 固化成门禁断言**，已完成）。
三条成立，但两条的失败形态与评审写的不一样，详见 roadmap §9.7：

| 卡 | 缺陷 | 状态 | 落点 | 门禁（先红后绿） |
|---|---|---|---|---|
| K1 | 聚合绕过字段策略：hidden 列的 `sum`/`max`/`min`/`count` 与分组值照样回传（实测 31.1 / 20 / 0.6 / 3 / east 11.1 west 20） | ✅ | `dataProxy.ts:754-761`：聚合按**源列**（分组列 + 每个聚合的列）逐个 `fieldPolicyFor`，hidden → 403 | `verify:agg` §2b ㉞–㊥（修复前实测 8 条里 5 条红）；㊤钉住「拒绝在计数之前」、㊥钉住有权限用户不受牵连 |
| K2 | `关系(*)` 回空对象（`*` 被归一成「没列」，出口又删掉主键）；混写 `rel(*,列)` 静默丢 `*` | ✅ | `dataProxy.ts` `EmbedHint` 三分（`{kind:"columns"}` / `{kind:"all"}`，:233）；`all` 走**不写 `select`** 的子读（:994），裁剪交给目标资源自己的字段策略出口；混写 400（:310） | `verify:embed` §2b ㉗–㉞（修复前 8 条里 6 条红）：`rel(*)` 的键集合 = 同一账号直接读那张表的键集合；hidden 列不借 `*` 回来；`*` 不绕过连接键策略与目标数据范围 |
| K3 | 指标卡对非项目库数据源发只有自有库认识的聚合语法 | ✅（取①：显式拒绝） | 服务端转发前 422（`dataProxy.ts:731`，判据复用解析器谓词 `hasAggregateFragment`，`pgliteQuery.ts:119-133`）+ 文案分流 `proxyProvider.ts:132-149`（`dataSource.tsx:245` 读取） | `verify:runtime` §4 四条（422、拒绝发生在转发前、普通投影透传、`department(name)` 不被误吞）+ `verify:agg` §9 H26–H28（文案口径，两种写法都带「不是 0」） |
| K4 | 白名单用 `in` 判 → 原型键混进来：`amount(toString)` 被当成合法函数拼进 SQL（实测文本里有 `select function toString() { [native code] }("amount")`）；`region=constructor.eq.east` 同理 | ✅ | `pgliteQuery.ts:90`（`isAggregateFn`）、`:671`（`parseOperator`）改 `Object.hasOwn`；认不出的算子**整串当等值值**（fail-closed，不 500） | `verify:agg` §3 ㊦–㊨：400 且错误里没有 `native code`；算子位 0 行不报错；两次探针后正常聚合仍出 2 组 |

K3 拒绝的是「代理替上游宣布聚合语法」，同时**顺带把旧账清了**：外部通道上 `select=列(函数)` 原样透传给上游、
由上游给看不懂的错误这件事（评审报告写成「静默显示 0」，实测是显式「取数失败」），现在变成一条说得出边界的 422。

**仍未实测、不主张已完成**（roadmap §9.7 同条登记）：真实 PostgREST 收到 `amount(sum)` 到底回什么错误形态；
以及新文案在浏览器里的实际渲染（门禁断言的是纯函数 `statFailureText` 的产出口径）。

**待用户拍板、未擅自做**：`where`/`order` 命中 hidden 列能否探测值（主干既有行为）。收紧它等于改所有既有页面的读语义，
K1 只修聚合面。

---

# 第四轮：服务端成为唯一事实源（M 卡，2026-11-03 立）

> 规划：[M-server-truth-plan.md](M-server-truth-plan.md)（含对提案的逐条代码校验）
> 起点事实：用户/角色/字典今天写在**各浏览器自己的 IndexedDB**（`system/store.ts:186` 的 `idb://modu-system-<appId>`），
> 服务端不认识 `modu_sys_*` 表，也没有任何 base 逻辑层（`resolveLogic` 生产零调用）。

| 阶段 | 内容 | 人日 | 前置 |
|---|---|---|---|
| P1 | scaffold 只落差异（`system.json` < 5 行）+ `modu check` 加 system.json 节 | 1.5 | 无 |
| P2 | 真 PG 单库 + **应用级库名派生**（多应用裸 DSN 拒绝启动） | 7 | 决策 1 |
| P3 | 读闭环：四个管理页 spec 化读 `modu_sys_*` | 9 | P2 |
| P3.5 | 数值纪律执法（原 L1–L4 并入） | 4.5 | 无 |
| P4 | 写闭环 + platform base（首次建立 base 层）+ 差分测试 | 14 | P2/P3/P3.5 |
| P5 | 认证与口令（缩减：服务端已 scrypt，不换 argon2） | 3 | P2 |
| P6 | 存量迁移（含 `fnv1a$` 摘要标记） | 4 | P4/P5 |
| P7 | 删浏览器 system 通道 + 文档收口 | 3 | P6 |

关键路径 P2 → P3 → P4 → P6 → P7 约 36 人日，合计约 46 人日。

**M 卡对提案的三处实质修正**（都已落到代码证据上）：

1. **D3 `$host.` 前缀不可行**。0.3.7 内核实测：`$host.hashPassword("x")` → `method call ... not supported on data values`。
   `$` 是合法标识符起始字符（`lexer.mbt:243`），`.` 不是，所以点号恒被解析成成员访问。宿主能力改走**现成 `plugin` 槽步**，不新增槽步形态。
2. **P2 的真风险不是事务便利，是 DSN 单值导致跨应用串号**。`modu_cmd_entity` 主键 `(resource, id)` 无 app 维度，
   resource 是裸表名（examples 用 `measurement`，trend 用 `modu_app.instrument`）。多应用 + 裸 DSN 必须拒绝启动。
3. **P5 工作量缩水**。服务端 `authStore.ts:10` 已是 `scrypt$salt$hash`，FNV 只活在浏览器链路且随 P7 下线。
   真正要修的是 scrypt 参数显式化 + 迁移期识别 `fnv1a$`，不是全量换算法。

**待拍板 4 条**见 M 卡 §5（DSN 规则 / D3 改 plugin / 是否换 argon2 / PGlite 是否也并库）。

---

# 第四轮修订：cockpit 与 workbench 落地 + 切真 PG（N 卡，2026-11-03）

> 规划：[N-cockpit-workbench-pg.md](N-cockpit-workbench-pg.md)。**取代 M 卡的阶段时序**，M 卡降为 P1/P2 细节来源。
> 触发：`design/studio-prototype`、`design/workbench-prototype` 两份原型定稿 + 用户口径「PGlite 有数据崩溃」。
> **进度（2026-11-03）**：**R0 / R1 / R2-A / R2-B / R3 全部交付**。要点：app 级 DSN、项目库 pg.Pool、
> 系统表进服务端、`pg_dump` 备份、pool 指标、`modu env create|list|promote`；IAM 写入闭环 + 端点 + 账号收敛 +
> 菜单字典服务端化 + 三源审计页 + 五页切端点 + 删浏览器 idb；`modu-cockpit` 只读六面 + ChangeSet 引擎 +
> 提案两端点 + sidecar 四道门；矩阵编辑、发布检查六项、`modu release note`。
> 门禁：`verify:changeset` 140 项（含真起 sidecar）、`verify:surfaces` 37 项（双壳互不包含）、
> 其余回归 48/44/54/31/45/49/89/20/15 项全绿，`check:boundaries` 0 违规。详见 N 卡 §8 执行记录。
> `R1-4 删浏览器 idb` 按执行期改判顺延到 R2-A 同批（服务端点不存在时先删会白屏）。

| 阶段 | 内容 | 人日 | 前置 | 状态 |
|---|---|---|---|---|
| R0 | 决策定稿（三条冲突）+ M-P1 scaffold 差异 | 2 | 无 | ✅ |
| R1 | 切 PG + **删浏览器 idb** + 系统表进服务端 + 环境隔离 | 10.5 | R0 | ✅ |
| R2-A | workbench 五页接服务端 + 账号收敛到 IAM | 12 | R1 | ✅ |
| R2-B | cockpit 只读 + ChangeSet 评审 + `--target`（**与 R1 并行**，纯文件面） | 16 | R0 | ✅ |
| R3 | 矩阵可编辑 + 发布检查 + `env promote` | 11 | R2-A、R2-B | ✅ |

合计 51.5 人日，两人并行墙钟约 36（R2-B 不是关键路径）。比 M 卡多出的 5.5 全是 UAT 环境模型。

**三条冲突已裁决（C1 已定：撤 spec 化）**

1. **M 卡 P3 撤销** —— **已定：撤**，影响分析见 N 卡 §2.1。workbench 原型自带反证：「展示层覆盖 75–95%，写入闭环 0%，
   强行低码化收益不抵成本，标准管理继续留在骨架代码。」五页留在骨架 React，只搬数据源与写路径。
2. **账号归 IAM**。`modu_sys_user/role` 只读保留（AGENTS v2.6），M 卡 P4 的 `sys.user.*` 那批命令不建，
   platform base 层与差分测试一起挂起。这是本轮最大减法。
3. **不做发布端点，但要做 UAT 环境**。二者不冲突：禁的是写配置的 API，要的是"改 → UAT 看 → 晋升"的路径。
   环境走派生目录（同目录双实例被 `apps.ts:52` 与 `scheduler.lock` 否决），晋升走 `modu env promote`。
   **拍板追加**：用户/角色写路径取"端点内复用 `iam set` 语义"，张力用作用域解（cockpit 不写配置、workbench 可写 IAM）。

**PGlite 崩溃的定位**：根因是多写者，三条路径都有证据 - `deployment.md:255` 已写「共享同一个 dataDir 只会换来损坏」、
`apps.ts:57` 的查重只在同一份清单内生效（跨进程/容器副本不拦）、浏览器 `idb://modu-system-<appId>`
多标签无互斥（全仓无 `BroadcastChannel` / `navigator.locks`）。所以切 PG **必须连带删浏览器库**，否则损坏面只是平移。

**收尾（2026-11-04）**：最后一块缺口已补——`serve` 启动时按数据目录取独占锁（`dataLock.ts`，
`<项目>/.modu/.data.lock`），同目录第二个实例**拒绝启动**而不是静默写坏库；陈旧判据是 pid 探活
（`kill -9` 后可立即接管，不白等 TTL）。同一条判据也用在 `modu restore` 上（serve 在跑就拒绝恢复）。
`verify:instance-lock` 57 → 84 项、`verify:backup` 29 → 34 项。

**挂起**：页面编排画布、规则句子层、模型→标准页生成器、发布端点（HTTP）与环境间数据同步、`systemLogicBase`/`unremovable`/`omitWhen`、
数值纪律 lint（随 L 卡独立推进）。
