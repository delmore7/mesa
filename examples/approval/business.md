# approval · 业务向说明（采购审批）

本文讲业务：流程、规则的白话版、谁看得见什么。技术拆解见 [modu-directory.md](modu-directory.md)，案例总览与缺口登记见 [README.md](README.md)。

## 1. 业务定位

采购审批是最经典的「单据流转 + 多级审批」域：一张申请单从草稿走到「已登记」，中间的每一步都由
**审批引擎**（不是页面逻辑）推进。对标 NocoBase / 钉钉审批的已交付范围：提交、条件分支、会签（引擎支持，本案例用顺序链）、
转交/加签/代理（收件箱入口）、超时升级（SLA）、撤回、通知。工时/预算控制不在范围。

## 2. 一张单的生命周期

```
draft（草稿，可编辑/可撤回）
  │ purchase.submit（≥ invoice_min_amount 必须有报价/发票附件）
  ▼
in_review（审批中）──── 审批实例：主管 → (≥1000) 财务 → (≥5000) 总经理
  │ 引擎 onApprove 回调                    │ 引擎 onReject 回调
  ▼                                       ▼
approved（已通过）                       rejected（已拒绝，终态）
  │ purchase.register（财务，登记金额 ≤ 申请金额，一单一登记）
  ▼
purchased（已登记，终态）

cancelled（撤回，draft/in_review 均可；审批中撤回不联动实例——README G7 平台缺口之外的业务口径提示）
```

## 3. 规则白话版（全部是 MBEL judge，配 beforeLoad 受控读）

| 规则 | 人话 |
|---|---|
| create-check | 单号/标题必填、金额 > 0、单号不重复（查重靠受控读，不信前端「查过了」） |
| update-check | 只有草稿能编辑——提交后单据锁定，先撤回再改 |
| submit-check | 只有草稿能提交；金额达到参数 `invoice_min_amount` 的必须先传附件 |
| approve/reject-callback-check | 单据必须在「审批中」——重复回调/已终结单拒绝重复落账（引擎不去重的兜底，README G2） |
| register-check | 审批通过才能登记；登记金额 ≤ 申请金额；一单一登记 |
| cancel-check | 草稿/审批中可撤；已通过/已登记不撤 |

金额比较全部 `float()` 显式换边（nil 守卫）——MBEL 混类型比较直接报错、字符串比较是字典序（README G13 纪律）。

## 4. 审批链白话版（approvals.json）

1. **采购主管审批**（角色 `purchase_lead` 快照解析）：所有单都走；24 小时不处理升级给超管（SLA，扫描每分钟一次，只跑调度 leader 实例）。
2. **财务复核**（角色 `finance_lead`）：金额 ≥ 1000 才进这一步（条件分支）。
3. **总经理批准**（显式 userId u-admin）：金额 ≥ 5000 才进这一步。

通过/拒绝后的落账不是引擎内联写库，而是回调命令（`purchase.approve-callback` / `reject-callback`）：
落 `approved/rejected` 状态 + 实例 id + 意见。审批人真章在审批实例的 steps 快照里（README G1/G4 的信任边界）。

## 5. 谁看得见什么

| 谁 | 申请单 | 登记台账 | 说明 |
|---|---|---|---|
| 专员 | **只有自己的**（self：owner_id = 创建人盖章） | 看不到（数据 403） | 菜单照常可见——菜单过滤 fail-open 是平台缺口 README G10 |
| 主管 | **本部门及下级的**（own_org_subtree：按 org_id 列） | 看不到 | 组织树来自 iam.json；行上没有 org_id 列时这个范围会静默变空集（G7） |
| 财务 | 全部（tenant） | 全部 | 登记是他唯一的写入口 |
| 超管 | 全部 | 全部 | 兼总经理终审 |

审批权不在上表里：通过/拒绝查的是「操作者是否在当前步审批人快照里」，不是 casbin 码。
