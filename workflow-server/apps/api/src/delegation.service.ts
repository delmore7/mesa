import { Injectable } from "@nestjs/common";
import { uuidv7 } from "@workflow/persistence";
import type { Database, Row, WorkflowDelegationRuleTable } from "@workflow/persistence";
import { ApiError } from "./common/errors";
import { DatabaseService } from "./database.service";
import { DirectoryService } from "./directory.service";
import type { Transaction } from "kysely";

export interface DelegationRule {
  id: string;
  principalId: string;
  agentId: string;
  definitionKey: string | null;
  startAt: string;
  endAt: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DelegationRuleInput {
  agentId: string;
  definitionKey?: string | null;
  startAt: string;
  endAt: string;
}

/**
 * 代理委托规则（自助）：principal 在 [startAt, endAt] 内产生的审批任务
 * 创建时改派给 agent。任务创建时单跳改写（规则侧禁止自委托，避免环）。
 * 认领池任务的候选成员不改写（池本身就是缺勤兜底）。
 */
@Injectable()
export class DelegationService {
  constructor(
    private readonly database: DatabaseService,
    private readonly directory: DirectoryService,
  ) {}

  private toRule(row: Row<WorkflowDelegationRuleTable>): DelegationRule {
    return {
      id: row.id,
      principalId: row.principal_id,
      agentId: row.agent_id,
      definitionKey: row.definition_key,
      startAt: row.start_at.toISOString(),
      endAt: row.end_at.toISOString(),
      enabled: row.enabled,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  async listMine(tenantId: string, principalId: string): Promise<DelegationRule[]> {
    const rows = await this.database.db
      .selectFrom("workflow_delegation_rules")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("principal_id", "=", principalId)
      .orderBy("created_at", "desc")
      .limit(100)
      .execute();
    return rows.map((row) => this.toRule(row));
  }

  async createMine(
    tenantId: string,
    principalId: string,
    input: DelegationRuleInput,
  ): Promise<DelegationRule> {
    const startAt = new Date(input.startAt);
    const endAt = new Date(input.endAt);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
      throw ApiError.unprocessable("DELEGATION_RANGE_INVALID", "startAt/endAt must be ISO datetimes");
    }
    if (startAt.getTime() >= endAt.getTime()) {
      throw ApiError.unprocessable("DELEGATION_RANGE_INVALID", "startAt must be before endAt");
    }
    if (input.agentId === principalId) {
      throw ApiError.unprocessable("DELEGATION_SELF", "A delegation rule cannot target yourself");
    }
    const agent = await this.directory.getLocalUser(tenantId, input.agentId);
    if (!agent || agent.status !== "active") {
      throw ApiError.unprocessable("DELEGATION_AGENT_INVALID", "The agent user does not exist or is not active");
    }
    const row = await this.database.db
      .insertInto("workflow_delegation_rules")
      .values({
        id: uuidv7(),
        tenant_id: tenantId,
        principal_id: principalId,
        agent_id: input.agentId,
        definition_key: input.definitionKey?.trim() || null,
        start_at: startAt,
        end_at: endAt,
        enabled: true,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return this.toRule(row);
  }

  async deleteMine(tenantId: string, principalId: string, ruleId: string): Promise<void> {
    const result = await this.database.db
      .deleteFrom("workflow_delegation_rules")
      .where("tenant_id", "=", tenantId)
      .where("principal_id", "=", principalId)
      .where("id", "=", ruleId)
      .executeTakeFirst();
    if (Number(result?.numDeletedRows ?? 0) === 0) {
      throw ApiError.notFound("Delegation rule not found");
    }
  }

  /**
   * 任务创建时的改写查询：对每个受派人找一条生效规则
   * （enabled + 时间窗命中 + definition_key 为空或等于当前定义）；
   * 定义专属规则优先于全局规则。
   */
  async resolveForAssignees(
    trx: Transaction<Database>,
    tenantId: string,
    assigneeIds: string[],
    definitionKey: string,
  ): Promise<Map<string, { id: string; name: string; avatarUrl: string | null }>> {
    const result = new Map<string, { id: string; name: string; avatarUrl: string | null }>();
    if (assigneeIds.length === 0) return result;
    const now = new Date();
    const rules = await trx
      .selectFrom("workflow_delegation_rules")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("enabled", "=", true)
      .where("start_at", "<=", now)
      .where("end_at", ">=", now)
      .execute();
    const byPrincipal = new Map<string, Row<WorkflowDelegationRuleTable>>();
    for (const rule of rules) {
      // 只认「全局规则（definition_key 为空）」与「当前定义专属规则」；
      // 其他定义的专属规则不外溢。
      const applicable = rule.definition_key === null || rule.definition_key === definitionKey;
      if (!applicable || !assigneeIds.includes(rule.principal_id)) continue;
      const specific = rule.definition_key === definitionKey;
      const existing = byPrincipal.get(rule.principal_id);
      if (!existing) {
        byPrincipal.set(rule.principal_id, rule);
        continue;
      }
      // 定义专属规则优先于全局规则；同优先级取最早创建的一条（保持首个）。
      const existingSpecific = existing.definition_key === definitionKey;
      if (specific && !existingSpecific) byPrincipal.set(rule.principal_id, rule);
    }
    if (byPrincipal.size === 0) return result;
    const agentIds = [...new Set([...byPrincipal.values()].map((rule) => rule.agent_id))];
    const agents = await this.directory
      .withExecutor(trx)
      .listUsersByIds(tenantId, agentIds);
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    for (const [principalId, rule] of byPrincipal) {
      const agent = agentsById.get(rule.agent_id);
      if (agent && agent.status === "active") {
        result.set(principalId, { id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl });
      }
    }
    return result;
  }
}
