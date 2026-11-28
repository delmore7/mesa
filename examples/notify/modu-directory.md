# 联邦通知中心 · `.modu` 目录拆解

> 读者：第一次接触 modu 项目目录的人。逐文件讲「是什么 / 里面有什么 / 为什么这么写」。DSL 完整语法见 [docs/dsl-guide.md](../../docs/dsl-guide.md)。
> 上下游：leave 案例（事件生产者）的出向集成指向本案例的入向 webhook；本文 §4 与 §10 把这条链讲全。

## 1. 全景

```
examples/notify/
├── README.md                  # 联邦全链图 + 平台能力对照 + 已知边界
├── business.md                # 业务向说明
├── modu-directory.md          # 本文档
└── .modu/
    ├── project.json           # 应用清单：auth password + 资源白名单圈 modu_app.*
    ├── datasources.json       # 一个 pglite 数据源（项目自有库）
    ├── models.json            # 1 张表：notifications（通知真表）
    ├── hooks.json             # ★ 入向 webhook（本案例的主角）
    ├── rules.json             # 1 条 judge：notify.ack-check
    ├── commands.json          # 1 条命令：notify.ack
    ├── iam.json               # 2 角色（super_admin / viewer）、2 用户、13 条授权
    ├── menus.json             # 分组菜单：通知中心 → 我的通知（带权限码）
    ├── system.json            # 最小声明（version:1 = 默认系统骨架）
    ├── specs/
    │   └── notify-list.json   # 我的通知（列表 + 确认表单）
    ├── seeds/
    │   └── notifications.json # 3 行样例：2 条给 alice 未读、1 条 bob 已读
    └── tests/                 # 5 个文件 14 例（rules 1 · commands 2 · pages 1 · scenarios 1）
```

## 2. project.json —— 应用清单（AppManifest）

| 字段 | 值 | 含义 |
|---|---|---|
| `auth` | `"password"` | 登录 + 口令档：有账号体系、无组织树——通知场景权限收敛到「人」即可 |
| `features` | `["pages", "datasources", "system"]` | 业务页 + 数据源 + 系统管理五页（admin 要能管用户/角色） |
| `resources.include` | `["^modu_app\\..*$"]` | 资源白名单只圈项目自有库真表；不接任何外部库 |
| `readOnly` | `false` | 有写路径（ack 命令 + 入向 webhook） |
| `description` | —— | 一句话定位：多应用联邦唯一案例 × 入向 webhook 首个使用者 |

## 3. models.json —— 通知真表

一张表 `notification` → `notifications`，列与 hooks.json 的映射一一对齐：

| 列 | 类型 | 谁写它 | 意义 |
|---|---|---|---|
| `ref` | string, required, **unique** | hook fields 映射 | 业务幂等键（`dedupeBy` 的靶子；重复推送零新写靠它） |
| `event` | string | **端点固定写** | 信封 name（如 `leave.approved`）——事件溯源 |
| `source_app` | string | hook fields 映射 | 来源应用（`leave`） |
| `title` / `body` | string | hook fields 映射 | 展示文案 |
| `level` | enum `info/warn/error`, default info | 铺底/映射 | 驳回类通知给 warn |
| `target_user` | string | hook fields 映射 | 面向谁 |
| `owner_id` | text | hook 场景由 `target_user` 兜底 | **self 档属主列**；payload 未声明时为 null（该行全量可见）——README 已知边界 1 |
| `received_at` | string | **端点固定写** | 信封 createdAt（事件产生时刻）或到达时刻 |
| `status` | enum `unread/read`, required | ack 命令 | 确认状态，单行道 |
| `ack_by` | string | ack 命令 | 确认人 userId |

设计要点：**列的写权分三类**（映射写 / 端点固定写 / 命令写）——payload 想伪造 `event` 或 `received_at` 是做不到的，白名单里根本没有它们。

## 4. hooks.json —— 入向 webhook（本案例的主角）

```json
{
  "id": "leave-notify",
  "tokenRef": "MODU_HOOK_LEAVE_TOKEN",
  "into": "modu_app.notifications",
  "fields": { "ref": "ref", "title": "title", "sourceApp": "source_app" },
  "dedupeBy": "ref"
}
```

- `tokenRef`：入向 Bearer 校验的凭据引用名——值从 env `MODU_HOOK_LEAVE_TOKEN` 解析，**绝不进配置/日志**。两侧（leave 与 notify）各配一份同名 env、值一致，token 就是这条联邦链路的共享秘密。
- `into`：落哪张真表——必须是 `modu_app.*`（自有库），webhook 不可能把数据写进任何接入数据源。
- `fields`：**白名单映射**，键是 payload 里的字段、值是目标列。payload 的其他键（哪怕带恶意内容）一律丢弃；`event` / `received_at` 不在映射里——由端点固定写。
- `dedupeBy: "ref"`：幂等键。重复推送 → `200 duplicate`，零新写。HTTP 层语义（201 / duplicate / 401 无 token / 404 未知 hook id + 全部落审计）由平台门禁 `verify:iam-api` 真 serve 实测；本案例的 DSL 测试保持零网络。

端点路径：单应用 `/api/hooks/<id>`，多应用显式前缀 `/api/app/<appId>/hooks/<id>`——leave 侧投递的就是后者。

## 5. rules.json + commands.json —— 确认闸门与唯一写命令

**规则 `notify.ack-check`**（judge，被 `notify.ack` 的 validate 插槽引用）：

| when | 拒绝话术 |
|---|---|
| `entity == nil` | 「通知不存在」 |
| `entity.status == "read"` | 「该通知已确认过（幂等拒绝，不产生第二次写）」 |

`default: "auto"`——没命中拒绝就放行。entity 来自 beforeLoad 的**事务内受控读**，不是前端传来的状态。

