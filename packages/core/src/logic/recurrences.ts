/**
 * 重复任务模板（P3 v1）：把「cron + 模板输入」编译成调度条目。
 *
 * 不直接写业务表：recurrence 只是 ScheduleEntry 的声明层，写入仍走命令管道
 * （事务/权限/审计/幂等）。模板变量在触发时展开，不引入表达式语言。
 */
export interface RecurrenceSpec {
  version: 1;
  id: string;
  title?: string;
  enabled?: boolean;
  /** 5 段 cron（分 时 日 月 周） */
  cron?: string;
  /** 间隔分钟；与 cron 二选一 */
  everyMinutes?: number;
  timeZone?: string;
  command: string;
  actor?: string;
  /** 命令输入；字符串里的 {{today}}/{{date}}/{{iso}} 在触发时展开 */
  input?: Record<string, unknown>;
  catchUp?: boolean;
  catchUpMax?: number;
}

export function validateRecurrenceSpec(input: unknown, commands: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["recurrence 必须是对象"];
  const spec = input as Partial<RecurrenceSpec>;
  if (spec.version !== 1) errors.push("version 必须是 1");
  if (typeof spec.id !== "string" || !/^[a-z][a-z0-9_.-]*$/.test(spec.id)) errors.push("id 非法");
  const hasCron = typeof spec.cron === "string" && spec.cron.trim() !== "";
  const hasEvery = typeof spec.everyMinutes === "number" && spec.everyMinutes > 0;
  if (!hasCron && !hasEvery) errors.push("cron 或 everyMinutes 至少给一个");
  if (hasCron && hasEvery) errors.push("cron 与 everyMinutes 只能二选一");
  if (typeof spec.command !== "string" || spec.command === "") errors.push("command 必填");
  else if (!commands.has(spec.command)) errors.push(`command 不存在：${spec.command}`);
  if (spec.actor !== undefined && (typeof spec.actor !== "string" || spec.actor === "")) errors.push("actor 必须是非空字符串");
  if (spec.input !== undefined && (!spec.input || typeof spec.input !== "object" || Array.isArray(spec.input))) errors.push("input 必须是对象");
  return errors;
}

export function parseRecurrenceFile(raw: unknown, commands: ReadonlySet<string>): { recurrences: RecurrenceSpec[]; errors: string[] } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { recurrences?: unknown }).recurrences)
      ? (raw as { recurrences: unknown[] }).recurrences
      : undefined;
  if (!list) return { recurrences: [], errors: ["recurrences.json 必须是数组或 { recurrences: [] }"] };
  const recurrences: RecurrenceSpec[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  list.forEach((item, index) => {
    const itemErrors = validateRecurrenceSpec(item, commands);
    const id = (item as { id?: string })?.id;
    if (id && ids.has(id)) itemErrors.push(`id 重复：${id}`);
    if (id) ids.add(id);
    for (const error of itemErrors) errors.push(`recurrences[${index}]: ${error}`);
    if (itemErrors.length === 0) recurrences.push(item as RecurrenceSpec);
  });
  return { recurrences, errors };
}

/** 触发时展开模板变量（只做字符串替换，不做表达式） */
export function expandRecurrenceInput(input: Record<string, unknown> | undefined, vars: { today: string; iso: string }): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replaceAll("{{today}}", vars.today).replaceAll("{{date}}", vars.today).replaceAll("{{iso}}", vars.iso);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, walk(child)]));
    }
    return value;
  };
  return (walk(input ?? {}) as Record<string, unknown>) ?? {};
}
