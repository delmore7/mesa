# modu DSL 操作语义（SEMANTICS）

> 状态：✅ F0（dsl-testing-and-formal.md §3.1）
> 定位：DSL 各层**语义契约的集中陈述**——TLA+ 模型（`formal/pipeline.tla`）、TS 穷举模型检查
> （`scripts/formal/model-check.ts`）、性质测试（`scripts/formal/pbt.ts`）与一致性语料
> （`packages/core/src/mbel/conformance.ts`）都以本文为共同规约。
> 实现文件的注释仍然权威；本文负责把散落的语义集中成可引用、可检验的形式，
> 并**显式记录语义陷阱**（每条陷阱都有对应的模型不变量、性质或语料锚点守着）。
> 更新纪律：改实现语义必须同步本文与模型；改模型必须先于实现（断言先写）。

---

## 1. 值表达式（页面层管道，`spec/expr.ts`）

### 1.1 形状规则

1. 一个值表达式**至多一个主算子**（`$state/$signal/$event/$template/$cond/$computed/$expr`）。
2. **未知 `$` 键一律报错**（校验期 `exprKeyErrors` + 运行期 `resolveValue` 双重）。
3. **修饰键**（`$default`、`$then`、`$else`，以及 `$expr` 的普通键 `env`）依附于主算子：
   - `$default` 只跟 `$state`/`$signal`；`$then`/`$else` 只跟 `$cond`；
   - 修饰键单独出现（无主算子）→ 错误；配错主算子 → 错误。
   - ⚠️ 历史缺陷（2026-10-30 由 DSL 测试首跑抓到并修复）：运行期曾把修饰键误判为未知算子——
     `$cond` 带 `$then/$else`、`$state` 带 `$default` 在运行期必抛错，而静态校验器放行。
     守卫：性质 P2（全性）+ 测试工件 `expressions/page-expressions.test.json`。
4. **职责分界**：`$state/$signal/$event/$template` 是**管道**（值从哪来，纯取数无运算）；
   `$expr` 是**计算**（MBEL wasm）。`$expr` 的 `env` 必填且显式，env 的值本身是管道表达式
   ——**管道先跑、计算后跑**，单向依赖，计算里不得再套计算。
5. `$signal` 是 `$state` 的语义化别名：编译期展开为 `$state: "/__signals/<名>"`（`spec/signals.ts`）。

### 1.2 状态路径语义（readPath / writePath）

- 路径是 JSON-Pointer：`"/a/b"` 解析为**嵌套键** `state.a.b`；数组下标用数字段。
- **陷阱 1（已实测确认）**：spec 初始 `state` 若写成**指针风格的键**（`{ "/orgs": [] }`），
  该初值**不可达**——`readPath("/orgs")` 找的是嵌套键 `orgs`。生产 preset 一律用指针键写初值，
  值恰好都是 `[]`/`null`（与不可达等价），因此从未暴露。**语义上：初值键应理解为「声明用」，
  有意义的初值必须写嵌套键或经动作写入。** 守卫：页面测试 `org-directory` 的空筛选用例；
  **存量数据已提供迁移** `state.pointer-keys`（`spec/migrate.ts`，`modu migrate --apply`）。
- `writePath` 是**不可变写**：返回新根、浅拷贝路径上每一级，不变异输入。守卫：性质 P1。
- 陷阱 2：`signals[].initial` 经 `compileSignals` 落到指针键 → 同陷阱 1，初值不可达；
  组件广播（`setState` 走 `writePath`）后的值正常可读。

### 1.3 $computed

注册表制（`registerComputed`）：名字可静态枚举，函数必须纯（无副作用、无 I/O）。
未注册的名字 → `console.warn` + 返回 undefined（不抛错）。

---

## 2. MBEL 内核（`packages/core/src/mbel/`）

