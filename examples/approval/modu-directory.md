# approval · `.modu` 目录逐文件拆解

技术向拆解：每个文件是什么、为什么这么写、踩过什么坑。业务口径见 [business.md](business.md)，缺口登记见 [README.md](README.md) 第 4 节。

## project.json / datasources.json

`auth: "org"`（组织档：五档数据范围全开）；features 只留 `dashboard/pages/datasources/system`；
`resources.include = ^modu_app\..*$`（资源白名单收窄到项目自有库）。数据源只有内建 pglite——本案例不接任何外部库。

## models.json（2 张表）

- **purchase_requests**：`code` 业务主键（唯一）、`amount` decimal(12,2)（钱不用浮点，shop 同款）、
  `invoice` file 列（落 attachment id）、`status` 六态枚举、`approved_ref`（审批实例 id 回填）、
  `owner_id`（self 档属主列）、**`org_id`**（own_org_subtree 按它过滤——初版漏了它，主管打开列表是空页，README G7）、
  `optimisticLock: true`（迁移自动加 version 列）。
- **purchase_records**：`request_code` FK → 申请单；`uq_record_request` 唯一索引（一单一登记）；
  `registered_amount` decimal(12,2)。

**故意没有 machines.json**：审批回调以提交人身份执行（README G1），machine transition 的 permission 会把
状态推进权错授给申请人本人。状态纪律由「每个状态一个写入口命令 + judge」承担。

## approvals.json（审批定义）

```json
{ "version": 1, "id": "purchase-approval", "title": "采购申请审批",
  "resource": "modu_app.purchase_requests",
  "submitPermission": "purchase.request.submit",
  "steps": [
    { "title": "采购主管审批", "role": "purchase_lead",
      "timeoutHours": 24, "timeoutAction": "escalate", "escalateTo": "u-admin" },
    { "title": "财务复核", "role": "finance_lead", "when": "payload.amount >= 1000" },
    { "title": "总经理批准", "approver": "u-admin", "when": "payload.amount >= 5000" }
  ],
  "onApprove": "purchase.approve-callback", "onReject": "purchase.reject-callback" }
```

要点：审批人三种形态里本链用到 role + approver 两种（orgId 形态见引擎）；步骤审批人**提交时冻结快照**
（组织/角色后续变化不改历史）；`when` 吃的是发起时提交的 payload（信任边界 README G3）；
`onApprove/onReject` 引用的命令必须存在（校验器查 commands 集合）。

## rules.json（7 个 judge）

结构全部同 pm：`resource + kind:"judge" + inputs + rules[{when, then:{allow,reason}}] + default:"auto"`。
inputs 声明什么，MBEL env 里才有什么（引用未声明根 = EXPR_REF_MISMATCH）。两处纪律：

1. **金额比较一律 `float()` + nil 守卫**：`input.registeredAmount != nil && entity.amount != nil && input.registeredAmount > float(entity.amount)`。
   没守卫的 `float(nil)` 在 check 的空 env 干跑里直接 EXPR_PROTOCOL_ERROR；没 float 的混类型比较运行时 EXPR_TYPE_ERROR（README G13）。
2. **阈值引用 params.*（守卫式）**：`params.invoice_min_amount != nil && ...`——缺参数不拦（shop 同款）。
   但运行时 params 的注入口径有缺口（README G9）。

## commands.json（7 条命令）

六插槽管道（beforeLoad 受控读 → compute 兜底 → validate 规则 → persist）+ 幂等键。逐条一句话：

| 命令 | 幂等键 | 一句话 |
|---|---|---|
| purchase.create | code | 建草稿；owner_id=`$actor`、org_id=compute 兜底 `$org.id`（DSL 测试无 org 根 → nil） |
| purchase.update | reqId（页面现算） | 只改草稿；可选字段 compute 回填当前值（直写 `$input.x` 会 STEP_REF_DANGLING） |
| purchase.submit | reqId（按次现算） | draft→in_review；**不按 code 幂等**（撤回后要能再提交） |
| purchase.approve-callback | instanceId | onApprove 回调；`by:{id: $input.resourceId}` 读行；落 status/approved_ref/意见；outbox 重试安全 |
| purchase.reject-callback | instanceId | onReject 回调；同构 |
| purchase.register | code | 登记（插记录行 + 申请单推 purchased **同一事务**）；初版误写 requestCode——幂等键缺位静默共享缓存键（README G8） |
| purchase.cancel | reqId | draft/in_review→cancelled；不联动审批实例（收件箱再撤一次） |

## iam.json（org 档）

3 组织（o-coy → o-proc 采购部 / o-fin 财务部）、4 角色、5 用户、28 条授权。三种数据范围并存：
`self`（专员，行上 owner_id）、`own_org_subtree`（主管，行上 org_id）、`tenant`（财务/超管）。
超管走 casbin `*` 通配（p obj == "*"）。审批通过/拒绝端点不查 casbin——查审批人快照成员。
附件上传要 `modu.attachment.write`（初版漏配，Upload 403；iam.json 惰性 mtime 热加载，改完即生效）。

## menus.json

组 + 三个 link：`/pages/purchase-list`、`/pages/purchase-records`、**`/approvals`**（平台审批收件箱页直链，
menuSchema 允许内部 `/xxx` 路径）。每个 link 带 `permission: {obj: "modu.page.<id>.read", act: "read"}`——
但菜单过滤默认 fail-open（README G10），权限真正的牙齿在数据/命令层。

## specs/（3 个页面，全部 C0 物料）

- **purchase-list**：PageHeader（title/subTitle 必须在 props 里——README G14）+ DataTable（tag/currency/date 渲染）
  + 行操作 编辑/提交审批/撤回（rowAction 按 key 分派用 `if + $expr` 惯用法）+ 新建/编辑 Drawer（DataForm + Upload mode:server，
  附件 id 从 `$state /upload/files/0/id` 进命令）+ 详情抽屉（Descriptions + 行 id 提示 + watch 重取关联登记）。
  写后重取全部 `refresh: true`（否则命中 30s 查询缓存——pm G8 同款）。
- **purchase-records**：财务登记页（表格 + 登记 Drawer → purchase.register）。
- home：脚手架默认页（未测）。

## seeds/ + tests/

seeds 按外键拓扑序（request 先、record 后），org_id 按属主组织预盖。tests/：rules 7（tier ①）·
commands 7（tier ④，setup 提供内存库行 + params + clock）· pages 2（providers + flows，行集断言是**深等于**，
setup 行必须带全列）· scenario 1（审批回调→登记→幂等重放→负例闭环，最终库态 + 审计逐行核对）。
68/68 全绿、零时钟依赖（clock 固定 2026-11-18）。

## pack/（数据包）

`pack.json`：`purchase-approval-starter@0.1.0`，minPlatform 0.1.5，25 个贡献文件。
**刻意不含 iam.json**（目标项目自己的组织/账号）与 **approvals.json**（包带不了——README G6，apply 后手工补）。
全链实测：validate → 干净目标 apply（写 25 + packs.lock.json sha256 + 审计 + .backup）→ 同内容重放跳过 →
手改冲突拒绝 → --force 先备份 → 目标工程 check + test 全绿。
