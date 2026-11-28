# 水质监测 · .modu 目录拆解

> 读者：第一次接触 modu 项目目录的人。逐文件讲「是什么 / 里面有什么 / 为什么这么写」。DSL 完整语法见 [../../docs/dsl-guide.md](../../docs/dsl-guide.md)；业务视角见 [business.md](business.md)。

## 1. 全景

```
water-quality/
├── README.md              # 治理演练记录（2026-11-06，ChangeSet 全链真跑）
├── business.md            # 业务说明
├── modu-directory.md      # 本文档
└── .modu/                 # 一份 modu 应用的全部配置（一个应用 = 一份项目目录）
    ├── project.json       # 应用清单：auth:"none" 免登录演示
    ├── envs.json          # 环境分层登记：uat → ../water-quality-uat/
    ├── rules.json         # 3 条业务规则（2 judge + 1 compute）
    ├── commands.json      # 2 条命令（measurement.create / measurement.update）
    ├── machines.json      # 1 台状态机（rectify-order 整改单生命周期）
    ├── integrations.json  # 2 条出向集成（1 读 1 写）
    ├── specs/             # 2 个页面（measurement-form / org-directory）
    ├── tests/             # 10 个测试工件（6 类 target、41 用例）
    ├── proposals/         # 治理演练 ChangeSet 留痕（gitignore 排除）
    ├── audit/             # 管理动作审计 JSONL（gitignore 排除）
    └── .data/             # PGlite 运行时数据目录（gitignore 排除）
```

常见于其他案例（leave / shop / notify）但**本案例没有**的文件，及真实原因：

| 文件 | 有无 | 原因 |
|---|---|---|
| `iam.json` | 无 | `auth: "none"` 免登录、无账号体系，没有用户/角色/授权可存（AGENTS.md 2.3 v2.5） |
| `datasources.json` | 无 | 不接任何真实数据源；页面里 `dataSource: "mock"` 走内核直连实现的 mock 内存源（`registry.buildProvider` 对 kind `"mock"` 直接构造，无需登记，见 `packages/core/src/datasources/factories.ts` 注释「mock 由内核直接实现，不需要注册」）。框架不内置任何客户库地址（AGENTS.md §八） |
| `menus.json` | 无 | 项目模式下侧栏入口由 `menus.json` 全权决定（`packages/core/src/app/shell/menu.ts` 注释），本案例不配菜单——浏览器侧栏只留「总览」 |
| `models.json` | 无 | 测试床形态：表结构活在命令插槽与测试夹具里，不做真表迁移（对照 shop 案例的模型声明路线） |
| `seeds/` | 无 | 没有 models 即没有真表可铺底；演示数据只在测试夹具与 mock 夹具里 |
| `schedules.json` / `hooks.json` | 无 | 无定时任务、无领域事件订阅 |
| `system.json` | 无 | 系统管理骨架声明；auth:none 档 features 不得含 `system`（validateManifest 守护），本案例没有系统管理面 |
| `theme.json` | 无 | 未配主题，走默认基线 |

## 2. project.json —— 应用清单

| 字段 | 值 | 含义 |
|---|---|---|
| `version` | `1` | 清单版本 |
| `id` | `water-quality` | 应用 id（配置键命名空间、`/health.appId`） |
| `title` / `logo` / `accentColor` | 水质监测（示例） / 💧 / `#1677ff` | 外壳展示 |
| `defaultRoute` | `/` | 进站落点 |
| `features` | `dashboard, pages, datasources` | 启用的骨架面；**不含 `system`**——auth:none 档的静态一致性约束（none 档含 system 会被 `validateManifest` 拒绝） |
| `schemas` | `[]` | 无额外加载 schema |
| `resources.include` | `["^.*$"]` | 资源白名单正则 = 全放行。auth:none 下无实际权限含义（匿名主体全放行）；机制本身由 `verify:iam` 断言 10 守护（`apps/store.ts` 的 `isResourceInScope`） |
| `readOnly` | `false` | 运行时写门禁另拦（`WRITABLE_DATA_SOURCE_KINDS`），这里只是清单口径；`modu check` 因此给了唯一一条提示（见下） |
| `auth` | `"none"` | 见下 |
| `description` | 「modu 示例项目：……（免登录演示）」 | 作者自述 |
| `shell` | `modu-workbench 0.1.0` | 承载产物的外壳 |

