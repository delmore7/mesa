/**
 * 引擎定义 → 原生定义 导入器（N9）：把 vendored 引擎（workflow-server conformance 形态）的
 * `schemaVersion 1.0` 定义映射成 Mesa 原生 `WfDefinition`。
 *
 * 映射纪律（与 workflow-binding / internalization 文档一致）：
 *  - 显式而非静默：引擎侧有、原生侧没有的语义（operations/opinionRequired、form 引用、
 *    不支持的 rejectTargets 目标）逐条出 warning；映射失败出结构化 problems；
 *  - cc 节点是引擎图节点、原生是审批节点 config.cc → 合并到前驱审批节点并重连边；
 *  - claimPool → claimGroup（role/orgUnit）；单 assignee → assignees[0]；
 *  - 映射完仍走 validateDefinition，导入产物必须能直接保存。
 */
import type { WfDefinition, WfNode, WfProblem, WfExpression } from "./wfNative.ts";
import { validateDefinition } from "./wfNative.ts";

interface EngineAssignee {
  source?: string;
  value?: string;
  field?: string;
  expression?: WfExpression;
}

interface EngineNode {
  id?: string;
  type?: string;
  name?: string;
  config?: Record<string, unknown>;
}

interface EngineEdge {
  id?: string;
  source?: string;
  target?: string;
  condition?: WfExpression;
  isDefault?: boolean;
}

export interface EngineImportResult {
  definition: WfDefinition | null;
  warnings: string[];
  problems: WfProblem[];
}

interface MappedAssignee {
  source: string;
  value?: string;
  field?: string;
  expression?: WfExpression;
  [key: string]: unknown;
}

function mapAssignee(raw: unknown, at: string, warnings: string[]): MappedAssignee | null {
  if (!raw || typeof raw !== "object") return null;
  const assignee = raw as EngineAssignee;
  switch (assignee.source) {
    case "user":
    case "role":
    case "orgUnit":
    case "orgUnitLeader":
      return { source: assignee.source, value: String(assignee.value ?? "") };
    case "initiator":
    case "initiatorLeader":
      return { source: assignee.source } as never;
    case "formField":
      if (typeof assignee.field !== "string" || assignee.field === "") {
        warnings.push(`${at}: formField 受派人缺 field`);
        return null;
      }
      return { source: "formField", field: assignee.field } as never;
    case "expression":
      if (!assignee.expression || typeof assignee.expression.source !== "string") {
        warnings.push(`${at}: expression 受派人缺表达式`);
        return null;
      }
      return { source: "expression", expression: { schemaVersion: "1.0", dialect: "standard", source: assignee.expression.source } } as never;
    default:
      warnings.push(`${at}: 不支持的受派人来源 ${String(assignee.source)}`);
      return null;
  }
}

function mapNode(raw: EngineNode, approvalIds: Set<string>, warnings: string[]): WfNode | null {
  const id = raw.id ?? "";
  const type = raw.type ?? "";
  const base = { id, type, name: raw.name };
  switch (type) {
    case "start":
    case "end":
    case "condition":
    case "parallel":
      return { ...base } as WfNode;
    case "join": {
      const mode = (raw.config?.mode === "any" ? "any" : "all") as "all" | "any";
      return { ...base, config: { joinMode: mode } } as WfNode;
    }
    case "message":
      return { ...base } as WfNode;
    case "approval": {
      const config = raw.config ?? {};
      const assignees: Array<Record<string, unknown>> = [];
      const single = mapAssignee(config.assignee, `${id}.assignee`, warnings);
      if (single) assignees.push(single);
      if (Array.isArray(config.assignees)) {
        for (const [index, item] of config.assignees.entries()) {
          const mapped = mapAssignee(item, `${id}.assignees[${index}]`, warnings);
          if (mapped) assignees.push(mapped);
        }
      }
      const configOut: Record<string, unknown> = { ...(assignees.length > 0 ? { assignees } : {}), mode: config.mode === "all" ? "all" : "any" };
      const claimPool = config.claimPool as EngineAssignee | undefined;
      if (claimPool && (claimPool.source === "role" || claimPool.source === "orgUnit")) {
        configOut.claimGroup = { source: claimPool.source, value: String(claimPool.value ?? "") };
        warnings.push(`${id}: 引擎 claimPool 映射为 claimGroup（${claimPool.source}:${String(claimPool.value ?? "")}）`);
      }
      const targets = Array.isArray(config.rejectTargets) ? config.rejectTargets.map(String) : [];
      const keptTargets = targets.filter((target) => approvalIds.has(target));
      for (const dropped of targets.filter((target) => !approvalIds.has(target))) {
        warnings.push(`${id}: rejectTargets 目标 ${dropped} 不是审批节点，已丢弃（原生只允许退回审批节点）`);
      }
      if (keptTargets.length > 0) configOut.rejectTargets = keptTargets;
      if (Array.isArray(config.fieldPermissions)) {
        const permissions = (config.fieldPermissions as Array<{ field?: string; access?: string }>)
          .filter((item) => typeof item.field === "string" && ["read", "write", "hidden"].includes(String(item.access)))
          .map((item) => ({ field: item.field, access: item.access }));
        if (permissions.length > 0) configOut.fieldPermissions = permissions;
      }
      return { ...base, config: configOut } as WfNode;
    }
    case "cc":
      // 由外层 cc 合并处理；这里返回 null 占位
      return null;
    case "subprocess": {
      const key = (raw.config?.definitionKey ?? (raw.config?.subprocess as { key?: string } | undefined)?.key ?? "") as string;
      if (key === "") {
        warnings.push(`${id}: subprocess 缺 definitionKey，保留节点但需手工补全`);
        return { ...base, config: {} } as WfNode;
      }
      return { ...base, config: { definitionKey: key } } as WfNode;
    }
    case "timer": {
      const hours = Number(raw.config?.hours ?? (raw.config?.timer as { hours?: number } | undefined)?.hours ?? 1);
      return { ...base, config: { hours: Number.isFinite(hours) && hours > 0 ? hours : 1 } } as WfNode;
    }
    case "integration": {
      const integration = String(raw.config?.integration ?? "");
      if (integration === "") warnings.push(`${id}: integration 节点缺集成 id`);
      return { ...base, config: { integration } } as WfNode;
    }
    case "decision":
      return { ...base, config: {} } as WfNode;
    default: {
      warnings.push(`${id}: 不支持的引擎节点类型 ${type}，已按 condition 导入（语义需人工确认）`);
      return { ...base, type: "condition" } as WfNode;
    }
  }
}

