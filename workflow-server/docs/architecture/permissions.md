# 权限矩阵

状态：P0 草案（2026-10-25）
适用范围：`workflow-server` `/api/v1`、`admin-lite`、工作台嵌入
配套：`docs/architecture/erd.md`、`contracts/openapi.yaml`

## 1. 原则

1. **身份只来自 token**。任何接口都不接受请求体/查询参数里的 `actor`、`approver`、`userId` 作为身份；这些值只能用于“操作对象”，不能用于“我是谁”。
2. **认证与授权分离**。认证由 OIDC/JWT（或本地账号）完成；授权只读取 token 中的 `tenant_id`、`sub`、`roles`、`scopes`。
3. **系统角色与业务角色分离**。
   - **系统角色**决定“能否调用某个 API”（RBAC）。
   - **业务角色**只用于解析审批人（例如 `manager`、`finance`），不授予任何 API 权限。
   - 唯一例外：定义里的 `initiators` 是业务条件，用于判断“谁可以发起这条流程”，不等同于 RBAC 授权。
4. **默认拒绝**。未显式授予的权限一律拒绝；资源级 `deny` 覆盖 `allow`。
5. **租户隔离**。token 的 `tenant_id` 必须等于资源所属租户；不匹配一律返回 404，避免泄露资源存在性。
6. **动作权限绑定任务**。审批动作的授权依据是“当前用户是否持有该节点该实例的 pending task”，不是“是否拥有某个业务角色”。
7. **字段权限服务端生效**。隐藏字段在序列化前移除，而不是前端隐藏；写字段必须同时满足节点字段权限与任务归属。
8. **权限判定不依赖 Provider 可用性**。Provider 故障时，已授权的操作继续；需要重新解析审批人的操作返回 503，而不是放行。

## 2. 主体模型

| 主体 | 来源 | 说明 |
| --- | --- | --- |
| `anonymous` | 无 token | 仅 `/healthz`、`/readyz`；其余 401 |
| `member` | 租户内任意已认证用户 | 内置最低权限：发起、查看自己参与的数据、处理自己的任务 |
| `designer` | 系统角色 | 创建/编辑定义与表单草稿 |
| `publisher` | 系统角色 | 发布、弃用、归档定义/表单版本 |
| `operator` | 系统角色 | 目录/字典运维、实例管理动作、Provider 测试 |
| `auditor` | 系统角色 | 只读审计、全租户实例只读 |
| `tenant_admin` | 系统角色 | 租户内全部管理权限；不可跨租户 |
| `platform_admin` | 平台角色 | 跨租户运维；必须携带 `X-Support-Tenant` 与 `X-Support-Reason`，全程审计；不能读取租户业务表单字段 |
| `service` | 服务账号 | 与用户相同的 RBAC；`sub` 为服务账号 ID；禁止交互式登录 |

内置系统角色不可删除；`tenant_admin` 可以新增自定义系统角色并组合权限，但不能扩大 `platform_admin` 的范围。

## 3. 权限目录

命名规则：`workflow.<资源>.<动作>`。权限只描述“能做什么”，数据范围由 `data_scope` 与资源 ACL 决定。

