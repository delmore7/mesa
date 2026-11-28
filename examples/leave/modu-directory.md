# 请假审批 · `.modu` 目录拆解

> 读者：第一次接触 modu 项目目录的人。逐文件讲「是什么 / 里面有什么 / 为什么这么写」。DSL 完整语法见 [docs/dsl-guide.md](../../docs/dsl-guide.md)。
> 本案例的关键词：password 档 × 状态机权威流转 × outbox 领域事件。下游是 notify 案例（[../notify/](../notify/)）。

## 1. 全景

```
examples/leave/
├── README.md                  # 怎么跑 + 平台能力对照 + 已知缺口（$actor/日期差/时间源）
├── business.md                # 业务向说明
├── modu-directory.md          # 本文档
└── .modu/
    ├── project.json           # 应用清单：auth password + 资源白名单圈 modu_app.*
    ├── datasources.json       # 一个 pglite 数据源（项目自有库，不接外部库）
    ├── models.json            # 1 张表：leave_requests（带 optimisticLock）
    ├── rules.json             # 2 条 judge：submit-check / approve-check
    ├── commands.json          # 3 条命令：submit / approve / reject（后两条带 transition + emit）
    ├── machines.json          # ★ 状态机：leave-machine（状态列唯一写入口）
    ├── integrations.json      # ★ 出向集成：notify-webhook 订阅两个审批事件
    ├── iam.json               # 3 角色、4 用户、20 条授权（无 orgs——password 档）
    ├── menus.json             # 分组菜单：请假审批 → 发起/记录/审批台（审批台带权限码）
    ├── system.json            # 最小声明（version:1 = 默认系统骨架）
    ├── specs/
    │   ├── leave-form.json    # 发起请假（表单 → submit 命令）
    │   ├── leave-list.json    # 请假记录（只读列表，dataScope 决定行集）
    │   └── leave-approve.json # 审批台（待审列表 + 批准/驳回两张表单）
    ├── seeds/
    │   └── leave_requests.json # 3 行样例：两张 pending（alice/bob）+ 一张 approved（含审批人）
    └── tests/                 # 10 个文件 35 例（rules 2 · commands 4 · pages 2 · scenarios 1）
```

## 2. project.json —— 应用清单（AppManifest）

| 字段 | 值 | 含义 |
|---|---|---|
| `auth` | `"password"` | 登录 + 口令档：有账号体系、**无组织语义**——validateManifest 会拒绝 password 档 features 带 `org` |
| `features` | `["pages", "datasources", "system"]` | 业务页 + 数据源 + 系统管理五页（admin 管用户/角色） |
| `resources.include` | `["^modu_app\\..*$"]` | 资源白名单只圈项目自有库真表 |
| `readOnly` | `false` | 有写路径（三条命令） |
| `description` | —— | 一句话定位：password 档 × 状态机权威流转（L12 首个使用者）× outbox 零到一（L10 首个生产者） |

## 3. datasources.json —— 项目自有库

一个数据源：`id: "pglite"`，`kind: "pglite"`，`isDefault: true`，`readOnly: false`。

- `pglite` 是 **modu 自有存储**（铁律 1/2 v2.5）：业务表由 models.json 声明、经「校验 → diff → 应用」迁移生成，落 `modu_app` schema；读写全部在浏览器内/服务端本地执行，不出网。
- 它不是接入数据源——所以本案例不含任何客户库地址与凭据（对照 bi-readonly 案例的外部 postgrest）。

## 4. models.json —— 请假单真表

一张表 `leave_request` → `leave_requests`，**`optimisticLock: true`**（迁移自动加 `version` 列、更新自动 +1）。

| 列 | 类型 | 意义与设计考量 |
|---|---|---|
| `ref` | string, required, **unique** | 申请单号：提交幂等键；**行 id = ref**（申请单号即主键，审批按单号引用） |
| `applicant_id` | string, required | 申请人 userId。由请求携带是**已知缺口**（README 缺口 1：DSL 词表还没有 `$actor`） |
| `owner_id` | text | self 档属主列（缺省字段名）；提交时写 = `applicant_id` |
| `type` | enum `annual/sick/personal` | 假别，default annual |
| `start_date` / `end_date` | string (YYYY-MM-DD) | 起止日期（规则只卡顺序；日期差换算是缺口 2） |
| `days` | integer, required | 天数手填，规则限正数 + 参数表上限 |
| `reason` | string, required | 事由 |
| `status` | enum `pending/approved/rejected` | **状态列由状态机唯一写入**——submit 的 persist 写 pending 是初始值（无 transition 的命令不受唯一写入口约束） |
| `approver_id` / `comment` | string | 审批人；通过备注与驳回理由同列 |
| `version` | （自动） | 乐观锁列，页面写网关据此 409 VERSION_CONFLICT |

索引：`applicant_id`（员工看自己的单要按它过滤）。

## 5. rules.json —— 两条闸门

### 5.1 `leave.submit-check`（judge，被 leave.submit 引用）

