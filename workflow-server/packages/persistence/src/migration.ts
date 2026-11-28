import { sql, type Kysely, type Migration } from "kysely";
import type { Database } from "./schema";

const statements = [
  `create table if not exists workflow_tenants (
    id uuid primary key default gen_random_uuid(),
    code text not null unique,
    name text not null,
    status text not null default 'active' check (status in ('active','suspended')),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create table if not exists workflow_org_units (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    parent_id uuid references workflow_org_units(id) on delete set null,
    code text,
    name text not null,
    path text,
    depth integer not null default 0,
    sort integer not null default 0,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, code)
  )`,
  `create table if not exists workflow_users (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    provider_id text,
    external_id text,
    username text,
    name text not null,
    email text,
    mobile text,
    avatar_url text,
    status text not null default 'active' check (status in ('active','disabled')),
    attributes jsonb not null default '{}'::jsonb,
    synced_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, provider_id, external_id),
    unique (tenant_id, email)
  )`,
  `create table if not exists workflow_user_org_units (
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    user_id uuid not null references workflow_users(id) on delete cascade,
    org_unit_id uuid not null references workflow_org_units(id) on delete cascade,
    is_primary boolean not null default false,
    created_at timestamptz not null default now(),
    primary key (tenant_id, user_id, org_unit_id)
  )`,
  `create unique index if not exists workflow_user_org_units_primary_uidx
    on workflow_user_org_units (tenant_id, user_id) where is_primary`,
  `create index if not exists workflow_user_org_units_org_idx
    on workflow_user_org_units (tenant_id, org_unit_id)`,
  `create table if not exists workflow_roles (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    code text not null,
    name text not null,
    kind text not null check (kind in ('system','business')),
    is_builtin boolean not null default false,
    description text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, code)
  )`,
  `create table if not exists workflow_user_roles (
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    user_id uuid not null references workflow_users(id) on delete cascade,
    role_id uuid not null references workflow_roles(id) on delete cascade,
    source text not null default 'manual' check (source in ('provider','manual')),
    valid_from timestamptz,
    valid_to timestamptz,
    created_at timestamptz not null default now(),
    primary key (tenant_id, user_id, role_id)
  )`,
  `create index if not exists workflow_user_roles_role_idx
    on workflow_user_roles (tenant_id, role_id)`,
  `create table if not exists workflow_permissions (
    code text primary key,
    resource text not null,
    action text not null,
    description text,
    is_builtin boolean not null default true
  )`,
  `create table if not exists workflow_role_permissions (
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    role_id uuid not null references workflow_roles(id) on delete cascade,
    permission_code text not null references workflow_permissions(code) on delete cascade,
    data_scope text not null default 'self'
      check (data_scope in ('self','own_org','own_org_subtree','tenant','custom')),
    scope_config jsonb,
    created_at timestamptz not null default now(),
    primary key (tenant_id, role_id, permission_code)
  )`,
  `create table if not exists workflow_resource_acl (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    resource_type text not null,
    resource_id text not null,
    subject_type text not null check (subject_type in ('user','role','org_unit','tenant')),
    subject_id text not null,
    permission text not null,
    effect text not null default 'allow' check (effect in ('allow','deny')),
    expires_at timestamptz,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists workflow_resource_acl_resource_idx
    on workflow_resource_acl (tenant_id, resource_type, resource_id)`,
  `create table if not exists workflow_field_policies (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    resource_type text not null,
    resource_id text,
    field_path text not null,
    subject_type text not null check (subject_type in ('user','role','org_unit','tenant')),
    subject_id text not null,
    access text not null check (access in ('read','write','hidden')),
    effect text not null default 'allow' check (effect in ('allow','deny')),
    created_at timestamptz not null default now()
  )`,
  `create table if not exists workflow_identity_providers (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    name text not null,
    type text not null check (type in ('local','http','hybrid')),
    config jsonb not null default '{}'::jsonb,
    status text not null default 'active' check (status in ('active','disabled')),
    last_checked_at timestamptz,
    last_error text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create table if not exists workflow_provider_cache (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    provider_id uuid not null references workflow_identity_providers(id) on delete cascade,
    kind text not null,
    external_id text not null,
    payload jsonb not null,
    fetched_at timestamptz not null default now(),
    expires_at timestamptz not null,
    unique (tenant_id, provider_id, kind, external_id)
  )`,
  `create table if not exists workflow_provider_mappings (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    provider_id uuid not null references workflow_identity_providers(id) on delete cascade,
    kind text not null,
    local_id text not null,
    external_id text not null,
    metadata jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, provider_id, kind, local_id)
  )`,
  `create table if not exists workflow_forms (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    key text not null,
    name text not null,
    status text not null default 'draft'
      check (status in ('draft','validating','published','deprecated','archived')),
    current_version_id uuid,
    created_by uuid references workflow_users(id) on delete set null,
    updated_by uuid references workflow_users(id) on delete set null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, key)
  )`,
  `create table if not exists workflow_form_versions (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    form_id uuid not null references workflow_forms(id) on delete cascade,
    version text not null,
    schema_version text not null default '1.0',
    form jsonb not null,
    checksum text not null,
    status text not null default 'draft'
      check (status in ('draft','validating','published','deprecated','archived')),
    validation jsonb,
    changelog text,
    revision integer not null default 1,
    created_by uuid references workflow_users(id) on delete set null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    published_at timestamptz,
    published_by uuid references workflow_users(id) on delete set null,
    unique (tenant_id, form_id, version)
  )`,
  `create table if not exists workflow_definitions (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    key text not null,
    name text not null,
    category text,
    icon text,
    status text not null default 'draft'
      check (status in ('draft','validating','published','deprecated','archived')),
    current_version_id uuid,
    created_by uuid references workflow_users(id) on delete set null,
    updated_by uuid references workflow_users(id) on delete set null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, key)
  )`,
  `create table if not exists workflow_definition_versions (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    definition_id uuid not null references workflow_definitions(id) on delete cascade,
    version text not null,
    schema_version text not null default '1.0',
    status text not null default 'draft'
      check (status in ('draft','validating','published','deprecated','archived')),
    definition jsonb not null,
    form_version_id uuid references workflow_form_versions(id) on delete restrict,
    checksum text not null,
    expression_checksum text,
    validation jsonb,
    changelog text,
    revision integer not null default 1,
    created_by uuid references workflow_users(id) on delete set null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    published_at timestamptz,
    published_by uuid references workflow_users(id) on delete set null,
    unique (tenant_id, definition_id, version)
  )`,
  `create index if not exists workflow_definition_versions_lookup_idx
    on workflow_definition_versions (tenant_id, definition_id, status, published_at desc)`,
  `create table if not exists workflow_dictionaries (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    code text not null,
    name text not null,
    description text,
    kind text not null default 'local' check (kind in ('local','http')),
    provider_code text,
    enabled boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, code)
  )`,
  `create table if not exists workflow_dictionary_items (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    dictionary_id uuid not null references workflow_dictionaries(id) on delete cascade,
    key text not null,
    label text not null,
    value jsonb not null,
    parent_key text,
    sort integer not null default 0,
    enabled boolean not null default true,
    extra jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, dictionary_id, key)
  )`,
  `create table if not exists workflow_instances (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    definition_id uuid not null references workflow_definitions(id) on delete restrict,
    definition_version_id uuid not null references workflow_definition_versions(id) on delete restrict,
    form_version_id uuid not null references workflow_form_versions(id) on delete restrict,
    definition_key text not null,
    business_key text,
    title text not null,
    summary text,
    status text not null default 'running'
      check (status in ('running','completed','rejected','withdrawn','cancelled','failed')),
    current_node_id text,
    initiator_id uuid not null references workflow_users(id) on delete restrict,
    initiator_snapshot jsonb not null default '{}'::jsonb,
    data jsonb not null default '{}'::jsonb,
    context jsonb not null default '{}'::jsonb,
    attempt integer not null default 1,
    revision integer not null default 1,
    started_at timestamptz not null default now(),
    finished_at timestamptz,
    due_at timestamptz,
    updated_at timestamptz not null default now()
  )`,
  `create unique index if not exists workflow_instances_business_key_uidx
    on workflow_instances (tenant_id, definition_id, business_key)
    where business_key is not null and status = 'running'`,
  `create index if not exists workflow_instances_initiator_idx
    on workflow_instances (tenant_id, initiator_id, started_at desc)`,
  `create index if not exists workflow_instances_status_idx
    on workflow_instances (tenant_id, status, started_at desc)`,
  `create table if not exists workflow_tasks (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    instance_id uuid not null references workflow_instances(id) on delete cascade,
    node_id text not null,
    attempt integer not null default 1,
    task_type text not null default 'approve' check (task_type in ('approve','cc','action')),
    status text not null default 'pending'
      check (status in ('pending','approved','rejected','transferred','cancelled','skipped')),
    assignee_id uuid not null references workflow_users(id) on delete restrict,
    assignee_role text,
    mode text not null default 'any' check (mode in ('any','all','sequence')),
    sequence_index integer not null default 0,
    assignment jsonb not null default '{}'::jsonb,
    decision text,
    opinion text,
    data_patch jsonb,
    supersedes_task_id uuid references workflow_tasks(id) on delete set null,
    activated_at timestamptz,
    due_at timestamptz,
    completed_at timestamptz,
    completed_by uuid references workflow_users(id) on delete set null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create index if not exists workflow_tasks_assignee_pending_idx
    on workflow_tasks (tenant_id, assignee_id, status, created_at desc) where status = 'pending'`,
  `create index if not exists workflow_tasks_instance_idx
    on workflow_tasks (tenant_id, instance_id, status)`,
  `create unique index if not exists workflow_tasks_sequence_pending_uidx
    on workflow_tasks (tenant_id, instance_id, node_id, attempt)
    where status = 'pending' and mode = 'sequence'`,
  `create table if not exists workflow_approvals (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    instance_id uuid not null references workflow_instances(id) on delete cascade,
    node_id text not null,
    task_id uuid references workflow_tasks(id) on delete set null,
    attempt integer not null default 1,
    actor_id uuid not null references workflow_users(id) on delete restrict,
    decision text not null check (decision in ('approve','reject','withdraw-approval')),
    target_node_id text,
    opinion text,
    data_patch jsonb,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists workflow_approvals_actor_idx
    on workflow_approvals (tenant_id, actor_id, created_at desc)`,
  `create table if not exists workflow_cc_recipients (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    instance_id uuid not null references workflow_instances(id) on delete cascade,
    node_id text not null,
    user_id uuid not null references workflow_users(id) on delete cascade,
    status text not null default 'unread' check (status in ('unread','read')),
    created_at timestamptz not null default now(),
    read_at timestamptz,
    unique (tenant_id, instance_id, node_id, user_id)
  )`,
  `create index if not exists workflow_cc_recipients_user_idx
    on workflow_cc_recipients (tenant_id, user_id, status, created_at desc)`,
  `create table if not exists workflow_instance_events (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    instance_id uuid not null references workflow_instances(id) on delete cascade,
    sequence integer not null,
    type text not null,
    node_id text,
    task_id uuid references workflow_tasks(id) on delete set null,
    actor_id uuid references workflow_users(id) on delete set null,
    actor_type text not null default 'user' check (actor_type in ('user','system','provider')),
    payload jsonb not null default '{}'::jsonb,
    request_id text,
    created_at timestamptz not null default now(),
    unique (tenant_id, instance_id, sequence)
  )`,
  `create table if not exists workflow_comments (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    instance_id uuid not null references workflow_instances(id) on delete cascade,
    node_id text,
    task_id uuid references workflow_tasks(id) on delete set null,
    author_id uuid not null references workflow_users(id) on delete restrict,
    content text not null,
    mentions uuid[] not null default '{}',
    created_at timestamptz not null default now(),
    deleted_at timestamptz
  )`,
  `create table if not exists workflow_attachments (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    instance_id uuid not null references workflow_instances(id) on delete cascade,
    field_id text,
    file_name text not null,
    mime_type text not null,
    size_bytes bigint not null,
    checksum text not null,
    storage_key text not null,
    storage_kind text not null default 'local',
    uploaded_by uuid not null references workflow_users(id) on delete restrict,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists workflow_timers (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    instance_id uuid not null references workflow_instances(id) on delete cascade,
    node_id text not null,
    task_id uuid references workflow_tasks(id) on delete cascade,
    kind text not null check (kind in ('remind','escalate','timeout','retry')),
    fire_at timestamptz not null,
    status text not null default 'pending'
      check (status in ('pending','fired','cancelled','failed')),
    attempts integer not null default 0,
    payload jsonb not null default '{}'::jsonb,
    last_error text,
    fired_at timestamptz,
    created_at timestamptz not null default now()
  )`,
  `create unique index if not exists workflow_timers_pending_uidx
    on workflow_timers (tenant_id, task_id, kind) where status = 'pending'`,
  `create index if not exists workflow_timers_due_idx
    on workflow_timers (status, fire_at) where status = 'pending'`,
  `create table if not exists workflow_outbox (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    aggregate_type text not null,
    aggregate_id uuid not null,
    event_type text not null,
    payload jsonb not null default '{}'::jsonb,
    status text not null default 'pending'
      check (status in ('pending','processing','sent','failed')),
    attempts integer not null default 0,
    available_at timestamptz not null default now(),
    locked_by text,
    locked_at timestamptz,
    sent_at timestamptz,
    last_error text,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists workflow_outbox_dispatch_idx
    on workflow_outbox (status, available_at) where status in ('pending','failed')`,
  `create table if not exists workflow_idempotency_keys (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    key text not null,
    method text not null,
    path text not null,
    request_hash text not null,
    status_code integer not null default 0,
    response_body jsonb,
    resource_id text,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    unique (tenant_id, key)
  )`,
  `create table if not exists workflow_audit_events (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    actor_id uuid references workflow_users(id) on delete set null,
    actor_type text not null default 'user' check (actor_type in ('user','system','provider')),
    impersonator_id uuid references workflow_users(id) on delete set null,
    action text not null,
    resource_type text not null,
    resource_id text not null,
    outcome text not null default 'success' check (outcome in ('success','failure')),
    before jsonb,
    after jsonb,
    ip text,
    user_agent text,
    request_id text,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists workflow_audit_events_resource_idx
    on workflow_audit_events (tenant_id, resource_type, resource_id, created_at desc)`,
  `create table if not exists workflow_notification_channels (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    type text not null check (type in ('inapp','email','webhook','feishu','wecom','dingtalk')),
    name text not null,
    config jsonb not null default '{}'::jsonb,
    enabled boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create table if not exists workflow_notifications (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    channel_id uuid references workflow_notification_channels(id) on delete set null,
    recipient_id uuid references workflow_users(id) on delete cascade,
    template_code text not null,
    payload jsonb not null default '{}'::jsonb,
    status text not null default 'pending'
      check (status in ('pending','sent','failed','read')),
    sent_at timestamptz,
    read_at timestamptz,
    error text,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists workflow_settings (
    tenant_id uuid not null references workflow_tenants(id) on delete cascade,
    key text not null,
    value jsonb not null,
    updated_by uuid references workflow_users(id) on delete set null,
    updated_at timestamptz not null default now(),
    primary key (tenant_id, key)
  )`,
];

