# Mastra 框架与 Mastra Factory 拆解：对 modu 的 agent 交付层启示

> 状态：🔍 **分析**（2026-11-24）· 非需求、非排期、不改变任何现行约束。
> 信息源：① `mastra.ai/docs` 的 `*.md` 原文（每页都是给 agent 读的当前参考）；② npm 包
> `@mastra/factory@0.30.0`（Apache-2.0，含 1671 行 README 与全部类型声明）；③ `mastra-ai/mastra`
> 仓库结构、`mastra-ai/template-factory{,-self-hosted}` 两个装配模板；④ 三篇 Factory 发布博客
> （2026-07-27 / 09-08 / 11-18）；⑤ **本仓库代码实测**（路径均可在工作区直接打开）。
> DeepWiki 在本机被 Vercel Security Checkpoint 拦住（HTTP 429），未作为信息源——改用一手文档 +
> 发版源码，证据强度更高。证据表见 §9。
>
> 本文所有「启示 / 建议 / 路线」都是分析结论，**未进入任何排期**（现行唯一排期仍是
> [delivery-plan-2026Q4.md](delivery-plan-2026Q4.md)，其 §7 明确不含 AI 员工/知识库）。

---

## 0. 一页结论

1. **Mastra 的真正贡献不是 agent 框架，而是把「agent 干活」这件事分了层**：framework（原语）→
   harness（耐用执行/信号/目标/上下文）→ factory（板/阶段/会话/沙箱/集成）。每一层都能单独采用，
   产品只多一层。原话：*"Mastra started as an agent framework. Then we shipped long-running agents.
   We became a harness framework. And now Mastra is also a factory framework."*
2. **Factory 的瓶颈从来不是生成能力，而是「可复核的推进」**。他们先做全自动，结果
   *bursty、难得审*，于是改成**每阶段可切换 manual/auto**；对外汇报的指标也全是流程指标
   （triage 6.9h→11min、issue→merge 56.4h→28.2h），不是 token 吞吐。
3. **阶段是数据，不变量是代码**。`@mastra/factory` 的 board 存在项目库里、可被人改，但代码按
   board key 保留「必须存在的阶段 / 必须允许的移动」，改坏了直接 `422 code_behaviour` 拒绝。
   这是「配置可演进 + 不变量不可越过」的工程化样板，和 modu 铁律 4 是同一族思路。
4. **「判决」是他们的一等公民**：evals 有 `gates`（必须 1.0）/`scored`（阈值）/`verdict
   passed|scored|failed`；工作项的退出靠 `exitTool` 成功，且**工具成功本身不移动卡片**。
   modu 现在只有退出码，没有判决对象——这是最值得补的一块。
5. **状态信号（state signal）比记忆更重要**：每张卡对应一段 `<factory-work-item>` 状态，只在变化
   时重渲染；agent 不靠对话记忆知道自己在哪。推论——**modu 不需要实现记忆压缩，它需要
   「可重建的状态」**；modu 的事实本来就在 spec/audit/claims 里。
6. **自动化档位由事实决定，不由模型决定**：`autoStartWhen` 只看 `item.trusted`（作者有无写权限）、
   labels、来源等事实；外部作者的卡片直接落在 Intake，**什么都不会自动开始**。modu 已有可比事实集
   （提案来源、kind、目标路径、tests、diff），且已有 MBEL 可写这类条件。
7. **modu 已经领先的地方不要改**：确定性校验（物料契约 + validateSpec）、审批 DSL（会签/超时/升级/
   转交/冻结审批人）、ChangeSet 的 beforeHash + 备份 + 回滚 + 审计、casbin+data_scope、形式化与
   全量门禁。Mastra 的 approval 是内存态的（重启即 stale，官方明说），modu 的审批是库里的。
8. **如果只做一件事**：把 ChangeSet 从「一份带哈希的提案」升级为「**带判决、带阶段、带工作项 id 的
   交付单**」。成本最低、杠杆最大，且不需要新存储——现有 ChangeSet/audit/proposals 加字段即可。

---

## 1. 事实基线

### 1.1 Mastra 框架的三层（官方文档的自述结构）

`llms.txt` 的 "When to use Mastra" 与 docs 目录本身就是分层证据：

| 层 | 提供什么 | 代表原语 / API | 解决的问题 |
|---|---|---|---|
| **framework** | agent、tool、workflow、memory、RAG、MCP/A2A、server adapter | `Agent`、`createWorkflow/createStep`、`Memory`、`@mastra/mcp` | 一次请求内把模型接上工具与数据 |
| **harness** | 跨请求/跨重启的耐用执行 | durable agent、background task、**goal**、schedule、**signal**、`AgentController` | 长任务：断线、重启、转向、人工介入 |
| **factory** | 板 + 阶段 + 会话 + 沙箱 + 集成 + 预览 | `MastraFactory`、`defineBoard`、`upsertBoard`、`Runner` | 把「一堆长任务」变成「一条受治理的产线」 |

harness 的自述目标写得非常直白：

> A harness lets an agent pursue long-running, complex goals while keeping its work **durable,
> visible, and steerable**. It preserves progress across retries and interruptions, while giving
> people and other systems a way to **inspect progress, add context, approve actions, redirect the
> agent, or stop it**.

这四个动词（inspect / add context / approve / redirect）就是 modu 目前完全没有的交互面。

### 1.2 关键原语的事实清单（够写代码的粒度）