| 权限码 | 说明 |
| --- | --- |
| `workflow.definition.read` | 查看已发布定义 |
| `workflow.definition.write` | 创建定义/版本，编辑自己的草稿 |
| `workflow.definition.publish` | 发布、弃用、归档定义版本 |
| `workflow.form.read` | 查看已发布表单 |
| `workflow.form.write` | 创建表单/版本，编辑自己的草稿 |
| `workflow.form.publish` | 发布、归档表单版本 |
| `workflow.dictionary.read` | 查看字典与字典项 |
| `workflow.dictionary.write` | 新增/修改/删除字典与字典项 |
| `workflow.directory.read` | 查看用户、角色、组织单位（受数据范围与字段策略限制） |
| `workflow.directory.write` | 维护用户、角色、组织单位与成员关系 |
| `workflow.provider.read` | 查看 Provider 配置（密钥永远脱敏） |
| `workflow.provider.write` | 修改 Provider 配置 |
| `workflow.provider.test` | 触发 Provider 连通性测试 |
| `workflow.instance.start` | 发起流程（仍需满足定义的 `initiators`） |
| `workflow.instance.read.self` | 查看自己参与（发起/审批/抄送/评论）的实例 |
| `workflow.instance.read.all` | 查看租户内全部实例（受数据范围限制） |
| `workflow.instance.action` | 处理自己持有的 pending task |
| `workflow.instance.comment` | 对自己可见的实例发表评论 |
| `workflow.instance.urge` | 催办自己参与的实例（限流） |
| `workflow.instance.admin` | 管理动作：终止、重试、强制转交、批量运维 |
| `workflow.task.read.self` | 查看自己的待办/已办任务 |
| `workflow.task.read.all` | 查看租户内全部任务 |
| `workflow.workbench.read` | 查看自己的工作台统计 |
| `workflow.audit.read` | 查询审计事件 |
| `workflow.audit.sensitive.read` | 查看被系统字段策略标记为敏感的字段（PII） |
| `workflow.expression.validate` | 调用表达式校验接口 |
| `workflow.expression.evaluate` | 调用表达式求值接口（受预算限制） |
| `workflow.tenant.settings.read` / `.write` | 租户设置、限额、策略 |

## 4. 内置角色授权

| 权限 | member | designer | publisher | operator | auditor | tenant_admin |
| --- | --- | --- | --- | --- | --- | --- |
| definition.read | 已发布 | 全部 | 全部 | 全部 | 全部 | 全部 |
| definition.write | - | 是 | - | - | - | 是 |
| definition.publish | - | - | 是 | - | - | 是 |
| form.read / write / publish | 读已发布 | 读+写 | 读+发布 | 读 | 读 | 是 |
| dictionary.read | 是 | 是 | 是 | 是 | 是 | 是 |
| dictionary.write | - | - | - | 是 | - | 是 |
| directory.read | 是 | 是 | 是 | 是 | 是 | 是 |
| directory.write | - | - | - | 是 | - | 是 |
| provider.read | - | - | - | 是 | 是 | 是 |
| provider.write / test | - | - | - | 是 | - | 是 |
| instance.start | 是 | 是 | 是 | 是 | - | 是 |
| instance.read.self | 是 | 是 | 是 | 是 | 是 | 是 |
| instance.read.all | - | - | - | 是 | 是 | 是 |
| instance.action | 是 | 是 | 是 | 是 | - | 是 |
| instance.comment / urge | 是 | 是 | 是 | 是 | - | 是 |
| instance.admin | - | - | - | 是 | - | 是 |
| task.read.self | 是 | - | - | 是 | - | 是 |
| task.read.all | - | - | - | 是 | 是 | 是 |
| workbench.read | 是 | 是 | 是 | 是 | 是 | 是 |
| audit.read | - | - | - | - | 是 | 是 |
| audit.sensitive.read | - | - | - | - | 可配置 | 是 |
| expression.validate | - | 是 | 是 | - | - | 是 |
| expression.evaluate | 是 | 是 | 是 | 是 | - | 是 |
| tenant.settings.read / write | - | - | - | 读 | 读 | 是 |

`platform_admin` 不进入上表：它只能通过 support 通道访问，且不自动获得业务字段读取权。

## 5. 端点权限矩阵

“资源范围”列描述数据范围；未列出的端点默认要求已认证 + 租户匹配。

### 5.1 身份与目录

| 端点 | 权限 | 资源范围 / 说明 |
| --- | --- | --- |
| `GET /v1/me` | 已认证 | 只返回 token 对应的身份 |
| `GET /v1/me/permissions` | 已认证 | 返回权限码与数据范围，供 UI 隐藏入口 |
| `GET /v1/directory/users` | `directory.read` | `self` / `own_org` / `own_org_subtree` / `tenant` |
| `GET /v1/directory/users/{id}` | `directory.read` | 同上；邮箱/手机号受字段策略限制 |
| `GET /v1/directory/roles` | `directory.read` | 返回系统角色与业务角色，标注 `kind` |
| `GET /v1/directory/org-units` | `directory.read` | 按数据范围裁剪组织树 |
| `GET /v1/directory/org-units/tree` | `directory.read` | 嵌套组织树；HTTP provider 可用 `orgUnitTree` |