export const initialMigration: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    for (const statement of statements) {
      await sql.raw(statement).execute(db);
    }
  },
  async down(db: Kysely<unknown>): Promise<void> {
    const tables = [
      "workflow_settings",
      "workflow_notifications",
      "workflow_notification_channels",
      "workflow_audit_events",
      "workflow_idempotency_keys",
      "workflow_outbox",
      "workflow_timers",
      "workflow_attachments",
      "workflow_comments",
      "workflow_instance_events",
      "workflow_cc_recipients",
      "workflow_approvals",
      "workflow_tasks",
      "workflow_instances",
      "workflow_dictionary_items",
      "workflow_dictionaries",
      "workflow_definition_versions",
      "workflow_definitions",
      "workflow_form_versions",
      "workflow_forms",
      "workflow_provider_mappings",
      "workflow_provider_cache",
      "workflow_identity_providers",
      "workflow_field_policies",
      "workflow_resource_acl",
      "workflow_role_permissions",
      "workflow_permissions",
      "workflow_user_roles",
      "workflow_roles",
      "workflow_user_org_units",
      "workflow_users",
      "workflow_org_units",
      "workflow_tenants",
    ];
    for (const table of tables) {
      await sql.raw(`drop table if exists ${table} cascade`).execute(db);
    }
  },
};

