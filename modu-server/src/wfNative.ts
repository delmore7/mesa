/**
 * 原生工作流运行时（N1，workflow-native.md）：引擎语义在 modu-server 进程内、零外部依赖。
 *
 * 目标（用户决策 2026-11-29）：vendored 引擎的能力**全量实现**在现有框架内——
 * 不依赖独立进程 / 独立 Postgres / NestJS；状态落 `modu_rt.wf_*`（B1 三分事实的 rt 段），
 * 表达式用平台 MBEL（同一 wasm，与引擎 wasm 对拍已 34/34），发起/审批/事件与平台审计同源。
 *
 * 定义格式与 vendored 引擎的 `schemaVersion:"1.0"` 对齐（key/name/version/nodes/edges），
 * 因此引擎的 conformance 场景与 demo 定义可直接作为**移植神谕**（分批收窄，见文档 N1–N6）。
 *
 * N1 范围（已实现）：start/approval/condition/end 节点、条件边（MBEL）+ 默认边、
 * any/all 审批（多受派人）、approve/reject、实例/任务/事件持久化、定义校验（单 start、
 * 可达性、前向环拦截、审批人必填）。N2+：parallel/join、message/subprocess、定时器、
 * 表单/字段权限、版本发布态、管理动作。
 */
import { randomUUID } from "node:crypto";

import { evalMbelSync } from "@modu/core/mbel/bridge.ts";
import type { SqlDatabase } from "./store.ts";

export interface WfExpression {
  schemaVersion: "1.0";
  dialect?: "standard";
  source: string;
  resultType?: string;
}

export type WfAssignee =
  | { source: "user"; value: string }
  | { source: "role"; value: string }
  | { source: "orgUnit"; value: string }
  | { source: "formField"; field: string }
  | { source: "initiator" }
  | { source: "orgUnitLeader"; value: string }
  | { source: "initiatorLeader" }
  | { source: "expression"; expression: WfExpression };

export interface WfNode {
  id: string;
  type: "start" | "approval" | "condition" | "parallel" | "join" | "message" | "integration" | "subprocess" | "timer" | "decision" | "end";
  name: string;
  config?: {
    assignees?: WfAssignee[];
    mode?: "any" | "all";
    /** 会签顺序：true = 逐人顺序审批（前一位通过后下一位才出现） */
    sequence?: boolean;
    /** 回退目标（驳回时允许退回的审批节点 id；缺省 = 终止实例） */
    rejectTargets?: string[];
    /** join 节点：all = 等待全部分支（缺省）/ any = 任一支到达即合流（取消其余分支） */
    joinMode?: "all" | "any";
    /** 审批超时（小时，可为小数；到点由定时器按 action 处理） */
    timeoutHours?: number;
    /** 超时动作（缺省 remind） */
    timeoutAction?: "remind" | "escalate" | "autoApprove" | "autoReject";
    /** escalate 时的目标审批人 userId */
    escalateTo?: string;
    /** 字段级权限（N6）：该节点可写/只读/隐藏的字段 */
    fieldPermissions?: WfFieldPermission[];
    /** 抄送（N6）：任务创建时记录抄送事件 */
    cc?: string[];
    /** 认领池（N8b）：不预派受派人，候选人（角色/组织）自行认领 */
    claimGroup?: { source: "role" | "orgUnit"; value: string };
    /** 集成节点：integrations.json 里的集成 id（N6b） */
    integration?: string;
    /** 集成节点入参（与 `form: instance.data` 合并） */
    input?: Record<string, unknown>;
    /** 集成失败策略（缺省 fail） */
    onError?: "fail" | "skip";
    /** 集成重试（N8d）：最多尝试次数（含首次），失败每次记重试事件 */
    maxAttempts?: number;
    /** 集成响应回写（JSON pointer 取值后写入 instance.data[field]） */
    responseMapping?: { field: string; pointer?: string };
    /** 子流程：被调定义 key（版本缺省取最新 published） */
    definitionKey?: string;
    version?: string;
    /** 子流程完成时把子实例 data 写入父实例 data[outputField]（缺省 subprocessOutput） */
    outputField?: string;
    /** 中间定时等待（N8c）：小时数（可为小数） */
    hours?: number;
    /** 决策节点（N8f）：引用的决策表 id */
    decisionTable?: string;
    /** 决策未命中策略（缺省 fail） */
    decisionOnMiss?: "fail" | "skip";
    /** 决策命中的输出写入 data[outputField]（缺省平铺到 data） */
    decisionOutputField?: string;
  };
}

export interface WfDecisionRule {
  id: string;
  /** 行条件：全部为真才命中（MBEL 布尔表达式，AND 语义） */
  when: WfExpression[];
  /** 输出值：字面量，或 { source } 形式的 MBEL 表达式 */
  outputs: Record<string, unknown>;
}

export interface WfDecisionTable {
  id: string;
  /** first = 首行命中（缺省）；unique = 必须唯一命中，多中即错 */
  hitPolicy?: "first" | "unique";
  outputs: string[];
  rules: WfDecisionRule[];
}

export interface WfEdge {
  id: string;
  source: string;
  target: string;
  condition?: WfExpression;
  isDefault?: boolean;
}

export interface WfDefinition {
  schemaVersion: "1.0";
  key: string;
  name: string;
  version: string;
  /** 展示元数据（流程库分组/卡片用，仅 UI 用途，不参与执行） */
  category?: string;
  description?: string;
  icon?: string;
  nodes: WfNode[];
  edges: WfEdge[];
  /** 定义级设置（N5：业务日历；N8d：触发） */
  settings?: {
    businessCalendar?: boolean;
    /** 发起人角色限制（N9：引擎 initiatorRoles 映射；空=不限制；system:* 不受限） */
    initiatorRoles?: string[];
    /** 撤回开关（N9：引擎 allowWithdraw 映射；缺省允许） */
    allowWithdraw?: boolean;
    /** 撤回策略（N9：引擎 withdrawPolicy 映射；当前仅支持 always=运行期随时可撤回） */
    withdrawPolicy?: "always";
    /** 触发声明（N8d）：webhook 需声明才可被外部触发；schedule 由定时器 worker 按 everyMinutes 发起 */
    triggers?: Array<{ id: string; type: "webhook" | "schedule"; everyMinutes?: number; condition?: WfExpression }>;
  };
  /** 画布布局（设计器产物，仅 UI 用途；运行时忽略） */
  layout?: { nodes?: Record<string, { x: number; y: number }> };
  /** 决策表（N8f，DMN 类）：条件与输出都经 MBEL 求值，不引入第二套表达式语义 */
  decisionTables?: WfDecisionTable[];
  /** 表单 schema（N6：启动时按 required/type 校验；设计器产物） */
  formSpec?: WfFormSpec;
}

export interface WfFormField {
  name: string;
  label?: string;
  type?: "text" | "number" | "textarea" | "select";
  required?: boolean;
  placeholder?: string;
  options?: Array<{ value: string; label?: string }>;
  /** 数字范围（仅 type=number） */
  min?: number;
  max?: number;
  /** 字符串长度上限（text/textarea） */
  maxLength?: number;
}

export interface WfFormSection {
  id: string;
  title: string;
  /** 该分区包含的字段名（渲染顺序按 fields 原顺序） */
  fields: string[];
}

export interface WfFormSpec {
  version: 1;
  fields: WfFormField[];
  /** 分组（可选）：未列出的字段渲染在最后；运行时校验不受影响 */
  sections?: WfFormSection[];
}

/** 字段级权限（N6）：审批节点上对该节点表单字段的读写/隐藏约束 */
export interface WfFieldPermission {
  field: string;
  access: "read" | "write" | "hidden";
}

export class WfNativeError extends Error {
  readonly code: string;
  /** 结构化问题（定义校验失败时携带，供设计器定位节点） */
  readonly problems?: WfProblem[];
  constructor(code: string, message: string, problems?: WfProblem[]) {
    super(message);
    this.name = "WfNativeError";
    this.code = code;
    if (problems) this.problems = problems;
  }
}

/** 受派人解析器：把定义里的受派人声明解析成用户 id 列表（N1 由调用方注入；N2 接 IAM 目录） */
export interface WfIntegrationResult {
  ok: boolean;
  status?: string;
  response?: unknown;
}

/** 运行时注入（集成执行器等；由 CommandService 提供，避免 wfNative 依赖具体实现） */
export interface WfRuntime {
  runIntegration?: (integrationId: string, input: Record<string, unknown>) => Promise<WfIntegrationResult>;
}

export type AssigneeResolver = (assignee: WfAssignee, ctx: { form: Record<string, unknown>; initiator: string }) => Promise<string[]>;

/** 定义问题（错误码与 vendored 引擎 inspectDefinition 对齐；N3 起逐条对齐） */
export interface WfProblem {
  code: string;
  message: string;
  /** 问题归属节点（N9：设计器点击问题定位节点） */
  nodeId?: string;
  /** 问题归属边（N9：设计器点击问题定位连线） */
  edgeId?: string;
}

/** 定义生命周期（与引擎发布状态机对齐：draft → published → deprecated → archived） */
export type WfDefinitionStatus = "draft" | "published" | "deprecated" | "archived";
export const WF_DEFINITION_STATUSES: readonly WfDefinitionStatus[] = ["draft", "published", "deprecated", "archived"];
const WF_SUPPORTED_NODE_TYPES = new Set(["start", "approval", "condition", "parallel", "join", "message", "integration", "subprocess", "timer", "decision", "end"]);

/** 定义校验（与引擎 inspectDefinition 对齐：MISSING_START / MULTIPLE_START / MISSING_END /
 *  DUPLICATE_NODE / DUPLICATE_EDGE / UNKNOWN_EDGE_NODE / DEAD_END / UNREACHABLE_NODE / FORWARD_CYCLE；
 *  N1/N2 未实现的节点类型显式报 NODE_TYPE_NOT_SUPPORTED，绝不静默跳过） */
