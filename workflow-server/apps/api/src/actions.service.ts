import { Injectable } from "@nestjs/common";
import { uuidv7 } from "@workflow/persistence";
import type { Database, Row, WorkflowInstanceTable, WorkflowTaskTable } from "@workflow/persistence";
import { addIsoDuration, validateFormData } from "@workflow/engine";
import type { Transaction } from "kysely";
import { AccessService, type Caller } from "./access.service";
import { recordAudit } from "./audit";
import { ApiError } from "./common/errors";
import { asRecord, requestHash } from "./common/serialization";
import { DatabaseService } from "./database.service";
import { DirectoryService } from "./directory.service";
import { DocumentsService, type LoadedDocument } from "./documents.service";
import { EngineHostService, type AdvanceResult } from "./engine-host.service";
import { beginIdempotency, completeIdempotency } from "./idempotency";
import {
  identityRef, approvalConfig, nodeName } from "./mappers";
import { ProjectionService } from "./projection.service";
import type { RequestMeta, ServiceResult } from "./instances.service";

@Injectable()
export class ActionsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly documents: DocumentsService,
    private readonly engine: EngineHostService,
    private readonly access: AccessService,
    private readonly projection: ProjectionService,
    private readonly directory: DirectoryService,
  ) {}

  async approve(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const taskId = requireString(input.taskId, "taskId");
    const opinion = optionalString(input.opinion);
    const patch = input.formData === undefined ? undefined : asRecord(input.formData);

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/approve`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/approve`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );
      const task = await this.lockTask(trx, caller.tenantId, instanceId, taskId);
      await this.assertTaskActor(trx, caller, task);
      const config = approvalConfig(document.definition, task.node_id);
      if (config?.opinionRequired && !opinion) {
        throw ApiError.unprocessable(
          "OPINION_REQUIRED",
          `Node '${nodeName(document.definition, task.node_id) ?? task.node_id}' requires an opinion`,
        );
      }

      if (patch && Object.keys(patch).length > 0) {
        const writable = new Set(
          (config?.fieldPermissions ?? [])
            .filter((permission) => permission.access === "write")
            .map((permission) => permission.field),
        );
        for (const field of Object.keys(patch)) {
          if (!writable.has(field)) {
            throw ApiError.badRequest(`Field '${field}' is not editable at this node`);
          }
        }
        const merged = { ...instance.data, ...patch };
        const validation = validateFormData(document.form, merged, {
          context: { form: merged, vars: asRecord(instance.context) },
        });
        if (!validation.valid) {
          throw ApiError.unprocessable(
            "FORM_VALIDATION_FAILED",
            "Form data is invalid",
            validation.errors,
          );
        }
        instance.data = validation.data;
        await trx
          .updateTable("workflow_instances")
          .set({ data: validation.data, updated_at: new Date(), revision: instance.revision + 1 })
          .where("tenant_id", "=", caller.tenantId)
          .where("id", "=", instance.id)
          .execute();
        instance.revision += 1;
      }

      const now = new Date();
      await trx
        .insertInto("workflow_approvals")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          node_id: task.node_id,
          task_id: task.id,
          attempt: task.attempt,
          actor_id: caller.user.id,
          decision: "approve",
          target_node_id: null,
          opinion: opinion ?? null,
          data_patch: patch ?? null,
          created_at: now,
        })
        .execute();
      await trx
        .updateTable("workflow_tasks")
        .set({
          status: "approved",
          opinion: opinion ?? null,
          data_patch: patch ?? null,
          completed_at: now,
          completed_by: caller.user.id,
          updated_at: now,
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .execute();
      await this.engine.cancelTaskTimers(trx, caller.tenantId, task.id);

      const entry = await this.engine.appendEvent(trx, instance, {
        type: "approved",
        nodeId: task.node_id,
        taskId: task.id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `${nodeName(document.definition, task.node_id) ?? task.node_id}: approved by ${caller.user.name}`,
        detail: {
          nodeName: nodeName(document.definition, task.node_id),
          opinion: opinion ?? null,
          decision: "approve",
        },
        requestId: meta.requestId,
      });

      let createdTasks: Row<WorkflowTaskTable>[] = [];
      if (task.mode === "any") {
        await this.cancelSiblings(trx, caller.tenantId, task);
        const result = await this.engine.advanceAfter(
          trx,
          instance,
          task.node_id,
          document,
          { id: caller.user.id, type: "user" },
          meta.requestId,
          task.branch_id,
        );
        createdTasks = result.createdTasks;
      } else if (task.mode === "all") {
        const remaining = await trx
          .selectFrom("workflow_tasks")
          .select((eb) => eb.fn.count("id").as("count"))
          .where("tenant_id", "=", caller.tenantId)
          .where("instance_id", "=", instance.id)
          .where("node_id", "=", task.node_id)
          .where("attempt", "=", task.attempt)
          .where("status", "=", "pending")
          .executeTakeFirst();
        if (Number(remaining?.count ?? 0) === 0) {
          const result = await this.engine.advanceAfter(
            trx,
            instance,
            task.node_id,
            document,
            { id: caller.user.id, type: "user" },
            meta.requestId,
            task.branch_id,
          );
          createdTasks = result.createdTasks;
        } else {
          instance.updated_at = now;
          await trx
            .updateTable("workflow_instances")
            .set({ updated_at: now, revision: instance.revision + 1 })
            .where("tenant_id", "=", caller.tenantId)
            .where("id", "=", instance.id)
            .execute();
          instance.revision += 1;
        }
      } else {
        const result = await this.advanceSequence(
          trx,
          caller,
          instance,
          task,
          document,
          meta.requestId,
        );
        createdTasks = result.createdTasks;
      }

      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.task.approved", {
        taskId: task.id,
        nodeId: task.node_id,
        actorId: caller.user.id,
        instanceStatus: instance.status,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.approve",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { taskId: task.id, nodeId: task.node_id, status: instance.status },
        requestId: meta.requestId,
      });

      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        createdTasks,
        caller,
        task.id,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async reject(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const taskId = requireString(input.taskId, "taskId");
    const opinion = requireString(input.opinion, "opinion");
    const target = optionalString(input.targetNodeId);

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/reject`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/reject`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );
      const task = await this.lockTask(trx, caller.tenantId, instanceId, taskId);
      await this.assertTaskActor(trx, caller, task);
      const config = approvalConfig(document.definition, task.node_id);
      const allowedTargets = config?.rejectTargets ?? ["start"];
      if (target && !allowedTargets.includes(target)) {
        throw ApiError.unprocessable(
          "INVALID_REJECT_TARGET",
          `Node '${task.node_id}' cannot reject to '${target}'`,
        );
      }

      const now = new Date();
      await trx
        .insertInto("workflow_approvals")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          node_id: task.node_id,
          task_id: task.id,
          attempt: task.attempt,
          actor_id: caller.user.id,
          decision: "reject",
          target_node_id: target ?? null,
          opinion,
          data_patch: null,
          created_at: now,
        })
        .execute();
      await trx
        .updateTable("workflow_tasks")
        .set({
          status: "rejected",
          opinion,
          completed_at: now,
          completed_by: caller.user.id,
          updated_at: now,
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .execute();
      await this.engine.cancelTaskTimers(trx, caller.tenantId, task.id);

      const entry = await this.engine.appendEvent(trx, instance, {
        type: "rejected",
        nodeId: task.node_id,
        taskId: task.id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `${nodeName(document.definition, task.node_id) ?? task.node_id}: rejected by ${caller.user.name}`,
        detail: {
          nodeName: nodeName(document.definition, task.node_id),
          opinion,
          targetNodeId: target ?? null,
        },
        requestId: meta.requestId,
      });

      let createdTasks: Row<WorkflowTaskTable>[] = [];
      if (target && target !== "start") {
        const targetNode = document.graph.node(target);
        if (!targetNode || targetNode.type !== "approval") {
          throw ApiError.unprocessable(
            "INVALID_REJECT_TARGET",
            `Reject target '${target}' is not an approval node`,
          );
        }
        await this.cancelPending(trx, caller.tenantId, instance.id);
        await this.engine.cancelBranches(trx, caller.tenantId, instance.id);
        instance.attempt += 1;
        instance.status = "running";
        instance.revision += 1;
        instance.updated_at = now;
        await trx
          .updateTable("workflow_instances")
          .set({
            attempt: instance.attempt,
            status: "running",
            revision: instance.revision,
            updated_at: now,
          })
          .where("tenant_id", "=", caller.tenantId)
          .where("id", "=", instance.id)
          .execute();
        const result = await this.engine.enterNode(
          trx,
          instance,
          targetNode,
          document,
          { id: caller.user.id, type: "user" },
          meta.requestId,
        );
        createdTasks = result.createdTasks;
      } else {
        await this.cancelPending(trx, caller.tenantId, instance.id);
        await this.engine.cancelBranches(trx, caller.tenantId, instance.id);
        await trx
          .updateTable("workflow_instances")
          .set({
            status: "rejected",
            finished_at: now,
            updated_at: now,
            revision: instance.revision + 1,
          })
          .where("tenant_id", "=", caller.tenantId)
          .where("id", "=", instance.id)
          .execute();
        instance.status = "rejected";
        instance.finished_at = now;
        instance.revision += 1;
        await this.engine.onChildTerminal(trx, instance, "rejected");
      }

      await this.engine.enqueue(
        trx,
        caller.tenantId,
        instance.id,
        target ? "instance.rolled_back" : "instance.rejected",
        { taskId: task.id, nodeId: task.node_id, targetNodeId: target ?? null },
      );
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.reject",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { taskId: task.id, nodeId: task.node_id, status: instance.status, target },
        requestId: meta.requestId,
      });

      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        createdTasks,
        caller,
        task.id,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async withdraw(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.withdraw");
    const input = asRecord(body);
    const reason = optionalString(input.reason) ?? "Withdrawn by initiator";

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/withdraw`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/withdraw`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      if (instance.initiator_id !== caller.subject) {
        throw ApiError.forbidden("Only the initiator can withdraw this instance");
      }
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );
      const settings = document.definition.settings ?? {};
      if (settings.allowWithdraw === false || settings.withdrawPolicy === "never") {
        throw ApiError.conflict("INSTANCE_STATE_CONFLICT", "Withdrawal is disabled for this definition");
      }
      if (settings.withdrawPolicy === "beforeFirstApproval") {
        const approval = await trx
          .selectFrom("workflow_approvals")
          .select("id")
          .where("tenant_id", "=", caller.tenantId)
          .where("instance_id", "=", instance.id)
          .where("attempt", "=", instance.attempt)
          .where("decision", "in", ["approve", "reject"])
          .executeTakeFirst();
        if (approval) {
          throw ApiError.conflict(
            "INSTANCE_STATE_CONFLICT",
            "The instance has already been approved and can no longer be withdrawn",
          );
        }
      }

      const now = new Date();
      await this.cancelPending(trx, caller.tenantId, instance.id);
      await this.engine.cancelBranches(trx, caller.tenantId, instance.id);
      await trx
        .updateTable("workflow_instances")
        .set({
          status: "withdrawn",
          finished_at: now,
          updated_at: now,
          revision: instance.revision + 1,
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instance.id)
        .execute();
      instance.status = "withdrawn";
      instance.finished_at = now;
      instance.revision += 1;
      await this.engine.onChildTerminal(trx, instance, "withdrawn");

      const entry = await this.engine.appendEvent(trx, instance, {
        type: "withdrawn",
        actorId: caller.user.id,
        actorType: "user",
        summary: `Withdrawn by ${caller.user.name}`,
        detail: { reason },
        requestId: meta.requestId,
      });
      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.withdrawn", {
        reason,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.withdraw",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { status: instance.status, reason },
        requestId: meta.requestId,
      });

      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        [],
        caller,
        null,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async cancel(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.cancel");
    const input = asRecord(body);
    const reason = requireString(input.reason, "reason");

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/cancel`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/cancel`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      const isInitiator = instance.initiator_id === caller.subject;
      const isAdmin = this.access.hasTenantScope(caller, "workflow.instance");
      if (!isInitiator && !isAdmin) {
        throw ApiError.forbidden("Only the initiator or an administrator can cancel this instance");
      }
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );

      const now = new Date();
      await this.cancelPending(trx, caller.tenantId, instance.id);
      await this.engine.cancelBranches(trx, caller.tenantId, instance.id);
      await trx
        .updateTable("workflow_instances")
        .set({
          status: "cancelled",
          finished_at: now,
          updated_at: now,
          revision: instance.revision + 1,
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", instance.id)
        .execute();
      instance.status = "cancelled";
      instance.finished_at = now;
      instance.revision += 1;
      await this.engine.onChildTerminal(trx, instance, "cancelled");

      const entry = await this.engine.appendEvent(trx, instance, {
        type: "cancelled",
        actorId: caller.user.id,
        actorType: "user",
        summary: `Cancelled by ${caller.user.name}`,
        detail: { reason },
        requestId: meta.requestId,
      });
      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.cancelled", {
        reason,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.cancel",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { status: instance.status, reason },
        requestId: meta.requestId,
      });

      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        [],
        caller,
        null,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async transfer(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const taskId = requireString(input.taskId, "taskId");
    const toUserId = requireString(input.toUserId, "toUserId");
    const opinion = optionalString(input.opinion);

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/transfer`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/transfer`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );
      const task = await this.lockTask(trx, caller.tenantId, instanceId, taskId);
      await this.assertTaskActor(trx, caller, task);
      const config = approvalConfig(document.definition, task.node_id);
      if (!config?.operations?.transfer) {
        throw ApiError.conflict("OPERATION_NOT_ALLOWED", "Transfer is not enabled for this node");
      }
      const target = await this.directory.withExecutor(trx).getUser(caller.tenantId, toUserId);
      if (!target || target.status !== "active") {
        throw ApiError.unprocessable("INVALID_TRANSFER_TARGET", "The transfer target is not active");
      }
      if (target.id === task.assignee_id) {
        throw ApiError.badRequest("Cannot transfer a task to its current assignee");
      }

      const now = new Date();
      await trx
        .updateTable("workflow_tasks")
        .set({ status: "cancelled", decision: "transferred", updated_at: now })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .execute();
      const replacement = await trx
        .insertInto("workflow_tasks")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          branch_id: task.branch_id,
          node_id: task.node_id,
          attempt: task.attempt,
          task_type: task.task_type,
          status: "pending",
          assignee_id: target.id,
          assignee_role: task.assignee_role,
          mode: task.mode,
          sequence_index: task.sequence_index,
          assignment: { ...asRecord(task.assignment), transferredFrom: task.assignee_id },
          decision: null,
          opinion: null,
          data_patch: null,
          supersedes_task_id: task.id,
          activated_at: now,
          due_at: task.due_at,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.engine.cancelTaskTimers(trx, caller.tenantId, task.id);
      if (config?.timeout && replacement.due_at) {
        await this.engine.scheduleTimeout(
          trx,
          instance,
          task.node_id,
          replacement,
          config.timeout,
          new Date(replacement.due_at),
        );
      }
      const entry = await this.engine.appendEvent(trx, instance, {
        type: "transferred",
        nodeId: task.node_id,
        taskId: task.id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `${nodeName(document.definition, task.node_id) ?? task.node_id}: transferred to ${target.name}`,
        detail: { from: task.assignee_id, to: target.id, opinion: opinion ?? null },
        requestId: meta.requestId,
      });
      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.task.transferred", {
        taskId: task.id,
        to: target.id,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.transfer",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { taskId: task.id, from: task.assignee_id, to: target.id },
        requestId: meta.requestId,
      });
      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        [replacement],
        caller,
        task.id,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async addSignatory(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const taskId = requireString(input.taskId, "taskId");
    const userIds = stringArray(input.userIds, "userIds");
    const opinion = optionalString(input.opinion);

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/add-signatory`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/add-signatory`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );
      const task = await this.lockTask(trx, caller.tenantId, instanceId, taskId);
      await this.assertTaskActor(trx, caller, task);
      const config = approvalConfig(document.definition, task.node_id);
      if (!config?.operations?.addSignatory) {
        throw ApiError.conflict("OPERATION_NOT_ALLOWED", "Add signatory is not enabled for this node");
      }
      const users = await this.directory
        .withExecutor(trx)
        .listUsersByIds(caller.tenantId, userIds);
      if (users.length === 0) {
        throw ApiError.unprocessable("INVALID_SIGNATORY", "No active users were resolved");
      }
      const assignment = asRecord(task.assignment);
      const pool = Array.isArray(assignment.pool)
        ? assignment.pool.filter((id): id is string => typeof id === "string")
        : [task.assignee_id];
      const nextPool = [...new Set([...pool, ...users.map((user) => user.id)])];
      const added = nextPool.length - pool.length;
      if (added === 0) {
        throw ApiError.conflict("SIGNATORY_EXISTS", "All selected users are already signatories");
      }
      const total = Number(assignment.total ?? pool.length) + added;
      const now = new Date();
      await trx
        .updateTable("workflow_tasks")
        .set({ assignment: { ...assignment, pool: nextPool, total }, updated_at: now })
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .where("node_id", "=", task.node_id)
        .where("attempt", "=", task.attempt)
        .execute();

      const created: Row<WorkflowTaskTable>[] = [];
      if (task.mode !== "sequence") {
        for (const [index, user] of users.entries()) {
          const createdTask = await trx
            .insertInto("workflow_tasks")
            .values({
              id: uuidv7(),
              tenant_id: caller.tenantId,
              instance_id: instance.id,
              branch_id: task.branch_id,
              node_id: task.node_id,
              attempt: task.attempt,
              task_type: "approve",
              status: "pending",
              assignee_id: user.id,
              assignee_role: task.assignee_role,
              mode: task.mode,
              sequence_index: pool.length + index,
              assignment: { ...assignment, pool: nextPool, total },
              activated_at: now,
              due_at: task.due_at,
              created_at: now,
              updated_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          if (config?.timeout && createdTask.due_at) {
            await this.engine.scheduleTimeout(
              trx,
              instance,
              task.node_id,
              createdTask,
              config.timeout,
              new Date(createdTask.due_at),
            );
          }
          created.push(createdTask);
        }
      }
      const entry = await this.engine.appendEvent(trx, instance, {
        type: "add-signatory",
        nodeId: task.node_id,
        taskId: task.id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `${nodeName(document.definition, task.node_id) ?? task.node_id}: added ${users.map((user) => user.name).join(", ")}`,
        detail: {
          userIds: users.map((user) => user.id),
          opinion: opinion ?? null,
        },
        requestId: meta.requestId,
      });
      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.task.signatory-added", {
        taskId: task.id,
        userIds: users.map((user) => user.id),
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.add-signatory",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { taskId: task.id, userIds: users.map((user) => user.id) },
        requestId: meta.requestId,
      });
      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        created,
        caller,
        task.id,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async removeSignatory(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const taskId = requireString(input.taskId, "taskId");
    const userId = requireString(input.userId, "userId");
    const opinion = optionalString(input.opinion);

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/remove-signatory`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/remove-signatory`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );
      const task = await this.lockTask(trx, caller.tenantId, instanceId, taskId);
      await this.assertTaskActor(trx, caller, task);
      const config = approvalConfig(document.definition, task.node_id);
      if (!config?.operations?.removeSignatory) {
        throw ApiError.conflict("OPERATION_NOT_ALLOWED", "Remove signatory is not enabled for this node");
      }
      if (userId === caller.subject) {
        throw ApiError.badRequest("Cannot remove the current assignee");
      }
      const assignment = asRecord(task.assignment);
      const pool = Array.isArray(assignment.pool)
        ? assignment.pool.filter((id): id is string => typeof id === "string")
        : [task.assignee_id];
      if (!pool.includes(userId)) {
        throw ApiError.notFound("The user is not a signatory of this node");
      }
      if (pool.length <= 1) {
        throw ApiError.conflict("LAST_SIGNATORY", "At least one signatory must remain");
      }
      const now = new Date();
      if (task.mode === "sequence") {
        const nextPool = pool.filter((id) => id !== userId);
        await trx
          .updateTable("workflow_tasks")
          .set({ assignment: { ...assignment, pool: nextPool, total: nextPool.length }, updated_at: now })
          .where("tenant_id", "=", caller.tenantId)
          .where("instance_id", "=", instance.id)
          .where("node_id", "=", task.node_id)
          .where("attempt", "=", task.attempt)
          .execute();
      } else {
        const target = await trx
          .selectFrom("workflow_tasks")
          .selectAll()
          .where("tenant_id", "=", caller.tenantId)
          .where("instance_id", "=", instance.id)
          .where("node_id", "=", task.node_id)
          .where("attempt", "=", task.attempt)
          .where("assignee_id", "=", userId)
          .where("status", "=", "pending")
          .executeTakeFirst();
        if (!target) throw ApiError.notFound("The pending signatory task was not found");
        await trx
          .updateTable("workflow_tasks")
          .set({ status: "cancelled", updated_at: now })
          .where("tenant_id", "=", caller.tenantId)
          .where("id", "=", target.id)
          .execute();
        await trx
          .updateTable("workflow_tasks")
          .set({ assignment: { ...assignment, pool: pool.filter((id) => id !== userId), total: pool.length - 1 }, updated_at: now })
          .where("tenant_id", "=", caller.tenantId)
          .where("instance_id", "=", instance.id)
          .where("node_id", "=", task.node_id)
          .where("attempt", "=", task.attempt)
          .execute();
      }
      const entry = await this.engine.appendEvent(trx, instance, {
        type: "remove-signatory",
        nodeId: task.node_id,
        taskId: task.id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `${nodeName(document.definition, task.node_id) ?? task.node_id}: removed signatory`,
        detail: { userId, opinion: opinion ?? null },
        requestId: meta.requestId,
      });
      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.task.signatory-removed", {
        taskId: task.id,
        userId,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.remove-signatory",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { taskId: task.id, userId },
        requestId: meta.requestId,
      });
      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        [],
        caller,
        task.id,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async withdrawApproval(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    const input = asRecord(body);
    const taskId = requireString(input.taskId, "taskId");
    const opinion = optionalString(input.opinion);

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/withdraw-approval`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/withdraw-approval`, body),
      });
      if (idempotency.replay) return idempotency.replay;

      const instance = await this.lockInstance(trx, caller.tenantId, instanceId);
      this.assertRunning(instance);
      const document = await this.documents.loadByVersionId(
        caller.tenantId,
        instance.definition_version_id,
        trx,
      );
      const task = await this.lockTask(trx, caller.tenantId, instanceId, taskId);
      if (task.assignee_id !== caller.subject) {
        throw ApiError.conflict("NOT_PENDING_APPROVER", "Only the approver can withdraw this approval");
      }
      if (task.status !== "approved") {
        throw ApiError.conflict("TASK_NOT_APPROVED", "Only an approved task can be withdrawn");
      }
      if (instance.current_node_id !== task.node_id || task.attempt !== instance.attempt) {
        throw ApiError.conflict(
          "INSTANCE_STATE_CONFLICT",
          "The workflow has already advanced past this approval",
        );
      }
      const now = new Date();
      await trx
        .insertInto("workflow_approvals")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          node_id: task.node_id,
          task_id: task.id,
          attempt: task.attempt,
          actor_id: caller.user.id,
          decision: "withdraw-approval",
          target_node_id: null,
          opinion: opinion ?? null,
          data_patch: null,
          created_at: now,
        })
        .execute();
      await trx
        .updateTable("workflow_tasks")
        .set({
          status: "pending",
          decision: null,
          opinion: null,
          completed_at: null,
          completed_by: null,
          updated_at: now,
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .execute();
      const entry = await this.engine.appendEvent(trx, instance, {
        type: "withdraw-approval",
        nodeId: task.node_id,
        taskId: task.id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `${nodeName(document.definition, task.node_id) ?? task.node_id}: approval withdrawn by ${caller.user.name}`,
        detail: { opinion: opinion ?? null },
        requestId: meta.requestId,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.withdraw-approval",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { taskId: task.id, nodeId: task.node_id },
        requestId: meta.requestId,
      });
      const refreshed = await trx
        .selectFrom("workflow_tasks")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      const receipt = await this.projection.receipt(
        caller.tenantId,
        instance,
        document,
        entry,
        [refreshed],
        caller,
        task.id,
        trx,
      );
      await idempotency.complete(200, receipt, instance.id);
      return { status: 200, body: receipt };
    });
  }

  async comment(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.comment");
    const input = asRecord(body);
    const content = requireString(input.content, "content");
    if (content.length > 5000) throw ApiError.badRequest("content is too long");
    const instance = await this.database.db
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", instanceId)
      .executeTakeFirst();
    if (!instance) throw ApiError.notFound("Instance not found");
    await this.access.assertInstanceVisible(caller, instance);
    await this.requireSettingEnabled(instance, "allowComment", "comment");
    const result = await this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/comments`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/comments`, body),
      });
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult, entry: null };
      const now = new Date();
      const commentId = uuidv7();
      await trx
        .insertInto("workflow_comments")
        .values({
          id: commentId,
          tenant_id: caller.tenantId,
          instance_id: instance.id,
          node_id: instance.current_node_id,
          task_id: null,
          author_id: caller.user.id,
          content,
          mentions: [],
          created_at: now,
        })
        .execute();
      const entry = await this.engine.appendEvent(trx, instance, {
        type: "comment",
        nodeId: instance.current_node_id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `Commented by ${caller.user.name}`,
        detail: { commentId, content },
        requestId: meta.requestId,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.comment",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        after: { commentId },
        requestId: meta.requestId,
      });
      return { replay: null, entry };
    });
    if (result.replay) return result.replay;
    const [timeline] = await this.projection.timelineEntries(caller.tenantId, [result.entry!]);
    if (meta.idempotencyKey) {
      await completeIdempotency(this.database.db, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        status: 201,
        body: timeline,
        resourceId: instance.id,
      });
    }
    return { status: 201, body: timeline };
  }

  async urge(
    caller: Caller,
    instanceId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.urge");
    const instance = await this.database.db
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", instanceId)
      .executeTakeFirst();
    if (!instance) throw ApiError.notFound("Instance not found");
    await this.access.assertInstanceVisible(caller, instance);
    if (instance.status !== "running") {
      throw ApiError.conflict("INSTANCE_STATE_CONFLICT", "Only a running instance can be urged");
    }
    await this.requireSettingEnabled(instance, "allowUrge", "urge");
    const input = asRecord(body);
    const message = optionalString(input.message) ?? null;
    await this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/instances/${instanceId}/actions/urge`,
        requestHash: requestHash("POST", `/v1/instances/${instanceId}/actions/urge`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      // 限流在幂等预留之后判定，同一 Idempotency-Key 的重放不会重复计数。
      const recent = await trx
        .selectFrom("workflow_instance_events")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("instance_id", "=", instance.id)
        .where("type", "=", "urge")
        .where("actor_id", "=", caller.user.id)
        .where("created_at", ">=", new Date(Date.now() - 5 * 60 * 1000))
        .executeTakeFirst();
      if (recent) throw new ApiError(429, "RATE_LIMITED", "Urge can be sent once every 5 minutes");
      await this.engine.appendEvent(trx, instance, {
        type: "urge",
        nodeId: instance.current_node_id,
        actorId: caller.user.id,
        actorType: "user",
        summary: `Urged by ${caller.user.name}`,
        detail: { message },
        requestId: meta.requestId,
      });
      await this.engine.enqueue(trx, caller.tenantId, instance.id, "instance.urged", {
        actorId: caller.user.id,
        message,
      });
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.urge",
        resourceType: "workflow_instance",
        resourceId: instance.id,
        requestId: meta.requestId,
      });
      const response = { status: 204, body: null } as ServiceResult;
      await idempotency.complete(204, null, instance.id);
      return response;
    });
    return { status: 204, body: null };
  }

  /**
   * Definition-level switches (`settings.allowUrge` / `settings.allowComment`,
   * both default true) gate the urge and comment actions at runtime.
   */
  private async requireSettingEnabled(
    instance: Row<WorkflowInstanceTable>,
    key: "allowUrge" | "allowComment",
    action: "urge" | "comment",
  ): Promise<void> {
    const row = await this.database.db
      .selectFrom("workflow_definition_versions")
      .select("definition")
      .where("tenant_id", "=", instance.tenant_id)
      .where("id", "=", instance.definition_version_id)
      .executeTakeFirst();
    const settings = (row?.definition as { settings?: Record<string, unknown> } | undefined)
      ?.settings;
    if (settings?.[key] === false) {
      throw new ApiError(
        403,
        action === "urge" ? "URGE_DISABLED" : "COMMENT_DISABLED",
        `${action === "urge" ? "Urge" : "Comment"} is disabled for this definition`,
      );
    }
  }

  private async lockInstance(
    trx: Transaction<Database>,
    tenantId: string,
    instanceId: string,
  ): Promise<Row<WorkflowInstanceTable>> {
    const instance = await trx
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", instanceId)
      .forUpdate()
      .executeTakeFirst();
    if (!instance) throw ApiError.notFound("Instance not found");
    return instance;
  }

  private async lockTask(
    trx: Transaction<Database>,
    tenantId: string,
    instanceId: string,
    taskId: string,
  ): Promise<Row<WorkflowTaskTable>> {
    const task = await trx
      .selectFrom("workflow_tasks")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("instance_id", "=", instanceId)
      .where("id", "=", taskId)
      .forUpdate()
      .executeTakeFirst();
    if (!task) throw ApiError.notFound("Task not found");
    return task;
  }

  private assertRunning(instance: Row<WorkflowInstanceTable>): void {
    if (instance.status !== "running") {
      throw ApiError.conflict(
        "INSTANCE_STATE_CONFLICT",
        `The instance is '${instance.status}' and cannot be acted on`,
      );
    }
  }

  /**
   * 任务行动作守卫（认领池感知）：固定受派人必须本人；未认领的池任务要求
   * 调用方属于候选池，通过后自动认领（assignee/claimed_at 落库）；其余一律拒绝。
   */
  private async assertTaskActor(
    trx: Transaction<Database>,
    caller: Caller,
    task: Row<WorkflowTaskTable>,
  ): Promise<void> {
    if (task.assignee_id !== caller.subject) {
      if (!task.candidate_group || task.assignee_id !== null) {
        throw ApiError.conflict(
          "NOT_PENDING_APPROVER",
          "The caller is not the assignee of this task",
        );
      }
      if (!this.isPoolMember(caller, task.candidate_group)) {
        throw ApiError.conflict(
          "NOT_PENDING_APPROVER",
          "The caller is not in the claim pool of this task",
        );
      }
      const now = new Date();
      task.assignee_id = caller.subject;
      task.claimed_at = now;
      await trx
        .updateTable("workflow_tasks")
        .set({ assignee_id: caller.subject, claimed_at: now, updated_at: now })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .execute();
    }
  }

  /** caller 的目录身份是否命中候选组（role:<code> / orgUnit:<id>）。 */
  private isPoolMember(caller: Caller, candidateGroup: string): boolean {
    if (candidateGroup.startsWith("role:")) {
      return caller.user.roleCodes.includes(candidateGroup.slice("role:".length));
    }
    if (candidateGroup.startsWith("orgUnit:")) {
      const unitId = candidateGroup.slice("orgUnit:".length);
      return caller.user.orgUnits.some((unit) => unit.id === unitId);
    }
    return false;
  }

  /** 认领池任务认领：仅候选池成员可认领未认领的池任务。 */
  async claim(caller: Caller, taskId: string, meta: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/tasks/${taskId}/claim`,
        requestHash: requestHash("POST", `/v1/tasks/${taskId}/claim`, {}),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const task = await trx
        .selectFrom("workflow_tasks")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", taskId)
        .forUpdate()
        .executeTakeFirst();
      if (!task) throw ApiError.notFound("Task not found");
      if (!task.candidate_group) {
        throw ApiError.conflict("TASK_NOT_CLAIMABLE", "The task is not a claim-pool task");
      }
      if (task.assignee_id !== null) {
        throw ApiError.conflict("TASK_ALREADY_CLAIMED", "The task has already been claimed");
      }
      if (!this.isPoolMember(caller, task.candidate_group)) {
        throw ApiError.conflict(
          "NOT_PENDING_APPROVER",
          "The caller is not in the claim pool of this task",
        );
      }
      const now = new Date();
      await trx
        .updateTable("workflow_tasks")
        .set({ assignee_id: caller.subject, claimed_at: now, updated_at: now })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .execute();
      task.assignee_id = caller.subject;
      task.claimed_at = now;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.instance_id)
        .executeTakeFirst();
      if (instance) {
        await this.engine.appendEvent(trx, instance, {
          type: "task-claimed",
          nodeId: task.node_id,
          taskId: task.id,
          actorId: caller.user.id,
          actorType: "user",
          summary: `${caller.user.name} claimed the task`,
          detail: { candidateGroup: task.candidate_group },
          requestId: meta.requestId,
        });
      }
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.claim",
        resourceType: "workflow_task",
        resourceId: task.id,
        after: { taskId: task.id, candidateGroup: task.candidate_group },
        requestId: meta.requestId,
      });
      const response = {
        status: 200,
        body: { id: task.id, assignee: identityRef(caller.user, caller.subject), claimedAt: now.toISOString() },
      } as ServiceResult;
      await idempotency.complete(200, response.body, task.instance_id);
      return response;
    });
  }

  /** 认领池任务退认：仅当前认领人可退。 */
  async unclaim(caller: Caller, taskId: string, meta: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.act");
    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/tasks/${taskId}/unclaim`,
        requestHash: requestHash("POST", `/v1/tasks/${taskId}/unclaim`, {}),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;
      const task = await trx
        .selectFrom("workflow_tasks")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", taskId)
        .forUpdate()
        .executeTakeFirst();
      if (!task) throw ApiError.notFound("Task not found");
      if (!task.candidate_group) {
        throw ApiError.conflict("TASK_NOT_CLAIMABLE", "The task is not a claim-pool task");
      }
      if (task.assignee_id !== caller.subject || task.status !== "pending") {
        throw ApiError.conflict(
          "TASK_ALREADY_CLAIMED",
          "Only the current claimee of a pending task can unclaim it",
        );
      }
      const now = new Date();
      await trx
        .updateTable("workflow_tasks")
        .set({ assignee_id: null, claimed_at: null, updated_at: now })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.id)
        .execute();
      task.assignee_id = null;
      task.claimed_at = null;
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", task.instance_id)
        .executeTakeFirst();
      if (instance) {
        await this.engine.appendEvent(trx, instance, {
          type: "task-unclaimed",
          nodeId: task.node_id,
          taskId: task.id,
          actorId: caller.user.id,
          actorType: "user",
          summary: `${caller.user.name} released the claim`,
          detail: { candidateGroup: task.candidate_group },
          requestId: meta.requestId,
        });
      }
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.task.unclaim",
        resourceType: "workflow_task",
        resourceId: task.id,
        after: { taskId: task.id },
        requestId: meta.requestId,
      });
      const response = {
        status: 200,
        body: { id: task.id, assignee: null, claimedAt: null },
      } as ServiceResult;
      await idempotency.complete(200, response.body, task.instance_id);
      return response;
    });
  }


  private async cancelSiblings(
    trx: Transaction<Database>,
    tenantId: string,
    task: Row<WorkflowTaskTable>,
  ): Promise<void> {
    await trx
      .updateTable("workflow_tasks")
      .set({ status: "cancelled", updated_at: new Date() })
      .where("tenant_id", "=", tenantId)
      .where("instance_id", "=", task.instance_id)
      .where("node_id", "=", task.node_id)
      .where("attempt", "=", task.attempt)
      .where("status", "=", "pending")
      .where("id", "!=", task.id)
      .execute();
  }

  private async cancelPending(
    trx: Transaction<Database>,
    tenantId: string,
    instanceId: string,
  ): Promise<void> {
    await trx
      .updateTable("workflow_tasks")
      .set({ status: "cancelled", updated_at: new Date() })
      .where("tenant_id", "=", tenantId)
      .where("instance_id", "=", instanceId)
      .where("status", "=", "pending")
      .execute();
  }

  private async advanceSequence(
    trx: Transaction<Database>,
    caller: Caller,
    instance: Row<WorkflowInstanceTable>,
    task: Row<WorkflowTaskTable>,
    document: LoadedDocument,
    requestId: string | null,
  ): Promise<AdvanceResult> {
    const assignment = asRecord(task.assignment);
    const pool = Array.isArray(assignment.pool)
      ? assignment.pool.filter((id): id is string => typeof id === "string")
      : task.assignee_id
      ? [task.assignee_id]
      : [];
    const nextIndex = task.sequence_index + 1;
    if (nextIndex >= pool.length) {
      return this.engine.advanceAfter(
        trx,
        instance,
        task.node_id,
        document,
        { id: caller.user.id, type: "user" },
        requestId,
        task.branch_id,
      );
    }
    const [nextUser] = await this.directory.withExecutor(trx).listUsersByIds(instance.tenant_id, [
      pool[nextIndex],
    ]);
    if (!nextUser) {
      throw ApiError.unprocessable(
        "NO_ASSIGNEE",
        `Sequence assignee '${pool[nextIndex]}' is no longer active`,
      );
    }
    const now = new Date();
    const config = approvalConfig(document.definition, task.node_id);
    const dueAt = config?.timeout ? addIsoDuration(now, config.timeout.after) : null;
    const nextTask = await trx
      .insertInto("workflow_tasks")
      .values({
        id: uuidv7(),
        tenant_id: instance.tenant_id,
        instance_id: instance.id,
        branch_id: task.branch_id,
        node_id: task.node_id,
        attempt: task.attempt,
        task_type: "approve",
        status: "pending",
        assignee_id: nextUser.id,
        assignee_role: task.assignee_role,
        mode: task.mode,
        sequence_index: nextIndex,
        assignment: {
          ...assignment,
          sequenceIndex: nextIndex,
        },
        activated_at: now,
        due_at: dueAt,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (config?.timeout && dueAt) {
      await this.engine.scheduleTimeout(
        trx,
        instance,
        task.node_id,
        nextTask,
        config.timeout,
        dueAt,
      );
    }
    await this.engine.appendEvent(trx, instance, {
      type: "task-created",
      nodeId: task.node_id,
      taskId: nextTask.id,
      actorId: caller.user.id,
      actorType: "system",
      summary: `${nodeName(document.definition, task.node_id) ?? task.node_id} awaits ${nextUser.name}`,
      detail: {
        nodeName: nodeName(document.definition, task.node_id),
        mode: task.mode,
        assignees: [{ id: nextUser.id, name: nextUser.name }],
      },
      requestId,
    });
    return {
      status: "running",
      currentNodeId: task.node_id,
      completedAt: null,
      createdTasks: [nextTask],
      ccRecipients: [],
    };
  }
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

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string")) {
    throw ApiError.badRequest(`${field} must be a non-empty array of strings`);
  }
  return value as string[];
}
