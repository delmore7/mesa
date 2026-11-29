import {
  addIsoDuration,
  evaluateBoolean,
  type ApprovalConfig,
  type ClaimPool,
  type ApprovalTimeout,
  type AssigneeRef,
  type CcConfig,
  type DefinitionGraph,
  type ExpressionContext,
  type IntegrationConfig,
  type JoinConfig,
  type MessageConfig,
  type SubprocessConfig,
  type WorkflowNode,
} from "@workflow/engine";
import { uuidv7 } from "@workflow/persistence";
import type {
  Database,
  Row,
  WorkflowInstanceBranchTable,
  WorkflowInstanceEventTable,
  WorkflowInstanceTable,
  WorkflowTaskTable,
} from "@workflow/persistence";
import type { DirectoryUser } from "@workflow/providers";
import type { Transaction } from "kysely";
import { Injectable } from "@nestjs/common";
import { ApiError } from "./common/errors";
import { DirectoryService } from "./directory.service";
import { ExpressionsService } from "./expressions.service";
import { NotificationChannelService } from "./notification-channel.service";
import { CalendarService } from "./calendar.service";
import { DelegationService } from "./delegation.service";
import { DocumentsService } from "./documents.service";
import type { LoadedDocument } from "./documents.service";
import { ProviderConfigService, type ProviderKind } from "./provider-config.service";

export interface AdvanceActor {
  id: string | null;
  type: "user" | "system" | "provider";
}

export interface AdvanceResult {
  status: "running" | "completed";
  currentNodeId: string | null;
  completedAt: Date | null;
  createdTasks: Row<WorkflowTaskTable>[];
  ccRecipients: string[];
}

export interface EventInput {
  type: string;
  nodeId?: string | null;
  taskId?: string | null;
  actorId?: string | null;
  actorType?: "user" | "system" | "provider";
  summary: string;
  detail?: Record<string, unknown>;
  requestId?: string | null;
}

@Injectable()
export class EngineHostService {
  constructor(
    private readonly directory: DirectoryService,
    private readonly expressions: ExpressionsService,
    private readonly notifications: NotificationChannelService,
    private readonly providers: ProviderConfigService,
    private readonly documents: DocumentsService,
    private readonly calendar: CalendarService,
    private readonly delegations: DelegationService,
  ) {}

