import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Kysely } from "kysely";
import type { WorkflowDefinition, WorkflowForm } from "@workflow/engine";
import type { Database, JsonObject } from "./schema";
import { uuidv7 } from "./ids";

export const demoIds = {
  tenant: "11111111-1111-7111-8111-111111111111",
  users: {
    u1: "10000000-0000-7000-8000-000000000001",
    u2: "10000000-0000-7000-8000-000000000002",
    u3: "10000000-0000-7000-8000-000000000003",
    u4: "10000000-0000-7000-8000-000000000004",
    u5: "10000000-0000-7000-8000-000000000005",
  },
  roles: {
    member: "20000000-0000-7000-8000-000000000001",
    tenantAdmin: "20000000-0000-7000-8000-000000000002",
    employee: "20000000-0000-7000-8000-000000000003",
    manager: "20000000-0000-7000-8000-000000000004",
    finance: "20000000-0000-7000-8000-000000000005",
    hr: "20000000-0000-7000-8000-000000000006",
  },
  orgUnits: {
    company: "30000000-0000-7000-8000-000000000001",
    engineering: "30000000-0000-7000-8000-000000000002",
    finance: "30000000-0000-7000-8000-000000000003",
    hr: "30000000-0000-7000-8000-000000000004",
  },
  form: "40000000-0000-7000-8000-000000000001",
  formVersion: "40000000-0000-7000-8000-000000000002",
  definition: "50000000-0000-7000-8000-000000000001",
  definitionVersion: "50000000-0000-7000-8000-000000000002",
  dictionary: "60000000-0000-7000-8000-000000000001",
};

const permissions = [
  ["workflow.instance.read", "workflow.instance", "read", "Read instances visible to the caller"],
  ["workflow.instance.start", "workflow.instance", "start", "Start workflow instances"],
  ["workflow.instance.act", "workflow.instance", "act", "Approve, reject and transfer tasks"],
  ["workflow.instance.withdraw", "workflow.instance", "withdraw", "Withdraw own instances"],
  ["workflow.instance.cancel", "workflow.instance", "cancel", "Cancel own instances"],
  ["workflow.instance.comment", "workflow.instance", "comment", "Comment on visible instances"],
  ["workflow.instance.urge", "workflow.instance", "urge", "Urge pending assignees"],
  ["workflow.instance.terminate", "workflow.instance", "terminate", "Administratively terminate running instances"],
  ["workflow.instance.suspend", "workflow.instance", "suspend", "Suspend and resume running instances"],
  ["workflow.instance.migrate", "workflow.instance", "migrate", "Migrate running instances to another definition version"],
  ["workflow.trigger.read", "workflow.trigger", "read", "Read trigger configuration"],
  ["workflow.trigger.write", "workflow.trigger", "write", "Manage schedule and webhook triggers"],
  ["workflow.calendar.read", "workflow.calendar", "read", "Read the tenant business calendar"],
  ["workflow.calendar.write", "workflow.calendar", "write", "Manage the tenant business calendar"],
  ["workflow.task.read", "workflow.task", "read", "Read the caller's task inbox"],
  ["workflow.workbench.read", "workflow.workbench", "read", "Read workbench counters"],
  ["workflow.definition.read", "workflow.definition", "read", "Read published definitions"],
  ["workflow.definition.write", "workflow.definition", "write", "Create and edit definition drafts"],
  ["workflow.definition.publish", "workflow.definition", "publish", "Publish definition versions"],
  ["workflow.form.read", "workflow.form", "read", "Read published forms"],
  ["workflow.form.write", "workflow.form", "write", "Create and edit form drafts"],
  ["workflow.form.publish", "workflow.form", "publish", "Publish form versions"],
  ["workflow.dictionary.read", "workflow.dictionary", "read", "Read dictionaries"],
  ["workflow.directory.read", "workflow.directory", "read", "Read users, roles and org units"],
  ["workflow.directory.write", "workflow.directory", "write", "Manage users, roles and org units"],
  ["workflow.dictionary.write", "workflow.dictionary", "write", "Manage dictionaries"],
  ["workflow.provider.read", "workflow.provider", "read", "Read provider configuration"],
  ["workflow.provider.write", "workflow.provider", "write", "Manage identity providers"],
  ["workflow.provider.test", "workflow.provider", "test", "Probe identity providers"],
  ["workflow.audit.read", "workflow.audit", "read", "Read audit events"],
  ["workflow.audit.archive", "workflow.audit", "archive", "Archive audit events"],
  ["workflow.attachment.read", "workflow.attachment", "read", "Download attachments"],
  ["workflow.attachment.write", "workflow.attachment", "upload", "Upload attachments"],
  ["workflow.expression.validate", "workflow.expression", "validate", "Validate expressions"],
  ["workflow.expression.evaluate", "workflow.expression", "evaluate", "Evaluate expressions"],
] as const;

