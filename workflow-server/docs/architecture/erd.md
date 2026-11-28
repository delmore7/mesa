# 数据模型（ERD）

状态：P0 草案（2026-10-25）
范围：`workflow-server` 运行期与设计期元数据
引擎：PostgreSQL 16+

## 设计原则

1. **租户隔离**：所有业务表带 `tenant_id`，唯一键与索引以 `tenant_id` 开头；跨租户访问统一返回 404。
2. **主键**：统一 `uuid`（建议 UUIDv7，按时间有序，降低 B 树碎片）。
3. **时间**：统一 `timestamptz`，服务端 UTC 写入。
4. **契约即数据**：定义、表单、表达式上下文以 JSONB 存储，写入前按 `contracts/schemas/*` 校验并计算 SHA-256 checksum。
5. **版本不可变**：定义版本、表单版本发布后不可修改；实例固定引用具体版本 ID。
6. **事件与投影分离**：`workflow_instance_events` 是时间线事实；`workflow_tasks`、`workflow_cc_recipients` 是收件箱投影，可重建。
7. **审批记录只追加**：`workflow_approvals` 不更新、不删除；撤回同意也追加一条记录。
8. **异步可靠**：通知、Webhook、超时任务走 `workflow_outbox` + `FOR UPDATE SKIP LOCKED`，不引入 Redis。
9. **幂等与并发**：启动/动作支持 `Idempotency-Key`；实例、草稿使用 `revision` 做乐观锁，冲突返回 409。

## 分组 1：租户、身份与授权

```mermaid
erDiagram
  workflow_tenants ||--o{ workflow_users : contains
  workflow_tenants ||--o{ workflow_roles : contains
  workflow_tenants ||--o{ workflow_org_units : contains
  workflow_users ||--o{ workflow_user_roles : has
  workflow_roles ||--o{ workflow_user_roles : grants
  workflow_org_units ||--o{ workflow_user_org_units : groups
  workflow_users ||--o{ workflow_user_org_units : belongs
  workflow_roles ||--o{ workflow_role_permissions : bundles
  workflow_permissions ||--o{ workflow_role_permissions : catalog
  workflow_tenants ||--o{ workflow_resource_acl : scopes
  workflow_tenants ||--o{ workflow_field_policies : scopes
  workflow_identity_providers ||--o{ workflow_provider_cache : caches
  workflow_identity_providers ||--o{ workflow_provider_mappings : maps
```

| 表 | 关键列 | 约束 / 说明 |
| --- | --- | --- |
| `workflow_tenants` | `id`, `code`, `name`, `status` | `code` 全局唯一；`status`: `active`, `suspended` |
| `workflow_users` | `id`, `tenant_id`, `provider_id`, `external_id`, `name`, `email`, `mobile`, `status`, `attributes jsonb`, `synced_at` | 唯一 `(tenant_id, provider_id, external_id)`；`email` 租户内唯一（可空） |
| `workflow_org_units` | `id`, `tenant_id`, `parent_id`, `code`, `name`, `path`, `depth`, `sort` | 唯一 `(tenant_id, code)`；`path` 为物化路径（如 `/root/sales/cn`），用于子树查询 |
| `workflow_user_org_units` | `tenant_id`, `user_id`, `org_unit_id`, `is_primary` | 主键 `(tenant_id, user_id, org_unit_id)`；每用户至多一个主部门（部分唯一索引） |
| `workflow_roles` | `id`, `tenant_id`, `code`, `name`, `kind`, `is_builtin`, `description` | `kind`: `system` / `business`；业务角色只用于审批人解析，不授予 API 权限 |
| `workflow_user_roles` | `tenant_id`, `user_id`, `role_id`, `source`, `valid_from`, `valid_to` | `source`: `provider` / `manual`；主键含 `role_id` |
| `workflow_permissions` | `code`, `resource`, `action`, `description`, `is_builtin` | 全局目录（非租户表）；`code` 如 `workflow.definition.publish` |
| `workflow_role_permissions` | `tenant_id`, `role_id`, `permission_code`, `data_scope`, `scope_config jsonb` | 主键 `(tenant_id, role_id, permission_code)`；`data_scope`: `self`, `own_org`, `own_org_subtree`, `tenant`, `custom` |
| `workflow_resource_acl` | `id`, `tenant_id`, `resource_type`, `resource_id`, `subject_type`, `subject_id`, `permission`, `effect`, `expires_at` | `subject_type`: `user` / `role` / `org_unit` / `tenant`；`effect`: `allow` / `deny`，`deny` 优先 |
| `workflow_field_policies` | `id`, `tenant_id`, `resource_type`, `resource_id`, `field_path`, `subject_type`, `subject_id`, `access`, `effect` | `access`: `read` / `write` / `hidden`；`resource_id` 为空表示租户级默认 |
| `workflow_identity_providers` | `id`, `tenant_id`, `name`, `type`, `config jsonb`, `status`, `last_checked_at`, `last_error` | `type`: `local` / `http` / `hybrid`；`config` 中密钥加密存储，API 永不回显 |
| `workflow_provider_cache` | `id`, `tenant_id`, `provider_id`, `kind`, `external_id`, `payload jsonb`, `fetched_at`, `expires_at` | 唯一 `(tenant_id, provider_id, kind, external_id)`；过期即失效，不参与授权判定 |
| `workflow_provider_mappings` | `id`, `tenant_id`, `provider_id`, `kind`, `local_id`, `external_id`, `metadata jsonb` | 唯一 `(tenant_id, provider_id, kind, local_id)`；用于异构目录双向映射 |

