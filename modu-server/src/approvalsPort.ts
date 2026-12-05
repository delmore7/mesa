/**
 * F2-5 审批存储端口的 base 实现（v1：只读委托）。
 *
 * 读：定义/审批人解析/MBEL/代理 走 CommandService 的公开投影；实例行读 base 现有
 * `modu_approval_instance`（双跑共用同一份数据，Pro 引擎不另建表）。
 * 写：submit/decide 的写委托尚未接线（`insertInstance/updateInstance/appendAudit` 抛错），
 * 下一批接真事务后再开；当前只在 `MODU_RUNTIME_HOST=pro` 下委托 **列表**。
 */
import type { CommandService } from "./logicService.ts";
import type { ApprovalInstanceRecord, ApprovalsStorePort } from "./runtimeHost.ts";

function parseSteps(raw: unknown): ApprovalInstanceRecord["steps"] {
  if (Array.isArray(raw)) return raw as ApprovalInstanceRecord["steps"];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ApprovalInstanceRecord["steps"]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function createApprovalsStorePort(service: CommandService, appId: string): ApprovalsStorePort {
  const map = (row: Record<string, unknown>): ApprovalInstanceRecord => ({
    id: String(row.id),
    appId,
    definitionId: String(row.approval_id ?? ""),
    status: String(row.status ?? "pending") as ApprovalInstanceRecord["status"],
    steps: parseSteps(row.steps),
    createdBy: String(row.created_by ?? ""),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? row.created_at ?? ""),
    currentStep: Number(row.current_step ?? 0),
  });
  const port: ApprovalsStorePort = {
    transaction: async (fn) => fn(port),
    getDefinition: async (id) => service.approvals.find((item) => item.id === id),
    resolveAudience: async (step) => service.approvalAudience(step),
    evaluateCondition: async (expression, payload) => service.approvalCondition(expression, payload),
    activeDelegation: async (actor) => service.approvalDelegation(actor),
    listDelegations: async (actor) => service.approvalDelegations(actor),
    listInstances: async ({ status, limit }) => {
      const rows = await service.store.listApprovals(limit ?? 200);
      return rows.filter((row) => status === undefined || String(row.status) === status).map(map);
    },
    getInstance: async (id) => {
      const row = await service.store.getApproval(id);
      return row ? map(row) : undefined;
    },
    insertInstance: async () => {
      throw new Error("F2-5 写委托尚未接线（v1 只读委托）");
    },
    updateInstance: async () => {
      throw new Error("F2-5 写委托尚未接线（v1 只读委托）");
    },
    appendAudit: async () => {
      throw new Error("F2-5 写委托尚未接线（v1 只读委托）");
    },
  };
  return port;
}