`auth: "none"` 意味着（AGENTS.md 2.3 v2.5 口径）：免登录匿名主体——`can()` 全放行、`scopeFilterOf` 全量，短路只发生在 `iamStore` 的三个 accessor，casbin 判定链本身不改；档位只作用于 workbench 运行端。`modu check --project` 实测对这份清单给了 1 条提示：「auth: "none" 的项目建议 readOnly: true：匿名部署不应指向可写或生产数据源（写通道本就被运行时门禁拦住，这里只是提醒）」。

## 3. rules.json —— 业务规则

3 条规则，全部 MBEL 表达式、阈值读参数表：

| id | kind | inputs | 被谁引用 | 要点 |
|---|---|---|---|---|
| `inlet-exceed` | judge | `row`, `params` | 无命令引用（tier ① 测试直接驱动） | 判定报告：多条 when 按序求值，结论以最后一次命中为准 |
| `inlet.excess-ratio` | compute | `row`, `params` | judge 与页面共用（note 原话） | 单一表达式 `expr`，输出数值 |
| `measurement.create-check` | judge | `input`, `item`, `params` | `measurement.create` 的 validate 插槽（`into: "decision"`） | 闸门：`allow:false` + `reason` 话术；`default: "auto"` |

- **`inlet-exceed`（超标判定）**：三条 when——`row.cod > params.cod` → 「COD 超标」(warn)；`row.nh3n > params.nh3n` → 「氨氮超标」(warn)；`row.ph < params.phMin || row.ph > params.phMax` → 「pH 异常」(error)。都没命中走 default「达标」(ok)。阈值全在 `params`（note 原话：「改阈值不发版」）。judge 输出的是 `conclusion + level` 判定报告，不是 allow/reason——它不做写拦截。
- **`inlet.excess-ratio`（超标倍率）**：`(row.cod - params.cod) / params.cod`。实测 35 对 30 → 0.5（超 50%）；15 对 30 → -0.5（达标为负值）。这是 compute 形态：没有 when 列表，一条表达式出数值。
- **`measurement.create-check`（录入闸门）**：`input.qty > item.totalQty * (1 + params.allowOverPct)` → `{allow:false, reason:"录入量超出合同允许总量"}`；`input.period == params.closedPeriod` → `{allow:false, reason:"期次已关账"}`；default `"auto"`（无命中即放行，persist 把 `$decision` 落进 status，测试里所以见到 `status:"auto"`）。note 是权威设计说明：**多条校验合并为一条规则**——decision 以最后一次赋值为准，禁止拆成多规则分写（[../../docs/formal/SEMANTICS.md](../../docs/formal/SEMANTICS.md) §5.4）。

## 4. commands.json —— 命令管道

2 条命令，写全部走这里（页面零直接写）。

**`measurement.create`（录入计量）**

| 要素 | 值 | 说明 |
|---|---|---|
| `permission` | `biz.measurement.create` | none 档下声明即备档、判定放行（匿名主体 `can()` 全放行）；档位升级后此码必须进 `iam.json` 的 `rolePermissions` 才能执行 |
| `idempotentBy` | `["itemId", "period"]` | 同合同子项同期次重复提交 → 幂等重放：返回首次结果、零新外呼、审计记 `replay`（测试用例 2 实测） |
| `beforeLoad` | 按 `itemId`+`period` 读 `measurement` → `existing` | 事务内受控读，用于查重 |
| `enrich` | 读 `contract_item` → `item`；外呼 `erp.contract-price` → `price` | 取价是**读**集成，允许在事务区间 |
| `compute` | `derived.amount = input.qty * item.unitPrice * (1 + params.taxRate)` | note 原话：金额=量×合同单价×(1+税率) |
| `validate` | 跑规则 `measurement.create-check` → `decision` | 拒绝即 `DECISION_REJECTED`：不落库、审计记 `rejected`（执行器级留痕，测试用例 3/4 实测） |
| `persist` | insert `measurement`：`itemId / qty / amount / status=$decision` | 写的就是计量台账 |
| `afterCommit` | 外呼 `workflow.push`，`onError: continue`、default `{skipped:true}` | 写副作用只能在事务提交后（note 原话）；未接桩时零网络跳过 |

`measurement.create` 的插槽编排（摘关键片段）：

