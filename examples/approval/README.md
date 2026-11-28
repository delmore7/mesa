# approval · 采购审批（案例）——第二业务域对照（C0/C1）

平台自带的示例项目（AGENTS.md 铁律 2 v2.11 ⑦）：能 `modu check`、能 `modu test`、能起 serve 真跑、能 `modu pack` 铺底。
它是 **2026-11-18 的「第二业务域对照」**：在 [pm](../pm/README.md)（2026-11-17，第一域）之后，
换一个业务域（**审批**），用**同一套原语** + **数据包**走一个最小闭环——但纪律更严：
**只允许能力目录的 C0/C1 层原语**（`platform/catalog.json` 的 layer 字段），碰到 C2+ 才能表达的thing一律不走，
把失败点原样登记进 `platform/gaps.json`（见文末 G1–G14）。一句话：**审批域在 C0/C1 上能不能闭环、哪里卡住**。

业务只有一句话：采购专员提交采购申请 → 按金额走条件审批链（小额主管一人审；≥1000 加财务复核；≥5000 再加总经理终审）
→ 通过后财务登记实采结果 → 全程站内信通知，申请人可撤回。

## 0. 对照结论（先说答案）

**能闭环。** models/approvals/rules/commands/specs/menus/seeds/iam/tests/pack 十件全部用 C0/C1 原语表达，
`modu check` 7 块全绿、`modu test` **68/68 用例（17 文件）全绿**、
hub+serve 真跑走查（API + 浏览器）跑通了「建档 → 提交 → 审批（条件链 + SLA 配置）→ 回调落账 → 登记」全链。

**但「能」是带着 14 个失败点跑出来的**（G1–G14 全部入账；**对照当天即全部修复**——见第 4 节各条的「已修」落点与 `platform/gaps.json` 的 delivered 回填）：审批回调的信任边界、发起无闸门/无去重、
orgIn 静默空集、幂等键缺位静默共享、规则阈值可被请求体替换、菜单权限 fail-open……这些不是本案例的 bug，
是 **C0/C1 原语在审批域暴露的平台缺口**——对照的价值就在这里。逐条见第 4 节与 `platform/gaps.json`。

与 pm 的对照矩阵：

| 维度 | pm（第一域） | approval（本域） |
|---|---|---|
| 权限档 | password（self/tenant 两档） | **org**（self/own_org_subtree/tenant，组织树首次进案例） |
| 平台引擎 | 规则 + batch + 调度 | **logic.approval 审批引擎**（顺序/条件/SLA/撤回/转交）+ 规则 |
| 视图 | Kanban/Gantt/Burndown（C4） | **全部 C0**：DataTable/DataForm/Drawer/Upload/Descriptions + tag/currency 渲染 |
| 包 | 未用 | **pack.data 全链**（validate/apply/lockfile/冲突拒/--force 备份） |
| machines.json | 无（探针 + 规则） | 无——**刻意**：回调以提交人身份执行，machine transition 会把状态推进权错授给申请人（G1） |
| 失败点 | G1–G9（9 条，均已交付） | G1–G14（14 条，**当天全部修复入账**） |

## 1. 目录构成

