# 门店进销存 · `.modu` 目录拆解

> 读者：第一次接触 modu 项目目录的人。逐文件讲「是什么 / 里面有什么 / 为什么这么写」。DSL 完整语法见 [docs/dsl-guide.md](../../docs/dsl-guide.md)。
> 本案例是 org 档首发：五档数据范围全部出现一次，命令管道五种形态用满。

## 1. 全景

```
examples/shop/
├── README.md                  # 怎么跑 + 平台缺口登记（G1-G12）
├── business.md                # 业务向说明
├── modu-directory.md          # 本文档
└── .modu/
    ├── project.json           # 应用清单：auth org + resources.include 圈 modu_app.*
    ├── datasources.json       # 一个 pglite 数据源（项目自有库）
    ├── models.json            # 6 张业务表（含外键、乐观锁、复合唯一索引）
    ├── rules.json             # 4 条 judge + 1 条 compute
    ├── commands.json          # 5 条命令（4 条单据形态 + 1 条 batch）
    ├── schedules.json         # 调度双形态：everyMinutes + cron/timeZone/runMissed
    ├── iam.json               # 4 组织、4 角色、6 用户、51 条「角色×权限码×数据范围」
    ├── menus.json             # 分组菜单：进销存 → 5 页（各带权限码）
    ├── system.json            # 最小声明（version:1 = 默认系统骨架）
    ├── specs/                 # 5 页：商品档案 / 入库 / 出库 / 库存调账 / 补货建议
    ├── seeds/                 # 5 张表铺底（28 行，含刻意造的边界数据）
    └── tests/                 # 16 个文件 87 用例（rules 5 · commands 5 · pages 5 · scenario 1）
```

## 2. project.json —— 应用清单（AppManifest）

| 字段 | 值 | 含义 |
|---|---|---|
| `auth` | `"org"` | 组织树 + 数据范围档：orgs/角色/授权全部生效，五档 dataScope 可用 |
| `features` | `["dashboard", "pages", "datasources", "system"]` | 四个骨架面：工作台 + 业务页 + 数据源 + 系统管理 |
| `resources.include` | `["^modu_app\\..*$"]` | 资源白名单只圈项目自有库真表——不接任何外部库 |
| `readOnly` | `false` | 有写路径（五条命令） |
| `logo` / `accentColor` | `🛒` / `#0f766e` | 应用外观 |
| `shell` | `modu-workbench 0.1.0` | 运行壳标识 |

## 3. datasources.json / menus.json / system.json

- **datasources.json**：一个 `pglite` 数据源（`isDefault: true`，只读 false）——项目自有库，业务表全部落 `modu_app` schema；不接外部库，故无凭据。
- **menus.json**：`m-shop` 分组（order 20）下挂 5 页，**每条 link 带 `permission: { obj: "modu.page.<id>.read" }`**——菜单按角色过滤的依据就是它 + iam.json 的授权：库管员看不到「补货建议」，采购看不到「入库录入」。
- **system.json**：三行最小声明 = 默认系统骨架（系统五页 + 内置字典），无定制。

## 4. models.json —— 六张业务表（项目模型 DSL）

| 模型 | 表 | 角色 |
|---|---|---|
| `product` | `products` | 商品主数据（业务主键 `sku` unique） |
| `supplier` | `suppliers` | 供应商（custom 档的靶子） |
| `stock_move` | `stock_moves` | 进出库流水 |
| `stock_reject` | `stock_rejects` | 出库拒绝留痕 |
| `inventory` | `inventories` | 库存台账（`optimisticLock: true`） |
| `replenish_task` | `replenish_tasks` | 补货建议单 |

值得讲透的五个设计点：

1. **钱一律 `decimal(precision, scale)`**（`sale_price` 12,2 / `amount` 14,2）——模型 DSL 唯一为金额留的类型；`number` 浮点累加会漂。
2. **外键指向业务主键**：`stock_move.sku` → `products.sku`（已声明 unique），不指向隐式 id——种子与测试用例都能按 `sku` 书写，人读得懂。
3. **`inventories` 刻意没有 relations**：种子导入按表名字母序（`inventories` 排在 `products` **之前**），加外键会在首次铺底时撞未创建的父行——跨表 join 与种子拓扑排序是已登记的平台缺口（README G8）。声明式 DSL 的约束要在文件里说出口，这就是列 note 的作用。
4. **`optimisticLock: true`**：迁移自动加 `version` 列（integer not null default 1）、更新自动 +1；页面写网关据此 409 VERSION_CONFLICT。spec 里**不得**自声明 id/version。
5. **`org_id` / `owner_id` 每表必有**：数据范围下推的标准列名（`own_org*` 看 `org_id`，`self` 看 `owner_id`）——模型层就要给权限体系备好靶子。

