# shop · 门店进销存（案例）

平台自带的示例项目（AGENTS.md 铁律 2 v2.11 ⑦）：它不是教程截图，而是一份**能 `modu check`、能 `modu test`、能起 serve 真跑**的配置。
它存在的目的有两个：① 把「org 档 + 项目模型真表 + 乐观锁 + 拒绝留痕 + batch 调度」这条组合路径钉住；② 把这条路径上的**平台缺口**说出口（见文末登记表，每条都带实测证据）。

业务只有一句话：门店按组织归属入/出库，库存台账记数量与均价，人工调账要防并发，缺货了提补货单。
钱一律用 `decimal`，不用 `number`（浮点累加会漂）。

## 1. 目录构成

| 文件 | 内容 |
|---|---|
| `project.json` | `auth: "org"`、features `dashboard/pages/datasources/system`、`resources.include = ^modu_app\..*$` |
| `datasources.json` | 一个 `pglite` 数据源（项目自有库，不是接入数据源） |
| `models.json` | 6 张业务表：products / suppliers / stock_moves / stock_rejects / inventories（`optimisticLock: true`）/ replenish_tasks |
| `rules.json` | 4 个 judge（三个写命令的闸门 + 补货确认）+ 1 个 compute（建议量 = 再订货点 − 现存量） |
| `commands.json` | 5 条命令：`stock.in.create` / `stock.out.create` / `inventory.adjust` / `replenish.confirm` / `replenish.scan`（batch） |
| `schedules.json` | 同一命令的两种触发形态：`everyMinutes: 360` 与 `cron: "5 7 * * 1"` + `timeZone` + `runMissed` |
| `specs/` | 5 个页面：商品档案、入库录入、出库录入、库存与调账、补货建议 |
| `seeds/` | 5 张表的铺底数据（无外键，原因见缺口 G8） |
| `iam.json` | 4 个组织（集团→华东区→上海一店/杭州二店）、4 角色、6 用户、51 条「角色 × 权限码 × 数据范围」 |
| `tests/` | 16 个测试工件、87 个用例（rules 5 · commands 5 · pages 5 · scenario 1） |

## 2. 怎么跑

### 2.1 校验与测试（已实测通过）

```bash
node scripts/modu.mjs check examples/shop/.modu/specs --project=examples/shop   # 5 个 spec + manifest：0 错误
node modu-server/src/cli.ts check --project examples/shop                       # 交付态自检：6 块全过（3 条提示，见 G12）
node --no-warnings scripts/modu.mjs test examples/shop --report                 # 通过：87/87 用例、16/16 文件
```

覆盖率台账：`rules 5/5 · commands 5/5 · pages 5/5`；表达力档位 ①×5 ④×13。

### 2.2 服务端形态（API 级已实测；这是本案例当前唯一能真跑起来的形态）

```bash
MODU_PROJECT_DIR=$PWD/examples/shop node modu-server/src/cli.ts serve      # 127.0.0.1:5190
```

`/health` 实测：`appId=shop`、`commands` 5 条、`authorizer{source:.modu/iam.json, users:6, roles:4, orgs:4, grants:51}`、业务表由 `.modu/seeds/*.json` 在启动时自动铺进 `modu_app.*`。

浏览器里进不去（缺口 G9：org 档没有首次引导凭据的通道），所以 API 级走查用文档里已有的开发逃生口，**只限本机回环**：

```bash
MODU_AUTH_DISABLED=1 MODU_DEV_ACTOR=u-admin MODU_PROJECT_DIR=$PWD/examples/shop node modu-server/src/cli.ts serve
curl -H "X-Modu-Actor: u-sh1-manager" "http://127.0.0.1:5190/api/data/pglite/modu_app.inventories?select=org_id,qty"
```

实测结论（同一张 `modu_app.inventories`，8 行）：

| actor | 角色 / 数据范围 | 看到 |
|---|---|---|
| `u-admin` | super_admin / `tenant` | 全部 8 行（三个组织） |
| `u-sh1-manager` | 店长 / `own_org_subtree` | 4 行，全部 `org_id=o-sh1` |
| `u-hz2-manager` | 店长 / `own_org_subtree` | 3 行，全部 `org_id=o-hz2` |
| `u-east-manager` | 区经理 / `own_org_subtree` | 8 行（华东区含两店，子树即全量） |
| `u-buyer` | 采购 / 未授予库存读 | `{"error":"缺少权限码：modu.resource.modu_app.inventories.read"}` |

