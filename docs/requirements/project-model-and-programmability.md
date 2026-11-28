# 项目模型 DSL 与可编程边界：模型建表 + 路由/中间件/脚本

> 状态：🟡 已实现（B1–B3 于 2026-10-31 全量落地；verify:model 17 / verify:programmability 7 / verify:release 14 全绿）
> 纲领位置：铁律 1/6（自有库允许读写）· 铁律 2（写门禁语义将随 M1 修订）· 铁律 4（生成物可校验）· 铁律 9（新 kind 只加适配层）· 2.3 端划分
> 参照：YaoApp/yao 的 `*.mod.yao` 模型 DSL（DeepWiki 调研 2026-10-31）——**借「模型即 spec」，不借「代码内嵌 spec 文件树」**

---

## 0. 一句话

两个已拍板的新能力：

1. **项目模型 DSL（M1）**：业务数据建模 spec 化——声明模型 → 引擎在**项目自有库（PGlite）**自动建表迁移 → provider/内省/权限/页面全链路生成。
2. **可编程边界（M2）**：路由 / 中间件 / 脚本三条**命名注册制**代码口子——spec 只出现名字，实现在项目 feature 层注册，受既有管道约束。

## 1. 为什么

- **模型缺口**：业务表今天必须先在库里真实存在（接入数据源只读），项目无法从零长出「带自有数据的业务系统」；系统骨架有迁移、业务数据没有。Yao 验证了「模型 DSL → 建表 → 自动后台」闭环的工程可行性。
- **口子现状**：声明式步骤（slots/persist）覆盖约 90% 逻辑，剩下一段只能塞进物料或规则。与其各处打洞，不如开一个**正名的、受控的**脚本口子。
- **归属判定**：两者都是「modu 自有领域」的能力（铁律 1），不碰接入数据源；模型数据随项目走（判定标准 ①：数据随项目库）→ workbench 消费、studio 配置（2.3 硬规则 2 的 v2.4 口径）。

## 2. 需求一：项目模型 DSL（M1）

### 2.1 spec 形态（暂定）

- 文件：`.modu/models/<name>.model.json`（单模型一文件，与 `specs/` 单页一文件同惯例）
- 内容：`table/name/label` + `columns[]`（name/type/required/default/unique/enum/**label/ui**/note）+ `indexes[]` + `relations[]`（references → FK）+ `note`
- 类型系统：最小集 `string/text/integer/number/boolean/date/datetime/json/uuid` → PGlite(SQLite) 类型映射表**单一常量**（铁律 4：可校验、可 diff）