### 5.2 定义、表单、字典

| 端点 | 权限 | 资源范围 / 说明 |
| --- | --- | --- |
| `GET /v1/definitions` | `definition.read` | member 仅见已发布且未归档；designer 见草稿 |
| `POST /v1/definitions` | `definition.write` | 创建者成为草稿 owner |
| `GET /v1/definitions/{key}` | `definition.read` | 草稿仅 owner / publisher / admin |
| `GET /v1/definitions/{key}/versions` | `definition.read` | 同上 |
| `POST /v1/definitions/{key}/versions` | `definition.write` | 基于已发布版本派生草稿 |
| `PUT /v1/definitions/{key}/versions/{v}` | `definition.write` | owner 或 `tenant_admin`；需 `If-Match` |
| `DELETE .../versions/{v}` | `definition.write` | 仅草稿；需 `If-Match` |
| `POST .../versions/{v}/validate` | `definition.write` 或 `.publish` | 只读校验，不落库 |
| `POST .../versions/{v}/publish` | `definition.publish` | 发布前强制校验；可配置设计/发布分权 |
| `POST .../versions/{v}/deprecate` | `definition.publish` | 已发布版本 |
| `POST .../versions/{v}/archive` | `definition.publish` | 归档后不可再启动 |
| `GET /v1/forms/**` | `form.read` | 草稿规则同定义 |
| `POST/PUT/DELETE /v1/forms/**` | `form.write` | owner 或 `tenant_admin`；需 `If-Match` |
| `POST .../forms/.../publish`、`archive` | `form.publish` | 已发布表单被定义版本引用时不可删除 |
| `GET /v1/dictionaries/**` | `dictionary.read` | 仅启用项对 member 可见 |
| `POST/PUT/DELETE /v1/admin/dictionaries/**` | `dictionary.write` | 修改后按缓存 TTL 生效 |

### 5.3 Provider 与审计

| 端点 | 权限 | 说明 |
| --- | --- | --- |
| `GET /v1/admin/providers` | `provider.read` | 密钥字段永久脱敏；返回连通状态与最后错误 |
| `PUT /v1/admin/providers/{kind}` | `provider.write` | 修改即写审计；不返回密钥 |
| `POST /v1/admin/providers/{kind}/test` | `provider.test` | 限流；结果写审计 |
| `GET /v1/notifications` | `task.read` | 仅返回当前调用人的待办与未读抄送 |
| `GET /v1/admin/notification-channels` | `provider.read` | endpoint/header 按权限可见；测试结果写 lastError |
| `POST/PUT/DELETE /v1/admin/notification-channels` | `provider.write` | 修改配置 |
| `POST /v1/admin/notification-channels/{id}/test` | `provider.write` | 发送测试 payload |
| `POST /v1/attachments` | `attachment.write` | 仅能上传到自己可见且运行中的实例；20MB 上限；二进制写入 `ATTACHMENT_STORAGE` 指定驱动 |
| `GET /v1/attachments?instanceId=` | `attachment.read` + 实例可见性 | 按实例分页列出附件元数据（含上传人）；非参与人 404 |
| `GET /v1/attachments/{id}` | `attachment.read` + 实例可见性 | 返回原始文件；非实例参与人 404 |
| `GET /v1/attachments/{id}/meta` | `attachment.read` + 实例可见性 | 只返回元数据；非实例参与人 404 |
| `DELETE /v1/attachments/{id}` | `attachment.write` | 上传人可删自己的附件；他人附件需 `attachment` 租户范围且实例运行中；写 `attachment.delete` 审计 |
| `GET /v1/admin/audit-events` | `audit.read` | 追加写审计；支持 actor/resource/action/时间过滤 |
| `POST /v1/admin/audit-events/archive` | `audit.archive` | 移入归档表；写 `audit.archive` 事件 |
| `GET /v1/admin/outbox`、`GET /v1/admin/timers` | `provider.read` | 仅返回状态计数 |
| `POST /v1/admin/outbox/drain`、`POST /v1/admin/timers/drain` | `provider.write` | 手动处理一次；写审计由 worker 事件记录 |
| `GET /v1/admin/audit-events` | `audit.read` | 默认 30 天；超出需 `tenant.settings` 配置 |
| 审计中的敏感字段 | `audit.sensitive.read` | 无此权限时 PII 脱敏 |

