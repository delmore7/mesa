# 零代码/少代码能力补全与平台产品化路线：从「按需求改内核」到「原语 + 可插拔组件 + 能力包」

> 状态：📋 提案（2026-11-17）· 读者：平台维护者 / 应用实施者 / agent
> 关联：[app-integration-boundary.md](app-integration-boundary.md)（铁律 10 提案通道）· [platform-feature-modules.md](platform-feature-modules.md)（feature 契约）· [project-extension-contract.md](project-extension-contract.md)（T1/T2/T3）· [platform-stability.md](platform-stability.md)（六契约面）· [business-logic.md](business-logic.md) · [project-model-and-programmability.md](project-model-and-programmability.md) · [platform-capability-matrix.md](platform-capability-matrix.md) · [`examples/pm`](../../examples/pm/README.md)（本方案的实证样本）
> 一句话：**零代码不是「平台不再写代码」，而是「应用需求不再触发平台源码改动」；少代码是它的兜底，不是它的替代。要做到这一点，必须把能力从「按需求加 feature」改成「补齐通用原语 + 可插拔组件 + 数据包组合 + 度量闭环」，并把改内核从默认动作变成最后一道有门槛的例外；最终产物是一个可安装、可升级、可扩展的平台产品，而不是一个需要平台工程师驻场的框架。**

---

## 0. 摘要

1. **PM 只是探针，不是目标**：它证明 DSL 能承载真实业务（6 个页面、5 张模型、13 条命令、2 条调度、34 个测试工件 / 156 个用例），也把当前边界画得很清楚。本方案要提取的是**平台侧通用原语**；换到 CRM、审批、资产、工单等业务域，必须仍能用同一套原语 + 包表达。只要换一个业务域就要改内核，那就不是平台能力，而是 PM 专用功能。
2. **PM 的 G1–G9 是原语缺口清单**：其中既有「日期格式化 / 可选列 / 空信号 / 读缓存」这类运行时词汇缺口，也有「多人指派 / 用户目录 / 成员制行权限 / 保存视图」这类**原语级**缺口。缺口本身不可怕，可怕的是每次都用「改内核」来补。
3. **一个关键判断**：PM 的 9 个缺口里，7 个左右是内核语义（函数/运行时/执行器），不是「配置没接好」。所以**能力包单独不会减少内核改动**；它减少的是内核改动被重复分发、重复配置的成本。零代码必须同时做「原语补全（C4）」与「数据包复用（C1）」。
4. **当前真正的机制问题是三层错位**：
   - **类型层闭死**：新增一种「名词」（看板、通知、打印、甘特）只能写进内核；项目侧没有声明新类型的通道。
   - **组合层缺失**：有物料、有命令、有页面，但没有「把一组模型 + 视图 + 命令 + 权限 + 种子 + 测试打成一个可复用包」的机制；每个应用都在重新拼。
   - **度量层缺失**：没有「一个需求到底落在配置 / 包 / 脚本 / 外部服务 / 内核」的台账，也没有「本次构建改了几行平台源码」的指标，于是「改源码」永远不会被系统性地质疑。
5. **目标架构**：`内核（解释器 + 不变量） → 元模型（类型/描述符） → 五个通用引擎（数据 / 视图 / 行为 / 权限 / 运维） → 能力包（数据包 / 绑定包） → 应用（项目目录 + 覆盖）`。**内核不认识业务；应用不写内核；新类型走「能力包」，新实例走「配置」。**
6. **落地顺序**：先止血与度量（P0），再补数据/查询原语（P1），再补视图/组合（P2），再补行为/自动化（P3），再做能力包与通用包（P4），最后做产品化封装（P5）与 AI 规划/治理（P6）。目标不是 100%，而是 **标准业务管理类应用 ≥85% 需求零源码、平台改内核次数 = 0；剩余部分用 C2/C3 的「少代码」兜底**。
7. **产品化目标**：运行时（hub/serve）+ 能力目录 + 数据包/绑定包 + CLI/MCP + 升级/回滚/观测，打包成可安装、可升级、可扩展的平台产品；验收是 clean-room 安装/升级/回滚与跨业务域复用，而不是一张功能清单。

---

## 1. 现象：PM 构建把能力边界画出来了

### 1.1 PM 已经证明了什么

`examples/pm` 不是截图或教程，而是一份能 `modu check`、能 `modu test`、能起 serve 真跑的配置：

| 维度 | 数量 | 说明 |
|---|---:|---|
| 页面 spec | 6 | 项目总览 / 项目台账 / 任务跟踪（列表 + 看板 + 甘特）/ 里程碑 / 客户档案 / 延期预警 |
| 模型 | 5 | 客户、项目、任务、里程碑、结项记录；含日期、枚举、业务键外键、乐观锁 |
| 命令 | 13 | 建档、立项、拆任务、改任务、进度、里程碑、结项、两条 batch 扫描 |
| 调度 | 2 | 每天 08:30 / 08:45 的延期扫描，专用调度身份，`runMissed` |
| 测试 | 34 文件 / 156 用例 | 规则 13 · 命令 14 · 页面 6 · 场景 1；覆盖率台账齐全 |
| 权限 | password 档 + 4 角色 / 5 用户 | `tenant` / `self` 两档数据范围、命令码缺省拒绝 |

这证明了两件事：**① 配置化业务系统是成立的；② 当前 DSL 的「表达力上限」已经能被一个真实 PM 应用触到。** 后者才是本方案的起点。

### 1.1b 第二业务域对照：审批（examples/approval，2026-11-18）

零代码能力的第二次实证：换到**审批域**（采购申请闭环），纪律更严——**只允许能力目录的 C0/C1 层原语**，外加 **pack.data 数据包**全链，失败点原样入账。
结果与一手材料见 [`examples/approval/README.md`](../../examples/approval/README.md)（对照矩阵、14 个缺口 G1–G14、走查证据；**零代码程度量化见 §9.6**）：

| 维度 | 数量 | 说明 |
|---|---:|---|
| 模型 | 2 | 采购申请（decimal 金额/file 附件/org_id 列/乐观锁）+ 采购登记（一单一登记唯一索引） |
| 审批定义 | 1 | 顺序条件链：主管（role + 24h SLA escalate）→ 财务（≥1000）→ 总经理（approver，≥5000）；onApprove/onReject 回调命令落账 |
| 命令 / 规则 | 7 / 7 | 六插槽 + 幂等键；金额比较全部 float() 显式换边（MBEL 混类型报错、字符串比较是字典序） |
| 页面 spec | 3 | 全部 C0 物料（DataTable/DataForm/Drawer/Upload/Descriptions）；无看板甘特 |
| 权限 | org 档 | self / own_org_subtree / tenant 三档并存；审批权走引擎成员判定，不进权限矩阵 |
| 测试 | 17 文件 / 68 用例 | rules 7 · commands 7 · pages 2 · scenario 1；零时钟依赖 |
| 数据包 | 25 文件 | validate/apply/lockfile/冲突拒绝/--force 备份全链；目标工程 check+test 全绿 |

对照结论：**审批域在 C0/C1 上能闭环**（check 6 块（修复后 7 块）+ 68/68 + hub/serve 真跑走查），但暴露 14 个新缺口
（`gap-20261118-approval-g1..g14`，全部 open）：审批回调以提交人身份执行（G1）、发起无业务闸门/去重（G2）、
条件吃自报 payload（G3）、回调不带 decidedBy（G4）、spec 无审批提交动作（G5）、包带不了 approvals.json（G6）、
orgIn 对无 org_id 列的表静默空集（G7）、幂等键缺位静默共享（G8）、规则 params 可被请求体替换（G9）、
菜单权限 fail-open（G10）、数据通道 `filter=` 静默无操作（G11）、行操作无状态可见性（G12）、
DSL 内存库不模拟 decimal 字符串化（G13）、PageHeader 顶层键静默丢（G14）。目录侧已在
logic.approval / pack.data / permission.scope5 / logic.command 四条能力上挂 gap 引用。

## 1.1c 十四缺口的修复（2026-11-18，同日闭环）

对照当天即修（先改本节与 AGENTS.md 铁律 2 v2.12，再改代码；逐条 gaps 回填 `delivered` + deliveredBy）：

| 缺口 | 修复 | 落点 |
|---|---|---|
| G1 | 审批回调命令只认引擎路径：被 approvals 引用的命令在非引擎入口（/api/cmd 等）一律 422 `APPROVAL_CALLBACK_SYSTEM_ONLY`，只有 outbox `approval.callback` 能执行 | `modu-server/src/logicService.ts`（回调命令集合 + invoke 护栏）+ AGENTS 铁律 2 v2.12② |
| G2 | `ApprovalDef.resourceStateWhen`（对资源行求值，非声明则不校验）+ 同 approval×resourceId 进行中实例去重 | `packages/core/src/logic/approvals.ts` + `modu-server/src/logicService.ts#submitApproval` |
| G3 | step.when 的 env 增加 `resource`（受控读的行快照）——条件分支改读真行 | 同上 |
| G4 | 回调 input 增加 `decidedBy`/`decidedAt`，业务表可落真章 | `logicService.ts#enqueueApprovalCallback` |
| G5 | spec 新增声明式 `approval.submit` 动作（definition/resourceId/payload），业务页一键「提交+发起」 | `packages/core/src/spec/runtime.ts` + renderer 桥 |
| G6 | 数据包 contributions 增加 `approvals` 键 | `scripts/modu-pack.mjs` |
| G7 | check 校验：角色对资源声明 own_org/own_org_subtree 而模型无 org_id 列 → 拒绝 | `modu-server/src/projectValidate.ts` |
| G8 | 幂等键引用缺位 → 运行时拒绝执行（`IDEMPOTENT_KEY_UNDEFINED`），不再静默共享缓存键 | `packages/core/src/logic/command.ts` |
| G9 | 规则 params 表值优先合并（body.params 只填表外键）——铁律 2 v2.12① | `modu-server/src/main.ts#cmdPost/replayPost` |
| G10 | 项目模式菜单过滤接 iamStore.can（rbacStore fail-open 不再兜底菜单可见性） | `packages/core/src/app/shell/menu.ts` |
| G11 | `filter=` 从保留无操作键改为 400 报错（提示 `列=eq.值` 语法） | `modu-server/src/dataProxy.ts` |
| G12 | DataTable rowAction 支持 `when`（按行求值 MBEL） | `packages/core/src/spec/materials/data.tsx` |
| G13 | DSL 内存库按模型 decimal(precision/scale) 字符串化（读路径同构真库） | `packages/core/src/dsltest/runner.ts` |
| G14 | validateSpec 对「像 props 的顶层键」给警告 | `packages/core/src/spec/apply.ts`（元素遍历处） |

验收面：approval 案例 check/test/pack 重跑全绿 + verify:runtime（审批段扩展 G1–G4 负例）+ verify:check（G7 负例）+
verify:logic（G8 负例）+ verify:pack（G6）+ verify:gate-params（G9）+ verify:shell（G10）+ verify:provider（G11 回归）+
verify:authoring（G12/G14 契约）+ 浏览器复验（G10/G12 可见）。

### 1.2 PM 暴露的九个缺口

`examples/pm/README.md` §4 的 G1–G9 是最有价值的一手材料。按「缺什么」重新分类：

| 编号 | 现象 | 缺的类别 | 今天的绕行 | 平台已改？ |
|---|---|---|---|---|
| G1 | 调度/页面 input 是静态 JSON，MBEL 没有 `epoch-ns → YYYY-MM-DD` 的反向格式化 | **词汇/函数** | 日期全部显式传参；演示种子写死锚点 | 否 |
| G2 | 甘特 reschedule 没有落库通道（需要反向格式化 + 写回） | **词汇 + 视图原语** | 甘特 `readonly: true`；只做只读视图 | 显示部分已改，落库未通 |
| G3 | `DataForm` 的 `select.options` 是静态清单，不能动态取数 | **视图原语** | 写死四家客户；动态下拉改用 `DataSelect`（表单外） | 否 |
| G4 | 看板拖拽后卡片不回流（自取数物料没有声明式刷新） | **运行时语义** | 提示「重进页面刷新」 | 否 |
| G5 | batch 没有「批头计算、全批共享」的形态 | **行为原语** | 每行重算，接受小浪费 | 否 |
| G6 | `persist` 直写可选字段为 `undefined` 时整条命令拒绝 | **行为原语** | compute 槽先兜底成 nil | 否 |
| G7 | v2 自取数组件对空信号不跳取，会拉全表 | **运行时语义** | 用 `when` 整块不渲染 | 否 |
| G8 | 写后重取命中 30 秒查询缓存，表现为「成功但表格不动」 | **运行时语义** | 所有写后重取手写 `refresh: true` | 否 |
| G9 | 燃尽图依赖 `completed_at`，绕过命令改库的 done 任务没有完成时间 | **数据原语** | 种子补列；导入数据自行补 | 否 |

**这九个缺口里，7 个左右是内核语义（函数/运行时/执行器），不是「配置没接好」。** 这个判断很重要：它说明**能力包本身不会减少内核改动**——能力包减少的是「内核改动被重复分发、重复配置」的成本。真正的零代码来自两头：**C4 原语补全**（让新需求落在通用类型上）与 **C1 数据包复用**（让同一类需求不再每个应用重拼）。只做其中一头，都会回到「每来一个需求改一次内核」。

PM 走查还直接驱动了三处**内核源码修改**：`resource.list` 的 `group` 参数下发、甘特时间轴/进度分段、新增 `Burndown` 物料。也就是说：**即使一份「配置化」应用，也会在边界处把平台源码拉进来。**

### 1.3 更深的证据：内核里已经出现应用词汇

这是当前机制最该警惕的信号。`packages/core/src/spec/expr.ts` 里注册了一批 `$computed` 纯函数，其中几个是**为单个应用加的**：