| 原语 | 最小契约 | 关键语义（易被忽略的） |
|---|---|---|
| **Snapshot / suspend / resume** | 步骤声明 `resumeSchema`；`suspend({})` 存快照；`run.resume({ step, resumeData })` 从**步骤 id** 恢复 | 快照落配置的存储，**跨部署与重启**；时间旅行按历史快照重放 |
| **Signal** | `agent.subscribeToThread({resourceId, threadId})` 先订阅，再 `sendMessage`/typed signal | 默认投递给「当前 run 或空闲线程」，发送方**不必判断 agent 是否在跑**；跨进程需共享后端 |
| **State signal** | 名字 + 作用域 + 只在内容变化时重渲染 | 例：`<factory-work-item>` 携带卡片全部事实；`<factory-sessions>` 只列 ≤20 行、24h 过期 |
| **Goal** | `goal: { judge, maxRuns }` + `setObjective()`（存 thread state） | 循环内由 judge 判定 done / continue / **waiting for person**；预算耗尽 → `paused`；判据只能来自 objective 文本（"state the done and waiting criteria in the objective"） |
| **Observational Memory** | `observationalMemory: true` | Observer 在 30k token 处把旧消息压成带日期的观察（**压缩 5–40 倍**），Reflector 在 40k 处再压；三层上下文 = 近期消息 / 观察 / 反思；上下文溢出自动降级重试 |
| **Gates & verdicts** | `runEvals({ gates, scorers })` → `verdict` | gate 必须均分 1.0；`notScorable()` 不计入；判决三态 `passed/scored/failed` |
| **Sandbox** | 文件系统 + shell + code + skill + LSP，provider 抽象（Docker/E2B/Modal…） | Factory 里是「每个会话一个 repo 已 clone 的沙箱」 |
| **AgentController** | Controller 常驻 / Session 活态（`id/model/state/grants/run`）/ Thread 持久 | Session 是「一次工作的运行时」；`permissions.setForTool({policy: ask})` 到 `respondToToolApproval`；**approval gate 在内存里，重启后一律 stale**，用 `onStaleToolApproval` 结清 |

### 1.3 Mastra Factory 是什么（产品事实）

- **形态**：GitHub/GitLab/Linear/Jira/incident.io → **configurable boards**（Intake→Triage→Planning→
  Build→Review→Done）→ 每阶段 agent 在沙箱里干活 → PR + 预览链接 + 人工审批；Slack 原生（ambient
  mode、生成式 UI、线程内审批）。
- **交付形态**：`npm create factory` 脚手架 → 一个 `src/mastra/index.ts` 装配
  `new MastraFactory({ storage, vector, integrations, sandbox, secretEncryption })`，`prepare()` /
  `finalize()` 与宿主 `new Mastra()` 配对。**Factory 自身不在公开 monorepo 里**（`ee/` 只有 LICENSE），
  运行时代码以 `@mastra/factory` 包发布。
- **对外数字**（他们自己给的，可复核度中等）：

| 指标 | 之前 | 之后 | 备注 |
|---|---|---|---|
| Factory 产出占比 | — | PR 的 **25–35%**、issue 的 **50–60%** | beta（2026-09-08） |
| 人均周合并 PR | 9.5 | **16.9**（+78%） | 其中人写 12.4 / Factory 4.5 |
| triage 中位时长 | 6.9h（8 月） | **11min**（11 月，91% 由 agent 做） | 33%→47%→63%→91% 逐月 |
| issue→合并 | 56.4h | **28.2h** | 开 PR 中位 15.7h；启动后 76min 内开 PR |
| 周活使用人数 | ≤3（beta） | **19–24** | 「信任是逐周挣来的」 |

### 1.4 他们自己的「软件工厂」四流派

> Goal-driven（一个 supervisor 冲 /goal）· **Staged automation**（每段显式闸门、变更可度量可回滚）·
> **Learning infrastructure**（组织记忆 + 生产结果反哺下一次）· Human workflow redesign。
> 我们偏向 (2) 和 (3)。

这段话是整份报告最重要的定位依据：**Factory 不是「让 agent 自主」，而是「给 agent 装闸门 + 攒记忆」**。

---

## 2. 可迁移机制（每条：问题 → 契约 → Factory 怎么用 → modu 对应物）

### 2.1 阶段是数据，不变量是代码

- **问题**：流水线要按团队改，但改坏会破坏系统自己的推进逻辑（合并 PR 要能自动把卡移到 Done）。
- **契约**（`@mastra/factory` 的 board 模型）：
  - 存库的 board = `{ key, name, phases[] }`；phase = `{ key, name, kind: resting|working|terminal,
    runner?, autoStart?, autoStartWhen?, exitTool?, tools?, nextPhases? }`。
  - 代码按 `key` 保留**code behaviour**：必须存在的阶段及其 `kind`、初始阶段、必允许的移动
    （`requiredNextPhases`）、`sourceClosed` 指向终态。编辑违反 → `422 code_behaviour`（逐条列出冲突）。
  - 迁移只填「仍是旧默认值」的字段，人改过的一律不动；新版本不自动改写项目已存的 board。
- **Factory 用法**：`work` 是内建 board；`factory.upsertBoard(board, {projects:'all'})` 在每次启动
  `prepare()` 之后写自己的 board；删阶段时若有卡片 → `409 phase_in_use`。
- **modu 对应物**：铁律 4 的「校验 → diff → 应用」+ ChangeSet 的 `kind` 绑定 target 已经有同样精神；
  但 modu 没有**流水线**这个对象，所以「哪一步该自动、哪一步必须人审」只硬编码在代码与流程里。

### 2.2 工作项 / 来源 / 板位三分离

