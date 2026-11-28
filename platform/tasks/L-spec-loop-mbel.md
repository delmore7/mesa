# 任务 L（交主会话 / 后端 agent）：spec.json 闭环 + mbel 边界约束加固

> **状态：L1–L4 已并入 `M-server-truth-plan.md` 的 P3.5，不再单独排期**；L5（0.4 vendor swap 预置）仍独立挂起等 mbel 0.4；L6（host step）改为复用现成 `plugin` 槽步，详见 M 卡 §1.1 与 P4。
> 本卡保留为 mbel 边界的口径来源与逐条实施细节，条目以 M 卡为准。
>
> 规划出处：modu `docs/requirements/business-logic.md` §3.2 / §3.6 / §9 · mbel `docs/proposals/0002-modu-host-import.md`（P5 modu handoff）+ `0002-review-2026-11-03.md` + `0002-implementation-plan-2026-11-03.md`
> 前提：mbel 侧 P0–P4 已收口（2026-11-03）；modu **不等 0.4**，纪律先上，版本后换
> 泳道：主会话（校验层 + 文档）；建议 4 个 PR 串行合入；不 commit
> 闭环定义：**spec 声明 → 校验（MBEL 三查 + 数值纪律）→ 执行 → 报告**。本轮只补 mbel 明确不管、只能宿主执法的那一层。

## 前提：mbel 已定、明确不改（只读，不要改）

| mbel 裁决（2026-11-03） | 对 modu 的硬约束 |
|---|---|
| 点号命名空间 `$host.hashPassword` 永不做（词法决定；`a.b` 恒为成员访问） | 只能用单 token `$hash_password`；host 能力走 **M1 host step**，不进表达式 |
| (d1) 整数精确 JSON 输入已落 mbel [Unreleased]，界 **±(2^53−1)**；`5` 与 `5.0` 不可区分、都成 `IntVal` | 下一次 vendor swap 才生效；当前 0.3.7+M1 仍是 double —— **纪律先上，不赌版本** |
| (d2) 除零报错 **否决**，Decision 3 = (i)，`/` 永远 `+Inf`（`1/0 = +Inf` 是双引擎 parity 锚点） | `x/y > 0.5` 且 `y == 0` 判 **真** → `y != 0` 守卫是**永久纪律**，只能 modu lint 执法 |
| (c) 混合 decimal 具名触发延后（三条业务信号同时满足才做）；(b) 全语言 decimal **非目标** | 钱走**最小整数单位** ≤2^53；语言层永远不替 modu 管列类型 |
| 检查器 **env-blind**：env/成员读恒 `UnknownN`，`CheckCtx` 无列类型通道 | **宿主 schema 感知 lint 是唯一执行点**，不是可选辅助 |
| M2 import 通道默认不追（mooncry@0.95.0 原生 argon2id 可用） | 哈希留在 M1 host step；不变量绝不依赖 host 调用 |
| `%` 除零已报错；`/` 是唯一缺口；int∘int 乘法 silent wrap（Go parity）已接受并文档化 | lint 只报 `/` 与 float 语义，不重造数字类型 |

**一句话**：mbel 明确不改的七件事，全部落在「语言管不了数据」这条线上。所以 modu 侧不是补功能，是**建执法层**。

## 闭环缺口（现状 → 目标）

| # | 缺口 | 现状 | 目标 |
|---|---|---|---|
| 1 | 数值纪律无执法 | `logic/validate.ts` 只做语法 + 引用 + 内联阈值；`sum`/`avg`/`/`/`**` 落在 decimal 列、float `==`、未守卫除法全部放行 | 新增 AST 级数值 lint，**必须**进 `verify:logic` |
| 2 | 错误位置不透传 | `errorCodes.ts` 按子串映射，位置信息丢弃；compile 错误还带多行 caret 块 | 解析 `parse error at L:C: msg` / `msg (L:C)`，剥离 caret 块，位置进 issue `at` |
| 3 | builtin 影子治理不完整 | `functions.ts` 无保留名清单，项目函数可覆盖 `upper`（`len` 不可覆盖是特例） | 硬编码保留名清单，冲突即拒，汇入 `modu check` |
| 4 | 规则写作纪律未落地文档 | business-logic.md / dsl-guide.md 无「最小整数单位 / `y != 0` / 不 `==` float」 | 写进规则写作节，与 lint 提示同口径 |
| 5 | 0.4 conformance 未预置 | 只有 0.3.7 语料 | 先把 P2a 锚点镜像进 modu 语料，**swap 前合并** |
| 6 | （可选）M1 host step | 命令管道无 `host:` 槽步 | 平台白名单 host step；项目文件含 `host:` 即拒 |