命令管道同样实测（`POST /api/cmd/<command>`，携带 `X-Modu-Actor`）：

- `stock.in.create` 首次：`ok:true`，单价留空回落商品成本 `1.10`，`derived.qty_after=245`，库存行 `version 1→2`。
- 同 `ref` 重放：返回**同一个 `runId`**、不重复加库存（幂等键是外部单号）。
- `stock.out.create` 超量：`DECISION_REJECTED / 库存不足，无法出库`，并在 `modu_app.stock_rejects` 落一行（主事务已回滚，留痕用独立事务）。
- `inventory.adjust` 带旧 `expectedVersion`：拒绝「数据已被他人修改（版本不符）」；带正确版本：写成功、`version→4`。
- `replenish.scan`（batch）：`ok:true`，逐行把 `suggest_qty / needs_replenish` 写回同一张库存表（P-1002 现 20 / 再订货点 60 → 建议 40）。

参数闸门需要**先有参数**才生效（缺口 G3）：

```bash
curl -X PUT -H 'content-type: application/json' -H "X-Modu-Actor: u-admin" \
  http://127.0.0.1:5190/api/params/global/closed_period -d '{"value":"2026-10"}'
```

设之前，`period=2026-10` 的入库返回 `ok:true`；设之后，同一请求返回 `DECISION_REJECTED / 账期已关账，禁止入账`。

### 2.3 浏览器形态（当前跑不起来，两条都是缺口）

```bash
node modu-server/src/cli.ts hub --project examples/shop --port 3300 --dist modu-workbench/dist
```

- 纯浏览器（hub）：控制台报 `项目模型迁移或种子失败：没有注入项目库 opener：浏览器不再持有项目库（N 卡 R2-A 删除了 idb:// 通道）`（缺口 G10）。
- 驾驶舱：`node modu-server/src/cli.ts cockpit --project examples/shop --port 5191 --dist modu-cockpit/dist` 可用，页面树/设计器能打开 `stock-in-form`（结构树、属性面板由物料契约生成，实测正常）。**预览 iframe 与 5 个业务页的视觉渲染本轮未逐页目视确认**（窄视口下预览面板被挤出屏幕）；写流程本来也不能在预览里跑（预览不执行命令动作）。

## 3. 权限口径速查

| 角色 | 页面 | 数据范围要点 |
|---|---|---|
| 超级管理员（`r-super`） | 全部 + 系统管理五页 | `tenant`；最后一个超管不可删/不可自我降权（断言 #7/#8） |
| 店长（`r-manager`） | 五个业务页 | `own_org_subtree`：本门店及下级；调库存限本组织 |
| 库管员（`r-keeper`） | 入库/出库 | 只做录入，单据只看本组织 |
| 采购（`r-buyer`） | 商品档案 + 补货建议 | 补货单 `self`（只看 `owner_id` 是自己提的）；供应商 `custom`（白名单不含上海一店那一行就看不到）；**没有库存读权限码** |

## 4. 平台缺口登记（案例暴露，应用侧只能提案）

每条给：现象 → 证据 → 案例里的绕行。编号供 `platform/claims.json` 与提案引用。

**G1 · 页面落点有两套口径。** 运行时读 `.modu/specs/`（`packages/core/src/workspace/projectConfig.ts:28`、`modu-server/src/cockpitData.ts:134`），而 DSL 测试装载器只读 `.modu/pages/`（`scripts/dsl-test/project.ts:114`）。把 5 个页面移到 `specs/` 后 `modu test` 立刻报「pages 5/0 有用例」+「场景步骤指向不存在的页面：stock-in-form」——**按现行约定摆的项目，应用能跑、测试看不见页面；按旧目录摆的项目反过来**。绕行/修复：本案例改用 `specs/`（应用能跑优先），装载器改成两个目录都读、`specs` 优先（属平台侧改动，需挂 claim 并补门禁）。

**G2 · 声明式 persist 没有「可选列」。** `$input.x` 解析为 undefined 时**整条命令失败**，而不是写 null：`{"ok":false,"error":{"code":"STEP_REF_DANGLING","message":"$引用解析为 undefined：scanned_at = $input.scannedAt","at":"batch[0].persist[0]"}}`（实现 `packages/core/src/logic/command.ts:546-557`）。绕行：三个写表单各加一个 `ownerId` 字段（见 G4 的代价）、`replenish.scan` 按钮固定传 `scannedAt: "manual"`。

