# 设计会话记录 · 业务逻辑定制化（2026-10-29）

> **这是什么**：一次设计讨论的落盘记录，**不是规范**。**📦 仅作历史快照，勿照抄**：§7.5.2 的管道图是修正前时序（作者已在 §9 自认并修正），现行口径见 [business-logic.md](../../requirements/business-logic.md)。
> 规范结论已写进 [business-logic.md](../../requirements/business-logic.md)（v2，行数以文件为准）。
> 本文保留**推理过程与被推翻的判断**——这部分对后来人比结论更有用。
>
> **怎么读**：要执行 → 看 business-logic.md；要知道「为什么是这样」→ 看本文。
>
> 时长：约 1.5 小时，一次会话，无代码改动（纯文档 + 实测验证）。

---

## 0. 一句话结论

**统一的是骨架、契约、扩展点和数据模型，不是逻辑。**
逻辑差异只允许落在**可 diff 的配置**或**受控的插件**里；CRUD 由元数据生成，
复杂业务逻辑按性质分档承载。表达式内核选定 **MBEL（wasm）**，三端分工是
**studio 生产 / server 权威执行 / workbench 只呈现**。

---

## 1. 原始问题（用户提出的六轮）

| # | 问题 | 本质 |
|---|---|---|
| 1 | 业务数据落 PG，基础 CRUD 很简单，**复杂业务逻辑怎么实现**？面向实施的项目管理，不同项目有相似功能但业务逻辑千差万别，框架统一，**如何改动具体业务逻辑**？ | 可配置性与可维护性的边界在哪 |
| 2 | 三端（studio / workbench / server）中，**能兜住这个骨架 + 业务逻辑定制化的是哪一端**？不想过于依赖数据库层面解决逻辑定制化 | 职责归属 + 技术依赖取舍 |
| 3 | `core` 是什么？**规划时只提到 studio / server / workbench** | 概念澄清 |
| 4 | P1 的**表达式**指什么？**所有算子可以用 MBEL 实现** | 选型 |
| 5 | **「怎么兜住业务逻辑的，还是没明白」** | 前面的答案太抽象，缺端到端走查 |
| 6 | **「我们的业务不局限在工作流」** + 「中间处理层要能灵活配置，像预留的空」 | **真正的落点：service 层插槽**（§7.5） |

> 第 5、6 轮是分水岭。前四轮的答案都对，但都停在「逻辑该放哪一层」，
> 没回答「那条链路具体怎么被填上」。§7.5 是补上的答案。

---

## 2. 结论一：逻辑分档（回答 Q1）

「千差万别」是错觉。落到代码上变化集中在五处（② 按数据量再分两档）：

| 档 | 类型 | 归宿 | 依赖 DB？ |
|---|---|---|---|
| ① | 单行校验/派生 | MBEL 表达式规则 | ❌ |
| ②a | 有界行集内聚合 | MBEL 聚合函数（`count`/`sum`/`filter`） | ❌ |
| ②b | 无界/大数据量聚合 | **命名查询**（PG 上是视图） | ⚠️ 仅此档 |
| ③ | 状态流转 | StateMachineSpec | ❌ |
| ④ | 副作用编排 | CommandSpec + 事务内 outbox | ❌ |
| ⑤ | 算法/集成/性能 | 项目级代码插件（只实现扩展点） | ❌ |

**判定问句（按序问，取第一个「是」）**：

```
能用一个表达式对「一行数据 + 参数」算出结论吗？      → ① 规则
需要在「已经取到手的有限行」上做聚合吗？             → ②a MBEL 聚合
需要跨表 join 或数据量大到取不到手吗？               → ②b 命名查询 + ①
有「现在能做什么」的状态约束吗？                     → ③ 状态机
要写多个资源 / 调外部接口 / 必须原子吗？             → ④ 命令
以上都不行？                                        → ⑤ 代码插件
```

**关键判断**：实施项目约 **80% 的复杂逻辑落在 ①②a③④**——都不碰数据库。
这条直接回答了「不想依赖 DB」的诉求。

---

## 3. 结论二：端归属（回答 Q2 + Q3）