export function validateDefinition(def: WfDefinition): WfProblem[] {
  const problems: WfProblem[] = [];
  const push = (code: string, message: string, nodeId?: string, edgeId?: string): void => {
    problems.push({ code, message, ...(nodeId ? { nodeId } : {}), ...(edgeId ? { edgeId } : {}) });
  };
  if (!def || def.schemaVersion !== "1.0") push("INVALID_SCHEMA", "schemaVersion 必须是 1.0");
  if (typeof def?.key !== "string" || def.key === "") push("MISSING_KEY", "key 必填");
  if (typeof def?.version !== "string" || def.version === "") push("MISSING_VERSION", "version 必填");
  for (const field of ["category", "description", "icon"] as const) {
    if (def?.[field] !== undefined && typeof def[field] !== "string") push("INVALID_META", `${field} 必须是字符串`);
  }
  if (def?.settings?.allowWithdraw !== undefined && typeof def.settings.allowWithdraw !== "boolean") {
    push("INVALID_SETTINGS", "settings.allowWithdraw 必须是布尔值");
  }
  if (def?.settings?.withdrawPolicy !== undefined && def.settings.withdrawPolicy !== "always") {
    push("INVALID_SETTINGS", `settings.withdrawPolicy 不支持：${String(def.settings.withdrawPolicy)}（当前仅 always）`);
  }
  if (def?.settings?.initiatorRoles !== undefined) {
    if (!Array.isArray(def.settings.initiatorRoles) || def.settings.initiatorRoles.some((role) => typeof role !== "string" || role.trim() === "")) {
      push("INVALID_SETTINGS", "settings.initiatorRoles 必须是非空字符串数组");
    }
  }
  if (def?.settings?.triggers !== undefined) {
    if (!Array.isArray(def.settings.triggers)) push("INVALID_TRIGGER", "settings.triggers 必须是数组");
    else {
      const triggerIds = new Set<string>();
      for (const trigger of def.settings.triggers) {
        if (!trigger || typeof trigger.id !== "string" || trigger.id === "") push("INVALID_TRIGGER", "触发缺 id");
        else if (triggerIds.has(trigger.id)) push("INVALID_TRIGGER", `触发 id 重复：${trigger.id}`);
        else triggerIds.add(trigger.id);
        if (trigger?.type !== "webhook" && trigger?.type !== "schedule") push("INVALID_TRIGGER", `触发 ${trigger?.id} 类型必须是 webhook/schedule`);
        if (trigger?.type === "schedule" && (!Number.isFinite(trigger.everyMinutes) || (trigger.everyMinutes as number) <= 0)) {
          push("INVALID_TRIGGER", `定时触发 ${trigger.id} 必须声明正数 everyMinutes`);
        }
      }
    }
  }
  if (def?.decisionTables !== undefined) {
    if (!Array.isArray(def.decisionTables)) push("INVALID_DECISION_TABLE", "decisionTables 必须是数组");
    else {
      const ids = new Set<string>();
      for (const table of def.decisionTables) {
        if (!table || typeof table.id !== "string" || table.id === "") push("INVALID_DECISION_TABLE", "决策表缺 id");
        else if (ids.has(table.id)) push("INVALID_DECISION_TABLE", `决策表 id 重复：${table.id}`);
        else ids.add(table.id);
        if (table?.hitPolicy !== undefined && !["first", "unique"].includes(table.hitPolicy)) push("INVALID_DECISION_TABLE", `决策表 ${table.id} 的 hitPolicy 必须是 first/unique`);
        if (!Array.isArray(table?.outputs) || table.outputs.length === 0) push("INVALID_DECISION_TABLE", `决策表 ${table.id} 必须声明 outputs`);
        if (!Array.isArray(table?.rules) || table.rules.length === 0) push("INVALID_DECISION_TABLE", `决策表 ${table.id} 至少一条规则`);
        for (const rule of table?.rules ?? []) {
          if (!rule || typeof rule.id !== "string" || rule.id === "") push("INVALID_DECISION_TABLE", `决策表 ${table.id} 的规则缺 id`);
          if (!Array.isArray(rule?.when) || rule.when.length === 0) push("INVALID_DECISION_TABLE", `决策表 ${table.id} 的规则 ${rule?.id} 必须声明 when`);
          if (!rule?.outputs || typeof rule.outputs !== "object") push("INVALID_DECISION_TABLE", `决策表 ${table.id} 的规则 ${rule?.id} 必须声明 outputs`);
        }
      }
    }
  }
  if (def?.formSpec !== undefined) {
    const formSpec = def.formSpec as { version?: number; fields?: unknown } | undefined;
    if (!formSpec || formSpec.version !== 1 || !Array.isArray(formSpec.fields)) {
      push("INVALID_FORM_SPEC", "formSpec 必须是 { version:1, fields: [] }");
    } else {
      const names = new Set<string>();
      for (const field of (formSpec.fields as Array<{ name?: string; type?: string; min?: number; max?: number; maxLength?: number; options?: unknown[] }>)) {
        if (!field || typeof field.name !== "string" || field.name === "") push("INVALID_FORM_SPEC", "formSpec 字段缺 name");
        else if (names.has(field.name)) push("INVALID_FORM_SPEC", `formSpec 字段名重复：${field.name}`);
        else names.add(field.name);
        if (field?.type !== undefined && !["text", "number", "textarea", "select"].includes(field.type)) {
          push("INVALID_FORM_SPEC", `formSpec 字段 ${field.name} 类型非法：${field.type}`);
        }
        if (field?.min !== undefined && field?.max !== undefined && Number(field.min) > Number(field.max)) {
          push("INVALID_FORM_SPEC", `formSpec 字段 ${field.name} 的 min 不能大于 max`);
        }
        if (field?.maxLength !== undefined && (!Number.isInteger(field.maxLength) || (field.maxLength as number) <= 0)) {
          push("INVALID_FORM_SPEC", `formSpec 字段 ${field.name} 的 maxLength 必须是正整数`);
        }
        if (field?.type === "select" && (!Array.isArray(field.options) || field.options.length === 0)) {
          push("INVALID_FORM_SPEC", `formSpec 字段 ${field.name} 类型为 select 时必须给 options`);
        }
      }
      const sectionIds = new Set<string>();
      const seenFields = new Set<string>();
      for (const section of (formSpec as { sections?: Array<{ id?: string; title?: string; fields?: unknown[] }> }).sections ?? []) {
        if (!section || typeof section.id !== "string" || section.id === "") push("INVALID_FORM_SPEC", "formSpec 分区缺 id");
        else if (sectionIds.has(section.id)) push("INVALID_FORM_SPEC", `formSpec 分区 id 重复：${section.id}`);
        else sectionIds.add(section.id);
        for (const fieldName of section?.fields ?? []) {
          if (!names.has(String(fieldName))) push("INVALID_FORM_SPEC", `formSpec 分区 ${section.id} 引用了不存在的字段：${String(fieldName)}`);
          else if (seenFields.has(String(fieldName))) push("INVALID_FORM_SPEC", `formSpec 字段 ${String(fieldName)} 出现在多个分区`);
          else seenFields.add(String(fieldName));
        }
      }
    }
  }
  if (!Array.isArray(def?.nodes) || def.nodes.length === 0) push("MISSING_NODES", "nodes 必须是非空数组");
  if (!Array.isArray(def?.edges)) push("INVALID_EDGES", "edges 必须是数组");
  const nodes = Array.isArray(def?.nodes) ? def.nodes : [];
  const edges = Array.isArray(def?.edges) ? def.edges : [];
  const ids = new Set<string>();
  for (const node of nodes) {
    if (!node || typeof node.id !== "string" || node.id === "") push("DUPLICATE_NODE", "节点缺 id", node.id);
    else if (ids.has(node.id)) push("DUPLICATE_NODE", `节点 id 重复：${node.id}`, node.id);
    else ids.add(node.id);
    if (!node?.type || !WF_SUPPORTED_NODE_TYPES.has(node.type)) {
      push("NODE_TYPE_NOT_SUPPORTED", `节点 ${node?.id} 类型 ${node?.type} 在 N1/N2 未实现（支持 start/approval/condition/end；并行/汇合/消息/子流程见 N4）`, node?.id);
    }
    if (node?.type === "approval" && (!Array.isArray(node.config?.assignees) || node.config!.assignees!.length === 0) && !node.config?.claimGroup) {
      push("MISSING_ASSIGNEES", `审批节点 ${node.id} 必须声明 assignees（或用 claimGroup 认领池）`, node.id);
    }
    if (node?.type === "approval" && node.config?.claimGroup && !["role", "orgUnit"].includes(node.config.claimGroup.source as string)) {
      push("INVALID_CLAIM_GROUP", `节点 ${node.id} 的 claimGroup.source 必须是 role/orgUnit`, node.id);
    }
    if (node?.type === "parallel") {
      const out = edges.filter((edge) => edge.source === node.id).length;
      if (out < 2) push("INVALID_PARALLEL", `并行节点 ${node.id} 至少需要两条出边（当前 ${out}）`, node.id);
    }
    if (node?.type === "join") {
      const inbound = edges.filter((edge) => edge.target === node.id).length;
      if (inbound < 1) push("INVALID_JOIN", `汇合节点 ${node.id} 缺少入边`, node.id);
    }
    if (node?.type === "integration") {
      if (typeof node.config?.integration !== "string" || node.config.integration === "") {
        push("INVALID_INTEGRATION", `集成节点 ${node.id} 必须声明 config.integration`, node.id);
      }
      if (node.config?.onError !== undefined && !["fail", "skip"].includes(node.config.onError)) {
        push("INVALID_INTEGRATION", `集成节点 ${node.id} 的 onError 必须是 fail/skip`, node.id);
      }
      if (node.config?.maxAttempts !== undefined && (!Number.isInteger(node.config.maxAttempts) || (node.config.maxAttempts as number) < 1 || (node.config.maxAttempts as number) > 5)) {
        push("INVALID_INTEGRATION", `集成节点 ${node.id} 的 maxAttempts 必须是 1..5 的整数`, node.id);
      }
    }
    if (node?.type === "timer" && (!Number.isFinite(node.config?.hours) || (node.config?.hours as number) <= 0)) {
      push("INVALID_TIMER", `定时等待节点 ${node.id} 必须声明正数 config.hours`, node.id);
    }
    if (node?.type === "decision") {
      if (typeof node.config?.decisionTable !== "string" || node.config.decisionTable === "") {
        push("INVALID_DECISION_TABLE", `决策节点 ${node.id} 必须声明 config.decisionTable`, node.id);
      } else if (!(def?.decisionTables ?? []).some((table) => table.id === node.config!.decisionTable)) {
        push("INVALID_DECISION_TABLE", `决策节点 ${node.id} 引用了不存在的决策表：${node.config.decisionTable}`, node.id);
      }
    }
    if (node?.type === "subprocess" && (typeof node.config?.definitionKey !== "string" || node.config.definitionKey === "")) {
      push("INVALID_SUBPROCESS", `子流程节点 ${node.id} 必须声明 config.definitionKey`, node.id);
    }
    if (Array.isArray(node?.config?.fieldPermissions)) {
      for (const item of node.config!.fieldPermissions!) {
        if (!item || typeof item.field !== "string" || item.field === "" || !["read", "write", "hidden"].includes(item.access)) {
          push("INVALID_FIELD_PERMISSION", `节点 ${node.id} 的 fieldPermissions 非法（需要 {field, access: read|write|hidden}）`, node.id);
        }
      }
    }
    if (node?.config?.timeoutHours !== undefined && (!Number.isFinite(node.config.timeoutHours) || node.config.timeoutHours <= 0)) {
      push("INVALID_TIMEOUT", `节点 ${node.id} 的 timeoutHours 必须是正数`, node.id);
    }
    if (node?.config?.timeoutAction !== undefined && !["remind", "escalate", "autoApprove", "autoReject"].includes(node.config.timeoutAction)) {
      push("INVALID_TIMEOUT_ACTION", `节点 ${node.id} 的 timeoutAction 必须是 remind/escalate/autoApprove/autoReject`, node.id);
    }
    if (node?.config?.timeoutAction === "escalate" && (typeof node.config.escalateTo !== "string" || node.config.escalateTo === "")) {
      push("INVALID_TIMEOUT_ACTION", `节点 ${node.id} 的 timeoutAction=escalate 时必须给 escalateTo`, node.id);
    }
    if (Array.isArray(node?.config?.rejectTargets)) {
      for (const target of node.config!.rejectTargets!) {
        const targetNode = nodes.find((item) => item.id === target);
        if (!targetNode || targetNode.type !== "approval") {
          push("INVALID_REJECT_TARGET", `节点 ${node.id} 的回退目标 ${target} 不存在或不是审批节点`, node.id);
        }
      }
    }
  }
  const starts = nodes.filter((node) => node.type === "start");
  const ends = nodes.filter((node) => node.type === "end");
  if (starts.length === 0) push("MISSING_START", "必须恰有一个 start 节点（当前 0）");
  else if (starts.length > 1) push("MULTIPLE_START", `必须恰有一个 start 节点（当前 ${starts.length}）`);
  if (ends.length === 0) push("MISSING_END", "至少一个 end 节点");
  const edgeIds = new Set<string>();
  for (const edge of edges) {
    if (!edge?.id || edgeIds.has(edge.id)) push("DUPLICATE_EDGE", `边 id 缺失或重复：${edge?.id}`, undefined, edge?.id);
    else edgeIds.add(edge.id);
    if (!ids.has(edge?.source) || !ids.has(edge?.target)) push("UNKNOWN_EDGE_NODE", `边 ${edge?.id} 引用了不存在的节点（${edge?.source} → ${edge?.target}）`, undefined, edge?.id);
  }
  // 前向环拦截（与引擎同一纪律：回退只能走显式 rejectTargets，N4 引入）
  if (starts.length === 1 && problems.length === 0) {
    const outgoing = new Map<string, string[]>();
    for (const edge of edges) {
      const list = outgoing.get(edge.source) ?? [];
      list.push(edge.target);
      outgoing.set(edge.source, list);
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const walk = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      for (const next of outgoing.get(id) ?? []) {
        if (walk(next)) return true;
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    if (walk(starts[0]!.id)) push("FORWARD_CYCLE", "定义含前向环（FORWARD_CYCLE）——回退请用显式目标，不允许成环");
    for (const node of nodes) {
      if (!visited.has(node.id)) push("UNREACHABLE_NODE", `节点 ${node.id} 不可达（从 start 出发无法到达）`);
    }
    const outDegree = new Map<string, number>();
    for (const edge of edges) outDegree.set(edge.source, (outDegree.get(edge.source) ?? 0) + 1);
    for (const node of nodes) {
      if (node.type !== "end" && (outDegree.get(node.id) ?? 0) === 0) push("DEAD_END", `节点 ${node.id} 是死端（非 end 但没有出边）`);
    }
  }
  return problems;
}

/**
 * 业务日历：按工作日累计 hours（周六/周日跳过；当前小时精度）。
 * `settings.businessCalendar` 开启时用于审批超时 deadline 计算。
 */
export function addBusinessHours(start: Date, hours: number): Date {
  const at = new Date(start.getTime());
  let remaining = hours;
  // 若从周末开始，先推到下一个工作日
  while (at.getDay() === 0 || at.getDay() === 6) {
    at.setDate(at.getDate() + 1);
    at.setHours(9, 0, 0, 0);
  }
  while (remaining > 0) {
    const step = Math.min(remaining, 24);
    at.setHours(at.getHours() + step);
    remaining -= step;
    while (at.getDay() === 0 || at.getDay() === 6) {
      at.setDate(at.getDate() + 1);
      at.setHours(9, 0, 0, 0);
    }
  }
  return at;
}

function deadlineFor(node: WfNode, base: Date, businessCalendar: boolean): string | null {
  const hours = node.config?.timeoutHours;
  if (hours === undefined) return null;
  const at = businessCalendar ? addBusinessHours(base, hours) : new Date(base.getTime() + hours * 3600_000);
  return at.toISOString();
}

export interface WfDecisionOutcome {
  matched: boolean;
  ruleId?: string;
  values?: Record<string, unknown>;
  ambiguous?: string[];
}

/** 决策表求值（N8f）：when/输出均走 MBEL；first 取首中，unique 多中即错 */
export function evaluateDecisionTable(
  table: WfDecisionTable,
  env: { form: Record<string, unknown>; initiator: string },
): WfDecisionOutcome {
  const matches: Array<{ rule: WfDecisionRule; values: Record<string, unknown> }> = [];
  for (const rule of table.rules) {
    const hit = rule.when.every((condition) => {
      const value = evalMbelSync(condition.source, { form: env.form, initiator: env.initiator });
      return value === true;
    });
    if (!hit) continue;
    const values: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(rule.outputs ?? {})) {
      if (raw && typeof raw === "object" && typeof (raw as { source?: unknown }).source === "string") {
        values[key] = evalMbelSync((raw as { source: string }).source, { form: env.form, initiator: env.initiator });
      } else {
        values[key] = raw;
      }
    }
    matches.push({ rule, values });
    if ((table.hitPolicy ?? "first") === "first") break;
  }
  if (matches.length === 0) return { matched: false };
  if ((table.hitPolicy ?? "first") === "unique" && matches.length > 1) {
    return { matched: false, ambiguous: matches.map((item) => item.rule.id) };
  }
  return { matched: true, ruleId: matches[0]!.rule.id, values: matches[0]!.values };
}

function evalCondition(expression: WfExpression | undefined, env: { form: Record<string, unknown>; initiator: string }): boolean {
  if (!expression) return true;
  const value = evalMbelSync(expression.source, { form: env.form, initiator: env.initiator });
  return value === true;
}

/** 落定义（key+version 幂等：重复导入只更新定义体，不改状态；status 只在首次插入生效） */
export async function saveDefinition(db: SqlDatabase, def: WfDefinition, status: WfDefinitionStatus = "published"): Promise<void> {
  await db.query(
    `insert into modu_rt.wf_definitions (key, version, status, definition) values ($1,$2,$3,$4::jsonb)
     on conflict (key, version) do update set definition = excluded.definition`,
    [def.key, def.version, status, JSON.stringify(def)],
  );
}

/** 定义清单（N9：设计器「打开定义」用） */
export async function listDefinitions(
  db: SqlDatabase,
  options: { key?: string; q?: string; status?: string; limit?: number; offset?: number } = {},
): Promise<Array<{ key: string; version: string; status: WfDefinitionStatus; name: string; category?: string; description?: string; icon?: string }>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.key) {
    params.push(options.key);
    conditions.push(`key = $${params.length}`);
  }
  if (options.q) {
    params.push(`%${options.q}%`);
    conditions.push(`(key ilike $${params.length} or coalesce(definition->>'name','') ilike $${params.length})`);
  }
  if (options.status) {
    params.push(options.status);
    conditions.push(`status = $${params.length}`);
  }
  params.push(Math.min(Math.max(options.limit ?? 100, 1), 200));
  const limitParam = params.length;
  params.push(Math.max(options.offset ?? 0, 0));
  const offsetParam = params.length;
  const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
  const result = await db.query<{ key: string; version: string; status: WfDefinitionStatus; name: string; category?: string; description?: string; icon?: string }>(
    `select key, version, status, definition->>'name' as name, definition->>'category' as category,
            definition->>'description' as description, definition->>'icon' as icon
       from modu_rt.wf_definitions ${where} order by created_at desc limit $${limitParam} offset $${offsetParam}`,
    params,
  );
  return result.rows;
}