| 文件 | 内容 |
|---|---|
| `project.json` | `auth: "org"`、features `dashboard/pages/datasources/system`、`resources.include = ^modu_app\..*$` |
| `datasources.json` | 一个 `pglite` 数据源（项目自有库，不是接入数据源） |
| `models.json` | 2 张业务表：purchase_requests（申请单，`optimisticLock: true`）/ purchase_records（登记台账，一单一登记唯一索引）；decimal(12,2) 金额、file 附件列、**org_id 列**（G7 的教训：own_org_subtree 按它过滤） |
| `approvals.json` | `purchase-approval` 定义：主管（role，24h SLA escalate 超管）→ 财务（role，`when: payload.amount >= 1000`）→ 总经理（approver 显式 userId，`when: >= 5000`）；onApprove/onReject 指向回调命令 |
| `rules.json` | 7 个 judge（建档/编辑/提交/通过回调/拒绝回调/登记/撤回）；金额比较**全部 float() 显式换边**（G13） |
| `commands.json` | 7 条命令：purchase.create / update / submit / approve-callback / reject-callback / register / cancel |
| `iam.json` | org 档：3 组织、4 角色（超管/采购专员/采购主管/财务）、5 用户；数据范围 self（申请人）/ own_org_subtree（主管）/ tenant（财务）三档都用上了 |
| `menus.json` | 采购申请 / 采购登记 / 审批收件箱（`/approvals` 平台页直链）三菜单 |
| `specs/` | 3 个页面：采购申请（表格 + 新建/编辑 Drawer + Upload 发票附件 + 详情抽屉含关联登记）、采购登记（财务页）、home（脚手架默认） |
| `seeds/` | 2 张表铺底（外键拓扑序；org_id 按属主组织盖好） |
| `tests/` | 17 个测试工件、68 个用例（rules 7 · commands 7 · pages 2 · scenario 1） |
| `pack/` | **数据包 `purchase-approval-starter@0.1.0`**：25 个贡献文件（models/commands/rules/menus/specs/seeds/tests）；刻意不含 iam.json（目标特定）与 approvals.json（G6：包带不了） |

## 2. 怎么跑

### 2.1 校验与测试（已实测通过）

```bash
node scripts/modu.mjs validate examples/approval/.modu/specs        # 3 个 spec：0 错误
node modu-server/src/cli.ts check --project examples/approval       # 交付态自检：7 块全过（新增「数据范围（org 档 × org_id 列）」块，G7）
node --no-warnings scripts/modu.mjs test examples/approval          # 通过：68/68 用例、17/17 文件
```

覆盖率台账：`rules 7/7 · commands 7/7 · pages 2/2`（home 未测）；表达力档位 ①×7 ④×10。

### 2.2 数据包（原语 + 包 的「包」腿）

```bash
node scripts/modu.mjs pack validate examples/approval/pack          # ✓ 25 个文件
node scripts/project-new.mjs --dir /tmp/appr-target --id pack-target --title 验收   # 干净目标
node scripts/modu.mjs pack apply examples/approval/pack --project /tmp/appr-target  # 写 25 + packs.lock.json + 审计
# 同内容重放 → 写 0 跳过 25；手改一个文件再 apply → ✗ 冲突拒绝；--force → 先备份再写
node modu-server/src/cli.ts check --project /tmp/appr-target        # ✓ 7 块全过
node --no-warnings scripts/modu.mjs test /tmp/appr-target           # ✓ 68/68（包交付的闭环可测）
# 注意：apply 后的工程缺 iam.json / approvals.json——前者目标特定，后者是 G6 缺口，需手工补
```

### 2.3 本机起跑（workbench 真跑）

```bash
npm run apps -- add --app approval --dir "$PWD/examples/approval" --hub-port 3313 --serve-port 5199
npm run apps -- start --only approval
node scripts/seed-example-credentials.ts --project examples/approval --password modu1234  # 需先停 serve（数据目录独占锁）
```

打开 `http://127.0.0.1:3313`，账号（口令都是 `modu1234`）：

| 账号 | 角色 | 走查要点 |
|---|---|---|
| `proc.zhang` | 采购专员（self） | 列表只有自己的单；点「采购登记」菜单能看到页面但取数 403 人话提示（G10：菜单不拦，数据拦）；详情抽屉里有「行 id」供收件箱发起用 |
| `proc.wang` | 采购专员（self） | 大额链演示：PR-2602（2600 元）上传报价单 → 提交 → 发起 → 主管批完**状态仍 in_review**（进财务步）→ 财务批完才 approved |
| `lead.li` | 采购主管（own_org_subtree） | 看到本部门全部 4 张单；审批收件箱里通过/拒绝/转加签；张自己批自己的单 → 403 `APPROVAL_FORBIDDEN` |
| `fin.cai` | 财务（tenant） | ≥1000 的单由他复核；登记 PR-2591 → 单据同事务推「已登记」；重复登记被唯一索引 + 幂等键拦 |
| `admin` | 超管（兼总经理终审） | ≥5000 的单走终审步；参数表 `invoice_min_amount` 维护（PUT /api/params） |