## 分期

### L1 — 数值纪律执法层（M0-3，核心，最高优先）

> 这是评审的**中心治理点**：`M0 item 3 的 TS warning 是机制本身，不是可选辅助`。

1. 扩展 `ValidateLogicOptions`：现有 `models?: ReadonlySet<string>` 只有表 id，不够。新增列类型解析
   （建议 `columnType?: (resource: string, column: string) => "decimal" | "number" | "int" | ... | undefined`，
   或 `schema?: ReadonlyMap<string, ReadonlyMap<string, ModelColumnType>>`），从 `models/types.ts` 的
   `ModelColumnType`（**已含 `decimal`**，任务 H 落地）取类型。
2. 在 `checkExpression` 后追加 AST 扫描（复用 `astTree`，**不用正则**）：
   - `DECIMAL_ACCUMULATION`：`sum` / `avg` / `**` / `/` 的操作数解析到 `decimal` 列 → **error**
     （钱不能用 double 累加；例外口径必须显式豁免，不许静默）。
   - `FLOAT_EQUALITY`：`==` / `!=` 两侧任一为浮点计算结果 → **warning**
     （`0.1 + 0.2 == 0.3` 恒假）。
   - `UNGUARDED_DIVISION`：`/` 的右操作数不是「已证明非零」的形态（`y != 0 && ...` / `y > 0`）→ **warning**
     （`y == 0` 时 `x/y > 0.5` 判真，Decision 3 = (i) 下的永久风险）。
3. 三条规则都给出可操作 hint（引用 `params.<key>`、改最小整数单位、加 `y != 0`），**不阻断存量**（先 warning，
   确认为硬错误的分档在实现时按实际误报率定，口径写进代码注释）。
4. `verify-logic.ts` 新增一节（fixtures 先红后绿）：
   - decimal 列 `sum` → 命中；最小整数单位 + 显式 `y != 0` → 干净；
   - float `==` → 命中；整数 `==` → 干净；
   - `x / y` 无守卫 → 命中；`y != 0 && x / y > 0.5` → 干净；
   - 非 decimal 列的正常聚合**不得**误报（防噪音化）。

**边界**：只改 `packages/core/src/logic/validate.ts`、`logic/types.ts`（选项类型）、`scripts/verify-logic.ts`；
若需 schema 解析辅助，可新增 `logic/numlint.ts`。不改 `models/*` 实现、不改 `spec/catalog.ts` 结构。

**验收**：`npm run verify:logic` 全绿（含新节）；`npm run typecheck`。

### L2 — 错误位置透传（M0-1）

1. `packages/core/src/mbel/errorCodes.ts`：新增两个解析器
   - `parse error at L:C: msg`（parse 期）；
   - `msg (L:C)` + **多行 caret 块**（`\n | src-line\n | ...^`，`expr/eval.mbt:147-168` `positioned()`）
     —— **必须剥离** caret 块，映射后的 message **不得内嵌源码行**。
2. 返回结构从 `MbelErrorCode` 扩为 `{ code, message, position?: { line, column } }`；
   `checkMbel` / `checkExpression` 把 position 写进 issue 的 `at`（沿用 `batch.shape` 的 `at` 约定）。
3. `verify-logic.ts`：断言 `1 +` 的位置可解析、message 无 `| ` 源码行、`ghost > 1` 的未知名位置正确。

**边界**：只改 `mbel/errorCodes.ts`、`mbel/bridge.ts`（透传 position）、`logic/validate.ts`、`scripts/verify-logic.ts`。

### L3 — builtin 保留名兜底（M0-2）

1. `packages/core/src/mbel/functions.ts`：硬编码保留名清单（与 `conformance.ts` 语料同源维护），
   `parseFunctionsFile` 拒绝项目函数与保留名冲突，失败进 `validateBundle` → `modu check`。
2. 文档化既知不对称：`upper` 可影子、`len` 不可（standard 方言特殊路径，`builtin/builtin.mbt:617`）——
   一行注释，不修语言行为。
3. **退役条件**：mbel 0.4 若捆绑 0001-P4 strict 注册（Decision 6 未裁决）或 `describe_builtins` 落地，
   同一 PR 删本清单。

**边界**：只改 `mbel/functions.ts`、`scripts/verify-logic.ts`。

### L4 — 规则写作纪律入文档（P5-2/3）

1. `docs/requirements/business-logic.md` 规则写作节补三条**永久**纪律：
   - 钱以**最小整数单位**进入表达式（分/厘），≤ 2^53；展示层再解析。
   - 除法必须显式 `y != 0` 守卫（Decision 3 = (i)，不是临时补丁）。
   - 不对浮点计算结果做 `==` / `!=`；比较用区间或整数。