```json
"idempotentBy": ["itemId", "period"],
"slots": {
  "beforeLoad": [{ "from": "measurement", "by": { "itemId": "$input.itemId", "period": "$input.period" }, "into": "existing" }],
  "enrich":     [{ "from": "contract_item", "by": "$input.itemId", "into": "item" },
                 { "call": "erp.contract-price", "with": { "itemId": "$input.itemId" }, "into": "price" }],
  "compute":    [{ "into": "derived.amount", "expr": "input.qty * item.unitPrice * (1 + params.taxRate)" }],
  "validate":   [{ "rule": "measurement.create-check", "into": "decision" }],
  "afterCommit":[{ "call": "workflow.push", "with": { "itemId": "$input.itemId", "amount": "$derived.amount" },
                  "onError": "continue", "default": { "skipped": true } }]
},
"persist": [{ "kind": "insert", "resource": "measurement",
              "values": { "itemId": "$input.itemId", "qty": "$input.qty", "amount": "$derived.amount", "status": "$decision" } }]
```

**`measurement.update`（改量，乐观锁）**：`permission: biz.measurement.update`；`idempotentBy: ["reqId"]`（note 原话：幂等键用唯一 reqId，防 replay 吃掉用例）；`beforeLoad` 按 `targetId` 载入 `entity`；persist update `qty` 带 `ifVersion: $input.expectedVersion`——版本过时 → `VERSION_CONFLICT` 回滚、零写入（语义依据 note 点名 [../../docs/requirements/enterprise-hardening.md](../../docs/requirements/enterprise-hardening.md) §2）。

本案例 README 只登记治理演练、没有 shop/leave 那样的「缺口段」；命令与规则 note 里点到的语义出处就是上面两份平台文档，不是重新发明。

## 5. machines.json —— 状态机

一台：`rectify-order`（整改单生命周期）。

| 字段 | 值 | 含义 |
|---|---|---|
| `resource` | `rectify_order` | 挂在整改单表上 |
| `stateField` | `status` | 状态列 |
| `states` | `draft, pending, approved, rejected, void` | 五态 |
| `initial` | `draft` | 新单起点 |
| `transitions` | 见下 | 事件驱动 |

| from | event | to | permission | guard |
|---|---|---|---|---|
| `draft` | `submit` | `pending` | `biz.rectify.submit` | `row.completeness >= params.completeRequired`（资料齐全才可提交） |
| `pending` | `approve` | `approved` | `biz.rectify.approve` | — |
| `pending` | `reject` | `rejected` | `biz.rectify.approve` | — |
| `draft` / `rejected` | `void` | `void` | （未声明） | — |

note 原话：「approved/void 是终态（无出边告警是预期的）」。诚实说明：本案例**没有**引用这台状态机的命令（`commands.json` 无 `rectify.*`、无 transition 插槽）——生命周期先声明、由 tier ③ 测试守护，命令接线是后续案例演示的内容（leave 案例的 `command.transition` 是已接线的先例）。

## 6. integrations.json —— 出向集成

| id | kind / method | endpoint | auth | 行为细节 | effect |
|---|---|---|---|---|---|
| `erp.contract-price` | http / GET | `https://erp.example.com/api/contract-items/{itemId}` | bearer，`tokenRef: ERP_TOKEN`（凭据只存引用名） | timeout 3000ms；重试 2 次、退避 500ms；响应映射 `$.data.price`；缓存 300s | `read`（可进事务区间 enrich） |
| `workflow.push` | http / POST | `https://flow.example.com/api/hooks/measurement` | none | 无重试无缓存 | `write`（只能出现在 `afterCommit`） |

两条都是占位地址（`example.com`），note 交代了测试口径：`erp.contract-price`「测试里用桩响应，永不发真实请求」；`workflow.push`「写副作用只能出现在 afterCommit（决策五）；测试里不声明桩 → 零网络跳过」——这正是 no-stub 测试（§10）与命令 `onError: continue` 的配合点。

## 7. specs/ —— 页面

PageSpec v2：`state` + `elements`，元素带 `when` / `mount` / `events` / `watch`；页面只编排，不写业务逻辑。

**`measurement-form`（计量录入（示例），group 示例）**：表单提交走命令，页面不拼写动作。

- state 初始：`/cmdResult = null`、`/saving = false`。
- 结构：Stack → DataForm（`itemId / qty / period` 三个必填字段）+ Text 结果行。
- `submit` 事件两步（摘关键片段）：

  ```json
  { "kind": "command.invoke", "command": "measurement.create",
    "input": { "$event": "values" }, "into": "/cmdResult", "loadingInto": "/saving" },
  { "kind": "if", "when": { "$state": "/cmdResult/ok" },
    "then": [{ "kind": "notify", "type": "success", "message": "已录入" }],
    "else": [{ "kind": "notify", "type": "error",
               "message": { "$template": "录入被拒绝：${/cmdResult/error/message}" } }] }
  ```

  ① `command.invoke` 把表单值交给命令，结果进 `/cmdResult`、loading 态进 `/saving`；② `if` 分支按命令回执分流：成功通知「已录入」，失败用 `$template` 插值显示拒绝话术。
