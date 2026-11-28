# DSL 可测试性与形式化保障（方案）

> 状态：✅ **全量实施（2026-10-30，含 F5 与断言 13）**；F5 的 studio 入口已随 headless 收敛删除（2026-11-01），CLI/MCP 入口保留。
> F5 落地：runner 核心移入 `@modu/core/dsltest`（浏览器安全、QueryClient 注入、Node/ studio 同一实现）；
> 原 studio「DSL 测试」页（`#/dsl-tests`，项目模式读 `.modu/tests/`）已随 studio 删除，现入口是 `node scripts/modu.mjs test`（同一 core runner）。
> 断言 13 落地（MCP/外部 agent 通道）：`submit_spec` 接收 `tests`（形状校验）→ 提案记录携带 →
> 应用时**与 spec 同命运**过 `validateTestFile` 完整性闸门，一并落盘项目 `.modu/tests/external/`。
> 浏览器模式 `tests:v1` 键**只在 ConfigName 登记、存储未实现**（studio 删除后无消费方）。对话通道由 LLM 生成 tests 未做（随 P7 提示词扩展）。
> 落地物：`scripts/dsl-test/`（runner）、`node scripts/modu.mjs test`、`npm run verify:dsl`（23 项，截至 2026-11-01）、
> `npm run verify:formal`（PBT P1–P7 + 穷举模型检查 INV-1..8 + 回放 7 项 + MBEL 语料；TLC 需 Java，可显式降级跳过）、
> `packages/core/src/mbel/conformance.ts`（语料 55 条 + 拒载闸门）、`formal/pipeline.tla`（+ 双 cfg）、
> `docs/formal/SEMANTICS.md`（F0 操作语义）、`examples/water-quality/`（示例项目：4 份逻辑 spec +
> 2 页面 + 9 个测试文件 38 用例，全部全绿）。
> 实施收益的两个真问题（均已修复并由门禁锁住）：
> ① `resolveValue` 运行期误杀 `$cond`/`$default` 修饰键（与校验器不一致，运行期/校验期分叉）——
> 测试工件首跑抓到；② 命令执行器幂等索引 check-then-set 的并发洞——模型检查穷举暴露，
> 执行器已补同步键占位守卫（与数据库唯一约束的对外语义一致）。
> 动机（2026-10-30 用户提出）：「没有形式化证明，就需要提供形式化证明；编程可以有测试代码，
> DSL 也一样需要可测试的环节——不是单纯的校验，而是对应单元测试、集成测试的**真正的 DSL 测试**。」
> 相关代码：`packages/core/src/logic/command.ts`（内存执行器=可测性核心）、`logic/evaluate.ts`、
> `logic/machine.ts`、`logic/merge.ts`、`spec/expr.ts`、`spec/runtime.ts`（Node 可跑的动作层）、
> `scripts/verify-logic.ts`（三个可测性原语已在此验证）、`scripts/modu.mjs`（CLI 挂载点）
> 配套阅读：[business-logic.md](business-logic.md)（五档与管道语义）、[../dsl-guide.md](../dsl-guide.md)（DSL 全景）

---

## 0. 一句话

**给 DSL 补上「测试工件」这一层：每份 spec 可以像代码一样写单元测试与集成测试（用数据写，不用代码写）；
对管道、合并、表达式等小型核心做真正的形式化（模型检查 + 性质测试 + 一致性语料）；
把「DSL 能覆盖 80% 复杂场景」从口头估算变成可统计的台账。**

---

## 1. 目标 / 现状 / 差距 / 验收

### 1.1 概念对齐：校验 ≠ 测试

| | 校验（validate，已有） | 测试（test，本方案） |
|---|---|---|
| 回答 | 「这份 spec **合法**吗」 | 「这份 spec **行为对**吗」 |
| 输入 | 一份 spec | 一份 spec + **输入/环境/期望** |
| 执行 | 静态检查，不求值业务 | **真执行**（MBEL 求值、命令管道、动作流） |
| 断言 | 结构合法（引用/类型/字段） | 输出值、落库状态、审计/事件、调用次数 |
| 失败含义 | 配置写错了 | 配置合法但**业务行为不符预期** |