interface EngineFormProperty {
  type?: string;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  "x-wf"?: { widget?: string; label?: string; placeholder?: string; options?: Array<{ value?: string; label?: string }> };
}

/** 引擎表单（jsonSchema + uiSchema）→ 原生 formSpec（N9 扩充） */
export function importEngineForm(form: unknown, warnings: string[]): WfDefinition["formSpec"] {
  if (!form || typeof form !== "object") return undefined;
  const schema = (form as { jsonSchema?: { properties?: Record<string, EngineFormProperty>; required?: string[] } }).jsonSchema;
  if (!schema?.properties) return undefined;
  const required = new Set(schema.required ?? []);
  const fields: NonNullable<WfDefinition["formSpec"]>["fields"] = [];
  for (const [name, property] of Object.entries(schema.properties)) {
    const widget = property["x-wf"]?.widget ?? (property.type === "number" ? "number" : "text");
    let type: "text" | "number" | "textarea" | "select" = "text";
    if (widget === "textarea") type = "textarea";
    else if (widget === "number") type = "number";
    else if (widget === "select" || widget === "radio" || widget === "checkbox") type = "select";
    const options: Array<{ value?: string; label?: string }> | undefined = property["x-wf"]?.options
      ?? (Array.isArray(property.enum) ? property.enum.map((value) => ({ value: String(value) })) : undefined)
      ?? (widget === "checkbox" ? [{ value: "true" }, { value: "false" }] : undefined);
    if (type === "select" && (!options || options.length === 0)) {
      warnings.push(`表单字段 ${name}: select 缺选项，已按 text 导入`);
      type = "text";
    }
    const field: Record<string, unknown> = { name, label: property["x-wf"]?.label ?? name, type, required: required.has(name) };
    if (property["x-wf"]?.placeholder) field.placeholder = property["x-wf"].placeholder;
    if (property.maxLength !== undefined) field.maxLength = property.maxLength;
    if (property.minimum !== undefined) field.min = property.minimum;
    if (property.maximum !== undefined) field.max = property.maximum;
    if (type === "select" && options) field.options = options.map((option) => ({ value: String(option.value ?? ""), ...(option.label ? { label: option.label } : {}) }));
    fields.push(field as never);
  }
  const layout = (form as { uiSchema?: { layout?: Array<{ type?: string; title?: string; fields?: string[] }> } }).uiSchema?.layout;
  const sections = (layout ?? [])
    .filter((section) => section.type === "section" && Array.isArray(section.fields))
    .map((section, index) => ({ id: `section-${index + 1}`, title: section.title ?? "基本信息", fields: (section.fields ?? []).filter((name) => fields.some((field) => field.name === name)) }))
    .filter((section) => section.fields.length > 0);
  return { version: 1, fields, ...(sections.length > 0 ? { sections } : {}) };
}