| 函数 | 谁在用 | 为什么进内核 | 证据 |
|---|---|---|---|
| `splitColumns` | `examples/lab-compliance` | 把「点位 \| 项目 \| 频次 \| 限值」这种一行文本摊成表格列 | `packages/core/src/spec/expr.ts`；`examples/lab-compliance/README.md` 明确写着「新增 `$computed splitColumns`」 |
| `attachmentUrl` | `examples/lab-compliance` | 把附件 id 拼成可打开 URL（端口是环境事实，不能写进页面） | 同上；`cert-list.json` / `permit-detail.json` 使用 |
| `countFilled` | `~/workspace/trend` | 数「这个字段真的有值」的行数（78 行里只有 21 行有温度） | `trend-params.json` / `trend-trace.json` / `trend-buy.json` 使用 |
| `numberSample` / `seqFormat` | lab-compliance | 号码模板预览与结构化录入 | `examples/lab-compliance`（`seq-rule-list.json` / `commands.json`） |

单看每个函数都「很小、很合理」，但它们暴露的是结构问题：**内核没有「项目级纯函数注册表」或「字段/视图级计算原语」，所以每个应用的小计算都只能往 `expr.ts` 里塞。** 这比「多写一个 feature」更危险：它让内核逐渐认识业务词汇，违反铁律 5 的初衷。

同样的模式也出现在视图层：`Kanban`、`Gantt`、`MapChart`、`Burndown` 都是为了具体页面新增的物料实现；`notify` 只有一条 toast 动作，真正的通知域只存在于 `examples/notify` 这个配置示例里，`features/builtin.ts` 把 `notify` / `print` 列为 `KNOWN_FEATURES` 却没有注册——**声明的能力和实际交付的能力是两回事**。

### 1.4 机制性证据：七个错位

| 维度 | 现状 | 后果 |
|---|---|---|
| **类型** | 物料 = 契约 + React 实现；feature = 闭合 union；kind = 静态注册表 | 新增「名词」必须改内核；项目无法声明新类型 |
| **声明** | `FeatureContributions` 声明了菜单/路由/命令/权限/表/物料/页面，但没有聚合消费点；`logic/merge.ts` 已实现 base/vertical/project 合并与 sealed 校验，但运行时只把 `.modu/rules.json` 当单层 base 读；`extensions.json` 文档写过目录版（2026-11-20 L160 落为 `.modu/extensions/<scope>/*.json`），旧单文件从未存在 | 「已声明」被误当成「已交付」；能力包如果只再声明一层、不接物化/运行时路径，会重演同一失败 |
| **组合** | 有单体物料、有命令、有页面 spec；没有「能力包 / 解决方案包」 | 每个应用重新拼装；PM 6 个页面写了 4,032 行 spec，重复结构多 |
| **数据** | 10 种标量列；外键只有单列 `relations`；无多对多、无计算列、无查询 DSL | 多人指派、成员制权限、汇总/进度、跨表报表都只能绕 |
| **行为** | 命令六插槽很强；无自动化触发器、无审批原语、无批量写、无行变更历史 | 边缘需求落到脚本/调度/手写 SQL，或改内核 |
| **作者** | MCP 能写页面/菜单/数据源/逻辑/模型/种子 | 没有「能力发现 + 规划」；agent 撞墙后只能 `submit_requirement` 或改源码 |
| **度量** | 有能力矩阵（存在性），没有需求覆盖矩阵；有提案，没有缺口台账 | 「改内核」不被计量，也不会被系统性收敛 |

### 1.5 根因（六条）

1. **类型层闭死**：新增一种能力类型 = 改内核。物料目录是「组件词表」，不是「可组合的视图类型系统」。
2. **组合层缺失**：没有数据包/解决方案包，能力无法复用；每个 feature 都是一次性垂直实现。
3. **数据/查询原语不足**：字段类型、关系基数、计算列、查询代数不够，逼着应用用 batch/调度/脚本模拟。
4. **行为原语不足**：没有自动化、审批、批量写、变更历史；复杂流程只能外挂或写代码。
5. **作者链路只到 spec**：MCP 能「写」，不能「规划/解释/推荐」；缺少机器可读的能力目录与 gap 反馈。
6. **没有度量与治理**：没有「本次构建改了几行平台源码」的指标，没有「新能力必须通用」的硬门槛。

还有一个贯穿性模式：**平台很擅长「声明」，但不擅长「消费」**。`FeatureContributions` 有七类贡献点，但没有任何代码把它们聚合成能力图谱；`logic/merge.ts` 有完整的四算子合并与 `sealed` 校验，但 `logicFiles.ts` 只读单层 `.modu/rules.json`，`resolveLogic` 的调用点只在测试脚本里；`extensions.json` 在交付计划里写成 M0 已完成，但单文件版本从未存在（L160 改为目录清单 `.modu/extensions/<scope>/*.json`，已实现）。**能力包的设计必须从这里吸取教训：pack 不是再写一份 manifest，而是要有真实的物化路径、锁文件、校验门禁和消费点；否则只是把「声明」换了个名字。**

### 1.6 对现有方案的评估（哪些对、哪些不够）

| 现有方案 | 判断 | 理由 |
|---|---|---|
| `platform-feature-modules.md`（F0 feature 注册表） | **方向对，层级不够** | 它解决「能力可开关、写错报错」，但 feature 仍是编译进二进制的垂直实现；不是数据包 |
| `project-extension-contract.md`（T1/T2/T3） | **回答「代码放哪」，不回答「如何少写代码」** | T1 脚本仍是代码；T2 外部服务仍是另一个进程；T3 内核仍是每次新类型的默认去处 |
| `platform-capability-matrix.md` | **测「有没有」，不测「能不能表达」** | 45 条主张全绿，PM 仍然有 9 个缺口；需要一张「需求覆盖矩阵」 |
| `materials-gap-analysis.md`（69 个物料） | **词表很全，但不是组合语言** | 多一个物料只多一个用例；缺的是「视图类型 + 字段元数据 + 配方」 |
| `platform-stability.md`（六契约面） | **必要但不充分** | 契约稳定让升级不破坏应用，但不产生新能力；要先有可组合的能力，稳定才有意义 |
| `app-integration-boundary.md`（提案通道） | **对，但反馈太慢** | 提案是自由文本，没有分类/频次/代价；平台只能被动接单 |

**本方案不否定这些工作，而是给它们补上缺失的中间层：类型层（descriptor）、组合层（pack）、度量层（gap ledger + KPI）。**

---

## 2. 目标：什么叫「零代码」

### 2.1 定义

> **零代码 = 满足一个应用需求时，不需要修改 modu 的平台源码（`packages/`、`modu-server/`、`modu-workbench/`、`modu-cockpit/`、`scripts/`）。**

不是「平台永远不写代码」。平台必须继续演进，但演进应发生在**通用原语**上，而不是**某个应用的某个页面**上。

### 2.2 五级交付阶梯

| 级别 | 名称 | 应用侧要做什么 | 是否改平台源码 | 目标占比（标准业务管理类） |
|---|---|---|---|---|
| **C0** | 配置 | 写 `.modu/*.json`（模型/页面/命令/规则/权限/菜单） | 否 | 50–60% |
| **C1** | 数据包 | 启用/配置一个已存在的解决方案包（只含配置，无代码） | 否 | 20–30% |
| **C2** | 项目脚本 | 写 `.modu/scripts/<name>.js`（算法/特殊转换，进程内） | 否（但不是零代码） | ≤10% |
| **C3** | 外部服务 | 部署一个 HTTP 适配器 / Embed 页面（协议/专业 UI） | 否（但不是零代码） | ≤5% |
| **C4** | 平台能力包 | 平台新增一个**通用**原语（descriptor + 实现 + 测试 + 文档） | 是，但可复用 | 平台侧工作 |
| **C5** | 内核 | 改事务/权限/表达式/写通道等不变量 | 是，极少数 | ≈0（按应用计） |

**C4 与 C5 的区别**：C4 是「新增一种通用能力类型」，必须满足「至少两个应用需要」且「有 schema、有 renderer/handler、有测试、有文档」；C5 是「修改内核不变量」，只在 C4 也表达不了时发生。

### 2.3 指标（必须进 CI/看板）

| 指标 | 定义 | 目标 |
|---|---|---|
| **ZCR**（Zero-Code Ratio） | `(C0 + C1) / 全部需求` | ≥85%，成熟后 ≥90%（PM 只是样本） |
| **KCR**（Kernel Change Rate） | 归因到某个应用的平台源码改动数 / 应用数 | **0**（连续两个季度） |
| **GCR**（Generalization Closure Rate） | 由**通用件**关闭的缺口 / 全部缺口；**broad** = C4 新原语 + C0/C1 加固，**strict** 子项 = 仅 C4 层（两级都报，阈值只对 broad） | ≥70%（broad） |
| **PTR**（Pack Reuse Rate） | 使用至少一个共享包的应用 / 全部应用 | ≥50% |
| **EIR**（Extension Incidence Rate） | `(C2 + C3) / 全部需求` | ≤10–15% |
| **TTFA**（Time To First App） | 从空目录到可登录业务页 | 持续下降（基线后定） |

> 这些指标不是 KPI 表演：它们直接决定「下一个需求该不该改内核」。任何 C5 级改动都必须解释「为什么不能做成 C4」。

### 2.4 诚实边界

- **100% 零代码不可达，也不该追求**：新交互、新协议、新算法总会有。目标是让它们落在 C2/C3（有边界、可审计），而不是 C5（污染内核）。
- **平台仍然要写代码**：C4 是平台的主战场。区别是 C4 的产出必须能被所有应用复用。
- **不冻结 DSL**：稳定的是「类型 + 语义 + 契约面」，不是「永不新增字段」。版本协商与弃用机制仍然必要。

### 2.5 平台产品化目标：零代码优先，少代码兜底

PM 只是第一个探针。真正的目标是：**modu 成为一个可打包、可分发、可升级、可扩展的平台产品**，而不是一个「每个项目都要平台工程师驻场改源码」的框架。

**产品化后的三层交付：**

| 层 | 内容 | 对客户/实施的意义 |
|---|---|---|
| **运行时** | `hub`（静态壳 + 只读配置）+ `serve`（命令/数据/调度/集成）+ 项目库 | 装二进制就能起站，单机/容器/多应用均可 |
| **能力层** | 能力目录 + 数据包 + 绑定包 + 项目覆盖 | 同一套运行时，按行业/场景装包，不换内核 |
| **交付层** | CLI + MCP + 作者工具链 + 升级/回滚 + 备份/审计 + 版本协商 | 实施人员/agent 可独立交付、升级、排障 |

**平台通用性的三条判定（任何新能力都先过这三问）：**

1. **去业务名**：把「任务/项目/客户」换成「订单/合同/设备」，原语是否仍然成立？
2. **可配置**：能否用 schema + 示例 + 测试描述，而不是靠一段只对这个页面有效的代码？
3. **可复用**：是否至少有两个业务域/两个项目需要？只有一个应用需要时，优先 C1/C2/C3，不急着 C4。

三问有一个答不上来，就说明它是垂直功能，不应进内核；它可以留在数据包/项目脚本/外部服务里。

**零代码优先，少代码兜底**：
- C0/C1 是默认路径；C2/C3 是**有预算的例外**（EIR ≤10–15%），必须登记理由、边界、测试、替换计划。
- C2 只做算法/转换，不做 CRUD/UI/权限；C3 只做协议适配、专业 UI、复杂流程，不做「平台缺的普通页面」。
- 不追求「一行代码都没有」，追求「不需要平台工程师为一个应用改内核」。

| 模式 | 载体 | 典型场景 | 治理 |
|---|---|---|---|
| **零代码** | C0 配置 / C1 数据包 | 标准业务管理页、CRUD、状态流、报表、通知、打印 | 默认路径；`check/test/validate` 全绿 |
| **少代码** | C2 项目脚本 / C3 外部服务 | 特殊算法、协议适配、专业 UI、复杂流程 | 有预算（EIR ≤10–15%）、登记理由/边界/测试/替换计划；不进内核 |
| **不允许** | C5 按应用改内核 | 「这个客户特殊，改一下平台源码」 | 只能走 gap 台账 + C4 通用化，不接受一应用一分支 |

**产品化验收（不是功能验收）：**

- 干净机器上：装二进制 → `modu new` → 启用数据包 → 起 `hub/serve` → 登录可用；全程不碰源码。
- 升级：换二进制 + `modu pack upgrade`（📋 规划中）+ `modu env promote`，金丝雀 `check/test` 全绿、页面 diff 为零。
- 回滚：包/配置/数据三层都能回滚；回滚后应用可启动、可登录、数据不丢。
- 卸载：停用包不删数据、不破坏其他包；删除应用只删目录，不影响平台。
- 可观测：`/health`、`/metrics`、审计、包 lockfile、版本矩阵都可查。
- 可支持：每个能力有 catalog 条目、示例、已知边界、迁移说明；不靠口口相传。

---

## 3. 架构层面：内核 + 元模型 + 可插拔引擎/组件 + 能力包 + 应用

### 3.1 目标分层

```
┌───────────────────────────────────────────────────────────────────────┐
│ 应用（项目目录）                                                       │
│   .modu/{models,views,pages,commands,rules,machines,automations,...}   │
│   .modu/packs/<id>/            启用的数据包 + 项目覆盖                  │
├───────────────────────────────────────────────────────────────────────┤
│ 能力包层（Pack）                                                       │
│   数据包：只含 spec / 种子 / 模板 / 测试 / 文档（无代码）               │
│   绑定包：通用原语的实现 + descriptor + 测试（随二进制发版）            │
├───────────────────────────────────────────────────────────────────────┤
│ 通用引擎层（Engine）                                                   │
│   DataEngine · ViewEngine · LogicEngine · AccessEngine · OpsEngine      │
│   只认 descriptor / spec，不认识业务名词                                │
├───────────────────────────────────────────────────────────────────────┤
│ 元模型层（Meta-model）                                                 │
│   类型注册表：字段类型 / 视图类型 / 动作类型 / 逻辑类型 / 策略类型      │
│   每个类型 = 描述符（schema + 语义 + 权限 + 示例 + 测试 + 版本）        │
├───────────────────────────────────────────────────────────────────────┤
│ 内核（Kernel）                                                         │
│   事务/UoW · 表达式（MBEL） · 事件/outbox · 权限判定 · 存储/迁移 ·      │
│   页面渲染器 · 审计 · 配置加载/校验                                     │
│   不认识任何业务名词；不 import 任何应用/包代码                         │
└───────────────────────────────────────────────────────────────────────┘
```