export interface WfDefinitionRecord {
  key: string;
  version: string;
  status: WfDefinitionStatus;
  definition: WfDefinition;
}

/** 读定义（缺 version = 最新**已发布**版本，与引擎发布态语义一致） */
export async function getDefinitionRecord(db: SqlDatabase, key: string, version?: string): Promise<WfDefinitionRecord | undefined> {
  const result = version
    ? await db.query<WfDefinitionRecord>(
        `select key, version, status, definition from modu_rt.wf_definitions where key = $1 and version = $2`,
        [key, version],
      )
    : await db.query<WfDefinitionRecord>(
        `select key, version, status, definition from modu_rt.wf_definitions where key = $1 and status = 'published' order by created_at desc limit 1`,
        [key],
      );
  return result.rows[0];
}

export async function getDefinition(db: SqlDatabase, key: string, version?: string): Promise<WfDefinition | undefined> {
  return (await getDefinitionRecord(db, key, version))?.definition;
}

/** 历史版本不可覆盖（N9）：存在比该版本更新的定义 → 该版本只读 */
export async function isHistoricalVersion(db: SqlDatabase, key: string, version: string): Promise<boolean> {
  const result = await db.query<{ newer: boolean }>(
    `select exists(select 1 from modu_rt.wf_definitions newer
       where newer.key = $1 and newer.version <> $2 and newer.created_at > (select created_at from modu_rt.wf_definitions where key = $1 and version = $2)) as newer`,
    [key, version],
  );
  return result.rows[0]?.newer === true;
}

/** 发布状态机（与引擎一致：draft → published → deprecated → archived；不允许回退/复活） */
const WF_TRANSITIONS: Record<WfDefinitionStatus, WfDefinitionStatus[]> = {
  draft: ["published", "archived"],
  published: ["deprecated", "archived"],
  deprecated: ["archived"],
  archived: [],
};

export async function setDefinitionStatus(
  db: SqlDatabase,
  key: string,
  version: string,
  next: WfDefinitionStatus,
): Promise<{ status: WfDefinitionStatus }> {
  const current = await getDefinitionRecord(db, key, version);
  if (!current) throw new WfNativeError("WF_DEFINITION_MISSING", `定义不存在：${key}@${version}`);
  if (!WF_TRANSITIONS[current.status].includes(next)) {
    throw new WfNativeError("WF_STATUS_TRANSITION", `不允许的状态流转：${current.status} → ${next}`);
  }
  await db.query(`update modu_rt.wf_definitions set status = $3 where key = $1 and version = $2`, [key, version, next]);
  return { status: next };
}

/** 运行中实例版本迁移（引擎同一语义：待办节点必须存在于目标图且仍是审批节点） */
export async function migrateInstance(
  db: SqlDatabase,
  options: { instanceId: string; toVersion: string },
): Promise<{ from: string; to: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可迁移`);
  const target = await getDefinitionRecord(db, instance.definition_key, options.toVersion);
  if (!target) throw new WfNativeError("WF_DEFINITION_MISSING", `目标版本不存在：${instance.definition_key}@${options.toVersion}`);
  if (target.status !== "published") throw new WfNativeError("WF_DEFINITION_NOT_PUBLISHED", `目标版本未发布：${options.toVersion}`);
  const pending = await listPendingTasks(db, instance.id);
  const targetNodes = new Map(target.definition.nodes.map((node) => [node.id, node]));
  for (const task of pending) {
    const node = targetNodes.get(task.node_id);
    if (!node || node.type !== "approval") {
      throw new WfNativeError("WF_MIGRATE_INCOMPATIBLE", `待办节点 ${task.node_id} 在目标版本中不存在或不是审批节点`);
    }
  }
  await db.query(`update modu_rt.wf_instances set definition_version = $2, updated_at = now() where id = $1`, [instance.id, options.toVersion]);
  await recordEvent(db, instance.id, "instance.migrated", { from: instance.definition_version, to: options.toVersion });
  return { from: instance.definition_version, to: options.toVersion };
}

async function recordEvent(db: SqlDatabase, instanceId: string, type: string, payload: Record<string, unknown> = {}): Promise<void> {
  await db.query(`insert into modu_rt.wf_events (instance_id, type, payload) values ($1,$2,$3::jsonb)`, [instanceId, type, JSON.stringify(payload)]);
}

async function setInstance(db: SqlDatabase, id: string, patch: { status?: string; current_node?: string | null; data?: Record<string, unknown> }): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.status !== undefined) {
    params.push(patch.status);
    sets.push(`status = $${params.length}`);
  }
  if (patch.current_node !== undefined) {
    params.push(patch.current_node);
    sets.push(`current_node = $${params.length}`);
  }
  if (patch.data !== undefined) {
    params.push(JSON.stringify(patch.data));
    sets.push(`data = $${params.length}::jsonb`);
  }
  params.push(id);
  await db.query(`update modu_rt.wf_instances set ${sets.join(", ")}, updated_at = now() where id = $${params.length}`, params);
}

interface InstanceRow {
  id: string;
  status: string;
  current_node: string | null;
  data: Record<string, unknown>;
  definition_key: string;
  definition_version: string;
  initiator: string;
  round?: number;
  parent_instance_id?: string | null;
  parent_node_id?: string | null;
  parent_branch_id?: string | null;
  business_key?: string;
}

/** 从某节点推进：start/condition 选边，approval 建任务，end 完成。返回「已进入」的节点。 */
interface BranchContext {
  parentBranchId: string | null;
  siblings: number;
}

interface BranchState {
  branchId: string;
  parentBranchId: string | null;
  siblings: number;
  /** 嵌套并行的父分支链（N8e）：join 合并后回到上一层上下文 */
  ancestors: BranchContext[];
}

interface BranchRow {
  id: string;
  instance_id: string;
  node_id: string;
  branch_id: string;
  parent_branch_id: string | null;
  siblings: number;
  status: string;
  ancestors?: BranchContext[];
}

async function insertBranch(db: SqlDatabase, instanceId: string, state: { nodeId: string; branch: BranchState; status: string }): Promise<void> {
  await db.query(
    `insert into modu_rt.wf_active_nodes (id, instance_id, node_id, branch_id, parent_branch_id, siblings, status, ancestors) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [randomUUID(), instanceId, state.nodeId, state.branch.branchId, state.branch.parentBranchId, state.branch.siblings, state.status, JSON.stringify(state.branch.ancestors ?? [])],
  );
}

async function updateBranch(db: SqlDatabase, instanceId: string, branchId: string, patch: { nodeId?: string; status?: string }): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.nodeId !== undefined) {
    params.push(patch.nodeId);
    sets.push(`node_id = $${params.length}`);
  }
  if (patch.status !== undefined) {
    params.push(patch.status);
    sets.push(`status = $${params.length}`);
  }
  if (sets.length === 0) return;
  params.push(instanceId);
  params.push(branchId);
  await db.query(`update modu_rt.wf_active_nodes set ${sets.join(", ")} where instance_id = $${params.length - 1} and branch_id = $${params.length}`, params);
}

async function findBranch(db: SqlDatabase, instanceId: string, branchId: string): Promise<BranchRow | undefined> {
  const result = await db.query<BranchRow>(
    `select id, instance_id, node_id, branch_id, parent_branch_id, siblings, status, ancestors from modu_rt.wf_active_nodes where instance_id = $1 and branch_id = $2 limit 1`,
    [instanceId, branchId],
  );
  return result.rows[0];
}

async function liveBranchCount(db: SqlDatabase, instanceId: string): Promise<number> {
  const result = await db.query<{ count: number }>(
    `select count(*)::int as count from modu_rt.wf_active_nodes where instance_id = $1 and status in ('active','waiting','joined')`,
    [instanceId],
  );
  return result.rows[0]?.count ?? 0;
}

async function joinedCount(db: SqlDatabase, instanceId: string, parentBranchId: string): Promise<number> {
  const result = await db.query<{ count: number }>(
    `select count(*)::int as count from modu_rt.wf_active_nodes where instance_id = $1 and parent_branch_id = $2 and status = 'joined'`,
    [instanceId, parentBranchId],
  );
  return result.rows[0]?.count ?? 0;
}

function pickEdge(def: WfDefinition, fromNodeId: string, instance: InstanceRow): WfEdge {
  const outgoing = def.edges.filter((edge) => edge.source === fromNodeId);
  for (const edge of outgoing) {
    if (edge.isDefault) continue;
    if (edge.condition && !evalCondition(edge.condition, { form: instance.data, initiator: instance.initiator })) continue;
    return edge;
  }
  const fallback = outgoing.find((edge) => edge.isDefault);
  if (!fallback) throw new WfNativeError("WF_NODE_DEAD_END", `节点 ${fromNodeId} 没有可走的出边（条件不满足且无 default）`);
  return fallback;
}

