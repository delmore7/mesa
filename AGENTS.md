# AGENTS.md · MESA 平台纲领（内核）

> 本文件是仓库**唯一规范文档**（违反即否决级错误）。与本文冲突的需求，默认视为**需求本身需先讨论**，而不是先写代码。
>
> 它是**内核，不是手册**：一条定位 → 三条公理 → 十条铁律 → 边界；现状与历史只指路、不复制。
> - 文档总入口：`docs/README.md`；需求细节：`docs/requirements/`；部署/命令：`docs/deploy.md`。
> - 决策史（v2.x 口径、案例号、回滚方式）：`docs/archive/AGENTS-v1-2026-11.md`（本文件旧版全文，2026-11 归档）。
> - 判断任何改动先回答：**属于哪一层（平台 / 数据源 / 外部）？落在哪一端（server / workbench / Pro）？**

---

## 一、定位（道 · 一）

**MESA 是把「应用描述（IR）」编译成运行系统的低代码平台：自有骨架 + 数据源驱动 + 外部集成；headless 内核，界面是客户端。**

- **IR 即产品**：页面 / 模型 / 菜单 / 规则 / 流程 / 权限 / 插件 / 记忆都可序列化、可校验、可 diff、可回滚。
- **open-core**：`mesa`（核心库 + 基础发行版：内核 + workbench，Apache-2.0）← `mesa-pro`（商业下游：MCP / cockpit / 连接器 / license）。依赖单向 Pro → base contracts + CLI + runtime API 产物（构建期组合 `modu-api.mjs`，pro 不 import base 内部模块）；base 不含 Pro 代码 / 私钥。

---

## 二、三条公理（一、二、三）

**A1 单一写者。** 一切配置与事实的变更走唯一通道：`提案 → 校验（单文件 + 跨文件）→ diff → 应用 → 备份 + 审计 → 版本`。人、Agent、插件同此；内容等价不写盘；校验不过 fail-closed 拒绝。

**A2 单一底座。** 一切执行（页面 / 命令 / 流程 / 分析 / 智能体）共用一套权限 / 事务 / 审计 / 事件底座。副作用只走命令；权限判定只在服务端、与数据源无关。内置执行器不得自带底座；**外部执行器**（收编的 workflow）自治运行态，但必须经网关 / 回调交互、审计可回传、不发行身份、不做平台权限源。

**A3 三分事实，同库三段逻辑 schema。** 平台持有的事实只有三类（`sys` / `rt` / `app`），物理同库、按逻辑 schema 划分；**物理隔离的单位是应用 / 租户**，不用物理分库解决逻辑问题：

| 事实 | 逻辑 schema | 内容 | 写 | 迁移 / 备份 owner |
|---|---|---|---|---|
| 系统事实 | `sys` | 身份 / 组织 / 审计 / 配置注册 / 参数 / outbox | 单一写者（提案通道） | 平台迁移器 |
| 运行态事实 | `rt` | 流程实例 / 任务 / 定时 / 分析快照 / 记忆 | 执行器与命令管道 | 平台迁移器 |
| 业务事实 | `app` | 模型生成的业务表 | 命令管道 / 受控写 | 项目模型迁移器 |
| 接入数据源 | 外部 | 客户生产库 / 第三方 | 默认只读；写走白名单受控 | 数据源方 |

数据代理永不暴露 `sys` / `rt`；跨 schema 只读视图。**过渡**：现状为两个 dataDir（`.modu/.data/system` 骨架 / `.modu/.data/app` 业务）物理分离，是 B1 存储逻辑化的迁移起点；收敛目标为一个实例三段 schema，迁移期保留双读取路径一个版本（mesa-doc `architecture.md` §5 / §13-B1）。

---

## 三、十条铁律（公理的推论；编号 1–10 不重排，改动先改本文）

> 每条只写**当前状态**；历史口径与回滚见归档。

### 铁律 1 · 配置只存自有存储，绝不写数据源

判据：目标是数据源就一律不写。自有存储 = 服务端自有库：一个实例、`sys` / `rt` / `app` 三段逻辑 schema（B1 迁移前为 PGlite 两 dataDir：`system` 骨架 / `app` 业务，过渡形态，见 A3）；浏览器不再持有库。

### 铁律 2 · 接入数据源默认只读；写走受控通道

可写集合 `WRITABLE_DATA_SOURCE_KINDS = { mock, pglite, proxy }`；写必经服务端网关（白名单 → casbin → 资源 ACL → 字段策略 → 审计）；前端永不直连数据源写。读有克制（`VITE_PG_MAX_ROWS` 上限、大表计数 estimate）。只读由 provider / fetch / introspection 三层拦截 + 写门禁守护（`verify:provider`）。凭据只存引用（`authRef` / `*_FILE`），禁明文。

### 铁律 3 · 只读写门禁不得私放

`VITE_PG_ALLOW_WRITE` 缺省 false；禁止为调试 / 演示放开；要改先改本文再改开关。（实现约束；服务端写网关就绪后并入铁律 2。）

### 铁律 4 · 生成物可校验，走「校验 → diff → 应用」