### 3.2 五个通用引擎（职责边界）

| 引擎 | 负责 | 典型 descriptor | 不负责 |
|---|---|---|---|
| **DataEngine** | 模型、字段、关系、计算列、迁移、种子、查询编译 | 字段类型、关系基数、计算表达式、查询算子 | 页面布局、业务流程 |
| **ViewEngine** | 视图类型、字段渲染、布局、配方、动作绑定、刷新 | `table/list/detail/form/board/calendar/gantt/timeline/tree/map/dashboard/wizard` | 数据写入（走命令/写网关） |
| **LogicEngine** | 表达式、规则、命令插槽、状态机、自动化、调度、集成 | 规则类型、步骤类型、触发器类型、审批步骤 | 任意代码执行（T1 除外） |
| **AccessEngine** | 角色、权限码、数据范围、字段策略、记录 ACL、分享 | `role` / `scope` / `fieldPolicy` / `recordAcl` / `share` | 认证协议（JWT/OIDC 在内核边界） |
| **OpsEngine** | 附件、通知、模板、打印、导入导出、i18n、主题、审计、备份 | 存储驱动、渠道、模板、词典、主题 token | 业务语义（模板内容由包/应用提供） |

**关键点**：引擎是「解释器 + 注册表」，不是「每个功能一个 if」。新增一个视图类型 = 注册一个 ViewEngine 的 descriptor + 通用 renderer；新增一个字段类型 = 注册 DataEngine 的 descriptor + 通用控件；新增一个通知渠道 = 注册 OpsEngine 的 channel adapter。**应用不注册类型，应用只使用类型。**

### 3.3 类型完备性：先闭上「常见业务」的口子

零代码不是无限能力，而是**在一个足够完整的类型集合内自由组合**。PM 类应用需要的类型集合如下（★ = 当前缺或不足）：

| 家族 | 目标类型 | 当前状态 |
|---|---|---|
| 数据 | string/text/integer/number/decimal/boolean/date/datetime/json/uuid | ✅ 已有 |
| 数据 | enum + 字典引用 | ✅ 基本有；字典引用需补 |
| 数据 | relation 1:1 / 1:N / **N:M** | ⚠️ 只有单列 FK；N:M 缺 |
| 数据 | **computed / formula** | ⚠️ 无字段级；只能 batch 写回或页面算 |
| 数据 | **rollup**（count/sum/avg over relation） | ⚠️ 无 |
| 数据 | file/attachment、image、geo、money | ⚠️ 附件靠列+物料；geo/money 靠约定 |
| 数据 | user/org 引用（IAM 目录作为资源） | ⚠️ IAM 不在数据资源目录里 |
| 数据 | soft delete、created_by/updated_by、history | ⚠️ 无系统列/无变更历史 |
| 视图 | table / list / detail / form | ✅ 有 |
| 视图 | **board / calendar / gantt / timeline / tree / map / dashboard / wizard / master-detail** | ⚠️ 部分有（board/gantt/map 是专用物料，calendar/tree/wizard 缺） |
| 动作 | read / create / update / delete / transition / invoke / navigate | ✅ 有 |
| 动作 | **assign / notify / print / export / import / bulk** | ⚠️ 部分有；bulk/assign 缺 |
| 逻辑 | expression / rule / command / machine / batch / schedule / integration | ✅ 有 |
| 逻辑 | **automation（record/schedule/webhook 触发器）** | ⚠️ 缺；只能靠 hooks + schedules 拼 |
| 逻辑 | **approval（有限步审批）** | ⚠️ 缺；外部 workflow 未接 |
| 权限 | role / permission / scope / fieldPolicy | ✅ 有；scope 五档太窄 |
| 权限 | **relation scope（成员制）/ record ACL / share** | ⚠️ 缺 |
| 运维 | attachment / notification / template / print / i18n / theme / audit / backup | ⚠️ 部分有；notification/i18n 不成体系 |

**判定规则**：
- 新需求如果只是上表中的一个**值**（如新增一个 enum 选项、一个视图配置）→ C0。
- 如果只是上表中的**组合**（如“列表 + 详情抽屉 + 命令”）→ C0/C1。
- 如果需要一个**新类型**（如“甘特视图”“审批步骤”“成员制 scope”）→ C4；必须证明 ≥2 个应用需要，并补齐 descriptor、renderer/handler、测试、文档。
- 只有修改**内核不变量**（事务边界、权限判定、表达式语义、写通道）→ C5。

### 3.4 与铁律的兼容

| 铁律 | 本方案如何遵守 |
|---|---|
| 1 配置只存自有存储 | 所有 pack/spec/偏好/历史都进 `.modu/` 或项目库；不写数据源 |
| 2 接入数据源默认只读 | 新写动词一律走命令管道/代理写网关；read restraint 保持 |
| 3 写开关不私放 | 不新增绕过开关的路径 |
| 4 生成物可校验 | 所有 spec/descriptor 都有 schema、`modu check`、`modu test`、diff |
| 5 业务逻辑与内核分离 | 引擎不认识业务；业务在 pack/spec；内核只认 descriptor |
| 6 骨架独立 | IAM/项目库边界不变 |
| 7 权限单一路线 | 新 scope/fieldPolicy 仍编译为同一套 filter builder，PG/REST/Mock 等价 |
| 8 外部系统只集成 | 复杂 BPM/BI 仍走 T2/C3；平台只做有限审批原语 |
| 9 数据源可扩展 | 新 kind 仍只加 adapter；query DSL 对不支持的上游在转发前拒绝 |
| 10 应用侧只提案 | 应用侧只能配置/装包/写脚本；不能改平台；C4 由平台交付 |

---

## 4. DSL 层面：一个元模型，六类 spec，统一引用与表达式

### 4.1 设计原则

1. **闭合词汇，开放组合**：类型是平台定义的有限集合；组合是无限的。不要为每个功能造一门新 DSL。
2. **声明式效果，非任意代码**：spec 里只有数据、引用、表达式、动作；没有 `eval`、没有 SQL、没有 CSS。
3. **静态可分析**：所有引用可解析、所有表达式可检查、所有动作可枚举；这是 AI 生成与 CI 校验的前提。
4. **有界执行**：命令不循环/不并行；自动化不递归；查询不无界；审批不做 BPMN。
5. **单一事实源**：类型 schema 生成校验、文档、MCP 工具描述、AI prompt、示例；不手抄第二份。
6. **一切可版本化**：每份 spec 有 `version`；每个类型有 `since/deprecated`；每个项目有 `minPlatform`。

### 4.2 统一信封与引用

所有 spec 共享一个信封（具体字段可按 kind 扩展）：

```jsonc
{
  "kind": "model | view | page | command | rule | machine | automation | policy | pack | theme | i18n",
  "version": 3,
  "id": "task",
  "meta": { "title": "任务", "description": "…", "tags": ["pm"] },
  "extends": ["pack:pm.core#model:task"],
  "sealed": ["kind", "id"],
  "dependsOn": ["model:project", "policy:project.member"]
}
```

统一引用语法（校验期解析，禁止手写表名）：

```
model:task
field:task.status
view:task.board
command:task.create
rule:task.late-flag
machine:task.flow
policy:project.member
pack:pm.core
template:task.overdue
```

统一表达式：继续用 MBEL，禁止 JS/SQL。**补充**：
- 日期/时间函数：`format_date(ns, tz)`、`parse_date(text, tz)`、`date_add`、`date_diff`；
- 执行器盖章根：`$actor` / `$org` / **`$today`**（调度/请求注入，可复现）；
- 项目函数（UDF）：继续用 `.modu/logic/functions.json`，但**页面 `$computed` 也允许引用 UDF**，不再把应用函数塞进内核；
- 纯函数注册表分两层：**平台内置**（通用）与**项目 UDF**（项目级），校验器知道两层的可用集合。

### 4.3 数据 DSL（DataEngine）

目标：把「业务表 + 字段语义 + 关系 + 计算 + UI 元数据」放在一处，页面不再重复字段标签/选项/格式。

```jsonc
{
  "kind": "model", "version": 3, "id": "task",
  "title": "任务",
  "fields": {
    "title":      { "type": "string", "required": true, "label": "标题", "ui": { "width": 240 } },
    "status":     { "type": "enum", "values": ["todo", "doing", "done"], "default": "todo",
                    "label": "状态", "ui": { "widget": "status" } },
    "project":    { "type": "relation", "to": "model:project", "cardinality": "many-to-one",
                    "labelField": "name", "required": true },
    "assignees":  { "type": "relation", "to": "model:user", "cardinality": "many-to-many",
                    "through": "task_assignee", "labelField": "name" },
    "progress":   { "type": "computed", "expr": "sum(done_children) / len(children) * 100",
                    "store": "virtual", "deps": ["children"], "label": "进度" },
    "due_date":   { "type": "date", "label": "截止日" },
    "attachments":{ "type": "file", "multiple": true, "label": "附件" }
  },
  "indexes": [{ "columns": ["project", "status"] }],
  "history": true
}
```

关键点：
- **关系基数**是一等公民；N:M 走 `through` 链接表，迁移引擎生成。
- **computed** 分 `virtual`（读时算，单行/关系投影）与 `stored`（写时算，参与排序/过滤；由写网关在依赖变更时重算）。两者都必须可校验、可 diff。
- **字段 UI 元数据**（label/widget/options/format/help）进模型，页面只覆盖差异。
- **history** 是模型级 opt-in；写网关记录 before/after/actor/traceId，字段策略裁剪。

### 4.4 查询 DSL（DataEngine）

目标：把「命名视图 / 手写 SQL / 拉全表再算」变成可校验的查询 AST。

```jsonc
{
  "kind": "query", "version": 3, "id": "project.stats",
  "from": "model:task",
  "join": [
    { "model": "model:project", "on": { "project.id": "task.project_id" }, "as": "project" }
  ],
  "where": [
    { "field": "task.status", "op": "neq", "value": "done" },
    { "field": "task.due_date", "op": "lte", "value": "$today" }
  ],
  "groupBy": ["project.id"],
  "select": {
    "project_name": "project.name",
    "open_tasks": "count()",
    "estimate": "sum(task.estimate)"
  },
  "orderBy": [{ "field": "open_tasks", "order": "desc" }],
  "limit": 100
}
```

约束：
- 算子从**同一白名单**取（`eq/neq/gt/gte/lt/lte/in/contains/startsWith/isNull`），页面/服务端/外部适配器共用。
- 查询 AST 在**编译前**做权限与字段策略裁剪：hidden 列不能出现在 `select/where/order/group`；行范围下推为 WHERE。
- 本机项目库编译成 SQL；外部 HTTP 上游只转发它支持的子集，不支持的在**转发前**拒绝（与现有聚合口径一致）。
- 不做子查询/窗口函数/任意 join 图；需要复杂报表时用 C3 外部 BI（铁律 8）。

### 4.5 视图 DSL（ViewEngine）

目标：把「页面 = 一堆 state/action 手工拼装」提升为「页面 = 视图类型 + 字段 + 动作 + 配方」；保留底层 PageSpec 作为逃生口。

```jsonc
{
  "kind": "view", "version": 3, "id": "task.board",
  "model": "model:task",
  "type": "board",
  "groupBy": "status",
  "fields": ["title", "assignees", "due_date"],
  "card": { "title": "title", "subtitle": "assignees", "badges": ["due_date"] },
  "actions": ["command:task.create", "command:task.progress"],
  "filter": { "project": { "$signal": "projectId" } },
  "refreshOn": ["/result", "/saveDone"]
}
```

视图类型（第一版目标）：
`table` `list` `detail` `form` `board` `calendar` `gantt` `timeline` `tree` `map` `dashboard` `wizard` `master-detail` `settings`。

每种视图类型只实现一次通用 renderer；字段渲染由**字段类型 + ui 元数据 + 列渲染词表**决定（tag/link/date/number/progress/currency/avatar/…）。新增「客户卡片」不再新增物料，只写视图配置；新增「一种全新视图」才走 C4。

**页面配方（recipes）**：把常见装配固化成模板，减少 PM 那 4,000 行 spec 的重复：

| 配方 | 组成 | 典型 |
|---|---|---|
| `list-detail` | 列表 + 详情抽屉 + 编辑表单 + 写后刷新 | 客户/项目台账 |
| `master-detail` | 主表 + 子表（tabs） | 项目 → 任务/里程碑 |
| `dashboard` | 指标卡 + 图表 + 筛选器 | 项目总览 |
| `wizard` | 分步表单 + 校验 + 提交 | 立项/ onboarding |
| `settings` | 分组表单 + 保存 | 系统设置 |
| `board` / `calendar` / `gantt` | 视图 + 拖拽/改期 + 命令 | 任务跟踪 |

配方是**数据**（可版本化、可 diff），不是代码；项目可以覆盖/禁用。

### 4.6 行为 DSL（LogicEngine）

保留现有命令六插槽与状态机（这是 modu 最强的部分），补三类原语：

**① 自动化（automation）**：

```jsonc
{
  "kind": "automation", "version": 3, "id": "task.overdue-reminder",
  "on": { "type": "schedule", "cron": "0 9 * * *", "timeZone": "Asia/Shanghai" },
  "when": "task.due_date < $today && task.status != 'done'",
  "do": [
    { "action": "notify", "to": "task.assignees", "template": "task.overdue" },
    { "action": "update", "model": "model:task", "id": "task.id", "values": { "late": true } }
  ],
  "idempotentBy": ["task.id", "$today"]
}
```

约束：触发器只允许 `record.created/updated/deleted`、`schedule`、`webhook`、`manual`；动作只允许命令/受控写/通知/集成/打印；不递归、不循环、不并行；执行落 outbox + 审计 + 重试/死信。

**② 审批（approval，有限步）**：