- 表单怎么带出规则判定结果：拒绝话术由规则的 `reason` 生成（「录入量超出合同允许总量」/「期次已关账」），经命令错误回执进 `/cmdResult/error/message`，再由 `$template` 插值显示。

**`org-directory`（人员目录（示例），group 示例）**：读侧联动样例。

- state 初始：`/all = []`、`/rows = []`、`/dept = null`。
- `loader`：`when: false` 的 Text（永不渲染），挂 `mount` 动作——`resource.list` 内置 mock 源 `demo_users`、pageSize 50 → `/all`。
- `deptInput`：Input，`change` 事件把输入写进 `/dept`。
- `table`：DataTable，rows 读 `/rows`；`watch /dept` 触发 `resource.list` 带 `filter dept` 重查。
- description 原话点出测试价值：「请求断言可验 filter 是否只带一个 eq 条件」——筛选为空串时 filter 未就绪、整查跳过、零请求（铁律 2 读的克制）。

## 8. envs.json —— 环境分层登记

```json
{ "name": "uat", "dir": ".../examples/water-quality-uat",
  "appId": "water-quality-uat", "createdAt": "2026-11-05T17:21:49.323Z" }
```

| 字段 | 值 | 含义 |
|---|---|---|
| `name` | `uat` | 环境名（`apply --target` / `env promote` 的指认对象） |
| `dir` | `/Users/dexter/workspace/modu/examples/water-quality-uat` | 派生配置目录的绝对路径 |
| `appId` | `water-quality-uat` | 派生应用 id（与主应用并存 = 第二个应用条目） |
| `createdAt` | `2026-11-05T17:21:49.323Z` | 派生时间 |

口径（[../../AGENTS.md](../../AGENTS.md) 2.3 v2.7 ④）：**环境是部署形态**——第二个应用条目 + 独立库 + 独立端口，配置目录按 `modu env create` 派生并登记进 envs.json；晋升走 CLI `modu env promote <name>`（按已批准/已应用的 ChangeSet 粒度回写），驾驶舱自始至终不碰生产目录；**环境不隔离**账号（iam.json 落当前实例）与业务数据（不自动同步）。本案例只登记了 uat 一条，没有 prod。

演练给过一条实打实的教训（README 原文）：`env create` 只拷配置目录——页面当时还在旧布局 `.modu/pages/`，不属于拷贝范围，uat 副本的页面测试因此悬空；把页面迁到 `.modu/specs/`（L9 新布局）后，uat 的 41 例与主项目同绿。环境 = 配置目录的派生，这条边界就是它的注脚。

## 9. proposals/ —— 治理演练留痕

`proposals/changes/cs-20261106-governance-drill.json` 是本案例（也是平台）第一份在真实项目目录留痕的 ChangeSet——此前提案/审计回环只在门禁沙箱里跑过（README 原话）。

**信封字段**：`id: cs-20261106-governance-drill`；标题「治理演练：新增『演练看板』页（ChangeSet 全链真跑）」；`author: {kind: "human", id: "dexter"}`；**status `rolled_back`**（终态）。

**items（1 项）**：`kind: "page"`，target `.modu/specs/drill-note.json`，`beforeHash: null`——新建语义；`after` 是一个 PageSpec v2（id `drill-note`「治理演练看板」，空 Stack 根，无子元素）。内容极小，价值在**全链留痕**而非页面本身。

**状态机**（信封三段回执 + 审计四行一一对应，审计 ts 为 UTC、README 标题的 2026-11-06 是本地日期）：

| 步骤 | 动作 | 执行者 | 状态迁移 | 审计 action |
|---|---|---|---|---|
| 1 | `POST /api/changes`（cockpit sidecar，回环 5211） | `cockpit-local` | → `submitted`（201） | `changes.create` |
| 2 | `POST /api/changes/:id/decision`（approve） | `cockpit-local` | `submitted → approved` | `changes.approve` |
| 3 | `modu change apply --target uat` | `cli` | `approved → applied`；「1 项已写入 uat」 | `changes.apply` |
| 4 | `modu change rollback` | `cli` | `applied → rolled_back`；「从备份恢复 1/1 项（target=uat）」 | `changes.rollback` |