## 分组 2：定义、表单与字典

```mermaid
erDiagram
  workflow_definitions ||--o{ workflow_definition_versions : versions
  workflow_forms ||--o{ workflow_form_versions : versions
  workflow_definition_versions }o--|| workflow_form_versions : pins
  workflow_dictionaries ||--o{ workflow_dictionary_items : contains
```

| 表 | 关键列 | 约束 / 说明 |
| --- | --- | --- |
| `workflow_definitions` | `id`, `tenant_id`, `key`, `name`, `category`, `icon`, `status`, `current_version_id`, `created_by`, `updated_by` | 唯一 `(tenant_id, key)`；`status`: `draft` / `published` / `deprecated` / `archived` |
| `workflow_definition_versions` | `id`, `tenant_id`, `definition_id`, `version`, `schema_version`, `status`, `definition jsonb`, `form_version_id`, `checksum`, `expression_checksum`, `validation jsonb`, `published_at`, `published_by` | 唯一 `(tenant_id, definition_id, version)`；发布后 `definition` 不可更新；`form_version_id` 在发布时解析并固定 |
| `workflow_forms` | `id`, `tenant_id`, `key`, `name`, `status`, `current_version_id` | 唯一 `(tenant_id, key)` |
| `workflow_form_versions` | `id`, `tenant_id`, `form_id`, `version`, `schema_version`, `form jsonb`, `checksum`, `status`, `published_at`, `published_by` | 唯一 `(tenant_id, form_id, version)`；发布后不可变 |
| `workflow_dictionaries` | `id`, `tenant_id`, `code`, `name`, `description`, `enabled` | 唯一 `(tenant_id, code)` |
| `workflow_dictionary_items` | `id`, `tenant_id`, `dictionary_id`, `value`, `label`, `sort`, `enabled`, `parent_value` | 唯一 `(tenant_id, dictionary_id, value)`；`parent_value` 支持级联字典 |

定义版本中的 `form` 是 `{ key, version }` 引用，而不是内联表单；这样表单可独立发布、复用与回滚。实例启动时固定 `definition_version_id` 与 `form_version_id`，后续发布新版本不影响在途实例。

## 分组 3：运行期实例、任务与时间线

```mermaid
erDiagram
  workflow_instances ||--o{ workflow_tasks : projects
  workflow_instances ||--o{ workflow_instance_branches : forks
  workflow_instance_branches ||--o{ workflow_tasks : owns
  workflow_instances ||--o{ workflow_approvals : records
  workflow_instances ||--o{ workflow_cc_recipients : notifies
  workflow_instances ||--o{ workflow_instance_events : emits
  workflow_instances ||--o{ workflow_comments : collects
  workflow_instances ||--o{ workflow_attachments : stores
  workflow_instances ||--o{ workflow_timers : schedules
  workflow_tasks ||--o{ workflow_approvals : fulfills
  workflow_tasks ||--o{ workflow_timers : owns
  workflow_definition_versions ||--o{ workflow_instances : executes
  workflow_form_versions ||--o{ workflow_instances : renders
```