const timerProcessingMigration: Migration = {
  async up(db) {
    await sql`alter table workflow_timers drop constraint if exists workflow_timers_status_check`.execute(db);
    await sql`alter table workflow_timers add constraint workflow_timers_status_check
      check (status in ('pending','processing','fired','cancelled','failed'))`.execute(db);
  },
  async down(db) {
    await sql`alter table workflow_timers drop constraint if exists workflow_timers_status_check`.execute(db);
    await sql`alter table workflow_timers add constraint workflow_timers_status_check
      check (status in ('pending','fired','cancelled','failed'))`.execute(db);
  },
};

const parallelJoinMigration: Migration = {
  async up(db) {
    await sql`create table if not exists workflow_instance_branches (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references workflow_tenants(id) on delete cascade,
      instance_id uuid not null references workflow_instances(id) on delete cascade,
      fork_node_id text not null,
      join_node_id text not null,
      branch_node_id text not null,
      current_node_id text not null,
      status text not null default 'active'
        check (status in ('active','arrived','completed','cancelled')),
      attempt integer not null default 1,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, instance_id, fork_node_id, attempt, branch_node_id)
    )`.execute(db);
    await sql`create index if not exists workflow_instance_branches_instance_idx
      on workflow_instance_branches (tenant_id, instance_id, status)`.execute(db);
    await sql`alter table workflow_tasks
      add column if not exists branch_id uuid references workflow_instance_branches(id) on delete set null`.execute(db);
    await sql`create index if not exists workflow_tasks_branch_idx
      on workflow_tasks (tenant_id, branch_id, status)`.execute(db);
  },
  async down(db) {
    await sql`alter table workflow_tasks drop column if exists branch_id`.execute(db);
    await sql`drop table if exists workflow_instance_branches cascade`.execute(db);
  },
};