```jsonc
{
  "kind": "approval", "version": 3, "id": "project.close.approval",
  "model": "model:project",
  "steps": [
    { "id": "manager", "approver": { "role": "role:manager" }, "mode": "any" },
    { "id": "finance", "approver": { "expr": "project.budget > 100000 ? role:finance : role:manager" },
      "mode": "any", "when": "project.type == 'delivery'" }
  ],
  "onApprove": "command:project.close",
  "onReject": "command:project.reopen"
}
```

只做**顺序/并行、任一人/全部人、条件步骤、转交/加签（可选）**；不做 BPMN 图、不做任意回退、不做跨系统编排。复杂流程走 C3 外部 workflow（铁律 8）。

**③ 批量/批头**：

```jsonc
{
  "kind": "command", "version": 3, "id": "task.scan",
  "batch": {
    "from": "model:task",
    "filter": { "status": ["todo", "doing"] },
    "header": [
      { "into": "today", "expr": "$today" },
      { "into": "lateThreshold", "expr": "date_add($today, -1, 'day')" }
    ],
    "steps": [
      { "when": "row.due_date < $today", "persist": [{ "kind": "update", "resource": "model:task",
        "id": "$item.id", "values": { "late": true } }] }
    ]
  }
}
```

补 G5：批头只算一次；补 G6：`persist` 值支持 `{ "$input": "x", "default": null }`，把「缺位」与「悬空」分开报错；补调度依赖：`after: "<scheduleId>"` 或 `group + order`。

### 4.7 权限 DSL（AccessEngine）

在现有 `iam.json` 上增加**关系范围**与**记录 ACL**，仍然编译成同一套 filter builder：

```jsonc
{
  "kind": "policy", "version": 3, "id": "project.member",
  "resource": "model:task",
  "actions": ["read", "write"],
  "scope": {
    "type": "relation",
    "path": "task.project_id -> project.members",
    "actor": "$actor"
  },
  "fields": {
    "cost": { "read": "hidden", "write": "hidden" },
    "phone": { "read": "mask", "mask": "phone" }
  }
}
```

约束：
- `scope` 仍编译为 WHERE；REST/Mock/PG 同一语义（铁律 7 验收）。
- 字段 `mask` 在**序列化前**执行，不能靠页面隐藏（这是现有 fieldPolicies 缺的）。
- 记录 ACL / 分享链接作为策略的补充，不另开写通道。

### 4.8 能力包 DSL（Pack）

数据包 manifest：

```jsonc
{
  "kind": "pack", "version": 1, "id": "pm.core",
  "title": "项目管理基础包",
  "packVersion": "1.0.0",
  "minPlatform": ">=0.3.0",
  "requires": ["pack:notify.core", "pack:print.core"],
  "contributes": {
    "models": ["model:project", "model:task", "model:milestone", "model:customer"],
    "views": ["view:project.list", "view:task.board", "view:task.gantt"],
    "pages": ["page:pm.overview", "page:pm.project-list"],
    "commands": ["command:project.create", "command:task.progress"],
    "rules": ["rule:project.close-check"],
    "machines": ["machine:task.flow"],
    "automations": ["automation:task.overdue-reminder"],
    "policies": ["policy:project.member"],
    "menus": ["menu:pm"],
    "i18n": ["i18n:pm.zh-CN", "i18n:pm.en-US"],
    "templates": ["template:task.overdue"],
    "seeds": ["seed:project", "seed:task"],
    "tests": ["tests/commands/*.json", "tests/scenarios/*.json"]
  },
  "config": { "schema": "config.schema.json", "defaults": "config.defaults.json" },
  "sealed": ["models", "commands"]
}
```

包的类型：
- **数据包（solution pack）**：只含 spec/种子/模板/测试/文档，无代码；`apply` 时物化为 `.modu/*.json`，`serve` 只读物化结果；`modu check` 校验；可被项目覆盖。
- **绑定包（capability pack）**：含通用 descriptor + 实现（TS/React/adapter），随二进制发版；提供新的字段/视图/动作/逻辑类型。
- **项目包**：项目自己写的 `.modu/packs/`，默认只能是数据包；需要代码时走 C2/C3。

生命周期：`add → validate → preview → enable → upgrade → disable → remove`；`packs.lock` 记录版本与 hash；升级先 diff，破坏性变更需人工确认；禁用不删数据。

### 4.9 校验、错误与版本

- **单源 schema**：每个 kind 的 schema 由 zod/JSON Schema 生成，同时供 `validateSpec`、MCP `tools/list`、AI prompt、文档、示例使用。
- **错误码 + 修复建议**：`CAPABILITY_MISSING`、`FIELD_TYPE_UNKNOWN`、`QUERY_OP_UNSUPPORTED`、`PACK_CONFLICT`、`SCOPE_UNRESOLVED` 等；错误消息给出「最接近的可用能力」。
- **`modu explain`（📋 规划中）**：解释一个 spec 为什么失败、有哪些替代写法、会落到哪一层。
- **版本**：`spec.version` + `since/deprecated` + `minPlatform`；加载器不匹配显式报错（不要静默丢弃）；迁移注册表 + 弃用周期（沿 platform-stability.md 的 C0–C4）。

---

## 5. 可扩展层面：五级阶梯与能力包

### 5.1 五级阶梯（与现有 T1/T2/T3 的映射）

| 本方案 | 现有说法 | 载体 | 谁写 | 是否改内核 | 用途 |
|---|---|---|---|---|---|
| **C0 配置** | 配置 | `.modu/*.json` | 应用/实施 | 否 | 业务页面/逻辑/权限 |
| **C1 数据包** | 无（新） | `.modu/packs/<id>/` | 平台/伙伴/应用 | 否 | 可复用解决方案 |
| **C2 项目脚本** | T1 | `.modu/scripts/<name>.js` | 应用 | 否 | 算法/特殊转换 |
| **C3 外部服务** | T2 | REST 适配器 / Embed / 独立服务 | 应用/伙伴 | 否 | 协议/专业 UI/复杂流程 |
| **C4 平台能力包** | T3 的一部分 | 二进制内 descriptor + 实现 | 平台 | 是（通用） | 新字段/视图/动作/逻辑类型 |
| **C5 内核** | T3 的内核 | 事务/权限/表达式/写通道 | 平台 | 是（不变量） | 极少数 |

**判定顺序（应用侧）**：

```
现有配置能表达吗？ ──是──> C0
   │否
已有数据包能覆盖/配置吗？ ──是──> C1
   │否
能用现有原语组合出来吗？ ──是──> C0（由平台补组合 schema，不改内核）
   │否
是纯算法/转换吗？ ──是──> C2（脚本，需评审）
   │否
是协议/专业 UI/复杂流程吗？ ──是──> C3（外部服务/Embed）
   │否
是通用新类型（≥2 应用）吗？ ──是──> C4（平台能力包）
   │否
改内核不变量 ──> C5（必须 RFC + 迁移 + 通知期）
```

### 5.2 数据包：零代码复用的核心

为什么数据包是核心：**它让「一个应用的解决方案」变成「下一个应用的起点」**。PM 的 5 张模型、6 个页面、13 条命令、2 条调度、34 个测试，应该能被抽成 `pm.core`，下一个项目管理应用只写差异。

**关键设计决策：数据包用「物化」而不是「运行时合并」。**

- `pack plan` 读取 pack + 项目配置，算出一组目标文件与差异，产出一个 **ChangeSet**（复用现有 `page/logic/menu/model/schedule` 等 kind 的应用器）；
- `pack plan/apply` 先校验 `requires.packs`（lockfile 已应用）与 `requires.features`（project.json 已启用）；缺失分别报 `PACK_REQUIRES_MISSING` / `PACK_FEATURE_MISSING`；
- `pack apply` 把包内容**物化**成普通的 `.modu/*.json`，同时写 `.modu/packs.lock.json`；
- `serve` 只读物化后的文件，**不在读路径做 pack + project 的实时 merge**；
- `check` 校验 lockfile：hash 不匹配 → `PACK_ENTRY_MODIFIED`；条目缺失 → `PACK_ENTRY_MISSING`；启用了但没有 lock 条目 → `PACK_LOCK_DRIFT`；与已知包内容一致但没有 provenance → `PACK_PROVENANCE_UNKNOWN`；
- 回滚 = ChangeSet 回滚 + lockfile 恢复，不需要「反向合并」。

为什么不是 live merge：live merge 会把 pack 塞进 30 多个读取点的路径，版本矩阵进入运行时，且 `.modu` 不再是唯一事实源。物化的代价是「改包后要重新 apply」，但这个代价换来的是**可 diff、可回滚、可审计、单一事实源**——这正是铁律 4 要的。

数据包的要求：
- 只含配置，不含可执行代码；`modu check` 校验引用完整性；`modu test` 跑包内测试。
- 有 manifest、版本、`minPlatform`（`x.y.z`，平台版本不足报 `PACK_MIN_PLATFORM`）、`requires`（packs / features；bindings 独立声明）、`config schema`、`sealed`。
- 可被项目覆盖（merge/replace/extend/disable），覆盖记录进 lockfile 的 `localOverrides`；`sealed` 字段硬拒绝（apply --force / upgrade 都不允许覆盖项目已改文件）。
- 有 `README` / 示例 / 迁移说明；包的质量由测试覆盖率和 `modu check` 保证。
- 包不绑定具体客户：客户差异放 `config` 或项目覆盖，不 fork 包；命名空间归项目（`<projectId>.*`），`modu.*` 保留给平台包。
- 预算：每项目 ≤12 个包、每类贡献点 ≤200 条；超限是校验错误，不是运行时兜底。

**数据包不能做的事（硬边界）**：
- 不能授予权限。`iam.json` 是项目数据；包只能贡献**权限码目录**，不能把权限写进角色。这样 `check` 还能顺手报 `PERMISSION_CODE_UNKNOWN`（今天没有任何校验）。
- 不能创建用户/角色，不能写外部系统，不能携带密钥值（只允许声明环境变量名）。
- 不能声明未知的 `kind/slot/operator`；遇到就报 `PACK_UNKNOWN_KIND`，唯一出路是 `submit_requirement`。
- 不能携带项目插件/启用清单（`.modu/scripts`、`.modu/extensions`）：包贡献 `scripts|extensions|plugins`
  报 `PACK_PLUGIN_UNSUPPORTED`。插件是进程内代码，随项目目录部署；跨项目复用代码走 T2 进程外适配器。

### 5.3 绑定包：新类型的唯一入口

绑定包是平台能力包（C4）的载体：
- 一个 descriptor（schema + 语义 + 权限 + 示例 + 测试 + `since/deprecated`）；
- 一个通用实现（renderer/handler/adapter）；
- 一组契约测试（`verify:*`）+ 文档 + 迁移说明；
- 随二进制发版，不做运行时第三方安装（保持单二进制/无版本矩阵）。

绑定包只**命名**二进制里已经存在的 slot，不携带实现代码；slot 不存在时报 `PACK_BINDING_NOT_BUILT`（与 `FEATURE_NOT_BUILT` 同一心智模型）。因此**绑定注册表必须从真实注册表派生**——物料目录、动作 switch、kind 注册表、命令插槽常量——不能手写一份清单；新增的 pack 门禁（📋 规划中）要断言「代码里注册的每个物料/动作/kind/插槽都出现在派生清单里」。否则就会出现「新物料发了但没有 pack 能声明它」的静默缺口。

> **2026-11-17 v1**：`pack.json` 可声明 `bindings`（material/action/datasource-kind + since/deprecated/note/schema/examples）；`platform/bindings.json` 带 `descriptorSchema`；`modu bindings list/describe/export`；安装/启动校验已落。新类型的**实现**仍必须在二进制里，绑定包只能引用已有 slot。

> **2026-11-17 v1 追加**：`pack.kind:"binding"` 只声明已有槽位，无贡献文件；apply 只写 lock（kind/bindings），list/remove 可用。运行时绑定/新类型实现仍未做。

**能力包是模板，不是扩展点。** 它不能修复内核 bug（例如 `group` 参数在代理层被丢掉，pack 无法把字段捡回来），也不能替代 T1/T2 的代码边界；它只负责「把已经存在的通用能力打包、声明依赖、物化配置、记录 provenance」。任何「pack 里写一段代码/脚本」的设计都应被拒绝。

**新类型的准入条件（硬门槛）**：
1. 至少两个应用/两个行业需要（或明确的平台战略能力）；
2. 能抽象成「对所有模型成立」的通用语义，而不是某个页面；
3. 有 schema、校验、错误码、示例、测试、文档；
4. 不引入任意代码执行、不破坏六契约面、不绕过写通道/权限；
5. 有性能预算（查询/渲染/包加载）。

### 5.4 脚本与外部服务：有边界的逃生口

- **C2 脚本**：只用于算法/转换；`surface:"server"`；沙箱 ctx 无 uow/fetch/emit；I/O 只能 `ctx.call`；必须进 `check` 与测试；不允许拿脚本做 CRUD/UI/权限。
- **C3 外部服务**：只用于协议适配、专业 UI、复杂流程；REST 适配器与 Embed 契约不变；origin/凭据/审计纪律不变；不允许把「平台缺的普通页面」长期外挂成 iframe。
- **C5 内核**：只用于不变量；必须 RFC + 迁移 + 弃用周期；不接受应用名/业务词进入内核。

### 5.5 能力目录与注册表

- `platform/capabilities.json` 目前是「主张」，新增 `platform/catalog.json`（或同名扩展）作为**能力目录**：
  - 每种类型：id、kind、schema、示例、tier（stable/beta/experimental）、since/deprecated、限制、测试、文档；
  - 每个包：id、版本、贡献点、依赖、示例、测试状态。
- 四个出口同源：MCP `list_capabilities`、`get_skill`、`modu check`、文档生成。
- 不在 skill/文档里手抄能力清单；一律从目录生成（沿 platform-stability.md §4.1 原则）。

### 5.6 生命周期与治理