> **2026-11-02 落地对账**（本行原为「暂定」，现在以代码为准）：
> ① 类型清单多一个 **`decimal`** —— 共 10 个，唯一来源是
> [types.ts:17](../../packages/core/src/models/types.ts#L17) 的 `MODEL_COLUMN_TYPES`（校验器与 DDL 生成都读这一份，不是本文的列表）。
> ② `decimal` 的两个可选键 `precision`（1..1000）/ `scale`（0..precision）只在 `decimal` 上允许，
> 写在别的类型上直接判失败（[types.ts:245](../../packages/core/src/models/types.ts#L245)）；
> DDL 三态是 `numeric(18,2)` / `numeric(18,0)` / **`numeric`（不限制精度）**——省略不等于 0 位小数（[types.ts:125](../../packages/core/src/models/types.ts#L125)）。
> ③ `decimal` 的值**以字符串端到端**往返（[db.ts:254](../../packages/core/src/models/db.ts#L254)），中途不 `Number()`：
> 这是 roadmap §5.3「禁止前端算钱」的数据层前提。
> ④ `number → decimal` 判为**破坏性变更**，不出 DDL（§2.2「只增不减」的一条具体后果）：既有项目要换精度得新增列 + 显式迁移 + 旧列留墓碑。
> ⑤ 文件形态与本节「暂定」不同：实际是**单文件 `.modu/models.json`**（裸数组或 `{models:[...]}` 信封都收），`label` 实名 `title`；
>   关系 `[relations]` 的形态是 `{column, references:{model, column}}`，且**只允许指向同 schema**——它同时也是 embed 关系读的唯一来源（roadmap §4.2）。

> **N:M 关系（P1，2026-11-17 第一版）**：模型可声明
> `manyToMany: [{ name, through, fromColumn, toModel, toColumn }]`（如任务多负责人）。
> 迁移引擎在全部模型表之后建连接表：固定两列 `from_key` / `to_key`，类型分别跟随
> `fromColumn` / `toColumn`；复合主键 + 两端 FK（`on delete cascade`）+ 反向索引。
> 连接表会出现在内省目录（标 `writable:false`，因为它没有隐式 id，不适合通用 CRUD），命令 `persist` 仍可通过 `buildTableIndex` 写它（列名固定两列）；
> 读侧 `select=关系(列)` 已支持 N:M（服务端先读连接表，再按目标资源各自授权/裁剪）；页面可用 `DataSelect multiple` 取值，再用命令 `insertMany` 写连接表。`DataForm` 的 `type:"relation"` 已支持单选/多选；提交时用 `delete.where + insertMany` 同事务替换连接表，配方见 [authoring-recipes.md §IF-7](authoring-recipes.md)。
列可声明 `label` 与 `ui`（widget/placeholder/format/width）：模型 DSL 存储并暴露给内省/编排；页面物料尚未自动消费（v1 partial）。

> **表/字段说明进数据库（2026-11-20）**：`title + note`（表）与 `note`（字段，缺省回落 `label`）在迁移后
> 同步为 PG 注释（`COMMENT ON TABLE/COLUMN`，`obj_description/col_description` 可读回）：
> 幂等（与活库一致不重发）、改说明即覆盖、spec 没说明的列不写也不清空手工注释；
> 注释不算结构变更（不进迁移前备份、不占 `applied` 计数）。
> 内省元数据 `SchemaMeta.description` 与 DB 注释共用同一份文本（`modelTableDescription`），
> 实现是纯函数 `planModelComments` + 两侧执行器（core `syncModelComments` / server `applyModelComments`）。
> 手工在库里改注释会在下次迁移被 `models.json` 覆盖——注释的权威源是模型 spec。
列还可声明 `computed: { expr }`：服务端读时按行求值，不建物理列、写入被拒；不能按它过滤/排序（存储列/依赖重算未做）。

### 2.2 迁移引擎（只增不减）

- 版本记录：`modu_model_meta`（复用 `modu_sys_meta` 的版本化模式）
- **保守迁移**：自动执行 create table / add column / add index / add enum value；
  **drop/rename 列永不自动执行**——diff 面板列为「破坏性变更」，人工确认后生成显式迁移
- 走「校验 → diff → 应用」闸门（铁律 4）：studio 模型页先展示 DDL diff，人工应用

### 2.3 全链路生成

| 环节 | 方案 |
|---|---|
| 数据源 kind | 新增 `pglite`（项目自有库）。自有存储允许读写（铁律 1），三能力 `buildProvider/introspect/test` 齐备，`factories.ts` 注册，**内核零改动**（铁律 9） |
| introspect | 直接从模型 spec 合成 `SchemaMeta`（零查询）→ 数据源预览 / SchemaGraph / AI catalog 自动可用 |
| 权限 | 模型资源自动登记权限码（复用 `buildPermissionObjects` 通道） |
| UI | studio「数据源」页新增「项目模型」分区：模型列表 / 字段编辑 / 迁移 diff / 应用（归属端 studio） |
| 数据落位 | 与系统骨架同库（`idb://modu-system-<appId>`），业务表统一 `modu_app_*` 前缀 |

### 2.4 写门禁修订（M1 的第一步是改文档）

`WRITABLE_DATA_SOURCE_KINDS` 从 `{ mock }` 扩为 `{ mock, pglite }`：
`pglite` 是 **modu 自有库**，不是接入数据源——铁律 2 的「受控写」语义不变（仍走服务端/命令管道 + 审计 + 权限），
AGENTS.md 铁律 2 v2.3 段落将在 M1 动工时同步修订（先改文档再改代码）。

### 2.5 workbench 侧自动应用迁移（2026-10-31 补）

**问题**：`modu_app` 建表迁移只在 studio 的 MigrationDrawer 里执行，而项目库
（`idb://modu-system-<appId>`）是 IndexedDB、**按 origin 隔离**：studio（5188）、workbench
（5189 / hub 3300）是不同 origin、各自一份独立库。studio 里应用了迁移，业务用户打开 workbench
后他那份库里没有 `modu_app` 表 → provider CRUD 直接 `relation does not exist`。
这是「真实持久写入」在 workbench 侧的最后一公里断点。

**方案**：对齐 systemStore 的模式——bootstrap 里 workbench 面在 `modelStore.hydrate()` 之后，
若 `modelStore.list().length > 0` 则自动执行 `migrateProjectModels(modelStore.list())`
（不 await，避免 wasm 建库拖首屏；状态经 `modelsRuntimeStore` 暴露，页面可呈现「迁移中/失败」）。
迁移引擎本身「只增不减、drop/rename 永不自动执行」，幂等且安全，天然适合启动期自动跑；
studio 的 MigrationDrawer 保留——它同时承担**人工审阅 diff** 的职责（自动迁移只应用 safe 步骤，
与手动「应用迁移」走同一 `applyMigrationPlan`）。

**种子数据（seeds）**：项目可带 `.modu/seeds/<table>.json`，键须与模型列一致。两种形态：

- **对象数组（默认）**：只首次铺底。目标表为空时参数化 insert；表非空整表跳过，
  种子内容改了也不覆盖已有行（人工事实/客户数据的默认安全语义）。
- **`{ "refresh": true, "rows": [ ... ] }`**：参考表**显式声明**。表非空且种子内容指纹
  变化时才整表重灌（含清掉手插行）；只有「数据只来自种子、运行时从不写」的表才这样声明。

「可刷新」按**文件声明**判定，不按表名：旧实现里任何客户项目只要有一张叫
`snapshot` / `verdict` / `candidate` 的业务表，命中同名种子就会在启动期被 `delete` 后重灌——
这是模型迁移链路里唯一会删业务数据的地方，已删除该硬编码名单。旧项目升级时参考表会
退化为「只首次铺底」，启动日志给出升级提示，按提示改成对象形态即可恢复重灌。

**存量库迁移安全**（2026-11-20 补）：

- **预检先于执行**：枚举约束与唯一索引在存量脏数据上会直接失败。应用端先查
  「枚举外值 / 唯一索引重复值」，命中就把该步骤降级为 manual（不执行、不阻塞启动），
  由人清洗数据后重跑；不再出现「一条 DDL 失败 = serve 起不来」。
- **迁移前自动备份**：库非空且确实有结构变更时，先落一份
  `.modu/.backup/modu-before-migrate-*.modubak`（PGlite 用已打开句柄 dump，DSN 用
  `pg_dump`）。备份失败则**不执行本次结构变更**（服务继续用旧结构），可用
  `MODU_MIGRATE_BACKUP=off` 显式关闭。
- **大表锁写（DSN）**：真 PG 模式下索引走 `CREATE INDEX CONCURRENTLY`（不阻塞写），
  枚举约束走 `ADD CONSTRAINT ... NOT VALID` + 后续 `VALIDATE CONSTRAINT`（缩短
  ACCESS EXCLUSIVE 持有时间）；PGlite 单写者没有锁竞争，仍用单条原子语句。
- **枚举值集漂移**：读取器记录 `pg_get_constraintdef` 里的值集。`models.json` 改了
  `enumValues` 时 drop+add 新约束（仍先预检存量外值），不再出现「约束名已存在 → 新值
  永远写不进去」；只做到 NOT VALID 的约束会在下次启动补 VALIDATE。
- **既有表缺隐式 id**：只告警不自动补列（指向外部既有表时通常没有 id，按 id 的
  更新/删除会失败），需人工确认主键策略。
- 引擎仍然「只增不减、drop/rename/改类型永不自动执行」；`modu model migrate` 只跑 safe 步骤，
  **不是** SQL 执行器——破坏性变更需人工确认后自行执行（`modu migrate` 是 PageSpec 页面迁移，
  与模型 DDL 无关）。

**安全边界**：种子只在 pglite（modu 自有库）上执行；每行 insert 走 `$n` 参数绑定；
列名经模型 spec 白名单（`modelTableOf` 找不到即拒）；启动失败不阻塞页面（告警 + 状态暴露）。

### 2.6 数据文件直连（jsondir kind）——见 datasources.md

趋势报表类「本地 JSON 文件」场景的正解：新 kind `jsondir` 只读直连项目内 JSON 文件
（`reports/dashboard_*.json`），设计见 `docs/requirements/datasources.md` §3.5。

### 2.7 页面级乐观锁 `optimisticLock`（AGENTS.md v2.11 ⑤，2026-11 落地）

**问题**：workbench 业务页的页面级写（PageSpec `resource.update`、DataForm → GenericForm）
经代理 PATCH 按 id **盲写**——后写者静默覆盖前一位编辑者的成果。CAS 此前只在命令管道
（`persist.update` 的 `ifVersion`，见 enterprise-hardening.md §2），页面级写通道没有版本概念。

**DSL**：模型新增可选键 `optimisticLock?: boolean`（**按模型 opt-in**）：

- 只认真布尔。`"true"` / `1` 一律 `validateModelSpec` 拒收，`modu check` 随之非零退出——
  「写了个数以为开了锁、其实没开」是把并发保护静默换成假象，与 decimal 越界同罪。
- 声明后 `version` 成为**引擎管理列**（与隐式 `id` 同族，常量
  [types.ts:103](../../packages/core/src/models/types.ts#L103) `MODEL_VERSION_COLUMN`：
  `integer not null default 1`），spec 里再声明它判重复/撞名拒收；**未声明的模型逐字不变**
  （不加列、`version` 只是普通列名，零回归）。

**迁移（§2.2 纪律不放宽）**：建表把该列并进列定义（
[migrate.ts:120](../../packages/core/src/models/migrate.ts#L120)）；已有表后来才声明乐观锁 →
`add column "version" integer not null default 1`，存量行统一回填 1，属 **safe** 步骤
（[migrate.ts:208](../../packages/core/src/models/migrate.ts#L208)）；活表已有该列 → 幂等零步，
且不再误报「spec 已移除的列」。只增不减、drop/rename 永不自动——这条对本列同样成立。

**写侧语义**（详细裁决见 enterprise-hardening.md §2.3）：`spec/runtime.ts` 仅在模型声明乐观锁时
把**行自带的 version**（来自列表行/表单读到的行，绝不来自用户输入）作为 `meta.expectedVersion`
交给 DataProvider 上行 `?expected_version=`；服务端写网关不符 → `409 VERSION_CONFLICT`，
相符 → 更新并 `version = version + 1`（同一条 UPDATE 的原子性即「并发双写只有一方赢」）。
命令落业务表的路径（`businessTables.updateSql`）同样 bump，两条受控写通道不会互相把版本写旧。

**读侧可见性**：`modelSchemas()` **不**输出 `version` 列——它是引擎列，表单不该渲染它、
更不该让用户填它（[db.ts](../../packages/core/src/models/db.ts) 的 introspect 合成保持原样）。

## 3. 需求二：可编程边界（M2）

三条命名口子，全部沿用「spec 出现名字、feature 层注册、受控上下文」的既有模式
（`registerLogicPlugin` / `attachImpl` / `setIntegrationRunner` 的三个兄弟）：

| 口子 | 注册 | spec 引用 | 护栏 |
|---|---|---|---|
| **路由** | `registerProjectRoute(name, Component)` | 菜单自定义路由 / PageSpec `navigate` 指向 `script:<name>` | 组件有 props 契约；未声明的项目不进 workbench 产物 |
| **中间件** | `registerProjectMiddleware(name, fn)` | 受控客户端（`supabase/postgrest`）请求管道 | **只有观察权与拒绝权，无放行权**——三层只读拦截不可被任何中间件解除（铁律 2/3 优先于可编程性） |
| **脚本** | `registerProjectScript(name, fn)` | 命令插槽 `expr` 表达不了的纯函数逻辑、规则分支调用 | 纯函数、受控 `ScriptCtx`、无 DOM、无网络（网络只能走 `call` 集成步骤，超时 3000ms 上限不变） |
| **脚本项目库访问（M7，2026-11-23）** | 同脚本（`SlotHandlerCtx.db`） | `afterCommit` 插槽内的项目级派生/对账类逻辑（如「份额由流水合计」的派生表维护） | **仅 afterCommit 可用**（事务外自动提交，与 afterCommit 集成同语义，失败不回滚只落失败审计）；表白名单 `modu_app.*`（铁律 2 v2.5：业务表只在项目库）；单语句（禁 `;` 串接）；其它 schema 前缀（`pg_*`/`information_schema`/裸骨架表）一律拒绝；参数化占位符 |


- **validateSpec 扩展**：spec 引用了未注册的 route/script 名 → 校验错误（铁律 4：产物可校验）
- **代码住址**：项目 feature 目录（随项目工程走、随发布打包），**不进 spec 文件树**——这是与 Yao 的本质区别

## 4. 分期与验收

| 期 | 内容 | 验收 |
|---|---|---|
| M0 ✅ | 本需求文档 + 两处登记 | 已完成 |
| M1 ✅ | 模型 DSL + 迁移引擎 + `pglite` kind + studio 模型管理 UI + AGENTS.md 铁律 2 修订 | `verify:model` 17 项全绿（校验/diff 分类/真库建表/幂等/CRUD/未声明资源与列拒收/零网络） |
| M2 ✅ | 三条可编程边界（脚本直接复用命令插槽 SlotHandler 沙箱，零新运行时语义；`collectScriptRouteRefs` 收集未注册引用） | `verify:programmability` 7 项全绿（重复注册拒绝/脚本沙箱契约/中间件无放行权/spec 引用收集） |
| M3 ✅ | 发布链路：release 内联 models + 项目脚本随产物分发（dist/__modu/scripts/）；hub config 带 models + 只读脚本端点 `GET /__modu/scripts/<name>.js`；workbench 宿主动态加载 | `verify:release` 14 项全绿；`verify:hub` 15 项不回归 |
| M4 ✅（2026-10-31 补） | P0/P0b：Workspace 配置源补读 models + logic 四键；bootstrap 补 `logicStore.hydrate()`；workbench 启动期自动应用模型迁移 + 种子（§2.5） | `verify:workspace` 新增五键 round-trip 断言；`verify:model` 新增 runtime/seed 用例 |
| M5 ✅（2026-10-31 补） | P1a 种子文件（`.modu/seeds/`）+ studio「导入种子」入口（§2.5 种子段） | `verify:model` seed 契约（幂等/列白名单/参数化） |
| M6 ✅（2026-11 补） | §2.7 页面级乐观锁：DSL 键 + 引擎列 + 写网关 CAS + 错误码人话单源（enterprise-hardening.md §2.3） | `verify:model` V1/V2/V8（校验/规划加列/真库 bump/409/422/404/零回归）；`verify:binding` 9~10 段（上行 + 端到端并发双写只有一方赢且读回等于胜者）；`verify:check` 第 7 组（新键被认识、非法值非零） |

## 5. 明确不做

- ✂️ 不借 Yao 的「任意代码进 spec 文件树」——口子必须命名注册制（代码与 spec 分居，diff 的对象永远是 spec）
- ✂️ 不做 MySQL/SQLite 等外部 SQL 直连——维持 PostgREST 线路（铁律 9）
- ✂️ 模型 DSL 不引入 MBEL/命令管道之外的新运行时
- ✂️ 中间件不提供「改写请求体绕过拦截」的能力——只观察、只拒绝

---

## 6. 实现注记（与最初设计的差异，均已评审接受）

- **持久化形态**：模型声明落 `.modu/models.json` 单文件（与 datasources.json 同惯例），而非逐模型文件——ConfigSource/Workspace/Hub 三通道零特殊分支。
- **物理隔离用 schema 而非前缀**：业务表落项目库 `modu_app` schema（表名即模型 table），资源 id 形如 `modu_app.orders`——与系统骨架 `public.modu_sys_*` 天然分组，SchemaGraph/结构树各成一组。
- **隐式主键**：所有模型自动带 `id uuid primary key default gen_random_uuid()`，spec 不声明。
- **迁移规划器**：`models/migrate.ts` 纯函数（Node 可加载），建表按外键依赖拓扑排序、枚举/索引以活结构（information_schema + pg_constraint + pg_indexes）做幂等。
- **脚本桥接**：`registerProjectScript` 直接复用命令插槽的项目代码插件契约（SlotHandler），沙箱/事务拒绝/快照审计全部继承，零新运行时语义。
- **脚本加载两级**：feature 层注册（studio 开发态）→ hub/发布模式从只读端点动态加载 `.modu/scripts/<name>.js`（default 导出组件；文件名白名单，防穿越）。
- **外部 SQL 直连**：改判 roadmap C1（server 网关 + filter builder 第四 backend），不再是「明确不做」。
- **afterCommit 受控项目库（M7，2026-11-23）**：项目级「派生表/对账」类逻辑（典型：trend 的持仓重算——份额由流水合计）曾只能写成平台代码（logicService 审计钩子），是铁律 5 的活例违反。本项给 `SlotHandlerCtx` 增可选 `db`（roadmap P2 的受控形态提前）：**只在 afterCommit 插槽注入**（事务已提交，插件 SQL 为独立自动提交——与 afterCommit 集成调用同语义，失败不回滚、落失败审计可重试）；表白名单锁 `modu_app.*`、单语句、参数化。事务内插槽（pre/inTx）`db` 为 undefined（fail-closed）——插件写库不参与命令事务，避免破坏「一次命令一个事务」。首个消费者：trend 项目 `.modu/scripts/holdings-rebuild.js`（持仓重算出平台，`holdingsDerive.ts` 删除）。