- **契约**（README 明写，落三张表）：
  - `factory_work_items`：provider 无关的 id/title/parent；
  - `factory_work_item_sources`：provider/key/URL/state/labels/author（**一个工作项多个来源**）；
  - `factory_board_items`：board/阶段/会话/revision/process 元数据 + 信任戳（`authorTrusted`、
    `factoryAuthored`）；对外读的是三者 join 出来的 `Card`。
- **关键细节**：来源刷新只 bump source revision，**不动 board item revision**，所以不会让待审批的
  阶段移动失效；缓存与增量同步都按这个语义设计。
- **modu 对应物**：无。modu 的 proposal / ChangeSet / audit 各自独立 id、互不引用（见 §4）。

### 2.3 Runner / exitTool / 会话上下文

- **runner** = `{ agentId?, skill?, context?, instructions?, goal? }`，是**阶段启动工作的唯一方式**；
  `context` 是会话键，**共享 context 的阶段共享同一个会话**（planning→building→review 一条上下文长起来）。
- kickoff 只用**卡片 URL**（外部作者写的标题包在 `<untrusted-source-description>` 里），其余事实从
  状态信号读——**提示词注入的结构性防御**，不是靠提示词叮嘱。
- **goal** = `{ objective, maxRuns 1..50 }`，judge 用会话自己的模型；`waiting` 会把 run 停在注意力视图；
  卡片离开阶段 → goal 标记 done。
- **exitTool**：阶段「扣住」卡片直到该工具成功（`submit_plan` 需计划被批准），否则其它移动被
  `approval_required` 拒绝；**工具成功本身不移动卡片**（agent 自己移，或 board 的 tool 规则移）。
- **tools**：阶段授予会话的工具随卡片走，离开阶段即失去；离开后再调判决工具被拒。
- **modu 对应物**：`approvals.json` 的步骤/会签/超时/升级 + `onApprove/onReject` 回调命令**语义更强**
  （库里、可审计、冻结审批人快照），但它是**业务单据审批**，不是「agent 工作的闸门」。

### 2.4 并发准入与队列

- 每进程默认 **10 个自动 run**，超出排队（最旧优先）；**交互回复预留 2 个 slot** 并优先领取
  （可借用自动 slot）；卡片显示 `Queued (#3)`；`GET …/run-queue` 暴露 slots/running/queued/lane。
- 会话空闲 30 分钟卸载（保留 thread/消息/会话行/沙箱）；**释放沙箱**与**卸载会话**是两件事。
- **modu 对应物**：outbox 单活 + 调度器文件锁 + 幂等键；**没有**「同一项目同时几个 agent 在改」的准入。

### 2.5 每个 run 恰好一份终报

- 每个 run 结束（无论谁发起）必须有一份 final report：`done/high`、`failed/urgent`、`blocked/urgent`
  （指名要审批的工具）、`progress/low`（未读时后写覆盖前写）；agent 没发 → Factory 兜底发
  （标 `backstop`），并核对「自 run 开始以来是否已有终报」防重复。
- 会话间消息：`factory_signal_session` 带优先级；**回复只能回给「到达过自己 thread 的那条消息」**，
  不能自填地址 → 两个 agent 无法互相 ping-pong；同一目标 10 分钟内 ≤10 条，超出排队并告知发送方。
- **modu 对应物**：无（MCP 是一问一答的工具调用，没有 run/终报概念）。

### 2.6 工具按「谁发起这一轮」授权

- 读工具每轮都有；**管理类工具只在「人发起的那一轮」出现**（通知/webhook/渠道来的文本无法驱动）；
  唯一例外是 `factory_signal_session` 允许回自己启动的子会话。
- 自动批准模式下「会话里的工具不经询问直接跑」，官方因此写明：只接允许它代表你行动的账号；并按
  名字过滤（含 `delete`/`archive` 的一律不接），并**承认这挡不住 SQL DROP 之类的破坏**。
- **modu 对应物**：v2.12 的「闸门参数不可伪造」「审批回调只认引擎路径」是同一族防御；但 MCP 的
  写工具目前没有「本轮由谁发起」的概念（stdio 会话里没有 turn 概念）。

### 2.7 判决与门（evals & verdicts）

- `gates` 必须均分 1.0 才过；`scorers` 可带阈值；`verdict` 三态；`gateResults[]` 带 id/passed/score；
  单项 `notScorable()` 从均值剔除，抛错记 0。
- Factory 的工程化用法：`exitTool` 成功 = 该阶段的硬门；`factory_record_review_verdict` 是 review 阶段的
  工具；PR 评论 + CodeRabbit 之类的信号**自动送达**会话（"without any configuration the work item
  subscribes to the reviews and automatically addresses the comments"）。
- **modu 对应物**：门禁极强（`npm run check`/`modu test`/形式化），但**判决不落盘、不绑定变更**。

### 2.8 注意力视图（attention）与增量同步

- `GET …/work-items/starters` 直接回答「新会话该干哪张卡」：失败的 run、**要求修改的 PR**、等待 review
  的 PR（含最旧等了多久）、已 triage 等人处理的、未 triage 的、没有计划的 bug、未开始的标签、陈旧 PR。
- 板列表支持 `since` 游标 + `removedIds` + `check` 校验值（`boardCheck` 不符就整板重读）；`ETag`/304；
  phase 视图按 `{id, version}` 只发首屏。**为「很多卡 + 很多客户端」设计的读路径**。
- **modu 对应物**：cockpit 有变更列表与发布就绪度，但没有「按原因分桶的待办」。

### 2.9 上下文压缩（Observational Memory）

- 30k token 触发观察（每 6k 预生成一批，到点激活，保留最近 20%），40k 触发反思整篇重写；
  压缩比 5–40 倍；观察带日期与重要度符号（🔴/🟡）；同步观察会写「当前任务 / 建议下一步」。