代码世界 ↔ DSL 世界的完整映射（本方案的目标形态）：

| 代码世界 | DSL 世界 | 状态 |
|---|---|---|
| 单元测试 | 规则/状态机/表达式级 `cases`（输入 env → 期望结论） | ❌ |
| 集成测试（service + stub） | 命令全链路测试（内存库 + 桩集成 + 注入时钟 → 断言结果/落库/审计/调用） | ❌（原型在 `verify-logic.ts`，实施者不可写） |
| 端到端测试 | 场景测试（种子数据 + 一串命令/页面交互 → 最终状态 + 事件） | ❌ |
| 代码覆盖率 | **spec 覆盖率**（哪些规则/命令/状态机有用例）+ 表达力台账（五档分布） | ❌ |
| 性质测试 / 形式化验证 | fast-check 性质套件 + TLA+ 管道模型 + 模型轨迹回放 | ❌ |
| 依赖一致性回归 | MBEL 一致性语料（golden corpus，锁升级） | ❌（升级靠手工全跑） |

### 1.2 现状（已有资产，方案建在其上）

| 资产 | 位置 | 对本方案的价值 |
|---|---|---|
| 内存执行器三原语 | `verify-logic.ts:256-346` | `MemoryCommandStore`（种子化内存库）、`setIntegrationRunner` 桩（可数调用次数）、注入时钟/idFactory——**命令集成测试的全部机制已在平台侧验证过** |
| Node 可跑的动作层 | `spec/runtime.ts`（`createSpecRuntime` + `runtime.run/getState/getLog`，verify-logic §13 实证） | 页面动作流测试可在 Node 执行，不需要浏览器 |
| 执行器默认零网络 | `command.ts`（未注入 runner → `INTEGRATION_RUNNER_MISSING`） | **测试天然无真实网络**——铁律 2 的默认姿态恰好是测试沙箱 |
| 规则求值纯函数 | `logic/evaluate.ts` | 规则单测 = 纯函数调用，确定性由「时间显式入参」约定保证 |
| 静态校验器 | `validateSpec` / `validateLogic` | 测试文件本身也过同一校验（target 引用完整性） |
| CLI 骨架 | `scripts/modu.mjs`（check/catalog/prompt/grow/drift） | `test` 子命令的挂载点；contracts 纯 TS 已证明 Node 可加载 |
| MBEL 上游差分对拍 | 3,360+ 表达式 vs JS、双引擎 207 条语料 | 内核正确性的既有证据；本方案补**我们自己语义的**一致性语料 |

### 1.3 差距

1. **测试用例只存在于平台 TS 代码里**（`verify-logic.ts`）——实施者不可写、AI 不可生成、不随 spec 走、不进客户项目目录。
2. **没有 spec 级测试形态**：没有用例文件格式、没有 runner、没有 CI 门禁。
3. **覆盖率与表达力不可度量**：「约 80% 落在①②a③④」无台账支撑。
4. **不变量没有模型**：管道不变量（事务零网络/幂等/原子性）以 83 项断言（2026-10-30 写作时口径）散落，无形式化模型，无法穷举交错。
5. **MBEL 升级回归靠全量手跑**，没有锁语义的语料文件；**幂等索引是 check-then-set**，并发窗口只有数据库唯一约束一层兜底（§3.4.9），应用层无形式化证据。

### 1.4 验收标准（断言草案——断言先写，再改实现）

> 实施状态（2026-10-30）：断言 1–7、12 已由 `verify:dsl` / `verify:formal` 机器化并全绿；
> 断言 8–11 由 `verify:formal` 覆盖（PBT / 模型检查 / 语料 / 并发断言）；断言 13 已实施（MCP 通道 + 应用闸门 + `verify:dsl` 结构断言）。
> TLC 双跑见 `scripts/formal/run-tlc.mjs`（Java 缺席时显式 SKIP，退出码 3；常跑引擎为 TS 穷举模型检查）。