async function completeInstance(db: SqlDatabase, instance: InstanceRow, nodeId: string, resolver?: AssigneeResolver, runtime?: WfRuntime): Promise<void> {
  await recordEvent(db, instance.id, "instance.completed", { node: nodeId });
  await setInstance(db, instance.id, { status: "completed", current_node: null });
  if (instance.parent_instance_id && resolver) {
    await resumeParent(db, instance, resolver, runtime);
  }
}

/** 子流程驳回/终止 → 父实例同终态（引擎语义：子驳回父 cancelled；这里父记为同终态并记事件） */
async function failParent(db: SqlDatabase, child: InstanceRow, parentStatus: "rejected" | "cancelled"): Promise<void> {
  const parent = await loadInstance(db, child.parent_instance_id!);
  if (parent.status !== "running") return;
  await db.query(`update modu_rt.wf_tasks set status = 'cancelled' where instance_id = $1 and status in ('pending','waiting')`, [parent.id]);
  await db.query(`delete from modu_rt.wf_active_nodes where instance_id = $1`, [parent.id]);
  await recordEvent(db, parent.id, "instance.subprocess.failed", { child: child.id, node: child.parent_node_id ?? "", parentStatus });
  await setInstance(db, parent.id, { status: parentStatus, current_node: null });
}

/** 子流程完成：把子实例 data 回写父实例并按父节点继续 */
async function resumeParent(db: SqlDatabase, child: InstanceRow, resolver: AssigneeResolver, runtime?: WfRuntime): Promise<void> {
  const parent = await loadInstance(db, child.parent_instance_id!);
  if (parent.status !== "running") return;
  const def = await loadDefinitionFor(db, parent);
  const nodeId = child.parent_node_id ?? "";
  const parentNode = def.nodes.find((item) => item.id === nodeId);
  const outputField = parentNode?.config?.outputField ?? "subprocessOutput";
  const nextData = { ...(parent.data ?? {}), [outputField]: child.data ?? {} };
  await setInstance(db, parent.id, { data: nextData });
  const row = child.parent_branch_id ? await findBranch(db, parent.id, child.parent_branch_id) : undefined;
  if (row) await updateBranch(db, parent.id, row.branch_id, { status: "active" });
  await recordEvent(db, parent.id, "instance.subprocess.completed", { node: nodeId, child: child.id, outputField });
  const branch: BranchState | undefined = row
    ? { branchId: row.branch_id, parentBranchId: row.parent_branch_id, siblings: row.siblings, ancestors: row.ancestors ?? [] }
    : undefined;
  await moveNext(db, { ...parent, data: nextData }, def, nodeId, resolver, branch, runtime);
}