### 3.1 `core` 不是第四端（我最初的判断是错的）

我第一轮把 `packages/core` 与三端并列成四列。**这是错的**——把实现单元当成了架构单元。

事实（核验过）：

- `packages/core` **没有** `index.html`、**没有** `vite.config.ts`；
- 不能构建、不能部署、不能独立运行；
- studio 与 workbench 都 `import "@modu/core/..."`，构建时分别打进两端产物（各自裁剪）。

仓库既有文档本来就写的是三端 + 共享包（`three-surfaces.md`：
“两个前端共享 `core` 与 `api-client`，但独立构建、独立部署”）。**用户的规划没有漏。**

### 3.2 四列归属

| | studio | server | workbench | core（共享库） |
|---|---|---|---|---|
| 定位 | 定制化的**生产端** | **唯一权威执行端** | 结果的**呈现端** | 契约 + 纯函数 |
| 承载 | 规则/状态机/命令编辑器、override、校验→diff→应用 | 命令执行器、UoW、outbox、审计、幂等、`data_scope` 下推 | 渲染产物、`availableTransitions()` 决定按钮显隐 | 类型、求值接入、合并、校验 |
| 不承载 | 生产路径上的业务判断 | 任何 UI | **任何权威业务计算** | React / antd / DOM |

### 3.3 为什么 workbench 绝不能承载逻辑

1. 同一业务有多个入口（列表/详情/批量/外部 API）→ 复制 N 份；
2. 浏览器可被绕过 → 落库结论没有权威性；
3. 会破坏 `verify:surfaces` 的端裁剪门禁。

**workbench 只有呈现逻辑**：`availableTransitions` 决定显示哪几个按钮、`evaluateRule` 做高亮预览，**结论永不作写入依据**。

---

## 4. 结论三：不抽包 + 门禁（回答 Q3 的延伸）

### 4.1 实测：core 的可 server 复用子集比预想的大

用 `require.cache` 探针实测各模块的第三方依赖数（Node 24）：

| 分类 | 模块 |
|---|---|
| ✅ **零第三方依赖** | `spec/expr` `spec/types` `spec/signals` `spec/catalog` `spec/presets` `iam/model` `system/spec` `system/types` `config/keys` |
| ⚠️ 拖 react（4 模块 + 6MB） | `spec/runtime`（仅因 `import { keys }` 是**值导入**） |
| ❌ 需 DOM | `config/configSource` `permission/store` `spec/store` `apps/store` |
| ❌ `.tsx` 根本进不来 | `renderer` `materials` `App` `pages/**` |

也验证了：`tsc` 能正确解析（故意写错类型能报出 `PageSpecV2` 缺 `title`）；
PGlite 在 Node 可用；Node 24 支持 `builtins: ["js-string"]`。

### 4.2 结论：不抽独立包，但必须加门禁

**否决** `@modu/logic` 独立包。理由：server 仅 12 行、无历史包袱，先复用；
不抽包要付的代价只是**一个脚本**，不是一条发布流水线。

但要补三件事（**当前都是真缺陷**，非将来问题）：

1. `modu-server/package.json` **没声明** `@modu/core` —— 现在能用纯属 workspaces hoisting 的巧合，
   换 pnpm 严格模式立刻断；
2. `check-boundaries.mjs` **完全不扫 `modu-server`**（出现 0 次）——「不抽包」等于没有边界；
3. 拆掉 `runtime.ts` 的值导入（`keys()` 是纯函数），使其从「拖 react」变纯净。

**升级触发条件**（写进文档）：server 需独立发版 / 白名单 >15 模块 / 出现第二消费方（CLI、hub、MCP）。

---

## 5. 结论四：表达式内核选 MBEL（回答 Q4）

### 5.1 原方案被推翻

我第一版设计的是**自研九个 JSON 算子**：`$gt/$gte/$lt/$lte/$eq/$ne/$and/$or/$not`。
用户指出「所有算子可以用 MBEL 实现」，实测后确认**应全量改用 MBEL**。

### 5.2 实测证据（MBEL v0.3.7，Node 24）