const memberPermissions = [
  "workflow.instance.read",
  "workflow.instance.start",
  "workflow.instance.act",
  "workflow.instance.withdraw",
  "workflow.instance.cancel",
  "workflow.instance.comment",
  "workflow.instance.urge",
  "workflow.task.read",
  "workflow.workbench.read",
  "workflow.definition.read",
  "workflow.form.read",
  "workflow.dictionary.read",
  "workflow.directory.read",
  "workflow.expression.evaluate",
  "workflow.attachment.read",
  "workflow.attachment.write",
];

const adminPermissions = permissions.map((entry) => entry[0]);

const roles = [
  { id: demoIds.roles.member, code: "member", name: "成员", kind: "system", description: "默认系统角色" },
  { id: demoIds.roles.tenantAdmin, code: "tenant_admin", name: "租户管理员", kind: "system", description: "租户级管理" },
  { id: demoIds.roles.employee, code: "employee", name: "员工", kind: "business", description: "流程发起人" },
  { id: demoIds.roles.manager, code: "manager", name: "主管", kind: "business", description: "审批人" },
  { id: demoIds.roles.finance, code: "finance", name: "财务", kind: "business", description: "财务审批" },
  { id: demoIds.roles.hr, code: "hr", name: "人事", kind: "business", description: "人事审批" },
] as const;

const users = [
  { id: demoIds.users.u1, username: "u1", name: "李尔", email: "li.er@demo.local", roles: ["member", "tenant_admin", "employee", "manager"], org: "engineering", primary: true },
  { id: demoIds.users.u2, username: "u2", name: "王明", email: "wang.ming@demo.local", roles: ["member", "employee", "hr"], org: "hr", primary: true },
  { id: demoIds.users.u3, username: "u3", name: "张三", email: "zhang.san@demo.local", roles: ["member", "employee"], org: "engineering", primary: true },
  { id: demoIds.users.u4, username: "u4", name: "李四", email: "li.si@demo.local", roles: ["member", "employee", "finance"], org: "finance", primary: true },
  { id: demoIds.users.u5, username: "u5", name: "陈强", email: "chen.qiang@demo.local", roles: ["member", "employee", "manager"], org: "engineering", primary: true },
] as const;

const orgUnits = [
  { id: demoIds.orgUnits.company, parentId: null, code: "company", name: "示例公司", path: "/company", depth: 0, leaderId: demoIds.users.u1 },
  { id: demoIds.orgUnits.engineering, parentId: demoIds.orgUnits.company, code: "engineering", name: "研发部", path: "/company/engineering", depth: 1, leaderId: demoIds.users.u5 },
  { id: demoIds.orgUnits.finance, parentId: demoIds.orgUnits.company, code: "finance", name: "财务部", path: "/company/finance", depth: 1, leaderId: demoIds.users.u4 },
  { id: demoIds.orgUnits.hr, parentId: demoIds.orgUnits.company, code: "hr", name: "人力资源部", path: "/company/hr", depth: 1, leaderId: demoIds.users.u2 },
] as const;

const dictionaryItems = [
  { key: "travel", label: "差旅", value: "travel", sort: 10 },
  { key: "meal", label: "餐饮", value: "meal", sort: 20 },
  { key: "office", label: "办公", value: "office", sort: 30 },
  { key: "other", label: "其他", value: "other", sort: 40 },
] as const;

export interface SeedOptions {
  contractsDir?: string;
}