1. **方言锁定 standard**：类型化（`1 + "a"` → `EXPR_TYPE_ERROR`）；无 JS 降级；wasm 加载带
   sha256 校验 + 能力检测 + **一致性语料闸门**（语料不符 → 拒载，`MbelConformanceError`）。
2. **env 序列化**：env 整体 JSON 序列化后进 wasm。**陷阱 3：值为 `undefined` 的键会被丢弃**，
   规则里引用它 → `EXPR_UNDEFINED_VALUE`/`EXPR_TYPE_ERROR`（而不是「空值比较」）。
   写规则时对可能缺位的绑定用 `??` 兜底，或保证 enrich 步骤总能产出绑定。
3. **错误码表**（`errorCodes.ts`，与 `@workflow/expression-mbel` 一致）：
   `EXPR_SYNTAX / EXPR_UNKNOWN_NAME / EXPR_TYPE_ERROR / EXPR_UNDEFINED_VALUE / EXPR_NON_FINITE /
   EXPR_BUDGET_EXCEEDED / EXPR_TIMEOUT / EXPR_PROTOCOL_ERROR`。`$undef`/`$inf`/`$nan` 形状映射进前四类。
4. **时间语义（陷阱 4）**：v0.5.0 起 `now()` 与 `date()` **同为墙钟 epoch-ns**（宿主注入 Unix 毫秒
   BigInt，wasm 内部 ×1e6；2026-11-07 双端统一）。时间类规则仍推荐通过 env 显式传时间戳
   （如 `params.nowNs`）——这同时让求值可复现。语料锚点：`date("2024-01-01") === 1704067200000000000`、
   `duration("1h") === 3600000000000`、`now()` 为有限整数（不锚定值）。
5. **与文档不符的产物语义**（语料已锁）：数组计数用 `len(…)`，`count(…)` 对数组报错；
   谓词必须是 `.field` 形态（`items[.price <= 2]` 可用，裸 `.` 算术不可用）；管道 `|` 后只允许调用。

---

## 3. 规则（`logic/evaluate.ts`）

- **judge**：分支有序、**首个命中胜出**；全落空取 `default`；`default` 缺省且无命中 → `{hit: false}`
  （conclusion 为 undefined）。结论是任意 JSON。
- **compute**：单一表达式求值，可被 judge 与页面共用。
- **inputs 对齐**：表达式实际引用（`dump_ast` 采集）必须 ⊆ 声明的 `inputs`（校验器强制）。
- **确定性（性质 P6）**：同 env + 同 spec → 同结论。前提是时间显式入参（见 §2.4）。

---

## 4. 状态机（`logic/machine.ts`）

- `resolveTransition(machine, from, event, env)`：找 `from ∈ transition.from ∧ event` 匹配的**第一条**转移；
  不存在 → 抛错（含合法事件清单）；有 `guard` 时用调用方给的 env 求值，非 true → 抛错。
- `availableTransitions` = 同过滤不去重（保持 spec 声明序）；`transitionEvents` = 去重的事件名。
- **性质 P4**：结果与声明一致、可用事件 ⊆ 声明事件。校验器另查：`initial ∈ states`、
  from/to ∈ states、不可达状态、同 from 集合 + 事件重复。

---

## 5. 命令管道（`logic/command.ts`）

### 5.1 执行时序（形式化模型 `formal/pipeline.tla` 的语义基准）

```
权限（先于一切读写）→ 幂等检查 → beforeLoad → enrich（事务外，集成仅 read）
→ compute（事务外，零 I/O）→ [事务开始（每请求独立连接/事务）]
→ validate → decide → persist（声明式步骤）→ [提交 + 审计 + outbox]
→ afterCommit（事务外；失败不回滚，审计 retryable）
```

不变量 INV-1..7 见 `scripts/formal/model-check.ts` 文件头；双引擎（TS 穷举 + TLC）+ 实现回放（F3）守护。

### 5.2 绑定与引用