| 维度 | 结果 |
|---|---|
| 沙箱 | `this`/`globalThis`/`process` → `{"$undef":true}`；`require("fs")` → `require is not defined`；`constructor.constructor("return process")()` → `invalid call target` |
| 预算 | 500 层嵌套 → `expression is too deeply nested`（内核自带） |
| 静态分析 | `dump_ast("row.cod > params.cod && row.ph < 6")` → `bin(&&,bin(>,member(id:row.cod),member(id:params.cod)),bin(<,member(id:row.ph),int:6))` |
| 定义期检查 | `eval_checked` 报 `parse error at 1:4`、`unknown name ghost`（带行列） |
| 错误形状 | `{"$error"}` / `{"$undef"}` / `{"$inf"}` / `{"$nan"}` |
| 能力 | 算术/比较/逻辑/三元/正则(`matches`, RE2)/日期/聚合(`map`/`filter`/`sum`/`count`/`groupBy`)/管道(`\|`)/相对过滤 |
| 验证强度 | classic 方言 3,360+ 表达式与 JS 逐字节对拍；双引擎一致性 207 条语料 |

### 5.3 实测踩到的三个坑

1. **`eval_checked` 必须传第三个 `engine` 参数**，否则直接 wasm trap（`RuntimeError: illegal cast`）。
   上游 README 签名写的是 `(expr, env)`，**与实现不一致**。
   上游自己的 `wasm/BUILD.md` 才说清了这件事：“The adapter must always pass the third `engine` argument; omitting it throws `illegal cast`.”
2. **`js-string` builtins 有两个编译选项，缺一不可**：只给 `builtins` 会因数百个字符串常量 global 导入而实例化失败。
3. **浏览器版本门槛**：Chrome/Edge 130+、Firefox 134+、Safari 18.4+。

### 5.4 顺带发现一个现存事故级 bug

`expr.ts` 遇到**未知的 `$` 键会原样返回一个对象**，而 `truthy()` 对非空对象**恒为 `true`**。

实测：把 `$state` 误拼成 `$stat` → 返回 `{"$stat":"/cod"}` → `truthy()` = `true` → **条件永远成立**，
且校验器不报错、无 warning、无日志。嵌套在 `$cond` 里会直接走错分支（实测得到 `"超标"`）。

**这不是设计问题，是既有实现缺陷**。因此新增独立一期 P1 修它——
**不能**把它并进 MBEL 迁移，那等于让一个已存在的事故活到迁移完成那天。

---

## 6. 结论五：`@workflow/expression-mbel` 可以复用，但只限 server

### 6.1 我一度判断错误

我先探测后写了「该路径不存在、node_modules 里是断链」。**这是错的**——
我用错了相对路径（`../../workflow` 相对仓库根解析到 `/Users/dexter/workflow`，
而符号链接真实解析到 `/Users/dexter/workspace/workflow`）。

复核后：**包真实存在、已构建、可运行**。

| 项 | 事实 |
|---|---|
| 位置 | `/Users/dexter/workspace/workflow/workflow-server/packages/expression-mbel` |
| 形态 | private + **CommonJS**（`dist/` 已构建） |
| wasm | 570,353 B，MBEL **v0.3.7**，commit `0cf0b904` |
| sha256 | `78e589864d8191374d20141540ade162ebb31976ecfb3f7d606b47b6b79564c6`（已核对） |
| API | `MbelExpressionEngine`：`evaluate()` / `validate()` / `close()`，带 `timeoutMs`、错误码、类型推断 |
| 实测 | `require` 与 `import` 均可用；首次 ~25ms（worker+wasm 初始化），后续 ~100µs（worker 复用） |

### 6.2 但它不能给浏览器用

它依赖 `node:worker_threads`、`node:fs`、`node:path`，且是 CJS。**浏览器加载不了。**

所以形态是：**同一份 wasm，两个宿主适配层**：

| 端 | 做法 |
|---|---|
| **server** | **直接复用** `@workflow/expression-mbel`，不重写 |
| **studio / workbench** | 自建 `packages/core/src/mbel/`：`fetch(wasmUrl)` + `WebAssembly.compile(bytes, {builtins:["js-string"], importedStringConstants:"_"})`；参考 `oflows/src/expression/mbel.ts` 的 Deno 版 loader（把 `Deno.readFile` 换成 `fetch`） |