- **加入**：`modu pack add <path|id>`（📋 规划中） → 复制到 `.modu/packs/<id>/` → 静态校验（manifest/依赖/`minPlatform`/binding 可用性）→ 写 provenance（不直接改业务配置）。
- **规划**：`modu pack plan <packDir> --project <dir> [--changeset <file>|--submit]`（v1 已落） → 输出 add/modify/same/remove 与本地已改标记；`--changeset` 产出 draft 文件，`--submit` 直接写入 `.modu/proposals/changes/`（带基线预检/审计），审批后走 `modu change apply`。
- **应用**：`modu pack apply <packDir> --project <dir>`（v1 已落） → 物化 `.modu/*.json` + 写 `.modu/packs.lock.json`；审计/备份；尚未走 ChangeSet。
- **启用/停用**：`modu pack disable/enable`（v1 已落）；停用移除未修改文件、保留本地修改并标记 disabled；启用恢复缺失文件、保留本地修改；业务数据不删。
- **升级**：`modu pack upgrade <packDir> --project <dir>`（v1 已落） → `plan` diff → add/modify/same/remove；移除需 `--allow-breaking` + 备份；本地已改文件保留（adopted）。迁移仍要求声明式、幂等、只增不减。
- **移除**：只删「仍与 lockfile hash 一致」的条目；不删表、不删数据；重新启用可用。
- **回滚**：`modu pack rollback <id> --project <dir>`（v1 已落） → 从最近一次 upgrade 备份恢复、删除本次新增、lock 回到上一版；本地已改文件不覆盖。
- **冲突**：同名贡献点按 `base → vertical → project` 合并；`sealed` 拒绝覆盖；冲突报错并指出两处来源。
- **审计**：包加入/规划/应用/升级/移除落 `.modu/audit/`；包 hash 与每条贡献的 hash 进 lockfile。

### 5.7 可插拔组件模型：组件 = 类型 × 绑定 × 包

「可插拔」不是「运行时随便装代码」。modu 的可插拔性应落在一组**受控插槽**上，每个插槽有 descriptor、实现契约、测试与版本：

| 插槽 | descriptor 描述 | 绑定实现 | 扩展载体 | 例子 |
|---|---|---|---|---|
| 字段类型 | 类型名、存储映射、校验、控件 | 迁移 + 表单/表格控件 | 绑定包 | `relation` / `computed` / `file` |
| 视图类型 | 数据绑定、分组/时间轴/列、动作、刷新 | renderer | 绑定包 | `board` / `gantt` / `calendar` / `tree` |
| 动作类型 | 参数、权限、确认、效果 | handler | 绑定包 | `bulkUpdate` / `assign` / `print` |
| 逻辑步骤/触发器 | 输入输出、错误码、事务边界 | executor | 绑定包 | `automation` / `approval` / `batchHeader` |
| 通知渠道 | 配置 schema、凭据引用、重试语义 | channel adapter | 绑定包 / C3 | 邮件 / 短信 / Webhook |
| 存储驱动 | 接口（put/get/del/describe） | driver | 绑定包 / C3 | local / S3 / OSS |
| 认证提供方 | 协议、claim 映射、登出 | auth adapter | 绑定包 / C3 | OIDC / SAML（可选） |
| 数据源 kind | 三能力（buildProvider/introspect/test） | adapter | 绑定包 / C3 | rest / postgrest / pglite |
| 打印渲染 | 模板契约、输入数据、MIME | render adapter | C3 / 绑定包 | HTML→PDF 服务 |
| 搜索提供方 | 查询 AST、分页、权限 | search adapter | 绑定包 / C3 | 内置 contains / 外部全文 |

四条纪律：
1. **插槽只由平台定义**，应用不能新增插槽；应用只能填配置或装包。
2. **绑定注册表从真实代码派生**（物料目录、动作 switch、kind 注册表、插槽常量），不手写清单；缺一个就红。
3. **每个插槽有 `since/deprecated`、示例、测试、限制说明**；弃用走双写/迁移/通知期。
4. **运行时第三方代码仍然禁止**；需要代码的插槽只能走绑定包（随二进制）或 C3 外部服务，不能走「项目里装个 npm 包」。

### 5.8 平台产品化封装：怎么把 modu 打成产品

产品化不是最后加个安装包，而是从第一天就约束每个能力的形态。建议按「一个运行时 + 一套能力目录 + 一组包 + 一个交付工具链」打包：

| 产品面 | 交付物 | 关键约束 |
|---|---|---|
| 运行时 | `modu-<platform>` 二进制（serve/hub）、Docker 镜像、npm wrapper | 单二进制/单进程多应用；数据目录单活；不依赖 node_modules |
| 能力目录 | `platform/catalog.json` + MCP `list_capabilities` + 生成的文档 | 与代码同源；每个能力有 schema/示例/测试/限制 |
| 包体系 | 内置包（随二进制）+ 项目包（`.modu/packs/`）+ 内部包目录 | 数据包无代码；绑定包随平台发版；`packs.lock` + `minPlatform` |
| 作者工具链 | CLI（`modu` 动词表）+ MCP + `validate/test/check` + 预览 | 唯一写通道；校验前置；diff/回滚 |
| 运营面 | 备份/恢复、环境晋升、审计、`/health` `/metrics`、日志 | 可观测、可升级、可回滚 |
| 分发面 | 三平台二进制、Docker compose、离线包、版本说明 | 干净安装、离线可用、版本可核对 |
| 商业/版本面 | 构建期 feature 裁剪 + 项目级包启用 + 可选 license 文件 | 不做运行时 license server；能力开关可审计 |

**版本与升级策略**：
- 内核与绑定包同版本；数据包独立 semver + `minPlatform`；项目 `packs.lock` 锁 hash。
- 升级顺序：备份 → 换二进制 → `pack upgrade` 预览 diff → apply → `check/test` → 金丝雀页面 diff → 晋升。
- 不做多版本运行时共存；破坏性变更走 RFC + 迁移 + 通知期（沿 [platform-stability.md](platform-stability.md)）。
- 版本矩阵只保留「平台 × 包」两层，不做「包 × 包」的传递依赖求解；`requires.packs` 只允许直接依赖 + 简单范围。

**产品化验收（clean-room）**：
```bash
# 干净机器 / 空目录
modu new demo --id demo --title "Demo"
cp -r packs/pm.core .modu/packs/
modu pack plan  pm.core --project demo --changeset demo/.modu/proposals/cs-pack.json
modu pack apply pm.core --project demo
modu pack rollback pm.core --project demo
# 自动验收：npm run verify:clean-room（new → apply → check → 幂等）
#           npm run verify:clean-room:server（serve → 登录 → 页面配置 → 读项目库）
modu check --project demo
modu serve --project demo
modu hub --project demo
# 登录 → 页面可用 → 停用包 → 数据保留 → 重新启用 → 页面回来
```

全程不出现「改 modu 源码」「重编译平台」「手写 SQL 建表」；出现任何一项，产品化就不成立。

---

## 6. 作者链路：让 agent 先「规划」，而不是先「改源码」

### 6.1 能力发现

MCP 只读工具：
- ✅ `list_capabilities({ kind?, status?, layer?, includeGaps? })`：返回 `platform/catalog.json` 的类型/状态/限制/证据，可选附带开放缺口；
- 📋 `describe_capability({ id })`：返回 schema + 示例 + 测试 + 已知边界；
- 📋 `list_packs()` / `describe_pack({ id })`：返回可用数据包与配置项。

已落地的消费链：`platform/catalog.json` ↔ `verify:gaps` ↔ MCP `list_capabilities`，同一份目录三处共用；不再手抄第二份清单。

### 6.2 规划与解释

- `plan_composition({ requirement, project })`：把需求拆成「数据/视图/行为/权限/运维」五段，匹配现有原语与包，返回：
  - `plan`：要写的 spec / 要启用的包 / 要加的配置；
  - `gaps`：无法覆盖的部分，标注建议层级（C1/C2/C3/C4/C5）与最接近的替代；
  - `risks`：权限/性能/兼容性提示。
- `apply_plan({ plan })`：走现有 `validate → diff → apply` 闸门；不新增写通道。
- `explain_gap({ requirement })`：返回「为什么现在做不到」+「最小可行替代」+「是否值得 C4」。

### 6.3 缺口台账（Gap Ledger）

每次 `submit_requirement`、`explain_gap`、`plan_composition` 失败，都写入 `<项目>/.modu/proposals/gaps/<id>.json`（平台侧汇总到 `platform/gaps.json`）：

```jsonc
{
  "version": 1,
  "id": "gap-20261117-task-assignees",
  "app": "pm",
  "requirement": "一个任务可以有多个负责人",
  "category": "data.relation",
  "today": "只能单列 assignee 字符串",
  "workaround": "拆成多条任务 / 逗号分隔 / 页面过滤",
  "layer": "C4",
  "proposedPrimitive": "relation cardinality many-to-many + multi-select control",
  "frequency": 3,
  "impact": ["pm", "shop"],
  "status": "proposed | accepted | delivered | rejected",
  "claim": "Lxx"
}
```

台账的用途：
- 排序：按 `frequency × impact × 通用性` 排；
- 准入：C4 必须有台账条目与 ≥2 应用证据；
- 验收：交付后回填 `delivered` + 版本 + 门禁；提案 `status` 同步；
- 复盘：季度看「哪些缺口反复出现」，反推类型完备性。

### 6.4 AI 作者纪律

- `get_skill` / `buildSystemPrompt()` 增加「能力阶梯」与「禁止改内核」段：agent 的动作空间是 C0/C1，C2/C3 需说明理由，C4/C5 只能提案。
- 生成前先调 `list_capabilities` / `plan_composition`；生成后必须 `validate` + `test` + `preview`。
- 错误消息里给「替代写法」与「最接近的能力」，而不是只给「不支持」。
- 不在 prompt 里手抄能力清单；从 catalog 生成。

---

## 7. 治理：把「改内核」变成有成本的动作

### 7.1 变更税（Change Tax）

任何修改平台源码的提交，必须回答：
1. 对应哪条 gap / claim？
2. 为什么不能做成 C1 数据包或 C4 通用原语？
3. 是否至少两个应用需要？如果不是，为什么不能放 C2/C3？
4. 新增/修改了哪个契约面？迁移与弃用计划是什么？
5. 门禁、测试、文档、示例是否齐全？

没有这五条，PR 不合入。这不是形式主义：它是把「改内核」从默认动作变成需要论证的例外。

### 7.2 两应用规则（Two-App Rule）

- C4 通用原语：至少两个应用/两个行业有真实需求，或平台战略明确。
- 单应用需求：优先 C0/C1/C2/C3；确需平台能力时，先做数据包/脚本，观察复用再升级为 C4。
- 例外：安全/合规/数据正确性相关的内核修复，不受两应用规则限制，但仍需 gap 记录。

### 7.3 金丝雀应用与零代码演练

- 固定金丝雀：`examples/pm`、`examples/shop`、`~/workspace/trend`（外部应用）、`examples/lab-compliance`。插件宿主/外部 kind 的示例随插件机制下沉到 mesa-pro 仓（plugin-kit / modbus-kit 目录）。
- 每季度做一次「零代码演练」：给每个金丝雀一个新需求，只允许 C0/C1；记录失败点进 gap ledger。
- 每次平台发版前跑金丝雀的 `modu check` / `modu test` / 页面 smoke；diff 为零才算兼容。
- 目标：金丝雀的新需求 C0/C1 比例逐季上升；C5 次数逐季下降。

### 7.4 路线图 intake

- 每月一次 gap triage：按频次/影响/通用性排序；C4 进入路线图，C2/C3 给 workaround，C5 需 RFC。
- 每季度更新「类型完备性矩阵」与「需求覆盖矩阵」；未覆盖的常见需求进入下一季。
- 路线图只承诺「原语 + 包」，不承诺「某个应用的某个页面」；应用差异由项目配置解决。

### 7.5 契约稳定

- 沿 `platform-stability.md` 的六契约面：spec 语义 / API / 存储 / 物料词表 / 权限菜单 / 版本协商。
- 每个类型/包有 `since/deprecated`；破坏性变更走「双写 → check 漂移 → 迁移 → 通知期 → 移除」。
- `minPlatform` + `packs.lock` 防止「新包跑在旧二进制」；不匹配拒绝启动并给升级指引。
- 不做多版本运行时共存；一个进程一个版本。

---

## 8. 分期路线

> 估时按 2–3 人平台团队；可与应用交付并行。每期结束必须更新「PM 缺口表」与 ZCR/KCR。

### P0 · 止血与度量（2 周）

| 交付 | 验收 |
|---|---|
| Gap Ledger（`platform/gaps.json` + `modu gap`（📋 规划中）+ MCP `report_gap`） | PM 的 G1–G9 全部有条目、分类、层级、绕行 |
| 能力目录第一版（`list_capabilities` / `describe_capability`） | 返回字段/视图/动作/逻辑/权限类型与示例；与代码同源 |
| 修复 PM 的「纸割」：G1 日期函数、G6 可选列、G7 空信号跳取、G8 写后默认失效缓存 | PM 对应页面不再需要绕行；`verify:authoring` / `verify:logic` 加断言 |
| 冻结「按应用加 feature」：新 feature 必须先有 gap 记录与复用论证 | 新 PR 无法绕过 change tax |
| 基线指标 | 记录 PM 当前 ZCR/KCR/EIR；发布基线报告 |

> 2026-11-17 已落第一版：`platform/catalog.json`（74 条能力类型状态）+ `platform/gaps.json`（35 条缺口台账）+ `verify:gaps`（进 `verify:all`）+ MCP `list_capabilities`（读同一份目录）。`describe_capability` / `explain_gap` / `plan_composition` / `apply_plan` / `report_gap` + `modu gap list/report` 已落；gap 聚类报告可生成；G2（甘特改期写回）、G4（看板拖拽回流）、G6（persist 可选值）、G7（空信号跳取）、G8（写后默认失效缓存）、G9（完成时间戳）已修；G1 已有日期表达式/`$today`，MBEL 内置仍不能直接格式化。

### P1 · 数据与查询原语（5 周）