| 表 | 关键列 | 约束 / 说明 |
| --- | --- | --- |
| `workflow_instances` | `id`, `tenant_id`, `definition_id`, `definition_version_id`, `form_version_id`, `definition_key`, `business_key`, `title`, `summary`, `status`, `current_node_id`, `initiator_id`, `initiator_snapshot jsonb`, `data jsonb`, `context jsonb`, `attempt`, `revision`, `started_at`, `finished_at`, `due_at` | `status`: `running` / `completed` / `rejected` / `withdrawn` / `cancelled` / `failed`；唯一 `(tenant_id, business_key) WHERE business_key IS NOT NULL`；`revision` 乐观锁 |
| `workflow_instance_branches` | `id`, `tenant_id`, `instance_id`, `fork_node_id`, `join_node_id`, `branch_node_id`, `parent_branch_id`, `current_node_id`, `status`, `attempt`, `created_at`, `updated_at` | `status`: `active` / `arrived` / `completed` / `cancelled`；唯一 `(tenant_id, instance_id, fork_node_id, attempt, branch_node_id)` |
| `workflow_tasks` | `id`, `tenant_id`, `instance_id`, `branch_id`, `node_id`, `attempt`, `task_type`, `status`, `assignee_id`, `assignee_role`, `mode`, `sequence_index`, `assignment jsonb`, `decision`, `opinion`, `data_patch jsonb`, `supersedes_task_id`, `activated_at`, `due_at`, `completed_at`, `completed_by` | `task_type`: `approve` / `cc` / `action`；`status`: `pending` / `completed` / `cancelled` / `skipped` / `expired`；待办唯一性见下方不变量 |
| `workflow_approvals` | `id`, `tenant_id`, `instance_id`, `node_id`, `task_id`, `attempt`, `actor_id`, `decision`, `target_node_id`, `opinion`, `data_patch jsonb`, `created_at` | 只追加；`decision`: `approve` / `reject` / `withdraw-approval`；`target_node_id` 仅驳回时有值 |
| `workflow_cc_recipients` | `id`, `tenant_id`, `instance_id`, `node_id`, `user_id`, `status`, `created_at`, `read_at` | 唯一 `(tenant_id, instance_id, node_id, user_id)`；`status`: `unread` / `read` |
| `workflow_instance_events` | `id`, `tenant_id`, `instance_id`, `sequence`, `type`, `node_id`, `task_id`, `actor_id`, `actor_type`, `payload jsonb`, `request_id`, `created_at` | 唯一 `(tenant_id, instance_id, sequence)`；实例行锁内分配 `sequence`；时间线与审计的事实来源 |
| `workflow_comments` | `id`, `tenant_id`, `instance_id`, `node_id`, `task_id`, `author_id`, `content`, `mentions uuid[]`, `created_at`, `deleted_at` | 软删除；评论不改变流程状态 |
| `workflow_attachments` | `id`, `tenant_id`, `instance_id`, `field_id`, `file_name`, `mime_type`, `size_bytes`, `checksum`, `storage_key`, `storage_kind`, `uploaded_by`, `created_at` | 仅元数据；二进制走存储适配器（`local` 文件系统 / `s3` 兼容存储如 Silo）。`storage_kind` 记录对象实际所在驱动，切换驱动后旧对象仍可读 |
| `workflow_timers` | `id`, `tenant_id`, `instance_id`, `node_id`, `task_id`, `kind`, `fire_at`, `status`, `attempts`, `payload jsonb`, `last_error`, `fired_at` | `kind`: `remind` / `escalate` / `timeout` / `retry`；`status`: `pending` / `processing` / `fired` / `cancelled` / `failed`；部分唯一 `(tenant_id, task_id, kind) WHERE status='pending'` |

### 任务投影不变量

- **any**：每个审批人一条 `pending` 任务；首个同意后，节点满足，其余任务置 `cancelled`。
- **all**：每个审批人一条 `pending` 任务；全部 `completed` 才推进节点。
- **sequence**：同一节点同一 `attempt` 至多一条 `pending` 审批任务；部分唯一索引：
  `UNIQUE (tenant_id, instance_id, node_id, attempt) WHERE status='pending' AND mode='sequence'`。
- **parallel / join**：`parallel` 为每个出线创建一条 branch；`join(all)` 等所有 branch `arrived`，`join(any)` 首个到达后取消其余 branch 及其 pending 任务；join 完成后恢复单路径。嵌套 parallel 已支持（`parent_branch_id`，migration 005）。
- **transfer**：新建一条任务并 `supersedes_task_id` 指向旧任务，旧任务置 `cancelled`；保留完整轨迹。
- **add-signatory / remove-signatory**：插入或取消对应任务，`sequence_index` 重排但不改历史审批记录。
- **回退 / 重开**：`attempt + 1`，旧 `pending` 任务全部 `cancelled`，从目标节点重新投影。
- **审批人快照**：`assignment jsonb` 记录解析来源（`role` / `field` / `org` / `user`）、解析时间与 Provider 版本；待办任务不随目录变更重新解析。

## 分组 4：平台能力（异步、幂等、审计、通知）

```mermaid
erDiagram
  workflow_tenants ||--o{ workflow_outbox : emits
  workflow_tenants ||--o{ workflow_idempotency_keys : remembers
  workflow_tenants ||--o{ workflow_audit_events : audits
  workflow_notification_channels ||--o{ workflow_notifications : delivers
  workflow_tenants ||--o{ workflow_settings : configures
```