### 2.4 API 级闭环走查（只限本机回环，已实测）

```bash
# 登录 → 建档 → 提交 → 发起审批 → 主管通过 → 回调落账 → 登记
curl -s -X POST :5199/api/auth/login -d '{"username":"proc.zhang","password":"modu1234"}'
curl -s -X POST :5199/api/cmd/purchase.create  -H "authorization: Bearer $T" -d '{"input":{"code":"PR-2800","title":"投影仪采购","amount":320}}'
curl -s -X POST :5199/api/cmd/purchase.submit  -H "authorization: Bearer $T" -d '{"input":{"code":"PR-2800","reqId":"<按次现算>"}}'
curl -s -X POST :5199/api/approvals/purchase-approval/submit -H "authorization: Bearer $T" -d '{"resourceId":"<行 id>","payload":{"code":"PR-2800","amount":320}}'
curl -s -X POST :5199/api/approvals/instances/<id>/approve    -H "authorization: Bearer $L" -d '{"comment":"小额同意"}'
# → 回调后：status=approved、approved_ref=实例 id、decided_comment 落单；zhang 收站内信「审批通过」
curl -s -X POST :5199/api/cmd/purchase.register -H "authorization: Bearer $C" -d '{"input":{"code":"PR-2800","registeredAmount":300}}'
```

负例同样实测：zhang 自批 403 `APPROVAL_FORBIDDEN`（成员判定非 casbin）；wang 打开登记页取数 403（权限码）；
zhang 调 register 403 `PERMISSION_DENIED`；已终结单重复回调被规则拒（outbox 重试可见于 `/health.outbox.pending`）；
重复发起同一单 → 第二个实例（G2 实证）→ 收件箱撤回（`/withdraw`）可收拾。

## 3. 权限口径速查

| 角色 | 页面 | 数据范围 | 命令码 |
|---|---|---|---|
| 超管 `r-super` | 全部 + 系统管理五页 | tenant（`*` 通配） | 全部 |
| 专员 `r-applicant` | 采购申请 + 审批收件箱 | 申请单 **self**（owner_id=$actor 盖章） | create/submit（+attachment.write） |
| 主管 `r-lead` | 采购申请 + 审批收件箱 | 申请单 **own_org_subtree**（按 org_id） | 无命令码——审批走引擎端点（成员判定） |
| 财务 `r-fin` | 采购登记 + 审批收件箱 | 申请单/登记 **tenant** | purchase.register |

注意两点：① **审批通过/拒绝端点不查 casbin 码**，查「操作者是否在当前步审批人快照里」（含代理/转交）——审批权不在权限矩阵里重复表达；② 回调命令的 permission 是提交人的 submit 码——这是 G1 的信任边界，不是笔误。

## 4. 平台缺口登记（对照暴露 → 当天全部修复，gaps 已回填 delivered）

编号 = `platform/gaps.json` 的 `gap-20261118-approval-gN`（status=delivered + deliveredBy 证据 + 验收口径）。
各条记录的**现象与原绕行**保留如下（当时口径），修复落点以 gaps 的 deliveredBy 为准：