**硬纪律**：两端必须是**同一版本、同一份 wasm、同一 sha256**。
否则同一条规则在 studio 预览通过、server 落库给出不同结论——正是「单一权威执行位置」要防的。

### 6.3 三个必须在 P2 解决的风险

1. **★ `file:` 依赖跨出了仓库边界**（`../../workflow/...`）。
   这是**本机两仓并排**才成立的路径。换机器 / CI / 交付打包时路径不存在 ⇒ **`npm install` 直接失败**。
   **这是当前就存在的交付阻断项**，不是将来问题。
   处置：**A（推荐）** wasm 与 loader 收进 `packages/core/src/mbel/`，server 改为从 core 引，`file:` 依赖降级或删除；
   或 B 发布成真实包并锁版本。
2. **版本未锁**：`file:` 依赖没有 semver，隔壁仓库改一行，modu 行为静默变化。
3. **CJS × `"type": "module"`**：需专门验证一次打包/tsc 互操作，别默认能过。

### 6.4 可借用的两样现成物

- **错误码归一**：`EXPR_SYNTAX` / `EXPR_UNKNOWN_NAME` / `EXPR_TYPE_ERROR` / `EXPR_UNDEFINED_VALUE` / `EXPR_NON_FINITE` / `EXPR_BUDGET_EXCEEDED` / `EXPR_TIMEOUT` / `EXPR_PROTOCOL_ERROR` —— 浏览器侧照抄码表，保证两端错误语义一致。
- **超时与 worker 重启**：`timeoutMs` 默认 100ms，超时终止 worker 并重建。浏览器没有 worker 隔离，靠 MBEL 自带的 depth/steps 预算兜底。

### 6.5 该包有一个真实缺陷：时钟 ABI 用错了

实测（2026-10-29）：

```
evaluate('1 + 1')              → { value: 2 }                          ✅
evaluate('date("2024-01-01")') → { value: 1704067200000000000 }        ✅
evaluate('now()')              → EXPR_PROTOCOL_ERROR
                                 "Cannot convert 1793265115047 to a BigInt"  ❌
```

原因：wasm 时钟导入 ABI 是 **UInt64 纳秒（BigInt）**（我实测确认：传 BigInt 可用、传 number 报错），
但 `src/worker.ts:30` 写的是 `now: () => Date.now()`（number 毫秒）。

**一行可修**：`now: () => BigInt(Date.now()) * 1_000_000n`。

**影响**：所有依赖「当前时间」的规则不可用。只要业务规则出现时间比较，这就是阻断项。
**规避**：若采纳「wasm 收进 core 自建 adapter」（§6.3 风险 1 处置 A），天然不碰这个缺陷。

---

## 7. 结论六：`$state` 是管道，`$expr` 是计算

引入 MBEL 后必须回答：JSON 的 `$state` 与 MBEL 字符串怎么共存？答案是**划职责，不混用**：

| | 职责 | 形态 |
|---|---|---|
| **管道** | 「这个值**从哪来**」 | `$state` `$signal` `$event` `$template`（保留，纯取数不做运算） |
| **计算** | 「这些值**算出什么**」 | `$expr`（MBEL 字符串） |

衔接算子只有一个，且 `env` **必填**：

```jsonc
{ "$expr": "row.cod > params.cod",
  "env": { "row": { "$state": "/row" }, "params": { "$state": "/params" } } }
```

不给 `env` 就等于把整个状态树塞进去，`dump_ast` 采到的引用无法与真实依赖对应，静态分析形同虚设。

**命令层用另一套引用语法**（`$input.x` / `$rec.id`），与页面层互斥——
因为命令没有页面状态，页面没有步骤绑定，混用会让校验器无法判断引用解析自哪里。

---

## 7.5 结论六点五：service 层 = 固定骨架 + 六个命名插槽（**本会话最终落点**）

前面的分档、端归属、MBEL 选型，都只是在回答「逻辑放哪一层、用哪种机制」。
用户真正问的是第三个问题，我直到第 6 轮才听懂：