| # | 断言 | 归属 |
|---|---|---|
| 1 | 规则测试文件（`cases`）可被 `modu test` 执行；期望不符 → 退出码 1，输出含 case 名与 diff | `verify:dsl` |
| 2 | 命令测试用 **stub 集成** 可断言「事务区间内调用零请求」「重放零新请求」——**实施者可写**，不只是平台 verify | `verify:dsl` |
| 3 | 测试文件引用的 target id 不存在 → 校验失败（测试文件与 spec 同闸门） | `verify:dsl` |
| 4 | 测试执行全程零真实网络：runner 未显式声明的任何调用一律快速失败（复用 `INTEGRATION_RUNNER_MISSING`） | `verify:dsl` |
| 5 | 场景测试：种子 → 命令/事件序列 → 断言最终 store 状态、outbox 事件、审计条数 | `verify:dsl` |
| 6 | `modu test --report --json`：输出 rules/commands/machines 的 tested/total 与五档分布；无测试的命令被列出 | `verify:dsl` |
| 7 | TLA+ 管道模型在限定参数下 TLC 零反例（不变量清单见 §3.2）；模型改动必须先于实现 | `verify:formal` |
| 8 | PBT：`writePath` 不变异输入（随机 1 万次）；未知 `$` 键恒抛错；`resolveLogic` 确定性；任意算子序列后 sealed 字段保持 base 值 | `verify:formal` |
| 9 | 幂等并发性质：两个同键 invoke 在模型中交错，最终落库一次、审计恰一条 ok + 一条 replay | `verify:formal` |
| 10 | 模型轨迹回放：TLC 产出的抽象轨迹具体化后回放 TS 执行器，store/审计投影一致（抽样 ≥ N 条） | `verify:formal` |
| 11 | MBEL 语料：内核加载即跑语料；任一 case 不符 → 拒载；语料含错误码锚点与 date() epoch 锚点 | `verify:formal` |
| 12 | 测试工件只存自有存储/项目目录，零网络执行，不进任何端的构建产物（`verify:surfaces` 加特征检查） | `verify:dsl` + `verify:surfaces` |
| 13 | AI 提案可携带测试文件；应用提案时一并落盘并过闸门 | `verify:ai` 扩展 |

---

## 2. 设计 A：测试工件（「测试也是 spec」）

### 2.1 核心决策：测试用**数据**表达，不用代码

与平台哲学同构——「逻辑差异只出现在可 diff 的配置或受控的代码插件」，
**测试差异也一样**：用例是 JSON（数据），执行器是平台代码（统一 runner）。
这样实施者能写、AI 能生成、能 diff、能校验、能进 git，且**测试永不进入运行时产物**。

### 2.2 三层测试与文件形态

测试文件放 `.modu/tests/`（项目模式，进 git）；浏览器模式下落新配置键
`oct-modu:<appId>:tests:v1`（沿用键约定）。**伴随文件，不内嵌 spec**——运行时 DSL 保持最小，
测试有独立生命周期（改测试不改 spec、改 spec 触发测试重跑）。

```
.modu/
├── rules.json / machines.json / commands.json / integrations.json
├── specs/<pageId>.json                       ← 被测页面（现行落点，与运行时/驾驶舱同一份文件）
└── tests/
    ├── rules/inlet-exceed.test.json           ← L1 单元
    ├── machines/work-order.test.json          ← L1 单元
    ├── commands/measurement.create.test.json  ← L2 集成
    ├── pages/org-workbench.test.json          ← L2 集成（动作流）
    └── scenarios/measurement-closed-loop.test.json  ← L3 场景
```

> 页面落点口径（2026-11-05 追记）：装载器**先读 `.modu/specs/`**，再兼容旧布局 `.modu/pages/`
> （早期示例仍用后者）。只读其一会出现「应用能跑但测试里没有页面」或反之的分裂——
> 运行时与驾驶舱只认 `.modu/specs/`（`projectConfig.ts` / `cockpitData.ts`）。

**L1 单元测试**（规则 / 状态机 / 表达式）——表驱动，确定性由「时间显式入参」约定保证：