- 官方定位：*"the agent keeps working past its context limit without compacting and without losing
  earlier decisions"*，且观察追加在稳定前缀上 → **吃满 prompt cache**。
- **modu 对应物**：无；但 modu 也不需要——modu 的状态在文件里，**可重建**比**可压缩**更划算（见 §5-E）。

### 2.10 知识库（graph wiki，beta 博客口述）

- 节点 = 实体（事实 + 引用 + 指向来源会话的链接），边 = 实体关系；页面 = `name / kind / content / links`；
  由「知识策展 agent」维护。目的：triage 时给出**带证据的调查**（"six failing reproduction assertions and
  identified the server integration as the owner"），而不是复述 issue。
- **modu 对应物**：`platform/claims.json`（主张 + 锚点）、`platform/gaps.json`、`.modu/audit/*.jsonl`、
  `docs/`——**结构化程度高于 Factory 的 wiki，但没有检索入口**。

### 2.11 持久执行的真实账单（最容易只抄功能、不抄代价的一层）

| 机制 | 事实 | 对 modu 的含义 |
|---|---|---|
| 快照 = 全部执行状态 | 官方定义："a snapshot is a serializable representation of a workflow's **complete execution state**"：每步状态、已完成步骤输出、执行路径、挂起步骤、剩余重试、恢复上下文；durable agent 的快照 *"holds the conversation and every tool result so far"*，每个检查点一条 JSONB | 状态体积与工具输出同阶；modu 若存 run 快照，等于把每次取数结果再复制一份 |
| 何时落盘是策略 | `shouldPersistSnapshot`：`pending/paused/suspended` **必存**（`resume()` 与工具审批需要）；`running` 仅在 `recovery.durableAgents:'auto'` 时每步都存 | 「每步都存」是显式选项，不是默认 |
| 恢复会重复计费 | 恢复从最后一个快照继续：**不在快照里的工具调用会重跑，没保存的模型响应会重新请求，并且再次计费** | 幂等不是可选项；副作用型工具必须带业务幂等键 |
| 幂等键半可靠 | `context.agent.toolCallId` 在同一调用重放时相同，但 provider 可能复用 ID；**子 agent 的内部调用不被检查点覆盖，重放时 id 会变** | 只能当「半可靠」；业务键必须自己带 |
| 租约与围栏 | 每次 run 领取租约、5s 续、15s 失效；**没有 fencing store 时，陈旧执行的写入不会被拒**（只告警） | 与 modu 的 outbox 单活 + 数据目录锁同构；modu 有锁，但同样没有「写入围栏」 |
| 取消是协作式 | 靠 `abortSignal`；忽略信号的工具会继续跑；**已经在外部完成的工作不会被回滚** | 「停止」只能尽力而为；modu 的 apply/rollback 是事务式，这点反而更强 |
| 信号不是队列 | *"Signals are not a durable queue unless `persist` or notification records are used. PubSub retention ≠ queue."* 中途打断只在「内容产出前」尽力尝试；排队在进程内存里，进程退出即丢；订阅重启后消失除非重建 | 想要 steering，必须先有**持久收件箱**（modu 的 outbox 就是） |
| 恢复有预算 | 一次启动恢复最多并发 5 个 agent、每个等 5 个 run、总时长 30s；超时的 run 记 `retryAt` | 恢复本身要限流，否则重启风暴 |

一句话：**持久执行是一份「快照 + 租约 + 幂等 + 恢复预算 + 计费后果」的完整合同**，不是加一个
`durable: true`。这一节是整份报告里最应该先读的部分——它解释了为什么 modu 不该去造 run 引擎。
两条可直接引用的推论：① **durable 执行属于 workflow 层，不属于 agent 层**（agent 只是薄壳，
流式/恢复/重放都从同一个持久 run 派生）；② **投递语义是 at-least-once，把它当 exactly-once 就是 bug**。

---

## 3. Factory 的工程细节（值得读，不必照抄）

| 细节 | 事实 | 为什么值得记 |
|---|---|---|
| 存储 | 一个 `FactoryStorage` 后端同时供 **agent 存储 / 应用表 / 分布式项目锁 / better-auth** | 单后端多域，`FactoryStorageDomain` 报每域就绪与初始化错误（`ensureReady()`） |
| 迁移 | 旧表保留、先拷 open 卡、后台拷完、tombstone 防复活、冲突跳过不阻断启动、一行摘要日志 | 「可观测的迁移」而不是「安静的迁移」 |
| 健康指标 | `process/postgres/redis/sandbox/intake` 分组，默认全关，每进程每分钟上限 500 条 | 指标本身要计费，所以**默认关 + 有配额** |
| 遥测 | 只发有界类别（`page: work|review|settings`）、不发明文 URL、不发 prompt/输入值 | 隐私边界写在契约里 |
| 空闲卸载 | 30 分钟；有 run 在飞/等审批/浏览器订阅/沙箱后台进程时**不卸** | 「内存跟着在用的会话走」 |
| 会话模型 | Beta 期有 supervisor + work session 多种；后来统一成**一种会话**（都能对板、开子会话、回传上下文） | 官方把这条列为「挣到信任」的改动之一 |
| 沙箱 | `LocalFactorySandbox` 警告：以服务用户身份跑命令、可访问文件与网络，共享主机必须换 E2B | 诚实边界，与 modu「进程内脚本不是安全沙箱」同款 |
| 配置版本 | `configVersion` 盖在审计行与「延期决策」上，handler 行为变化就 bump | 审计要能指回「哪版行为」 |

---

## 4. modu 现状盘点（代码实测，2026-11-24）

