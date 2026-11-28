/**
 * Automation DSL v1（P3）：手动触发 + 条件 + 命令动作。
 *
 * v1 只做 manual trigger；schedule/record/webhook 触发器留给后续（schedule 已有
 * `.modu/schedules.json`，本文件不重复造）。动作只允许调用已注册命令——不内联写库，
 * 事务/审计/幂等仍由命令骨架统一提供。
 */
export type AutomationTrigger =
  | { type: "manual" }
  | { type: "event"; event: string }
  | { type: "record"; event: "created" | "updated" | "deleted"; resource?: string }
  | { type: "webhook"; hook: string };

export interface AutomationSpec {
  version: 1;
  id: string;
  title?: string;
  enabled?: boolean;
  trigger: AutomationTrigger;
  /** 事件触发时执行命令的身份（缺省 "automation"） */
  actor?: string;
  /** 可选 MBEL 条件；env 固定 { input }，假则跳过 */
  when?: string;
  command: string;
  /** 命令输入（值原样传给命令；请求体 input 覆盖同名键） */
  input?: Record<string, unknown>;
  /** 站内通知（P3 v1）：动作执行前写给 to（缺省 actor） */
  notify?: {
    to?: string;
    title?: string;
    body?: string;
    link?: string;
    /** 站内通知模板 id（.modu/notification-templates.json） */
    template?: string;
    /** 偏好键（缺省 template id / automation id）；用户可关掉某类通知 */
    kind?: string;
    /** 模板变量：值以 `$input.` / `$event.` 开头时从触发上下文解析 */
    vars?: Record<string, string>;
  };
}

export function validateAutomationSpec(input: unknown, commands: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["automation 必须是对象"];
  const spec = input as Partial<AutomationSpec>;
  if (spec.version !== 1) errors.push("version 必须是 1");
  if (typeof spec.id !== "string" || !/^[a-z][a-z0-9_.-]*$/.test(spec.id)) errors.push("id 非法");
  if (!spec.trigger || typeof spec.trigger !== "object" || !["manual", "event", "record", "webhook"].includes(spec.trigger.type)) {
    errors.push('trigger.type 只支持 manual / event / record / webhook');
  } else if (spec.trigger.type === "event" && (typeof spec.trigger.event !== "string" || spec.trigger.event === "")) {
    errors.push("event trigger 缺少 event 名");
  } else if (spec.trigger.type === "record") {
    if (!["created", "updated", "deleted"].includes(spec.trigger.event)) errors.push("record trigger.event 必须是 created/updated/deleted");
    if (spec.trigger.resource !== undefined && (typeof spec.trigger.resource !== "string" || spec.trigger.resource === "")) errors.push("record trigger.resource 必须是非空字符串");
  } else if (spec.trigger.type === "webhook" && (typeof spec.trigger.hook !== "string" || spec.trigger.hook === "")) {
    errors.push("webhook trigger 缺少 hook id");
  }
  if (typeof spec.command !== "string" || spec.command === "") errors.push("command 必填");
  else if (!commands.has(spec.command)) errors.push(`command 不存在：${spec.command}`);
  if (spec.when !== undefined && (typeof spec.when !== "string" || spec.when.trim() === "")) errors.push("when 必须是非空 MBEL 表达式");
  if (spec.input !== undefined && (typeof spec.input !== "object" || spec.input === null || Array.isArray(spec.input))) errors.push("input 必须是对象");
  if (spec.actor !== undefined && (typeof spec.actor !== "string" || spec.actor === "")) errors.push("actor 必须是非空字符串");
  if (spec.notify !== undefined) {
    if (!spec.notify || typeof spec.notify !== "object" || Array.isArray(spec.notify)) errors.push("notify 必须是对象");
    else {
      if ((typeof spec.notify.title !== "string" || spec.notify.title === "") && (typeof spec.notify.template !== "string" || spec.notify.template === "")) {
        errors.push("notify.title 或 notify.template 至少给一个");
      }
      for (const key of ["to", "title", "body", "link", "template", "kind"] as const) {
        if (spec.notify[key] !== undefined && typeof spec.notify[key] !== "string") errors.push(`notify.${key} 必须是字符串`);
      }
      if (spec.notify.vars !== undefined) {
        if (!spec.notify.vars || typeof spec.notify.vars !== "object" || Array.isArray(spec.notify.vars)) errors.push("notify.vars 必须是对象");
        else for (const [key, value] of Object.entries(spec.notify.vars)) {
          if (typeof value !== "string") errors.push(`notify.vars.${key} 必须是字符串（$引用或字面量）`);
        }
      }
    }
  }
  return errors;
}

export function parseAutomationFile(raw: unknown, commands: ReadonlySet<string>): { automations: AutomationSpec[]; errors: string[] } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { automations?: unknown }).automations)
      ? (raw as { automations: unknown[] }).automations
      : undefined;
  if (!list) return { automations: [], errors: ["automations.json 必须是数组或 { automations: [] }"] };
  const errors: string[] = [];
  const automations: AutomationSpec[] = [];
  const ids = new Set<string>();
  list.forEach((item, index) => {
    const itemErrors = validateAutomationSpec(item, commands);
    const id = (item as { id?: string })?.id;
    if (id && ids.has(id)) itemErrors.push(`id 重复：${id}`);
    if (id) ids.add(id);
    for (const error of itemErrors) errors.push(`automations[${index}]: ${error}`);
    if (itemErrors.length === 0) automations.push(item as AutomationSpec);
  });
  return { automations, errors };
}