其余字段级设计：`stock_move.amount` 是 **derived 落库**（命令算好才落，不由前端拼）；`ref` 是幂等键的一部分；`period` 支撑关账期判定；`inventory.reorder_point` 按仓覆盖商品补货点（留空回落）；`suggest_qty` / `needs_replenish` / `scanned_at` 是 batch 扫描的写回列。

索引：`idx_products_org`、`idx_moves_sku_period`、`uq_inventory (sku, warehouse_id)` 复合唯一（一台账一行）、`uq_replenish (period, sku, warehouse_id)`（同天同品同仓一单——调度幂等键）。

## 5. rules.json —— 4 judge + 1 compute

| id | kind | 被谁引用 | 管什么 |
|---|---|---|---|
| `stock.in-check` | judge | `stock.in.create.validate` | 数量/归属/主数据存在/台账存在/关账期 |
| `stock.out-check` | judge | `stock.out.create.validate` | 数量/台账存在/负库存/关账期/金额闸门 |
| `inventory.adjust-check` | judge | `inventory.adjust.validate` | 台账存在/非负/**版本一致**/调增调减上限 |
| `replenish.confirm-check` | judge | `replenish.confirm.validate` | 单据存在/只有 open 可推进/目标状态合法 |
| `replenish.suggest-qty` | compute | `replenish.scan.batch.steps` | 建议量 = 补货点 − 现有量（够用即 0） |

三个表达式层的要点：

1. **阈值全部读参数表**（`params.closed_period` / `max_out_amount` / `max_adjust`）——改阈值改 `modu_param`，不发版；`params.x != nil &&` 短路保证「没配不误拦」。
2. **多条校验合并成一条规则**：decision 以最后赋值为准，禁止多规则分写（docs/formal/SEMANTICS.md §5.4）。
3. **版本判定写在规则里，而不是靠 persist 的 ifVersion**：业务表（`modu_app.*`）的命令通道 update 走 updateSql，**不校验 ifVersion**（`businessTables.ts:126` 记为遗留边界；真正的 409 在页面写网关 dataProxy）——所以并发保护必须由规则说出口，不能假装 DSL 判了。这就是把约束写成配置的示范：缺口可以被诚实表达，而不是被掩盖。

## 6. commands.json —— 五条命令（写管道）

### 6.1 `stock.in.create`（permission `shop.stock.in.create`，幂等键 `ref`）

```
beforeLoad: products by sku → product；inventories by sku+warehouse_id → entity
compute:    derived.unit_price（留空回落 product.cost_price）
            derived.amount = qty × unit_price
            derived.qty_after = entity.qty + input.qty
validate:   stock.in-check
persist:    ① insert modu_app.stock_moves（流水）
            ② update modu_app.inventories by $entity.id（台账）
```

### 6.2 `stock.out.create`（同 permission 族，幂等键 `ref`）

与入库对称，两处不同：

- compute 的单价回落到 `entity.avg_cost`（台账移动加权成本），数量是减法；
- **`onReject` 插槽**：被拒时主事务已回滚，用**独立事务**往 `stock_rejects` insert 一行（sku/qty/reason=`$decision.reason`/ref/period/org_id/owner_id）——「今天为什么没出成库」事后查得到。留痕表用独立事务是有意为之：主事务回滚了，留痕不能跟着一起消失。

### 6.3 `inventory.adjust`（幂等键 `reqId`）

```
beforeLoad: inventories → entity
validate:   inventory.adjust-check（版本判定在这里）
onReject:   留痕同 6.2
persist:    update inventories { qty: new_qty }
```

幂等键用**唯一的 reqId** 而不是业务字段——业务字段相同的两次调整可能是两次真实操作（对照出入库用 `ref`：单号相同就该去重）。

### 6.4 `replenish.confirm`（幂等键 `taskId`）

```
beforeLoad: replenish_tasks by taskId → entity
validate:   replenish.confirm-check
persist:    update { status: $input.status }
```

写侧守卫靠规则（只有 open 可推进）；读侧靠服务端 dataScope 下推（采购 self 档只看自己的单）。

### 6.5 `replenish.scan`（**batch 形态**，`permission: null` 显式公开豁免）

