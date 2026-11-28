# mbel 审稿报告落地反馈：数值模型三条硬结论对 modu P4 的改变

> 状态：📋 反馈定稿（2026-11-03，待拍板项见 §5）
> **2026-11-11：§5 七项全部拍板，`lintLogic` 已落地并接入 `validateLogic`（见 §5.1）**
> 上游：mbel 仓库 `docs/proposals/0002-review-2026-11-03.md`（对 `0002-modu-host-import.md` 的审稿）
> 关联：[business-logic.md](business-logic.md)（§3.2 内核封装 / §12 vendor）· [logic-write-and-check.md](logic-write-and-check.md)（定义期三闸门）· [dsl-testing-and-formal.md](dsl-testing-and-formal.md)（§3.5 一致性语料）· [system-skeleton.md](system-skeleton.md)（P4 写闭环对象）
> 约束：本文只登记结论与计划，不改代码、不动其他文档。

## 0. 一句话

审稿不动 P4 的结构（logicBase / resolveLogic / merge / 表单走 /api/cmd / 差分 oracle 全部保留），但把 P4 里一件「可选品」升为**主体结构**：schema 感知 lint 从可选提示变为唯一执法点；另加两条书写纪律（除零守卫、浮点禁 `==`）与一处错误消息归一。

## 1. 采纳清单（改变 modu 做法的结论）

### ① checker 对数据结构性失明 → lint 从「可选」变「必做」（must-fix #4 / Part 1）

- **事实**（报告核验）：`EMember` 恒 `UnknownN`、env 裸名 `UnknownN`、`sum` 静态检查只验容器性不验元素性、`CheckCtx` 无列型通道——且这是**结构性**的：即使语言侧将来加 `DecN`，「decimal 列被 double 累加」依然不可执法，因为列读取对类型层不可见。宿主侧 schema 感知 lint 是**唯一**执法点，且是**永久件**（没有「等语言修」的退役条件）。
- **改变 modu**：
  - P4 的 validate warning 不再是可选 TS 提示，而是 lint 主体，接入**三个定义期闸门**（`logic_apply` 写入前、`modu check`、serve 启动同源校验——与「同一套校验」既有纪律一致）；
  - lint 覆盖 **sys base**（`logicBase.ts` 派生的 sys.* 表达式同过——平台自家不豁免）；
  - 发现进 mismatches 同通道 → `/health` 与 `modu check`（P4 已规划该通道，lint 搭车，不新开呈现面）。
- 与 ②③ 的关系：三条共用同一机制（dump_ast 拿 AST + 列型元数据），做一次全收益。

### ② 除零静默 ±Inf → judge 规则的真危害与 modu 的守法国（must-fix #3）

- **事实**：`/` 恒浮点、`1/0 = +Inf` 无错；判案规则 `x / y > 0.5` 在 `y == 0` 时 **Inf > 0.5 判真**。
- **modu 现状核对**（这是本反馈最重要的落地结论）：[bridge.ts](../../packages/core/src/mbel/bridge.ts) 的 `EXPR_NON_FINITE` 只拦「**结果形状**是 `$inf`/`$nan`」的求值——中间 Inf 参与比较后结果是**布尔**，现有守卫完全看不见。逐项评估报告引出的三个候选守卫：
  - **规则执行后非有限数检测**：对 `{expr, into}` 计算步骤有效（现状保留并加断言），**对 judge `when` 无效**——不能作为 ② 的执法手段；
  - **宿主步骤拦截**：不可行——表达式在 wasm 内单步完成，宿主无逐节点钩子（报告确认 `max_steps` 只数节点访问）；
  - **定义期 lint（modu 真正可行的执法点）**：经 `mbel/refs.ts` 同款 dump_ast 通道取 AST，识别 `when` / 计算表达式中的 `/` 与 `**`，要求同子句内存在分母的零守卫（AST 子树匹配「分母 != 0」），无守卫即 finding。mbel 0.4 d2（除零转错）落地后**此条降级退役**——它是过渡件，与 ① 的永久件分开记账。
- **纪律成文**（报告方案 a 的两条 guards，进规则书写规范）：除法必带分母守卫；计算浮点禁 `==` / `!=`。

### ③ JSON 边界把数字灌成 double → 「金额以最小整数单位」纪律的适用边界（must-fix #2）