const notificationChannelsMigration: Migration = {
  async up(db) {
    // The base schema already defines this table with (type, config, enabled).
    // Keep the migration idempotent for databases created before notifications
    // were wired into the engine.
    await sql`create table if not exists workflow_notification_channels (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references workflow_tenants(id) on delete cascade,
      type text not null check (type in ('inapp','email','webhook','feishu','wecom','dingtalk')),
      name text not null,
      config jsonb not null default '{}'::jsonb,
      enabled boolean not null default true,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`.execute(db);
    await sql`create index if not exists workflow_notification_channels_tenant_idx
      on workflow_notification_channels (tenant_id, enabled)`.execute(db);
  },
  async down(db) {
    await sql`drop table if exists workflow_notification_channels cascade`.execute(db);
  },
};

const nestedParallelMigration: Migration = {
  async up(db) {
    await sql`alter table workflow_instance_branches
      add column if not exists parent_branch_id uuid
      references workflow_instance_branches(id) on delete cascade`.execute(db);
    await sql`create index if not exists workflow_instance_branches_parent_idx
      on workflow_instance_branches (tenant_id, parent_branch_id)`.execute(db);
  },
  async down(db) {
    await sql`alter table workflow_instance_branches drop column if exists parent_branch_id`.execute(db);
  },
};