```
batch:
  model: inventory, orderBy: sku, limit: 5000
  shape: { row: { qty: $item.qty, reorder_point: $item.reorder_point } }   ← 投影
  steps: ① rule replenish.suggest-qty with row → derived.suggest
         ② expr derived.suggest > 0 → derived.needs
  persist: update inventories by $item.id { suggest_qty, needs_replenish, scanned_at }
  whenEmpty: skip
```

三个要点：

- **`permission: null` 必须显式写**——v2.11 ④：漏配权限码不再等于公开写端点，豁免要写出来（调度身份 `scheduler` 也得过判定，才能跑得动这条命令）。
- **shape 投影键必须与规则读的字段名逐字一致**：本命令曾投影成 camelCase `reorderPoint`，而规则读 `row.reorder_point`，nil 短路把所有行判成 0——batch 不报错、只给错答案，用例集是唯一探测器（`replenish.suggest-qty` 用例断的就是这个形状）。
- **建议写回库存行而不是插任务表**：batch 的每行写库只有 insert/update 两种形态，没有按业务键 upsert，重跑必然撞唯一键（缺口 G5，README 已登记）。

## 7. schedules.json —— 调度双形态

| id | 触发 | 干什么 |
|---|---|---|
| `shop.replenish.scan` | `everyMinutes: 360`（每 6 小时） | 跑 `replenish.scan`，`input: { scannedAt: null, source: "timer" }` |
| `shop.replenish.weekly-refresh` | `cron: "5 7 * * 1"` + `timeZone: "Asia/Shanghai"` + `runMissed: true` | 同命令，标记为周刷新（`scannedAt: "weekly-refresh"`） |

两个值得注意的口径：`actor: "scheduler"` 必须是 iam.json 里存在的用户 id——调度身份同样要过命令权限判定；`input` 是**静态 JSON**，取不到动态时间（MBEL 的 now() 与 date() 不同基，时间规则要显式传参）——真实时间戳由页面「重算」按钮带值，cron 那条只证明 `cron/timeZone/runMissed` 三个字段能用。

## 8. iam.json —— 组织树与五档数据范围

- **组织树**（4 节点，`parentId` + `path` 物化路径）：`o-group`（示例集团）→ `o-east`（华东区）→ `o-sh1`（上海一店）/ `o-hz2`（杭州二店）。`path` 形如 `/o-group/o-east/o-sh1/`——`own_org_subtree` 的判定就是查 path 前缀，不靠递归。
- **角色**（4）：`super_admin`（isProtected）/ `store_manager` / `warehouse_keeper` / `purchaser`。
- **用户**（6）：admin（总部）、sh1.manager / sh1.keeper（上海一店）、hz2.manager（杭州二店）、east.manager（华东区经理）、buyer（华东采购）。
- **rolePermissions**（51 条）——三类权限码 × 五档数据范围。本案例最值得看的四组对照：

| 对照 | 授权行 | 业务含义 |
|---|---|---|
| 同角色不同组织 | `r-manager × modu.page.inventory-board.read`：manager @ `own_org_subtree` | 三个人都是店长；east.manager 在 o-east 看两店，sh1.manager 在叶子只见本店 |
| 读宽写窄 | `r-manager × modu.resource.modu_app.inventories.read` @ subtree / `.update` @ own_org | 区经理看得见两店库存，只能调本组织直接的账 |
| self | `r-buyer × modu.resource.modu_app.replenish_tasks.read/update`、`shop.replenish.confirm` @ self | 采购只处理自己提的补货单 |
| custom | `r-buyer × modu.resource.modu_app.suppliers.read` @ custom（`scopeOrgIds: [o-east, o-hz2]`） | 供应商白名单刻意不含上海一店 |

口令不在文件里（浏览器本地库，铁律 1）。

## 9. specs/ —— 五个页面（PageSpec v2）

| spec | 形态 | 编排要点 |
|---|---|---|
| `product-list` | 只读列表 | mount 一次 `resource.list` 打 `modu_app.products`；`summary` 文案用 `$expr len(rows)` 汇总条数——页面不知道也不关心行集被 data_scope 限过，服务端下推对页面透明 |
| `stock-in-form` | 单表单写页 | DataForm（sku/仓库/数量/单价留空回落/`ref` 幂等键/账期/归属组织/属主）→ `submit` → `command.invoke` → `if` 反馈；页面**不拼 resource.create** |
| `stock-out-form` | 写管道 + 留痕读侧 | mount 只读 `modu_app.stock_rejects`——留痕表有没有行是「为什么没出成库」的唯一凭据；表单字段与入库对称 |
| `inventory-board` | 表格 + 调账表单 | mount 拉 `modu_app.inventories`（列含 **`version`**）；调账表单的 `expectedVersion` 字段「抄上表 version 列」→ `command.invoke inventory.adjust` → 成功分支**再发一次 resource.list 刷新**（不是直写状态） |
| `replenish-list` | 双区页 | ① 缺货区：`/shortage`（needs_replenish 过滤）+ 「重算」按钮 press → `command.invoke replenish.scan`（batch）；② 补货单区：`/tasks` + 确认表单 → `replenish.confirm`。两个 `/result` 状态分开放 |