inputs 是 `input, params`——提交时还没有 entity。九条校验按序：申请人/单号/类型/日期顺序/正整数天数/年假台账/单次上限/事由。两个表达式要点：

- **阈值读参数表**：`params.annual_left_total` / `params.max_single_days`——改阈值改 `modu_param`，不发版；
- **params 缺失不误拦**：`params.x` 为 nil 时比较为假即放行（`!= nil` 短路思路），绝不因为「没配」就全员拒批。

注意命名约定：`input.*` 是 **camelCase**（命令入参），行字段是 **snake_case**（列名）——两个世界不混拼。

### 5.2 `leave.approve-check`（judge，被 approve/reject 共用）

inputs 是 `input, entity`——entity 由 beforeLoad 从真表读。三条：单据存在 / 审批人在场 / **不能自审**（`input.approverId == entity.applicant_id` 拒）。

**状态合法性刻意不在这里查**：`TRANSITION_ILLEGAL` 是状态机流转的专属判定。规则查了就会用「人话理由」抢走权威判定的位置——两道防线各管各的：规则给人话理由，流转保证图合法。

## 6. commands.json —— 三条命令（写管道）

### 6.1 `leave.submit`（permission `leave.request.submit`，幂等键 `ref`）

```
validate: leave.submit-check
persist:  insert modu_app.leave_requests { id: ref, ..., status: "pending" }
```

- 无 beforeLoad（insert 不需要先读行）；无 transition（提交不是状态流转，persist 写 pending 初始值合法）；
- **不 emit**：提交不是领域事件——审批结论才是。事件不是越多越好，外发订阅方（notify）只关心结论。

### 6.2 `leave.approve`（permission `leave.request.approve`，幂等键 `id`）

```
beforeLoad: modu_app.leave_requests by id → entity
validate:   leave.approve-check → decision
persist:    update { approver_id, comment }        ← 不写 status！
transition: { machine: "leave-machine", event: "approve", id }
emit:       leave.approved { ref, applicantId, approverId, days }
```

三个关键设计：

1. **persist 不碰 `status`**——状态列由 transition 写。写了会被校验器 `MACHINE_STATE_FIELD_IN_PERSIST` 直接拒绝：状态机要当唯一写入口，就必须没有第二个口子。
2. **fail-fast**：重复审批在流转处被拒（`TRANSITION_ILLEGAL`），且发生在 persist 写任何业务值**之前**——拒了就是拒了，不留半截写。
3. **emit 与业务写同一条提交**落 outbox：业务成功但事件丢不了，事件发出但业务回滚不了——原子性是 outbox 模式的核心承诺。

### 6.3 `leave.reject`（同 permission，同幂等键）

与 approve 完全同形：流转 `event: "reject"` → rejected；`emit leave.rejected` 的 payload 带驳回理由（`reason: "$input.comment"`）——外部 IM/工作流订阅这个事件，理由就是通知正文。

## 7. machines.json —— 状态机（状态列的唯一写入口）

```json
{
  "id": "leave-machine",
  "resource": "modu_app.leave_requests",
  "stateField": "status",
  "states": ["pending", "approved", "rejected"],
  "initial": "pending",
  "transitions": [
    { "from": ["pending"], "event": "approve", "to": "approved", "permission": "leave.request.approve" },
    { "from": ["pending"], "event": "reject",  "to": "rejected", "permission": "leave.request.approve" }
  ]
}
```

- `resource` 带**真表前缀** `modu_app.`：服务端 store.load 走真表读，DSL 测试的内存库同键。
- 只有两边：pending → approved / rejected。**approved/rejected 都是终态**（无出边，告警是预期的）——业务上请假单没有「撤回审批」这种事，图上不画就不会发生。
- `transition.permission` 是流转自身的权限门槛（服务端校验）——与命令 permission 双保险，不同通道（如未来新增命令复用这台机器）也绕不过去。

## 8. integrations.json —— 出向集成（事件的出口）

```json
{
  "id": "notify-webhook",
  "kind": "http",
  "method": "POST",
  "endpoint": "http://127.0.0.1:5193/api/app/notify/hooks/leave-notify",
  "effect": "write",
  "auth": { "type": "bearer", "tokenRef": "MODU_HOOK_LEAVE_TOKEN" },
  "events": ["leave.approved", "leave.rejected"]
}
```

- `events` 订阅两个领域事件——OutboxWorker 按事件名找到这条集成，**至少一次**投递（指数退避 + 死信告警 `outbox.dead_letter`）。
- `auth.bearer.tokenRef`：投递时的 Authorization 凭据**只存引用名**——值从 env `MODU_HOOK_LEAVE_TOKEN` 解析，绝不进配置/日志；notify 侧配同名 env 做入向校验，token 就是这条联邦链路的共享秘密。
- `endpoint` 当前指向本机 5193 的 notify serve（联调态）；生产部署换成 notify 的实际地址（占位主机 `notify.example.invalid` 同理）。
- **为什么命令执行内不调它**：emit 走 outbox，插槽零 I/O——命令执行器不在事务里等一个可能挂掉的外部 HTTP；DSL 测试也因此无需桩声明（案例测试零网络）。