### 5.4 实例与任务

| 端点 | 权限 | 资源范围 / 说明 |
| --- | --- | --- |
| `POST /v1/instances` | `instance.start` | 还需满足定义的 `initiators`；`Idempotency-Key` 可选 |
| `GET /v1/instances` | `instance.read.self` 或 `.read.all` | `view=mine/todo/done/cc` 只能查自己；admin 视图受数据范围 |
| `GET /v1/instances/{id}` | `instance.read.self` 或 `.read.all` | 参与者或 ACL 允许；否则 404 |
| `GET /v1/instances/{id}/form` | 同上 | 返回前按字段权限裁剪 |
| `GET /v1/instances/{id}/tasks` | 同上 | 隐藏非本人任务的意见与字段修改 |
| `GET /v1/instances/{id}/timeline` | 同上 | 时间线中的字段变更按字段权限裁剪 |
| `GET /v1/instances/{id}/cc` | 同上或抄送人 | 抄送人只能看到自己那条 |
| `POST /v1/instances/{id}/cc/read` | 抄送人本人 | 只能标记自己的抄送 |
| `POST /v1/instances/{id}/comments` | `instance.comment` | 参与者；评论写事件与审计 |
| `POST /v1/instances/{id}/actions/approve` | `instance.action` | 必须是当前节点 pending task 的 assignee |
| `POST .../actions/reject` | `instance.action` | 同上；`target` 必须在该节点允许的回退目标内 |
| `POST .../actions/transfer` | `instance.action` | 同上；节点必须启用 `transfer` |
| `POST .../actions/add-signatory` | `instance.action` | 同上；节点必须启用 `addSignatory` |
| `POST .../actions/remove-signatory` | `instance.action` | 同上；只能移除未行动的会签人 |
| `POST .../actions/withdraw-approval` | `instance.action` | 只能撤回自己在该节点的同意，且节点仍在等待 |
| `POST .../actions/withdraw` | `instance.action` | 仅发起人，且实例处于 `running` |
| `POST .../actions/cancel` | `instance.action` 或 `instance.admin` | 发起人可取消自己的运行中实例；admin 可强制终止 |
| `POST .../actions/urge` | `instance.urge` | 参与者；同一实例限流（默认 5 分钟一次） |
| `GET /v1/tasks` | `task.read.self` 或 `.read.all` | 待办/已办按 assignee 与审批记录投影 |
| `GET /v1/tasks/{id}` | 同上 | 非本人任务需 `.read.all` |
| `GET /v1/workbench/summary` | `workbench.read` | 只统计本人数据 |
| `POST /v1/expressions/validate` | `expression.validate` | 仅标准方言；不执行宿主代码 |
| `POST /v1/expressions/evaluate` | `expression.evaluate` | 强制预算；若读取实例数据需额外的实例读权限 |

### 5.5 健康检查

| 端点 | 权限 |
| --- | --- |
| `GET /healthz` | 公开（仅返回进程存活） |
| `GET /readyz` | 公开或仅内网（返回 DB/队列依赖状态，不返回敏感配置） |

## 6. 实例可见性与资源 ACL

实例的“参与者”定义为：

- 发起人；
- 当前与历史任务的处理人；
- 审批记录中的 actor；
- 抄送人；
- 曾发表评论的用户；
- 显式资源 ACL 授权的主体；
- 拥有 `instance.read.all` 且数据范围覆盖该实例的用户。

判定顺序：

```text
1. 租户不匹配                      -> 404
2. 缺少 instance.read.* 权限        -> 403
3. 资源 ACL deny（用户/角色/组织）  -> 404
4. 资源 ACL allow                   -> 允许
5. 参与者                           -> 允许
6. instance.read.all + 数据范围     -> 允许
7. 其他                             -> 404
```