页面 / 规则 / 菜单 / 数据源定义都是可序列化 spec，不是只有 UI 懂的状态；禁止「直接落库」式生成。校验 `modu check`（机器可读）；DSL 测试 `modu test`；产物永远停在提案、人工过目后应用。

### 铁律 5 · 内核 / 业务分离，按项目覆盖

内核不认识业务，不得 import 业务 feature；业务经物料 / 规则 / 动作注册。业务规则 base + override 按 id 合并、override 优先；规则是配置不是代码。

### 铁律 6 · 骨架独立，不混数据源

用户 / 角色 / 组织 / 权限 / 审计 / 规则建自有库，与接入数据源物理隔离。组织模型 `parent_id + path`；示例业务表（`region_org` 等）只能是演示数据源，不是 IAM 来源。

### 铁律 7 · 权限单一路线

casbin 管功能（RBAC + keyMatch2）；data_scope 管数据（五档 self / own_org / own_org_subtree / tenant / custom）；RLS 仅 tenant 兜底（默认关）。三约束：① 数据范围挂「角色 × 权限码」不写进 casbin；② 业务权限永不进 RLS；③ 判定与数据源无关（同一 filter builder 对 PG / REST / Mock 一致）。多租户 `tenant_id` 强制注入 🟡（目标，未成体系）。

### 铁律 8 · 外部系统集成优先，收编 / 内化为例外

BI / 工作流默认集成（界面 / 数据 / 事件），不重造；例外必须过判据（状态是平台事实、权限与平台同源、与 IR 深耦合、愿承担运行态成本）。

- **收编例外**（workflow vendored，已落地）：自治运行态、审计回传、不发身份、经网关 / 回调交互；不启用 = 零存在；BPMN 全语义不重造。
- **内化例外**（BI 切线，2026-11-29 拍板）：指标语义层 / 聚合查询 / 图表内化（B3）；OLAP / 自助 SQL / 大文件导出仍外接——不把 BI 做成自助 SQL 平台。

嵌入不破坏「页面不知道自己在哪」，`targetOrigin` 不用 `*`。

### 铁律 9 · 数据源可扩展，内核零改动

一种数据源 = 一个 kind = `buildProvider` / `introspect` / `test`；新增只改 adapter + 注册，不改内核。无元数据源支持人工 schema；浏览器不能直连的（PG / OPCUA / MQTT）一律经服务端网关。

### 铁律 10 · 应用侧唯一入口

应用侧只经「modu 二进制 + MCP」交互；改平台只能提案（`submit_requirement` → 提案 + 审计）。禁止第三条通道：直改平台文件 / 复制内联源码 / 绕过 MCP 写 `.modu/` / monkey-patch。

---

## 四、边界

**三层三端（改动落位的尺）**：L1 平台骨架 / L2 数据源生成 / L3 外部集成；端 = server（认证 · 权限 · 代理 · 生成 · 审计 · 集成）/ workbench（唯一 base 业务壳）/ Pro（cockpit · MCP · 商业）。cockpit 只读 + 提案、不新增写路径；workbench 不直连配置类 API。

**架构方向**（`check:boundaries` 守护，当前 0 违规）：`shell → features → core → ports → adapters`；内核不依赖数据源 SDK / 业务 feature；外部 SDK（含 casbin）不渗入 core。

**页面结构**（`verify:layout` 守护）：一页一目录、`index.tsx` 只编排（≤120 行）、无单文件多面板、页面文件 ≤400 行。详见 `docs/requirements/page-layout.md`。

---

## 五、给 agent 的纪律（公理 A1 / A2 的落地）

- 凭据只存引用名（`authRef` / `*_FILE`），禁明文；不确定是否算「写」→ 默认算写，先问。
- 需求变更**先改文档再改代码**。
- 平台侧改动可追溯：提交信息单行 `Claim: <id>`，`verify:trace` 守台账（`platform/claims.json`）。
- 新增页面声明归属端（workbench / cockpit / both）；禁止配置类页面进 workbench。
- **只读的窄例外**（认证 token 换取、AI 出网、MCP 侧边车、本地 hub）必须显式声明、只收紧不放松、各有实现与文档：`docs/requirements/ai-authoring.md`、`studio-cockpit.md`、`embedding.md`。

---

## 六、现状与门禁（指路，不复制）

- 部署形态 / 目录 / 端口 / 命令 / 启动器：`docs/README.md` · `docs/deploy.md`。
- 强制验证（verify:* 全表，改完跑全绿）：`package.json` scripts；全量入口 `verify:all`（含 `verify:migrate-pg` 数据搬运门禁）。
- 决策史（v2.x 口径、案例号、回滚方式）：`docs/archive/AGENTS-v1-2026-11.md`。

---

**为什么是纲领、不是可配置项**：误写客户生产库 = 生产事故；配置混进数据源 = 污染权限 / 迁移 / 租户隔离；骨架寄生业务库 = 换客户即废；业务逻辑写死页面 = 每接一个项目复制一套代码。因此这些是骨架，未来不要「优化」掉它。