### 4.1 已经有的（比 Mastra 更硬的部分）

| 能力 | 现状 | 证据 |
|---|---|---|
| MCP 能力面 | 38 个工具：`list_materials`/`get_authoring_guide`/`get_skill`/`validate_spec`/`submit_spec`/`spec_apply`/`logic_apply`/`pack_*`/`project_*`/`submit_requirement`/`describe_capability`/`explain_gap`… | `scripts/modu-mcp-service.mjs`（已迁 mesa-pro） |
| 提案 → 应用 | 8 种 ChangeSet `kind`（page/menu/datasource/logic/model/schedule/theme/iam），`beforeHash` 并发保护、备份、审计、回滚、`env promote` | [modu-server/src/changeApply.ts](../../modu-server/src/changeApply.ts) · [envPromote.ts](../../modu-server/src/envPromote.ts) |
| 审批 DSL | 顺序多步、会签 `any/all`、`when`（MBEL）、`timeoutHours` + `notify/approve/reject/escalate`、转交/代理、**提交时冻结审批人快照**、`resourceStateWhen` 前置闸门、`onApprove/onReject` 回调命令 | [packages/core/src/logic/approvals.ts](../../packages/core/src/logic/approvals.ts) |
| 运行时 | outbox（单活 + `FOR UPDATE SKIP LOCKED`）、调度器文件锁、幂等、CAS 乐观锁、参数表（site→org→global）、写网关（白名单→casbin→资源ACL→字段策略→审计） | [modu-server/src/](../../modu-server/src/) · AGENTS.md §二 |
| 门禁与形式化 | 100 余道 `verify` 脚本 + TLA+/PBT + DSL 测试工件 + 主张/缺口/退役三本台账 | `package.json` · [platform/](../../platform/) |
|  cockpit | 只读驾驶舱 + 变更评审 + 权限矩阵 + 页面设计器（草稿内存态）+ 真实数据预览 | [modu-server/src/cockpitServer.ts](../../modu-server/src/cockpitServer.ts) |
| 自省 | `capabilities.json` / `claims.json` / `gaps.json` + `verify:positioning` / `verify:docs` | [platform/](../../platform/) · [scripts/verify-docs.mjs](../../scripts/verify-docs.mjs) |
| 自同步 skill | `get_skill` **按当前代码现生成** SKILL.md（物料清单/配方与实现同源） | `scripts/modu-mcp-service.mjs`（已迁 mesa-pro） |

### 4.2 缺的（正是 Mastra 的 harness + factory 层）

| 缺口 | 具体表现 | 对应 Mastra 机制 |
|---|---|---|
| **G1 没有工作项** | 提案是文件（`.modu/proposals/**`），ChangeSet 是另一个 id，audit 只记事件；没有「这件事现在到哪一步、卡在谁手上」 | work item + board item + phase |
| **G2 没有持久执行** | MCP 是逐次调用；长任务的状态在外部宿主的上下文里，断了就没了；无 run 概念、无终报 | durable run / suspend-resume / run queue |
| **G3 判决不落盘** | `validate_spec`/`modu check`/`modu test` 的结果只在 stdout 与退出码里，**不绑定到具体 ChangeSet 与 revision** | gates + verdict + gateResults |
| **G4 没有自动化档位** | apply 只有「人来决策」一条路；没有「哪些 kind/来源/规模可以自动过」的规则 | `autoStart`/`autoStartWhen` |
| **G5 没有注意力视图** | cockpit 有列表，但没有按原因分桶的「需要我」 | attention / starters |
| **G6 没有并发准入** | 多 agent 同时改同一项目不会被拒绝或排队（只有文件级 CAS 在 apply 时兜底） | run cap / `sessionHeldCardIds` |
| **G7 没有组织记忆** | 每次新会话重新推导；`claims/gaps/audit` 是结构化事实但无检索入口 | knowledge graph + OM |

### 4.3 两处「说法与实现」的对齐检查

- **铁律 10（应用侧只提案）成立**：`submit_requirement` 落 `.modu/proposals/requirements/`，`submit_spec`
  落提案且 `spec_apply` 需显式 `--allow-apply`。这正是「factory 的 Intake + 人工闸门」雏形。
- **审批引擎 vs 变更评审是两套**：`approvals.json`（业务单据）与 `POST /api/changes/:id/decision`
  （配置变更）各有状态机，互不复用。Mastra 只有一个「decision」概念——这是差距，也是**收敛机会**。

---

## 5. 启示（按 ROI 排序；每条给最小实现 + 「不做什么」）

> **已被合并方案收敛**：本节 §5-C 的 7 段 `stage` 枚举、§5-B 的 `verification` 字段与 §5-E 的
> `workitems/<id>/context.md`，已在 [agent-delivery-loop.md](agent-delivery-loop.md) 定案为
> **派生状态**（不落 stage）、**`afterHash` + `contextHash` 两把锁**、**引用 `.modu/mcp/context/`
> 而不另建 context 文件**。读交付层设计请看那份，本节保留作证据与推理过程。

> **前提（可反驳）**：modu 的下一步竞争点是「把外部 agent 的生产力接进来，同时不牺牲确定性」——
> 因为写作成本已经降到接近零（Mastra 的实证：单人周合并 PR +78%），瓶颈移到「复核与治理」。
> 本文 §5 的建议只在这一前提下成立。**若 modu 的目标只是「人手工搭页面」，§5 全部不成立**，
> 只需读 §2.11（别造 run 引擎）与 §6（别抄清单）。

### A. 先给 agent 交付分层，再谈能力

