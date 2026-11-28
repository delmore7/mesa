# 审批插件的分层与分发边界（决策 · 2026-11-28，L181）

> 回答一个问题：**"审批插件"是什么形态？** 结论先行：不是一种新插件类型，而是
> **平台内核 + `.modu/` spec + 可选脚本** 的组合；要跨项目分发走 pack 的**声明式贡献**，
> 复杂流程按 [workflow-binding.md](workflow-binding.md) 接外部引擎。本文把三个方向钉死，
> 防止将来长出第二套审批真相。

## 1. 为什么审批 DSL 不做成 `.modu/scripts` 插件

审批定义校验、实例状态机、投票/加签/超时、回调入 outbox——这些住在平台内核
（`packages/core/src/logic/approvals.ts` + `logicService`），因为它们需要 store / notify / outbox
这些内部服务，而 [SlotHandler 的可用面](project-extension-contract.md#C1.1) 刻意不给这些
（只有受控 `db?` 与白名单 `call`）。把审批引擎塞进脚本 = 把内核搬进用户代码，违反 T1/T3 分层
（[project-extension-contract.md §C5](project-extension-contract.md)）。

## 2. 三层分工（方向一）

| 层 | 放什么 | 载体 |
|---|---|---|
| **平台内核** | 审批定义校验、实例状态机、投票/加签/超时、回调入 outbox | `approvals.ts` + `logicService`（现状不动） |
| **项目配置** | 审批定义 `approvals.json`、回调命令、状态列模型、审批页 | `.modu/` spec（走校验→diff→应用） |
| **项目插件** | 审批人解析的定制逻辑（如按金额动态选链）、回调后的领域动作 | `.modu/scripts/` SlotHandler |

**审批流程插件 = 一份 spec（定义 + 命令 + 模型 + 页面）+ 可选脚本**，不是一个可分发代码包。
命令插槽引用审批相关插件与引用任何插件同规（启用清单、`PLUGIN_*` 错误码、权限声明）。

## 3. 要分发，走 pack 的声明式贡献（方向二）

pack v1 明确拒绝携带 `scripts/extensions` 贡献（`PACK_PLUGIN_UNSUPPORTED`，L162）——这条边界
**维持**，因为脚本是进程内代码，跨项目分发代码需要新的治理（来源/签名/审计），不属于 v1。

审批能力的可复用产物本来就是声明式的，全部可以进 pack 贡献：

- `approvals.json` 片段（审批定义）；
- 回调命令 spec（`onApprove`/`onReject` 指向的命令）；
- 模型状态列、审批页 spec、菜单项。

装包后 `packs.lock` + `modu check` 做交付态自检；审批定义引用的回调命令存在性校验已有
（`validateApprovalDef` 的 `commands` 参数）。**脚本类扩展不进 pack**：装包后需要脚本的，
用 `script_write` 通道按项目补（或将来 pack v2 显式支持 scripts 贡献——那是新的治理决策，
先登记为不做）。

## 4. 不变量（方向四：防两套真相）

1. **锁单判据保持在本地投影列**：`running` 期间拒绝改单走 `decide` 插槽（事务内、零网络）。
   **不为插件开口子**——`CALL_IN_TRANSACTION` 拒绝必须继续有效（workflow-binding §5 同一口径）。
2. **物料与命令名不内建 `approve/reject/待办` 语义**：已登记的零成本约束
   （relations-aggregation-forms-roadmap §1.3）；将来接外部引擎时不会出现两套并行真相。
3. **内置 DSL 与外部引擎共用同一形状**：一行投影状态列 + 一条回传命令。引擎接入时
   应用侧配置不变，只是状态来源从本地实例表换成引擎状态——外接形态走引擎 webhook（workflow-binding §5/§7），
   **内化形态（L182）引擎收编进仓后同一形状成立**，仅部署拓扑从跨主机变回环。
4. **审批人动态解析**这类纯代码逻辑进 `.modu/scripts/`（SlotHandler 返回步骤所需数据或经
   `patch` 回填），审批**决策本身**永远在引擎/内核里——插件算参数，不算结论。

## 5. 一句话

**声明式 spec 优先，代码插件兜底**：审批定义/命令/模型走 `.modu/` spec（可 pack 分发），
"审批人动态解析"这类纯代码逻辑才落到 `.modu/scripts/`；超出 DSL 能力的复杂流程按
workflow-binding 接外部引擎，不在插件里重造流程语义。

相关：[project-extension-contract.md](project-extension-contract.md)（扩展契约）·
[workflow-binding.md](workflow-binding.md)（外部引擎绑定）·
`packages/core/src/logic/approvals.ts`（DSL v1）。
