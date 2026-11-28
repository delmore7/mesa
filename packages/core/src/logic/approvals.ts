/**
 * 审批 DSL v1（P3）：顺序多步、单资源。审批只推进状态与通知；
 * 通过/拒绝后的业务动作交给命令（onApprove/onReject），不在审批引擎里内联写库。
 */
export interface ApprovalStepDef {
  title: string;
  /** 显式审批人 userId（与 role/orgId 至少给一个） */
  approver?: string;
  /** 角色 code：提交时解析成具体用户快照 */
  role?: string;
  /** 组织 id：提交时解析成该组织及下级用户快照 */
  orgId?: string;
  /** 直接给多人（并行步骤常用） */
  approvers?: string[];
  /** any=任一人通过即推进（缺省）；all=会签，全部通过才推进 */
  mode?: "any" | "all";
  /** 条件：MBEL，env { payload }；假则提交时跳过该步 */
  when?: string;
  /** 进入当前步后多少小时超时（缺省不超时） */
  timeoutHours?: number;
  /** 超时动作（缺省 notify） */
  timeoutAction?: "notify" | "approve" | "reject" | "escalate";
  /** timeoutAction="escalate" 时升级给谁（userId） */
  escalateTo?: string;
}

export interface ApprovalDef {
  version: 1;
  id: string;
  title: string;
  resource?: string;
  /** 提交权限码；缺省仍要求已认证（不额外授权） */
  submitPermission?: string;
  /**
   * 发起前置闸门（approval G2）：MBEL，env { resource }（受控读的行快照，无行时为 null）。
   * 求值 !== true → 拒绝发起（APPROVAL_RESOURCE_STATE）。缺省不校验（向后兼容）。
   */
  resourceStateWhen?: string;
  steps: ApprovalStepDef[];
  onApprove?: string;
  onReject?: string;
}

export interface ApprovalStepState extends ApprovalStepDef {
  /** 提交时冻结的审批人列表：组织/角色后续变化不改历史 */
  approvers?: string[];
  /** 并行步骤的已决投票 */
  decisions?: Record<string, "approved" | "rejected">;
  /** 转交历史：谁转给了谁 */
  transferredFrom?: string[];
  /** 当前步的超时时刻（进入当前步时写入） */
  deadlineAt?: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  decidedBy?: string;
  /** 代理投票时的被代理人 */
  delegatedFrom?: string;
  decidedAt?: string;
  comment?: string;
}

export function validateApprovalDef(input: unknown, commands?: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["approval 必须是对象"];
  const def = input as Partial<ApprovalDef>;
  if (def.version !== 1) errors.push("version 必须是 1");
  if (typeof def.id !== "string" || !/^[a-z][a-z0-9_.-]*$/.test(def.id)) errors.push("id 非法");
  if (typeof def.title !== "string" || def.title === "") errors.push("title 必填");
  if (def.submitPermission !== undefined && (typeof def.submitPermission !== "string" || def.submitPermission === "")) errors.push("submitPermission 必须是非空权限码");
  if (def.resourceStateWhen !== undefined && (typeof def.resourceStateWhen !== "string" || def.resourceStateWhen === "")) errors.push("resourceStateWhen 必须是非空 MBEL");
  if (!Array.isArray(def.steps) || def.steps.length === 0) errors.push("steps 必须是非空数组");
  else {
    def.steps.forEach((step, index) => {
      if (!step || typeof step.title !== "string" || step.title === "") errors.push(`steps[${index}].title 必填`);
      if (!step || (!step.approver && !step.role && !step.orgId && !(Array.isArray(step.approvers) && step.approvers.length > 0))) errors.push(`steps[${index}] 需要 approver/role/orgId/approvers 至少一个`);
      if (step?.approvers !== undefined && (!Array.isArray(step.approvers) || step.approvers.some((item) => typeof item !== "string" || item === ""))) errors.push(`steps[${index}].approvers 必须是非空 userId 数组`);
      if (step?.mode !== undefined && !["any", "all"].includes(step.mode)) errors.push(`steps[${index}].mode 必须是 any/all`);
      if (step?.when !== undefined && (typeof step.when !== "string" || step.when === "")) errors.push(`steps[${index}].when 必须是非空 MBEL`);
      if (step?.timeoutHours !== undefined && (!Number.isFinite(step.timeoutHours) || step.timeoutHours <= 0)) errors.push(`steps[${index}].timeoutHours 必须是正数`);
      if (step?.timeoutAction !== undefined && !["notify", "approve", "reject", "escalate"].includes(step.timeoutAction)) errors.push(`steps[${index}].timeoutAction 必须是 notify/approve/reject/escalate`);
      if (step?.timeoutAction === "escalate" && (typeof step.escalateTo !== "string" || step.escalateTo === "")) errors.push(`steps[${index}].escalateTo 在 escalate 时必须给 userId`);
      for (const key of ["approver", "role", "orgId"] as const) {
        if (step?.[key] !== undefined && (typeof step[key] !== "string" || step[key] === "")) errors.push(`steps[${index}].${key} 必须是非空字符串`);
      }
    });
  }
  for (const key of ["onApprove", "onReject"] as const) {
    const command = def[key];
    if (command !== undefined && (typeof command !== "string" || command === "")) errors.push(`${key} 必须是非空命令 id`);
    else if (command !== undefined && commands && !commands.has(command)) errors.push(`${key} 引用不存在的命令：${command}`);
  }
  return errors;
}

export function parseApprovalFile(raw: unknown, commands?: ReadonlySet<string>): { approvals: ApprovalDef[]; errors: string[] } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { approvals?: unknown }).approvals)
      ? (raw as { approvals: unknown[] }).approvals
      : undefined;
  if (!list) return { approvals: [], errors: ["approvals.json 必须是数组或 { approvals: [] }"] };
  const approvals: ApprovalDef[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  list.forEach((item, index) => {
    const itemErrors = validateApprovalDef(item, commands);
    const id = (item as { id?: string })?.id;
    if (id && ids.has(id)) itemErrors.push(`id 重复：${id}`);
    if (id) ids.add(id);
    for (const error of itemErrors) errors.push(`approvals[${index}]: ${error}`);
    if (itemErrors.length === 0) approvals.push(item as ApprovalDef);
  });
  return { approvals, errors };
}
