/**
 * 提案端点（N 卡 R2-B B3；契约见 `docs/requirements/studio-cockpit.md` §6.1）。
 *
 * 只有两个写动作：`POST /changes`（提交）与 `POST /changes/:id/decision`（批准/退回）。
 * 这不是「暂时只做了两个」，而是**设计上永久只有两个**：
 * 驾驶舱的职责是评审，配置写入属于应用器（CLI / MCP）。多一个写端点，
 * 「驾驶舱不写配置」这条边界就只剩下文档里的一句话。
 *
 * 实现上是**纯函数 handler**（不绑 Fastify），理由与 `systemApi.ts` 相同：
 * 本机 Node 22 跑不动服务端的 mbel wasm，起真服务验证不了；
 * 而这段代码的每条纪律（鉴权、请求体上限、不接受冒充、被拒也落审计）
 * 恰好都能用「喂一个请求对象、看返回值」验证。
 *
 * 五条纪律（逐条对应 §6.1 的硬约束）：
 *   - 401 无身份 / 403 未授权：本机回环是边界，但 handler 不能靠「绑了 127.0.0.1」自证清白；
 *   - 413 请求体上限：提案里可能内联整页 spec，不设上限等于给内存留一个洞；
 *   - 400 信封不合法：白名单 kind + target 不许越界（详见 `proposal/changeSet.ts`）；
 *   - 不能冒充审批人：`body.by` 与身份不一致直接拒——否则「谁批的」永远不可信；
 *   - 被拒也落审计：只记成功等于「失败尝试不可见」，而失败尝试才是异常信号。
 */
import { advance, DECISION_ACTIONS, type ChangeAction, type ChangeSet } from "@modu/core/proposal/changeSet.ts";

import {
  appendProposalAudit,
  createProposal,
  listProposals,
  MAX_CHANGESET_BYTES,
  readProposal,
  saveProposal,
  type ProposalAuditEntry,
  type ProposalConflict,
} from "./proposalStore.ts";

export interface ProposalContext {
  projectDir: string;
  /** 操作者标识（sidecar 传 `cockpit-local`；审计要用） */
  actor?: string;
  /** 是否通过授权判定（sidecar 由回环 + Origin 校验得出；测试可显式构造） */
  allowed: boolean;
  /** 请求体字节数（调用方量好传入；不给就不判） */
  bytes?: number;
  now?: () => Date;
}

export interface ApiReply {
  status: number;
  body: unknown;
}

function denied(ctx: ProposalContext, action: string, code: number, problems: string[], changeSetId?: string): ApiReply {
  audit(ctx, {
    action,
    changeSetId: changeSetId ?? "",
    result: "rejected",
    code,
    reason: problems.join("；").slice(0, 300),
  });
  const error =
    code === 401 ? "UNAUTHENTICATED" : code === 403 ? "FORBIDDEN" : code === 404 ? "NOT_FOUND" : code === 409 ? "CONFLICT" : code === 413 ? "PAYLOAD_TOO_LARGE" : "BAD_REQUEST";
  return { status: code, body: { ok: false, error, problems } };
}

function audit(
  ctx: ProposalContext,
  entry: {
    action: string;
    changeSetId: string;
    from?: string;
    to?: string;
    summary?: string;
    result: "ok" | "rejected";
    code: number;
    reason?: string;
  },
): void {
  const now = ctx.now?.() ?? new Date();
  const record: ProposalAuditEntry = {
    ts: now.toISOString(),
    action: entry.action,
    actor: ctx.actor ?? "anonymous",
    project: ctx.projectDir,
    entity: "proposal",
    // entityId = changeSetId 让「按 changeSetId 聚合」在配置审计页的搜索框里直接可用
    // （那里只搜 action/entity/entityId，不搜 detail）
    entityId: entry.changeSetId,
    changeSetId: entry.changeSetId,
    ...(entry.from ? { from: entry.from } : {}),
    ...(entry.to ? { to: entry.to } : {}),
    summary: entry.summary ?? "",
    result: entry.result,
    code: entry.code,
    ...(entry.reason ? { reason: entry.reason } : {}),
  };
  try {
    appendProposalAudit(ctx.projectDir, record);
  } catch (error) {
    // 审计写不进去不能变成「请求成功但没留痕」：直接抛给上层变 500
    throw new Error(`提案审计写入失败（${error instanceof Error ? error.message : String(error)}）：拒绝在无审计的情况下继续`);
  }
}