| # | 现象（对照当时） | 修复落点（2026-11-18） | 验收 |
|---|---|---|---|
| G1 | 回调以提交人身份执行、可伪造 | 回调命令只认引擎路径（422 APPROVAL_CALLBACK_SYSTEM_ONLY，铁律 2 v2.12②） | verify:runtime + 真机直呼 422 |
| G2 | 发起无闸门/无去重 | resourceStateWhen + APPROVAL_DUPLICATE_ACTIVE + 端点状态码分族 | verify:runtime + 真机重复发起 422 |
| G3 | when 吃自报 payload | when env 增 resource 受控读行；案例条件切 resource.amount | verify:runtime |
| G4 | 回调不带 decidedBy/decidedAt | 回调 input 盖章；业务表 approved_by/decided_at 落账 | verify:runtime + 真机落表 |
| G5 | 无声明式提交审批动作 | spec `approval.submit` 动作（runtime/renderer/校验/端点执行器） | verify:authoring + 真机一键链 |
| G6 | 包带不了 approvals.json | pack contributions 增 approvals 键（26 文件） | verify:pack + 干净目标复验 |
| G7 | orgIn 静默空集 | check 新增 org 档 × org_id 列校验（缺列报错） | verify:check 正负例 |
| G8 | 幂等键缺位静默共享 | 运行时 IDEMPOTENT_KEY_UNDEFINED 拒执行 | verify:logic 正负例 |
| G9 | 规则 params 可被请求体替换 | 表值优先合并（铁律 2 v2.12①） | verify:binding + 真机伪造失效 |
| G10 | 菜单权限 fail-open | 项目模式菜单过滤接 iamStore.can | verify:shell + 真机菜单收敛 |
| G11 | filter= 静默全表 | 保留键改 400 报错 + pm README 同修 | verify:provider + 真机 400 文案 |
| G12 | 行操作无状态显隐 | rowAction 支持 when（env {row}） | verify:authoring + 真机已通过行无按钮 |
| G13 | DSL 库 decimal 类型不同构 | LINT_DECIMAL_ORDERING（error 级）：直接排序比较 check 拒绝 | verify:logic 五断言 |
| G14 | PageHeader 顶层键静默丢 | validateSpec 警告「疑似应写在 props 里」 | verify:authoring 正反例 |

（以下为对照当时的现场记录，含当时的绕行与建议；均已按上表修复）

**G1 · 审批回调以提交人身份执行，结论可被伪造（C4）。** onApprove/onReject 经 outbox 以**提交人**身份 `service.invoke`——回调命令的 permission 必须是提交人也持有的码（本案例用 `purchase.request.submit`）。后果：提交人理论上可直呼 `purchase.approve-callback` 伪造「已批」，payload 同样自报。绕行：回调只落 approved_ref 反查实例（审批人真章在 steps 快照）+ in_review 规则闸门；**根治**要审批系统身份/实例签名 + decidedBy 下发（G4 同修）。

**G2 · 审批发起缺业务前置闸门与进行中去重（C4）。** `submitApproval` 不读资源状态（没法声明「仅 draft 可提交」）、不查同 resourceId 进行中实例——走查实证：同一单重复发起创建第二个实例，第二份审批照走。绕行：`approve-callback-check` 的 in_review 闸门拒第二次落账（outbox 重试/死信兜底）。

**G3 · 审批链条件吃提交人自报 payload（C4）。** step.when 的 env 只有 `{payload}`，引擎明明拿了 resourceId 却不读资源行——金额条件可被伪造 payload 绕行（大额链躲成小额链）。绕行：走查按真值；根治是 when 能读受控的 resource 行快照。

**G4 · 回调不带 decidedBy/decidedAt（C4）。** 回调 input `{instanceId, resourceId, payload, decision, comment}` 里没有「谁批的」——业务表盖不了真章，只能落 `approved_ref` 反查实例 steps。与 G1 同修。

**G5 · spec 无声明式「提交审批」动作（C4）。** 业务页按钮只能发命令（推业务状态）；审批发起要去收件箱**手填行 id**（不是单号！）+ payload JSON。两步不同源：只 submit 不发起 = 单据卡 in_review。绕行：详情抽屉放「行 id」提示；根治是 spec 级 approval.submit 动作或收件箱按单号查找。

**G6 · 数据包带不了 approvals.json（C4）。** `pack.data` 的 contributions 白名单（models/menus/commands/rules/machines/integrations/schedules/iam/system/theme/datasources/hooks + specs/seeds/tests）没有 approvals 键——起步包 apply 后闭环缺最后一环。绕行：apply 后手工补审批定义（README 写明）。

**G7 · orgIn 对无 org_id 列的表静默匹配空集（C1）。** own_org/own_org_subtree 按 `org_id IN (白名单)` 过滤——初版模型没建 org_id 列，主管打开列表**空页**，无校验无告警。修复即本案例现状：模型加 org_id 列 + 命令 compute `org == nil ? nil : org.id` 兜底盖章（DSL 测试无 org 根 → nil，服务端 → 真组织）。建议 check 校验「org 档授权 × 模型无 org_id 列」。