  async advanceFrom(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    startNodeId: string,
    document: LoadedDocument,
    actor: AdvanceActor,
    requestId: string | null,
    branchId: string | null = null,
  ): Promise<AdvanceResult> {
    const context = this.contextFor(instance);
    const branch = branchId
      ? await this.requireBranch(trx, instance.tenant_id, instance.id, branchId)
      : null;
    let node = document.graph.requireNode(startNodeId);
    const createdTasks: Row<WorkflowTaskTable>[] = [];
    const ccRecipients: string[] = [];
    const conditionFailures: Array<{ edgeId: string; fromNodeId: string; message: string }> = [];
    let guard = 0;

    while (true) {
      guard += 1;
      if (guard > 512) {
        throw ApiError.unprocessable("DEFINITION_LOOP", "Definition traversal exceeded 512 nodes");
      }

      await this.moveTo(trx, instance, node.id, branch);

      if (node.type === "cc") {
        const config = node.config as CcConfig;
        const recipients = await this.resolveRecipientRefs(
          trx,
          instance.tenant_id,
          config.recipients,
          instance.data,
          instance.initiator_id,
        );
        if (recipients.length > 0) {
          const now = new Date();
          for (const recipient of recipients) {
            await trx
              .insertInto("workflow_cc_recipients")
              .values({
                id: uuidv7(),
                tenant_id: instance.tenant_id,
                instance_id: instance.id,
                node_id: node.id,
                user_id: recipient.id,
                status: "unread",
                created_at: now,
              })
              .onConflict((oc) =>
                oc.columns(["tenant_id", "instance_id", "node_id", "user_id"]).doNothing(),
              )
              .execute();
            ccRecipients.push(recipient.id);
          }
          await this.appendEvent(trx, instance, {
            type: "cc",
            nodeId: node.id,
            actorId: actor.id,
            actorType: actor.type,
            summary: `CC at ${node.name}`,
            detail: { recipients: recipients.map((recipient) => recipient.id), nodeName: node.name },
            requestId,
          });
        }
        node = this.nextNode(document, node.id, context, conditionFailures);
        continue;
      }

      if (node.type === "condition" || node.type === "start") {
        node = this.nextNode(document, node.id, context, conditionFailures);
        continue;
      }

      if (node.type === "approval") {
        const config = node.config as ApprovalConfig;
        if (config.claimPool?.value) {
          // 认领池：单条待办不带固定审批人落池（candidate_group），池成员认领后处理。
          const pool = await this.resolveClaimPool(trx, instance.tenant_id, config.claimPool);
          if (pool.members.length === 0) {
            throw ApiError.unprocessable(
              "NO_ASSIGNEE",
              `Claim pool '${node.name}' resolved no candidates`,
            );
          }
          const poolNow = new Date();
          const dueAtPool = config.timeout
            ? await this.calendar.resolveDueAt(
                trx,
                instance.tenant_id,
                poolNow,
                config.timeout.after,
                document.definition.settings?.businessCalendar === true,
              )
            : null;
          const task = await trx
            .insertInto("workflow_tasks")
            .values({
              id: uuidv7(),
              tenant_id: instance.tenant_id,
              instance_id: instance.id,
              branch_id: branch?.id ?? null,
              node_id: node.id,
              attempt: instance.attempt,
              task_type: "approve",
              status: "pending",
              assignee_id: null,
              assignee_role: null,
              candidate_group: `${config.claimPool.source}:${config.claimPool.value}`,
              claimed_at: null,
              mode: "any",
              sequence_index: 0,
              assignment: {
                source: "claimPool",
                claimPool: config.claimPool,
                resolvedAt: poolNow.toISOString(),
                total: pool.members.length,
                pool: pool.members.map((member) => member.id),
              },
              activated_at: poolNow,
              due_at: dueAtPool,
              created_at: poolNow,
              updated_at: poolNow,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          if (config.timeout && dueAtPool) {
            await this.scheduleTimeout(trx, instance, node.id, task, config.timeout, dueAtPool);
          }
          createdTasks.push(task);
          await this.appendEvent(trx, instance, {
            type: "task-created",
            nodeId: node.id,
            taskId: task.id,
            actorId: actor.id,
            actorType: actor.type,
            summary: `${node.name} awaits claim by ${config.claimPool.source}:${config.claimPool.value} (${pool.members.length} candidates)`,
            detail: {
              nodeName: node.name,
              claimPool: config.claimPool,
              candidates: pool.members.map((member) => ({ id: member.id, name: member.name })),
            },
            requestId,
          });
          await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
          return {
            status: "running",
            currentNodeId: node.id,
            completedAt: null,
            createdTasks,
            ccRecipients,
          };
        }
        let assignees = await this.resolveAssignee(trx, instance, config.assignee);

        if (assignees.length === 0) {
          const policy = config.noAssigneePolicy ?? "block";
          if (policy === "admin") {
            assignees = await this.directory.withExecutor(trx).listUsersByIds(
              instance.tenant_id,
              config.adminFallbackUserIds ?? [],
            );
            if (assignees.length === 0) {
              throw ApiError.unprocessable(
                "NO_ASSIGNEE",
                `Node '${node.name}' has no assignee and no admin fallback`,
              );
            }
          } else if (policy === "skip" || policy === "autoApprove") {
            await this.appendEvent(trx, instance, {
              type: "approved",
              nodeId: node.id,
              actorType: "system",
              summary: `${node.name} skipped: no assignee`,
              detail: { automatic: true, reason: "no-assignee", nodeName: node.name },
              requestId,
            });
            node = this.nextNode(document, node.id, context, conditionFailures);
            continue;
          } else {
            throw ApiError.unprocessable(
              "NO_ASSIGNEE",
              `Node '${node.name}' resolved no assignee`,
            );
          }
        }

        const uniqueAssignees = assignees.filter(
          (assignee, index) => assignees.findIndex((item) => item.id === assignee.id) === index,
        );
        // 代理委托：任务创建时把命中生效规则的受派人改派给代理人（单跳，规则侧禁止自委托）。
        const delegations = await this.delegations.resolveForAssignees(
          trx,
          instance.tenant_id,
          uniqueAssignees.map((assignee) => assignee.id),
          document.definition.key,
        );
        if (delegations.size > 0) {
          const byId = new Map(uniqueAssignees.map((assignee) => [assignee.id, assignee]));
          for (const [principalId, agent] of delegations) {
            const principal = byId.get(principalId);
            if (!principal) continue;
            principal.id = agent.id;
            principal.name = agent.name;
            principal.avatarUrl = agent.avatarUrl ?? null;
          }
          // 两个受派人委托给同一代理人时收敛为单条任务。
          const deduped = uniqueAssignees.filter(
            (assignee, index) =>
              uniqueAssignees.findIndex((item) => item.id === assignee.id) === index,
          );
          uniqueAssignees.length = 0;
          uniqueAssignees.push(...deduped);
        }
        const onlyInitiator =
          uniqueAssignees.length === 1 && uniqueAssignees[0].id === instance.initiator_id;
        const samePersonPolicy = config.samePersonPolicy ?? "allow";
        if (onlyInitiator && samePersonPolicy !== "allow") {
          if (samePersonPolicy === "block") {
            throw ApiError.unprocessable(
              "SAME_PERSON_BLOCKED",
              `Node '${node.name}' only resolves the applicant`,
            );
          }
          await this.appendEvent(trx, instance, {
            type: "approved",
            nodeId: node.id,
            actorType: "system",
            summary: `${node.name} auto-approved: applicant is the only approver`,
            detail: { automatic: true, reason: "same-person", nodeName: node.name },
            requestId,
          });
          node = this.nextNode(document, node.id, context, conditionFailures);
          continue;
        }

        const mode = config.mode;
        const now = new Date();
        const dueAt = config.timeout
          ? await this.calendar.resolveDueAt(
              trx,
              instance.tenant_id,
              now,
              config.timeout.after,
              document.definition.settings?.businessCalendar === true,
            )
          : null;
        const pool = uniqueAssignees.map((assignee) => assignee.id);
        const assignment = {
          source: config.assignee.source,
          resolvedAt: now.toISOString(),
          total: pool.length,
          pool,
        };
        const toCreate = mode === "sequence" ? uniqueAssignees.slice(0, 1) : uniqueAssignees;
        for (const [index, assignee] of toCreate.entries()) {
          const task = await trx
            .insertInto("workflow_tasks")
            .values({
              id: uuidv7(),
              tenant_id: instance.tenant_id,
              instance_id: instance.id,
              branch_id: branch?.id ?? null,
              node_id: node.id,
              attempt: instance.attempt,
              task_type: "approve",
              status: "pending",
              assignee_id: assignee.id,
              assignee_role: config.assignee.source === "role" ? config.assignee.value ?? null : null,
              mode,
              sequence_index: index,
              assignment: {
                ...assignment,
                sequenceIndex: index,
              },
              activated_at: now,
              due_at: dueAt,
              created_at: now,
              updated_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          if (config.timeout && dueAt) {
            await this.scheduleTimeout(trx, instance, node.id, task, config.timeout, dueAt);
          }
          createdTasks.push(task);
        }
        await this.appendEvent(trx, instance, {
          type: "task-created",
          nodeId: node.id,
          taskId: createdTasks[0]?.id ?? null,
          actorId: actor.id,
          actorType: actor.type,
          summary: `${node.name} awaits ${uniqueAssignees.map((item) => item.name).join(", ")}`,
          detail: {
            nodeName: node.name,
            mode,
            assignees: uniqueAssignees.map((assignee) => ({
              id: assignee.id,
              name: assignee.name,
            })),
          },
          requestId,
        });
        await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
        return {
          status: "running",
          currentNodeId: node.id,
          completedAt: null,
          createdTasks,
          ccRecipients,
        };
      }

      if (node.type === "end") {
        if (branch) {
          await trx
            .updateTable("workflow_instance_branches")
            .set({ status: "completed", current_node_id: node.id, updated_at: new Date() })
            .where("tenant_id", "=", instance.tenant_id)
            .where("id", "=", branch.id)
            .execute();
          await this.appendEvent(trx, instance, {
            type: "branch-completed",
            nodeId: node.id,
            actorId: actor.id,
            actorType: actor.type,
            summary: `Branch reached ${node.name}`,
            detail: { branchId: branch.id, forkNodeId: branch.fork_node_id },
            requestId,
          });
          const remaining = await trx
            .selectFrom("workflow_instance_branches")
            .select((eb) => eb.fn.count("id").as("count"))
            .where("tenant_id", "=", instance.tenant_id)
            .where("instance_id", "=", instance.id)
            .where("fork_node_id", "=", branch.fork_node_id)
            .where("attempt", "=", branch.attempt)
            .where("status", "in", ["active", "arrived"])
            .executeTakeFirst();
          if (Number(remaining?.count ?? 0) > 0) {
            return {
              status: "running",
              currentNodeId: node.id,
              completedAt: null,
              createdTasks,
              ccRecipients,
            };
          }
        }
        const now = new Date();
        await trx
          .updateTable("workflow_instances")
          .set({
            status: "completed",
            current_node_id: node.id,
            finished_at: now,
            updated_at: now,
            revision: instance.revision + 1,
          })
          .where("tenant_id", "=", instance.tenant_id)
          .where("id", "=", instance.id)
          .execute();
        instance.status = "completed";
        instance.current_node_id = node.id;
        instance.finished_at = now;
        await this.appendEvent(trx, instance, {
          type: "completed",
          nodeId: node.id,
          actorId: actor.id,
          actorType: actor.type,
          summary: "Workflow completed",
          detail: { nodeName: node.name },
          requestId,
        });
        // J4-3：终态事件出进程——completed 走 outbox 信封（与 rejected/withdrawn/cancelled 同构，
        // 投递由 OutboxWorker.deliver 兜底分支按 webhook-envelope v1 发出）
        await this.enqueue(trx, instance.tenant_id, instance.id, "instance.completed", {
          businessKey: instance.business_key,
          definitionVersionId: instance.definition_version_id,
          nodeName: node.name,
        });
        await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
        // 子流程子实例同步/异步到达终态都经此统一通知父实例（onChildTerminal
        // 内部只对 parent_instance_id 非空的实例生效）。
        await this.onChildTerminal(trx, instance, "completed");
        return {
          status: "completed",
          currentNodeId: node.id,
          completedAt: now,
          createdTasks,
          ccRecipients,
        };
      }

      if (node.type === "parallel") {
        return this.forkParallel(trx, instance, node, document, actor, requestId, branch);
      }

      if (node.type === "join") {
        if (!branch) {
          node = this.nextNode(document, node.id, context, conditionFailures);
          continue;
        }
        const advanced = await this.arriveAtJoin(
          trx,
          instance,
          branch,
          node,
          document,
          actor,
          requestId,
        );
        if (advanced) {
          await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
          return advanced;
        }
        await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
        return {
          status: "running",
          currentNodeId: node.id,
          completedAt: null,
          createdTasks,
          ccRecipients,
        };
      }

      if (node.type === "integration") {
        const waitForDelivery = await this.dispatchIntegration(
          trx,
          instance,
          node,
          (node.config ?? {}) as IntegrationConfig,
          actor,
          requestId,
          branch,
        );
        if (waitForDelivery) {
          await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
          return {
            status: "running",
            currentNodeId: node.id,
            completedAt: null,
            createdTasks,
            ccRecipients,
          };
        }
        node = this.nextNode(document, node.id, context, conditionFailures);
        continue;
      }

      if (node.type === "message") {
        // 中间消息等待（correlation）：实例保持 running 停在该节点，
        // 由 POST /v1/instances/{id}/messages（或全局路由）投递匹配消息后继续推进。
        // 配置 timeoutAfter 时挂一条 message 定时器，到点自动投递本节点消息。
        const config = node.config as MessageConfig;
        if (config.timeoutAfter) {
          const fireAt = await this.calendar.resolveDueAt(
            trx,
            instance.tenant_id,
            new Date(),
            config.timeoutAfter,
            document.definition.settings?.businessCalendar === true,
          );
          if (fireAt) {
            await trx
              .insertInto("workflow_timers")
              .values({
                id: uuidv7(),
                tenant_id: instance.tenant_id,
                instance_id: instance.id,
                node_id: node.id,
                task_id: null,
                kind: "timeout",
                fire_at: fireAt,
                status: "pending",
                attempts: 0,
                payload: {
                  action: "deliver-message",
                  message: config.message,
                  after: config.timeoutAfter,
                },
                created_at: new Date(),
              })
              .execute();
          }
        }
        await this.appendEvent(trx, instance, {
          type: "message-wait",
          nodeId: node.id,
          actorType: "system",
          summary: `${node.name} waits for message '${config.message}'`,
          detail: { message: config.message, nodeName: node.name },
          requestId,
        });
        await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
        return {
          status: "running",
          currentNodeId: node.id,
          completedAt: null,
          createdTasks,
          ccRecipients,
        };
      }

      if (node.type === "subprocess") {
        // 启动子实例并挂起等待；子实例到达终态（含同步完成）经 end-node 的
        // onChildTerminal 钩子回写 outputField 并推进父实例。
        await this.startSubprocess(
          trx,
          instance,
          node,
          document,
          actor,
          requestId,
          branch,
        );
        await this.flushConditionFailures(trx, instance, conditionFailures, requestId);
        return {
          status: "running",
          currentNodeId: node.id,
          completedAt: null,
          createdTasks,
          ccRecipients,
        };
      }

      throw ApiError.unprocessable("UNSUPPORTED_NODE", `Unknown node type '${node.type}'`);
    }
  }

  async enterNode(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    node: WorkflowNode,
    document: LoadedDocument,
    actor: AdvanceActor,
    requestId: string | null,
    branchId: string | null = null,
  ): Promise<AdvanceResult> {
    return this.advanceFrom(trx, instance, node.id, document, actor, requestId, branchId);
  }

  async advanceAfter(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    fromNodeId: string,
    document: LoadedDocument,
    actor: AdvanceActor,
    requestId: string | null,
    branchId: string | null = null,
  ): Promise<AdvanceResult> {
    const next = document.graph.next(fromNodeId, this.contextFor(instance));
    return this.advanceFrom(trx, instance, next.id, document, actor, requestId, branchId);
  }

  private async dispatchIntegration(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    node: WorkflowNode,
    config: IntegrationConfig,
    actor: AdvanceActor,
    requestId: string | null,
    branch: Row<WorkflowInstanceBranchTable> | null,
  ): Promise<boolean> {
    if (!config.channel || !config.endpoint) {
      throw ApiError.unprocessable("INTEGRATION_CONFIG", `Integration node '${node.name}' is incomplete`);
    }
    if (config.channel !== "event") assertIntegrationEndpoint(config.endpoint);
    let body: unknown = {
      instanceId: instance.id,
      definitionKey: instance.definition_key,
      nodeId: node.id,
      data: instance.data,
    };
    if (config.body?.source) {
      const evaluated = await this.expressions.evaluate(
        config.body.source,
        this.contextFor(instance) as Record<string, unknown>,
      );
      if (evaluated.errors.length > 0) {
        throw ApiError.unprocessable(
          "INTEGRATION_EXPRESSION",
          `Integration body expression failed: ${evaluated.errors[0].message}`,
        );
      }
      body = evaluated.value;
    }
    await this.enqueue(trx, instance.tenant_id, instance.id, "integration.dispatch", {
      integration: {
        nodeId: node.id,
        nodeName: node.name,
        channel: config.channel,
        endpoint: config.endpoint,
        method: config.method ?? "POST",
        headers: config.headers ?? {},
        body,
        onError: config.onError ?? "fail",
        retry: config.retry ?? { maxAttempts: 3, backoffMs: 1000 },
        timeoutMs: Math.min(Math.max(config.timeoutMs ?? 10000, 100), 120_000),
        branchId: branch?.id ?? null,
        waitForDelivery: config.channel !== "event",
      },
    });
    await this.appendEvent(trx, instance, {
      type: "integration-dispatched",
      nodeId: node.id,
      actorId: actor.id,
      actorType: actor.type,
      summary: `${node.name}: ${config.channel} queued`,
      detail: {
        nodeName: node.name,
        channel: config.channel,
        endpoint: config.endpoint,
        onError: config.onError ?? "fail",
      },
      requestId,
    });
    return config.channel !== "event";
  }

  private nextNode(
    document: LoadedDocument,
    nodeId: string,
    context: ExpressionContext,
    failures: Array<{ edgeId: string; fromNodeId: string; message: string }>,
  ): WorkflowNode {
    return document.graph.next(nodeId, context, (edge, error) => {
      failures.push({ edgeId: edge.id, fromNodeId: nodeId, message: error.message });
    });
  }

  /** 条件求值失败不再静默：落一条 condition-failed 实例事件供运维检索。 */
  private async flushConditionFailures(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    failures: Array<{ edgeId: string; fromNodeId: string; message: string }>,
    requestId: string | null,
  ): Promise<void> {
    if (failures.length === 0) return;
    await this.appendEvent(trx, instance, {
      type: "condition-failed",
      nodeId: failures[0]!.fromNodeId,
      actorId: null,
      actorType: "system",
      summary: `条件表达式求值失败 ${failures.length} 次，已按默认边继续`,
      detail: { failures: failures.slice(0, 10) },
      requestId,
    });
    failures.length = 0;
  }

  private async forkParallel(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    node: WorkflowNode,
    document: LoadedDocument,
    actor: AdvanceActor,
    requestId: string | null,
    parentBranch: Row<WorkflowInstanceBranchTable> | null,
  ): Promise<AdvanceResult> {
    const edges = document.graph.outgoing(node.id);
    if (edges.length < 2) {
      throw ApiError.unprocessable("PARALLEL_BRANCHES", `Parallel node '${node.name}' needs at least two outgoing edges`);
    }
    const targets = edges.map((edge) => document.graph.requireNode(edge.target));
    const joins = targets.map((target) => this.findJoinAfter(document.graph, target.id));
    const joinIds = new Set(joins.filter((id): id is string => Boolean(id)));
    if (joinIds.size !== 1 || joins.some((id) => !id)) {
      throw ApiError.unprocessable(
        "PARALLEL_JOIN_MISMATCH",
        `Parallel node '${node.name}' must converge on exactly one join node`,
      );
    }
    const now = new Date();
    const branchIds: Array<Row<WorkflowInstanceBranchTable>> = [];
    // 包容分支语义：出边条件按序求值，仅激活为真的分支；无条件出边恒激活。
    // 全部未激活且无 default 出边时拒绝（INCLUSIVE_NO_ACTIVE_BRANCH）。
    const context = this.contextFor(instance);
    const activated: Array<{ edge: (typeof edges)[number]; target: WorkflowNode }> = [];
    for (const edge of edges) {
      const target = document.graph.requireNode(edge.target);
      if (!edge.condition) {
        activated.push({ edge, target });
        continue;
      }
      let passed = false;
      try {
        passed = evaluateBoolean(edge.condition, context);
      } catch (error) {
        // 条件求值失败按假处理并落 condition-failed 事件（与边选择语义一致）。
        await this.appendEvent(trx, instance, {
          type: "condition-failed",
          nodeId: node.id,
          actorId: actor.id,
          actorType: actor.type,
          summary: `Branch condition failed on edge '${edge.id}'`,
          detail: { edgeId: edge.id, forkNodeId: node.id, message: (error as Error).message },
          requestId,
        });
      }
      if (passed) activated.push({ edge, target });
    }
    if (activated.length === 0) {
      throw ApiError.unprocessable(
        "INCLUSIVE_NO_ACTIVE_BRANCH",
        `Parallel node '${node.name}' has no active branch: all outgoing conditions evaluated false without a default edge`,
      );
    }
    for (const { target } of activated) {
      const branch = await trx
        .insertInto("workflow_instance_branches")
        .values({
          id: uuidv7(),
          tenant_id: instance.tenant_id,
          instance_id: instance.id,
          fork_node_id: node.id,
          join_node_id: joins[0]!,
          branch_node_id: target.id,
          parent_branch_id: parentBranch?.id ?? null,
          current_node_id: target.id,
          status: "active",
          attempt: instance.attempt,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      branchIds.push(branch);
    }
    await this.appendEvent(trx, instance, {
      type: "parallel-forked",
      nodeId: node.id,
      actorId: actor.id,
      actorType: actor.type,
      summary: `${node.name}: ${branchIds.length} branches`,
      detail: {
        joinNodeId: joins[0],
        parentBranchId: parentBranch?.id ?? null,
        branches: branchIds.map((branch) => ({
          id: branch.id,
          nodeId: branch.branch_node_id,
        })),
      },
      requestId,
    });

    const createdTasks: Row<WorkflowTaskTable>[] = [];
    const ccRecipients: string[] = [];
    for (const branch of branchIds) {
      const fresh = await trx
        .selectFrom("workflow_instance_branches")
        .select("status")
        .where("tenant_id", "=", instance.tenant_id)
        .where("id", "=", branch.id)
        .executeTakeFirst();
      if (fresh?.status !== "active") continue;
      const result = await this.advanceFrom(
        trx,
        instance,
        branch.branch_node_id,
        document,
        actor,
        requestId,
        branch.id,
      );
      createdTasks.push(...result.createdTasks);
      ccRecipients.push(...result.ccRecipients);
      if (result.status === "completed") return result;
    }
    return {
      status: "running",
      currentNodeId: instance.current_node_id,
      completedAt: null,
      createdTasks,
      ccRecipients,
    };
  }

  private async arriveAtJoin(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    branch: Row<WorkflowInstanceBranchTable>,
    node: WorkflowNode,
    document: LoadedDocument,
    actor: AdvanceActor,
    requestId: string | null,
  ): Promise<AdvanceResult | null> {
    const now = new Date();
    await trx
      .updateTable("workflow_instance_branches")
      .set({ status: "arrived", current_node_id: node.id, updated_at: now })
      .where("tenant_id", "=", instance.tenant_id)
      .where("id", "=", branch.id)
      .execute();
    branch.status = "arrived";
    branch.current_node_id = node.id;

    let siblingQuery = trx
      .selectFrom("workflow_instance_branches")
      .selectAll()
      .where("tenant_id", "=", instance.tenant_id)
      .where("instance_id", "=", instance.id)
      .where("fork_node_id", "=", branch.fork_node_id)
      .where("attempt", "=", branch.attempt);
    siblingQuery = branch.parent_branch_id
      ? siblingQuery.where("parent_branch_id", "=", branch.parent_branch_id)
      : siblingQuery.where("parent_branch_id", "is", null);
    const branches = await siblingQuery.execute();
    const arrived = branches.filter(
      (item) => item.status === "arrived" || item.status === "completed",
    ).length;
    const mode = ((node.config ?? {}) as JoinConfig).mode ?? "all";
    const ready = mode === "any" || arrived >= branches.length;

    if (!ready) {
      await this.appendEvent(trx, instance, {
        type: "join-waiting",
        nodeId: node.id,
        actorId: actor.id,
        actorType: actor.type,
        summary: `${node.name}: waiting (${arrived}/${branches.length})`,
        detail: { branchId: branch.id, arrived, total: branches.length, mode },
        requestId,
      });
      return null;
    }

    const others = branches.filter((item) => item.id !== branch.id);
    if (mode === "any" && others.length > 0) {
      const ids = others.map((item) => item.id);
      await trx
        .updateTable("workflow_instance_branches")
        .set({ status: "cancelled", updated_at: now })
        .where("tenant_id", "=", instance.tenant_id)
        .where("id", "in", ids)
        .execute();
      await trx
        .updateTable("workflow_tasks")
        .set({ status: "cancelled", updated_at: now })
        .where("tenant_id", "=", instance.tenant_id)
        .where("branch_id", "in", ids)
        .where("status", "=", "pending")
        .execute();
    }
    await trx
      .updateTable("workflow_instance_branches")
      .set({ status: "completed", current_node_id: node.id, updated_at: now })
      .where("tenant_id", "=", instance.tenant_id)
      .where("id", "=", branch.id)
      .execute();
    await trx
      .updateTable("workflow_instances")
      .set({ current_node_id: node.id, updated_at: now })
      .where("tenant_id", "=", instance.tenant_id)
      .where("id", "=", instance.id)
      .execute();
    instance.current_node_id = node.id;
    await this.appendEvent(trx, instance, {
      type: "join-completed",
      nodeId: node.id,
      actorId: actor.id,
      actorType: actor.type,
      summary: `${node.name}: ${mode} join completed`,
      detail: { branchId: branch.id, mode, arrived, total: branches.length },
      requestId,
    });
    const next = document.graph.next(node.id, this.contextFor(instance));
    if (branch.parent_branch_id) {
      const parent = await trx
        .selectFrom("workflow_instance_branches")
        .selectAll()
        .where("tenant_id", "=", instance.tenant_id)
        .where("id", "=", branch.parent_branch_id)
        .executeTakeFirst();
      if (!parent || parent.status !== "active") {
        return {
          status: "running",
          currentNodeId: instance.current_node_id,
          completedAt: null,
          createdTasks: [],
          ccRecipients: [],
        };
      }
      await trx
        .updateTable("workflow_instance_branches")
        .set({ current_node_id: node.id, updated_at: now })
        .where("tenant_id", "=", instance.tenant_id)
        .where("id", "=", parent.id)
        .execute();
      parent.current_node_id = node.id;
      return this.advanceFrom(trx, instance, next.id, document, actor, requestId, parent.id);
    }
    return this.advanceFrom(trx, instance, next.id, document, actor, requestId);
  }

  private findJoinForFork(graph: DefinitionGraph, forkNodeId: string): string | null {
    const targets = graph.outgoing(forkNodeId).map((edge) => edge.target);
    const joins = targets.map((target) => this.findJoinAfter(graph, target));
    const ids = new Set(joins.filter((id): id is string => Boolean(id)));
    return ids.size === 1 && joins.every(Boolean) ? joins[0]! : null;
  }

  private findJoinAfter(graph: DefinitionGraph, startNodeId: string, depth = 0): string | null {
    if (depth > 16) return null;
    const queue = [startNodeId];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const node = graph.requireNode(id);
      if (node.type === "join") return id;
      if (node.type === "parallel") {
        const inner = this.findJoinForFork(graph, id);
        if (!inner) return null;
        for (const edge of graph.outgoing(inner)) queue.push(edge.target);
        continue;
      }
      for (const edge of graph.outgoing(id)) queue.push(edge.target);
    }
    return null;
  }


  private async requireBranch(
    trx: Transaction<Database>,
    tenantId: string,
    instanceId: string,
    branchId: string,
  ): Promise<Row<WorkflowInstanceBranchTable>> {
    const branch = await trx
      .selectFrom("workflow_instance_branches")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("instance_id", "=", instanceId)
      .where("id", "=", branchId)
      .executeTakeFirst();
    if (!branch || branch.status !== "active") {
      throw ApiError.conflict("BRANCH_NOT_ACTIVE", "The parallel branch is no longer active");
    }
    return branch;
  }

  async cancelBranches(
    trx: Transaction<Database>,
    tenantId: string,
    instanceId: string,
  ): Promise<void> {
    await trx
      .updateTable("workflow_instance_branches")
      .set({ status: "cancelled", updated_at: new Date() })
      .where("tenant_id", "=", tenantId)
      .where("instance_id", "=", instanceId)
      .where("status", "in", ["active", "arrived"])
      .execute();
  }

  async scheduleTimeout(
    trx: Transaction<Database>,
    instance: Pick<Row<WorkflowInstanceTable>, "id" | "tenant_id">,
    nodeId: string,
    task: Pick<Row<WorkflowTaskTable>, "id">,
    timeout: ApprovalTimeout,
    fireAt: Date,
  ): Promise<void> {
    await trx
      .insertInto("workflow_timers")
      .values({
        id: uuidv7(),
        tenant_id: instance.tenant_id,
        instance_id: instance.id,
        node_id: nodeId,
        task_id: task.id,
        kind: "timeout",
        fire_at: fireAt,
        status: "pending",
        attempts: 0,
        payload: {
          action: timeout.action,
          after: timeout.after,
          escalateTo: timeout.escalateTo ?? null,
          maxReminders: timeout.maxReminders ?? 3,
        },
        created_at: new Date(),
      })
      .execute();
  }

  /** 消息投递/节点离开时取消该实例该节点上的待触发定时器（message 自动投递用）。 */
  async cancelNodeTimers(
    trx: Transaction<Database>,
    tenantId: string,
    instanceId: string,
    nodeId: string,
  ): Promise<void> {
    await trx
      .updateTable("workflow_timers")
      .set({ status: "cancelled" })
      .where("tenant_id", "=", tenantId)
      .where("instance_id", "=", instanceId)
      .where("node_id", "=", nodeId)
      .where("status", "=", "pending")
      .execute();
  }

  async cancelTaskTimers(
    trx: Transaction<Database>,
    tenantId: string,
    taskId: string,
  ): Promise<void> {
    await trx
      .updateTable("workflow_timers")
      .set({ status: "cancelled" })
      .where("tenant_id", "=", tenantId)
      .where("task_id", "=", taskId)
      .where("status", "=", "pending")
      .execute();
  }

  async appendEvent(
    trx: Transaction<Database>,
    instance: Pick<Row<WorkflowInstanceTable>, "id" | "tenant_id"> & {
      title?: string | null;
      definition_key?: string | null;
    },
    input: EventInput,
  ): Promise<Row<WorkflowInstanceEventTable>> {
    const sequenceRow = await trx
      .selectFrom("workflow_instance_events")
      .select((eb) => eb.fn.max("sequence").as("sequence"))
      .where("tenant_id", "=", instance.tenant_id)
      .where("instance_id", "=", instance.id)
      .executeTakeFirst();
    const sequence = Number(sequenceRow?.sequence ?? 0) + 1;
    const event = await trx
      .insertInto("workflow_instance_events")
      .values({
        id: uuidv7(),
        tenant_id: instance.tenant_id,
        instance_id: instance.id,
        sequence,
        type: input.type,
        node_id: input.nodeId ?? null,
        task_id: input.taskId ?? null,
        actor_id: input.actorId ?? null,
        actor_type: input.actorType ?? "user",
        payload: {
          summary: input.summary,
          ...(input.detail ? { detail: input.detail } : {}),
        },
        request_id: input.requestId ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.notifications.dispatch(trx, instance, input.type, {
      summary: input.summary,
      nodeId: input.nodeId,
      taskId: input.taskId,
      actorId: input.actorId,
      detail: input.detail,
    });
    return event;
  }

  async enqueue(
    trx: Transaction<Database>,
    tenantId: string,
    aggregateId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await trx
      .insertInto("workflow_outbox")
      .values({
        id: uuidv7(),
        tenant_id: tenantId,
        aggregate_type: "workflow_instance",
        aggregate_id: aggregateId,
        event_type: eventType,
        payload,
        status: "pending",
        attempts: 0,
        available_at: new Date(),
      })
      .execute();
  }

  private async moveTo(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    nodeId: string,
    branch: Row<WorkflowInstanceBranchTable> | null = null,
  ): Promise<void> {
    const now = new Date();
    if (branch) {
      await trx
        .updateTable("workflow_instance_branches")
        .set({ current_node_id: nodeId, updated_at: now })
        .where("tenant_id", "=", instance.tenant_id)
        .where("id", "=", branch.id)
        .execute();
      branch.current_node_id = nodeId;
      branch.updated_at = now;
      return;
    }
    await trx
      .updateTable("workflow_instances")
      .set({ current_node_id: nodeId, updated_at: now })
      .where("tenant_id", "=", instance.tenant_id)
      .where("id", "=", instance.id)
      .execute();
    instance.current_node_id = nodeId;
    instance.updated_at = now;
  }

  private contextFor(instance: Row<WorkflowInstanceTable>): ExpressionContext {
    const context = (instance.context ?? {}) as Record<string, unknown>;
    return {
      form: instance.data,
      vars: (context.vars as Record<string, unknown>) ?? {},
      initiator: { id: instance.initiator_id },
      instance: {
        id: instance.id,
        title: instance.title,
        status: instance.status,
        attempt: instance.attempt,
      },
    };
  }

  /**
   * 子流程节点：以同一发起人启动子定义实例（同事务），父实例停在该节点等待。
   * 返回 null = 子实例仍在等待面（父实例返回 running）；返回 AdvanceResult = 子实例
   * 同步终态（输出已回写、父侧事件已落），调用方继续推进父实例。
   * 子实例的后续终态（含异步路径）经 onChildTerminal 回到父实例。
   */
  private async startSubprocess(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    node: WorkflowNode,
    document: LoadedDocument,
    actor: AdvanceActor,
    requestId: string | null,
    branch: Row<WorkflowInstanceBranchTable> | null,
  ): Promise<AdvanceResult | null> {
    const config = (node.config ?? {}) as SubprocessConfig;
    // 递归深度护栏：沿 parent_instance_id 链向上最多 8 层。
    let depth = 0;
    let cursor = instance.parent_instance_id;
    while (cursor && depth < 8) {
      const row = await trx
        .selectFrom("workflow_instances")
        .select("parent_instance_id")
        .where("tenant_id", "=", instance.tenant_id)
        .where("id", "=", cursor)
        .executeTakeFirst();
      cursor = row?.parent_instance_id ?? null;
      depth += 1;
    }
    if (depth >= 8) {
      throw ApiError.unprocessable(
        "SUBPROCESS_DEPTH",
        `Subprocess chain exceeds 8 levels at node '${node.id}'`,
      );
    }
    const childDocument = await this.documents.loadPublished(
      instance.tenant_id,
      config.definitionKey,
      config.version,
      trx,
    );
    const parentData = (instance.data ?? {}) as Record<string, unknown>;
    const childData: Record<string, unknown> = {};
    for (const mapping of config.input ?? []) {
      let value: unknown = parentData;
      if (mapping.pointer) {
        for (const segment of mapping.pointer.replace(/^\//, "").split("/")) {
          if (value === null || typeof value !== "object") {
            value = undefined;
            break;
          }
          value = (value as Record<string, unknown>)[segment];
        }
      }
      childData[mapping.field] = value;
    }
    const now = new Date();
    const childInitiator = {
      ...((instance.initiator_snapshot ?? {}) as Record<string, unknown>),
    };
    const child = await trx
      .insertInto("workflow_instances")
      .values({
        id: uuidv7(),
        tenant_id: instance.tenant_id,
        definition_id: childDocument.definitionRow.definition_id,
        definition_version_id: childDocument.definitionRow.id,
        form_version_id: childDocument.formVersionRow.id,
        definition_key: config.definitionKey,
        business_key: null,
        title: `${instance.title} · ${node.name}`,
        summary: null,
        status: "running",
        current_node_id: null,
        initiator_id: instance.initiator_id,
        initiator_snapshot: childInitiator,
        data: childData,
        context: { vars: {}, initiator: childInitiator },
        attempt: 1,
        revision: 1,
        parent_instance_id: instance.id,
        parent_node_id: node.id,
        started_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.appendEvent(trx, child, {
      type: "started",
      actorId: null,
      actorType: "system",
      summary: `Subprocess started by parent ${instance.id}`,
      detail: {
        parentInstanceId: instance.id,
        parentNodeId: node.id,
        definitionKey: config.definitionKey,
        definitionVersion: childDocument.definition.version,
      },
      requestId,
    });
    // 子实例推进完成与否统一由 end-node 的 onChildTerminal 钩子回推父实例
    // （同步完成也会在嵌套栈内触发），父实例一律停在本节点等待。
    await this.advanceFrom(
      trx,
      child,
      childDocument.graph.start.id,
      childDocument,
      { id: instance.initiator_id, type: "system" },
      requestId,
    );
    await this.appendEvent(trx, instance, {
      type: "subprocess-started",
      nodeId: node.id,
      actorId: actor.id,
      actorType: actor.type,
      summary: `${node.name} waits for subprocess ${child.id}`,
      detail: {
        childInstanceId: child.id,
        definitionKey: config.definitionKey,
        definitionVersion: childDocument.definition.version,
        branchId: branch?.id ?? null,
      },
      requestId,
    });
    return null;
  }

  /**
   * 子实例到达终态后的父实例推进钩子（异步路径）：
   * completed → 回写 outputField 并继续父流程；rejected/withdrawn/cancelled →
   * 父实例 cancelled；failed → 父实例 failed。非子实例直接返回。
   */
  async onChildTerminal(
    trx: Transaction<Database>,
    child: Row<WorkflowInstanceTable>,
    terminal: "completed" | "rejected" | "withdrawn" | "cancelled" | "failed",
  ): Promise<void> {
    if (!child.parent_instance_id || !child.parent_node_id) return;
    const parent = await trx
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", child.tenant_id)
      .where("id", "=", child.parent_instance_id)
      .forUpdate()
      .executeTakeFirst();
    if (!parent || parent.status !== "running") return;
    const parentDocument = await this.documents.loadByVersionId(
      child.tenant_id,
      parent.definition_version_id,
      trx,
    );
    const node = child.parent_node_id
      ? parentDocument.graph.node(child.parent_node_id)
      : undefined;
    if (!node || node.type !== "subprocess") return;
    const config = (node.config ?? {}) as SubprocessConfig;
    const now = new Date();
    if (terminal === "completed") {
      if (config.outputField) {
        const merged = {
          ...((parent.data ?? {}) as Record<string, unknown>),
          [config.outputField]: child.data,
        };
        await trx
          .updateTable("workflow_instances")
          .set({ data: merged, updated_at: now, revision: parent.revision + 1 })
          .where("tenant_id", "=", child.tenant_id)
          .where("id", "=", parent.id)
          .execute();
        parent.data = merged;
        parent.revision += 1;
      }
      await this.appendEvent(trx, parent, {
        type: "subprocess-completed",
        nodeId: node.id,
        actorType: "system",
        summary: `${node.name} subprocess ${child.id} completed`,
        detail: { childInstanceId: child.id, outputField: config.outputField ?? null },
        requestId: null,
      });
      await this.advanceAfter(
        trx,
        parent,
        node.id,
        parentDocument,
        { id: child.initiator_id, type: "system" },
        null,
      );
      return;
    }
    const parentStatus = terminal === "failed" ? "failed" : "cancelled";
    await trx
      .updateTable("workflow_instances")
      .set({
        status: parentStatus,
        finished_at: now,
        updated_at: now,
        revision: parent.revision + 1,
      })
      .where("tenant_id", "=", child.tenant_id)
      .where("id", "=", parent.id)
      .execute();
    parent.status = parentStatus;
    await this.appendEvent(trx, parent, {
      type: "subprocess-terminated",
      nodeId: node.id,
      actorType: "system",
      summary: `${node.name} subprocess ${child.id} ${terminal}; parent ${parentStatus}`,
      detail: { childInstanceId: child.id, childStatus: terminal, parentStatus },
      requestId: null,
    });
  }

  /** 认领池候选成员解析：role → 角色成员；orgUnit → 部门成员（含子部门）。 */
  private async resolveClaimPool(
    trx: Transaction<Database>,
    tenantId: string,
    pool: ClaimPool,
  ): Promise<{ members: DirectoryUser[] }> {
    const directory = this.directory.withExecutor(trx);
    const members =
      pool.source === "role"
        ? await directory.listUsersByRole(tenantId, pool.value)
        : await directory.listUsersByOrgUnit(tenantId, pool.value, true);
    return { members };
  }

  private async resolveAssignee(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    ref: AssigneeRef,
  ): Promise<DirectoryUser[]> {
    return this.resolveRef(trx, instance.tenant_id, ref, instance.data, instance.initiator_id);
  }

  private async resolveRef(
    trx: Transaction<Database>,
    tenantId: string,
    ref: AssigneeRef,
    data: Record<string, unknown>,
    initiatorId: string,
  ): Promise<DirectoryUser[]> {
    switch (ref.source) {
      case "user":
        return ref.value ? this.directory.withExecutor(trx).listUsersByIds(tenantId, [ref.value]) : [];
      case "role":
        return ref.value ? this.directory.withExecutor(trx).listUsersByRole(tenantId, ref.value) : [];
      case "orgUnit":
        return ref.value
          ? this.directory.withExecutor(trx).listUsersByOrgUnit(tenantId, ref.value, ref.includeChildren ?? true)
          : [];
      case "formField":
      case "initiatorSelect": {
        const field = ref.field;
        if (!field) return [];
        const value = data[field];
        const ids = extractIds(value);
        return this.directory.withExecutor(trx).listUsersByIds(tenantId, ids);
      }
      case "initiator":
        return this.directory.withExecutor(trx).listUsersByIds(tenantId, [initiatorId]);
      case "initiatorLeader":
        return this.resolveInitiatorLeader(trx, tenantId, initiatorId);
      case "orgUnitLeader":
        return ref.value
          ? this.resolveOrgUnitLeader(trx, tenantId, ref.value)
          : [];
      case "external":
        return this.resolveExternalAssignees(trx, tenantId, ref);
      case "expression": {
        if (!ref.expression?.source) return [];
        const evaluated = await this.expressions.evaluate(
          ref.expression.source,
          { form: data, initiator: { id: initiatorId } } as Record<string, unknown>,
        );
        if (evaluated.errors.length > 0) {
          throw ApiError.unprocessable(
            "ASSIGNEE_EXPRESSION_FAILED",
            `Assignee expression failed: ${evaluated.errors[0].message}`,
          );
        }
        return this.directory
          .withExecutor(trx)
          .listUsersByIds(tenantId, extractIds(evaluated.value));
      }
      default:
        throw ApiError.unprocessable(
          "UNSUPPORTED_ASSIGNEE_SOURCE",
          `Assignee source '${String((ref as { source?: unknown }).source)}' is not supported`,
        );
    }
  }

  /** 发起人主属部门的负责人（leader_id），兜底查 user_org_units。 */
  private async resolveInitiatorLeader(
    trx: Transaction<Database>,
    tenantId: string,
    initiatorId: string,
  ): Promise<DirectoryUser[]> {
    const memberships = await trx
      .selectFrom("workflow_user_org_units")
      .select("org_unit_id")
      .where("tenant_id", "=", tenantId)
      .where("user_id", "=", initiatorId)
      .execute();
    const unitIds = memberships.map((membership) => membership.org_unit_id);
    for (const unitId of unitIds) {
      const users = await this.resolveOrgUnitLeader(trx, tenantId, unitId);
      if (users.length > 0) return users;
    }
    return [];
  }

  /** 指定部门的负责人；负责人即空时回退到部门上级的负责人。 */
  private async resolveOrgUnitLeader(
    trx: Transaction<Database>,
    tenantId: string,
    orgUnitId: string,
  ): Promise<DirectoryUser[]> {
    const unit = await trx
      .selectFrom("workflow_org_units")
      .select(["leader_id", "parent_id"])
      .where("tenant_id", "=", tenantId)
      .where("id", "=", orgUnitId)
      .executeTakeFirst();
    if (!unit) return [];
    if (unit.leader_id) {
      const users = await this.directory
        .withExecutor(trx)
        .listUsersByIds(tenantId, [unit.leader_id]);
      if (users.length > 0) return users;
    }
    if (unit.parent_id) {
      return this.resolveOrgUnitLeader(trx, tenantId, unit.parent_id);
    }
    return [];
  }

  /**
   * External assignee resolution: the definition points at a named identity
   * provider row (`workflow_identity_providers.name === ref.provider`, mode
   * http/hybrid). `ref.value` is treated as an external user id; `ref.params`
   * is forwarded as query parameters to the provider's users endpoint.
   */
  private async resolveExternalAssignees(
    trx: Transaction<Database>,
    tenantId: string,
    ref: AssigneeRef,
  ): Promise<DirectoryUser[]> {
    const providerCode = ref.provider;
    if (!providerCode) {
      throw ApiError.unprocessable(
        "ASSIGNEE_PROVIDER_MISSING",
        "External assignee requires a 'provider' code",
      );
    }
    const view = await this.providers.getFrom(trx, tenantId, providerCode as ProviderKind);
    const http = this.providers.build(providerCode as ProviderKind, view);
    if (!http) {
      throw ApiError.unprocessable(
        "ASSIGNEE_PROVIDER_UNAVAILABLE",
        `External assignee provider '${providerCode}' is not configured for HTTP mode`,
      );
    }
    try {
      if (ref.value) return await http.listUsersByIds(tenantId, [ref.value]);
      const params: Record<string, string> = {};
      for (const [key, value] of Object.entries(ref.params ?? {})) {
        if (value === null || value === undefined) continue;
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          params[key] = String(value);
        }
      }
      return await http.listUsersByParams(tenantId, params);
    } catch (error) {
      if (view.failOpen) return [];
      throw new ApiError(
        503,
        "PROVIDER_UNAVAILABLE",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async resolveRecipientRefs(
    trx: Transaction<Database>,
    tenantId: string,
    refs: AssigneeRef[],
    data: Record<string, unknown>,
    initiatorId: string,
  ): Promise<DirectoryUser[]> {
    const seen = new Set<string>();
    const result: DirectoryUser[] = [];
    for (const ref of refs) {
      const users = await this.resolveRef(trx, tenantId, ref, data, initiatorId);
      for (const user of users) {
        if (seen.has(user.id)) continue;
        seen.add(user.id);
        result.push(user);
      }
    }
    return result;
  }
}

function extractIds(value: unknown): string[] {
  if (typeof value === "string" && value) return [value];
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item;
        if (typeof item === "object" && item !== null && "id" in item) {
          const id = (item as { id?: unknown }).id;
          return typeof id === "string" ? id : null;
        }
        return null;
      })
      .filter((item): item is string => Boolean(item));
  }
  if (typeof value === "object" && value !== null && "id" in value) {
    const id = (value as { id?: unknown }).id;
    return typeof id === "string" ? [id] : [];
  }
  return [];
}


function assertIntegrationEndpoint(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw ApiError.unprocessable("INTEGRATION_ENDPOINT", "Integration endpoint must be an absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw ApiError.unprocessable("INTEGRATION_ENDPOINT", "Integration endpoint must use http(s)");
  }
  if (process.env.NODE_ENV === "production" && process.env.INTEGRATION_ALLOW_PRIVATE !== "true") {
    const host = url.hostname.toLowerCase();
    const privateHost =
      host === "localhost" ||
      host === "::1" ||
      host.endsWith(".local") ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (privateHost) {
      throw ApiError.unprocessable(
        "INTEGRATION_ENDPOINT",
        "Private integration endpoints are blocked in production",
      );
    }
  }
}