```jsonc
// tests/rules/inlet-exceed.test.json
{
  "target": { "kind": "rule", "id": "inlet-exceed" },
  "tier": "①",                                  // 表达力台账标注（§3.6），可选
  "cases": [
    { "name": "COD 超标",
      "env": { "row": { "cod": 35, "nh3n": 1, "ph": 7 }, "params": { "cod": 30, "nh3n": 5 } },
      "expect": { "conclusion": "COD 超标", "level": "warn" } },
    { "name": "全部达标走 default",
      "env": { "row": { "cod": 1, "nh3n": 1, "ph": 7 }, "params": { "cod": 30, "nh3n": 5 } },
      "expect": { "conclusion": "达标", "level": "ok" } }
  ]
}
```

状态机单测：`cases: [{ "name", "from", "event", "env", "expect": "to 状态" | "reject" }]`；
表达式单测（页面 `$expr`/`$computed`）：`{ "expr": …, "state": {…}, "event": {…}, "expect": … }`。

**L2 集成测试（命令全链路）**——直接复用平台三原语，对实施者暴露为纯配置：

```jsonc
// tests/commands/measurement.create.test.json
{
  "target": { "kind": "command", "id": "measurement.create" },
  "tier": "④",
  "setup": {
    "store": { "contract_item": [ { "id": "c1", "unitPrice": 100, "totalQty": 10 } ] },
    "params": { "taxRate": 0.06, "allowOverPct": 0 },
    "integrations": {                              // 桩：只声明「 responds 什么」，永不发真实请求
      "erp.contract-price": { "response": { "unitPrice": 100 } }
    },
    "clock": "2026-10-30T00:00:00Z"                // 注入时钟：测试可重放
  },
  "cases": [
    { "name": "正常录入",
      "input": { "itemId": "c1", "qty": 6, "period": "2026-10" }, "actor": "op-1", "source": "ui",
      "expect": {
        "ok": true,
        "derived": { "amount": 636 },
        "store": { "measurement": [ { "itemId": "c1", "qty": 6, "amount": 636, "status": "auto" } ] },
        "calls": [ { "integrationId": "erp.contract-price", "count": 1 } ]
      } },
    { "name": "重复提交走幂等（零新请求）",
      "input": { "itemId": "c1", "qty": 6, "period": "2026-10" },
      "expect": { "ok": true, "replay": true, "newCalls": 0 } },
    { "name": "超量拒绝且不落库",
      "input": { "itemId": "c1", "qty": 99, "period": "2026-11" },
      "expect": { "ok": false, "error": { "code": "DECISION_REJECTED" }, "storeUnchanged": true } }
  ]
}
```

断言词汇表（`expect` 支持的键，runner 逐条实现）：`ok` / `error.code` / `derived`（子集匹配）/
`store`（子集匹配）/ `storeUnchanged` / `events`（领域事件：按声明顺序逐项子集匹配，且期望条数 ===
实际条数；`emit` 声明与代码插件 `patch.events` 汇进同一条口，命令失败/回滚时无 `data`，故「零事件」
写成 `"events": []`）/ `calls`（按集成 id 计数）/ `newCalls` / `replay` /
`audit`（status 与 slotTimings 存在性）。刻意保持小：复杂断言拆成多个 case。

**L2 集成测试（页面动作流）**——`createSpecRuntime` + mock provider：

```jsonc
// tests/pages/org-workbench.test.json
{
  "target": { "kind": "page", "id": "org-workbench" },
  "tier": "①",
  "providers": { "mock": { "ia_csc.region_org": [ …种子行… ], "ia_csc.region_user": [ … ] } },
  "flows": [
    { "name": "选中组织联动成员表",
      "steps": [
        { "mount": true },
        { "event": { "element": "tree", "name": "select", "payload": { "org": "o1" } } }
      ],
      "expect": {
        "state": { "/selected": "o1", "/members": [ … ] },
        "requests": [ { "method": "GET", "resource": "ia_csc.region_user", "filter": { "org_id": "o1" } } ]
      } }
  ]
}
```

**L3 场景测试**——业务闭环（多命令 + 页面事件 + 时间推进）：

```jsonc
// tests/scenarios/measurement-closed-loop.test.json
{
  "tier": "④",
  "setup": { "store": { … }, "params": { … }, "integrations": { … } },
  "steps": [
    { "command": "measurement.create", "input": { … } },
    { "command": "transition.work-order.submit", "input": { "id": "wo-1" } },
    { "event": { "page": "measurement-list", "element": "btn-approve", "name": "press" } }
  ],
  "expect": { "store": { …最终状态… }, "events": ["measurement.created"], "audit": { "ok": 2, "rejected": 0 } }
}
```