const auditArchiveMigration: Migration = {
  async up(db) {
    await sql`create table if not exists workflow_audit_archive (
      id uuid primary key,
      tenant_id uuid not null,
      actor_id uuid,
      actor_type text not null,
      impersonator_id uuid,
      action text not null,
      resource_type text not null,
      resource_id text not null,
      outcome text not null,
      before jsonb,
      after jsonb,
      ip text,
      user_agent text,
      request_id text,
      created_at timestamptz not null,
      archived_at timestamptz not null default now()
    )`.execute(db);
    await sql`create index if not exists workflow_audit_archive_tenant_idx
      on workflow_audit_archive (tenant_id, created_at desc)`.execute(db);
  },
  async down(db) {
    await sql`drop table if exists workflow_audit_archive cascade`.execute(db);
  },
};

const rlsMigration: Migration = {
  async up(db) {
    const { enableTenantRls } = await import("./migration-008.js");
    await enableTenantRls(db);
  },
  async down(db) {
    await sql`
      do $$
      declare target record;
      begin
        for target in
          select table_name from information_schema.columns
          where table_schema = 'public' and column_name = 'tenant_id'
        loop
          execute format('drop policy if exists tenant_isolation on %I', target.table_name);
          execute format('alter table %I disable row level security', target.table_name);
        end loop;
      end $$;
    `.execute(db);
  },
};