function guard(ctx: ProposalContext, action: string): ApiReply | undefined {
  if (!ctx.actor) return denied(ctx, action, 401, ["需要身份（sidecar 未识别调用方）"]);
  if (!ctx.allowed) return denied(ctx, action, 403, ["当前调用方没有提案写入权限"]);
  return undefined;
}

/** `GET /api/changes`：列表（读不审计——读一次记一行会把真改动淹掉） */
export function handleChangeList(ctx: ProposalContext, query: Record<string, string | undefined> = {}): ApiReply {
  const blocked = guard(ctx, "changes.list");
  if (blocked) return blocked;
  const { entries, problems } = listProposals(ctx.projectDir);
  const status = query.status;
  const filtered = status ? entries.filter((entry) => entry.status === status) : entries;
  return { status: 200, body: { ok: true, count: filtered.length, entries: filtered, problems } };
}

/**
 * 某份提案的同目标撞车（列表与详情共用同一个算法，两处各写一套必然给出不同结论）。
 *
 * 读一次目录的成本换掉「前端自己比对 targets」的第二套判据——后者会因为
 * 覆盖式目标（`.modu/<name>.json`）的识别口径不同而给出「看起来没冲突」的假安心。
 */
function conflictsOf(projectDir: string, id: string): ProposalConflict[] {
  return listProposals(projectDir).entries.find((entry) => entry.id === id)?.conflicts ?? [];
}

/** `GET /api/changes/:id` */
export function handleChangeGet(ctx: ProposalContext, id: string): ApiReply {
  const blocked = guard(ctx, "changes.get");
  if (blocked) return blocked;
  const read = readProposal(ctx.projectDir, id);
  if (!read.ok) return { status: read.status, body: { ok: false, error: read.status === 404 ? "NOT_FOUND" : "BAD_CHANGE_SET", problems: read.problems } };
  return {
    status: 200,
    body: { ok: true, changeSet: read.changeSet, problems: read.problems, conflicts: conflictsOf(ctx.projectDir, id) },
  };
}

const ALLOWED_CREATE_STATUS = new Set(["draft", "submitted"]);

/**
 * `POST /api/changes`：提交一份提案。
 *
 * 新建状态的限制：只接受 `draft`（Agent 写一半存档）与 `submitted`（驾驶舱提交）。
 * 带 `approved` / `applied` 进来的直接拒——**状态是走出来的，不是填出来的**。
 */
export function handleChangeCreate(ctx: ProposalContext, body: unknown): ApiReply {
  const blocked = guard(ctx, "changes.create");
  if (blocked) return blocked;

  const candidate = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  const id = typeof candidate?.id === "string" ? candidate.id : "";

  if (ctx.bytes !== undefined && ctx.bytes > MAX_CHANGESET_BYTES) {
    return denied(ctx, "changes.create", 413, [`请求体过大（${ctx.bytes} > ${MAX_CHANGESET_BYTES} 字节）`], id);
  }
  if (!candidate) return denied(ctx, "changes.create", 400, ["请求体必须是 ChangeSet 对象"], id);

  const status = candidate.status;
  if (typeof status === "string" && !ALLOWED_CREATE_STATUS.has(status)) {
    return denied(
      ctx,
      "changes.create",
      400,
      [`新建提案只能是 draft 或 submitted，不接受 ${status}（状态要靠审批走出来，不能填）`],
      id,
    );
  }

  const result = createProposal(ctx.projectDir, candidate, { bytes: ctx.bytes });
  if (!result.ok) return denied(ctx, "changes.create", result.status, result.problems, id);

  const changeSet = result.changeSet as ChangeSet;
  audit(ctx, {
    action: "changes.create",
    changeSetId: changeSet.id,
    to: changeSet.status,
    summary: `${changeSet.title}（${changeSet.items.length} 项：${changeSet.items.map((item) => item.kind).join("/")}）`,
    result: "ok",
    code: 201,
  });
  // 提交成功也要回撞车信息：这一份本身基线没问题，但同一目标上的另一份未应用提案
  // 意味着「两份都批了也只能活一份」。不拒（协作正常），但必须让页面立刻看见。
  return { status: 201, body: { ok: true, changeSet, path: result.path, conflicts: conflictsOf(ctx.projectDir, changeSet.id) } };
}

