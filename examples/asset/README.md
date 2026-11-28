# 资产借还与盘点（第三业务域示例）

> 平台第二业务域对照（审批）之后的**第三域验证**：同一套 C0/C1 原语，压 `logic.machine`（状态机）、
> batch 命令、`own_org_subtree` 数据范围与三表联动的借还闭环。**0 行业务代码**。
>
> 第一波（12 需求，15 测试工件 43 用例）已交付；**第二波（2026-11-18）在同一案例上继续压四类
> 第一波没碰的原语面**：调度、附件通道、图表物料、事件外联订阅（N=12→16，仍全 C0）。
>
> 结论与量化见 [zero-code-capability-roadmap.md](../../docs/requirements/zero-code-capability-roadmap.md) §9.7。

## 怎么跑

```bash
node modu-server/src/cli.ts check --project examples/asset          # 7 个分节全绿
node --no-warnings scripts/modu.mjs test examples/asset             # 49/49 用例
node scripts/modu.mjs serve --project examples/asset                # 业务端（org 档：admin / ops / it / staff / scheduler）
node scripts/seed-example-credentials.ts --project examples/asset --password modu1234   # 首启后种口令（需先停 serve）
# 运行态走查（2026-11-19 已做）：serve :5197 + hub :3307 + webhook receiver :5199（MODU_HOOK_ASSET_TOKEN），
# 登录 → 总览图表 → 借出/归还 → 凭证抽屉 → 事件外发 → 逾期扫描 → 调度手动触发，全链见文末「第二波运行态发现」。
```

## 需求（N=12，全部 C0）

| # | 需求 | 载体 |
|---|---|---|
| 1 | 资产台账页（列表/统计卡/新建） | `specs/asset-list.json` |
| 2 | 借还记录页 | `specs/borrow-list.json` |
| 3 | 资产盘点页（扫描表单 + 行内确认） | `specs/stocktake-list.json` |
| 4 | 建档命令（编码查重） | `commands.asset.create` + `rules.asset.create-check` |
| 5 | 借出（状态机 borrow） | `commands.asset.borrow` + `machines.asset-lifecycle` |
| 6 | 归还（状态机 return） | `commands.asset.return` |
| 7 | 报废（状态机 retire） | `commands.asset.retire` + `rules.asset.retire-check` |
| 8 | 盘点扫描（batch 生成待盘记录） | `commands.asset.stocktake.scan` |
| 9 | 盘点确认（实盘状态校验） | `commands.asset.stocktake.confirm` + `rules.asset.stocktake-check` |
| 10 | org 档数据范围（own_org_subtree） | `iam.json` + 三张表的 `org_id` 列（check G7 校验） |
| 11 | 种子铺底 | `seeds/` |
| 12 | DSL 测试（15 文件 43 用例） | `tests/` |
| 13 | **逾期借用每日扫描**（超预计归还时间标记 overdue） | `schedules.json` + `commands.asset.overdue.scan`（batch 回写同一行）+ `rules.asset.overdue-flag` + `iam` 调度身份 |
| 14 | **借用凭证附件**（领用单扫描件上传/留痕） | models `receipt` file 列 + `commands.asset.receipt.set` + 借还页凭证抽屉（Upload `mode:"server"`） |
| 15 | **资产总览图表页**（状态/分类分布 + 计数卡） | `specs/asset-overview.json`（Chart + `resource.list` 服务端聚合）+ 菜单 |
| 16 | **借还事件外联**（借出/归还/报废 webhook 订阅） | `integrations.json`（events 订阅 + bearer `tokenRef`，走 outbox 投递） |

## 目录

| 文件 | 内容 |
|---|---|
| `project.json` | `auth: "org"`、features `dashboard/pages/datasources/system`、`resources.include` **数组**（运行时要 `.some`，字符串会让壳层崩） |
| `models.json` | 3 张表：assets / asset_borrows / asset_stocktakes（23 列，均带 `org_id`；第二波 +`overdue` boolean、+`receipt` file） |
| `machines.json` | `asset-lifecycle`：在库/领用/维修/报废，借还走 `asset.borrow`，维修/报废走 `asset.manage` |
| `commands.json` | 8 条：create / borrow / return / retire / stocktake.scan（batch）/ stocktake.confirm / **overdue.scan（batch）** / **receipt.set** |
| `rules.json` | 7 条：5 judge + 2 compute（**overdue-flag** 行级逾期判定 / receipt-check 凭证闸门） |
| `schedules.json` | **`asset.borrow.overdue-scan`**（每日 08:15，actor=u-scheduler，runMissed 补跑） |
| `integrations.json` | **`asset-events-webhook`**（订阅 asset.borrowed/returned/retired → bearer `tokenRef`，outbox 投递） |
| `specs/` | 4 个页面（总览/台账/借还/盘点；总览页 Chart + 服务端聚合） |
| `iam.json` | 3 组织、4 角色（+r-sched 调度身份）、5 用户（+u-scheduler）、41 条授权 |
| `seeds/` | 3 张表的铺底数据（裸数组、含 `org_id`、不带 `id`——见运行态发现） |
| `tests/` | 18 个测试工件、49 个用例（rules 4 · commands 8（含 permissions 桩）· pages 4 · scenario 1） |
| `packs/asset.core` | 物化核心包 v0.2.0（32 个贡献文件，含调度/集成），`requires` 空 |