const attachmentsMigration: Migration = {
  async up(db) {
    // 001_initial already creates this table; keep 007 idempotent for older databases.
    await sql`create table if not exists workflow_attachments (
      id uuid primary key,
      tenant_id uuid not null,
      instance_id uuid not null,
      field_id text,
      file_name text not null,
      mime_type text not null,
      size_bytes bigint not null,
      checksum text not null,
      storage_key text not null,
      uploaded_by uuid not null,
      created_at timestamptz not null default now()
    )`.execute(db);
    await sql`alter table workflow_attachments
      add column if not exists storage_kind text not null default 'local'`.execute(db);
    await sql`create index if not exists workflow_attachments_tenant_idx
      on workflow_attachments (tenant_id, created_at desc)`.execute(db);
    await sql`create index if not exists workflow_attachments_instance_idx
      on workflow_attachments (tenant_id, instance_id)`.execute(db);
  },
  async down(db) {
    await sql`drop table if exists workflow_attachments cascade`.execute(db);
  },
};

const businessKeyCounterMigration: Migration = {
  async up(db) {
    // 按 (tenant, definition_key, period) 维护流水号计数器，
    // period 由 sequenceReset 决定（never → "all"，daily → yyyyMMdd 等）。
    await sql`create table if not exists workflow_business_key_counters (
      tenant_id uuid not null references workflow_tenants(id) on delete cascade,
      definition_key text not null,
      period text not null,
      last_value bigint not null default 0,
      updated_at timestamptz not null default now(),
      primary key (tenant_id, definition_key, period)
    )`.execute(db);
  },
  async down(db) {
    await sql`drop table if exists workflow_business_key_counters cascade`.execute(db);
  },
};

const attachmentStorageKindMigration: Migration = {
  async up(db) {
    // 记录每个对象实际落在哪个驱动（local/s3），
    // 这样切换 ATTACHMENT_STORAGE 后旧对象仍然可以读取和删除。
    await sql`alter table workflow_attachments
      add column if not exists storage_kind text not null default 'local'`.execute(db);
    await sql`create index if not exists workflow_attachments_instance_created_idx
      on workflow_attachments (tenant_id, instance_id, created_at desc)`.execute(db);
  },
  async down(db) {
    await sql`drop index if exists workflow_attachments_instance_created_idx`.execute(db);
    await sql`alter table workflow_attachments drop column if exists storage_kind`.execute(db);
  },
};

const idempotencyCompletionMigration: Migration = {
  async up(db) {
    // completed_at 区分「已完成的幂等记录」与「进行中/遗留的占位」，
    // 使 204 等空响应体也能安全重放。
    await sql`alter table workflow_idempotency_keys
      add column if not exists completed_at timestamptz`.execute(db);
    await sql`update workflow_idempotency_keys
      set completed_at = created_at
      where status_code <> 0 and completed_at is null`.execute(db);
  },
  async down(db) {
    await sql`alter table workflow_idempotency_keys drop column if exists completed_at`.execute(db);
  },
};

const outboxDeadStatusMigration: Migration = {
  async up(db) {
    // dead：重试耗尽后的终态；failed 继续表示「等待下次退避重试」。
    await sql`alter table workflow_outbox
      drop constraint if exists workflow_outbox_status_check`.execute(db);
    await sql`alter table workflow_outbox
      add constraint workflow_outbox_status_check
      check (status in ('pending','processing','sent','failed','dead'))`.execute(db);
    await sql`update workflow_outbox set status = 'dead'
      where status = 'failed' and attempts >= 10`.execute(db);
  },
  async down(db) {
    await sql`update workflow_outbox set status = 'failed' where status = 'dead'`.execute(db);
    await sql`alter table workflow_outbox
      drop constraint if exists workflow_outbox_status_check`.execute(db);
    await sql`alter table workflow_outbox
      add constraint workflow_outbox_status_check
      check (status in ('pending','processing','sent','failed'))`.execute(db);
  },
};

const businessKeyPerDefinitionMigration: Migration = {
  async up(db) {
    // 契约语义：businessKey 在同一 definition 内唯一、且仅约束在途实例。
    // 旧的全局唯一索引会阻止「撤回后改单重发」与跨定义复用单号。
    await sql`drop index if exists workflow_instances_business_key_uidx`.execute(db);
    await sql`create unique index if not exists workflow_instances_business_key_uidx
      on workflow_instances (tenant_id, definition_id, business_key)
      where business_key is not null and status = 'running'`.execute(db);
  },
  async down(db) {
    await sql`drop index if exists workflow_instances_business_key_uidx`.execute(db);
    await sql`create unique index if not exists workflow_instances_business_key_uidx
      on workflow_instances (tenant_id, business_key) where business_key is not null`.execute(db);
  },
};