- **事实链**：modu 侧 `serializeEnv`（`JSON.stringify`）→ wasm 侧 `json_to_value` 把**一切数字 → `NumVal(Double)`**（MoonBit core lexer 本可保 ≤2^53 整数性，被 mbel 丢弃）；输出侧 `IntVal → to_double()` >2^53 有损——且 modu 的 `interpret` 用 `JSON.parse`，**modu 自己的 JS 边界同样是双精度**（d1 要有收益必须两侧配对改，见 §4）。
- **纪律成立的条件与具体边界值**：
  - 双精度整数精确区间：|n| ≤ 2^53 = **9,007,199,254,740,992**（严格上界 2^53−1 = 9,007,199,254,740,991）；
  - 以分计：金额 ≤ **¥90,071,992,547,407.29（约 90 万亿元）** 时加/减/比较逐位精确；`sum` 聚合在累计总额不越 2^53 前逐位精确（env 元素全是 NumVal → double 累加器，但整数值的 double 加法在 2^53 内仍精确）。
- **失效场景与量级**（纪律在什么列规模上失效）：
  1. **列值域超 2^53**：PG bigint 值域 ±9.22×10^18，是 2^53 的 **1024 倍**——雪花 id（~10^18）、加密资产最小单位（wei：1 ETH = 10^18 wei，任何 ETH 级金额立即失效；satoshi ≈ 9×10^7 BTC 内安全）；
  2. **乘法**：两个 env 数相乘极易越界（10^10 fen × 10^9 件 = 10^19 > 2^53）——乘法之后的精确性无纪律保障，金额乘数量类计算应下推 SQL；
  3. **近似相等误判**（最隐蔽）：>2^53 后 ulp 变大（2^60 附近 ulp = 256），**两个不同的 bigint id 在表达式里 `==` 可能判真**——id 比较不得进表达式，归 persist/SQL 层；
  4. **输入侧无 schema 强制则静默失效**：`numeric(12,2)` 的元值直接进表达式 = 小数混进「整数单位」纪律，零报错。
- **受影响的列类**（modu 无固定 schema，按 introspection 列型分类）：`int8/bigint`（id、大计数）；`numeric/decimal(p,s)` 且 p−s ≥ 16（值域可越 2^53）；一切 s > 0 的 numeric（破坏整数单位纪律）；`float4/float8`（天然近似，禁 `==`）。
- **执法归属**：并入 ① 的同一个 lint——列型感知后按上表分类报 finding。

### ④ 编译期错误的 caret block（must-fix #6）——低成本采纳

- **事实**：compile 模式错误形如 `msg (L:C)\n | 源码行\n | ...^`。modu 核对：[errorCodes.ts](../../packages/core/src/mbel/errorCodes.ts) 是子串正则，**错误码映射不受影响**；但用户可见消息会把源码行嵌进 `modu check` / `logic_apply` 的逐条错误里。处置：透传前剥离 `\n | ` 起的后缀（保留 L:C），并加语料/单测锚住。

## 2. 不采纳 / 降级

| 条目 | 处置 | 理由 |
|---|---|---|
| (c) 混合 decimal（`DecVal` + `dec()`） | **降级为具名触发的延后项** | modu 无小数资金运算的硬需求；存储侧 PG numeric 才是真载体；边界协议（string-tagged）是 DSL 决策、0.x 级发布成本。触发词：利率/税率/外汇的精确小数运算需求出现之日 |
| (b) checker 级 `DecN` | **不采纳（永久）** | env 盲的 checker 只能推字面量类型——花大代价买到它本来忽略的东西；报告同判 |
| M2 导入通道 / mooncry 重估 | **与 modu 排期无关** | D3 已定案 SlotStep host 变体，不等 mbel；报告的 M2 表修正是 mbel 侧工作。仅记录：若 mbel 后续给出 wasm-native KDF builtin，modu 可把宿主函数换成 native——SlotStep 的 seam 保留即可，届时替换不动结构 |
| 0002 文档勘误（must-fix #1/#5/#7/#8） | **不落 modu** | 均为 0002 / mbel 侧的文档修正；modu 只消费审稿结论，本文即结论的 modu 侧登记处 |
| d1 / d2 立即跟进 | **不现在做** | 见 §4——0.4 发版时一次性换内核；d1 需 modu 配对改造才有收益 |

## 3. 计划改动（对 P4）

### 3.1 文件级清单