- 绑定环境由执行器累积：`{ input, params, entity, derived, decision, actor, org, …into 绑定 }`。
- **StepRef 是点分路径**：`$input.itemId` / `$derived.amount` / `$item`；与页面层 JSON-Pointer 互斥。
- **`$decision` 特判**：解析为 decide 的**结论字符串**（不是 Decision 对象）。
- **`$actor` / `$org` 由执行器盖章**：`$actor` = 认证后的操作者 userId（裸用即 id），`$org` = 其主组织 id
  （宿主从 IAM 的 `users[].orgId` 读，**不从请求体取**）。取不到时解析为 undefined → 写步骤 `STEP_REF_DANGLING`（失败闭合）。
- **into 落位**：`derived.*` → 派生结果；`decision`/`entity` 特判；裸名 → 绑定表。
- **persist 只能引用七个根**（input/entity/params/derived/decision/actor/org）——插槽裸名绑定对 persist 不可见（校验器强制）。
- **陷阱 5（decision 最后写生效）**：`decide` 在 `validate` 之后执行、整体覆盖 decision。
  校验规则经 `into: "decision"` 写入结论时，**不要同时放 decide 槽**；多条校验合并为一条
  judge 规则的有序分支（见示例 `measurement.create-check`）。

### 5.3 decision 语义

- 字符串结论：`auto`/`allow`/`true` → 放行；**其余一切值 → 拒绝**（`DECISION_REJECTED`，
  审计 `status: "rejected"` 并保留原始 `decision.value`，转人工由外部流程按审计承接）。
- 对象结论（`{ allow, level?, reason?, value? }`）：`allow: false` → 拒绝且 reason 进错误。

### 5.4 幂等与并发（模型检查的直接产出）

- 顺序语义：同幂等键第二次调用返回首次结果（审计 `replay`、零新调用、库态不变）。
- **并发语义（2026-10-30 补齐）**：幂等索引是 check-then-set，两个并发同键请求会同时穿过检查。
  执行器现在用**同步键占位**守卫（首请求执行期间占住键；并发第二请求等首请求到终态——
  成功则按重放返回首次结果，失败则按重试继续）；生产另有数据库唯一约束兜底（§3.4.9）。
  模型自检：`guard=false` 时 INV-2 **必须**可被违反（洞可演示），`guard=true`（约束 + 守卫）时
  全部终态为「恰一行 + {ok, replay}」。守卫：模型场景 1–3 + 回放并发断言 + 性质 P5。
- **乐观锁 CAS（2026-10-30，enterprise-hardening.md §2）**：`PersistStep.update` 的可选
  `ifVersion`（StepRef，解析为整数）给出即断言目标行当前 version 相等；不等 →
  `VERSION_CONFLICT`（可读 BizError，事务回滚，审计 failed）。行版本语义：首次写入 = 1，
  每次成功 update +1；`load`/`query` 返回的行携带 `version`（beforeLoad 可引用
  `"$entity.version"`）。模型：`formal/pipeline_version.tla`（INV-8：同快照双更新至多一次成功；
  CasGuard=FALSE 时丢失更新的洞必须可演示）；TS 场景 5/6 + PBT P7 + 回放 E/F。
- 首次执行**失败**不占幂等索引 → 同键重试合法（回放轨迹 D）。⚠️ 测试注意：幂等键必须用唯一
  reqId——同键第二次调用走 replay，会吃掉（绕过）CAS 用例。

### 5.5 预算与快照

- 预算按**每次执行**计：外部调用 ≤ 8 步、单次 ≤ 3s、链总 ≤ 10s（`CALL_BUDGET`）。
  模型取小常数（2）穷举。
- 每次 `ctx.call` 落快照（`integration_call_log` 同形）：回放与对账的唯一证据。
- 事务内（自己的事务窗口内）调用外部 → `CALL_IN_TRANSACTION`；`effect:"write"` 只允许 afterCommit。

### 5.6 错误码（命令层）