共同的纪律：**页面零写逻辑**——所有写动作只有 `command.invoke` 一个出口；读全部走 resource.*（GET）。

## 10. seeds/ —— 铺底数据（28 行，刻意造边界）

| 文件 | 行数 | 刻意造的形状 |
|---|---|---|
| `products.json` | 6 | 含一行 `status: "off"`（P-1005 停售）；P-2001 归属 o-east（区域自有品牌，跨店单品） |
| `suppliers.json` | 4 | 供应商白名单的靶子（采购 custom 档不含上海一店） |
| `inventories.json` | 8 | **多仓同品**（P-1001 在 sh1/hz2 两仓）；**低库存行**（P-1003 只有 12 < 补货点 40 → 扫描必出建议）；`scanned_at` 留空（等第一次扫描填） |
| `stock_moves.json` | 6 | 跨账期（2026-10 与 2026-11）——关账期判定有历史数据可测；direction in/out 都有 |
| `replenish_tasks.json` | 4 | open/confirmed 都有；`suggested_qty: 0` 的一行（总部代提促销备货——建议量 0 也允许人工提报） |

启动时按**表名字母序**导入（inventories → products → …，这正是 §4 第 3 点「inventories 不加外键」的原因）。

## 11. tests/ —— 16 文件 87 用例（跑的就是生产执行器）

跑法：`node --no-warnings scripts/modu.mjs test examples/shop --report`。表达力档位 ①×5 ④×11。

| 层 | 工件 | 用例 | 测什么 |
|---|---|---|---|
| ① 规则 | 5 个 check/suggest 工件 | 6+8+7+6+5 | 各闸门的话术逐条对拍；params 缺失不误拦；建议量的 nil 防污染 |
| ④ 命令 | `stock.in.create`（6）/ `stock.out.create`（7）/ `stock.out.create.permission`（1）/ `inventory.adjust`（6）/ `replenish.confirm`（6） | 26 | 全链路：真表写入、单价回落、**用例顺序即状态演进**（留痕表按拒绝次数逐行增长）、幂等重放零新写、无权执行时插槽一个不跑但审计照记 rejected、版本不符拒绝 |
| ④ 页面 | 5 个 | flows | 页面不拼假 handler：submit → 生产命令执行器；调账页成功分支刷新表格；product-list 守 data_scope 下推后的装配 |
| ④ 场景 | `shop-stock-loop` | steps | 业务闭环对账：入库 → 同单号重放（零新写）→ 超额出库被拒（留痕一行）→ 盘点调账（version +1）→ 采购确认补货单 → 再入库；最终库态与审计逐行核对——台账数量走的是命令算出来的，不是前端填的 |

已知边界（note 里写明）：`replenish.scan` 的 batch 链路 DSL harness 跑不了（无 batchReader，`BATCH_UNSUPPORTED`）——交给 `verify:logic` / `verify:runtime`；未覆盖的命令见 README G5。

## 12. 文件如何串起来（一次「出库」的完整路径）

```
库管登录（iam.json: warehouse_keeper @ o-sh1）
  → 菜单「出库录入」（menus.json，modu.page.stock-out-form.read @ own_org）
  → specs/stock-out-form.json 渲染 → submit → command.invoke stock.out.create
  → commands.json: beforeLoad 读台账（事务内受控读 entity）
      → compute 算单价回落与 amount → rules.json stock.out-check（库存不足/关账期/金额闸门）
      → 通过：persist 流水 + 台账（同一条事务，modu_app.* 真表）
      → 被拒：onReject 独立事务写 stock_rejects（留痕）
  → 出库页 mount 再读 stock_rejects → 留痕可见
  → 库存页（inventory-board）按 dataScope own_org 只见本店台账
  → 调度（schedules.json）每 6 小时跑 replenish.scan → 缺货行标记 → 采购（self 档）确认
```

测试把每一段可机断的语义钉住：闸门话术（①）、管道与留痕（④）、页面装配（④）、端到端对账（④）；batch 与服务端行为归平台门禁（`verify:logic` / `verify:runtime` / `verify:scope`）。