### 2.3 Runner 与 CLI

```bash
node scripts/modu.mjs test <dir|--presets>          # 执行测试（人读输出；失败含 case 名 + 期望/实际 diff）
node scripts/modu.mjs test <dir> --json             # 机器可读：{ ok, files: [{file, cases: [{name, pass, diff?}]}] }
node scripts/modu.mjs test --report [--json]        # spec 覆盖率 + 五档台账（§3.6）
npm run verify:dsl                                  # 校验内置预设与示例项目的全部测试（CI 门禁，零网络）
```

- runner 复用 `logic/command.ts`（`MemoryCommandStore`/`MemoryUnitOfWork`/`setIntegrationRunner`/注入时钟）
  与 `spec/runtime.ts`（`createSpecRuntime`）；**不为测试写第二套执行语义**——测试跑的就是生产执行器。
- 校验顺序：先 `validateLogic`/`validateSpec` 过 target，再执行用例（断言 3）。
- 集成桩只允许「配置了什么 responds 什么」；未配置的调用走默认零网络失败（断言 4，机制现成）。
- `verify:dsl` 加入第七节验证清单；退出码即门禁。

### 2.4 与既有体系的关系

- `verify:logic` / `verify:editor` = **平台自己的测试**（测 runtime/executor 实现本身，TS 写）；
  本方案 = **用户 spec 的测试**（测配置的业务行为，JSON 写）。两层互补，runner 同源。
- `validateLogic` = 每次执行测试前的前置闸门（spec 非法时给出的是「配置错」而非「用例失败」）。
- P7（studio 规则编辑 dry-run）直接消费同一套测试文件：编辑器里「跑一下这个规则/命令」= 执行对应 test 文件，
  失败即红——**编辑器、CLI、CI 三处同一 runner**（与「校验器与浏览器同一实现」同纪律）。

### 2.5 AI / MCP 的消费

- AI 生成提案 = spec + **配套测试文件**（提示词要求为 judge/compute/命令生成正例 + 反例 + 幂等例）；
  应用提案时测试一并落盘、一并过「校验 → diff → 应用」（断言 13）。
- MCP `submit` 提案可带 tests；`GET /specs` 摘要扩展 `tested: true|false`（只读，仍零写入）。
- 渐进采纳：**有 spec 无测试 = 警告不阻塞**（`--report` 列出；是否升级为门禁见 §8 拍板）。

---

## 3. 设计 B：形式化路线

### 3.0 先划清信任边界（TCB）——证明的对象是什么

```
被证明/被检验：ValueExpr 求值 · RuleSpec judge/compute · 状态机 · 六插槽管道 · 覆盖合并 · 测试 runner 自身
───────────────────────────── 信任边界 ─────────────────────────────
信任计算基（TCB）：MBEL wasm 内核 —— 不证明其内部，用四道闸管理：
  ① sha256 固定 + ② 能力检测拒降级 + ③ 一致性语料（§3.5，新增）+ ④ 上游差分对拍（既有）
React 渲染层：不做形式化——浏览器 E2E（verify:browser）覆盖
casbin：第三方引擎语义不在本仓库证明范围——只测我们的接入点（verify:iam 已有）
```

形式化分四级，**逐级增强、全部机器可执行**，不是一篇数学论文：

| 级 | 手段 | 证明什么 | 证据形态 |
|---|---|---|---|
| F-A | **操作语义文档** | DSL 各层的语义契约（求值顺序、decision 语义、绑定规则）写在纸上，作为实现与模型的共同规约 | `docs/formal/SEMANTICS.md` |
| F-B | **TLA+ 模型检查** | 管道并发/事务性质在**模型上无反例**（穷举交错，非抽样） | `formal/pipeline.tla` + TLC 输出 |
| F-C | **性质测试（PBT）** | 实现对随机输入满足代数/安全性质（快速 10⁴ 级样本） | fast-check 套件 |
| F-D | **模型→实现回放** | TLC 产出的抽象轨迹具体化后，TS 执行器复现同样的可观察结果——把「模型对」连到「代码对」 | 轨迹回放器 |