读操作统一用 404 隐藏存在性；动作类操作在“能看到实例但不是当前处理人”时返回 `409 NOT_PENDING_APPROVER`，便于前端刷新待办，而不是误报 403。

## 7. 数据范围

| `data_scope` | 含义 | 典型角色 |
| --- | --- | --- |
| `self` | 仅本人发起/参与/被抄送的数据 | member |
| `own_org` | 本人主组织 | 部门主管 |
| `own_org_subtree` | 本人主组织及下级 | 总监/HRBP |
| `tenant` | 租户内全部 | auditor、tenant_admin、operator |
| `custom` | `scope_config.orgUnitIds` 显式列表 | 跨部门审计 |

数据范围只作用于**列表与检索**；单资源访问仍以参与者/ACL 为准，避免“有范围就能读任意实例”。

## 8. 字段级权限

### 8.1 来源与优先级

1. **系统字段策略** `workflow_field_policies`（最高优先级）：可对 PII 字段设置全局 `hidden` 或 `read`。
2. **定义节点字段权限** `fieldPermissions`：`read` / `edit` / `hidden`。
3. **任务归属**：只有当前 pending task 的 assignee 才能应用 `edit`。
4. **默认**：表单字段定义中未声明的字段按 `read`；提交时未知字段直接拒绝。

优先级：`系统 hidden` > `节点 hidden` > `系统 read` > `节点 edit` > `节点 read` > 默认 `read`。
写权限永远不能覆盖系统 `hidden`。

### 8.2 行为

- 读取：隐藏字段在 JSON 序列化前删除；不返回 `null` 占位。
- 写入：审批时 `data_patch` 只能包含该节点 `edit` 的字段；越权字段返回 400 `FIELD_NOT_EDITABLE`。
- 时间线与评论：涉及字段变更的 `content`/`payload` 同样按当前读者裁剪。
- 抄送人：默认只读，且受系统字段策略限制。
- 审计员：默认不因 `audit.read` 自动获得业务字段读取权；需要 `audit.sensitive.read` 才能看到 PII 明文。
- 前端：响应可带 `fieldAccess: { fieldId: "read" | "edit" | "hidden" }` 以渲染表单，但服务端必须独立执行同一规则。

### 8.3 示例

| 场景 | 字段 | 结果 |
| --- | --- | --- |
| 发起人填写报销单 | `amount` | `edit` |
| 主管审批 | `note` | `edit`（定义声明） |
| 主管审批 | `amount` | `read` |
| 财务审批 | `attachment` | `read` |
| 抄送人查看 | `reason` | `read` |
| 任意人查看 | 系统策略标记的手机号 | `hidden` |

## 9. 动作授权细节

### 9.1 审批同意

```text
require permission workflow.instance.action
require instance.status = running
require task = pending task(instance, node=current, assignee=principal)
require task.attempt = instance.attempt
if node.opinionRequired and opinion empty -> 400 OPINION_REQUIRED
if data_patch contains non-editable field   -> 400 FIELD_NOT_EDITABLE
apply -> record approval -> recompute node -> next task/event/outbox
```

### 9.2 驳回

- 未指定 `target`：按定义的默认语义终止实例（`rejected`），不再回退等待。
- 指定 `target`：必须是该节点 `rejectTargets` 允许的节点；回退后 `attempt + 1`，清空本轮任务与审批记录投影。
- 只有当前 pending task 的 assignee 可以驳回；`opinionRequired` 同样生效。

### 9.3 转交 / 加签 / 减签

- 必须由当前节点 pending task 的 assignee 发起；
- 节点 `operations` 必须显式开启对应操作；
- 转交不得转给发起人本人（防止自审），可由租户策略放宽；
- 减签只能移除尚未行动的会签人；
- 所有操作写 `workflow_instance_events` 与审计，不删除历史任务。

### 9.4 撤回 / 取消