## 9. iam.json —— password 档的授权形态

- `orgs: []`——password 档无组织树，五档数据范围里实际用到 `self` 与 `tenant` 两档。
- 3 角色：`super_admin`（兜底，isProtected）/ `employee`（员工）/ `approver`（审批人）。
- 4 用户：admin、alice（张小爱）、bob（李伯）、boss（王总）。
- `rolePermissions`（20 条）三类权限码齐活，两个值得注意的对照：
  - **同一页面不同范围**：`modu.page.leave-list.read` 员工 @ `self`、审批人 @ `tenant`——页面同款，行集不同；
  - **审批人也要请假**：approver 有 `leave.request.submit @ self`——角色是能力集合，不假设「审批人不请假」。
- 口令不在文件里（浏览器本地库，铁律 1）。

## 10. specs/ —— 三个页面（PageSpec v2）

### 10.1 leave-form · 发起请假

`state`: `/result`、`/saving`。单表单页：DataForm（单号/假别/起止日期/天数/事由）→ `submit` → `command.invoke leave.submit` → `if` 分支按 `/result/ok` 弹成功/失败 notify（失败把服务端拒绝话术原样带出来）→ `JsonViewer` 回显命令结果。页面不拼任何写逻辑——写只有一个出口：命令。

### 10.2 leave-list · 请假记录

纯只读列表：`loader`（隐藏元素）`resource.list` from `modu_app.leave_requests` 进 `/rows`，DataTable 展示全列。**页面零权限逻辑**——行级可见范围由角色的 dataScope 在服务端下推（employee=self 只看自己的，approver=tenant 全量），同一份 spec 两种人看到两种行集。

### 10.3 leave-approve · 审批台

`state`: `/rows`、`/result`。`loader` 拉全量单据 → DataTable（待审列表）→ **两张表单**：approveForm（提交 `leave.approve`）与 rejectForm（提交 `leave.reject`）→ 结果进 `/result`，重复审批时把服务端的 `TRANSITION_ILLEGAL` 理由原样说出——错误信息是服务端给的，不是页面编的。

## 11. seeds/ + tests/

**种子**（3 行）：两张 pending（alice 年假 3 天 / bob 病假 2 天，审批台一开就有活干）+ 一张 approved（带 approver_id 与 comment，演示终态形态）。启动时按表名字母序导入真表。

**测试**（10 文件 35 例；跑法 `node --no-warnings scripts/modu.mjs test examples/leave --report`）：

| 工件 | tier | 测什么 |
|---|---|---|
| `rules/leave.submit-check` | ① | 提交闸门 7 例：各拒绝话术 + params 缺失不误拦 |
| `rules/leave.approve-check` | ① | 审批闸门 5 例：存在性/在场/不能自审 |
| `commands/leave.submit` | ④ | 提交全链路 4 例：insert 真表、owner_id 同步、幂等键 ref 重放零新写 |
| `commands/leave.approve` | ④ | 审批全链路 4 例：**TRANSITION_ILLEGAL 流转拒绝首案**（fail-fast，业务字段一个没写）、emit 与业务写同提交 |
| `commands/leave.reject` | ④ | 驳回 2 例：流转 rejected、事件带理由 |
| `commands/leave.approve.permission` | ④ | 无权审批 1 例：权限判定先于一切，库里一行不动、审计照记 rejected |
| `pages/leave-form` / `leave-approve` | ④ | 页面管道对账：submit → 命令 → 反馈；审批台两表单各走一个命令（每条 flow 独立 harness） |
| `scenarios/leave-loop` | ④ | 业务闭环对账：提交→审批→第二张→驳回→同单号重放（幂等零新写）→ 最终库态与审计逐行核对；状态列两次写入全部来自流转 |

全部跑生产 runtime + 生产命令执行器（内存库），无假 handler。

## 12. 文件如何串起来（一次「批准」的完整路径）

```
boss 登录（iam.json: approver）→ 菜单「审批台」（menus.json，modu.page.leave-approve.read @ tenant）
  → specs/leave-approve.json 渲染 → loader 拉待审单（dataScope tenant 下推）
  → rejectForm/approveForm submit → command.invoke leave.approve
  → commands.json: beforeLoad 读真表 → rules.json approve-check（不能自审…）
  → machines.json 流转 pending→approved（状态列唯一写入）
  → persist 写 approver_id/comment（与流转同一条事务）
  → emit leave.approved 落 outbox
  → integrations.json notify-webhook 投递（Bearer MODU_HOOK_LEAVE_TOKEN）
  → notify 案例入向 webhook 落 modu_app.notifications（联邦全链见 [../notify/modu-directory.md](../notify/modu-directory.md) §10）
```

测试把每一段可机断的语义钉住：闸门语义（①）、流转权威与 fail-fast（④）、幂等（④）、权限先行（④）、页面管道（④）、端到端闭环（④）；HTTP 投递层归平台门禁真 serve 实测。
