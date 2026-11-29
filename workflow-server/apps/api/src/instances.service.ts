import { Injectable } from "@nestjs/common";
import { uuidv7 } from "@workflow/persistence";
import type { Database, Row, WorkflowInstanceTable, WorkflowTaskTable } from "@workflow/persistence";
import {
  buildBusinessKey,
  evaluateExpression,
  validateBusinessKeyRule,
  validateFormData,
  type BusinessKeyRule,
  type Expression,
  type ExpressionContext,
} from "@workflow/engine";
import type { Transaction } from "kysely";
import { AccessService, type Caller } from "./access.service";
import { recordAudit } from "./audit";
import { ApiError } from "./common/errors";
import {
  decodeCursor,
  nextCursor,
  readLimit,
} from "./common/pagination";
import { asRecord, requestHash, requiredIso, toIso } from "./common/serialization";
import { DatabaseService } from "./database.service";
import { DirectoryService } from "./directory.service";
import { DocumentsService } from "./documents.service";
import { EngineHostService } from "./engine-host.service";
import { beginIdempotency } from "./idempotency";
import { InstanceDraftsService } from "./instance-drafts.service";
import { approvalConfig, instanceAllowedActions, identityRef } from "./mappers";
import { ProjectionService } from "./projection.service";

const INSTANCE_STATUSES = new Set([
  "running",
  "completed",
  "rejected",
  "withdrawn",
  "cancelled",
  "failed",
]);
const TASK_STATUSES = new Set([
  "pending",
  "approved",
  "rejected",
  "transferred",
  "cancelled",
  "skipped",
]);
const BUCKETS = new Set(["all", "todo", "initiated", "cc", "done"]);

export interface RequestMeta {
  requestId: string | null;
  idempotencyKey?: string | null;
}

export interface ServiceResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