| 文件 | 动作 | 内容 |
|---|---|---|
| `packages/core/src/logic/lint.ts` | **新增** | `lintLogic(bundle, schemaInfo) → LintFinding[]`；复用 `mbel/refs.ts` 的 dump_ast 通道取 AST；三组检查：非守卫除法（`/`、`**`）、浮点相等（`==`/`!=`）、列型感知（bigint 越界、s>0 numeric、float 列）。纯函数、零网络、Node 可跑 |
| `packages/core/src/logic/validate.ts` | 修改 | 校验管线接 lint——`logic_apply` / `modu check` / serve 启动三处共用同一判定（与 logic-write-and-check.md §1/§2 的同源纪律一致） |
| `packages/core/src/system/logicBase.ts` | 相对 P4 原案补充 | sys.* 表达式同过 lint（dogfooding）；发现进 mismatches → `/health` 与 `modu check` |
| `packages/core/src/logic/merge.ts` | 原案不变 + 一处补充 | unremovable / 防遮蔽按 P4 原案；**补充**：防遮蔽名单需含 M0-2 保留内置名（与 mbel stopgap 同一份）与 sys.* 命名空间 |
| `packages/core/src/mbel/bridge.ts` + `errorCodes.ts` | 修改 | 消息归一：透传前剥 caret block；`codeFromMessage` 映射逻辑不动 |
| `packages/core/src/system/service.ts`（差分 oracle） | 补充 | 差分语料加边界用例：除零规则、聚合、>2^53 值——钉「oracle 与 sys.* 管道在**当前内核语义**下逐字节一致」；audit action 映射差分按原案 |
| `formal/mbel-corpus.json` | 补充 | 危险锚点：`1/0 → +Inf`、`(1/0) > 0.5 → true`（成文的当前语义，明知故犯地钉住）、`$inf`/`$nan` 结果 → `EXPR_NON_FINITE`。0.4 换内核时同 PR 更新 |
| 规则书写规范（business-logic.md §3.2 或 dsl-guide.md） | 待办 | 两条 guards + 金额最小整数单位纪律 + 2^53 边界值成文 |

### 3.2 验收条目增删

| 门禁 | 增删 |
|---|---|
| `verify:logic` | +lint 单测（三组检查各含正反例）；+caret block 归一断言；+`$inf`/`$nan` 结果形状 → `EXPR_NON_FINITE`（已有则确认覆盖） |
| `verify:system`（差分） | +边界差分用例（除零 / 聚合 / >2^53）；audit action 映射断言按原案 |
| `verify:provider` | +「定义期 lint 零网络」断言：schema 元数据取本地快照，lint 不发任何数据源请求 |
| `verify:check` / `verify:mcp` | 若 §5-1 拍板 lint 为 error 级：+「lint 不过拒写 / 非零退码」；warning 级则 +「warning 出现在 modu check 输出」 |
| 新脚本 | **不新增**独立 lint 门禁——schema 感知 lint 并入既有门禁（见 §3.2 各行），防门禁膨胀 |

### 3.3 守护项记账

唯一新守护是 lint 本身，分两类记账：**永久件**（列型感知，①③——语言侧永远补不上）与**过渡件**（除法守卫，②——0.4 d2 落地后降级为提示或退役）。差分 oracle 与语料危险锚点是换内核时的对账资产，先钉现值才有资格谈换。

## 4. 时序联动（mbel 0.4）

**modu 先做、不等 mbel**：

1. lint（①③）与除法守卫 lint（②）——P4 内完成；
2. 消息归一（④）——成本极小，立刻做；
3. 语料危险锚点 + 差分边界用例——先钉**当前**语义（含 `1/0 = +Inf` 判真这条），这是换内核的对账基线。

**0.4 发版后换 vendor wasm 的时机与前置条件（按序）**：

1. P4 lint 已稳定运行——先知道哪些项目在依赖旧语义，再谈换；
2. 从 tag **重建**产物（当前 vendor 即带三导出的重建版而非上游原生产物，同法炮制），新 sha256 + 尺寸写进 business-logic.md §3.2.2 基线表；
3. 一致性语料全绿（dsl-testing-and-formal.md §3.5 既有流程：换文件 + 改哈希 + 语料全绿，同 PR 显式注明理由）；
4. **d1 是配对改造，不是免费升级**：mbel 单方面上 d1 对 modu 零收益——modu 的 `interpret` 用 `JSON.parse`，modu 侧自己就是双精度边界；要拿到整数精确出参，`bridge.ts` / `conformance.ts` 需改 typed 读取。不配对就不换；
5. d2 落地后：除法 lint 降级或退役；语料与差分语料**同 PR 更新**（`1/0 → error` 改变被钉住的语义）；
6. 建议 d1 + d2 在一次 0.4 bump 同时拿，不分两次换内核（每次换内核都是全套 sha256 + 语料 + 差分对账成本）。

**modu 给 mbel 的输入**（拍板 §5-6 后转达）：parity-contract 倾向——modu 希望 `1/0` 转 error，这与 modu 既有立场（「非有限数不得作为业务结论」，bridge 的 `EXPR_NON_FINITE` 是同一哲学）一致。

## 5. 需 modu 拍板