> 「用户输入或其他来源数据 → 中间处理（controller / service）→ 结果落库，
> 这个中间处理层通常在应用层提供，但**要能灵活配置**，像**预留的空**，不同项目填自己的逻辑。」

### 7.5.1 关键取舍：不做大洞，做命名插槽

| | 可配置的大洞（**失败做法**） | 命名插槽（**采纳**） |
|---|---|---|
| 形态 | 每个项目给一个「处理函数」或一段脚本 | 骨架定义 **6 个固定插槽**，各有输入/输出契约 |
| 结果 | 每个项目服务层都不一样，无法统一排障 | 骨架对每个项目**完全一样** |
| 校验 | 无法静态校验 | 可声明式表达 → 可校验、可 diff、可回滚 |
| 定位 | 「这个项目数据为什么不对」 | 「`validate` 插槽第 2 条规则拒绝的」 |

**核心判断：把业务语义留空，把工程语义焊死。**

### 7.5.2 六个插槽 + 固定段

```
POST /api/cmd/<name>              ← 通用控制器：只有一个
├─[固定] 认证/权限 → 事务开始 → 幂等检查
├─[插槽] beforeLoad  定位实体、粗粒度拒绝
├─[插槽] validate    能不能过（含跨行约束）
├─[插槽] enrich      从别的资源/外部系统补字段
├─[插槽] compute     派生值、汇总、税率
├─[插槽] decide      放行 / 转人工 / 拒绝
├─[固定] persist     声明式写库
├─[固定] 提交 + 审计（含各插槽耗时）+ outbox
└─[插槽] afterCommit 事务外副作用（通知、推送）
```

`persist` 放在固定段：它只执行声明式步骤，不含业务判断，这样审计/幂等/乐观锁只需实现一次。

### 7.5.3 三种填法，同一个契约

同一插槽位置可装：`{rule}`（MBEL 规则）/ `{expr}`（内联表达式）/ `{plugin}`（项目代码）。
三者实现同一个 `SlotHandler`，**对骨架完全等价**——

```ts
type SlotHandler = (ctx: PipelineCtx) => Promise<SlotResult> | SlotResult;
type SlotResult = { patch?: Partial<PipelineCtx>; errors?: BizError[] } | void;
```

**这才是「预留的空」的含义**：空的大小由契约固定，填什么由项目决定。项目写代码也是往空里填，不改骨架。

**沙箱硬约束**：插槽拿不到 `uow` / 裸连接 / `fetch` / `emit`。能自己发请求的插槽就是第二个应用，
事务和审计立刻失效。

### 7.5.4 不能做成插槽的（工程语义）

权限判定、事务边界、幂等**机制**（键可配、机制不可配）、审计、错误码体系、`version` 乐观锁——
全部焊死。**反过来做，平台就退化成脚手架。**

### 7.5.5 意外收益：一个入口收所有来源

界面录入 / Excel 导入 / 外部系统推 JSON / 定时重算——**四个入口都是同一个 `POST /api/cmd/<name>`**，
逻辑只写一份。传统三层架构里这通常被做成 4 个 controller、4 份 service，然后开始漂移。

### 7.5.6 我这次犯的第二个框架错误

我前两轮的回答把「业务逻辑」讲成了「规则 + 流程」，例子用工单审批和水质判断。
用户直接指出：**「我们的业务不局限在工作流」**。

正确的事实是：**① 计算、② 聚合、④ 写用例占了绝大多数，③ 状态机只占很小一格。**
项目管理里的典型逻辑根本不是审批：

| 真实业务 | 落哪 |
|---|---|
| 累计计量不能超合同量 | ②a 聚合 + ④ validate 插槽 |
| WBS 父任务产值由子任务汇总 | ④ compute 插槽 + 写回 |
| 单据编号 HT-202610-0007 | ④（并发安全，必须服务端） |
| 计量通过后生成结算台账 | ④ persist + afterCommit |
| 单价×量×税率 | ④ compute |
| 项目月度产值汇总 | ②b 命名查询 |
| Excel 导入 500 行 | ④（幂等） |

**结论：④ 写用例（插槽管道）才是主干，不是 ③ 流程。**