| 交付 | 验收 |
|---|---|
| N:M 关系 + 多选控件 + 链接表迁移 | PM 任务多负责人；权限按目标资源判定 |
| 计算列（virtual/stored）+ 依赖重算 | 项目进度/任务计数不再靠 batch 写回 |
| IAM 用户/组织作为只读资源 + `user/org` 字段类型 | 负责人/审批人下拉不再写死 |
| 查询 DSL：过滤算子、join、group、rollup、排序/游标 | PM 关键词/日期范围/跨表报表；外部通道不支持则转发前拒绝 |
| 字段 UI 元数据 + 动态 select（DataForm 内） | G3 关闭；页面不再重复 label/options |
| 保存视图（per-user preference） | 列表筛选/列集/最后项目可记忆 |
| 日期函数 + `$today` + batch 批头 | G1/G2/G5 关闭；甘特改期可落库 |
| 批量写原语（createMany/updateMany，逐行走命令） | 导入/批量编辑不再手拼循环 |

> 2026-11-17 已落第一版：① N:M 模型声明 + 连接表迁移 + 连接表可写 + `select=关系(列)` 展开 + `DataSelect multiple` + `DataForm type:"relation"`（替换连接表按 IF-7 的 `delete.where + insertMany` 配方）；② IAM 用户/组织只读资源（`dataSource:"modu_iam"`，字段白名单，权限码 `modu.iam.user.read` / `modu.iam.org.read`；可直接用作 `DataForm type:"relation"` 的选项源）；③ 查询 DSL `where` 算子（eq/neq/gt/gte/lt/lte/in/contains/startsWith/isNull）从页面 runtime 到 server 查询串全链，同字段 AND 已支持；关系过滤（EXISTS，FK/M2M）与关系排序（标量/聚合子查询）已支持；跨表投影 join 仍缺；④ 执行器盖章 `$today`（YYYY-MM-DD）+ `batch.header` 全批一次计算 + `formatDate`/`dateAdd`/`dateDiff` 已落；MBEL 表达式内部仍不能直接调用日期函数。⑤ 保存视图（pref.load/save，服务端 modu_pref + 本地回退）、行级计算/展平（derive + `$row`）、`$computed rollup` 当前行集汇总、命令级 `updateMany` + DataTable 勾选/BulkBar、模型 `label/ui` 元数据、`DataForm relation` 动态选项已落；存储计算列/依赖重算、N:M 平铺投影、团队共享视图仍缺。

### P2 · 视图与组合（5 周）

| 交付 | 验收 |
|---|---|
| ViewEngine：table/list/detail/form/board/calendar/gantt/timeline/tree/map/dashboard/wizard/master-detail | 同一模型可配多种视图；新增视图不改内核 |
| 字段渲染词表（tag/date/number/progress/currency/avatar/…）+ 列配置 | 列表不用手写 columnStyle 细节 |
| 页面配方（list-detail/master-detail/dashboard/wizard/settings） | PM 6 页可用配方重建，spec 行数显著下降 |
| 刷新语义：`refreshOn` + 写后自动失效同资源查询 | G4/G8 关闭；看板拖拽回流 |
| 表尾合计/列汇总、批量操作条、导出当前筛选 | 列表能力补齐 |
| 导入/导出映射 DSL（列映射、校验、dry-run、错误文件） | 导入不再只能 CSV 手拼 |
| i18n 词典 + 页面/模型/列 label 的 key 解析 | 壳语言扩展为应用文案 |
| 搜索（query DSL 的 contains/ilike + 搜索框配方） | PM 全局/列表搜索 |

> **2026-11-17 P2 第一版**：页面配方编译器 `list-detail` / `master-detail` / `dashboard` / `settings` / `wizard` / `calendar` / `tree` / `map` / `search`（`packages/core/src/spec/recipes.ts` + `modu recipe`）已落；配方编译成 PageSpec v2 后仍过 `validateSpec`。`dashboard` 跨图表点击联动/布局栅格、导入 dry-run/错误文件、模型/列 label 的 DataForm 自动消费仍待做。

### P3 · 行为与自动化（5 周）

| 交付 | 验收 |
|---|---|
| Automation DSL：record/schedule/webhook/manual 触发器 + 条件 + 动作 | 延期提醒、分配通知、状态联动可配置 |
| 调度依赖（`after` / `group+order`） | 夜间派生链不靠分钟间隔 |
| 审批原语（顺序/并行/条件/转交；有限步） | 结项/请假等单资源审批可配置；复杂流程仍走外部 |
| 通知中心（模型 + 渠道 + 模板 + 站内信 + 偏好 + 重试） | `notify` 从 toast 变成能力包 |
| 打印模板（模板注册 + 渲染适配 + 打印动作） | 文档打印不再焊死在命令步骤 |
| 重复任务（RRULE 或 cron+模板） | PM 周期性任务 |
| 变更历史（模型级 history + 字段 diff + 权限裁剪） | 「谁改了什么」可查 |
| 软删除/恢复（可选） | 误删可恢复，不靠备份 |

> **2026-11-17 P3 第一版**：自动化 v1（`.modu/automations.json`：manual/event trigger + MBEL `when` + command 动作，`POST /api/automations/:id/run`）与站内通知 v1（modu_notification + automation.notify + 通知中心页）已落；审批闭环 v1（approvals.json + 发起/收件箱 + 提交权限/回调重试/CAS/审计/撤回/角色组织快照 + 并行/条件/转交/SLA 单步超时）已落；变更历史 v1（modu_history + 字段 diff + /history，覆盖命令写与项目库数据代理写、hidden 字段裁剪）与打印模板中心 v1（模板列表/预览/生成 PDF）与重复任务模板 v1（recurrences → schedules + 模板变量）与软删除/恢复 v1（softDelete + deleted_at + restore=1）已落；打印按钮配方（recipe print）已落；审批加签/代理/超时升级、通用 assign 已落。

### P4 · 能力包与 PM 包（5 周）

| 交付 | 验收 |
|---|---|
| Pack manifest + `modu pack list/show/plan/apply/upgrade/rollback/remove` + `packs.lock` | 数据包可安装、校验、升级、回滚；`apply` 复用 ChangeSet 应用器（审计/备份/beforeHash/回滚免费继承） |
| 物化路径：pack → ChangeSet → `.modu/*.json`；`serve` 只读物化结果 | 不在读路径做 live merge；`.modu` 仍是唯一事实源；`check` 能报 `PACK_ENTRY_MODIFIED/MISSING/DRIFT/PROVENANCE_UNKNOWN` |
| 覆盖/`sealed`/冲突/命名空间/预算（≤12 包，≤200 条/类） | base → vertical → project 合并可预测；同名贡献点冲突报错并指出两处来源 |
| 绑定注册表从真实注册表派生 + pack 门禁（📋 规划中） | 代码里每个物料/动作/kind/插槽都在派生清单里；缺一个就红 |
| `pm.core` / `pm.visuals` / `pm.demo` 拆分 | 物化后与拆分前 `.modu/*.json` **逐字节一致**；`check` / `test` / `validate` 三连全绿 |
| Pack 目录（内部）+ 示例 + 文档生成 | 包可被发现、被复用；不从文档手抄清单 |
| 包测试 runner（`modu test` 跑包内用例） | 包升级有回归；seed/test 作为新的 ChangeSet kind 接入 |
| 权限边界：包只贡献权限码目录，不授予权限 | 包安装不改变 iam.json 的角色授权；`check` 报 `PERMISSION_CODE_UNKNOWN` |

> **2026-11-17 v1 已落（只做模板铺底）**：`scripts/modu-pack.mjs validate/apply` + `verify:pack`。`pack.json` 贡献清单 → `.modu/`；目标内容不同默认拒绝（`--force` 先备份）；写 `packs.lock.json` + 审计。**不做** merge/依赖求解/升级/回滚/ChangeSet 接入——这些仍是上表的 P4 验收项。

### P5 · 产品化封装（4 周）

| 交付 | 验收 |
|---|---|
| 能力目录全量：`platform/catalog.json` + MCP `list_capabilities` / `describe_capability` | 字段/视图/动作/逻辑/权限/运维/包全部有条目；与代码同源；文档从目录生成 |
| 版本面：构建期 feature 裁剪 + 项目级包启用 + 可选 license 文件 | 社区/企业能力可裁剪；开关可审计；不做运行时 license server |
| 干净安装：三平台二进制 + Docker compose + 离线包 | 干净机器/空目录可 `new → pack apply → serve/hub → 登录`；不碰源码。2026-11-17：三平台二进制已构建，`release:manifest` 记录 hash + Mach-O/ELF/PE 头校验 |
| 升级/回滚演练：二进制 + 包 + 数据三层 | `minPlatform`/`packs.lock` 不匹配拒绝启动；升级后金丝雀 `check/test` 全绿、页面 diff 为零；回滚可启动、数据不丢 |
| 支持矩阵与弃用：OS/DB/浏览器/包版本 | 每个能力有 `since/deprecated`、示例、限制、迁移说明；弃用走通知期 |
| 白标与多应用：theme/locale 包 + 多应用清单 | 换品牌/语言不改 spec；多应用隔离与路由不回归 |

### P6 · AI 规划、治理与硬化（持续）

| 交付 | 验收 |
|---|---|
| `plan_composition` / `apply_plan` / `explain_gap` | agent 先规划后写；缺口自动进台账 |
| Gap 自动聚类与季度报告 | 路线图由数据驱动 |
| 契约稳定 C0–C4（版本协商/弃用/兼容 harness） | 平台升级不破坏金丝雀 |
| 性能/安全/权限硬化（查询编译缓存、包加载、审计） | 性能预算达标；无越权旁路 |
| 指标看板 | ZCR ≥85–90%、KCR=0（连续两季）、GCR ≥70%、EIR ≤10–15% |

**顺序理由**：
- P0 必须先做：没有台账与指标，后面又会回到「按需求加 feature」。
- P1 先于 P2：没有关系/计算/查询，视图只能继续写死；PM 的多人指派/汇总/搜索都卡在这里。
- P2 先于 P4：包的内容主要是视图/页面/配方；视图引擎不稳，包就是一堆重复 spec。
- P3 可与 P2 并行（在 P1 之后），但审批/通知依赖 P1 的用户资源与 P2 的视图。
- P4 是「把已验证的原语组合起来」，不是「先做包再补原语」；P5 产品化在 P4 之后，但它的验收标准（干净安装/升级/回滚）应从 P0 起就作为约束。
- P6 与 P3–P5 并行：AI 规划依赖能力目录与包，治理依赖台账与指标；不要等全部做完才治理。

---

## 9. 样本走查：PM（只作为探针）

PM 只是第一个业务域。下面这张表要能「换个业务域仍然成立」；如果某个原语只对 PM 有效，它就应该被踢回数据包/项目脚本，而不是进内核。

| PM 需求 | 今天 | 目标 | 层 | 期 |
|---|---|---|---|---|
| 自定义字段（加列） | `models.json` + 迁移 | 模型字段 + 安全迁移 | C0 | 已有 |
| 一个任务多个负责人 | 单列 `assignee` 字符串 | N:M 关系 + 多选 | C0（P1 原语） | P1 |
| 选择负责人/审批人 | 写死 username / 手填 | IAM 用户资源 + `user` 字段 | C0（P1 原语） | P1 |
| 评论/活动 | 模型 + DataForm + DataList 手拼 | 通用评论/活动包 | C1 | P2/P3 |
| 附件 | Upload server + 列 | 文件字段 + 存储驱动 | C0/C1 | 已有 |
| 任务层级（epic→task） | 自引用列，无树视图 | `parent` 关系 + tree 视图 | C0（P1/P2） | P1/P2 |
| 保存视图/筛选 | 每次重选 | per-user preference | C0（P1 原语） | P1 |
| 看板 | Kanban 物料 + 手工 spec | board 视图类型 + 配方 | C0（P2 原语） | P2 |
| 甘特改期 | 只读，缺落库 | gantt 视图 + 日期函数 + 命令 | C0（P1/P2） | P1/P2 |
| 日历 | 无数据绑定 | calendar 视图类型 | C0（P2 原语） | P2 |
| 总览 KPI/图表 | 手写 select/group，单表 | Query DSL + dashboard 配方 | C0（P1/P2） | P1/P2 |
| 通知中心 | `examples/notify` 配置示例 | `notify.core` 数据包 | C1 | P3/P4 |
| 延期提醒 | cron + batch + 手写命令 | automation + `$today` | C0（P3 原语） | P3 |
| 单步审批 | 状态机 + 命令 | 状态机（已有） | C0 | 已有 |
| 多步/并行审批 | 外部 workflow（未接） | approval 原语或 C3 | C4/C3 | P3 |
| 字段掩码 | `hidden` 全隐 | `mask` 字段策略 | C0（P4 原语） | P1/P3 |
| 成员制行权限 | 五档 scope 不够 | relation scope / record ACL | C0（P3 原语） | P1/P3 |
| 导入/导出 | CSV 手拼/当前页 | 映射 DSL + 服务端导出 | C0（P2 原语） | P2 |
| 打印 | 命令 print 步骤 + 外部渲染 | 打印模板包 | C1 | P3/P4 |
| 搜索 | 只有等值过滤 | query DSL + 搜索配方 | C0（P1 原语） | P1 |
| 批量编辑 | 无 | 批量写原语 | C0（P1 原语） | P1 |
| 变更历史 | 命令审计，无字段 diff | 模型 history | C0（P3 原语） | P3 |
| 多语言 | 壳语言 | i18n 词典 | C0（P2 原语） | P2 |
| 重复任务 | 无 | RRULE/模板 | C0（P3 原语） | P3 |
| 任务依赖/关键路径 | 关系表 + 无箭头 | 视图/脚本 | C1/C2 | P3/P4 |

**结论**：PM 的 25 类需求里，目标形态下绝大多数是 C0，少数是 C1（通知/打印/评论/模板），一两条是 C2/C3（复杂依赖/外部审批）。**没有一条需要 C5。** 这就是「零代码」的可操作定义。

### 9.1 `pm.core` 的拆分方式