**问题**：modu 的 agent 面从 12 个 MCP 工具长到 38 个，能力越来越多，但「一件事怎么从需求走到上线」
仍然只在人的脑子里。工具是动词，缺的是**名词**（工作项、阶段、判决）。

**启示**：把 modu 现有的「三层三端」再叠一条正交轴——**交付成熟度**：

```
L0 能力层（已有）：spec DSL · 数据源 · 模型 · 命令 · IAM · 物料
L1 交付 harness（半有）：提案 → 校验 → 判决 → 应用 → 回滚 → 审计
L2 交付面（缺）：工作项 · 阶段 · 注意力视图 · 并发准入
```

**最小实现**：只加 §5-B/§5-D 两个字段，不新建服务。
**不做**：不建「modu 版 agent 框架」，不引入模型层（模型归外部 harness）。

### B. 判决（verdict）必须是一等对象

**问题**：Mastra 的 `verdict` 能被 CI 消费、被 UI 展示、被 board 当门；modu 的校验结果出了终端就没了。
后果：reviewer 无法区分「验过了」和「没验」，agent 也无法自证。

**最小实现**（改 3 处，无新存储）：

```jsonc
// .modu/proposals/changes/<id>.json 里加一段（ChangeSet 已存在，只加字段）
"verification": {
  "revision": "sha256:…",              // 被验内容的摘要，不是 commit
  "verdict": "passed",                 // passed | scored | failed
  "gates": [
    { "id": "validate_spec", "status": "passed" },
    { "id": "check",         "status": "passed" },
    { "id": "dsl_test",      "status": "passed", "cases": 12 }
  ],
  "at": "2026-11-24T12:00:00Z",
  "by": "cli"
}
```

- `modu change verify <id>`：跑该 kind 对应的门禁集合，写 `verification`（拒收 `failed`）。
- `modu change apply <id>`：**要求 `verdict=passed` 且 `revision` 等于当前目标摘要**，否则 409。
  这与已有的 `beforeHash` 检查同一位置（`changeApply.ts` 预检），不新增通道。
- cockpit 变更详情显示判决表（哪几道门、什么时候、对哪个 revision）。

**为什么不让 LLM 当判官**：平台事实的裁判必须是 `validateSpec`/`check`/casbin。LLM 可以评「计划质量」，
但不能给「允许应用」签字。

### C. 一个工作项一条链路（最小改动、最大收益）

**问题**：proposal（需求）→ spec 提案 → ChangeSet → apply → audit，五段各自有 id，事后要靠时间戳猜。

**最小实现**：引入 `workItemId` 一个字段，贯穿四处：

```
.modu/workitems/<id>.json        # 新增：唯一的状态载体（下面是最小形状）
{
  "id": "wi-20261124-01",
  "title": "订单列表加导出按钮",
  "kind": "page",                 // 主 kind（与 ChangeSet kind 同源）
  "stage": "verify",              // intake | plan | build | verify | review | done | canceled
  "targets": ["pages/order-list.json"],
  "origin": { "channel": "mcp", "proposal": "req-…", "trusted": true },
  "changesets": ["cs-…"],
  "verification": { … },          // §5-B
  "decisions": [{ "by": "u:dexter", "action": "approved", "at": "…" }],
  "notes": "context.md"           // §5-E
}
```

- `submit_requirement` / `submit_spec` / `change apply` 都接受并回填 `workItemId`；audit 行带它。
- cockpit 一个列表 = 工作项，点开看链路（提案 diff / 判决 / 决策 / 应用记录）。
- **不做**：不做多 board、不做自定义阶段（P1 阶段是固定枚举；等真有第二个团队要改再数据化）。

### D. 阶段是数据，不变量是代码（晚一点再做）

**问题**：自动化档位（哪些变更可自动过）未来一定要按项目/团队不同。

**启示**（照抄 Mastra 的接缝思想，不抄它的实现）：把 `.modu/pipeline.json` 作为可选覆盖，代码守三件事：
① apply 必须来自 `verify` 之后；② `kind ∈ {iam, datasource, logic, model}` 必须有人决策；
③ 回滚必须有 `beforeHash` 与备份。其余（阶段名、顺序、哪段自动）可配。

**最小实现时机**：先做 §5-C 的固定枚举；**等出现「两个项目想要不同阶段」的真实需求再上数据化**。
Mastra 为此付出的代价（迁移只填默认值、`422 code_behaviour`、`phase_in_use`、revision 冲突、
replicas 一秒内收敛）在 README 里占了近千行——这是真实的复杂度账单，别提前买。

### E. 状态可重建 > 上下文可压缩

**问题**：agent 长任务的核心痛点是「它忘了」。Mastra 的答案是 OM（观察/反思/阈值）；modu 的处境不同：
**它的事实都在盘上**（spec/模型/菜单/IAM/audit/claims）。

**启示**：modu 不该实现记忆，该实现**可重建的状态**：

1. `.modu/workitems/<id>/context.md`——人可读、agent 可写：目标 / 已决策 / 已否决 / 下一步 / 预算。
   等价于 Mastra 的 thread state，但它是文件（可 diff、可提交、可审计）。
2. **state signal 的最小版**：MCP 每个返回体附一段 ≤20 行的 `workItem` 现状（阶段、下一步候选、上次判决、
   谁在等）。这就是 `<factory-work-item>` 的等价物，宿主（DSH/Claude Code）自己会做上下文压缩。
3. 观察文本**不进审计**：审计记事实（谁、何时、对什么、结果），不记推理过程。OM 的 5–40 倍压缩说明
   「过程文本」天然可丢——但判决与证据不能丢。