### 7.5.7 第六轮追问：MBEL 做纯计算，但「离不开编程能力」

用户的下一句更准：**「MBEL 可以做纯计算，但好像也离不开编程能力，比如调外部接口。」**

这句直接暴露了我 §3.4 的两个缺口：

1. 沙箱写成「禁止一切 I/O」，但**没给外部调用留正规通道** → 插件必然退化成裸 `fetch`；
2. 时序图把「事务开始」放在 `enrich` 之前 → **等于在事务里发 HTTP**，生产事故模板。

### 7.5.8 定下来的六条决策（§3.4.10）

| # | 决策 | 关键理由 |
|---|---|---|
| 1 | I/O 由**集成（Integration）**承担，表达式里永不出现 URL/token | 端点、凭据、超时、重试全部可 diff、可换环境、可审计 |
| 2 | **多步编排 = 插槽的有序列表，不引入 `chain` 关键字** | 插槽本来就是有序的，`into` 累积绑定天然形成数据依赖链；再加 `chain` 是同一个东西的第二个名字，且会诱导人去设计编排语言 |
| 3 | 允许：顺序多步 / 条件跳过 / 失败策略；**禁止：循环、并行、补偿、分支** | 「一条数据流水线」vs「一个有分支的流程」——后者是流程引擎，铁律 8 禁止重造 |
| 4 | 用**预算**把链钉死：≤8 步、单步 ≤3s、总 ≤10s、同参只调一次 | 预算不是性能优化，是治理手段，让声明式链在结构上长不成流程引擎 |
| 5 | `enrich` 只允许 `effect:"read"`；**写外部必须放 `afterCommit`** | 事务未提交时外部已写成功 → 无法回滚 |
| 6 | 每次调用落**快照**（`integration_call_log`） | 否则「历史重放 diff」不可复现；也是与外部系统对账的唯一证据 |

**回答用户那句判断**：

| 用户的判断 | 结论 |
|---|---|
| MBEL 可以做纯计算 | ✅ 对，且**应该只做纯计算** |
| 离不开编程能力 | ✅ 对，但编程能力落在三个受控位置：**声明式集成** / **adapter** / **插件（受控 `ctx.call`）** |
| （隐含）插槽里写代码调接口 | ❌ 不行——可审计性、凭据隔离、事务边界、回放确定性会同时失效 |

**一句话**：**插槽不提供 I/O 能力，只表达「要什么」；「怎么拿」由骨架按配置执行。**

---

## 8. 结论七：渲染期异步化（本次选型最大的改动面）

wasm **加载是异步**的（求值本身同步），而渲染路径目前**同步**求值
（已核对 `spec/renderer.tsx:139-140,157` 直接调 `resolveValue`/`resolveProps`）。

对策（沿用仓库既有做法，不另发明）：

- 内核**按需懒加载 + 进程内 promise 单例**（对齐 `system/db.ts:80` 的注释「静态 import 会让首屏也要加载它」、`db.ts:51` 的「不加缓存会开出两个实例」）；
- 含 `$expr` 的元素在未就绪时走 **loading 态**（复用现有 `loadingInto` 声明式机制）；
- **禁止**在 `bootstrapConfig()` 无条件预载 —— 那会把 570 KB 压进所有页面首屏。

---

## 9. 我写错又改回来的五处（留作提醒）

诚实记录，因为这五处都曾写进文档：

| # | 错误判断 | 事实 | 教训 |
|---|---|---|---|
| 1 | 把 `packages/core` 当成「第四端」 | 它是共享库，不可构建不可部署 | 别把实现单元当架构单元 |
| 2 | 「不抽包会拖进 react/antd」 | 纯模块子集零第三方依赖，只有 `runtime.ts` 因**一行值导入**拖 4 个 react 模块 | 结论要用探针测，不能靠印象 |
| 3 | 「`@workflow/expression-mbel` 是断链」 | 真实存在、已构建、可运行 | 相对路径级别搞错会得出完全相反的结论 |
| 4 | **把「业务逻辑」讲成「规则 + 工作流」**，例子只用工单审批和水质判断 | 项目管理里绝大多数逻辑是计算/聚合/写用例，状态机只占很小一格（见 §7.5.6） | 例子决定读者对方案的理解边界；举错例子等于讲错方案 |
| 5 | **时序图把「事务开始」放在 `enrich` 之前**，同时沙箱「禁止一切 I/O」却没给外部调用留通道 | 等于「在事务里发 HTTP」+ 逼插件裸写 `fetch`（见 §7.5.7–7.5.8） | 沙箱不该只写「禁止」，必须同时给替代通道；否则禁令会被绕过 |