export interface SeedResult {
  tenantId: string;
  formVersionId: string;
  definitionVersionId: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

function checksum(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function findContractsDir(): string {
  const candidates = [process.cwd(), resolve(__dirname, "../../..")];
  for (const candidate of candidates) {
    let current = candidate;
    while (true) {
      if (existsSync(join(current, "contracts/examples/definition-expense.json"))) {
        return join(current, "contracts");
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  throw new Error(
    "Cannot locate contracts/. Set CONTRACTS_DIR or run the seed from the repository root.",
  );
}

function readContract<T>(contractsDir: string, file: string): T {
  return JSON.parse(readFileSync(join(contractsDir, "examples", file), "utf8")) as T;
}

export async function seedDemo(db: Kysely<Database>, options: SeedOptions = {}): Promise<SeedResult> {
  const contractsDir = options.contractsDir ?? process.env.CONTRACTS_DIR ?? findContractsDir();
  const definition = readContract<WorkflowDefinition>(contractsDir, "definition-expense.json");
  const form = readContract<WorkflowForm>(contractsDir, "form-expense.json");
  const formChecksum = checksum(form);
  const definitionChecksum = checksum(definition);
  const now = new Date();
  const validation = (hash: string) => ({
    valid: true,
    errors: [],
    warnings: [],
    checkedAt: now.toISOString(),
    contentHash: hash,
  });

  return db.transaction().execute(async (trx) => {
    await trx
      .insertInto("workflow_tenants")
      .values({ id: demoIds.tenant, code: "demo", name: "示例租户", status: "active" })
      .onConflict((oc) => oc.column("id").doNothing())
      .execute();

    for (const unit of orgUnits) {
      await trx
        .insertInto("workflow_org_units")
        .values({
          id: unit.id,
          tenant_id: demoIds.tenant,
          parent_id: unit.parentId,
          code: unit.code,
          name: unit.name,
          path: unit.path,
          depth: unit.depth,
          sort: 0,
        })
        .onConflict((oc) => oc.columns(["tenant_id", "code"]).doNothing())
        .execute();
    }

    for (const entry of permissions) {
      await trx
        .insertInto("workflow_permissions")
        .values({
          code: entry[0],
          resource: entry[1],
          action: entry[2],
          description: entry[3],
          is_builtin: true,
        })
        .onConflict((oc) => oc.column("code").doNothing())
        .execute();
    }

    for (const role of roles) {
      await trx
        .insertInto("workflow_roles")
        .values({
          id: role.id,
          tenant_id: demoIds.tenant,
          code: role.code,
          name: role.name,
          kind: role.kind,
          is_builtin: true,
          description: role.description,
        })
        .onConflict((oc) => oc.columns(["tenant_id", "code"]).doNothing())
        .execute();
    }

    for (const user of users) {
      await trx
        .insertInto("workflow_users")
        .values({
          id: user.id,
          tenant_id: demoIds.tenant,
          provider_id: "local",
          external_id: user.username,
          username: user.username,
          name: user.name,
          email: user.email,
          status: "active",
          attributes: { locale: "zh-CN" },
          synced_at: now,
        })
        .onConflict((oc) => oc.columns(["tenant_id", "provider_id", "external_id"]).doNothing())
        .execute();
      await trx
        .insertInto("workflow_user_org_units")
        .values({
          tenant_id: demoIds.tenant,
          user_id: user.id,
          org_unit_id: demoIds.orgUnits[user.org as keyof typeof demoIds.orgUnits],
          is_primary: user.primary,
        })
        .onConflict((oc) => oc.columns(["tenant_id", "user_id", "org_unit_id"]).doNothing())
        .execute();
      for (const roleCode of user.roles) {
        const role = roles.find((candidate) => candidate.code === roleCode);
        if (!role) continue;
        await trx
          .insertInto("workflow_user_roles")
          .values({
            tenant_id: demoIds.tenant,
            user_id: user.id,
            role_id: role.id,
            source: "manual",
          })
          .onConflict((oc) => oc.columns(["tenant_id", "user_id", "role_id"]).doNothing())
          .execute();
      }
    }

    // 部门负责人（leader_id 引用 users，必须在用户全部落库后回填）。
    for (const unit of orgUnits) {
      await trx
        .updateTable("workflow_org_units")
        .set({ leader_id: unit.leaderId })
        .where("tenant_id", "=", demoIds.tenant)
        .where("id", "=", unit.id)
        .execute();
    }

    const grant = async (roleCode: string, codes: readonly string[], scope: string) => {
      const role = roles.find((candidate) => candidate.code === roleCode);
      if (!role) return;
      for (const code of codes) {
        await trx
          .insertInto("workflow_role_permissions")
          .values({
            tenant_id: demoIds.tenant,
            role_id: role.id,
            permission_code: code,
            data_scope: scope,
          })
          .onConflict((oc) => oc.columns(["tenant_id", "role_id", "permission_code"]).doNothing())
          .execute();
      }
    };
    await grant("member", memberPermissions, "self");
    await grant("tenant_admin", adminPermissions, "tenant");

    await trx
      .insertInto("workflow_forms")
      .values({
        id: demoIds.form,
        tenant_id: demoIds.tenant,
        key: form.key,
        name: form.name,
        status: "published",
        created_by: demoIds.users.u1,
        updated_by: demoIds.users.u1,
      })
      .onConflict((oc) => oc.columns(["tenant_id", "key"]).doNothing())
      .execute();
    const formRow = await trx
      .selectFrom("workflow_forms")
      .selectAll()
      .where("tenant_id", "=", demoIds.tenant)
      .where("key", "=", form.key)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("workflow_form_versions")
      .values({
        id: demoIds.formVersion,
        tenant_id: demoIds.tenant,
        form_id: formRow.id,
        version: form.version,
        schema_version: form.schemaVersion,
        form: form as unknown as JsonObject,
        checksum: formChecksum,
        status: "published",
        validation: validation(formChecksum),
        revision: 1,
        created_by: demoIds.users.u1,
        published_at: now,
        published_by: demoIds.users.u1,
      })
      .onConflict((oc) => oc.columns(["tenant_id", "form_id", "version"]).doNothing())
      .execute();
    const formVersionRow = await trx
      .selectFrom("workflow_form_versions")
      .selectAll()
      .where("tenant_id", "=", demoIds.tenant)
      .where("form_id", "=", formRow.id)
      .where("version", "=", form.version)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable("workflow_forms")
      .set({ current_version_id: formVersionRow.id, status: "published", updated_at: now })
      .where("id", "=", formRow.id)
      .execute();

    await trx
      .insertInto("workflow_definitions")
      .values({
        id: demoIds.definition,
        tenant_id: demoIds.tenant,
        key: definition.key,
        name: definition.name,
        category: definition.category ?? null,
        icon: definition.icon ?? null,
        status: "published",
        created_by: demoIds.users.u1,
        updated_by: demoIds.users.u1,
      })
      .onConflict((oc) =>
        oc.columns(["tenant_id", "key"]).doUpdateSet({
          name: definition.name,
          category: definition.category ?? null,
          icon: definition.icon ?? null,
          updated_at: now,
        }),
      )
      .execute();
    const definitionRow = await trx
      .selectFrom("workflow_definitions")
      .selectAll()
      .where("tenant_id", "=", demoIds.tenant)
      .where("key", "=", definition.key)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("workflow_definition_versions")
      .values({
        id: demoIds.definitionVersion,
        tenant_id: demoIds.tenant,
        definition_id: definitionRow.id,
        version: definition.version,
        schema_version: definition.schemaVersion,
        status: "published",
        definition: definition as unknown as JsonObject,
        form_version_id: formVersionRow.id,
        checksum: definitionChecksum,
        validation: validation(definitionChecksum),
        revision: 1,
        created_by: demoIds.users.u1,
        published_at: now,
        published_by: demoIds.users.u1,
      })
      .onConflict((oc) => oc.columns(["tenant_id", "definition_id", "version"]).doNothing())
      .execute();
    const definitionVersionRow = await trx
      .selectFrom("workflow_definition_versions")
      .selectAll()
      .where("tenant_id", "=", demoIds.tenant)
      .where("definition_id", "=", definitionRow.id)
      .where("version", "=", definition.version)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable("workflow_definitions")
      .set({ current_version_id: definitionVersionRow.id, status: "published", updated_at: now })
      .where("id", "=", definitionRow.id)
      .execute();

    await trx
      .insertInto("workflow_dictionaries")
      .values({
        id: demoIds.dictionary,
        tenant_id: demoIds.tenant,
        code: "expense_type",
        name: "报销类型",
        description: "费用报销类型",
        kind: "local",
        enabled: true,
      })
      .onConflict((oc) => oc.columns(["tenant_id", "code"]).doNothing())
      .execute();
    const dictionaryRow = await trx
      .selectFrom("workflow_dictionaries")
      .selectAll()
      .where("tenant_id", "=", demoIds.tenant)
      .where("code", "=", "expense_type")
      .executeTakeFirstOrThrow();
    for (const item of dictionaryItems) {
      await trx
        .insertInto("workflow_dictionary_items")
        .values({
          id: uuidv7(),
          tenant_id: demoIds.tenant,
          dictionary_id: dictionaryRow.id,
          key: item.key,
          label: item.label,
          value: JSON.stringify(item.value),
          sort: item.sort,
          enabled: true,
          extra: {},
        })
        .onConflict((oc) => oc.columns(["tenant_id", "dictionary_id", "key"]).doNothing())
        .execute();
    }

    return {
      tenantId: demoIds.tenant,
      formVersionId: formVersionRow.id,
      definitionVersionId: definitionVersionRow.id,
    };
  });
}