const capabilityGapMigration: Migration = {
  async up(db) {
    // ---- 组织纵深：部门负责人 ----
    await sql`alter table workflow_org_units
      add column if not exists leader_id uuid references workflow_users(id) on delete set null`.execute(db);

    // ---- 僵死租约：timer 认领时间戳（outbox 已有 locked_at） ----
    await sql`alter table workflow_timers
      add column if not exists locked_at timestamptz`.execute(db);

    // ---- 实例挂起：状态机扩展 ----
    await sql`alter table workflow_instances
      drop constraint if exists workflow_instances_status_check`.execute(db);
    await sql`alter table workflow_instances
      add constraint workflow_instances_status_check
      check (status in ('running','suspended','completed','rejected','withdrawn','cancelled','failed'))`.execute(db);

    // ---- 实例草稿 ----
    await sql`create table if not exists workflow_instance_drafts (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references workflow_tenants(id) on delete cascade,
      user_id uuid not null references workflow_users(id) on delete cascade,
      definition_key text not null,
      title text,
      data jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, user_id, definition_key)
    )`.execute(db);

    // ---- 触发器：定时 / Webhook 入站 ----
    await sql`create table if not exists workflow_triggers (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references workflow_tenants(id) on delete cascade,
      kind text not null check (kind in ('schedule','webhook')),
      name text not null,
      code text,
      definition_key text not null,
      form_data jsonb not null default '{}'::jsonb,
      initiator_user_id uuid not null references workflow_users(id) on delete restrict,
      cron text,
      interval_seconds integer,
      secret text,
      enabled boolean not null default true,
      last_fired_at timestamptz,
      last_error text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, code)
    )`.execute(db);
    await sql`create index if not exists workflow_triggers_schedule_idx
      on workflow_triggers (enabled, last_fired_at) where kind = 'schedule'`.execute(db);

    // ---- 实例归档镜像表（结构与主表对齐，去掉外键） ----
    await sql`create table if not exists workflow_instances_archive (
      like workflow_instances including defaults
    )`.execute(db);
    await sql`create table if not exists workflow_tasks_archive (like workflow_tasks including defaults)`.execute(db);
    await sql`create table if not exists workflow_instance_events_archive (like workflow_instance_events including defaults)`.execute(db);
    await sql`create table if not exists workflow_cc_recipients_archive (like workflow_cc_recipients including defaults)`.execute(db);
    await sql`create table if not exists workflow_instance_branches_archive (like workflow_instance_branches including defaults)`.execute(db);
    await sql`create table if not exists workflow_timers_archive (like workflow_timers including defaults)`.execute(db);
  },
  async down(db) {
    await sql`drop table if exists workflow_timers_archive`.execute(db);
    await sql`drop table if exists workflow_instance_branches_archive`.execute(db);
    await sql`drop table if exists workflow_cc_recipients_archive`.execute(db);
    await sql`drop table if exists workflow_instance_events_archive`.execute(db);
    await sql`drop table if exists workflow_tasks_archive`.execute(db);
    await sql`drop table if exists workflow_instances_archive`.execute(db);
    await sql`drop table if exists workflow_triggers`.execute(db);
    await sql`drop table if exists workflow_instance_drafts`.execute(db);
    await sql`alter table workflow_instances
      drop constraint if exists workflow_instances_status_check`.execute(db);
    await sql`alter table workflow_instances
      add constraint workflow_instances_status_check
      check (status in ('running','completed','rejected','withdrawn','cancelled','failed'))`.execute(db);
    await sql`alter table workflow_timers drop column if exists locked_at`.execute(db);
    await sql`alter table workflow_org_units drop column if exists leader_id`.execute(db);
  },
};

