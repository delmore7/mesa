/**
 * 审批代理（P3 v1）：active 窗口内，to 可以代表 from 处理审批。
 * 只允许「代理已存在的审批人」，不改变步骤快照；审计同时记实际操作人与被代理人。
 */
export interface DelegationSpec {
  version: 1;
  id: string;
  from: string;
  to: string;
  startsAt?: string;
  endsAt?: string;
}

export function validateDelegationSpec(input: unknown): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["delegation 必须是对象"];
  const spec = input as Partial<DelegationSpec>;
  if (spec.version !== 1) errors.push("version 必须是 1");
  if (typeof spec.id !== "string" || !/^[a-z][a-z0-9_.-]*$/.test(spec.id)) errors.push("id 非法");
  if (typeof spec.from !== "string" || spec.from === "") errors.push("from 必填");
  if (typeof spec.to !== "string" || spec.to === "") errors.push("to 必填");
  if (spec.from !== undefined && spec.from === spec.to) errors.push("from 与 to 不能相同");
  for (const key of ["startsAt", "endsAt"] as const) {
    const value = spec[key];
    if (value !== undefined && (typeof value !== "string" || !Number.isFinite(Date.parse(value)))) errors.push(`${key} 必须是可解析的 ISO 时间`);
  }
  return errors;
}

export function parseDelegationFile(raw: unknown): { delegations: DelegationSpec[]; errors: string[] } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { delegations?: unknown }).delegations)
      ? (raw as { delegations: unknown[] }).delegations
      : undefined;
  if (!list) return { delegations: [], errors: ["delegations.json 必须是数组或 { delegations: [] }"] };
  const delegations: DelegationSpec[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  list.forEach((item, index) => {
    const itemErrors = validateDelegationSpec(item);
    const id = (item as { id?: string })?.id;
    if (id && ids.has(id)) itemErrors.push(`id 重复：${id}`);
    if (id) ids.add(id);
    for (const error of itemErrors) errors.push(`delegations[${index}]: ${error}`);
    if (itemErrors.length === 0) delegations.push(item as DelegationSpec);
  });
  return { delegations, errors };
}

export function activeDelegationFor(delegations: DelegationSpec[], actor: string, now = Date.now()): DelegationSpec | undefined {
  return delegations.find((item) => {
    if (item.to !== actor) return false;
    const starts = item.startsAt ? Date.parse(item.startsAt) : Number.NEGATIVE_INFINITY;
    const ends = item.endsAt ? Date.parse(item.endsAt) : Number.POSITIVE_INFINITY;
    return starts <= now && now <= ends;
  });
}