**`.applied/` 同名文件**是应用回执：`target: "uat"`、targetDir 指向派生目录、`actor: "cli"`、files[0] 记 `{backup: null, afterHash: "sha256:edc6…", created: true}`——新建无备份，回滚即删除（rollback 后 uat 的 `drill-note.json` 确实不存在）。

「cockpit 评审 → apply」唯一写路径在演练里就是这么走的：cockpit 只经两条端点（`POST /api/changes`、`POST /api/changes/:id/decision`）产出与裁决 ChangeSet，**自身不写配置**；落盘由 CLI 应用器（`modu change apply`）执行，且写的落点是 `--target` 指认的 uat 副本、主目录 specs 全程未动。四条审计落在 `audit/admin.jsonl`（§11），全 ok、带 changeSetId 与 target。

## 10. tests/ —— 测试工件

跑法：`node --no-warnings scripts/modu.mjs test examples/water-quality --report`（跑的就是生产执行器，零网络）。实测输出：**41/41 用例、10/10 文件**；表达力台账 `①×4 ③×1 ④×5`（`tier` 是工件自带标注，随报告原样显示）。

| 文件 | target（kind/id） | tier | 用例数 | 测什么 |
|---|---|---|---|---|
| rules/inlet-exceed.test.json | rule/inlet-exceed | ① | 5 | 超标判定各分支 |
| rules/inlet.excess-ratio.test.json | rule/inlet.excess-ratio | ① | 2 | 倍率计算 |
| commands/measurement.create.test.json | command/measurement.create | ④ | 4 | 命令全链路 |
| commands/measurement.create.no-stub.test.json | command/measurement.create | ④ | 1 | 无桩零网络 |
| commands/measurement.update.test.json | command/measurement.update | ④ | 3 | 乐观锁 CAS |
| machines/rectify-order.test.json | machine/rectify-order | ③ | 4 | 状态机 |
| pages/measurement-form.test.json | page/measurement-form | ④ | 2 | 表单提交闭环 |
| pages/org-directory.test.json | page/org-directory | ① | 3 | mount/watch 联动 |
| expressions/page-expressions.test.json | expression/page-expressions | ① | 9 | 页面值表达式 |
| scenarios/measurement-closed-loop.test.json | scenario/measurement-closed-loop | ④ | 8 | 业务闭环对账 |

覆盖缺口（报告如实标出）：rules **2/3** 有用例——`measurement.create-check` 没有 tier ① 独立用例，靠命令与场景用例间接覆盖。

六类代表精读：

- **规则用例（inlet-exceed）**：每例 `env`（row + params）→ `expect`（conclusion + level），形如：

  ```json
  { "name": "COD 超标",
    "env": { "row": { "cod": 35, "nh3n": 1, "ph": 7 }, "params": { "cod": 30, "nh3n": 5, "phMin": 6, "phMax": 9 } },
    "expect": { "conclusion": "COD 超标", "level": "warn" } }
  ```

  5 例覆盖 COD / 氨氮 / pH / 全达标走 default，最后一例「改参数表阈值后结论随之改变」把 cod 35 对阈值 50 判成达标——阈值在 params 的形态直接变成测试断言（note 原话：「阈值在 params，改参数表不改这份用例」）。