| 表 | 关键列 | 约束 / 说明 |
| --- | --- | --- |
| `workflow_outbox` | `id`, `tenant_id`, `aggregate_type`, `aggregate_id`, `event_type`, `payload jsonb`, `status`, `attempts`, `available_at`, `locked_by`, `locked_at`, `sent_at`, `last_error` | `status`: `pending` / `processing` / `sent` / `failed`；索引 `(status, available_at)`；worker 使用 `FOR UPDATE SKIP LOCKED` |
| `workflow_idempotency_keys` | `id`, `tenant_id`, `key`, `method`, `path`, `request_hash`, `status_code`, `response_body jsonb`, `resource_id`, `created_at`, `expires_at` | 唯一 `(tenant_id, key)`；同 key 不同请求体返回 409 |
| `workflow_audit_events` | `id`, `tenant_id`, `actor_id`, `actor_type`, `impersonator_id`, `action`, `resource_type`, `resource_id`, `outcome`, `before jsonb`, `after jsonb`, `ip`, `user_agent`, `request_id`, `created_at` | 只追加；管理动作与实例动作都写；按 `(tenant_id, created_at)` 分区可选 |
| `workflow_notification_channels` | `id`, `tenant_id`, `type`, `name`, `config jsonb`, `enabled` | `type`: `inapp` / `email` / `webhook` / `feishu` / `wecom` / `dingtalk` |
| `workflow_notifications` | `id`, `tenant_id`, `channel_id`, `recipient_id`, `template_code`, `payload jsonb`, `status`, `sent_at`, `read_at`, `error` | `status`: `pending` / `sent` / `failed` / `read` |
| `workflow_settings` | `tenant_id`, `key`, `value jsonb`, `updated_by`, `updated_at` | 主键 `(tenant_id, key)`；租户级开关与限额 |

## 关键索引（热路径）

| 查询 | 索引 |
| --- | --- |
| 我的待办 | `workflow_tasks (tenant_id, assignee_id, status, created_at DESC) WHERE status='pending'` |
| 我的已办 | `workflow_approvals (tenant_id, actor_id, created_at DESC)` |
| 我的抄送 | `workflow_cc_recipients (tenant_id, user_id, status, created_at DESC)` |
| 我发起的 | `workflow_instances (tenant_id, initiator_id, created_at DESC)` |
| 实例时间线 | `workflow_instance_events (tenant_id, instance_id, sequence)` |
| 实例待办 | `workflow_tasks (tenant_id, instance_id, status)` |
| 超时扫描 | `workflow_timers (status, fire_at) WHERE status='pending'` |
| Outbox 轮询 | `workflow_outbox (status, available_at) WHERE status IN ('pending','failed')` |
| 定义按 key | `workflow_definitions (tenant_id, key)` |
| 审计检索 | `workflow_audit_events (tenant_id, resource_type, resource_id, created_at DESC)` |

## 事务边界

1. **启动实例**：锁定义版本（只读）→ 校验表单 → 插入实例 → 插入事件 → 投影首个任务 → 插入 outbox；单事务提交。
2. **审批动作**：`SELECT ... FOR UPDATE` 锁实例行 → 校验任务与租约 → 插入审批记录 → 更新任务 → 计算下一个节点 → 更新实例投影 → 插入事件/任务/outbox；单事务提交。
3. **定时器触发**：抢占 timer（`UPDATE ... WHERE status='pending' AND fire_at <= now()`）→ 执行幂等动作；失败按 backoff 重试并记录 `last_error`。
4. **Outbox 投递**：`FOR UPDATE SKIP LOCKED` 领取 → 发送 → 更新状态；至少一次投递，消费方以 `event_id` 幂等。

## 数据保留

- 实例、事件、审批、审计默认永久保留；租户可按策略归档到冷存储。
- 幂等键默认 24 小时；Provider 缓存按 TTL（默认 5 分钟）。
- 附件软删除；对象存储生命周期由部署方配置。
- 审计与审批记录禁止物理删除；租户注销走合规导出后整体归档。

## 与旧系统映射（仅对拍参考）

旧 `wf_*` 表与 `/wf` API 不迁移、不双写。映射只用于理解语义：

| 旧概念 | 新概念 |
| --- | --- |
| `runs` / `WorkflowRun` | `workflow_instances` + `workflow_instance_events` |
| `timeline` | `workflow_instance_events`（对外投影为 timeline） |
| 运行时即时解析审批人 | `workflow_tasks.assignment` 快照 |
| 内存 inbox 投影 | `workflow_tasks` / `workflow_cc_recipients` 持久化投影 |
| `_demo/reset` | 仅对拍适配器使用，生产不提供 |
