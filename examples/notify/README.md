# notify · 联邦通知中心（案例）

modu 平台的**第三梯队案例 4**：多应用联邦的唯一案例（L3）× **入向 webhook**（server-runtime.md §13，
L3 第三类集成通道「事件入向」的端点与首个使用者）。

外部系统与联邦对端推过来的事件经 `POST /api/hooks/leave-notify` 落项目自有库
`modu_app.notifications`；列表页展示、确认走命令管道。

## 联邦全链（leave → notify）

```
leave.leave.approve（命令）
  └─ emit leave.approved（与业务写同一条提交落 outbox）
       └─ OutboxWorker 按事件名投递 → POST {notify-serve}/api/app/notify/hooks/leave-notify
            └─ Bearer token（两边各配同名 env MODU_HOOK_LEAVE_TOKEN）
                 └─ notify 入向端点：payload 白名单映射 → modu_app.notifications
                      └─ 列表页（resource.list）→ 人确认（notify.ack）
```

投递语义由出向侧保证（至少一次 + 指数退避 + 死信告警）；入向侧用 `dedupeBy: ref` 吸收
重复推送（200 duplicate 零新写）——两端合起来才是「至少一次 + 幂等吸收 = 恰好一次的效果」。

## 案例在测什么（平台能力）

| 平台能力 | 本案例的用法 |
|---|---|
| 入向 webhook（L3 事件入向） | `hooks.json` 一条声明：`tokenRef`（env 解析，值绝不进配置）、`into` 真表、`fields` 白名单映射、`dedupeBy` 幂等。HTTP 层语义由 `verify:iam-api` 真 serve 实测（201 / duplicate / 401 / 404 + 审计），配置校验与落库语义由 `verify:runtime` §5d 实测 |
| auth password 档 | 登录 + 角色（admin / viewer）；通知是给人看的，viewer 的 dataScope=self 只看 `owner_id` 是自己的行 |
| 规则闸门 | `notify.ack-check`：存在性 + 未确认（已确认的再确认给人话拒绝；同 id 重放走命令幂等缓存，是另一层） |
| 截断可见性（G3） | 列表页 `totalInto` → DataTable `total` 绑定——总数大于已显示行数时出「按当前页」脚注 |

## 三层测试（`npm run verify:dsl` 全案例扫描的一员）

- ① 规则：`notify.ack-check`（3 例）
- ④ 命令：`notify.ack`（确认 + 幂等重放）/ 权限拒绝（1 例）
- ④ 页面：`notify-list`（into/totalInto 双通道 + 确认流；providers 喂页面取数、commands.store 喂命令执行器——两条通道各自独立，和真实部署一样）
- ④ 场景：`notify-hook-loop`（确认两条 → 状态 read；不存在的 id 被规则拒绝，最终库态与审计对账）

共 14 例。webhook 的 HTTP 层不在 DSL 测试里（案例测试零网络）——它由平台门禁真 serve 实测。

## 运行

```bash
# 两侧各配同名 env（值一致）：
#   leave 侧 MODU_HOOK_LEAVE_TOKEN=...（出向投递的 Authorization）
#   notify 侧 MODU_HOOK_LEAVE_TOKEN=...（入向 Bearer 校验）
npm run apps -- add --app notify --dir <仓库>/examples/notify --hub-port 3308 --serve-port 5193
npm run apps -- start --only notify
```

登录：admin / alice。首启先设口令（仓库根执行 `node scripts/seed-example-credentials.ts --project examples/notify --password <口令>`）。

## 已知边界（如实登记）

1. **target_user 与 owner_id 的对齐**是 hook 场景的约定：`fields` 映射里把 payload 的
   `targetUser` 映到 `target_user`；`owner_id`（self 档属主列）未映射时为 null（该行全量可见）。
   要按人收敛就把 `owner_id` 也加进映射——这是配置选择，不是端点行为。
2. **通知没有「新建」命令**：入向 webhook 是唯一的数据来源（本案例刻意不提供第二个写通道）。
3. **`received_at` 的时钟来源**是信封 `createdAt`（outbox 事件产生时刻）或到达时刻——
   与 leave 案例的 `approved_at` 缺口同理，可信时间源属 L2 词表的后续项。

## 延伸阅读

- [business.md](business.md) —— 业务向说明：联邦通知的业务定位、一条通知的一生、权限口径
- [modu-directory.md](modu-directory.md) —— `.modu` 目录逐文件拆解：hooks/规则/命令/授权/页面/测试各讲什么、联邦全链怎么串

## 出向通知（2026-11-16 增补）

入向解决「别人通知我」，出向解决「我通知别人（与外部系统）」。

```
notify.send（命令）
  ├─ validate：notify.send-check（ref / title / body 三件套）
  ├─ persist：落 modu_app.notifications（send_status=queued）
  └─ emit：notify.queued（事件）
        └─ OutboxWorker 按 integrations.events 订阅投递
              └─ POST 渠道地址（bearer tokenRef）
```

**重试不在应用里写**：OutboxWorker 已具备「至少一次 + 指数退避 + 死信」，
应用再写一套重试就是第二份语义。投递证据看 `modu_outbox`（`delivery_status/attempts/last_error`）
与 `integration_call_log`，不重复记在 `notifications.send_status` 上——
那里的 `queued` 只表示「已入队」，页面卡片也因此叫「已入队」而不是「待投递」。

投递间隔：`MODU_OUTBOX_INTERVAL_MS`（缺省 30s；显式 0 或 `MODU_OUTBOX_DISABLED=1` 关闭）。

渠道：`modu_app.notification_channels`（`kind/endpoint/token_ref/enabled`），
凭据只存**引用名**；`modu_app.notifications.channel` 指向渠道名。