/**
 * `POST /api/changes/:id/decision`：批准 / 退回。
 *
 * 只接受 `approve` / `reject`。`apply` / `rollback` 在这里是 400 并**明说去哪做**——
 * 含糊地回 409「状态不允许」会让人以为流程坏了，而不是知道该去 CLI。
 */
export function handleChangeDecision(ctx: ProposalContext, id: string, body: unknown): ApiReply {
  const blocked = guard(ctx, "changes.decision");
  if (blocked) return blocked;

  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const action = String(input.action ?? "") as ChangeAction;

  if (!DECISION_ACTIONS.includes(action)) {
    return denied(
      ctx,
      "changes.decision",
      400,
      [
        `端点只接受 ${DECISION_ACTIONS.join(" / ")}，收到 ${JSON.stringify(input.action)}`,
        "    应用与回滚要写配置文件，属于应用器的职责：`modu change apply <id> --target uat|prod` / `modu change rollback <id>`",
      ],
      id,
    );
  }

  const bodyBy = input.by;
  if (typeof bodyBy === "string" && bodyBy.trim() !== "" && bodyBy !== ctx.actor) {
    // 允许省略（默认就是当前身份），但不允许写一个别人
    return denied(ctx, "changes.decision", 400, [`body.by（${bodyBy}）与当前身份（${ctx.actor}）不一致：审批人不能由调用方指定`], id);
  }

  const read = readProposal(ctx.projectDir, id);
  if (!read.ok) return denied(ctx, "changes.decision", read.status, read.problems, id);
  if (!read.changeSet) return denied(ctx, "changes.decision", 500, ["提案读不出来"], id);

  const outcome = advance(read.raw, {
    action,
    by: ctx.actor as string,
    at: (ctx.now?.() ?? new Date()).toISOString(),
    note: typeof input.note === "string" ? input.note : undefined,
  });
  if (!outcome.ok) {
    const extra = outcome.allowed?.length ? [`    当前允许：${outcome.allowed.join(" / ")}`] : [];
    return denied(ctx, "changes.decision", outcome.status, [...outcome.problems, ...extra], id);
  }

  saveProposal(ctx.projectDir, outcome.changeSet);
  audit(ctx, {
    action: action === "approve" ? "changes.approve" : "changes.reject",
    changeSetId: outcome.changeSet.id,
    from: outcome.from,
    to: outcome.to,
    summary: `${outcome.changeSet.title}${typeof input.note === "string" && input.note ? `（${input.note}）` : ""}`,
    result: "ok",
    code: 200,
  });
  return { status: 200, body: { ok: true, changeSet: outcome.changeSet, from: outcome.from, to: outcome.to } };
}

/** 驾驶舱首页用的计数（不审计） */
export function proposalStats(ctx: ProposalContext): { total: number; pending: number; approved: number; broken: number } {
  const { entries } = listProposals(ctx.projectDir);
  return {
    total: entries.length,
    pending: entries.filter((entry) => entry.status === "submitted").length,
    approved: entries.filter((entry) => entry.status === "approved").length,
    broken: entries.filter((entry) => entry.broken).length,
  };
}