| PM 资产 | 去向 | 理由 |
|---|---|---|
| `models.json`（5 表） | `pm.core` | 业务 schema 是垂直知识 |
| `rules.json`（13 条） | `pm.core` | 规则是纯配置 |
| `commands.json`（13 条） | `pm.core` | 命令是纯配置 |
| `schedules.json`（2 条） | `pm.core` | 调度是纯配置 |
| `specs/*.json`（6 页） | 4 页 → `pm.core`；`task-board.json` → `pm.visuals` | 看板/甘特依赖 `Kanban`/`Gantt` 绑定；放进 core 会让整个包要求 binding |
| `menus.json` | 按页面同拆，id 对 id | 菜单指向不存在的页面就是死链 |
| `seeds/*.json`（5 份） | `pm.demo`（单独包） | 演示数据可一键移除，不与 schema 混在一起 |
| `iam.json` | **留在项目** | 包不能授予权限（§5.2） |
| `tests/`（34 工件 / 156 用例） | `pm.core` + `pm.visuals` | 测试是包抽象是否成立的验收 |

**行为保持证明（必须是门禁，不是口头承诺）**：`pack apply pm.core` 之后，物化出的 `.modu/*.json` 必须与拆分前**逐字节一致**；随后跑：

```bash
node modu-server/src/cli.ts check --project examples/pm
node --no-warnings scripts/modu.mjs test examples/pm --report
node scripts/modu.mjs validate examples/pm/.modu/specs
```

`git diff` 非空即拆分失败，不许「差不多对」。这三条命令已经在 PM README 里；唯一新增的断言是「物化后 diff 为零」。

### 9.2 通知/打印的重新归类

- `notify` 从 `KNOWN_FEATURES` 删除，改为 `notify.core` 数据包（模型 + 渠道 + 模板 + 站内信 + 重试）；`examples/notify` 就是它的原型。
- `print` 从 `KNOWN_FEATURES` 删除，改为 `print.core` 包（模板注册 + 渲染服务适配 + 打印动作）；渲染服务仍是 C3。
- 两者都不再需要 `defineFeature`；`feature` 只保留给「编译进二进制的代码存在性」这一件事。

---

### 9.3 跨域复用检查：同一套原语能否支撑别的业务域

| 业务域 | 典型需求 | 复用的原语 | 不应出现 |
|---|---|---|---|
| CRM | 客户/联系人/商机、销售漏斗、跟进提醒、负责人/团队可见 | N:M 关系、computed（漏斗阶段/金额汇总）、query（按阶段/负责人聚合）、board 视图、automation（跟进提醒）、relation scope | 「CRM 专用」字段类型或页面物料 |
| 审批 | 申请单、顺序/并行审批、转交、超时、抄送、打印 | approval 原语、state machine、notification、print、policy、history | 为某张审批单写死的命令/页面 |
| 资产 | 资产台账、领用/归还、维修、盘点、二维码、附件 | file 字段、relation、computed、query、calendar、automation、attachment | 资产专用存储/专用权限通道 |
| 工单 | 工单队列、优先级、SLA、评论、通知、看板 | board/calendar、automation、notification、computed（SLA 剩余）、history | 工单专用内核逻辑 |
| 项目（PM） | 项目/任务/里程碑、看板/甘特、延期扫描、结项闸门 | 同上 | PM 业务词进内核 |

**判定**：如果同一个需求在 CRM 与审批里只能靠两套代码实现，说明原语不够通用；如果只需要两份不同的数据包配置，说明抽象成立。

### 9.4 第二业务域走查：审批（验证「可编程」是否真的通用）

审批是比 PM 更好的试金石：它同时压到多步流转、审批人解析、超时升级、通知、附件、打印、权限与审计，而且几乎每个业务系统都有。用目标形态走一遍「请假/报销/合同」共用的一套审批包：

| 层 | 目标形态 | 用到的原语 | 今天能不能做 |
|---|---|---|---|
| 数据 | `approval_request`（类型/申请人/金额/状态/当前步/截止）、`approval_step`（序号/审批人/模式/状态/意见）、`approval_action`（操作/意见/时间）、附件 | 模型、N:M、relation、file、history | 模型/附件可以；审批步骤表要手写，无审批引擎 |
| 视图 | 我的申请（列表+表单）、待办（列表+详情+通过/驳回弹层）、审批配置（表单）、统计（按类型/状态） | list/detail/form/dashboard/timeline、query DSL、配方 | 页面可拼；统计靠单表聚合；时间线可拼 |
| 行为 | 提交 → 按规则生成步骤 → 通过/驳回 → 下一步/终态；转交、加签、超时升级；打印 | state machine、approval、automation、scheduler、print | 状态机可以；多步审批/转交/超时升级缺原语 |
| 权限 | 申请人只看自己；审批人只看「分给我」的步骤；管理员看全量；金额字段脱敏 | self、relation scope、field mask、role | self/tenant 可以；relation scope 与 mask 缺 |
| 运维 | 提交/审批/驳回/催办通知；附件；审计；打印 | notification、attachment、history、print | 通知/打印要配置包；history 缺 |

**第二个业务域暴露的增量缺口（按层级）：**

| 缺口 | 为什么 PM 没暴露 | 建议层级 | 期 |
|---|---|---|---|
| 多步/并行/条件审批 + 审批人解析 | PM 只有单步结项闸门 | C4（approval 原语） | P3 |
| 转交/加签/代理审批 | PM 没有 | C0/C1（数据 + 命令）优先；复杂再 C4 | P3 |
| 超时升级/SLA | PM 只有定时扫描标记 | C0（automation + scheduler） | P3 |
| 审批人只看「分给我」的行 | PM 的 self 是 owner，不是步骤关系 | C0（relation scope） | P1/P3 |
| 金额/手机号脱敏 | PM 没做字段掩码 | C0（field mask） | P1/P3 |
| 审批历史/操作留痕 | PM 只有命令审计 | C0（model history） | P3 |
| 复杂流程图/会签规则可视化 | 审批包只做有限步 | C3（外部 workflow） | 不排 |

**结论**：审批域里，**数据/视图/通知/打印/附件/状态机是通用的，能复用 PM 走出来的原语；真正新增的只有 approval 引擎与 relation scope/field mask**。这正好验证了「原语 + 数据包」的路线：审批包不是一套新内核，而是 `approval` 原语 + 一组模型/页面/模板/测试。复杂 BPM 仍然走 C3，不把内核做成流程引擎。

### 9.5 产品化就绪度：当前仓库离「平台产品」还差什么

用 clean-room 产品的六个面审一遍当前仓库（不是功能清单，是交付能力）：

| 产品面 | 现状 | 证据/命令 | 缺口 | 期 |
|---|---|---|---|---|
| 运行时 | 单二进制 + hub/serve + 单进程多应用 | `npm run build:binary`、`verify:binary`、`verify:multi-app` | 无 | 已有 |
| 安装/分发 | 三平台二进制、npm wrapper、Docker | `verify:npm`、`verify:docker` | 离线包/包目录还不成体系 | P5 |
| 项目脚手架 | `modu new` / MCP `project_create` | `verify:workspace`、`verify:mcp` | 无「从包创建」 | P4 |
| 能力目录 | 只有物料 catalog + 能力主张矩阵 | `modu catalog`、`list_materials`、`verify:positioning` | 无统一 `catalog.json`；无视图/动作/逻辑/权限目录 | P0/P5 |
| 包体系 | feature 注册表 + T1 脚本；无数据包 | `features/registry.ts`、`pluginFiles.ts` | 无 pack manifest/物化/lockfile/升级 | P4 |
| 版本/升级 | `minPlatform` 提案、env promote、backup | `platform-stability.md`、`env promote`、`backup` | 无 pack 版本、无 clean-room 升级演练 | P5 |
| 运营/可观测 | `/health`、`/metrics`、审计、日志 | `verify:logs`、`verify:observability` | 包/能力维度的观测缺 | P5 |
| 白标/多应用 | theme/locale + 多应用清单 | `verify:theme`、`verify:apps` | locale 只覆盖壳；无语言包 | P2/P5 |
| 支持面 | 文档/示例/门禁齐全 | `verify:docs`、`examples/*` | 能力目录未生成文档；包无支持矩阵 | P5 |

**结论**：运行时、安装、多应用、可观测已经有产品雏形；**能力目录、包体系、版本面、clean-room 验收**是产品化的四个硬缺口。它们正好对应 P0/P4/P5，不需要另起一个「产品化大项目」。

### 9.6 零代码程度量化（2026-11-18 审批域对照实测）

口径按 §2.3 / 附录 A：**N = 用户可见需求条目**。对照两列：**首次**（G1–G14 修复前的第一版实现）与**修复后**（配置不变，只换平台版本）。证据：`examples/approval`（**0 行业务代码**；2 模型 21 列 / 7 命令 / 7 规则 / 1 审批定义 3 步 / 3 spec / 30 授权 / 17 测试文件 / 26 文件数据包）+ `platform/gaps.json`（14 条 delivered）+ 本次平台改动（25 文件 +473/−28）。

**需求分档（N=14）**

| # | 需求 | 首次 | 修复后 | 载体 |
|---|---|---|---|---|
| 1 | 采购申请页（列表/表单/详情/附件上传） | C0 | C0 | spec + Upload |
| 2 | 采购登记页 | C0 | C0 | spec |
| 3 | 审批收件箱页 | C0 | C0 | 平台页 `/approvals` |
| 4 | 条件审批链（顺序/金额分支/SLA 升级/撤回/转交/加签/代理） | **C0 带绕行**（G1–G3+G5） | C0 | `logic.approval` |
| 5 | 回调落账（状态/意见/审批人/时间） | **C0 带绕行**（G1/G4，只能落实例 id） | C0 | onApprove/onReject 命令 + decidedBy/decidedAt |
| 6 | 附件闸门（≥阈值强制报价单） | C0 | C0 | file 列 + 规则（G9 修复后可参数化且不可伪造） |
| 7 | 数据范围三档（self / own_org_subtree / tenant） | C0 带隐患（G7 空集） | C0 | iam + org_id 列 + check 校验 |
| 8 | 菜单与权限码 | C0 带隐患（G10 菜单 fail-open） | C0 | menus + iam |
| 9 | 站内信通知 | C0 | C0 | 引擎内建 + 通知中心 |
| 10 | 种子铺底 | C0 | C0 | seeds |
| 11 | DSL 测试（68 用例） | C0 | C0 | tests |
| 12 | 数据包（26 文件起步包） | C1 | C1 | pack.data |
| 13 | 启动/登录/凭据 | C0 | C0 | hub+serve 运行时 |
| 14 | 金额阈值运营化（参数表） | C0 带隐患（G9 可伪造） | C0 | modu_param + v2.12① |

**指标（对照 §2.3 目标）**

| 指标 | 目标 | 首次 | 修复后 | 读法 |
|---|---|---|---|---|
| **ZCR** | ≥85% | 12/14 = **86%**（第 4/5 条靠绕行：两步提交、只落实例 id） | 14/14 = **100%**（C0 13 · C1 1） | 一次对照即超目标；绕行占 14% |
| **EIR** | ≤10–15% | 0% | 0% | 审批域全程无 C2/C3 |
| **C5** | ≈0 | 0 | 0 | 无内核不变量改动；v2.12 两条为**口径加固**（params 优先级、回调入口收敛），非按应用分支 |
| **GCR** | ≥70%（broad） | **14/14 = 100%**（广义：14 条缺口全部由通用件关闭，0 条应用专属）／**7/14 = 50%**（严格：只算 C4 层新原语面） | — | 严格口径未达标：7 条落在 C0/C1 加固（校验/护栏/语义）而非「新原语」；§2.3 口径已改为两级都报 |
| **KCR** | 0（稳态） | **1 批**（25 文件 +473/−28，全部通用） | 0 | 新域首轮通用化；「0」指稳态语义——同一案例在新平台版本上不再产生源码改动 |
| **PTR** | ≥50% | 1/9 = **11%** | 1/9 = **11%** | approval 有起步包；pm/shop/leave 尚未打包——**当前真实短板** |
| **TTFA** | 持续下降 | 快车道实测：`new → pack apply → check → test` ≈ **10s**（不含撰写配置；撰写侧 0 行业务代码） | 同 | 从空目录到可测试工程 |

**与 PM 域对照**（PM 数按 §9 目标形态折算 2026-11-17 交付结果：多步审批已由 `logic.approval` 落为 C0）

| 域 | N | C0 | C1 | C2/C3 | C4（平台首轮） | C5 | ZCR | EIR |
|---|---|---|---|---|---|---|---|---|
| PM（第一域） | 25 | 21（84%） | 3（12%） | 1（4%） | 9 缺口 + 4 物料 | 0 | **96%** | 4% |
| 审批（第二域） | 14 | 13（93%） | 1（7%） | 0 | 14 缺口（7 C4 · 3 C1 · 4 C0 加固） | 0 | **100%** | 0% |

**结论三句**：① 同一套原语在两个业务域**零业务代码成站**（ZCR 96%→100%，EIR 4%→0，C5=0）——「原语 + 数据包」路线在第二域成立；② 首次对照的代价是**通用化**（14 缺口 → 25 文件 +445 行净增，GCR 广义 100%、严格 50%），不是应用分支（0 条专属改动）；③ 真正短板是 **PTR=11%**：包能带审批定义了（26 文件），但复用面还没铺开（pm/shop/leave 未打包），这是下一轮最该做的度量动作。

**执行方案**：指标进 CI 与 PTR 铺开见 [platform/tasks/O-zero-code-metrics-and-packs.md](../../platform/tasks/O-zero-code-metrics-and-packs.md)（O1 门禁 → O2 三域打包 → O3 GCR 口径 → O4 第三域）。

**复算方式**（本表数字以门禁输出为准，改数字前先跑一遍）：
```bash
npm run verify:zcr        # 指标门禁：ZCR/EIR/PTR/GCR(strict|broad) 从 .modu/metrics.json + packs.lock + gaps.json 复算
npm run verify:gaps       # 54 条 · open=0（14 条 delivered 带 deliveredBy）
git diff --stat -- modu-server packages scripts modu-workbench # 平台改动面（25 文件 +473/−28）
node modu-server/src/cli.ts check --project examples/approval  # 7 块全绿
node --no-warnings scripts/modu.mjs test examples/approval     # 68/68
```