| # | 决策点 | 选项与建议 |
|---|---|---|
| 1 | lint 严重级 | 全 warning（`modu check` 退码 0）vs error 级拒写。建议：先全 warning 观察噪声，列型类检查稳定后再分级收严 |
| 2 | schema 元数据来源 | `.modu/resources.json` 本地快照（可能陈旧；交付态自检零网络）vs 现场 introspection（新鲜；破零网络纪律）。建议快照 + 陈旧提示 |
| 3 | 除法 lint 策略 | 全量 warning（便宜、噪声大）vs AST 守卫识别（分母子树匹配 `!= 0` 守卫；精确、中成本）。建议 P4 先全量，二期升级 |
| 4 | 金额列声明方式 | lint 只认列型时「金额」无从判定（`numeric(12,2)` 可能是金额也可能是比率）。是否引入声明：命名约定（如 `*_fen`）或 models.json 标注（如 `unit:"minor"`）。不声明则 ③ 的执法只覆盖列型可见部分 |
| 5 | 大整数 id 进表达式 | 是否整体列为禁例（>2^53 列的 `==` 会误判相等——2^60 附近 ulp=256）。禁例取 warning 还是 error |
| 6 | d1/d2 倾向 | d2：是否向 mbel 明确「要 1/0 → error」；d1：确认「不配对改 bridge 就不拿」的立场 |
| 7 | lint 发现的呈现通道 | 并入 mismatches（`/health` + `modu check` 现成）vs 独立 findings 列表。建议并入，少一个概念 |

### 5.1 拍板结论（2026-11-11）

| # | 拍板 | 落地形态 |
|---|---|---|
| 1 | **全 warning**，不改 `modu check` 退码 | `lintLogic` 的每个 finding 都是 `severity: "warning"`；列型类检查运行一段时间、噪声可估之后再谈分级 |
| 2 | **本地列型快照**，lint 零网络 | `LintOptions.columnTypes`（`schema.table.column` → PG 类型串）+ `entityTable`；不传就只跑除法守卫。交付态自检不发任何数据源请求（`verify:provider` 的零网络纪律不破） |
| 3 | **全量 warning**，不做 AST 守卫证明 | 守卫用「同一表达式内存在 `分母 != 0` / `分母 > 0` / `0 < 分母`」判定；同子句即可，不做跨子句数据流。0.4 的 d2 落地后此条退役 |
| 4 | **不引入金额声明**（不加命名约定、不加 models 标注） | 判据只用列型：`numeric` 且 `s > 0`，或 `p−s ≥ 16` 即提示。代价是 `numeric(12,2)` 的比率列也会被提示——按「宁可提示也别漏金额」接受 |
| 5 | **进表达式即 warning**（不列 error 禁例） | `int8/bigint` 出现在任何表达式 → `LINT_BIGINT_IN_EXPRESSION`。存量项目可能真的在用 bigint 做小计数，禁例会把它们一刀切死 |
| 6 | **d2 要「除零转 error」；d1 不配对改就不拿** | 立场写进本文（§4 第 4/5 条），转达走上游仓库 issue/PR（不由 modu 侧代发）；换内核仍按 §4 的六步 |
| 7 | **并入既有通道**，不新开 findings 列表 | `validateLogic` 把 lint 结果折进 `warnings`（`/health` 与 `modu check` 本来就展示 warnings）；不新增门禁脚本 |

**实现落点**（对应 §3.1 的文件级清单）：

| 文件 | 状态 |
|---|---|
| `packages/core/src/logic/lint.ts` | ✅ 新增：`lintLogic(bundle, {columnTypes, entityTable}) → LintFinding[]`，三组检查（除零守卫 / 浮点相等 / 列值域与标度），AST 走 `mbel/refs.ts` 的 `astTree` |
| `packages/core/src/logic/validate.ts` | ✅ 校验管线末尾调用 lint（`logic_apply` / `modu check` / serve 启动三处同源），内核未就绪时报 `LINT_SKIPPED` 而不是「没问题」 |
| `scripts/check-boundaries.mjs` | ✅ `logic/lint.ts` 进 `CORE_SERVER_SAFE`（validate 的同源件，必须在白名单闭包里） |
| `packages/core/src/mbel/bridge.ts` | ✅ `stripCaretBlock`：compile 错误的 caret block 只留带 `(L:C)` 的第一行（错误码仍按原文子串映射） |
| `scripts/verify-logic.ts` §23 | ✅ 20 条断言：三组检查各含正反例、守卫方向、常量分母不报、列型未知不报、`params` 不当列、通道落 warnings、定位可跳转、caret block 归一 |

> 仍欠：`formal/mbel-corpus.json` 的危险锚点补充（`1/0 → +Inf`、`(1/0) > 0.5 → true`、`$inf/$nan` 结果 → `EXPR_NON_FINITE`）。这是换内核时的对账基线，属于独立小件。