Mastra 自己的恢复语义正好是反证：不在快照里的工具调用会**重跑**、没保存的模型响应会**重新请求并再次
计费**——把「过程」存进快照的代价，比把「事实」留在盘上高一个量级。

**不做**：不实现 Observer/Reflector，不做向量记忆，不存对话。

### F. 自动化档位由事实决定（复用 MBEL，不新造 DSL）

**启示**：Mastra 的 `autoStartWhen` 只是一组「事实 → 布尔」的规则。modu **已经有这个求值器**：
MBEL + 参数表。所以自动应用规则可以是：

```jsonc
// .modu/policy.json（可选文件，缺省 = 全部人审）
{ "autoApplyWhen": "kind in ['page','theme'] and ctx.tests > 0 and ctx.diffLines < 400 and item.trusted == true" }
```

可用事实（都是现成的）：`kind`、`targets` 路径是否在允许集、`diff` 行数与文件数、是否带 tests、
提案来源（本机 CLI / 登录超管 / 外部 MCP / 渠道）、是否触及 `iam.json`/`secrets`、上次判决的 gate 集合。

**关键纪律**（照抄 Mastra 的判断）：`item.trusted` 不等价于「内容安全」。Factory 的 trusted 指
「作者有仓库写权限」；modu 的等价物是「提案来自本机登录超管（有 iam 写权限）」——这仍是**来源**信任，
不是**内容**信任。所以高风险 kind 永远人审，与 trusted 无关。

### G. 知识图谱：先做检索，不做图

**启示**：modu 的三本台账（claims/gaps/capabilities）+ audit + docs 已经是实体与边。
最小版本是一个命令：`modu explain <entity>` 📋（页面/模型/权限码/命令）→ 输出证据链：定义在哪、
被谁引用、最近 5 次变更、相关主张与缺口、相关门禁。**确定性检索优先**；等真出现「跨项目复用经验」
的需求再考虑向量或图。

---

## 6. 明确不要抄的

| 不要抄 | 理由 |
|---|---|
| **Agent 框架 / 模型路由 / provider 抽象** | modu 的价值在确定性 spec 与闸门；模型归外部 harness（DSH/Trae/Qoder），modu 一旦接模型就要接成本、凭据、多租户额度 |
| **多渠道路由（Slack ambient、生成式 UI、语音）** | 用户是实施人员几人 + 业务用户几百人，渠道是现有 IM/邮件/通知（M2 已在做），不是 agent 聊天面 |
| **微 VM 沙箱（E2B）** | modu 不执行 agent 写的代码；隔离边界是「写哪个目录 + 走哪条通道」，已有（`.modu/` + 唯一写通道） |
| **把「完成」交给 judge 模型** | goal 的 judge 适合代码任务；平台的「完成」必须由门禁与审批判定 |
| **多个 session 类型（supervisor / work / side）** | Mastra 自己把它列为需修正的设计（"One kind of session"），别一开始就分裂 |
| **全自动流水线** | 他们自己的实证：全自动 → bursty、难得审、上游错误假设下传（误报营收损失，生成后要关掉的 PR） |
| **把审批挂在会话/UI 状态上** | Mastra 明说 approval gate 在进程内存里、**每次重启后到达的审批都是 stale**，只能用 `onStaleToolApproval` 结清；modu 的 `approvals.json` 在库里、冻结审批人快照、落审计——**别为了「实时感」退化到会话态** |
| **把 agent run 做成 durable engine** | §2.11 那张账单：快照含全部工具输出、恢复会重跑并重复计费、幂等键半可靠、无围栏时陈旧写入不拒、取消是协作式。modu 的替代品是「幂等命令 + 工作项状态」，状态由事实重建，不需要快照对话 |
| **自定义阶段/多 board（提前做）** | 复杂度账单在 README 里写满近千行；先固定枚举 |

---

## 7. 落地路线（三批，互不阻塞；均不进 Q4 计划）

| 批次 | 交付 | 工作量 | 验收（可跑） | 依赖 |
|---|---|---|---|---|
| **P1 交付单** | `workItemId` 贯通 proposal/ChangeSet/audit；`modu change verify`；apply 校验 verdict+revision；cockpit 工作项详情 | 3–5 人日 | 反例：判决不是 passed 时 apply 必须 409；目标被改后 revision 不符必须 409；正常链路一次跑通 | 无（只加字段 + 一个子命令） |
| **P2 注意力** | cockpit `#/attention`：按原因分桶（等判决 / 等决策 / 判决失败 / 冲突 / 陈旧）；`submit_spec` 返回里带 workItem 状态段 | 3 人日 | 造 5 类工作项各一条，桶数与原因正确；MCP 返回体里状态段 ≤20 行 | P1 |
| **P3 准入** | 每项目并发上限（默认 1 个人工 + 1 个 agent）+ 排队；超限时 MCP 返回 `queued` 与位置 | 2 人日 | 两个 agent 同时改同一项目：第二个被排队而非静默并发；崩溃后队列可恢复 | P1 |
| **P4（可选）策略** | `.modu/policy.json` 的 `autoApplyWhen`（MBEL），缺省关闭 | 2–3 人日 | 低风险 kind 自动过、高风险永远人审；规则可 dry-run 打印判定依据 | P1 + P2 |
| **P5（观察）** | `modu explain <entity>` 📋 证据链 | 2 人日 | 输出含定义位置/引用/最近变更/相关主张 | 无 |

**排期纪律**：以上是「若决定投入」的拆解，不是承诺；进入排期前需按
[delivery-plan-2026Q4.md](delivery-plan-2026Q4.md) §8 的变更控制走（明确验收 + 落层 + 门禁）。