### 3.1 F-A：操作语义基线（1–2 页/层，先写）

为四层写下「给定 X、求值结果唯一确定」的语义约定：ValueExpr（单算子、未知键报错、env 显式）、
judge（有序首中 + default）、transition（from+event 唯一、guard 为真才可走）、
管道（§3.4.1 时序 + decision 语义 + 绑定累积规则）。这些约定今天散在注释里；形式化第一步是把它们
**集中成可引用的规约**，TLA+ 模型与 PBT 都以它为准。已知语义陷阱必须写进去：
decision 以最后一次赋值为准、`$decision` 解析为结论字符串、extend 对 judge/slots 的 before/after 形态。

### 3.2 F-B：TLA+ 管道模型（`formal/pipeline.tla`）

把 `createCommandExecutor` 的控制流建模为 TLA+（约 300 行）：动作 `Invoke / IdemHit / ExternalCall /
BeginTx / SlotStep / PersistOp / Commit / Rollback / AfterCommit`，两个并发 invoke 交错。
模型参数取小常数（`MaxCallSteps = 2`、每插槽 ≤ 2 步），TLC 秒级穷举。检查的不变量：

| # | 不变量 | 对应实现约束 |
|---|---|---|
| INV-1 | 事务区间（BeginTx..Commit/Rollback）内无 `ExternalCall` | `CALL_IN_TRANSACTION` |
| INV-2 | 同幂等键的两次 invoke：落库恰一次，第二次为 replay 且零新调用 | `idempotentBy` + 幂等索引 |
| INV-3 | 任一步失败 → store 无部分写入（原子性） | UoW 缓冲 + rollback |
| INV-4 | 每次 invoke 恰产生一条终态审计（ok/rejected/failed/replay）；afterCommit 失败追加 retryable 审计 | `recordAudit` |
| INV-5 | `effect:"write"` 的调用只出现在 afterCommit | `CALL_EFFECT_MISMATCH` |
| INV-6 | 每 run 调用步数 ≤ 预算 | `CALL_BUDGET_EXCEEDED` |
| INV-7 | decision 被拒 → 必然回滚且审计为 rejected | `DECISION_REJECTED` |
| INV-8 | 同一行两次基于同一快照版本的并发更新，至多一次成功；失败者终态 failed 且可见行数不变（乐观锁 CAS，`pipeline_version-cas.cfg` 零违反 / `-plain.cfg` 如期违反） | `VERSION_CONFLICT` |

**预期能抓住的真问题（写进文档，不藏）**：应用层幂等索引是 check-then-set，
两个同键请求并发时都可能 miss 缓存——server 侧目前只靠数据库唯一约束兜底（business-logic.md §3.4.9）。
模型检查的价值正在于此：**证明「数据库唯一约束 + 应用层检查」组合后 INV-2 无洞**，
或找出洞（例如唯一约束冲突后应返回首次结果而不是报错）。这是 83 项单线程断言永远测不到的交错。

### 3.3 F-C：性质测试（fast-check，`scripts/` 专用 devDependency）

| # | 性质 | 对象 |
|---|---|---|
| P1 | `readPath(writePath(root, p, v), p) === v`；`writePath` 深冻结输入后不变异 | `spec/expr.ts` |
| P2 | `resolveValue` 全性：要么返回值要么抛**已知类型**的错误（未知算子/修饰键/缺 env），永不返回含未知 `$` 键的对象 | `spec/expr.ts` |
| P3 | 任意 override 序列（merge/replace/extend/disable 随机组合）后：sealed 字段 === base 值；`disable` 幂等；`resolveLogic` 确定性 | `logic/merge.ts` |
| P4 | `resolveTransition(machine, from, event)` 至多一个转移；`availableTransitions` ⊆ 声明事件集 | `logic/machine.ts` |
| P5 | 随机合法 bundle（生成器过 `validateLogic`）下执行器满足：事务内零调用、失败零写入、审计恰一条终态 | `logic/command.ts` |
| P6 | judge 确定性：同 env + 同 spec → 同结论（时间显式入参约定使然） | `logic/evaluate.ts` |
| P7 | 乐观锁 CAS：随机并发下同快照双更新**恰一次成功 + 一次 `VERSION_CONFLICT`**，失败者零写入 | `logic/command.ts` · `formal/pbt.ts` |