/** 进入节点（N4b：start/condition/approval/parallel/join/message/end 的分支感知执行） */
async function enterNode(
  db: SqlDatabase,
  instance: InstanceRow,
  def: WfDefinition,
  nodeId: string,
  resolver: AssigneeResolver,
  branch?: BranchState,
  opts: { returned?: boolean; runtime?: WfRuntime } = {},
): Promise<void> {
  const nodeById = new Map(def.nodes.map((item) => [item.id, item]));
  const node = nodeById.get(nodeId);
  if (!node) throw new WfNativeError("WF_EDGE_TARGET", `节点不存在：${nodeId}`);
  await recordEvent(db, instance.id, "instance.node.entered", { node: node.id, type: node.type, ...(opts.returned ? { returned: true } : {}) });
  if (opts.returned) {
    await setInstance(db, instance.id, { current_node: node.id });
  }
  switch (node.type) {
    case "start":
    case "condition": {
      await setInstance(db, instance.id, { current_node: node.id });
      const edge = pickEdge(def, node.id, instance);
      await enterNode(db, instance, def, edge.target, resolver, branch, { runtime: opts.runtime });
      return;
    }
    case "parallel": {
      const outgoing = def.edges.filter((edge) => edge.source === node.id);
      const eligible: WfEdge[] = [];
      for (const edge of outgoing) {
        if (edge.isDefault) continue;
        if (edge.condition && !evalCondition(edge.condition, { form: instance.data, initiator: instance.initiator })) continue;
        eligible.push(edge);
      }
      if (eligible.length === 0) {
        const fallback = outgoing.find((edge) => edge.isDefault);
        if (fallback) eligible.push(fallback);
      }
      if (eligible.length === 0) throw new WfNativeError("WF_NODE_DEAD_END", `并行节点 ${node.id} 没有激活的分支`);
      await setInstance(db, instance.id, { current_node: node.id });
      await recordEvent(db, instance.id, "instance.parallel.forked", { node: node.id, branches: eligible.length });
      for (const edge of eligible) {
        const inherited: BranchContext[] = branch
          ? [...(branch.ancestors ?? []), { parentBranchId: branch.parentBranchId, siblings: branch.siblings }]
          : [];
        const childBranch: BranchState = { branchId: randomUUID(), parentBranchId: node.id, siblings: eligible.length, ancestors: inherited };
        await insertBranch(db, instance.id, { nodeId: edge.target, branch: childBranch, status: "active" });
        await enterNode(db, instance, def, edge.target, resolver, childBranch, { runtime: opts.runtime });
      }
      return;
    }
    case "join": {
      if (!branch) throw new WfNativeError("WF_JOIN_ORPHAN", `汇合节点 ${node.id} 没有分支上下文`);
      const parent = branch.parentBranchId;
      await updateBranch(db, instance.id, branch.branchId, { nodeId: node.id, status: "joined" });
      const joined = parent ? await joinedCount(db, instance.id, parent) : 1;
      const mode = node.config?.joinMode ?? "all";
      if (mode === "all" && joined < branch.siblings) {
        await recordEvent(db, instance.id, "instance.join.waiting", { node: node.id, joined, siblings: branch.siblings });
        return;
      }
      if (mode === "any") {
        await db.query(
          `update modu_rt.wf_tasks set status = 'cancelled' where instance_id = $1 and branch_id is not null and branch_id <> $2 and status in ('pending','waiting')`,
          [instance.id, branch.branchId],
        );
        await db.query(
          `update modu_rt.wf_active_nodes set status = 'cancelled' where instance_id = $1 and parent_branch_id = $2 and branch_id <> $3`,
          [instance.id, parent, branch.branchId],
        );
      }
      await db.query(`delete from modu_rt.wf_active_nodes where instance_id = $1 and (parent_branch_id = $2 or branch_id = $3)`, [instance.id, parent, branch.branchId]);
      await recordEvent(db, instance.id, "instance.join.merged", { node: node.id, mode });
      const inheritedChain = branch.ancestors ?? [];
      const outer = inheritedChain[inheritedChain.length - 1];
      const merged: BranchState = {
        branchId: branch.branchId,
        parentBranchId: outer?.parentBranchId ?? null,
        siblings: outer?.siblings ?? 1,
        ancestors: inheritedChain.slice(0, -1),
      };
      const edge = pickEdge(def, node.id, instance);
      await insertBranch(db, instance.id, { nodeId: edge.target, branch: merged, status: "active" });
      await enterNode(db, instance, def, edge.target, resolver, merged, { runtime: opts.runtime });
      return;
    }
    case "subprocess": {
      const definitionKey = node.config?.definitionKey ?? "";
      const childRecord = await getDefinitionRecord(db, definitionKey, node.config?.version);
      if (!childRecord) throw new WfNativeError("WF_DEFINITION_MISSING", `子流程定义不存在：${definitionKey}${node.config?.version ? `@${node.config.version}` : ""}`);
      if (childRecord.status !== "published") throw new WfNativeError("WF_DEFINITION_NOT_PUBLISHED", `子流程定义未发布：${definitionKey}@${childRecord.version}`);
      // 深度护栏（与引擎一致：最多 8 层父子链）
      let depth = 0;
      let cursor: InstanceRow | undefined = instance;
      while (cursor?.parent_instance_id) {
        depth += 1;
        if (depth >= 8) throw new WfNativeError("WF_SUBPROCESS_DEPTH", "子流程层级超过 8 层（深度护栏）");
        cursor = (await loadInstance(db, cursor.parent_instance_id).catch(() => undefined)) as InstanceRow | undefined;
      }
      const owner = branch ?? { branchId: randomUUID(), parentBranchId: null, siblings: 1, ancestors: [] };
      if (branch) await updateBranch(db, instance.id, owner.branchId, { nodeId: node.id, status: "waiting" });
      else await insertBranch(db, instance.id, { nodeId: node.id, branch: owner, status: "waiting" });
      const childId = randomUUID();
      const childKey = `${instance.business_key ?? "wf"}/sub-${childId.slice(0, 8)}`;
      await db.query(
        `insert into modu_rt.wf_instances (id, definition_key, definition_version, business_key, status, data, current_node, initiator, parent_instance_id, parent_node_id, parent_branch_id)
         values ($1,$2,$3,$4,'running',$5::jsonb,null,$6,$7,$8,$9)`,
        [childId, childRecord.key, childRecord.version, childKey, JSON.stringify(instance.data ?? {}), instance.initiator, instance.id, node.id, owner.branchId],
      );
      await recordEvent(db, instance.id, "instance.subprocess.started", { node: node.id, child: childId, definition: childRecord.key, version: childRecord.version });
      await recordEvent(db, childId, "instance.started", { definition: childRecord.key, version: childRecord.version, businessKey: childKey, parent: instance.id });
      const childInstance: InstanceRow = {
        id: childId,
        status: "running",
        current_node: null,
        data: instance.data ?? {},
        definition_key: childRecord.key,
        definition_version: childRecord.version,
        initiator: instance.initiator,
        parent_instance_id: instance.id,
        parent_node_id: node.id,
        parent_branch_id: owner.branchId,
      };
      try {
        await enterNode(db, childInstance, childRecord.definition, childRecord.definition.nodes.find((item) => item.type === "start")!.id, resolver, undefined, { runtime: opts.runtime });
      } catch (error) {
        await db.query(`update modu_rt.wf_instances set status = 'failed' where id = $1`, [childId]);
        await recordEvent(db, childId, "instance.failed", { error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      return;
    }
    case "decision": {
      const table = (def.decisionTables ?? []).find((item) => item.id === node.config?.decisionTable);
      if (!table) throw new WfNativeError("INVALID_DECISION_TABLE", `决策表不存在：${node.config?.decisionTable}`);
      const outcome = evaluateDecisionTable(table, { form: instance.data ?? {}, initiator: instance.initiator });
      if (!outcome.matched) {
        await recordEvent(db, instance.id, "instance.decision.unmatched", { node: node.id, table: table.id, ...(outcome.ambiguous ? { ambiguous: outcome.ambiguous } : {}) });
        if (outcome.ambiguous) {
          throw new WfNativeError("WF_DECISION_NON_UNIQUE", `决策表 ${table.id} 多条规则同时命中：${outcome.ambiguous.join(", ")}`);
        }
        if (node.config?.decisionOnMiss !== "skip") {
          throw new WfNativeError("WF_DECISION_NO_MATCH", `决策表 ${table.id} 没有命中任何规则`);
        }
        await moveNext(db, instance, def, node.id, resolver, branch, opts.runtime);
        return;
      }
      const values = outcome.values ?? {};
      const nextData = node.config?.decisionOutputField
        ? { ...(instance.data ?? {}), [node.config.decisionOutputField]: values }
        : { ...(instance.data ?? {}), ...values };
      await setInstance(db, instance.id, { data: nextData });
      await recordEvent(db, instance.id, "instance.decision.matched", { node: node.id, table: table.id, rule: outcome.ruleId, values });
      await recordEvent(db, instance.id, "instance.data.updated", { node: node.id, fields: node.config?.decisionOutputField ? [node.config.decisionOutputField] : Object.keys(values), source: "decision" });
      await moveNext(db, { ...instance, data: nextData }, def, node.id, resolver, branch, opts.runtime);
      return;
    }
    case "timer": {
      const owner = branch ?? { branchId: randomUUID(), parentBranchId: null, siblings: 1, ancestors: [] };
      const deadlineAt = new Date(Date.now() + (node.config?.hours ?? 0) * 3600_000).toISOString();
      if (branch) await updateBranch(db, instance.id, owner.branchId, { nodeId: node.id, status: "waiting" });
      else await insertBranch(db, instance.id, { nodeId: node.id, branch: owner, status: "waiting" });
      await db.query(`update modu_rt.wf_active_nodes set payload = $3::jsonb where instance_id = $1 and branch_id = $2`, [instance.id, owner.branchId, JSON.stringify({ deadlineAt })]);
      await setInstance(db, instance.id, { current_node: node.id });
      await recordEvent(db, instance.id, "instance.timer.waiting", { node: node.id, deadlineAt });
      return;
    }
    case "integration": {
      if (!opts.runtime?.runIntegration) {
        throw new WfNativeError("WF_INTEGRATION_RUNNER_MISSING", "集成节点需要运行时注入 runIntegration（宿主未提供）");
      }
      const integrationId = node.config?.integration ?? "";
      const input = { ...(node.config?.input ?? {}), form: instance.data };
      const maxAttempts = node.config?.maxAttempts ?? 1;
      let result = await opts.runtime.runIntegration(integrationId, input);
      let attempt = 1;
      while (!result.ok && attempt < maxAttempts) {
        attempt += 1;
        await recordEvent(db, instance.id, "instance.integration.retrying", { node: node.id, integration: integrationId, attempt, status: result.status ?? "error" });
        result = await opts.runtime.runIntegration(integrationId, input);
      }
      if (result.ok) {
        await recordEvent(db, instance.id, "instance.integration.succeeded", { node: node.id, integration: integrationId, status: result.status });
        if (node.config?.responseMapping?.field) {
          const pointer = node.config.responseMapping.pointer;
          let value: unknown = result.response;
          if (pointer) {
            for (const part of pointer.split("/").filter(Boolean)) {
              value = (value as Record<string, unknown> | undefined)?.[part];
            }
          }
          const nextData = { ...(instance.data ?? {}), [node.config.responseMapping.field]: value };
          await setInstance(db, instance.id, { data: nextData });
          await recordEvent(db, instance.id, "instance.data.updated", { node: node.id, fields: [node.config.responseMapping.field], source: "integration" });
        }
        await moveNext(db, instance, def, node.id, resolver, branch, opts.runtime);
        return;
      }
      await recordEvent(db, instance.id, "instance.integration.failed", { node: node.id, integration: integrationId, status: result.status ?? "error", attempts: attempt });
      await recordEvent(db, instance.id, "instance.integration.deadletter", { node: node.id, integration: integrationId, attempts: attempt });
      await db.query(
        `insert into modu_rt.wf_dead_letters (id, instance_id, node_id, integration, attempts) values ($1,$2,$3,$4,$5)`,
        [randomUUID(), instance.id, node.id, integrationId, attempt],
      );
      if (node.config?.onError === "skip") {
        await moveNext(db, instance, def, node.id, resolver, branch, opts.runtime);
        return;
      }
      throw new WfNativeError("WF_INTEGRATION_FAILED", `集成节点 ${node.id} 调用 ${integrationId} 失败（${result.status ?? "error"}）`);
    }
    case "message": {
      // 单路径进入消息节点时自建分支上下文（等待可被消息投递唤醒）
      const owner = branch ?? { branchId: randomUUID(), parentBranchId: null, siblings: 1, ancestors: [] };
      if (branch) await updateBranch(db, instance.id, owner.branchId, { nodeId: node.id, status: "waiting" });
      else await insertBranch(db, instance.id, { nodeId: node.id, branch: owner, status: "waiting" });
      await setInstance(db, instance.id, { current_node: node.id });
      await recordEvent(db, instance.id, "instance.message.waiting", { node: node.id });
      return;
    }
    case "approval": {
      const claimGroup = node.config?.claimGroup;
      const resolved: string[] = [];
      if (!claimGroup) {
        for (const assignee of node.config?.assignees ?? []) {
          resolved.push(...(await resolver(assignee, { form: instance.data, initiator: instance.initiator })));
        }
      } else {
        resolved.push(""); // 认领池：未指派，等待候选人认领
      }
      if (resolved.length === 0) throw new WfNativeError("WF_NO_ASSIGNEE", `审批节点 ${node.id} 没有解析出任何审批人`);
      const mode = node.config?.mode ?? "any";
      const sequence = node.config?.sequence === true;
      const deadlineAt = deadlineFor(node, new Date(), def.settings?.businessCalendar === true);
      let index = 0;
      for (const assignee of resolved) {
        const status = sequence && index > 0 ? "waiting" : "pending";
        await db.query(
          `insert into modu_rt.wf_tasks (id, instance_id, node_id, name, assignee, status, sequence_index, branch_id, deadline_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [randomUUID(), instance.id, node.id, node.name, assignee, status, index, branch?.branchId ?? null, status === "pending" ? deadlineAt : null],
        );
        index += 1;
      }
      if (branch) await updateBranch(db, instance.id, branch.branchId, { nodeId: node.id, status: "waiting" });
      if (Array.isArray(node.config?.cc) && node.config!.cc!.length > 0) {
        await recordEvent(db, instance.id, "instance.cc.recorded", { node: node.id, users: node.config!.cc });
      }
      await setInstance(db, instance.id, { current_node: node.id });
      await recordEvent(db, instance.id, "instance.tasks.created", { node: node.id, mode, sequence, assignees: resolved, ...(branch ? { branch: branch.branchId } : {}) });
      return;
    }
    case "end": {
      if (branch) {
        await updateBranch(db, instance.id, branch.branchId, { nodeId: node.id, status: "completed" });
        const live = await liveBranchCount(db, instance.id);
        if (live === 0) await completeInstance(db, instance, node.id, resolver, opts.runtime);
        else await recordEvent(db, instance.id, "instance.branch.completed", { node: node.id, branch: branch.branchId });
        return;
      }
      await completeInstance(db, instance, node.id, resolver, opts.runtime);
      return;
    }
    default:
      throw new WfNativeError("NODE_TYPE_NOT_SUPPORTED", `节点类型未实现：${(node as { type?: string }).type ?? "?"}`);
  }
}

/** 从审批/消息等节点决定是否推进（单个出边） */
async function moveNext(
  db: SqlDatabase,
  instance: InstanceRow,
  def: WfDefinition,
  fromNodeId: string,
  resolver: AssigneeResolver,
  branch?: BranchState,
  runtime?: WfRuntime,
): Promise<void> {
  const edge = pickEdge(def, fromNodeId, instance);
  await enterNode(db, instance, def, edge.target, resolver, branch, { runtime });
}

export interface StartedInstance {
  id: string;
}

export async function startInstance(
  db: SqlDatabase,
  def: WfDefinition,
  options: { businessKey: string; data: Record<string, unknown>; initiator: string; resolver: AssigneeResolver; runtime?: WfRuntime },
): Promise<StartedInstance> {
  const problems = validateDefinition(def);
  if (problems.length > 0) throw new WfNativeError("WF_DEFINITION_INVALID", problems.map((problem) => `[${problem.code}] ${problem.message}`).join("；"));
  const id = randomUUID();
  const start = def.nodes.find((node) => node.type === "start")!;
  const duplicate = await db.query<{ id: string }>(
    `select id from modu_rt.wf_instances where definition_key = $1 and business_key = $2 and status in ('running','suspended') limit 1`,
    [def.key, options.businessKey],
  );
  if (duplicate.rows[0]) {
    throw new WfNativeError("WF_BUSINESS_KEY_DUPLICATE", `业务键已在途：${def.key} / ${options.businessKey}（实例 ${duplicate.rows[0].id}）`);
  }
  await db.query(
    `insert into modu_rt.wf_instances (id, definition_key, definition_version, business_key, status, data, current_node, initiator)
     values ($1,$2,$3,$4,'running',$5::jsonb,$6,$7)`,
    [id, def.key, def.version, options.businessKey, JSON.stringify(options.data), start.id, options.initiator],
  );
  await recordEvent(db, id, "instance.started", { definition: def.key, version: def.version, businessKey: options.businessKey });
  const instance: InstanceRow = {
    id,
    status: "running",
    current_node: start.id,
    data: options.data,
    definition_key: def.key,
    definition_version: def.version,
    initiator: options.initiator,
  };
  const formProblems = validateFormData(def.formSpec, options.data);
  if (formProblems.length > 0) {
    await db.query(`update modu_rt.wf_instances set status = 'failed' where id = $1`, [id]);
    await recordEvent(db, id, "instance.failed", { error: formProblems.join("；") });
    throw new WfNativeError("WF_FORM_INVALID", formProblems.join("；"));
  }
  try {
    await enterNode(db, instance, def, start.id, options.resolver, undefined, { runtime: options.runtime });
  } catch (error) {
    await setInstance(db, id, { status: "failed" });
    await recordEvent(db, id, "instance.failed", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  return { id };
}

export interface TaskRow {
  id: string;
  instance_id: string;
  node_id: string;
  name: string;
  assignee: string;
  status: string;
  sequence_index?: number;
  branch_id?: string | null;
}

/** 全量任务（含已处理；N9 设计器运行态着色用） */
export async function listAllTasks(db: SqlDatabase, instanceId: string): Promise<TaskRow[]> {
  const result = await db.query<TaskRow>(
    `select id, instance_id, node_id, name, assignee, status, sequence_index, branch_id from modu_rt.wf_tasks where instance_id = $1 order by created_at limit 500`,
    [instanceId],
  );
  return result.rows;
}

export async function listPendingTasks(db: SqlDatabase, instanceId: string): Promise<TaskRow[]> {
  const result = await db.query<TaskRow>(
    `select id, instance_id, node_id, name, assignee, status, sequence_index from modu_rt.wf_tasks where instance_id = $1 and status = 'pending' order by sequence_index, created_at`,
    [instanceId],
  );
  return result.rows;
}

export interface InstanceView {
  id: string;
  status: string;
  current_node: string | null;
  data: Record<string, unknown>;
  business_key: string;
  round?: number;
  initiator?: string;
  definition_key?: string;
  definition_version?: string;
  parent_instance_id?: string | null;
}

export async function getInstance(db: SqlDatabase, instanceId: string): Promise<InstanceView | undefined> {
  const result = await db.query<InstanceView>(
    `select id, status, current_node, data, business_key, round, initiator, definition_key, definition_version, parent_instance_id from modu_rt.wf_instances where id = $1`,
    [instanceId],
  );
  return result.rows[0];
}

export async function listEvents(db: SqlDatabase, instanceId: string): Promise<Array<{ type: string; payload: Record<string, unknown> }>> {
  const result = await db.query<{ type: string; payload: Record<string, unknown> }>(
    `select type, payload from modu_rt.wf_events where instance_id = $1 order by created_at, id`,
    [instanceId],
  );
  return result.rows;
}

async function loadInstance(db: SqlDatabase, instanceId: string): Promise<InstanceRow> {
  const result = await db.query<InstanceRow>(
    `select id, status, current_node, data, definition_key, definition_version, initiator, round, business_key, parent_instance_id, parent_node_id, parent_branch_id from modu_rt.wf_instances where id = $1`,
    [instanceId],
  );
  const row = result.rows[0];
  if (!row) throw new WfNativeError("WF_INSTANCE_MISSING", `实例不存在：${instanceId}`);
  return row;
}

async function loadDefinitionFor(db: SqlDatabase, instance: InstanceRow): Promise<WfDefinition> {
  const def = await getDefinition(db, instance.definition_key, instance.definition_version);
  if (!def) throw new WfNativeError("WF_DEFINITION_MISSING", `实例的定义不存在：${instance.definition_key}@${instance.definition_version}`);
  return def;
}

/** 审批通过：any → 第一票推进（取消同节点其余待办）；all → 全部通过才推进 */
export async function approveTask(
  db: SqlDatabase,
  options: { instanceId: string; taskId: string; actor: string; comment?: string; resolver: AssigneeResolver; runtime?: WfRuntime },
): Promise<{ status: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可审批`);
  const task = await db.query<TaskRow>(`select id, instance_id, node_id, name, assignee, status, branch_id from modu_rt.wf_tasks where id = $1 and instance_id = $2`, [options.taskId, options.instanceId]);
  const row = task.rows[0];
  if (!row) throw new WfNativeError("WF_TASK_MISSING", `任务不存在：${options.taskId}`);
  if (row.status !== "pending") throw new WfNativeError("WF_TASK_DECIDED", `任务已处理：${options.taskId}`);
  const def = await loadDefinitionFor(db, instance);
  const node = def.nodes.find((item) => item.id === row.node_id);
  const mode = node?.config?.mode ?? "any";

  await db.query(`update modu_rt.wf_tasks set status = 'approved', decided_by = $2, decided_at = now(), comment = $3 where id = $1`, [row.id, options.actor, options.comment ?? ""]);
  await recordEvent(db, instance.id, "instance.task.approved", { task: row.id, node: row.node_id, actor: options.actor });

  const sequence = node?.config?.sequence === true;
  if (sequence) {
    // 顺序会签：把同节点下一位 waiting 提升为待办；没有了才推进
    const nextWaiting = await db.query<TaskRow>(
      `select id from modu_rt.wf_tasks where instance_id = $1 and node_id = $2 and status = 'waiting' order by sequence_index limit 1`,
      [instance.id, row.node_id],
    );
    const nextTask = nextWaiting.rows[0];
    if (nextTask) {
      const deadlineAt = node ? deadlineFor(node, new Date(), def.settings?.businessCalendar === true) : null;
      await db.query(`update modu_rt.wf_tasks set status = 'pending', deadline_at = coalesce(deadline_at, $2) where id = $1`, [nextTask.id, deadlineAt]);
      await recordEvent(db, instance.id, "instance.signatory.activated", { task: nextTask.id, node: row.node_id });
      return { status: instance.status };
    }
  } else if (mode === "all") {
    const remaining = await listPendingTasks(db, instance.id);
    if (remaining.length > 0) return { status: instance.status };
  } else {
    await db.query(`update modu_rt.wf_tasks set status = 'cancelled' where instance_id = $1 and node_id = $2 and status = 'pending'`, [instance.id, row.node_id]);
  }
  const branchRow = row.branch_id ? await findBranch(db, instance.id, row.branch_id) : undefined;
  const branch: BranchState | undefined = branchRow
    ? { branchId: branchRow.branch_id, parentBranchId: branchRow.parent_branch_id, siblings: branchRow.siblings, ancestors: branchRow.ancestors ?? [] }
    : undefined;
  await moveNext(db, instance, def, row.node_id, options.resolver, branch, options.runtime);
  const after = await loadInstance(db, instance.id);
  return { status: after.status };
}

/** 审批驳回：实例 rejected，取消全部待办 */
export async function rejectTask(
  db: SqlDatabase,
  options: { instanceId: string; taskId: string; actor: string; comment?: string; target?: string; resolver: AssigneeResolver; runtime?: WfRuntime },
): Promise<{ status: string; target?: string; round?: number }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可审批`);
  const task = await db.query<TaskRow>(`select id, instance_id, node_id, name, assignee, status from modu_rt.wf_tasks where id = $1 and instance_id = $2`, [options.taskId, options.instanceId]);
  const row = task.rows[0];
  if (!row) throw new WfNativeError("WF_TASK_MISSING", `任务不存在：${options.taskId}`);
  if (row.status !== "pending") throw new WfNativeError("WF_TASK_DECIDED", `任务已处理：${options.taskId}`);
  const def = await loadDefinitionFor(db, instance);
  const node = def.nodes.find((item) => item.id === row.node_id);
  const targets = node?.config?.rejectTargets ?? [];
  if (options.target !== undefined) {
    if (!targets.includes(options.target)) {
      throw new WfNativeError("WF_REJECT_TARGET_INVALID", `节点 ${row.node_id} 不允许回退到 ${options.target}（允许：${targets.length ? targets.join(" / ") : "无，只能终止"}）`);
    }
    // 回退到目标审批节点：取消全部待办，轮次 +1，在目标节点重新建任务
    await db.query(`update modu_rt.wf_tasks set status = 'rejected', decided_by = $2, decided_at = now(), comment = $3 where id = $1`, [row.id, options.actor, options.comment ?? ""]);
    await db.query(`update modu_rt.wf_tasks set status = 'cancelled' where instance_id = $1 and status in ('pending','waiting')`, [instance.id]);
    const nextRound = (instance.round ?? 1) + 1;
    await recordEvent(db, instance.id, "instance.task.rejected", { task: row.id, node: row.node_id, actor: options.actor });
    await recordEvent(db, instance.id, "instance.returned", { from: row.node_id, to: options.target, round: nextRound, actor: options.actor });
    await db.query(`delete from modu_rt.wf_active_nodes where instance_id = $1`, [instance.id]);
    await setInstance(db, instance.id, { status: "running", current_node: options.target });
    await db.query(`update modu_rt.wf_instances set round = $2 where id = $1`, [instance.id, nextRound]);
    await enterNode(db, { ...instance, current_node: options.target, round: nextRound }, def, options.target, options.resolver, undefined, { returned: true, runtime: options.runtime });
    return { status: "running", target: options.target, round: nextRound };
  }
  await db.query(`update modu_rt.wf_tasks set status = 'rejected', decided_by = $2, decided_at = now(), comment = $3 where id = $1`, [row.id, options.actor, options.comment ?? ""]);
  await db.query(`update modu_rt.wf_tasks set status = 'cancelled' where instance_id = $1 and status in ('pending','waiting')`, [instance.id]);
  await recordEvent(db, instance.id, "instance.task.rejected", { task: row.id, node: row.node_id, actor: options.actor });
  await recordEvent(db, instance.id, "instance.rejected", { node: row.node_id, actor: options.actor });
  await db.query(`delete from modu_rt.wf_active_nodes where instance_id = $1`, [instance.id]);
  await setInstance(db, instance.id, { status: "rejected", current_node: null });
  if (instance.parent_instance_id) await failParent(db, instance, "rejected");
  return { status: "rejected" };
}


/** 加签：在实例当前审批节点追加一位审批人（N4） */
export async function addSignatory(
  db: SqlDatabase,
  options: { instanceId: string; userId: string; actor: string },
): Promise<{ taskId: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可加签`);
  const nodeId = instance.current_node;
  if (!nodeId) throw new WfNativeError("WF_NO_CURRENT_NODE", "实例没有当前节点，不可加签");
  const def = await loadDefinitionFor(db, instance);
  const node = def.nodes.find((item) => item.id === nodeId);
  if (!node || node.type !== "approval") throw new WfNativeError("WF_NOT_APPROVAL_NODE", `当前节点 ${nodeId} 不是审批节点，不可加签`);
  if (options.userId.trim() === "") throw new WfNativeError("WF_INPUT_INVALID", "userId 必填");
  const maxIndex = await db.query<{ max: number }>(
    `select coalesce(max(sequence_index), -1)::int as max from modu_rt.wf_tasks where instance_id = $1 and node_id = $2`,
    [instance.id, nodeId],
  );
  const taskId = randomUUID();
  await db.query(
    `insert into modu_rt.wf_tasks (id, instance_id, node_id, name, assignee, status, sequence_index) values ($1,$2,$3,$4,$5,'pending',$6)`,
    [taskId, instance.id, nodeId, node.name, options.userId, (maxIndex.rows[0]?.max ?? -1) + 1],
  );
  await recordEvent(db, instance.id, "instance.signatory.added", { node: nodeId, assignee: options.userId, actor: options.actor });
  return { taskId };
}

/** 减签：取消一位尚未处理的审批人（N4） */
export async function removeSignatory(
  db: SqlDatabase,
  options: { instanceId: string; taskId: string; actor: string },
): Promise<{ cancelled: boolean }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可减签`);
  const task = await db.query<TaskRow>(`select id, instance_id, node_id, name, assignee, status, sequence_index from modu_rt.wf_tasks where id = $1 and instance_id = $2`, [options.taskId, options.instanceId]);
  const row = task.rows[0];
  if (!row) throw new WfNativeError("WF_TASK_MISSING", `任务不存在：${options.taskId}`);
  if (row.status !== "pending" && row.status !== "waiting") throw new WfNativeError("WF_TASK_DECIDED", `任务已处理：${options.taskId}`);
  await db.query(`update modu_rt.wf_tasks set status = 'cancelled', decided_by = $2, decided_at = now() where id = $1`, [row.id, options.actor]);
  await recordEvent(db, instance.id, "instance.signatory.removed", { node: row.node_id, assignee: row.assignee, actor: options.actor });
  return { cancelled: true };
}


/** 消息节点投递（N4b）：唤醒等待中的消息节点并沿出边推进 */
export async function resumeMessage(
  db: SqlDatabase,
  options: { instanceId: string; message?: string; actor: string; resolver: AssigneeResolver; runtime?: WfRuntime },
): Promise<{ resumed: boolean; node?: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可投递消息`);
  const def = await loadDefinitionFor(db, instance);
  const rows = await db.query<BranchRow>(
    `select id, instance_id, node_id, branch_id, parent_branch_id, siblings, status, ancestors from modu_rt.wf_active_nodes where instance_id = $1 and status = 'waiting' order by created_at`,
    [instance.id],
  );
  for (const row of rows.rows) {
    const node = def.nodes.find((item) => item.id === row.node_id);
    if (!node || node.type !== "message") continue;
    await updateBranch(db, instance.id, row.branch_id, { status: "active" });
    await recordEvent(db, instance.id, "instance.message.received", { node: row.node_id, ...(options.message ? { message: options.message } : {}), actor: options.actor });
    const branch: BranchState = { branchId: row.branch_id, parentBranchId: row.parent_branch_id, siblings: row.siblings, ancestors: row.ancestors ?? [] };
    await moveNext(db, instance, def, row.node_id, options.resolver, branch, options.runtime);
    const after = await loadInstance(db, instance.id);
    void after;
    return { resumed: true, node: row.node_id };
  }
  throw new WfNativeError("WF_MESSAGE_NOT_WAITING", "实例没有等待中的消息节点");
}


export interface TimerRunResult {
  reminded: number;
  escalated: number;
  autoApproved: number;
  autoRejected: number;
  errors: string[];
}

/**
 * 定时器执行（N5）：扫描到期的待办任务，按节点 timeoutAction 处理。
 * remind → 事件提醒（清 deadline）；escalate → 改派 escalateTo（清 deadline）；
 * autoApprove → 以 system:timer 身份逐条通过（任何/会签语义复用 approveTask）；
 * autoReject → 以 system:timer 身份驳回实例。`now` 可注入（测试确定性）。
 */
export async function runTimers(
  db: SqlDatabase,
  options: { now?: Date; resolver: AssigneeResolver; actor?: string; runtime?: WfRuntime } = { resolver: (async () => []) as AssigneeResolver },
): Promise<TimerRunResult> {
  const now = options.now ?? new Date();
  const actor = options.actor ?? "system:timer";
  const result: TimerRunResult = { reminded: 0, escalated: 0, autoApproved: 0, autoRejected: 0, errors: [] };
  // 中间定时等待（N8c）：active_nodes payload.deadlineAt 到期即唤醒分支
  const dueTimers = await db.query<{ instance_id: string; node_id: string; branch_id: string; parent_branch_id: string | null; siblings: number; ancestors: BranchContext[] }>(
    `select instance_id, node_id, branch_id, parent_branch_id, siblings, ancestors from modu_rt.wf_active_nodes
     where status = 'waiting' and payload ? 'deadlineAt' and (payload->>'deadlineAt')::timestamptz <= $1`,
    [now.toISOString()],
  );
  for (const row of dueTimers.rows) {
    try {
      const instance = await loadInstance(db, row.instance_id);
      if (instance.status !== "running") continue;
      const def = await loadDefinitionFor(db, instance);
      const node = def.nodes.find((item) => item.id === row.node_id);
      if (!node || node.type !== "timer") continue;
      await updateBranch(db, instance.id, row.branch_id, { status: "active" });
      await recordEvent(db, instance.id, "instance.timer.fired", { node: row.node_id });
      const branch: BranchState = { branchId: row.branch_id, parentBranchId: row.parent_branch_id, siblings: row.siblings, ancestors: row.ancestors ?? [] };
      await moveNext(db, instance, def, row.node_id, options.resolver, branch, options.runtime);
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  const due = await db.query<{ id: string; instance_id: string; node_id: string; status: string }>(
    `select id, instance_id, node_id, status from modu_rt.wf_tasks where status = 'pending' and deadline_at is not null and deadline_at <= $1 order by deadline_at`,
    [now.toISOString()],
  );
  const byInstanceNode = new Map<string, { instanceId: string; nodeId: string; taskIds: string[] }>();
  for (const row of due.rows) {
    const key = `${row.instance_id}:${row.node_id}`;
    const entry = byInstanceNode.get(key) ?? { instanceId: row.instance_id, nodeId: row.node_id, taskIds: [] };
    entry.taskIds.push(row.id);
    byInstanceNode.set(key, entry);
  }
  for (const group of byInstanceNode.values()) {
    try {
      const instance = await loadInstance(db, group.instanceId);
      if (instance.status !== "running") continue;
      const def = await loadDefinitionFor(db, instance);
      const node = def.nodes.find((item) => item.id === group.nodeId);
      const action = node?.config?.timeoutAction ?? "remind";
      if (action === "remind") {
        await recordEvent(db, instance.id, "instance.task.reminded", { node: group.nodeId, tasks: group.taskIds });
        await db.query(`update modu_rt.wf_tasks set deadline_at = null where id = any($1::text[])`, [group.taskIds]);
        result.reminded += group.taskIds.length;
      } else if (action === "escalate") {
        const escalateTo = node?.config?.escalateTo;
        if (!escalateTo) throw new WfNativeError("INVALID_TIMEOUT_ACTION", `节点 ${group.nodeId} escalate 缺 escalateTo`);
        await db.query(`update modu_rt.wf_tasks set assignee = $2, deadline_at = null where id = any($1::text[])`, [group.taskIds, escalateTo]);
        await recordEvent(db, instance.id, "instance.task.escalated", { node: group.nodeId, to: escalateTo, tasks: group.taskIds });
        result.escalated += group.taskIds.length;
      } else if (action === "autoApprove") {
        for (const taskId of group.taskIds) {
          const current = await db.query<{ status: string }>(`select status from modu_rt.wf_tasks where id = $1`, [taskId]);
          if (current.rows[0]?.status !== "pending") continue;
          await approveTask(db, { instanceId: instance.id, taskId, actor, comment: "超时自动通过", resolver: options.resolver, runtime: options.runtime });
          result.autoApproved += 1;
        }
      } else if (action === "autoReject") {
        await rejectTask(db, { instanceId: instance.id, taskId: group.taskIds[0]!, actor, comment: "超时自动驳回", resolver: options.resolver, runtime: options.runtime });
        result.autoRejected += 1;
      }
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return result;
}


/** 表单数据校验（N6）：required 非空 + number 类型（缺省不校验） */
export function validateFormData(formSpec: WfFormSpec | undefined, data: Record<string, unknown>): string[] {
  if (!formSpec) return [];
  const problems: string[] = [];
  for (const field of formSpec.fields ?? []) {
    const value = data?.[field.name];
    if (field.required && (value === undefined || value === null || value === "")) {
      problems.push(`表单字段 ${field.name} 必填`);
      continue;
    }
    if (value !== undefined && value !== null && field.type === "number" && typeof value !== "number" && Number.isNaN(Number(value))) {
      problems.push(`表单字段 ${field.name} 必须是数字`);
      continue;
    }
    if (value !== undefined && value !== null && field.type === "number") {
      const numeric = Number(value);
      if (field.min !== undefined && numeric < field.min) problems.push(`表单字段 ${field.name} 不能小于 ${field.min}`);
      if (field.max !== undefined && numeric > field.max) problems.push(`表单字段 ${field.name} 不能大于 ${field.max}`);
    }
    if (typeof value === "string" && field.maxLength !== undefined && value.length > field.maxLength) {
      problems.push(`表单字段 ${field.name} 长度不能超过 ${field.maxLength}`);
    }
  }
  return problems;
}

/** 当前节点视角的数据（N6：hidden 字段不出现在返回里） */
export function visibleData(def: WfDefinition, nodeId: string | null, data: Record<string, unknown>): Record<string, unknown> {
  const node = nodeId ? def.nodes.find((item) => item.id === nodeId) : undefined;
  const hidden = new Set((node?.config?.fieldPermissions ?? []).filter((item) => item.access === "hidden").map((item) => item.field));
  if (hidden.size === 0) return data;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data ?? {})) {
    if (!hidden.has(key)) out[key] = value;
  }
  return out;
}

/** 字段写权限校验（N6）：dataPatch 的键必须在该节点 access=write 白名单里 */
export function checkWritablePatch(def: WfDefinition, nodeId: string, patch: Record<string, unknown>): string[] {
  const node = def.nodes.find((item) => item.id === nodeId);
  const writable = new Set((node?.config?.fieldPermissions ?? []).filter((item) => item.access === "write").map((item) => item.field));
  const problems: string[] = [];
  for (const key of Object.keys(patch)) {
    if (writable.size > 0 && !writable.has(key)) {
      problems.push(`字段 ${key} 在当前审批节点不可写（允许：${[...writable].join(" / ") || "无"}）`);
    }
  }
  return problems;
}

/** 审批时附带的字段更新（N6）：写权限校验 → 合并进实例 data → 记录事件 */
export async function applyDataPatch(
  db: SqlDatabase,
  options: { instanceId: string; nodeId: string; patch: Record<string, unknown>; actor: string },
): Promise<void> {
  const instance = await loadInstance(db, options.instanceId);
  const def = await loadDefinitionFor(db, instance);
  const problems = checkWritablePatch(def, options.nodeId, options.patch);
  if (problems.length > 0) throw new WfNativeError("WF_FIELD_FORBIDDEN", problems.join("；"));
  const nextData = { ...(instance.data ?? {}), ...options.patch };
  await setInstance(db, instance.id, { data: nextData });
  await recordEvent(db, instance.id, "instance.data.updated", { node: options.nodeId, fields: Object.keys(options.patch), actor: options.actor });
}

/** 评论（N6）：落事件流；返回评论视图 */
export async function addComment(
  db: SqlDatabase,
  options: { instanceId: string; actor: string; text: string },
): Promise<{ id: string }> {
  const instance = await loadInstance(db, options.instanceId);
  const text = options.text.trim();
  if (text === "") throw new WfNativeError("WF_INPUT_INVALID", "评论内容不能为空");
  await recordEvent(db, instance.id, "instance.comment", { text, actor: options.actor });
  return { id: "comment" };
}

/** 管理终止（N6）：running → cancelled，清待办与分支 */
export async function terminateInstance(
  db: SqlDatabase,
  options: { instanceId: string; actor: string; reason?: string },
): Promise<{ status: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可终止`);
  await db.query(`update modu_rt.wf_tasks set status = 'cancelled' where instance_id = $1 and status in ('pending','waiting')`, [instance.id]);
  await db.query(`delete from modu_rt.wf_active_nodes where instance_id = $1`, [instance.id]);
  await recordEvent(db, instance.id, "instance.terminated", { actor: options.actor, ...(options.reason ? { reason: options.reason } : {}) });
  await setInstance(db, instance.id, { status: "cancelled", current_node: null });
  if (instance.parent_instance_id) await failParent(db, instance, "cancelled");
  return { status: "cancelled" };
}

/** 待办聚合（N10）：跨实例查询任务（待办中心/应用侧"我的待办"） */
export async function listTasks(
  db: SqlDatabase,
  options: { assignee?: string; status?: string; definitionKey?: string; limit?: number; offset?: number } = {},
): Promise<Array<{ id: string; instance_id: string; node_id: string; name: string; assignee: string; status: string; business_key: string; definition_key: string }>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.assignee) {
    params.push(options.assignee);
    conditions.push(`t.assignee = $${params.length}`);
  }
  if (options.definitionKey) {
    params.push(options.definitionKey);
    conditions.push(`i.definition_key = $${params.length}`);
  }
  if (options.status === "all") {
    // 不过滤状态
  } else if (options.status) {
    params.push(options.status);
    conditions.push(`t.status = $${params.length}`);
  } else {
    conditions.push(`t.status = 'pending'`);
  }
  params.push(Math.min(Math.max(options.limit ?? 100, 1), 200));
  const limitParam = params.length;
  params.push(Math.max(options.offset ?? 0, 0));
  const offsetParam = params.length;
  const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
  const result = await db.query<{ id: string; instance_id: string; node_id: string; name: string; assignee: string; status: string; business_key: string; definition_key: string }>(
    `select t.id, t.instance_id, t.node_id, t.name, t.assignee, t.status, i.business_key, i.definition_key
     from modu_rt.wf_tasks t join modu_rt.wf_instances i on i.id = t.instance_id
     ${where} order by t.created_at desc limit $${limitParam} offset $${offsetParam}`,
    params,
  );
  return result.rows;
}

/** 实例列表（N6）：按 businessKey / 状态过滤 */
export async function listInstances(
  db: SqlDatabase,
  options: { businessKey?: string; status?: string; definitionKey?: string; limit?: number } = {},
): Promise<Array<{ id: string; definition_key: string; business_key: string; status: string; current_node: string | null; round: number; initiator?: string | null; created_at?: string; updated_at?: string }>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.businessKey) {
    params.push(options.businessKey);
    conditions.push(`business_key = $${params.length}`);
  }
  if (options.definitionKey) {
    params.push(options.definitionKey);
    conditions.push(`definition_key = $${params.length}`);
  }
  if (options.status) {
    params.push(options.status);
    conditions.push(`status = $${params.length}`);
  }
  params.push(Math.min(Math.max(options.limit ?? 50, 1), 200));
  const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
  const result = await db.query<{ id: string; definition_key: string; business_key: string; status: string; current_node: string | null; round: number; initiator?: string | null; created_at?: string; updated_at?: string }>(
    `select id, definition_key, business_key, status, current_node, round, initiator, created_at, updated_at from modu_rt.wf_instances ${where} order by created_at desc limit $${params.length}`,
    params,
  );
  return result.rows;
}


/** 归档（N7）：终态实例（早于 before，按批 ≤limit）连同任务/事件原子迁入归档表 */
export async function archiveInstances(
  db: SqlDatabase,
  options: { before?: Date; limit?: number } = {},
): Promise<{ archived: number }> {
  const before = (options.before ?? new Date(Date.now() - 365 * 24 * 3600_000)).toISOString();
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 1000);
  const picked = await db.query<{ id: string }>(
    `select id from modu_rt.wf_instances where status in ('completed','rejected','cancelled','failed') and updated_at < $1 order by updated_at limit $2`,
    [before, limit],
  );
  const ids = picked.rows.map((row) => row.id);
  if (ids.length === 0) return { archived: 0 };
  await db.transaction(async (tx) => {
    await tx.query(`insert into modu_rt.wf_instances_archive select * from modu_rt.wf_instances where id = any($1::text[])`, [ids]);
    await tx.query(`insert into modu_rt.wf_tasks_archive select * from modu_rt.wf_tasks where instance_id = any($1::text[])`, [ids]);
    await tx.query(`insert into modu_rt.wf_events_archive select * from modu_rt.wf_events where instance_id = any($1::text[])`, [ids]);
    await tx.query(`delete from modu_rt.wf_tasks where instance_id = any($1::text[])`, [ids]);
    await tx.query(`delete from modu_rt.wf_events where instance_id = any($1::text[])`, [ids]);
    await tx.query(`delete from modu_rt.wf_active_nodes where instance_id = any($1::text[])`, [ids]);
    await tx.query(`delete from modu_rt.wf_instances where id = any($1::text[])`, [ids]);
  });
  return { archived: ids.length };
}

/** 归档查询（N7）：按实例 id 查归档行 */
export async function getArchivedInstance(
  db: SqlDatabase,
  instanceId: string,
): Promise<{ instance?: Record<string, unknown>; tasks: Array<Record<string, unknown>> }> {
  const instance = await db.query<Record<string, unknown>>(`select * from modu_rt.wf_instances_archive where id = $1`, [instanceId]);
  if (instance.rows.length === 0) return { tasks: [] };
  const tasks = await db.query<Record<string, unknown>>(`select * from modu_rt.wf_tasks_archive where instance_id = $1`, [instanceId]);
  return { instance: instance.rows[0], tasks: tasks.rows };
}


/** 挂起（N8）：running → suspended；待办保留但不可处理 */
export async function suspendInstance(
  db: SqlDatabase,
  options: { instanceId: string; actor: string; reason?: string },
): Promise<{ status: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可挂起`);
  await recordEvent(db, instance.id, "instance.suspended", { actor: options.actor, ...(options.reason ? { reason: options.reason } : {}) });
  await setInstance(db, instance.id, { status: "suspended" });
  return { status: "suspended" };
}

/** 恢复（N8）：suspended → running */
export async function resumeInstance(
  db: SqlDatabase,
  options: { instanceId: string; actor: string },
): Promise<{ status: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "suspended") throw new WfNativeError("WF_NOT_SUSPENDED", `实例状态 ${instance.status}，不可恢复`);
  await recordEvent(db, instance.id, "instance.resumed", { actor: options.actor });
  await setInstance(db, instance.id, { status: "running" });
  return { status: "running" };
}

/** 撤回（N8）：仅发起人；running/suspended → cancelled，清待办与分支 */
export async function withdrawInstance(
  db: SqlDatabase,
  options: { instanceId: string; actor: string; reason?: string },
): Promise<{ status: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.initiator !== options.actor) {
    throw new WfNativeError("WF_WITHDRAW_FORBIDDEN", "只有发起人可以撤回实例");
  }
  const definitionRecord = await getDefinitionRecord(db, instance.definition_key, instance.definition_version);
  if (definitionRecord?.definition.settings?.allowWithdraw === false) {
    throw new WfNativeError("WF_WITHDRAW_DISABLED", `定义 ${instance.definition_key} 禁止撤回（settings.allowWithdraw=false）`);
  }
  if (instance.status !== "running" && instance.status !== "suspended") {
    throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可撤回`);
  }
  await db.query(`update modu_rt.wf_tasks set status = 'cancelled' where instance_id = $1 and status in ('pending','waiting')`, [instance.id]);
  await db.query(`delete from modu_rt.wf_active_nodes where instance_id = $1`, [instance.id]);
  await recordEvent(db, instance.id, "instance.withdrawn", { actor: options.actor, ...(options.reason ? { reason: options.reason } : {}) });
  await setInstance(db, instance.id, { status: "cancelled", current_node: null });
  if (instance.parent_instance_id) await failParent(db, instance, "cancelled");
  return { status: "cancelled" };
}


/** 认领池认领（N8b）：候选人（role/orgUnit）认领未指派待办 */
export async function claimTask(
  db: SqlDatabase,
  options: { instanceId: string; taskId: string; actor: string; resolver: AssigneeResolver },
): Promise<{ assignee: string; taskId: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "running") throw new WfNativeError("WF_NOT_RUNNING", `实例状态 ${instance.status}，不可认领`);
  const task = await db.query<TaskRow>(
    `select id, instance_id, node_id, name, assignee, status, sequence_index, branch_id from modu_rt.wf_tasks where id = $1 and instance_id = $2`,
    [options.taskId, options.instanceId],
  );
  const row = task.rows[0];
  if (!row) throw new WfNativeError("WF_TASK_MISSING", `任务不存在：${options.taskId}`);
  if (row.status !== "pending") throw new WfNativeError("WF_TASK_DECIDED", `任务已处理：${options.taskId}`);
  if (row.assignee !== "") throw new WfNativeError("WF_TASK_ALREADY_ASSIGNED", `任务已指派给 ${row.assignee}，不可认领`);
  const def = await loadDefinitionFor(db, instance);
  const node = def.nodes.find((item) => item.id === row.node_id);
  const claimGroup = node?.config?.claimGroup;
  if (!claimGroup) throw new WfNativeError("WF_NOT_CLAIMABLE", `节点 ${row.node_id} 不是认领池任务`);
  const candidates = await options.resolver(
    claimGroup.source === "role"
      ? { source: "role", value: claimGroup.value }
      : { source: "orgUnit", value: claimGroup.value },
    { form: instance.data, initiator: instance.initiator },
  );
  if (!candidates.includes(options.actor)) {
    throw new WfNativeError("WF_CLAIM_FORBIDDEN", `${options.actor} 不在认领候选人（${claimGroup.source}:${claimGroup.value}）内`);
  }
  await db.query(`update modu_rt.wf_tasks set assignee = $2 where id = $1`, [row.id, options.actor]);
  await recordEvent(db, instance.id, "instance.task.claimed", { task: row.id, node: row.node_id, actor: options.actor });
  return { assignee: options.actor, taskId: row.id };
}


/** 创建草稿（N8c）：只落数据，不启动流程 */
export async function createDraft(
  db: SqlDatabase,
  options: { definitionKey: string; version?: string; businessKey: string; data?: Record<string, unknown>; initiator: string },
): Promise<{ id: string }> {
  const record = await getDefinitionRecord(db, options.definitionKey, options.version);
  if (!record) throw new WfNativeError("WF_DEFINITION_MISSING", `定义不存在：${options.definitionKey}`);
  if (record.status !== "published") throw new WfNativeError("WF_DEFINITION_NOT_PUBLISHED", `只有 published 版本可创建草稿`);
  const id = randomUUID();
  await db.query(
    `insert into modu_rt.wf_instances (id, definition_key, definition_version, business_key, status, data, current_node, initiator)
     values ($1,$2,$3,$4,'draft',$5::jsonb,null,$6)`,
    [id, record.key, record.version, options.businessKey, JSON.stringify(options.data ?? {}), options.initiator],
  );
  await recordEvent(db, id, "instance.draft.created", { definition: record.key, version: record.version, businessKey: options.businessKey });
  return { id };
}

/** 提交草稿（N8c）：表单校验 + businessKey 在途唯一 → 进入 start 节点 */
export async function submitDraft(
  db: SqlDatabase,
  options: { instanceId: string; actor: string; resolver: AssigneeResolver; runtime?: WfRuntime },
): Promise<{ status: string }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "draft") throw new WfNativeError("WF_NOT_DRAFT", `实例状态 ${instance.status}，不是草稿`);
  if (instance.initiator !== options.actor) throw new WfNativeError("WF_FORBIDDEN", "只有草稿发起人可以提交");
  const record = await getDefinitionRecord(db, instance.definition_key, instance.definition_version);
  if (!record) throw new WfNativeError("WF_DEFINITION_MISSING", `定义不存在：${instance.definition_key}@${instance.definition_version}`);
  const formProblems = validateFormData(record.definition.formSpec, instance.data ?? {});
  if (formProblems.length > 0) throw new WfNativeError("WF_FORM_INVALID", formProblems.join("；"));
  const duplicate = await db.query<{ id: string }>(
    `select id from modu_rt.wf_instances where definition_key = $1 and business_key = $2 and status in ('running','suspended') limit 1`,
    [instance.definition_key, instance.business_key ?? ""],
  );
  if (duplicate.rows[0]) throw new WfNativeError("WF_BUSINESS_KEY_DUPLICATE", `业务键已在途：${instance.business_key}`);
  await recordEvent(db, instance.id, "instance.draft.submitted", { actor: options.actor });
  await setInstance(db, instance.id, { status: "running" });
  const start = record.definition.nodes.find((node) => node.type === "start")!;
  await enterNode(db, { ...instance, status: "running" }, record.definition, start.id, options.resolver, undefined, { runtime: options.runtime });
  const after = await getInstance(db, instance.id);
  return { status: after?.status ?? "running" };
}

/** 删除草稿（N8c）：仅发起人 */
export async function deleteDraft(db: SqlDatabase, options: { instanceId: string; actor: string }): Promise<{ deleted: boolean }> {
  const instance = await loadInstance(db, options.instanceId);
  if (instance.status !== "draft") throw new WfNativeError("WF_NOT_DRAFT", `实例状态 ${instance.status}，不是草稿`);
  if (instance.initiator !== options.actor) throw new WfNativeError("WF_FORBIDDEN", "只有草稿发起人可以删除");
  await db.query(`delete from modu_rt.wf_events where instance_id = $1`, [options.instanceId]);
  await db.query(`delete from modu_rt.wf_instances where id = $1`, [options.instanceId]);
  return { deleted: true };
}


/** Webhook 触发（N8d）：定义必须声明 webhook 触发；按 businessKey 幂等（在途唯一） */
export async function triggerWebhook(
  db: SqlDatabase,
  options: { definitionKey: string; triggerId?: string; businessKey: string; data?: Record<string, unknown>; initiator: string; resolver: AssigneeResolver; runtime?: WfRuntime },
): Promise<{ id: string }> {
  const record = await getDefinitionRecord(db, options.definitionKey);
  if (!record) throw new WfNativeError("WF_DEFINITION_MISSING", `定义不存在：${options.definitionKey}`);
  if (record.status !== "published") throw new WfNativeError("WF_DEFINITION_NOT_PUBLISHED", `定义未发布：${options.definitionKey}`);
  const triggers = (record.definition.settings?.triggers ?? []).filter((trigger) => trigger.type === "webhook");
  const trigger = options.triggerId ? triggers.find((item) => item.id === options.triggerId) : triggers[0];
  if (!trigger) throw new WfNativeError("WF_TRIGGER_NOT_DECLARED", `定义 ${options.definitionKey} 未声明 webhook 触发${options.triggerId ? `（${options.triggerId}）` : ""}`);
  if (trigger.condition) {
    const accepted = evalMbelSync(trigger.condition.source, { form: options.data ?? {}, initiator: options.initiator });
    if (accepted !== true) throw new WfNativeError("WF_TRIGGER_CONDITION_FALSE", `触发 ${trigger.id} 条件不满足，未发起`);
  }
  return startInstance(db, record.definition, {
    businessKey: options.businessKey,
    data: options.data ?? {},
    initiator: options.initiator,
    resolver: options.resolver,
    runtime: options.runtime,
  });
}

/** 定时触发（N8d）：扫描 published 定义声明的 schedule 触发，按窗口幂等发起 */
export async function runScheduleTriggers(
  db: SqlDatabase,
  options: { now?: Date; resolver: AssigneeResolver; runtime?: WfRuntime; actor?: string },
): Promise<{ fired: number; errors: string[] }> {
  const now = options.now ?? new Date();
  const result = { fired: 0, errors: [] as string[] };
  const rows = await db.query<{ key: string; version: string; definition: WfDefinition }>(
    `select key, version, definition from modu_rt.wf_definitions where status = 'published' and definition->'settings'->'triggers' is not null`,
  );
  for (const row of rows.rows) {
    const triggers = (row.definition.settings?.triggers ?? []).filter((trigger) => trigger.type === "schedule");
    for (const trigger of triggers) {
      try {
        const window = Math.floor(now.getTime() / ((trigger.everyMinutes ?? 15) * 60_000));
        const state = await db.query<{ last_fired_at: string }>(
          `select last_fired_at from modu_rt.wf_trigger_state where definition_key = $1 and trigger_id = $2`,
          [row.key, trigger.id],
        );
        const lastWindow = state.rows[0]
          ? Math.floor(new Date(state.rows[0].last_fired_at).getTime() / ((trigger.everyMinutes ?? 15) * 60_000))
          : -1;
        if (lastWindow >= window) continue;
        const businessKey = `trigger:${trigger.id}:${window}`;
        await startInstance(db, row.definition, {
          businessKey,
          data: { trigger: trigger.id, firedAt: now.toISOString() },
          initiator: options.actor ?? "system:scheduler",
          resolver: options.resolver,
          runtime: options.runtime,
        });
        await db.query(
          `insert into modu_rt.wf_trigger_state (definition_key, trigger_id, last_fired_at) values ($1,$2,$3)
           on conflict (definition_key, trigger_id) do update set last_fired_at = excluded.last_fired_at`,
          [row.key, trigger.id, now.toISOString()],
        );
        result.fired += 1;
      } catch (error) {
        result.errors.push(`${row.key}/${trigger.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return result;
}


/** 死信重投（N8g）：重新执行失败节点；成功则实例继续，失败再入死信（attempts+1） */
export async function requeueDeadLetter(
  db: SqlDatabase,
  options: { deadLetterId: string; actor: string; resolver: AssigneeResolver; runtime?: WfRuntime },
): Promise<{ requeued: boolean; status?: string }> {
  const row = await db.query<{ id: string; instance_id: string; node_id: string; integration: string; attempts: number; status: string }>(
    `select id, instance_id, node_id, integration, attempts, status from modu_rt.wf_dead_letters where id = $1`,
    [options.deadLetterId],
  );
  const dead = row.rows[0];
  if (!dead) throw new WfNativeError("WF_DEAD_LETTER_MISSING", `死信不存在：${options.deadLetterId}`);
  if (dead.status !== "pending") throw new WfNativeError("WF_DEAD_LETTER_DONE", `死信已处理：${options.deadLetterId}`);
  const instance = await loadInstance(db, dead.instance_id);
  if (instance.status !== "failed") throw new WfNativeError("WF_NOT_FAILED", `实例状态 ${instance.status}，不是失败态，无需重投`);
  const def = await loadDefinitionFor(db, instance);
  await db.query(`update modu_rt.wf_dead_letters set status = 'requeued' where id = $1`, [dead.id]);
  await recordEvent(db, instance.id, "instance.dead_letter.requeued", { deadLetter: dead.id, node: dead.node_id, actor: options.actor });
  await setInstance(db, instance.id, { status: "running" });
  const branchRow = await db.query<BranchRow>(
    `select id, instance_id, node_id, branch_id, parent_branch_id, siblings, status, ancestors from modu_rt.wf_active_nodes where instance_id = $1 and node_id = $2 limit 1`,
    [instance.id, dead.node_id],
  );
  const row2 = branchRow.rows[0];
  const branch: BranchState | undefined = row2
    ? { branchId: row2.branch_id, parentBranchId: row2.parent_branch_id, siblings: row2.siblings, ancestors: row2.ancestors ?? [] }
    : undefined;
  try {
    await enterNode(db, { ...instance, status: "running" }, def, dead.node_id, options.resolver, branch, { runtime: options.runtime });
  } catch (error) {
    await db.query(`update modu_rt.wf_instances set status = 'failed' where id = $1`, [instance.id]);
    throw error;
  }
  const after = await getInstance(db, instance.id);
  return { requeued: true, status: after?.status };
}