**G8 · 幂等键引用缺位不报错（C0）。** 初版 register 的 `idempotentBy: ["requestCode"]`——input 里没有这个键 → 所有调用共享 undefined 缓存键，**不同的单返回第一次登记的结果**（DSL 走查抓到）。同族：幂等键跨单撞值（两单同 reqId）重放前单结果——reqId 必须按次现算。建议 check 增加「幂等键可解析」断言。

**G9 · 规则 params 阈值可被请求体整体替换（C1）。** cmdPost `params = body.params ?? resolve(actor)`——调用方自报时参数表被**忽略而非合并**。实证：自报 `invoice_min_amount=999999` 让 2600 元无附件单越过 1000 门槛。与铁律 2「闸门参数请求体不可伪造」同族（fetch 闸门两键是服务端覆盖，其余 params 不是）。

**G10 · menus.json 菜单 permission 默认不生效（C1）。** 菜单过滤走 `rbacStore.can`，rbacStore 默认关闭（fail-open）→ 无 `modu.page.purchase-records.read` 的申请人照常看到并打开登记菜单；页面级仍被服务端拦（资源读 403 人话提示）。UX 级缺口，非越权。建议项目模式菜单过滤接 iamStore.can（与断言 #9/#10 口径接轨）。

**G11 · HTTP 数据通道 `filter=` 静默无操作（C0）。** `?filter=code=PR-2800` 里 `filter` 是保留不用的键 → **静默返回全表**（pm README 的 curl 示例即此写法，文档漂移）；正确语法是 `?code=eq.PR-2800`。建议：要么实现 filter= 要么报错，别静默全表（读的克制）。

**G12 · 行操作不按行状态过滤（C4）。** 已登记的单仍渲染「提交审批/撤回」，点击被服务端人话拒绝——rowActions 没有按行数据声明可见性的词表。

**G13 · DSL 内存库不模拟 decimal 字符串化（C0）。** 测试里 decimal 写 600 读 600（number），真 PG 读 "600.00"（string）；MBEL 混类型比较直接 EXPR_TYPE_ERROR、字符串比较是字典序（"850.00" > 900 为假）。**模板纪律：金额比较一律 `float()` 显式换边且带 nil 守卫**（`x != nil && float(x) > float(y)`）——测试与生产同构同绿。

**G14 · PageHeader 顶层键静默丢（C0）。** 初版 title/subTitle 写在元素顶层（不在 props 里）→ 渲染默认「标题」，validateSpec 0 错误。截图走查才发现。建议物料契约对「像 props 的顶层键」给提示。

**本案例顺手修掉的（案例配置层，不是平台）**：org_id 列缺失（G7）、幂等键对齐（G8）、iam 补 `modu.attachment.write`（Upload mode:server 需要，iam.json 热加载即时生效）、PageHeader props 归位（G14）、规则金额比较 float() 化（G13 纪律）。

## 5. 这个案例证明了什么、没证明什么

证明：**审批域在 C0/C1 原语上闭环成立**——顺序/条件/SLA 审批链、role/approver 两种审批人解析、成员判定（非 casbin）的审批权、回调命令落账、站内信、附件闸门、org 档三档数据范围（self/own_org_subtree/tenant 在同一项目里并存）、pack 全链、68 用例零时钟依赖。引擎侧的转交/加签/代理/撤回在端点上可用（走查用了 withdraw）。

没证明：浏览器端真实拖拽/多标签交互之外的重 UI（本域是纯台账形态，没有看板甘特）；SLA 超时的真实到点触发（24h 配置在场，`/health.schedulerLeader=true` 且 SLA 扫描定时器已装，等待一轮不在走查内）；跨应用与 outbox 外呼（零集成，见 leave/notify）；G1–G14 的平台侧修复（对照纪律：只登记不顺手修平台）。

## 6. 延伸阅读

- [business.md](business.md) —— 业务向说明：采购审批的流程走查、审批链白话版、权限与数据范围
- [modu-directory.md](modu-directory.md) —— `.modu` 目录逐文件拆解：approvals.json 逐字段讲透、一次「提交→审批→登记」的完整路径
- [pm 案例](../pm/README.md) —— 第一业务域对照（2026-11-17）：同原语集、password 档、C4 视图