**G3 · 参数表没有声明式落点。** `GET /api/params` 新装返回 `{"values":{}}`；`.modu/` 里没有 params 文件，`seedImport` 也不负责参数。后果：**关账期与金额闸门在新装环境默认不设防**（§2.2 实测：PUT 之前 `period=2026-10` 的入库 `ok:true`）。而 DSL 测试用 `setup.params` 注入参数，于是「测试全绿、现场裸奔」。绕行：把闸门写成 `params.x != nil && …`（参数缺失=不拦），并在 README/规则注里写明必须先配参数。

**G4 · 命令与页面拿不到当前操作者。✅ 已修（2026-11-11）。** 原状：没有 `$actor` / `$org` 引用根，`owner_id` / `org_id` 只能由人显式携带——表单里多出一个「属主账号」输入框，**可伪造**，`self` 档数据范围因此建立在用户自报的字段上。修复：引用根扩到七个（`STEP_REF_ROOTS` 加 `actor` / `org`），两个根由**执行器盖章**——`actor` 取认证后的操作者 userId、`org` 取服务端 `orgOf(actor)` 解析的组织，请求体里自报的同名字段连读都不读；`$actor` 裸用即 id 字符串（不是对象，避免落库成 `[object Object]`）。本案例四条 persist 的 `owner_id` 已切成 `"$actor"`，表单不再有属主输入框。门禁见 `scripts/verify-logic.ts` §21（含反例：请求体带 `ownerId: "u-attacker"`，落库仍是盖章的 actor）。

**G5 · batch 命令在 DSL 测试夹具里不可执行。✅ 已修（2026-11-11）。** 原状：`buildHarness` 不注入 `batchReader`，`replenish.scan` 报 `BATCH_UNSUPPORTED`，而服务端能跑（§2.2 实测 `ok:true` 写回 8 行）——唯一探测器是那条 compute 规则用例（tier ①），「重算」按钮没有页面/命令级用例。修复分两层：① `packages/core/src/logic/command.ts` 导出 `memoryBatchReader(store, tables)`，与服务端 `logicService.batchReader` 同口径（`@latest` 取全表 max、空筛选、orderBy、limit 钳到 20000）；② DSL 装载器读 `.modu/models.json` 并把「模型 id → 真表名」带进 harness——**少了这层会读空表**，batch 静默 `whenEmpty: skip`、用例看到「命令成功但一行没动」（写这条用例时正是这么撞出来的）。现在 `commands 5/5`：`tests/commands/replenish.scan.test.json` 覆盖三行三形状（低于补货点要建议 / 高于得 0 / 补货点为空按 0）与重跑写回同一行。

**G6 · 动态时间进不了配置。** 调度 `input` 是静态 JSON、页面动作 `input` 也是静态值，`now()` 与 `date()` 不同基（口径见 `scripts/verify-logic.ts:141`）。后果：`scanned_at` 列存的只能是 `"manual"` / `"weekly-refresh"` 这类标记串，不是时间戳。

**G7 · batch 没有条件写 / upsert。** 每行只有 insert / update 两种形态，重跑必然撞唯一键。绕行：建议量写回**同一张库存行**（`suggest_qty` / `needs_replenish`），而不是插一张任务表。

**G8 · 种子导入按表名字母序。✅ 已修（2026-11-11）。** 原状：`modu-server/src/seedImport.ts:99` 用 `table.localeCompare` 排序，没有外键拓扑排序——`inventories` 排在 `products` 之前，加 `relations` 会在首次铺底时撞未创建的父行。修复：`loadSeedFiles` 改走 `orderByRelations(files, models)`，每轮取「父表都已铺完」的就绪集，层内仍按字母序（同层无依赖，顺序无意义但结果稳定）；`models.json` 读不到就退回字母序（种子校验另有 `validateSeed` 报错，这里不越权）；有环则 `console.warn` 打印环并退回字母序，不阻断启动。本案例的 `models.json` 因此补回了 `inventory` / `replenish_task` 对 `product` 的外键（实测所有种子 `sku` 都在 `products` 里），`verify:model` 58 项通过；门禁见 `scripts/verify-system.ts` 的 K 段（父表在前 / 无 models 退回字母序 / 环不崩且打印）。