2. `docs/dsl-guide.md` 表达式一节同步一句「MBEL 不管列类型，数值纪律由 `verify:logic` 的 lint 执法」。
3. 口径与 L1 的 hint 文案**逐字一致**，防两处漂移。

**边界**：只改上述两份文档；**必须**过 `verify:docs`（D1–D4），不新增门禁实名。

### L5 — 0.4 vendor swap 预置（等 mbel 0.4 发布，本轮只做准备）

1. 先把 P2a 锚点**镜像**进 `mbel/conformance.ts`（**swap 前合并**）：
   env 整数 → `IntVal`、`5`/`5.0` 不可区分、边界 `9007199254740991`→int / `9007199254740992`→float、
   `sum` int/float、int∘int wrap、跨类 `==`。
2. swap runbook（单 PR，按序）：新 wasm → `kernel.ts` 版本常量 + sha256 → 合并语料 → 若 0.4 含 strict 则退役 L3 清单
   → `verify:logic` 全量 + `check:boundaries` → 删旧 wasm。**无新旧并存**。
3. **本轮不执行 swap**（0.4 未发布）；只把语料与 runbook 写进任务卡备注。

**边界**：只改 `mbel/conformance.ts`（追加）+ 本卡；**不动 wasm / kernel 常量**，直到 0.4 落地。

### L6 - M1 host step（已并入 M 卡 P4，改用 plugin）

> 2026-11-03 实测修正：`$host.hashPassword("x")` 与 `host.hashPassword("x")` 在 0.3.7 内核里均返回
> `method call 'hashPassword' is not supported on data values (expr cut: Go-reflection methods)`；
> 词法上 `$` 合法（`lexer.mbt:243`）而 `.` 不合法，所以点号命名空间在语法层就被判成成员访问。
> 单 token `host_hashPassword(` 语法合法但 UDF body 只能是 MBEL 表达式，调不到宿主代码。
> 结论：**不新增 `host:` 槽步形态**，直接复用现成 plugin 机制。

1. 服务端 `registerLogicPlugin("host.hashPassword", handler)`（`logic/command.ts:50` 已有注册表与分发）。
2. base 逻辑里写 `{ plugin: "host.hashPassword", with: { password: "$in.password" }, into: "derived" }`。
3. `validate.ts` 把「项目文件声明 `host.` 命名空间的 plugin」判 **error**（现成的 `PLUGIN_UNREGISTERED` 只是 warning，防遮蔽不能停在 warning）。
4. `parseFunctionsFile` 拒 `host_` 前缀与 base 函数名，与 L3 同一份保留名清单。

**边界**：`logic/command.ts`（注册调用方）、`system/logicBase.ts`、`logic/validate.ts`、`mbel/functions.ts`、`verify:logic`；**不动 mbel**。

## 不做的事（与 mbel 裁决对齐）

- 语言侧 decimal（`DecVal` / `Nature::DecN`）—— 非目标，等具名触发。
- 除零报错 —— 已否决；只做 modu lint + `y != 0` 纪律。
- 点号命名空间 / `$host.x` —— 永不做；host 能力只在槽步。
- 任意精度 / bigint —— 不存在；>2^53 仍 double。
- 让检查器管列类型 —— 结构上不可能；不要在 `logic/validate.ts` 里假装能做到。
- 用正则替代 AST 做数值 lint —— 会漏 `(a/b)` 嵌套与管道形态。

## 验收门禁

```
cd /Users/dexter/WorkBuddy/Worktrees/modu/main-b80b6a00
npm run typecheck
npm run verify:logic      # L1/L2/L3
npm run verify:docs       # L4
npm run verify:check      # validate_spec / modu check 链路不回归
npm run check:boundaries  # mbel seam 仍单点
```

L1/L2/L3 交付需附：**先红后绿**的门禁输出（每条规则的命中与不命中各一例）。
L4 交付需附：`verify:docs` 输出。
L5 只交付语料 diff + runbook 段落，不跑 swap。

## 需要拍板

1. **范围**：「spec.json 闭环」= 系统骨架 spec → 命令管道（本卡 L1–L6），还是仅 `logic/validate.ts` 的
   数值 lint（L1–L4）？默认按前者排，L6 标注可选。
2. **L1 分级**：`DECIMAL_ACCUMULATION` 直接 **error**（挡住钱用 double），还是先 warning 观察一版？
   默认 **error**（评审口径是「必须、是机制本身」），存量误报用显式豁免表处理。
3. **L6 是否纳入本期**：默认**不纳入**（D3 的 host step 属 P4，独立排）。