生成器复用 `validateLogic` 做「合法空间」过滤——**校验器在这里成为 PBT 的采样器**，校验与测试在此闭环。

### 3.4 F-D：模型 → 实现回放

TLC 以 `-dump tlc` 产出状态轨迹 → 回放器把抽象动作具体化为 `invoke(name, input, {params})` 序列 →
跑 TS 执行器 → 比对 store/审计的**投影**（抽象状态到具体状态的映射函数写死在回放器里）。
抽样规模：CI 每次取固定 seed 的 N 条（快），夜间全量（慢）。这是「模型被证明」到「代码与模型一致」的桥。

### 3.5 F-E：MBEL 一致性语料（锁内核升级）

`formal/mbel-corpus.json`：**我们的**业务语义锚点（区别于上游对拍），≥ 100 条，含：

- 数值/字符串/日期/正则/聚合/管道/相对过滤各语义组的正例；
- 错误锚点：`1 + "a"` → `EXPR_TYPE_ERROR`、未知名 → `EXPR_UNKNOWN_NAME`、深嵌套 → budget 错误；
- 时间锚点：`date("2024-01-01") === 1704067200000000000n`、BigInt 纳秒注入下 `now()` 为有限整数（§12.3 实测坑）。

内核加载即跑语料，任一不符**拒载**。换 wasm 版本 = 换文件 + 改哈希 + 语料全绿（同一 PR 内显式更新语料需注明理由）。

### 3.6 F-F：表达力台账（让「80%」可统计）

- 测试文件可选 `"tier": "①|②a|②b|③|④|⑤"` 标注；`modu test --report` 汇总：
  各档分布、每条 rule/command/machine 是否有用例（spec 覆盖率）。
- 每个实施项目交付时出一份报告进项目目录（`.modu/test-report.json`，进 git）。
- 累计 N 个项目后，五档分布就是**实测覆盖率**——⑤ 占比异常升高 = 声明式子集缺能力，该扩 DSL 而非扩插件。
  这是对「能应对 70%/80% 复杂场景」唯一诚实的量化方式：不是定理，是台账。

---

## 4. 与铁律的关系

| 铁律 | 本方案 |
|---|---|
| 1 配置只存自有存储 | 测试工件是配置：项目目录 `.modu/tests/` / 键 `tests:v1`，绝不进数据源 |
| 2 只读 / 写受控 | 测试执行**默认零网络**（runner 未注入 = `INTEGRATION_RUNNER_MISSING`）；桩集成为唯一 I/O；内存库无生产数据 |
| 4 可校验可 diff | 测试文件过同一闸门；target 引用完整性进校验器 |
| 5 业务与内核分离 | runner/桩/生成器放 `scripts/`（平台侧），core 不 import 测试框架（R4/R5 由 `check:boundaries` 守） |
| 7 权限单一路线 | 测试可声明 `actor` 走 `checkPermission` 注入桩，验证权限码接线；不在测试里另造权限语义 |
| 9 数据源无关 | 规则/命令测试全部跑内存库，与数据源种类无关 |

---

## 5. 明确不做

| 不做 | 原因 |
|---|---|
| 证明 MBEL 内核内部 | TCB 管理法（哈希 + 语料 + 上游对拍）性价比高一个量级 |
| 渲染层 / casbin 形式化 | 浏览器 E2E 与上游测试已覆盖其风险面 |
| 「覆盖率定理」 | 场景空间无形式化定义，不可证；用台账度量（§3.6） |
| 测试里发真实网络 | 铁律 2；桩是唯一 I/O，未声明调用一律失败 |
| 为测试发明新 DSL 语法 | 测试格式 = §2.2 的 JSON；表达能力不够时先扩断言词汇表，再议 |
| 测试进入运行时产物 | tests 键与 `.modu/tests/` 永不出现在 studio/workbench 构建产物（断言 12） |
| 内嵌 spec 的 `tests` 字段 | 伴随文件保持运行时 DSL 最小（§2.2 决策） |

---

