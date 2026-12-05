/**
 * F2-5 审批存储端口的 base 实现（v1：只读委托）。
 *
 * 读：定义/审批人解析/MBEL/代理 走 CommandService 的公开投影；实例行读 base 现有
 * `modu_approval_instance`（双跑共用同一份数据，Pro 引擎不另建表）。
 * 写：submit/decide 的写委托尚未接线（`insertInstance/updateInstance/appendAudit` 抛错），
 * 下一批接真事务后再开；当前只在 `MODU_RUNTIME_HOST=pro` 下委托 **列表**。
 */
import type { CommandService } from "./logicService.ts";
import type { SqlDatabase } from "./store.ts";
import type { ApprovalAuditEntry, ApprovalInstanceRecord, ApprovalsStorePort } from "./runtimeHost.ts";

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

/**
 * 实例行存储（raw SQL，`db` 可以是事务句柄）：双跑共用 base 现有 `modu_approval_instance`，
 * Pro 引擎不另建表。写委托接路由前先由 verify:runtime-host 在真库上验过。
 */
export function createApprovalInstanceStore(db: SqlDatabase) {
  return {
    async insert(record: ApprovalInstanceRecord): Promise<void> {
      await db.query(
        `insert into modu_approval_instance (id, approval_id, title, resource, resource_id, steps, payload, created_by)
         values ($1, $2, $3, null, $4, $5::jsonb, $6::jsonb, $7)`,
        [
          record.id,
          record.definitionId,
          record.title ?? record.definitionId,
          record.resourceId ?? null,
          JSON.stringify(record.steps ?? []),
          JSON.stringify(record.payload ?? null),
          record.createdBy,
        ],
      );
    },
    async get(id: string): Promise<ApprovalInstanceRecord | undefined> {
      const result = await db.query<Record<string, unknown>>("select * from modu_approval_instance where id = $1", [id]);
      return result.rows[0] ? mapRecord(result.rows[0]) : undefined;
    },
    async list(limit = 200): Promise<ApprovalInstanceRecord[]> {
      const result = await db.query<Record<string, unknown>>(
        "select * from modu_approval_instance order by created_at desc limit $1",
        [limit],
      );
      return result.rows.map(mapRecord);
    },
    async update(id: string, patch: Partial<ApprovalInstanceRecord>): Promise<boolean> {
      const result = await db.query(
        `update modu_approval_instance
         set status = $2, steps = $3::jsonb, current_step = $4, updated_at = now()
         where id = $1 returning id`,
        [id, patch.status ?? "pending", JSON.stringify(patch.steps ?? []), patch.currentStep ?? 0],
      );
      return result.rows.length > 0;
    },
    async updateIfPending(id: string, expectedStep: number, patch: Partial<ApprovalInstanceRecord>): Promise<boolean> {
      const result = await db.query(
        `update modu_approval_instance
         set status = $2, steps = $3::jsonb, current_step = $4, updated_at = now()
         where id = $1 and current_step = $5 and status = 'pending' returning id`,
        [id, patch.status ?? "pending", JSON.stringify(patch.steps ?? []), patch.currentStep ?? 0, expectedStep],
      );
      return result.rows.length > 0;
    },
  };
}

const mapRecord = (row: Record<string, unknown>): ApprovalInstanceRecord => ({
  id: String(row.id),
  appId: "",
  definitionId: String(row.approval_id ?? ""),
  title: row.title === undefined ? undefined : String(row.title),
  resourceId: row.resource_id === undefined || row.resource_id === null ? undefined : String(row.resource_id),
  payload: row.payload,
  status: String(row.status ?? "pending") as ApprovalInstanceRecord["status"],
  steps: parseSteps(row.steps),
  createdBy: String(row.created_by ?? ""),
  createdAt: String(row.created_at ?? ""),
  updatedAt: String(row.updated_at ?? row.created_at ?? ""),
  currentStep: Number(row.current_step ?? 0),
});

export function createApprovalsStorePort(service: CommandService, appId: string, db: SqlDatabase = service.db, inTransaction = false): ApprovalsStorePort {
  const instances = createApprovalInstanceStore(db);
  const port: ApprovalsStorePort = {
    transaction: async (fn) =>
      inTransaction
        ? fn(port)
        : service.db.transaction(async (tx) => fn(createApprovalsStorePort(service, appId, tx, true))),
    getDefinition: async (id) => service.approvals.find((item) => item.id === id),
    resolveAudience: async (step) => service.approvalAudience(step),
    evaluateCondition: async (expression, env) => service.approvalCondition(expression, env),
    findActiveApproval: async (definitionId, resourceId) => {
      const row = await service.store.findActiveApproval(definitionId, resourceId);
      return row ? { id: String(row.id) } : undefined;
    },
    loadResource: async (resource, resourceId) => service.store.load(resource, resourceId).catch(() => null),
    notify: async (entry) => service.notifyApproval(entry),
    activeDelegation: async (actor) => service.approvalDelegation(actor),
    listDelegations: async (actor) => service.approvalDelegations(actor),
    listInstances: async ({ status, limit }) => {
      const rows = await instances.list(limit ?? 200);
      return rows
        .filter((row) => status === undefined || row.status === status)
        .map((row) => ({ ...row, appId }));
    },
    getInstance: async (id) => {
      const row = await instances.get(id);
      return row ? { ...row, appId } : undefined;
    },
    insertInstance: async (record) => {
      await instances.insert({ ...record, appId });
    },
    updateInstance: async (id, patch) => instances.update(id, patch),
    updateInstanceIfPending: async (id, expectedStep, patch) => instances.updateIfPending(id, expectedStep, patch),
    runCallback: async (commandId, entry) => service.runApprovalCallback(commandId, entry),
    appendAudit: async (entry: ApprovalAuditEntry) => {
      await service.recordApprovalAudit(entry);
    },
  };
  return port;
}