- **表达式用例（page-expressions）**：页面层值表达式分「管道（`$state`/`$signal`/`$event`/`$template`/`$cond`）」与「计算（`$expr`/MBEL）」各自单测；`$expr` 缺 env 必须报错（`expectError: "env"`）守住分界。note 还记了两个真 bug：`$then/$else` 修饰键曾被运行期误杀（DSL 测试首跑抓到的）、未知算子 `$stat` 曾恒真——「未知算子必须报错」用例就是它的墓碑。
- **命令用例（measurement.create）**：setup 四件套——`store`（contract_item/measurement 表夹具）、`params`（阈值）、`integrations`（桩：只响应显式声明的集成 id，erp 取价返回 price 100）、`clock`。4 例：正常录入（amount=636、ERP 取价一次、落库 status=auto、审计 ok）/ 幂等重放（replay、零新桩调用）/ 超量拒绝（DECISION_REJECTED、不落库、审计 rejected）/ 关账期拒绝。
- **no-stub 用例（measurement.create.no-stub）**：no-stub 断言 = **setup 不声明任何集成桩**，真跑生产执行器：集成执行器缺失 → `INTEGRATION_RUNNER_MISSING` 快速失败、桩调用为零（`newCalls: 0`）、`storeUnchanged: true`。它守的是「测试零网络、无桩时零副作用」这条底线的实施者形态（note 原话：断言 4 的实施者形态）。
- **状态机用例（rectify-order）**：`from + event + env` → `expect` 终态或 `reject`。4 例：资料齐全可提交（completeness 100 对 completeRequired 100 → pending）/ 资料不全 guard 拒绝（40 → reject）/ draft 直接 approve 非法事件被拒 / rejected 可作废。
- **页面用例**：`measurement-form` 用 flows——事件步（`form` 的 `submit` 带 values）→ expect state（`/cmdResult/ok`）与 notified（成功「已录入」/ 错误「录入被拒绝」），写通道只在命令管道；`org-directory` 用请求断言——mount 装载全量一条 `list` 请求、输入部门后重查的请求 `filter` 必须只带一个 `eq` 条件、空串筛选零请求。
- **场景用例（measurement-closed-loop）**：steps 混排命令与页面事件——create 成功 → 同输入重放（幂等）→ 超量拒绝 → 页面表单提交 qty=5；最终对账：库里 2 行（636 与 530），审计 `ok: 2, replay: 1, rejected: 1`。

## 11. .data/ 与 audit/

- **`.data/system/`**：骨架库的 PGlite dataDir（PG_VERSION、base、global 等标准 PG 目录结构）——serve 形态下 modu 自有系统表落这里（AGENTS.md 2.2.1：骨架库与项目库必须是两个 dataDir）。当前是 11 月初一次 serve 运行留下的初始化产物。
- **`.data/app/`**：项目业务库目录，**当前为空**——本案例没有 models.json，没有真表可建；演示数据跑在测试 harness 的内存 store 里。
- **`audit/admin.jsonl`**：管理动作审计（JSONL，每行一条：ts / action / actor / changeSetId / 状态迁移 / result）。当前 4 条，即 §9 的治理演练四步。

为什么不在版本控制关注面：`.gitignore` 40–46 行显式排除 `**/.modu/.data/`、`**/.modu/audit/`、`**/.modu/proposals/`——注释原话：`.data/` 里有口令摘要与审计日志，「把它们提交进仓库 = 凭据与审计数据进版本库，违反 AGENTS.md §八」。随仓库分发的只有配置（project/rules/commands/machines/integrations/envs/specs/tests）。README 把 audit/proposals 列为「演练证据」，指认的是本地工作副本里的这些文件（`git ls-files` 可证它们不入库）。

## 12. 文件如何串起来

一次「录入超标 → 整改」的完整路径：

```
measurement-form 页面（specs/）
  submit 事件 → command.invoke measurement.create      （specs ↔ commands）
    ├─ idempotentBy [itemId, period] 查重
    ├─ beforeLoad 读 measurement                        （commands → 数据台账）
    ├─ enrich 读 contract_item + 调 erp.contract-price  （commands → integrations，read，tokenRef）
    ├─ compute 金额 = 量 × 单价 × (1 + taxRate)          （commands → params 参数表）
    ├─ validate 跑 measurement.create-check             （commands → rules；拒绝话术回页面 $template）
    ├─ persist insert measurement
    └─ afterCommit 调 workflow.push（write；onError: continue）
整改单另起：rectify_order 行 → rectify-order 状态机        （machines；submit guard 读 params.completeRequired）
```

测试把同一批文件再串一遍，且跑的是**同一批生产执行器**：

- tier ① 单件直测：rules、expressions（规则与页面表达式的语义底座）；
- tier ③ 状态机：machines（guard 与非法事件）；
- tier ④ 全链：commands（含 no-stub 零网络变体）、pages（specs → commands 的事件闭环）、scenario（commands × 3 + specs 的页面事件 × 1，最终**库态与审计对账**）。

一句话：specs 发起、commands 裁决并落库、rules 出话术、params 出阈值、integrations 出外呼、machines 管流转、tests 对全部以上做零网络取证。

UAT 副本（[../water-quality-uat/](../water-quality-uat/)）是同一批文件的派生：envs.json 在主目录登记、配置目录整体拷贝、应用 id 改写——差异逐项见 [../water-quality-uat/modu-directory.md](../water-quality-uat/modu-directory.md)。