@Injectable()
export class InstancesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly documents: DocumentsService,
    private readonly engine: EngineHostService,
    private readonly access: AccessService,
    private readonly projection: ProjectionService,
    private readonly directory: DirectoryService,
    private readonly drafts: InstanceDraftsService,
  ) {}

  async start(caller: Caller, body: unknown, meta: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.start");
    const input = asRecord(body);
    const definitionKey = requireString(input.definitionKey, "definitionKey");
    const definitionVersion = optionalString(input.definitionVersion);
    const businessKey = optionalString(input.businessKey);
    const requestedTitle = optionalString(input.title);
    const formData = asRecord(input.formData);
    const variables = asRecord(input.variables);
    const ccUserIds = optionalStringArray(input.ccUserIds, "ccUserIds");
    const draftId = optionalString(input.draftId);

    const result = await this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: "/v1/instances",
        requestHash: requestHash("POST", "/v1/instances", body),
      });
      if (idempotency.replay) return idempotency.replay;

      const document = await this.documents.loadPublished(
        caller.tenantId,
        definitionKey,
        definitionVersion,
        trx,
      );
      this.assertInitiator(caller, document.definition.settings);

      const initiator = {
        id: caller.user.id,
        name: caller.user.name,
        roleCodes: caller.user.roleCodes,
        orgUnits: caller.user.orgUnits.map((unit) => unit.id),
      };
      const validation = validateFormData(document.form, formData, {
        context: { form: formData, vars: variables, initiator },
      });
      if (!validation.valid) {
        throw ApiError.unprocessable(
          "FORM_VALIDATION_FAILED",
          "Form data is invalid",
          validation.errors,
        );
      }

      if (businessKey) {
        // 契约语义：businessKey 在同一 definition 内唯一，且仅与在途实例冲突；
        // 终态（completed/rejected/withdrawn/cancelled/failed）实例释放单号，
        // 支持「撤回后改单重发」场景。见 docs/integration-readiness.md §3.1。
        const duplicate = await trx
          .selectFrom("workflow_instances")
          .select("id")
          .where("tenant_id", "=", caller.tenantId)
          .where("definition_id", "=", document.definitionRow.definition_id)
          .where("business_key", "=", businessKey)
          .where("status", "=", "running")
          .executeTakeFirst();
        if (duplicate) {
          throw ApiError.conflict(
            "DUPLICATE_INSTANCE",
            `Business key '${businessKey}' is already in use by a running instance of '${definitionKey}'`,
          );
        }
      }

      // 若调用方未传 businessKey，且定义配置了自动编号规则，则生成一个不冲突的编号。
      let resolvedBusinessKey = businessKey ?? null;
      const rule = document.definition.settings?.businessKeyRule;
      if (!resolvedBusinessKey && rule?.enabled) {
        const ruleProblem = validateBusinessKeyRule(rule as BusinessKeyRule);
        if (ruleProblem) {
          throw ApiError.unprocessable(
            "BUSINESS_KEY_RULE_INVALID",
            `Business key rule is invalid: ${ruleProblem}`,
          );
        }
        resolvedBusinessKey = await this.generateBusinessKey(
          trx,
          caller.tenantId,
          definitionKey,
          rule as BusinessKeyRule,
        );
      }

      const now = new Date();
      const instanceId = uuidv7();
      const context: ExpressionContext = {
        form: validation.data,
        vars: variables,
        initiator,
        instance: { id: instanceId },
      };
      const title =
        requestedTitle ??
        evaluateString(document.definition.settings?.title, context) ??
        document.definition.name;
      const summary = evaluateString(document.definition.settings?.summary, context) ?? null;

      const instance = await trx
        .insertInto("workflow_instances")
        .values({
          id: instanceId,
          tenant_id: caller.tenantId,
          definition_id: document.definitionRow.definition_id,
          definition_version_id: document.definitionRow.id,
          form_version_id: document.formVersionRow.id,
          definition_key: definitionKey,
          business_key: resolvedBusinessKey,
          title,
          summary,
          status: "running",
          current_node_id: null,
          initiator_id: caller.user.id,
          initiator_snapshot: initiator,
          data: validation.data,
          context: { vars: variables, initiator },
          attempt: 1,
          revision: 1,
          started_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await this.engine.appendEvent(trx, instance, {
        type: "started",
        actorId: caller.user.id,
        actorType: "user",
        summary: `Submitted by ${caller.user.name}`,
        detail: { definitionKey, definitionVersion: document.definition.version },
        requestId: meta.requestId,
      });

      await this.insertManualCc(trx, instance, caller, ccUserIds, meta.requestId);

      const advance = await this.engine.advanceFrom(
        trx,
        instance,
        document.graph.start.id,
        document,
        { id: caller.user.id, type: "user" },
        meta.requestId,
      );

      const tasks = await trx
        .selectFrom("workflow_tasks")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .orderBy("created_at")
        .execute();

      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.started", {
        definitionKey,
        definitionVersion: document.definition.version,
        initiatorId: caller.user.id,
        status: advance.status,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.start",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { definitionKey, status: advance.status },
        requestId: meta.requestId,
      });

      const detail = await this.projection.instanceDetail(
        caller.tenantId,
        instance,
        document,
        tasks,
        caller,
        trx,
      );
      await idempotency.complete(201, detail, instance.id);
      return { status: 201, body: detail };
    });
    // 发起成功后消费对应草稿（幂等：不存在则忽略）。
    if (draftId) await this.drafts.consume(caller, definitionKey);
    return result;
  }

  /**
   * 根据定义的编号规则生成一个不冲突的业务编号。
   * 用 INSERT ... ON CONFLICT DO UPDATE 原子递增计数器，保证并发下不重复。
   */
  private async generateBusinessKey(
    trx: Transaction<Database>,
    tenantId: string,
    definitionKey: string,
    rule: BusinessKeyRule,
  ): Promise<string> {
    // 先按规则计算 period，再 upsert 计数器行并原子 +1
    const probe = buildBusinessKey(rule, 1);
    const period = probe.period;

    const counter = await trx
      .insertInto("workflow_business_key_counters")
      .values({
        tenant_id: tenantId,
        definition_key: definitionKey,
        period,
        last_value: 1,
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(["tenant_id", "definition_key", "period"]).doUpdateSet((eb) => ({
          last_value: eb("workflow_business_key_counters.last_value", "+", 1),
          updated_at: new Date(),
        })),
      )
      .returning("last_value")
      .executeTakeFirstOrThrow();

    const next = buildBusinessKey(rule, Number(counter.last_value));
    return next.value;
  }

  async list(caller: Caller, query: Record<string, unknown>): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.read");
    const bucket = optionalString(query.bucket) ?? "all";
    if (!BUCKETS.has(bucket)) throw ApiError.badRequest(`Unknown bucket '${bucket}'`);
    const status = optionalString(query.status);
    if (status && !INSTANCE_STATUSES.has(status)) {
      throw ApiError.badRequest(`Unknown instance status '${status}'`);
    }
    const definitionKey = optionalString(query.definitionKey);
    const search = optionalString(query.q);
    const businessKey = optionalString(query.businessKey);
    const from = optionalDate(query.from);
    const to = optionalDate(query.to);
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);

    const tenantId = caller.tenantId;
    const tenantScope = this.access.hasTenantScope(caller, "workflow.instance");
    let builder = this.database.db
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", tenantId);
    if (businessKey) builder = builder.where("business_key", "=", businessKey);

    if (!tenantScope) {
      builder = builder.where((eb) =>
        eb.or([
          eb("initiator_id", "=", caller.subject),
          eb.exists(
            eb
              .selectFrom("workflow_tasks")
              .select("workflow_tasks.id")
              .whereRef("workflow_tasks.instance_id", "=", "workflow_instances.id")
              .where("workflow_tasks.tenant_id", "=", tenantId)
              .where("workflow_tasks.assignee_id", "=", caller.subject),
          ),
          eb.exists(
            eb
              .selectFrom("workflow_cc_recipients")
              .select("workflow_cc_recipients.id")
              .whereRef("workflow_cc_recipients.instance_id", "=", "workflow_instances.id")
              .where("workflow_cc_recipients.tenant_id", "=", tenantId)
              .where("workflow_cc_recipients.user_id", "=", caller.subject),
          ),
        ]),
      );
    }

    if (bucket === "todo") {
      // 认领池：本人受派的任务 + 未认领且候选组命中本人身份（角色/部门）的池任务。
      builder = builder.where((eb) =>
        eb.exists(
          eb
            .selectFrom("workflow_tasks")
            .select("workflow_tasks.id")
            .whereRef("workflow_tasks.instance_id", "=", "workflow_instances.id")
            .where("workflow_tasks.tenant_id", "=", tenantId)
            .where("workflow_tasks.status", "=", "pending")
            .where((eb2) =>
              eb2("workflow_tasks.assignee_id", "=", caller.subject).or(
                eb2("workflow_tasks.candidate_group", "in", candidateGroupsFor(caller)),
              ),
            ),
        ),
      );
    } else if (bucket === "initiated") {
      builder = builder.where("initiator_id", "=", caller.subject);
    } else if (bucket === "cc") {
      builder = builder.where((eb) =>
        eb.exists(
          eb
            .selectFrom("workflow_cc_recipients")
            .select("workflow_cc_recipients.id")
            .whereRef("workflow_cc_recipients.instance_id", "=", "workflow_instances.id")
            .where("workflow_cc_recipients.tenant_id", "=", tenantId)
            .where("workflow_cc_recipients.user_id", "=", caller.subject),
        ),
      );
    } else if (bucket === "done") {
      builder = builder.where((eb) =>
        eb.exists(
          eb
            .selectFrom("workflow_tasks")
            .select("workflow_tasks.id")
            .whereRef("workflow_tasks.instance_id", "=", "workflow_instances.id")
            .where("workflow_tasks.tenant_id", "=", tenantId)
            .where("workflow_tasks.completed_by", "=", caller.subject)
            .where("workflow_tasks.status", "in", ["approved", "rejected", "transferred"]),
        ),
      );
    }

    if (status) builder = builder.where("status", "=", status);
    if (definitionKey) builder = builder.where("definition_key", "=", definitionKey);
    if (search) builder = builder.where("title", "ilike", `%${search}%`);
    if (from) builder = builder.where("started_at", ">=", from);
    if (to) builder = builder.where("started_at", "<=", to);

    const rows = await builder
      .orderBy("started_at", "desc")
      .orderBy("id", "desc")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    const items: Array<{ instance: Row<WorkflowInstanceTable>; document: Awaited<ReturnType<DocumentsService["loadByVersionId"]>> }> = [];
    for (const row of pageRows) {
      const document = await this.documents.loadByVersionId(tenantId, row.definition_version_id);
      items.push({ instance: row, document });
    }
    return {
      status: 200,
      body: {
        items: await this.projection.instanceSummaries(tenantId, items),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  async detail(caller: Caller, instanceId: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.read");
    const instance = await this.loadInstance(caller.tenantId, instanceId);
    await this.access.assertInstanceVisible(caller, instance);
    const document = await this.documents.loadByVersionId(
      caller.tenantId,
      instance.definition_version_id,
    );
    const tasks = await this.loadTasks(caller.tenantId, instance.id);
    return {
      status: 200,
      body: await this.projection.instanceDetail(
        caller.tenantId,
        instance,
        document,
        tasks,
        caller,
      ),
    };
  }

  async form(
    caller: Caller,
    instanceId: string,
    taskId: string | undefined,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.read");
    const instance = await this.loadInstance(caller.tenantId, instanceId);
    await this.access.assertInstanceVisible(caller, instance);
    const document = await this.documents.loadByVersionId(
      caller.tenantId,
      instance.definition_version_id,
    );
    const tasks = await this.loadTasks(caller.tenantId, instance.id);
    const task = taskId
      ? tasks.find((item) => item.id === taskId)
      : tasks.find((item) => item.assignee_id === caller.subject && item.status === "pending");
    const config = task ? approvalConfig(document.definition, task.node_id) : undefined;
    const permissions = new Map<string, "read" | "write" | "hidden">();
    for (const permission of config?.fieldPermissions ?? []) {
      permissions.set(permission.field, permission.access === "write" ? "write" : permission.access);
    }
    const required = new Set(
      Array.isArray(document.form.jsonSchema.required)
        ? (document.form.jsonSchema.required as string[])
        : [],
    );
    const properties = asRecord(document.form.jsonSchema.properties);
    const fields: Record<string, { visible: boolean; readonly: boolean; required: boolean }> = {};
    const data = { ...instance.data };
    for (const field of Object.keys(properties)) {
      const access = permissions.get(field);
      const visible = access !== "hidden";
      const readonly = access !== "write" || !task || task.assignee_id !== caller.subject;
      fields[field] = { visible, readonly, required: required.has(field) };
      if (!visible) delete data[field];
    }
    return {
      status: 200,
      body: {
        definitionKey: instance.definition_key,
        definitionVersion: document.definition.version,
        formKey: document.form.key,
        formVersion: document.form.version,
        form: document.form,
        data,
        fields,
        taskId: task?.id ?? null,
        allowedActions: instanceAllowedActions(instance, document, tasks, caller),
      },
    };
  }

  async instanceTasks(
    caller: Caller,
    instanceId: string,
    query: Record<string, unknown>,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.read");
    const instance = await this.loadInstance(caller.tenantId, instanceId);
    await this.access.assertInstanceVisible(caller, instance);
    const document = await this.documents.loadByVersionId(
      caller.tenantId,
      instance.definition_version_id,
    );
    const status = optionalString(query.status);
    if (status && !TASK_STATUSES.has(status)) {
      throw ApiError.badRequest(`Unknown task status '${status}'`);
    }
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    let builder = this.database.db
      .selectFrom("workflow_tasks")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("instance_id", "=", instance.id);
    if (status) builder = builder.where("status", "=", status);
    const rows = await builder
      .orderBy("created_at")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    return {
      status: 200,
      body: {
        items: await this.projection.taskSummaries(
          caller.tenantId,
          pageRows,
          document,
          caller,
        ),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  async timeline(
    caller: Caller,
    instanceId: string,
    query: Record<string, unknown>,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.read");
    const instance = await this.loadInstance(caller.tenantId, instanceId);
    await this.access.assertInstanceVisible(caller, instance);
    const type = optionalString(query.type);
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    let builder = this.database.db
      .selectFrom("workflow_instance_events")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("instance_id", "=", instance.id);
    if (type) builder = builder.where("type", "=", type);
    const rows = await builder
      .orderBy("sequence")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    return {
      status: 200,
      body: {
        items: await this.projection.timelineEntries(caller.tenantId, pageRows),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  async cc(
    caller: Caller,
    instanceId: string,
    query: Record<string, unknown>,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.read");
    const instance = await this.loadInstance(caller.tenantId, instanceId);
    await this.access.assertInstanceVisible(caller, instance);
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    const rows = await this.database.db
      .selectFrom("workflow_cc_recipients")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("instance_id", "=", instance.id)
      .orderBy("created_at")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    const users = await this.projection.usersFor(
      caller.tenantId,
      pageRows.map((row) => row.user_id),
    );
    return {
      status: 200,
      body: {
        items: pageRows.map((row) => ({
          id: row.id,
          user: identityRef(users.get(row.user_id), row.user_id),
          addedAt: requiredIso(row.created_at),
          readAt: toIso(row.read_at),
        })),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  async markCcRead(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta?: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.read");
    const instance = await this.loadInstance(caller.tenantId, instanceId);
    await this.access.assertInstanceVisible(caller, instance);
    const input = asRecord(body);
    const ccIds = optionalStringArray(input.ccIds, "ccIds");
    if (!ccIds || ccIds.length === 0) {
      throw ApiError.badRequest("ccIds must contain at least one id");
    }
    await this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta?.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/cc/read`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/cc/read`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      await trx
        .updateTable("workflow_cc_recipients")
        .set({ status: "read", read_at: new Date() })
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .where("user_id", "=", caller.subject)
        .where("id", "in", ccIds)
        .execute();
      const response = { status: 204, body: null };
      await idempotency.complete(204, null, instance.id);
      return response;
    });
    return { status: 204, body: null };
  }

  /**
   * 管理动作：强制终止运行中的实例（failInstance 语义：fail 状态 + 取消任务/分支 + 事件）。
   * 与 outbox onError=fail 复用同一引擎路径，保证轨迹一致。
   */
  async terminate(caller: Caller, instanceId: string, body: unknown, meta?: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.terminate");
    const input = asRecord(body);
    const reason = typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim().slice(0, 500)
      : "administratively terminated";
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta?.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/terminate`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/terminate`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instanceId)
        .forUpdate()
        .executeTakeFirst();
      if (!instance) throw ApiError.notFound("Instance not found");
      if (instance.status !== "running") {
        throw ApiError.conflict(
          "INSTANCE_STATE_CONFLICT",
          `The instance is '${instance.status}' and cannot be terminated`,
        );
      }
      const now = new Date();
      await trx
        .updateTable("workflow_instances")
        .set({
          status: "failed",
          finished_at: now,
          updated_at: now,
          revision: instance.revision + 1,
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instance.id)
        .execute();
      instance.status = "failed";
      // J4-3：终态事件出进程——管理终止 → instance.failed（reason/actor 进 payload，区分集成耗尽与人工终止）
      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.failed", {
        reason: reason ?? "administratively terminated",
        actorId: caller.user.id,
        definitionVersionId: instance.definition_version_id,
      });
      await this.engine.onChildTerminal(trx, instance, "failed");
      await trx
        .updateTable("workflow_tasks")
        .set({ status: "cancelled", updated_at: now })
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .where("status", "=", "pending")
        .execute();
      await trx
        .updateTable("workflow_instance_branches")
        .set({ status: "cancelled", updated_at: now })
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .where("status", "in", ["active", "arrived"])
        .execute();
      const sequenceRow = await trx
        .selectFrom("workflow_instance_events")
        .select((eb) => eb.fn.max("sequence").as("sequence"))
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .executeTakeFirst();
      await trx
        .insertInto("workflow_instance_events")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          sequence: Number(sequenceRow?.sequence ?? 0) + 1,
          type: "cancelled",
          node_id: instance.current_node_id,
          task_id: null,
          actor_id: caller.user.id,
          actor_type: "user",
          payload: {
            summary: "Instance terminated by administrator",
            detail: { reason },
          },
          created_at: now,
        })
        .execute();
      const response = { status: 200, body: { id: instance.id, status: "failed" } } as ServiceResult;
      await idempotency.complete(200, response.body, instance.id);
      return response;
    });
  }

  /** 管理动作：挂起运行中的实例——冻结定时器、阻断审批动作，可恢复。 */
  async suspend(caller: Caller, instanceId: string, body: unknown, meta?: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.suspend");
    const input = asRecord(body);
    const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 500) : null;
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta?.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/suspend`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/suspend`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instanceId)
        .forUpdate()
        .executeTakeFirst();
      if (!instance) throw ApiError.notFound("Instance not found");
      if (instance.status !== "running") {
        throw ApiError.conflict(
          "INSTANCE_STATE_CONFLICT",
          `The instance is '${instance.status}' and cannot be suspended`,
        );
      }
      await trx
        .updateTable("workflow_instances")
        .set({ status: "suspended", updated_at: new Date(), revision: instance.revision + 1 })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instance.id)
        .execute();
      const sequenceRow = await trx
        .selectFrom("workflow_instance_events")
        .select((eb) => eb.fn.max("sequence").as("sequence"))
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .executeTakeFirst();
      await trx
        .insertInto("workflow_instance_events")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          sequence: Number(sequenceRow?.sequence ?? 0) + 1,
          type: "suspended",
          node_id: instance.current_node_id,
          task_id: null,
          actor_id: caller.user.id,
          actor_type: "user",
          payload: { summary: "Instance suspended", detail: { reason } },
          created_at: new Date(),
        })
        .execute();
      const response = { status: 200, body: { id: instance.id, status: "suspended" } } as ServiceResult;
      await idempotency.complete(200, response.body, instance.id);
      return response;
    });
  }

  /** 恢复挂起的实例；冻结中的定时器在下一轮自然继续。 */
  async resume(caller: Caller, instanceId: string, body: unknown, meta?: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.suspend");
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta?.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/resume`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/resume`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instanceId)
        .forUpdate()
        .executeTakeFirst();
      if (!instance) throw ApiError.notFound("Instance not found");
      if (instance.status !== "suspended") {
        throw ApiError.conflict(
          "INSTANCE_STATE_CONFLICT",
          `The instance is '${instance.status}' and cannot be resumed`,
        );
      }
      await trx
        .updateTable("workflow_instances")
        .set({ status: "running", updated_at: new Date(), revision: instance.revision + 1 })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instance.id)
        .execute();
      const sequenceRow = await trx
        .selectFrom("workflow_instance_events")
        .select((eb) => eb.fn.max("sequence").as("sequence"))
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .executeTakeFirst();
      await trx
        .insertInto("workflow_instance_events")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          sequence: Number(sequenceRow?.sequence ?? 0) + 1,
          type: "resumed",
          node_id: instance.current_node_id,
          task_id: null,
          actor_id: caller.user.id,
          actor_type: "user",
          payload: { summary: "Instance resumed" },
          created_at: new Date(),
        })
        .execute();
      const response = { status: 200, body: { id: instance.id, status: "running" } } as ServiceResult;
      await idempotency.complete(200, response.body, instance.id);
      return response;
    });
  }

  /**
   * 投递消息给停在消息等待节点（type=message）的运行中实例（message correlation）：
   * message 必须与等待节点配置一致（否则 MESSAGE_NOT_EXPECTED），body.data 浅合并进
   * instance.data 后按图继续推进。要求 workflow.instance.act 权限与实例可见性。
   */
  async deliverMessage(caller: Caller, instanceId: string, body: unknown, meta?: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const message = requireString(input.message, "message");
    const dataPatch = asRecord(input.data ?? {});
    const path = `/v1/instances/${instanceId}/messages`;
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta?.idempotencyKey,
        method: "POST",
        path,
        requestHash: requestHash("POST", path, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instanceId)
        .forUpdate()
        .executeTakeFirst();
      if (!instance) throw ApiError.notFound("Instance not found");
      const result = await this.deliverToInstance(
        trx,
        caller,
        instance,
        message,
        dataPatch,
        meta?.requestId ?? null,
      );
      const response = {
        status: 200,
        body: { id: instance.id, status: result.status, currentNodeId: result.currentNodeId },
      } as ServiceResult;
      await idempotency.complete(200, response.body, instance.id);
      return response;
    });
  }

  /**
   * 全局消息路由：按 businessKey 定位等待实例（无需 instanceId）。
   * 同一 (message, businessKey) 命中多个等待实例时按 started_at 最早的一个投递。
   */
  async deliverMessageGlobal(caller: Caller, message: string, body: unknown, meta?: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const businessKey = requireString(input.businessKey, "businessKey");
    const dataPatch = asRecord(input.data ?? {});
    const path = `/v1/messages/${encodeURIComponent(message)}`;
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta?.idempotencyKey,
        method: "POST",
        path,
        requestHash: requestHash("POST", path, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("business_key", "=", businessKey)
        .where("status", "=", "running")
        .orderBy("started_at")
        .forUpdate()
        .executeTakeFirst();
      if (!instance) {
        throw ApiError.notFound(
          `No running instance with business key '${businessKey}'`,
        );
      }
      const result = await this.deliverToInstance(
        trx,
        caller,
        instance,
        message,
        dataPatch,
        meta?.requestId ?? null,
      );
      const response = {
        status: 200,
        body: {
          id: instance.id,
          businessKey,
          status: result.status,
          currentNodeId: result.currentNodeId,
        },
      } as ServiceResult;
      await idempotency.complete(200, response.body, instance.id);
      return response;
    });
  }

  /** 投递内核：校验等待面 + 合并数据 + 事件 + 取消节点定时器 + 推进。 */
  private async deliverToInstance(
    trx: Transaction<Database>,
    caller: Caller,
    instance: Row<WorkflowInstanceTable>,
    message: string,
    dataPatch: Record<string, unknown>,
    requestId: string | null,
  ): Promise<{ status: "running" | "completed"; currentNodeId: string | null }> {
    if (instance.status !== "running") {
      throw ApiError.conflict(
        "INSTANCE_STATE_CONFLICT",
        `The instance is '${instance.status}' and cannot receive messages`,
      );
    }
    await this.access.assertInstanceVisible(caller, instance);
    const document = await this.documents.loadByVersionId(
      caller.tenantId,
      instance.definition_version_id,
      trx,
    );
    const node = instance.current_node_id
      ? document.graph.node(instance.current_node_id)
      : undefined;
    if (!node || node.type !== "message") {
      throw ApiError.conflict(
        "MESSAGE_NOT_EXPECTED",
        "The instance is not waiting at a message node",
      );
    }
    const config = node.config as { message?: unknown };
    if (config.message !== message) {
      throw ApiError.conflict(
        "MESSAGE_NOT_EXPECTED",
        `The instance waits for message '${String(config.message)}'`,
      );
    }
    const merged = {
      ...((instance.data ?? {}) as Record<string, unknown>),
      ...dataPatch,
    };
    await trx
      .updateTable("workflow_instances")
      .set({ data: merged, updated_at: new Date(), revision: instance.revision + 1 })
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", instance.id)
      .execute();
    instance.data = merged;
    await this.engine.appendEvent(trx, instance, {
      type: "message-received",
      nodeId: node.id,
      actorId: caller.user.id,
      actorType: "user",
      summary: `Message '${message}' received at ${node.name}`,
      detail: { message, keys: Object.keys(dataPatch), nodeName: node.name },
      requestId,
    });
    // 投递成功即取消该节点的 message 自动投递定时器（如有）。
    await this.engine.cancelNodeTimers(trx, caller.tenantId, instance.id, node.id);
    return await this.engine.advanceAfter(
      trx,
      instance,
      node.id,
      document,
      { id: caller.user.id, type: "user" },
      requestId,
    );
  }

  /**
   * 运行中实例迁移到同一定义的新已发布版本。保守策略：要求所有待办任务的
   * node_id 在目标图中存在（节点兼容），否则 422；成功后记录 migrated 事件。
   */
  async migrate(caller: Caller, instanceId: string, body: unknown, meta?: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.migrate");
    const input = asRecord(body);
    const targetVersion = requireString(input.targetVersion, "targetVersion");
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta?.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/migrate`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/migrate`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instanceId)
        .forUpdate()
        .executeTakeFirst();
      if (!instance) throw ApiError.notFound("Instance not found");
      if (instance.status !== "running" && instance.status !== "suspended") {
        throw ApiError.conflict(
          "INSTANCE_STATE_CONFLICT",
          `The instance is '${instance.status}' and cannot be migrated`,
        );
      }
      const target = await trx
        .selectFrom("workflow_definition_versions")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("definition_id", "=", instance.definition_id)
        .where("version", "=", targetVersion)
        .where("status", "=", "published")
        .executeTakeFirst();
      if (!target) {
        throw ApiError.notFound(`Published definition version '${targetVersion}' not found`);
      }
      if (target.id === instance.definition_version_id) {
        throw ApiError.conflict("SAME_VERSION", "The instance already runs this version");
      }
      const targetDefinition = target.definition as { nodes?: Array<{ id: string }> } | null;
      const targetNodeIds = new Set((targetDefinition?.nodes ?? []).map((node) => node.id));
      const pendingTasks = await trx
        .selectFrom("workflow_tasks")
        .select(["id", "node_id"])
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .where("status", "=", "pending")
        .execute();
      const missing = pendingTasks.filter((task) => !targetNodeIds.has(task.node_id));
      if (missing.length > 0) {
        throw ApiError.unprocessable(
          "MIGRATION_INCOMPATIBLE",
          `Target version has no node for pending task(s): ${missing.map((task) => task.node_id).join(", ")}`,
        );
      }
      const formVersion = await trx
        .selectFrom("workflow_definition_versions")
        .select("form_version_id")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", target.id)
        .executeTakeFirst();
      if (!formVersion?.form_version_id) {
        throw ApiError.unprocessable("MIGRATION_INCOMPATIBLE", "Target version has no pinned form");
      }
      await trx
        .updateTable("workflow_instances")
        .set({
          definition_version_id: target.id,
          definition_key: instance.definition_key,
          form_version_id: formVersion.form_version_id,
          updated_at: new Date(),
          revision: instance.revision + 1,
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instance.id)
        .execute();
      const sequenceRow = await trx
        .selectFrom("workflow_instance_events")
        .select((eb) => eb.fn.max("sequence").as("sequence"))
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .executeTakeFirst();
      await trx
        .insertInto("workflow_instance_events")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          sequence: Number(sequenceRow?.sequence ?? 0) + 1,
          type: "migrated",
          node_id: instance.current_node_id,
          task_id: null,
          actor_id: caller.user.id,
          actor_type: "user",
          payload: {
            summary: `Migrated to definition version ${targetVersion}`,
            detail: { from: instance.definition_version_id, to: target.id },
          },
          created_at: new Date(),
        })
        .execute();
      const response = {
        status: 200,
        body: { id: instance.id, definitionVersion: targetVersion, status: instance.status },
      } as ServiceResult;
      await idempotency.complete(200, response.body, instance.id);
      return response;
    });
  }

  /** 批量终止：逐个执行 terminate 语义，返回逐条结果，不因单条失败中断。 */
  async batchTerminate(caller: Caller, body: unknown): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.terminate");
    const input = asRecord(body);
    const ids = optionalStringArray(input.ids, "ids");
    if (!ids || ids.length === 0) {
      throw ApiError.badRequest("ids must contain at least one instance id");
    }
    if (ids.length > 100) {
      throw ApiError.badRequest("ids must contain at most 100 instance ids");
    }
    const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 500) : "administratively terminated";
    const results: Array<{ id: string; ok: boolean; status?: string; error?: string }> = [];
    for (const id of ids) {
      try {
        const result = await this.terminate(caller, id, { reason });
        results.push({ id, ok: true, status: (result.body as { status?: string }).status });
      } catch (error) {
        results.push({
          id,
          ok: false,
          error: error instanceof ApiError ? `${error.status} ${error.code}` : String(error),
        });
      }
    }
    return {
      status: 200,
      body: {
        results,
        terminated: results.filter((item) => item.ok).length,
        failed: results.filter((item) => !item.ok).length,
      },
    };
  }

  async inbox(caller: Caller, query: Record<string, unknown>): Promise<ServiceResult> {
    this.access.require(caller, "workflow.task.read");
    const bucket = optionalString(query.bucket) ?? "todo";
    if (bucket !== "todo" && bucket !== "done") {
      throw ApiError.badRequest(`Unknown task bucket '${bucket}'`);
    }
    const status = optionalString(query.status);
    if (status && !TASK_STATUSES.has(status)) {
      throw ApiError.badRequest(`Unknown task status '${status}'`);
    }
    const definitionKey = optionalString(query.definitionKey);
    const search = optionalString(query.q);
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);

    let builder = this.database.db
      .selectFrom("workflow_tasks")
      .innerJoin("workflow_instances", "workflow_instances.id", "workflow_tasks.instance_id")
      .selectAll("workflow_tasks")
      .where("workflow_tasks.tenant_id", "=", caller.tenantId);
    if (bucket === "todo") {
      builder = builder
        .where((eb) =>
          eb
            .or([
              eb("workflow_tasks.assignee_id", "=", caller.subject),
              eb.and([
                eb("workflow_tasks.candidate_group", "in", candidateGroupsFor(caller)),
                eb("workflow_tasks.assignee_id", "is", null),
              ]),
            ]),
        )
        .where("workflow_tasks.status", "=", "pending");
    } else {
      builder = builder
        .where((eb) =>
          eb.or([
            eb("workflow_tasks.completed_by", "=", caller.subject),
            eb.and([
              eb("workflow_tasks.assignee_id", "=", caller.subject),
              eb("workflow_tasks.status", "!=", "pending"),
            ]),
          ]),
        );
    }
    if (status) builder = builder.where("workflow_tasks.status", "=", status);
    if (definitionKey) {
      builder = builder.where("workflow_instances.definition_key", "=", definitionKey);
    }
    if (search) builder = builder.where("workflow_instances.title", "ilike", `%${search}%`);

    const rows = await builder
      .orderBy("workflow_tasks.created_at", "desc")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    const instanceIds = [...new Set(pageRows.map((row) => row.instance_id))];
    const instances = instanceIds.length
      ? await this.database.db
          .selectFrom("workflow_instances")
          .selectAll()
          .where("tenant_id", "=", caller.tenantId)
          .where("id", "in", instanceIds)
          .execute()
      : [];
    const instanceMap = new Map(instances.map((instance) => [instance.id, instance]));
    const grouped = new Map<string, Row<WorkflowTaskTable>[]>();
    for (const row of pageRows) {
      const list = grouped.get(row.instance_id) ?? [];
      list.push(row);
      grouped.set(row.instance_id, list);
    }
    const items: unknown[] = [];
    for (const [instanceId, tasks] of grouped) {
      const instance = instanceMap.get(instanceId);
      if (!instance) continue;
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
      );
      items.push(
        ...(await this.projection.taskSummaries(caller.tenantId, tasks, document, caller)),
      );
    }
    return {
      status: 200,
      body: { items, nextCursor: nextCursor(offset, limit, rows.length) },
    };
  }

  async taskDetail(caller: Caller, taskId: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.task.read");
    const task = await this.database.db
      .selectFrom("workflow_tasks")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", taskId)
      .executeTakeFirst();
    if (!task) throw ApiError.notFound("Task not found");
    if (task.assignee_id !== caller.subject && task.completed_by !== caller.subject) {
      throw ApiError.forbidden("The task does not belong to the caller");
    }
    const instance = await this.loadInstance(caller.tenantId, task.instance_id);
    const document = await this.documents.loadByVersionId(
      caller.tenantId,
      instance.definition_version_id,
    );
    return {
      status: 200,
      body: await this.projection.taskDetail(
        caller.tenantId,
        task,
        instance,
        document,
        caller,
      ),
    };
  }

  async workbench(caller: Caller): Promise<ServiceResult> {
    this.access.require(caller, "workflow.workbench.read");
    const todo = await this.database.db
      .selectFrom("workflow_tasks")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("status", "=", "pending")
      .where((eb) =>
        eb
          .or([
            eb("assignee_id", "=", caller.subject),
            eb.and([
              eb("candidate_group", "in", candidateGroupsFor(caller)),
              eb("assignee_id", "is", null),
            ]),
          ]),
      )
      .executeTakeFirst();
    const initiated = await this.database.db
      .selectFrom("workflow_instances")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("initiator_id", "=", caller.subject)
      .executeTakeFirst();
    const ccUnread = await this.database.db
      .selectFrom("workflow_cc_recipients")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("user_id", "=", caller.subject)
      .where("status", "=", "unread")
      .executeTakeFirst();
    const done = await this.database.db
      .selectFrom("workflow_tasks")
      .select((eb) => eb.fn.count("instance_id").distinct().as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("completed_by", "=", caller.subject)
      .where("status", "in", ["approved", "rejected", "transferred"])
      .executeTakeFirst();
    return {
      status: 200,
      body: {
        todo: Number(todo?.count ?? 0),
        initiated: Number(initiated?.count ?? 0),
        ccUnread: Number(ccUnread?.count ?? 0),
        done: Number(done?.count ?? 0),
        drafts: 0,
        generatedAt: new Date().toISOString(),
      },
    };
  }

  async loadInstance(tenantId: string, instanceId: string): Promise<Row<WorkflowInstanceTable>> {
    const instance = await this.database.db
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", instanceId)
      .executeTakeFirst();
    if (!instance) throw ApiError.notFound("Instance not found");
    return instance;
  }

  private async loadTasks(tenantId: string, instanceId: string): Promise<Row<WorkflowTaskTable>[]> {
    return this.database.db
      .selectFrom("workflow_tasks")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("instance_id", "=", instanceId)
      .orderBy("created_at")
      .execute();
  }

  private assertInitiator(caller: Caller, settings: { initiatorRoles?: string[]; allowAnyone?: boolean } | undefined): void {
    if (settings?.allowAnyone) return;
    const roles = settings?.initiatorRoles ?? [];
    if (roles.length === 0) return;
    const allowed = roles.some((role) => caller.user.roleCodes.includes(role));
    if (!allowed) {
      throw ApiError.forbidden(
        `The caller is not allowed to start this definition (requires one of: ${roles.join(", ")})`,
      );
    }
  }

  private async insertManualCc(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    caller: Caller,
    userIds: string[] | undefined,
    requestId: string | null,
  ): Promise<void> {
    if (!userIds || userIds.length === 0) return;
    const users = await this.directory.withExecutor(trx).listUsersByIds(instance.tenant_id, userIds);
    if (users.length === 0) return;
    const now = new Date();
    for (const user of users) {
      await trx
        .insertInto("workflow_cc_recipients")
        .values({
          id: uuidv7(),
          tenant_id: instance.tenant_id,
          instance_id: instance.id,
          node_id: "manual",
          user_id: user.id,
          status: "unread",
          created_at: now,
        })
        .onConflict((oc) =>
          oc.columns(["tenant_id", "instance_id", "node_id", "user_id"]).doNothing(),
        )
        .execute();
    }
    await this.engine.appendEvent(trx, instance, {
      type: "cc",
      nodeId: "manual",
      actorId: caller.user.id,
      actorType: "user",
      summary: "Manual CC recipients added",
      detail: { recipients: users.map((user) => user.id) },
      requestId,
    });
  }
}

/** 调用方的候选组标记：role:<code> 与 orgUnit:<id>，供认领池任务匹配。 */
function candidateGroupsFor(caller: Caller): string[] {
  const groups = caller.user.roleCodes.map((code) => `role:${code}`);
  for (const unit of caller.user.orgUnits) groups.push(`orgUnit:${unit.id}`);
  return groups.length > 0 ? groups : ["__none__"];
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw ApiError.badRequest(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw ApiError.badRequest(`${field} must be an array of strings`);
  }
  return value as string[];
}

function optionalDate(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw ApiError.badRequest("Invalid date filter");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw ApiError.badRequest("Invalid date filter");
  return date;
}

function evaluateString(
  expression: Expression | undefined,
  context: ExpressionContext,
): string | undefined {
  if (!expression) return undefined;
  try {
    const value = evaluateExpression(expression, context);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}