| 动作 | 谁可以 | 状态要求 | 结果 |
| --- | --- | --- | --- |
| `withdraw` | 发起人 | `running` | `withdrawn`；不进入后续节点 |
| `cancel` | 发起人或 `instance.admin` | `running` | `cancelled`；admin 必须填写原因 |
| `withdraw-approval` | 该节点已同意的审批人 | 节点仍 `running` 且未推进 | 追加撤回记录，节点回到等待 |
| `urge` | 参与者 | `running` | 仅通知，不改变状态；限流 |

已完成实例不可撤回/取消；需要更正时使用新的“变更/销假”流程（契约 v1 暂不提供 modify，见边界文档）。

### 9.5 发起

```text
require permission workflow.instance.start
require tenant matches definition tenant
require definition version = published (or explicit draft-preview permission)
require principal matches definition.initiators (business condition)
validate form values against pinned form version
apply dedup policy (settings.dedup)
create instance + event + first task + outbox
```

`initiators` 的业务角色由目录 Provider 解析；解析结果快照到实例 `context`，后续目录变化不影响已启动实例。

## 10. 分权与高风险操作

| 策略 | 默认 | 说明 |
| --- | --- | --- |
| 设计/发布分权 | 关闭 | 开启后，同一用户不能既编辑草稿又发布该版本 |
| 自审限制 | 开启 | 审批人不得是发起人；`samePerson` 策略可配置 `skip` / `block` / `admin` |
| 强制双人复核 | 关闭 | 高金额节点可要求 `mode=all` 且至少两人 |
| Provider 密钥查看 | 禁止 | 只允许轮换，不允许回读 |
| 跨租户支持访问 | 禁止 | `platform_admin` 需显式 support 头与原因，按次审计 |
| 审计导出 | 限制 | 需 `audit.read` + `tenant.settings`，导出动作写审计 |

## 11. 错误语义

| HTTP | `code` 示例 | 场景 |
| --- | --- | --- |
| 401 | `UNAUTHENTICATED` | 无 token / token 过期 |
| 403 | `FORBIDDEN` | 有身份但缺少权限码 |
| 404 | `NOT_FOUND` | 资源不存在、跨租户、无权读取（隐藏存在性） |
| 409 | `NOT_PENDING_APPROVER` | 能看到实例，但不是当前节点处理人 |
| 409 | `INSTANCE_STATE_CONFLICT` | 实例已完成/已撤回，动作不适用 |
| 409 | `REVISION_CONFLICT` | `If-Match` / `revision` 冲突 |
| 409 | `IDEMPOTENCY_CONFLICT` | 同 `Idempotency-Key` 不同请求体 |
| 400 | `VALIDATION_ERROR` | 表单/契约校验失败 |
| 400 | `OPINION_REQUIRED` | 节点要求审批意见 |
| 400 | `FIELD_NOT_EDITABLE` | 写入了当前节点不可编辑的字段 |
| 429 | `RATE_LIMITED` | 催办/Provider 测试等限流 |
| 503 | `PROVIDER_UNAVAILABLE` | 需要重新解析审批人但 Provider 不可用 |

## 12. 审计要求

以下动作必须写 `workflow_audit_events`（除了实例事件）：

- 定义/表单的创建、修改、发布、弃用、归档；
- 字典、用户、角色、组织、成员关系的增删改；
- Provider 配置修改与测试；
- 资源 ACL 与字段策略变更；
- 实例管理动作（强制终止、重试、强制转交）；
- 审计日志查询与导出；
- 所有被拒绝的敏感操作（403/404 可按采样记录）。

审计字段至少包含：`actor_id`、`actor_type`、`tenant_id`、`action`、`resource_type/id`、`outcome`、`request_id`、`ip`、`user_agent`、`created_at`；修改类动作记录 `before`/`after`（脱敏）。

## 13. 嵌入与前端边界

- 工作台通过 Web Component 嵌入宿主；token 由宿主内存传入，禁止放在 URL/query。
- 前端只做“体验层”隐藏：菜单、按钮、字段可见性；服务端必须重复执行全部授权与字段裁剪。
- `GET /v1/me/permissions` 返回权限码 + 数据范围 + 字段策略摘要，前端据此渲染，但不得作为安全边界。
- iframe 兜底模式使用 `postMessage` 传递短期 token；token 必须限定 audience 与有效期。