第 4 处代价最大：用户连问两轮「怎么兜住业务逻辑，还是没明白」「我们的业务不局限在工作流」，
才暴露出我一直在讲**分类和归属**，没讲**中间处理层怎么被填上**。
最终落点是 §7.5 的六个命名插槽——这本来应该是第一轮就给出的答案。

第 5 处是最危险的一处：**它不会立刻暴露，而是上线后表现为长事务与连接池耗尽**。

---

## 10. 最终分期（8 期，P0–P7）

| 期 | 内容 | 依赖 |
|---|---|---|
| **P0** | 依赖纪律：server 声明 `@modu/core`、`check-boundaries` 加 R6a/R6b、拆 `runtime.ts` 值导入 | 无 |
| **P1** | **修正确定性缺陷**：未知 `$` 键报错（现状恒为真） | 无（与 P0 并行，独立价值） |
| **P2** | **MBEL 内核接入**：vendor wasm + sha256 + 能力检测 + 三个 adapter 文件 + `$expr` 衔接 + 懒加载 | P0 |
| **P3** | `logic/types.ts` + `resolveLogic`（四算子）+ `validateLogic` + `verify:logic` | P2 |
| **P4** | **插槽管道**：`PipelineCtx` / `SlotHandler` 契约 + 六插槽执行器（mock 内存 UoW）+ `command.invoke` + `plugin:<name>` 注册表 + 多写动作 `sequence` 降为告警 | P3 |
| **P5** | 状态机 spec + `availableTransitions` + 编辑器 | P3 |
| **P6** | server：命令执行器 / UoW / outbox / 审计 / 幂等 | P4、P0 |
| **P7** | studio 规则 UI（接 `eval_checked`）+ 参数表维护 + dry-run 沙箱 + 历史重放 diff | P3、P6 |

依赖图：

```
P0 ──► P2 ──► P3 ──┬──► P4 ──► P6 ──┐
                    │               ├──► P7
                    └──► P5 ────────┘
P1（独立，随时可做）
```

**P1–P5 都不等服务端**：契约、wasm 内核与求值在浏览器/Node 双环境跑通即可，
服务端落地时只搬**执行器**，spec 与表达式一个字节不改。

---

## 11. 未决 / 待确认

| # | 事项 | 当前倾向 |
|---|---|---|
| 1 | 命令层是否升为一等公民（新增 `command.invoke`，把多写动作 `sequence` 降为反模式） | 建议：是 |
| 2 | ⑤ 类代码插件现在就做，还是留到第一个真实项目 | 建议：接口现在定死（`CommandHandler` / `CommandCtx`），实现留到有需求 |
| 3 | wasm 归属：收进 core 一份，还是 server 用隔壁包那份 | 建议：**收进 core**，消除 `file:` 跨仓依赖（§6.3 风险 1） |
| 4 | 浏览器下限（Chrome 130+ / FF 134+ / Safari 18.4+）对外怎么表述 | 已确认接受，需写进交付文档 |

---

## 12. 本次会话的产出物

| 产物 | 说明 |
|---|---|
| [docs/requirements/business-logic.md](../../requirements/business-logic.md) | **规范**：v1（123 行）→ v2（877 行），新增 §3.2 表达式内核、§8.5 端归属、§12 运行时要求等 |
| 本文 | 会话记录：推理过程、被推翻的判断、实测证据 |
| 实测脚本（未落盘） | 直接在 `node -e` 里跑的探针：`require.cache` 依赖分类、wasm 加载、沙箱逃逸、预算、`dump_ast`、`eval_checked` |

**未产生代码改动**——按 AGENTS.md「需求变更先改文档，再改代码」。