## 边界与发现

### 第一波（C0 配置层，43 用例时代）

- **状态列单一写入口**：`assets.status` 只能由 `asset-lifecycle` 的 transition 写；`asset.create` 写初值
  （无 transition 的命令不受该约束，leave 同款取舍）。盘点差异**不改资产状态**——盘点只留证据，避免盘点
  直接改资产状态。
- **batch 不能拼串**：MBEL 的 `concat` 是**数组内置函数**，字符串拼接用 `+`（`asset.stocktake.scan` 的
  `"ST-" + row.code + "-" + input.round`）。
- **compute 槽先于 validate**：`entity.note` 这类可空列直接读会 `EXPR_UNDEFINED_VALUE`，
  表达式必须写 nil 守卫。
- **权限用例单独成文件**：DSL 测试的权限判定是 harness 桩（`setup.permission = "deny"` → `PERMISSION_DENIED`），
  与命令共用文件会污染其它用例。

### 第二波运行态发现（2026-11-19，serve+hub+浏览器走查；第一波只有 check+test，这些只有运行态才暴露）

1. **种子被 seeder 整批跳过**（两个独立原因，逐个暴露）：① 信封 `{table, rows}` 不合法——seeder 只认
   **裸对象数组**（approval 同款），文件名=表名；② 行里带 `id` 列会被 typo 守卫拒收——隐式主键 `id`
   不是声明列（uuid 默认 `gen_random_uuid()`），**种子行不要带 id**；③ 种子行必须带 `org_id`，否则
   org 档范围下推对 NULL 行不可见（admin tenant 档看得到，非超管看不到）。
2. **业务表主键是 uuid，业务单号不是主键**：insert 写 `id: $input.code` / update 按 `id: $input.code`
   定位在 DSL 内存库全绿、真库 22P02。既证纪律（approval 同款）：**insert 不写 id；update 用
   `where` 业务键定位**（2026-11-11 已有，fail-closed `STEP_UPDATE_NO_MATCH`）——本案例三处 update 已改。
3. **datetime 列只收字符串**：compute 里 `now()` 兜底写 `borrow_at`（MBEL epoch-ns）在内存库全绿、
   真库 timestamptz 参数序列化 `Invalid time value`。既证口径：datetime/date 列收 input 字符串
   （页面用 `$computed: "now"` 传本地 ISO 串；调度路径缺省 nil，时间在审计里）。
   ②③ 与审批域 G13（decimal 字符串化）**同族**：DSL harness 与真库类型语义不对齐——已登记
   `gap-20261119-asset-harness-uuid-pk` / `gap-20261119-asset-harness-datetime-timestamptz`（open，C4 lint 候选）。
4. **`resources.include` 必须是数组**：写成分串时壳层登录即崩（`include.some is not a function`），
   `modu check` 不查这个形状——案例已改数组。
5. **Drawer 物料 `open` 必填**：靠 `when` 控制可见性不够，缺 `open` 时契约校验降级渲染，页面顶部
   出现「物料 Drawer 的属性未通过契约校验」提示（提示分流通道工作正常，§3.2.4）。approval 纪律：
   `open: {"$state": "/xxxOpen"}` 布尔态 + 行动作里维护。
6. **登录成功后侧栏项目菜单不重算**：登录前 bootstrap 的 `canCode` 全 false，SPA 内登录（无整页刷新）
   后菜单不出现，刷新才齐。登记 `gap-20261119-asset-menu-not-refreshed-after-login`（open）。
7. **事件外发闭环实测通过**：借出/归还各产生一次 webhook 投递（信封 `{name, payload, createdAt}` 与
   leave→notify 联邦同形），Bearer `tokenRef` 解析自 serve env，receiver 校验通过；outbox pending 归零、
   零死信。第一波三条 `EVENT_NO_SUBSCRIBER` 提示随订阅消失。
8. **逾期标记滞后语义**：标记唯一写入口是扫描命令（每日 08:15 或手动触发），归还后到下次扫描之间
   `overdue` 仍为 true——总览「逾期借用」卡读的是最后一次扫描的标记。这是刻意设计（pm task.scan 同款），
   不是缺陷；页面副标题已写明「逾期数来自每日扫描标记」。
9. **无平台源码改动**：第二波全程零平台源码改动（KCR=0 保持）；全部产出 = 案例配置修复（上列）+
   3 条 open 缺口登记 + 文档。

**走查证据**：`POST /api/cmd/*` 全链（借出→事件→receiver、逾期扫描→标记落库、盘点扫描/确认、凭证落引用）、
浏览器登录/总览图表（截图确认柱图+饼图）/借还页（逾期 tag、行内按钮 `when` 门控、凭证抽屉）、
`POST /api/schedules/asset.borrow.overdue-scan/run` 手动触发、`/health` observability（schedulerLeader=true、
configReload generation 2 无拒绝）。