**命令 `notify.ack`**（`permission: "notify.notification.ack"`，`idempotentBy: ["id"]`）：

```
beforeLoad: modu_app.notifications by id → entity
validate:   notify.ack-check → decision
persist:    update notifications(id) → { status: "read", ack_by: "$input.ackBy" }
```

三层幂等各管一段（业务语义见 [business.md](business.md) §4）：`dedupeBy`（投递层）→ `idempotentBy`（命令重放层，审计记 replay）→ 规则「已确认拒绝」（状态层）。

## 6. iam.json —— password 档的授权形态

- `orgs: []` —— password 档无组织树，数据范围收敛只靠 `self`。
- 2 角色：`super_admin`（兜底，isProtected：不可删/不可自我降权）与 `viewer`（通知查看者）。
- 2 用户：admin（兜底超管）+ alice（收件人，张小爱）。
- `rolePermissions` 三类权限码都出现了：
  - 页面：`modu.page.notify-list.read`（admin @ `tenant`，viewer @ `self`——注意**同一页面按角色不同数据范围**）；
  - 资源：`modu.resource.modu_app.notifications.read|update`；
  - 命令：`notify.notification.ack`（viewer @ `self`：只能确认自己的）。
- 口令不在文件里（浏览器本地库，铁律 1）。

## 7. specs/notify-list.json —— 我的通知

- `state`: `/rows`（行）、`/total`（总数）、`/ackResult`（确认结果）。
- `loader`（隐藏元素）：`resource.list` from `modu_app.notifications`，`into` + `totalInto` 双通道落状态——total 进 DataTable 后，总数大于已显示行数会出「按当前页」截断脚注（G3）。
- `statRow`：DataStat `count`（通知总数，服务端聚合下推）。
- `table`：DataTable 列 `ref/event/source_app/title/level/status/received_at/ack_by`，`sortable: ["received_at"]`。
- `ackForm`：确认表单（id + ackBy），`submit` → `command.invoke notify.ack` → `if` 分支按 `/ackResult/ok` 弹成功/失败 notify——失败时把服务端拒绝话术原样带给人看（`$template`）。
- 没有新建/删除入口：**webhook 是唯一数据来源**（README 已知边界 2），页面只编排不造写通道。

## 8. seeds/notifications.json —— 铺底数据

3 行样例，刻意覆盖三个形状：

| 行 | 形状 |
|---|---|
| `LV-2026-11-0100`（alice，unread） | 标准未读：批准事件，info 级 |
| `LV-2026-11-0101`（alice，unread） | 驳回事件：**warn 级** + body 带原因（「年底封账期」） |
| `LV-2026-11-0099`（**bob**，**read** + ack_by） | 别人的已读行：验证 viewer 的 `self` 档——alice 的列表里它不出现 |

种子不带 `id` 列（隐式 id 是 uuid 自动生成，字符串 id 会被种子校验拒收——2026-11-10 实测修正），按表名字母序在启动时导入真表。

## 9. tests/ —— 测试工件（跑的就是生产执行器）

5 个文件 14 例；跑法 `node --no-warnings scripts/modu.mjs test examples/notify --report`。

| 工件 | tier | 测什么 |
|---|---|---|
| `rules/notify.ack-check` | ① | 闸门 3 例：放行 / 不存在拒绝 / 已确认拒绝（幂等拒绝给人话理由） |
| `commands/notify.ack` | ④ | 确认全链路 2 例：update 真表 + ack_by 落列；同 id 重复调用走命令幂等缓存（审计 replay、零新写） |
| `commands/notify.ack.permission` | ④ | 无权确认（`setup.permission=deny` 桩）：权限判定先于任何读写，状态一行不动、审计照记 rejected |
| `pages/notify-list` | ④ | 列表管道对账：`providers` 喂页面取数、`setup.commands.store` 喂命令执行器——**两条通道各自独立，和真实部署一样**（页面读走数据通道，确认走命令通道）；断言 into/totalInto 双通道落状态 + 确认流 |
| `scenarios/notify-hook-loop` | ④ | 联邦闭环的人侧对账：setup 铺「hook 投递后」形态的两行 → ack 两条成功 → ack 不存在的 id 被规则拒（DECISION_REJECTED）→ 最终库态与审计逐行核对。webhook 的 HTTP 层不在 DSL 测试里（案例测试零网络）——由平台门禁真 serve 实测 |

## 10. 文件如何串起来（联邦全链）

```
leave 应用                                       notify 应用（本项目）
──────────                                       ────────────────────
leave.approve 命令
  └─ emit leave.approved（与业务写同一事务落 outbox）
       └─ OutboxWorker 按事件名投递
            └─ integrations.json 的 notify-webhook
                 └─ POST /api/app/notify/hooks/leave-notify
                      Bearer MODU_HOOK_LEAVE_TOKEN   ──→  hooks.json: leave-notify
                                                             ├─ token 校验（tokenRef → env）
                                                             ├─ fields 白名单映射 → into modu_app.notifications
                                                             └─ dedupeBy ref（重复推送 200 duplicate 零新写）
                                                                    ↓
                                              menus.json（通知中心 → 我的通知，带权限码）
                                                    ↓
                                        specs/notify-list.json（resource.list，self 档只见自己的行）
                                                    ↓
                                        commands.json notify.ack（规则闸门 → 真表 read/ack_by）
                                                    ↓
                                        tests/notify-hook-loop（人侧闭环对账）
```

测试把每一段可机断的语义钉住：闸门语义（①）、命令幂等（④）、权限先行（④）、双通道落状态（④）、人侧闭环（④）；HTTP 投递层归平台门禁 `verify:iam-api` / `verify:runtime`。