**2026-11-18 门禁（O4 之后最新一次）**：ZCR 100%（C0 48 · C1 1 / N 49，申报应用 {approval 14, asset 12, pm 12, shop 11}）·
EIR 0% · GCR strict 66% / broad 98%（53 条 delivered）· PTR **56%（5/9 有包）**——approval、asset.core、shop.core、leave.core、pm（core+visuals+demo 三包，requires 链）并自铺底；干净目标复验全部贡献文件与源 `.modu` 逐字节一致（断言在 `verify:pack`）。
`*-uat` 视为环境副本，不进 PTR 分母。

### 9.7 第三业务域数据点：资产借还与盘点（2026-11-18）

第二域（审批）之后按任务卡 O4 补第三域验证：`examples/asset`（资产台账 + 借还 + 盘点），
目标是把「原语真的通用」从两域证据变成三域证据，并反向检验 O1 的 ZCR 100% 不是幸存者偏差。

| 指标 | 数值 | 读法 |
|---|---|---|
| ZCR | **100%**（12/12，全部 C0） | 12 条需求：3 页面 / 6 命令（含 batch）/ 1 状态机 / org 档范围 / 种子 / 测试 |
| EIR | 0% | 无 C2/C3 |
| **KCR** | **0**（本轮零平台源码改动） | 撞到的表达力摩擦（见下）是文档级说明，不是缺口——台账未新增任何条目 |
| PTR | 5/9 = **56%** | asset.core 入包；PTR 首次过 50% 目标线 |

**三个表达力发现（写进 `examples/asset/README.md`，不进缺口台账）**：

1. MBEL 的 `concat` 是**数组内置函数**（expr-lang 语义），字符串拼接用 `+`；用 `concat("ST-", x, ...)`
   会得到 `EXPR_PROTOCOL_ERROR`——这是使用时误解，不是平台缺陷，文档写清即可。
2. 命令六槽管道里 **compute 先于 validate**：`entity.note` 这类可空列直接读会 `EXPR_UNDEFINED_VALUE`，
   表达式必须写 nil 守卫。这是既有语义，已在 README 写明。
3. DSL 权限用例要用 harness 桩（`setup.permission = "deny"`）且**单独成文件**——与普通用例同文件会污染。

**结论**：三个业务域（PM / 审批 / 资产）零业务代码成站，KCR=0 第一次在「新作者 + 新业务语义」下成立；
第三域没有撞出平台缺口，说明 O1 的 ZCR 100% 不是幸存者偏差（仍有边界：三域共用同一套实现与同一作者）。

**第三域第二波：运行态验证 + 四类未压原语面（2026-11-19）**。第一波只过了 check+test，没有起过 serve；
第二波在同一案例上补两件事：① 运行态全链走查（serve :5197 + hub :3307 + webhook receiver + 浏览器）；
② 把第一波没碰的原语面压满——调度（`asset.borrow.overdue-scan`）、附件通道（`receipt` file 列 +
Upload `mode:"server"` + `asset.receipt.set`）、图表物料（`asset-overview` 页：Chart + `resource.list`
服务端聚合）、事件外联（`integrations.json` 订阅三个状态事件 → bearer `tokenRef` webhook）。
N=12→16 仍全 C0（ZCR 100%），49/49 用例，`asset.core` 包升 0.2.0（32 贡献文件，verify:pack 逐字节对拍过）。

| 指标 | 数值 | 读法 |
|---|---|---|
| ZCR | 100%（16/16 全 C0） | 四条新需求（调度/附件/图表/事件外联）零一例外全落在既有原语 |
| EIR | 0% | 无 C2/C3 |
| **KCR** | **0**（两波累计零平台源码改动） | 运行态撞出的四个坑全部是**案例配置修复**，不是内核改动 |
| PTR | 5/9 = 56%（不变） | asset.core v0.2.0 随第二波重物化，干净目标对拍逐字节一致 |

**运行态的真正收获是 harness 语义缺口的第三块拼图**：审批域 G13（decimal 字符串化）之后，本波再撞两块——
**隐式 uuid 主键**（insert 写业务单号 / update 按单号定位：内存库全绿、真库 22P02）与 **timestamptz 参数化**
（`now()` 的 epoch-ns 写 datetime 列：内存库全绿、真库 `Invalid time value`）。三者同族：「DSL 测试全绿 ≠
运行态可用」，已登记 `gap-20261119-asset-harness-uuid-pk` / `gap-20261119-asset-harness-datetime-timestamptz`
（open，C4 lint 候选）；另有 `gap-20261119-asset-menu-not-refreshed-after-login`（登录后菜单不重算，open）。
案例侧全部以配置修复闭环（insert 不写 id / update 改 `where` 业务键 / datetime 收字符串 / 种子裸数组 +
带 `org_id` 不带 `id` / `resources.include` 数组 / Drawer `open` 必填），纪律写进案例 README——
**这正是「运行态走查是案例交付的一部分」的实证**：第一波宣称的 12 条需求里，种子铺底与 org 档数据范围
两条在真库上实际是不成立的，只有起过 serve 才暴露。

**走查通过面**（全部真库/浏览器证据）：登录（org 档 JWT）→ 总览页（4 计数卡 + 服务端聚合柱图/饼图）→
借还页（逾期 tag、行内 `when` 门控、凭证抽屉 `open` 契约）→ 借出/归还（状态机流转 + 事件外发，receiver
两次收到、Bearer 过验、outbox 零死信）→ 逾期扫描（batch 回写、真库标记对错各一）→ 盘点扫描/确认 →
调度手动触发（`POST /api/schedules/:id/run`）→ `/health` observability（schedulerLeader / configReload
generation 无拒绝）。

## 10. 风险与反模式

| 风险 | 表现 | 对策 |
|---|---|---|
| 元模型爆炸 | 每种需求都想造新 DSL/新类型 | 两应用规则；类型预算；季度评审；优先组合而非新增 |
| DSL 变成编程语言 | 条件/循环/变量/函数越来越多，最终不可校验 | 有界 DSL；命令不循环/不并行；复杂逻辑走 C2/C3 |
| 通用引擎性能退化 | 查询编译/视图渲染/包加载变慢 | 查询 AST 编译 + 缓存；分页/游标；性能预算进 `verify:perf` |
| 包蔓延/版本矩阵 | 每个客户一个包，升级即地狱 | 包只做通用能力；客户差异进 config/项目覆盖；`packs.lock` + `minPlatform` |
| 安全边界被 C1 绕过 | 数据包里藏脚本/任意 URL | 数据包禁止代码；脚本只走 C2；URL/凭据仍走集成白名单 |
| AI 生成不可控 | agent 直接改内核/写坏 spec | 动作空间限制 + `plan_composition` + 校验/测试 + 提案通道 |
| 契约漂移 | 新原语破坏旧 spec | 六契约面 + 版本协商 + 弃用周期 + 金丝雀兼容 harness |
| 「通用」变成大杂烩 | 原语里塞业务默认值 | descriptor 只描述语义；业务默认值进包/项目配置 |
| 伪通用 | 只有 PM 成立的「通用」原语，换个业务域就废 | 跨域复用检查（§9.3）；两应用规则；换域名演练 |
| 指标造假 | ZCR 只统计容易的页面 | 需求台账按「用户可见需求」计数；KCR 按平台路径 diff 计数；审计抽样 |

**明确不做**：
- 不做运行时第三方插件市场/任意 npm 安装（与单二进制/稳定冲突）。
- 不做 BPMN 全量流程设计器（外部 workflow，铁律 8）。
- 不做任意 JS/CSS/HTML 进 spec（不可校验、XSS 面）。
- 不做「一个应用一个内核分支」。
- 不追求 100% 零代码；追求「C5 = 0 / 应用」。
- 不把 `notify` / `print` / `kanban` 继续做成「平台 feature + 应用配置」的两不像；要么原语 + 包，要么 C3。
- 不把 PM 的业务词（任务/项目/里程碑）写进内核；它们只能出现在数据包、模板、种子、示例里。
- 不做只服务一个行业的「伪通用原语」；宁可先放在数据包/脚本里，等第二个行业验证后再抽象。

---

## 11. 立刻可做的十二件事（本周/下周）

1. **建台账**：✅ 第一版已落 `platform/gaps.json`（35 条）+ `verify:gaps` + MCP `list_capabilities`；下一步补 `modu gap`（📋 规划中）/ `report_gap` 的收单入口。
2. **定基线**：统计 PM 当前需求数、C0/C1/C2/C3/C4/C5 分布、平台源码改动数；发布基线报告。
3. **加能力目录**：✅ 第一版已落 `platform/catalog.json` + MCP `list_capabilities`（覆盖字段/视图/动作/逻辑/权限/运维/包/产品）；下一步补 `describe_capability` 与生成式文档。
4. **修四个纸割**：G1 日期函数、G6 可选列、G7 空信号跳取、G8 写后默认失效缓存；每个加一条门禁。
5. **冻结按应用加 feature**：新 feature 必须先有 gap 记录 + 两应用论证；现有 feature 标注重分类（C4/C1/C2/C3）。
6. **抽出 `pm.core` 骨架**：先抽模型/权限/菜单/菜单/测试，不追求一次到位；用 `modu pack`（📋 规划中）原型验证合并/覆盖。
7. **加 M2M + 用户资源**：✅ 已落（连接表迁移 + `modu_iam.user/org` + DataForm relation / DataSelect multiple + IF-7 替换配方）；下一步做「自动 relation persist step / 配方模板」减少手写两段 persist。
8. **加查询 DSL 第一版**：✅ 过滤算子已落（`where` → server 查询串）；下一步补同字段 AND、`isNull` 与 join。
9. **做一次零代码演练**：给 PM 加一个「按成员过滤任务」需求，只允许 C0/C1；记录失败点。
10. **把指标进 CI/看板**：ZCR/KCR/EIR/PTR；每次发版打印；连续两季 KCR=0 才算达标。
11. **做第二业务域对照**：选 CRM/审批/资产之一，用同一套原语 + 包走一个最小闭环；只允许 C0/C1，失败点进台账。这比再做一个 PM 页面更能证明「平台通用」。
12. **做一次 clean-room 产品演练**：干净目录 → `modu new` → 装包 → `serve/hub` → 登录 → 停用/重启用 → 升级/回滚；全程记录「有没有碰源码」。

---

## 12. 附录

### A. 指标公式

```
需求总数 N = 应用构建中「用户可见需求」的条目数（按页面/命令/规则/自动化/权限/报表计）
ZCR = (C0 + C1) / N
KCR = 归因到应用 A 的平台源码改动提交数 / 应用数
GCR = 由 C4 通用原语关闭的 gap 数 / 已关闭 gap 总数
PTR = 使用至少一个共享包的应用数 / 应用总数
EIR = (C2 + C3) / N
```

### B. 类型完备性检查清单（季度自评）

- [ ] 数据：标量 / 枚举 / 字典 / 1:1 / 1:N / N:M / 文件 / 计算 / 汇总 / 用户 / 组织 / 软删除 / 历史
- [ ] 视图：table / list / detail / form / board / calendar / gantt / timeline / tree / map / dashboard / wizard / master-detail
- [ ] 动作：read / create / update / delete / transition / assign / notify / print / export / import / bulk / invoke
- [ ] 逻辑：表达式 / 规则 / 命令 / 状态机 / 自动化 / 调度 / 集成 / batch / 审批
- [ ] 权限：角色 / 权限码 / 五档 scope / 关系 scope / 字段策略（含 mask）/ 记录 ACL / 分享
- [ ] 运维：附件 / 通知 / 模板 / 打印 / i18n / 主题 / 审计 / 备份 / 搜索
- [ ] 组合：数据包 / 绑定包 / 配方 / 覆盖 / 锁文件 / 测试
- [ ] 作者：能力目录 / 规划 / 解释 / gap 台账 / 校验 / 预览 / 测试
- [ ] 可插拔：字段/视图/动作/逻辑/渠道/存储/认证/数据源/打印/搜索插槽的 descriptor + 派生注册表
- [ ] 产品化：干净安装 / 升级 / 回滚 / 停用 / 白标 / 多应用 / 支持矩阵
- [x] 通用性：PM + 审批 + **资产**三域复用同一原语（2026-11-18：审批域对照见 §9.6，资产域见 §9.7；ZCR 100%、0 行业务代码、C5=0；第三域 KCR=0）；CRM / 工单待第四域验证

### C. 与现有文档的关系

| 文档 | 关系 |
|---|---|
| `platform-feature-modules.md` | 本方案把 feature 降级为 C4/C1 的一层；保留三级开关与 FEATURE_* 校验 |
| `project-extension-contract.md` | 本方案把 T1/T2/T3 映射为 C2/C3/C4/C5；新增 C0/C1 数据包层 |
| `platform-stability.md` | 本方案依赖六契约面与版本协商；新增能力目录与 gap 台账 |
| `platform-capability-matrix.md` | 本方案新增「需求覆盖矩阵」，与「能力存在矩阵」互补 |
| `materials-gap-analysis.md` | 本方案把「物料数量」转为「视图类型 + 字段渲染 + 配方」 |
| `business-logic.md` | 本方案保留命令六插槽与状态机，新增 automation/approval/batch header |
| `project-model-and-programmability.md` | 本方案扩展模型字段/关系/计算列/查询 DSL |
| `examples/pm/README.md` | 本方案的实证样本；G1–G9 是第一批 gap 条目 |

### D. 术语

- **原语（primitive）**：平台定义的一种通用能力类型（字段/视图/动作/逻辑/策略/运维）。
- **描述符（descriptor）**：原语的 schema + 语义 + 权限 + 示例 + 测试 + 版本。
- **数据包（solution pack）**：只含配置的解决方案包，可安装/覆盖/升级。
- **绑定包（capability pack）**：含通用原语实现的平台包，随二进制发版。
- **配方（recipe）**：常见页面/视图组合的模板。
- **gap**：应用需求无法用现有能力表达时留下的结构化记录。
- **C0–C5**：本方案的五级交付阶梯（配置/数据包/脚本/外部服务/平台能力包/内核）。
- **ZCR/KCR/GCR/PTR/EIR**：零代码比例/内核改动率/通用化关闭率/包复用率/扩展发生率。
