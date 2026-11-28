# leave · 请假审批（案例）

modu 平台的**第三梯队案例 2**：`password` 权限档（账号口令 + 角色，无组织树）× **状态机权威流转**（L12 接线后的首个使用者）× **outbox 领域事件从零到一**（命令级 `emit`，L10 的首个真实生产者/订阅方）。

业务数据写在项目自有库（PGlite `modu_app.leave_requests`），不接任何外部库。

## 案例在测什么（平台能力的真实用法，不是 demo 拼盘）

| 平台能力 | 本案例的用法 |
|---|---|
| 状态机流转（`machines.json` + `command.transition`） | `leave-machine` 声明 pending→approved/rejected；`leave.approve` / `leave.reject` 的 `transition` 触发流转——**状态列由流转唯一写入**，persist 从头到尾没碰 `status`（写状态字段会被校验器 `MACHINE_STATE_FIELD_IN_PERSIST` 拒绝）。重复审批被流转拒绝（`TRANSITION_ILLEGAL`，fail-fast 在 persist 写任何业务值之前） |
| 命令级 emit（outbox 零到一） | 审批结论 `leave.approved` / `leave.rejected` 与业务写**同一条提交**落 outbox；`notify-webhook` 集成订阅两个事件——OutboxWorker 至少一次投递（退避/死信），插槽零 I/O，DSL 测试因此无需桩声明 |
| 权限档 password | 登录 + 角色（员工/审批人），`iam.json` 三角色七权限码；`self` 档数据范围落在 `owner_id` 列（提交时 = applicant_id） |
| 规则闸门 × 参数表 | `leave.submit-check` / `leave.approve-check`；阈值全读 `modu_param`（`annual_left_total` / `max_single_days`）——改阈值不发版；**状态合法性刻意不进规则**（那是流转的专属职责，规则查了就会用「人话理由」抢走权威判定的位置） |
| 页面 spec | 三个页面（发起/记录/审批台）全部 spec 化，写入只走 `command.invoke` |

## 三层测试（`npm run verify:dsl` 全案例扫描的一员）

- ① 规则：`leave.submit-check`（7 例）/ `leave.approve-check`（5 例）
- ④ 命令：`leave.submit`（4）/ `leave.approve`（4，含 `TRANSITION_ILLEGAL` 流转拒绝首案）/ `leave.reject`（2）/ 权限拒绝（1）
- ④ 页面：`leave-form`（2）/ `leave-approve`（2，每条 flow 独立 harness）
- ④ 场景：`leave-loop`（提交→审批→提交→驳回→同单号重放，最终库态与审计对账）

共 35 例。全部跑生产 runtime + 生产命令执行器（内存库），无假 handler。

## 运行

```bash
npm run apps -- add --app leave --dir <仓库>/examples/leave --hub-port 3306 --serve-port 5191
npm run apps -- start --only leave
# 登录：admin / alice / bob / boss。首启先设口令（仓库根执行）：
#   node scripts/seed-example-credentials.ts --project examples/leave --password <口令>
# 注意：`modu admin iam` 只有 get/validate/set/migrate，没有 seed 子命令——设口令的唯一首启通道就是上面这条 CLI
```

审批事件的外发订阅端点（`integrations.json` 的 `notify-webhook`）当前指向本机 5193 的
notify serve（联邦联调态），凭据走 Bearer 引用名 `MODU_HOOK_LEAVE_TOKEN`——leave 出向、
notify 入向两侧各配一份同名 env（值一致）；生产部署把 endpoint 换成 notify 的实际地址，
或外部 IM/工作流地址。

## 已知缺口（如实登记，不是藏起来的 bug）

1. **`$actor` 不存在**：申请人/审批人 id 由请求携带（`applicantId` / `approverId`），规则只能拦「自审」，拦不了「冒名」——DSL 绑定环境还没有 `$actor` 引用（插槽 ctx 有 actor 但 `$引用` 词表没有）。平台缺口，等 L2 词表补 `$actor` 后收敛。
2. **日期差换算缺位**：`days` 由申请人手填（规则限上限），MBEL 没有日期函数，起止日期 → 天数换算做不了。同属 L2 词表缺口。
3. **`approved_at` 时间戳缺位**：没有可信时钟源可引用（`now` 不进绑定环境），列没建。同上，等 `$actor`/时间源进词表一并解决。
4. **重复审批 vs 幂等重放的先后**：同一单同一审批人再次调用 `leave.approve` 会先被**幂等重放**接管（同 id 同键返回首次结果）——这是幂等语义的正确行为；`TRANSITION_ILLEGAL` 路径由不同输入（或幂等键未命中）触达，`commands/leave.approve.test.json` 首案专测。

## 延伸阅读

- [business.md](business.md) —— 业务向说明：审批流的业务定位、三条流程走查、规则白话版、权限口径
- [modu-directory.md](modu-directory.md) —— `.modu` 目录逐文件拆解：状态机/emit/integration 逐字段讲透、一次「批准」的完整路径