### 7.1 三个自检问题（读完全文只记这三条也够）

1. **瓶颈是生成还是复核？** 如果团队现在是「想不出要做什么」，先别做交付层；如果是「agent 产出
   但没人敢审/审不过来」，§5-B（判决）与 §5-C（一条链路）就是解药。
2. **状态在谁手里？** 如果一件事的状态只存在于某次对话里，它一定会丢；modu 应该让每件事的状态都在
   盘上（工作项 + 判决 + 决策），对话只是过程。
3. **自动化的判据是事实还是信任？** 只按「谁提的」放行等于把闸门交给身份；按「改了什么、验过什么、
   影响谁」放行才是闸门。Mastra 的 `autoStartWhen` 全是事实，没有一条是模型判断。

---

## 8. 风险与铁律冲突点

1. **铁律 10 不许出现第三条写通道**：P1 的 `modu change verify` 只读 + 写自己的提案元数据；判决必须由
   既有门禁产出，不能新开一个「agent 自己盖 passed 章」的端点。判决的 `by` 字段只能取 `cli|mcp`
   （人/工具），不能取 agent 自报。
2. **自动化档位一旦开启，错误假设会下传**：Mastra 的实证是 triage 误判 → 生成需关闭的 PR。
   对策：高风险 kind 永久人审 + 判决绑定 revision + 一键回滚（已有）。
3. **并发**：outbox 是 at-least-once，agent 工作项必须自带幂等键；P3 的准入要在 `serve` 侧做，
   不能只靠前端或 MCP 自觉（多进程时 MCP 看不到彼此）。
4. **成本**：Mastra 把指标/遥测都设了「默认关 + 每分钟上限」；modu 已有参数表 + 日上限（闸门参数）
   可复用为「agent 每人每日提案数/自动应用数」的上限。
5. **审计爆炸**：工作项会把 audit 行数放大一个量级。Mastra 的做法是「读路径只读 placement、不读评论行」
   ——modu 应保证 cockpit 列表走索引字段，不 join 审计。

---

## 9. 证据表

| 主题 | 一手来源 |
|---|---|
| 分层与 harness 定义 | <https://mastra.ai/docs/harness/overview.md> |
| Durable agent / background task | <https://mastra.ai/docs/harness/durable-agents.md> · <https://mastra.ai/docs/harness/background-tasks.md> |
| Goal（judge + maxRuns + paused/waiting） | <https://mastra.ai/docs/harness/goals.md> |
| 调度 | <https://mastra.ai/docs/harness/schedules.md> |
| AgentController（session/审批/stale） | <https://mastra.ai/docs/harness/agent-controller.md> |
| Signals | <https://mastra.ai/docs/signals/overview.md> · <https://mastra.ai/docs/signals/sending-signals.md> |
| suspend/resume · snapshots · time travel | <https://mastra.ai/docs/workflows/suspend-and-resume.md> · <https://mastra.ai/docs/workflows/snapshots.md> · <https://mastra.ai/docs/workflows/time-travel.md> |
| Observational Memory（阈值/三层/压缩比） | <https://mastra.ai/docs/memory/observational-memory.md> |
| Gates & verdicts | <https://mastra.ai/docs/evals/gates-and-verdicts.md> |
| Sandbox | <https://mastra.ai/docs/sandbox/overview.md> |
| Factory 发布（Alpha/Beta/新能力 + 全部数字） | <https://mastra.ai/blog/announcing-mastra-factory> · <https://mastra.ai/blog/announcing-mastra-factory-beta> · <https://mastra.ai/blog/announcing-new-capabilities-in-mastra-factory> |
| Board/phase/runner/exitTool/run cap/信号/工具授权（**最重要的一手材料**） | `@mastra/factory@0.30.0` 包的 README（1671 行），`npm pack @mastra/factory` 可复现 |
| 装配模板（单文件看清楚整套依赖） | <https://github.com/mastra-ai/template-factory> · <https://github.com/mastra-ai/template-factory-self-hosted> |
| 仓库结构与版本 | <https://github.com/mastra-ai/mastra> · <https://github.com/mastra-ai/mastra/releases> |
| DeepWiki | 本机被 Vercel Security Checkpoint 拦截（HTTP 429），**未采用** |

> 复现命令：
> ```bash
> curl -sSL https://mastra.ai/llms.txt            # 全站文档索引
> curl -sSL -o f.tgz https://registry.npmjs.org/@mastra/factory/-/factory-0.30.0.tgz && tar xzf f.tgz
> ```

---

## 10. 术语对照

| Mastra | modu 当前对应 | 差距 |
|---|---|---|
| work item / card | （无） | 提案、ChangeSet、audit 各自为政 |
| board item / phase | ChangeSet `kind` + 应用顺序 | 没有「阶段」概念 |
| runner `{skill, context}` | MCP 工具 + `get_skill` 生成的 SKILL.md | 有技能，没有「进入阶段自动开跑」 |
| exitTool | `POST /api/changes/:id/decision` | 有人审，没有「工具成功才允许移动」的机械约束 |
| signal / state signal | 无（`get_authoring_guide` 每次现取是弱等价） | 没有 push 与状态注入 |
| durable run / snapshot | outbox 事件 + 幂等 | 事件可重投，run 不可恢复 |
| verdict | 门禁退出码 | 不落盘、不绑定变更 |
| OM / knowledge graph | claims.json / gaps.json / audit / docs | 有事实，无检索入口 |
| sandbox | `.modu/` 目录 + 唯一写通道 | 不需要 VM 级隔离 |
| approval（内存态） | `approvals.json`（库里、会签、超时、升级） | **modu 更强**，但只服务业务单据 |