## 6. 分阶段

| 阶段 | 内容 | 依赖 |
|---|---|---|
| **T0** | 测试文件格式 + 校验（target 完整性）+ `modu test` runner 跑通 **L1 单元**（规则/状态机/表达式）+ `verify:dsl` | 无 |
| **T1** | **L2 命令集成** runner（内存库 + 桩 + 时钟；断言词汇表全量） | T0 |
| **T2** | **L2 页面动作流** runner（`createSpecRuntime` + mock provider + 请求断言） | T0 |
| **T3** | **L3 场景** + `--report` 覆盖率与台账 + AI 提案携带测试 | T1、T2 |
| **F0** | 操作语义文档 `docs/formal/SEMANTICS.md`（F-A） | 无（纯文档） |
| **F1** | TLA+ 管道模型 + TLC 进 `verify:formal`（小参数 CI 跑） | F0 |
| **F2** | fast-check PBT 套件（P1–P7） | F0 |
| **F3** | 模型轨迹回放器（固定 seed 抽样 + 夜间全量） | F1、T1 |
| **F4** | MBEL 一致性语料 + 拒载闸门 | 无 |
| **F5** | studio dry-run 面板复用同一 runner（✅ 2026-10-30：`#/dsl-tests`；📦 该页面 2026-11-01 随 studio 删除，CLI 入口 `node scripts/modu.mjs test` 保留） | T0、T1 |

务实顺序建议：**T0 → F4 → T1 → F2 → F0 → F1**。T0/F4 都很小且立即产生价值；
T1 让实施者第一次能测写用例；F1 的幂等并发检查（INV-2）是形式化路线里收益最大的单项。

---

## 7. 明确的诚实声明（写进交付物）

1. 形式化给出的是「**模型无反例 + 实现与模型一致（抽样）**」，不是「实现正确」的绝对证明——后者超出工程预算。
2. 「DSL 覆盖 70%/80% 复杂场景」**永远不是定理**；台账（§3.6）把它变成随项目累计的可统计量。
3. 现有 `verify:logic` 断言（写作时 83 项；截至 2026-11-01 为 116 项）不被本方案替代——它们升级为「平台的 DSL 测试」这一层，与新体系共存。

---

## 8. 待拍板（实施前确认）

> 2026-10-30 实施时按建议项拍定，记录如下：

1. **测试工件位置**：✅ 伴随文件 `.modu/tests/`；浏览器模式 `tests:v1` 键只在 ConfigName 登记、**存储未实现**（studio 删除后无消费方，2026-11-01）。
2. **fast-check**：✅ 已装为根 devDependency，仅 `scripts/formal/pbt.ts` 使用（R4 不受影响，check:boundaries 全绿）。
3. **TLC 的 Java 依赖**：✅ 2026-10-30 升级为**强制双跑**——JRE 21（Temurin，`~/tools/jdk-*` 本机约定位置）
   + `tla2tools.jar` v1.8.0（vendor 进 `formal/`，tlaplus/tlaplus monorepo releases）就位后，
   `run-tlc.mjs` 双跑：guard=TRUE 穷举 **125 个 distinct 状态**（与 TS 引擎逐个一致）零违反；
   guard=FALSE 如期违反 `Inv2_AtMostOneRow`（洞被第二引擎独立演示）。TLC 真跑曾抓出 4 个 TLA+ 手写错误
   （漏 Invoke 动作被 CHECK_DEADLOCK FALSE 吞掉、`Guard =>` 空真不变量、rows 用集合掩盖双写、
   UNCHANGED 与分支赋值矛盾）——双引擎互证的价值实证。前置缺失默认 FAIL；
   `MODU_TLC_OPTIONAL=1` 显式降级为 SKIP（退出码 3）。**产品部署仍零 Java**（仅开发/CI 验证层用）。
4. **无测试 spec 的门禁级别**：✅ 警告制——`--report` 列出未测 spec；`verify:dsl` 只要求示例项目自身全绿，不因「项目有未测 spec」阻塞。
5. **台账是否进 studio UI**：✅ CLI `--report` 先行；原 studio 的覆盖率/执行结果面板随 studio 删除（2026-11-01），现用 CLI `--report`。
