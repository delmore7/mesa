# 联邦通知中心 · 业务说明

> 读者：想理解这个案例「业务上是什么」的人。配套：[README.md](README.md)（怎么跑 + 平台缺口登记）· [modu-directory.md](modu-directory.md)（`.modu` 目录逐文件拆解）。

## 1. 一句话业务

业务应用（leave）里发生的审批结果，自动汇聚到一个统一的通知中心；人在这里看通知、确认已读。notify 就是这个「汇聚点」角色的最小实现。

## 2. 业务背景与边界

- **多应用联邦**：modu 的一个应用 = 一份项目目录。业务拆成多个应用（leave 管审批、notify 管通知）后，应用之间不共享库、不共享命令——它们通过**事件投递**协作：leave 的审批结果经 outbox 外发，notify 的入向 webhook 接住落表。这是平台多应用联邦（L3）的唯一案例。
- **通知是「事件」不是「消息」**：notify 里没有「新建通知」的入口——通知只能由外部事件产生（入向 webhook 是唯一数据来源），人只做一件事：**确认已读**。刻意不给第二个写通道，写路径越少越可信。
- **auth: password 档**：有账号口令、无组织树。通知是给人看的，权限收敛到「人」这一层就够——viewer 角色用 `self` 数据范围只看自己的通知。
- 业务数据在项目自有库 `modu_app.notifications`，不接任何外部库。

## 3. 谁在用

| 谁 | 做什么 | 边界 |
|---|---|---|
| 收件人（如 alice，viewer 角色） | 打开「我的通知」列表；确认自己收到的通知 | `self` 档：只看 `owner_id` 是自己的行，别人的通知在列表里根本不出现 |
| 管理员（admin，super_admin） | 兜底看全量（`tenant` 档）；管理系统页 | 确认动作同样走命令管道 |
| 联邦对端（leave 的 outbox 投递器） | 经 `POST /api/app/notify/hooks/leave-notify` 推入事件 | 机器调用方：凭 Bearer token（`MODU_HOOK_LEAVE_TOKEN`，两侧各配同名 env，值不进配置/日志），不走账号体系 |

## 4. 核心业务流程：一条通知的一生

以「张小爱的请假被批准」为例（对应种子行 `LV-2026-11-0100`）：

1. **事件产生**：leave 应用里审批人执行 `leave.approve`，命令写库的同时 `emit leave.approved` 事件落 outbox（与业务写同一条事务提交）。
2. **外发投递**：OutboxWorker 按事件名找到订阅方（leave 侧 `integrations.json` 里的 notify-webhook），向 notify 的入向端点发 `POST`，投递信封 `{ name, payload, createdAt }`，鉴权 Bearer token。
3. **入向落表**（notify 侧 `hooks.json` 的 `leave-notify` 声明）：
   - token 校验通过 → payload 按 `fields` **白名单映射**进列（`ref` / `title` / `source_app`，未声明的键丢弃）；
   - `event` / `received_at` 由端点固定写（信封 name / createdAt）；
   - `dedupeBy: ref` 幂等——重复推送返回 `200 duplicate`，零新写。
4. **人看到**：alice 打开「我的通知」（`notify-list` 页），resource.list 拉自己的通知（unread 排前面可按 received_at 排序）。
5. **人确认**：提交 `notify.ack` 命令 → 规则 `notify.ack-check` 判「存在 + 未确认」→ 真表 `status → read`、`ack_by` 落人。
   - 已确认的再确认：规则给**人话拒绝**（「该通知已确认过」）；
   - 同 id 重放：走命令幂等缓存（审计记 replay，零新写）——两层幂等各管各的。

两端合起来的语义：**至少一次投递 + 入向幂等吸收 = 恰好一次的效果**。

## 5. 业务规则白话版

| 规则 id | 白话规则 | 拒绝话术 | 业务为什么 |
|---|---|---|---|
| `notify.ack-check`（存在性） | 确认的通知必须存在 | 「通知不存在」 | 不存在的 id 不是确认对象，防手滑/防伪造 |
| `notify.ack-check`（未确认） | 只有未读（unread）能确认 | 「该通知已确认过（幂等拒绝，不产生第二次写）」 | 确认是单行道；重复确认既无意义，也不该产生第二次写 |

就这一条闸门规则——这个案例的业务逻辑密度刻意很低，重点是通道（入向 webhook + 权限 + 幂等），不是规则词表。

## 6. 数据台账

| 表 | 是什么 | 谁写 | 谁读 |
|---|---|---|---|
| `modu_app.notifications` | 入向通知真表 | **入向 webhook**（事件落表，唯一数据来源）+ **notify.ack 命令**（确认置 read/ack_by） | 通知列表页（resource.list）；DataStat 出总数 |

关键列：`ref`（业务幂等键，unique）、`event` / `source_app`（事件溯源）、`level`（info/warn/error，驳回类通知是 warn）、`target_user` / `owner_id`（面向谁，`self` 档的属主列）、`status` / `ack_by`（确认状态与确认人）。

## 7. 权限（业务口径）

| 角色 | 页面 | 数据范围 | 确认命令 |
|---|---|---|---|
| viewer（收件人） | `modu.page.notify-list.read` | `self` —— 通知的读、确认都只见自己的 | `notify.notification.ack` @ `self` |
| super_admin | 同上 | `tenant` —— 全量兜底 | 同命令 @ `tenant` |

机器调用方（outbox 投递器）不在 iam 里：它凭 webhook token 写入，身份由 `tokenRef` 校验——机器走凭据，人走账号，两条通道分开。

## 8. 演示了平台的哪些能力

1. **入向 webhook（L3 事件入向）**：`hooks.json` 一条声明 = 一个带鉴权、白名单映射、幂等的入向端点。
2. **凭据纪律**：`tokenRef` 只存引用名，两侧各配同名 env，值绝不进配置/日志。
3. **多应用联邦**：leave（生产者）→ outbox → notify（消费者）全链，应用间零共享库。
4. **幂等分层**：投递层 `dedupeBy: ref`（duplicate 零新写）+ 命令层 `idempotentBy`（replay 审计）+ 规则层「已确认拒绝」——三层各管一段。
5. **auth password 档**：登录 + 角色 + `self` 数据范围的最小授权形态。
6. **截断可见性（G3）**：列表页 `totalInto → DataTable total`，「按当前页」脚注。

细节与已知边界见 [README.md](README.md)。