const subprocessClaimPoolMigration: Migration = {
  async up(db) {
    // ---- 子流程：父子实例链（软引用，不做外键，归档迁移不受约束影响） ----
    await sql`alter table workflow_instances
      add column if not exists parent_instance_id uuid`.execute(db);
    await sql`alter table workflow_instances
      add column if not exists parent_node_id text`.execute(db);
    await sql`create index if not exists workflow_instances_parent_idx
      on workflow_instances (tenant_id, parent_instance_id) where parent_instance_id is not null`.execute(db);

    // ---- 任务认领池：无 assignee 的池任务按 candidate_group 可见，认领后落 assignee ----
    await sql`alter table workflow_tasks
      add column if not exists candidate_group text`.execute(db);
    await sql`alter table workflow_tasks
      add column if not exists claimed_at timestamptz`.execute(db);
    await sql`alter table workflow_tasks
      alter column assignee_id drop not null`.execute(db);
    await sql`create index if not exists workflow_tasks_candidate_group_idx
      on workflow_tasks (tenant_id, candidate_group)
      where candidate_group is not null and status = 'pending'`.execute(db);
  },
  async down(db) {
    await sql`drop index if exists workflow_tasks_candidate_group_idx`.execute(db);
    await sql`alter table workflow_tasks alter column assignee_id set not null`.execute(db);
    await sql`alter table workflow_tasks drop column if exists claimed_at`.execute(db);
    await sql`alter table workflow_tasks drop column if exists candidate_group`.execute(db);
    await sql`drop index if exists workflow_instances_parent_idx`.execute(db);
    await sql`alter table workflow_instances drop column if exists parent_node_id`.execute(db);
    await sql`alter table workflow_instances drop column if exists parent_instance_id`.execute(db);
  },
};

const calendarDelegationMigration: Migration = {
  async up(db) {
    // ---- 业务日历（轻量版）：按天覆盖（workday/holiday），缺省 Mon-Fri 为工作日 ----
    await sql`create table if not exists workflow_calendar_days (
      tenant_id uuid not null references workflow_tenants(id) on delete cascade,
      day text not null check (day ~ '^\d{4}-\d{2}-\d{2}$'),
      kind text not null check (kind in ('workday','holiday')),
      primary key (tenant_id, day)
    )`.execute(db);

    // ---- 代理委托规则：principal 在时间窗内产生的审批任务改派 agent ----
    await sql`create table if not exists workflow_delegation_rules (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references workflow_tenants(id) on delete cascade,
      principal_id uuid not null references workflow_users(id) on delete cascade,
      agent_id uuid not null references workflow_users(id) on delete cascade,
      definition_key text,
      start_at timestamptz not null,
      end_at timestamptz not null,
      enabled boolean not null default true,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      check (start_at <= end_at),
      check (principal_id <> agent_id)
    )`.execute(db);
    await sql`create index if not exists workflow_delegation_principal_idx
      on workflow_delegation_rules (tenant_id, principal_id, enabled, start_at, end_at)`.execute(db);
  },
  async down(db) {
    await sql`drop table if exists workflow_delegation_rules`.execute(db);
    await sql`drop table if exists workflow_calendar_days`.execute(db);
  },
};

export async function migrateToLatest(db: Kysely<Database>) {
  const { Migrator } = await import("kysely");
  const migrator = new Migrator({
    db,
    provider: {
      async getMigrations() {
        return {
          "001_initial": initialMigration,
          "002_timer_processing": timerProcessingMigration,
          "003_parallel_join": parallelJoinMigration,
          "004_notification_channels": notificationChannelsMigration,
          "005_nested_parallel": nestedParallelMigration,
          "006_audit_archive": auditArchiveMigration,
          "007_attachments": attachmentsMigration,
          "008_tenant_rls": rlsMigration,
          "009_business_key_counter": businessKeyCounterMigration,
          "010_attachment_storage_kind": attachmentStorageKindMigration,
          "011_idempotency_completion": idempotencyCompletionMigration,
          "012_outbox_dead_status": outboxDeadStatusMigration,
          "013_business_key_per_definition": businessKeyPerDefinitionMigration,
          "014_capability_gaps": capabilityGapMigration,
          "015_subprocess_claim_pool": subprocessClaimPoolMigration,
          "016_calendar_delegation": calendarDelegationMigration,
        };
      },
    },
    migrationTableName: "workflow_schema_migrations",
    migrationLockTableName: "workflow_schema_migrations_lock",
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) throw error;
  return results ?? [];
}