/** 导入引擎形态定义（含 { definition } / { definitions } 包装均由调用方解包）；可选伴随表单一起映射 */
export function importEngineDefinition(raw: unknown, form?: unknown): EngineImportResult {
  const warnings: string[] = [];
  if (!raw || typeof raw !== "object") return { definition: null, warnings, problems: [{ code: "INVALID_SCHEMA", message: "不是对象" }] };
  const source = raw as { key?: string; name?: string; version?: string; nodes?: EngineNode[]; edges?: EngineEdge[]; form?: unknown; settings?: unknown };
  const mappedForm = importEngineForm(form ?? source.form, warnings);
  if (source.form !== undefined && form === undefined) warnings.push("引擎 definition.form 是引用；如需表单请同时传 form 定义（import-engine body.form）");
  const engineSettings = (source.settings ?? undefined) as Record<string, unknown> | undefined;
  const settingsOut: NonNullable<WfDefinition["settings"]> = {};
  if (engineSettings) {
    if (engineSettings.businessCalendar === true) settingsOut.businessCalendar = true;
    if (typeof engineSettings.allowWithdraw === "boolean") settingsOut.allowWithdraw = engineSettings.allowWithdraw;
    if (engineSettings.withdrawPolicy === "always") settingsOut.withdrawPolicy = "always";
    else if (engineSettings.withdrawPolicy !== undefined) {
      warnings.push(`settings.withdrawPolicy=${String(engineSettings.withdrawPolicy)} 不支持（仅 always），已丢弃`);
    }
    if (Array.isArray(engineSettings.initiatorRoles)) {
      const roles = engineSettings.initiatorRoles.filter((role): role is string => typeof role === "string" && role.trim() !== "");
      if (roles.length > 0) settingsOut.initiatorRoles = roles;
    }
    if (Array.isArray(engineSettings.triggers)) {
      const mapped = (engineSettings.triggers as Array<{ id?: string; type?: string; everyMinutes?: number }>)
        .filter((trigger) => trigger.type === "webhook" || trigger.type === "schedule")
        .map((trigger) => ({ id: String(trigger.id ?? ""), type: trigger.type as "webhook" | "schedule", ...(trigger.everyMinutes ? { everyMinutes: trigger.everyMinutes } : {}) }));
      if (mapped.length > 0) settingsOut.triggers = mapped;
    }
    for (const key of Object.keys(engineSettings)) {
      if (key === "businessCalendar" || key === "triggers" || key === "initiatorRoles" || key === "allowWithdraw" || key === "withdrawPolicy") continue;
      warnings.push(`settings.${key} 未映射（原生无对应语义，需要时请在设计器/项目配置里声明）`);
    }
  }
  const engineNodes = Array.isArray(source.nodes) ? source.nodes : [];
  const engineEdges = Array.isArray(source.edges) ? source.edges : [];
  const approvalIds = new Set(engineNodes.filter((node) => node.type === "approval").map((node) => String(node.id ?? "")));
  const nodes: WfNode[] = [];
  for (const node of engineNodes) {
    const mapped = mapNode(node, approvalIds, warnings);
    if (mapped) nodes.push(mapped);
  }
  // cc 节点：合并到前驱审批节点的 config.cc，并把边重连为 前驱 → 后继
  const ccNodes = engineNodes.filter((node) => node.type === "cc");
  let edges: Array<{ id: string; source: string; target: string; condition?: WfExpression; isDefault?: boolean }> = engineEdges.map((edge) => ({
    id: String(edge.id ?? ""),
    source: String(edge.source ?? ""),
    target: String(edge.target ?? ""),
    ...(edge.condition ? { condition: { schemaVersion: "1.0" as const, dialect: "standard" as const, source: String(edge.condition.source ?? ""), resultType: edge.condition.resultType } } : {}),
    ...(edge.isDefault ? { isDefault: true } : {}),
  }));
  for (const cc of ccNodes) {
    const ccId = String(cc.id ?? "");
    const incoming = edges.filter((edge) => edge.target === ccId);
    const outgoing = edges.filter((edge) => edge.source === ccId);
    if (incoming.length === 0 || outgoing.length === 0) {
      warnings.push(`${ccId}: cc 节点缺少前驱或后继，已丢弃`);
    } else {
      const recipients = (Array.isArray(cc.config?.recipients) ? cc.config.recipients as EngineAssignee[] : [])
        .map((item) => String(item.value ?? ""))
        .filter(Boolean);
      const predecessorId = incoming[0]!.source;
      const predecessor = nodes.find((node) => node.id === predecessorId);
      if (predecessor?.type === "approval" && recipients.length > 0) {
        predecessor.config = { ...(predecessor.config ?? {}), cc: recipients };
        warnings.push(`${ccId}: 引擎 cc 节点合并为 ${predecessorId}.config.cc（${recipients.join(",")}）`);
      } else if (recipients.length > 0) {
        warnings.push(`${ccId}: 前驱 ${predecessorId} 不是审批节点，抄送未合并（已丢弃）`);
      }
    }
    edges = edges.filter((edge) => edge.source !== ccId && edge.target !== ccId).concat(
      edges.filter((edge) => edge.target === ccId).flatMap((inEdge) =>
        edges.filter((edge) => edge.source === ccId).map((outEdge) => ({
          id: `${inEdge.id}-${outEdge.id}`,
          source: inEdge.source,
          target: outEdge.target,
          ...(inEdge.condition ? { condition: inEdge.condition } : {}),
        })),
      ),
    );
  }
  const definition = {
    schemaVersion: "1.0",
    key: String(source.key ?? ""),
    name: String(source.name ?? source.key ?? ""),
    version: String(source.version ?? "1.0.0"),
    nodes,
    edges,
    ...(mappedForm ? { formSpec: mappedForm } : {}),
    ...(Object.keys(settingsOut).length > 0 ? { settings: settingsOut } : {}),
  } as WfDefinition;
  const problems = validateDefinition(definition);
  return { definition, warnings, problems };
}