`COMMAND_NOT_FOUND / PERMISSION_DENIED / DECISION_REJECTED / STEP_REF_DANGLING / STEP_REF_MISSING /
STEP_REF_INVALID / VERSION_CONFLICT / RULE_MISSING / PLUGIN_NOT_FOUND / PLUGIN_FAILED /
SLOT_UNSUPPORTED_SHAPE / CALL_IN_TRANSACTION / INTEGRATION_MISSING / CALL_EFFECT_MISMATCH /
CALL_BUDGET_EXCEEDED / CHAIN_BUDGET_EXCEEDED / INTEGRATION_RUNNER_MISSING / CALL_TIMEOUT /
CALL_FAILED / COMMAND_FAILED / AFTER_COMMIT_FAILED`。
审计终态恰四类：`ok / rejected / failed / replay`（INV-4）。

---

## 6. 覆盖合并（`logic/merge.ts`）

| 算子 | 语义 |
|---|---|
| `merge`（默认） | 按 id 定位、逐字段覆盖 |
| `replace` | 整条替换（sealed 字段仍强制保留 base 值） |
| `extend` | judge 规则：`{ rules: { before/after: [分支] } }`；命令插槽：`{ slots: { <槽>: { before/after/replace } } }`（数组 = after） |
| `disable` | 显式关闭 base 条目（引用它 → `RULE_REF_DISABLED`） |

- **sealed 字段**：任何算子都不得改变（P3 守护）。
- 失配检测：指向已删 id → `OVERRIDE_TARGET_MISSING`；未知字段 → `UNKNOWN_FIELD`；disable 未知名 → `DISABLE_UNKNOWN`。
- **确定性（P3）**：同 base + 同 override 序列 → 逐字节相同的 bundle。

---

## 7. 页面动作运行时（`spec/runtime.ts`）

- 数据流唯一：动作取数 → 状态（不可变写）→ `$state` 读 → 渲染 → watch 联动。
- 安全默认：filter 任一值未就绪（null/undefined/""）→ **跳过整次查询**（除非 `allowUnsetFilters`）；
  watch 级联深度上限 8；写动作默认拒绝（`isWritableDataSource` 白名单制）。
- `command.invoke` 未注入执行器 → 零副作用记日志（不发请求、不改状态）。

---

## 5.7 outbox 投递语义（enterprise-hardening.md §5；本轮定义 + 字段占位，投递器随后继）

- outbox 是**事务内事件 → 外部系统/内部订阅方**的桥：本地事务写事件行 + 异步投递，弥合
  「业务事务成功」与「外部最终收到」的原子性缺口（铁律 8 事件集成的通道）。
- **至少一次**：事件可能重复投递，**消费方必须幂等**（按 `event.name + payload 幂等键` 去重）；
- **按 name 分区有序**：同一 `event.name` 按 `created_at` 顺序投递，不跨 name 保序；
- **重试与死信**：失败指数退避，`attempts` 超上限（默认 8）→ `dead_letter = true` 人工对账；
- **投递器形态**：单实例进程内 loop → 多实例独立 worker（owner 连接边界同 workflow-server 教训）。
- 表字段已占位（`modu_outbox.attempts/last_error/next_attempt_at/dead_letter`）。

---

## 8. 测试工件语义（`scripts/dsl-test/`）

- 测试跑的就是生产执行器（同一批模块）；集成桩只响应 setup 显式声明的 id，
  完全不声明 → 生产默认零网络（`INTEGRATION_RUNNER_MISSING`）。
- 命令测试文件内用例**共享一个执行器 harness**（幂等/审计是执行器级状态，这正是被测语义）；
  要隔离请拆文件。页面/场景每个 flow 重建运行时。
- 断言匹配语义：对象为键子集递归匹配；数组除 store 行外整体深比较；store 行 = 每期望行
  子集匹配一行实际行且行数一致。页面 `expect.state` 的键是 JSON-Pointer（从实际状态树解析）。