**G9 · org 档 serve 形态没有首次引导凭据的通道。** `iam.json` 明确拒绝携带口令（`modu-server/src/iamWrite.ts:52,79`），口令只存服务端表 `modu_auth_credential`（scrypt），而唯一写入口 `PUT /api/system/users/:id/credential` 要求**已认证且有 `modu.system.user.write`**（`modu-server/src/main.ts:1248`）——新拷到本机的项目谁都登不进（实测 `admin` 三个口令全部「口令不匹配」）。门禁脚本是程序内直接写凭据（`scripts/verify-runtime.ts:167`），没有面向用户的通道。绕行：本机走查用 `MODU_AUTH_DISABLED=1` + `X-Modu-Actor`（只限回环，见 §2.2）。**收口（2026-11-10）**：`scripts/seed-example-credentials.ts` 用与管理端点**同一个** `AuthCredentialStore.setPassword` 补上首启通道——仓库根执行 `node scripts/seed-example-credentials.ts --project examples/shop --password <口令>`（serve 持数据目录锁时拒绝运行；DSN 形态加 `--dsn`）。`MODU_AUTH_DISABLED` 绕行保留给纯脚本走查。

**G10 · 浏览器形态不再持有项目库。** N 卡 R2-A 删除 `idb://` 通道后，hub 纯浏览器打开本案例即报「没有注入项目库 opener」（§2.3 控制台原文），`pglite` 数据源实质只能在服务端用。AGENTS.md 铁律 2 v2.5 那句「pglite 的读写全部在浏览器内执行、不出网」已滞后，需要按现行形态改写（先改文档）。

**G11 · 案例没有端到端运行文档。** `docs/deploy.md` 讲通用形态，AGENTS.md 只在 v2.11 ⑦ 登记了 `examples/` 的落点与校验口径；`npm run demo:hub` 不带 `--project` 会直接硬失败（`modu-server/src/hub.ts:186-190`）。本 README 即第一份「怎么跑一个案例」，但它属于案例目录，不是平台文档——平台侧应有一份并让 `verify:docs` 认它。

**G12 · 阈值探测器把数学定义也报成阈值。✅ 已修（2026-11-11）。** 原状：`modu check` 对本案例给 3 条 `[INLINE_THRESHOLD]` 提示，来源是 `qty <= 0` / `new_qty < 0` 这种「正整数/非负」定义，不是业务阈值。提示不阻塞（退出码 0），但长期留着会让人学会忽略它。修复：`packages/core/src/logic/validate.ts` 的 `inlineThresholdLiterals` 把「与 0 比较」直接排除——**0 是量纲原点，挪进参数表没有业务含义，只会多一个键**；`structuralConstants` 豁免与 `cod > 30` 这类真阈值照旧报。现在本案例 `modu check` 0 提示；门禁见 `scripts/verify-logic.ts` §20（10 条：0/0.0/小数/混合表达式的正反例 + 豁免边界）。

## 5. 这个案例证明了什么、没证明什么

证明：org 档的**读侧数据范围**（五档里用到 tenant / own_org_subtree / self / custom）在服务端逐条生效且与权限码缺省拒绝配合正确；命令管道的**幂等、决策拒绝留痕、乐观锁 CAS、batch 写回**在真 PGlite 上成立；`modu test` 的三层用例（规则/命令/页面/场景）能独立发现配置错误——G1、G2、G5 三条都是被用例集逼出来的。

没证明：业务页在浏览器里的视觉与交互（G10 挡住了登录态下的真实走查——G9 已由首启口令 CLI 收口）；调度真的按时触发（`everyMinutes: 360` 在一轮走查里等不到，只验证了配置被 `/health` 认识）；跨应用与 outbox（本案例零集成、零外呼，属于后续案例的范围）。

## 6. 延伸阅读

- [business.md](business.md) —— 业务向说明：进销存的业务定位、四条流程走查、规则白话版、五档数据范围各自的真实靶子
- [modu-directory.md](modu-directory.md) —— `.modu` 目录逐文件拆解：模型/规则/命令/调度/授权/页面/种子/测试逐文件讲透、一次「出库」的完整路径
