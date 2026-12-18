/**
 * PageSpec 下钻语义（纯函数，Node 可加载）。
 *
 * 分层：
 *   MetricSpec.hierarchies  定义“按什么走”（数据语义，见 analytics/metrics.ts）
 *   PageSpec.drills          声明“这次分析的上下文”（基线过滤/根标签/URL 开关）
 *   runtime                  只维护 frames（路径），dimensions/filter/标题片段全部派生
 *
 * 这样每个子层查询仍是一次普通的指标查询：当前层 field 分组 + 祖先 eq 过滤；
 * 回退/面包屑/级联清空都只是截断 frames，不需要额外清理子层状态。
 */
import type { MetricHierarchy, MetricHierarchyLevel } from "../analytics/metrics.ts";
import type { ActionSpec, DrillSpec, ElementSpec, PageSpecV2, ValueExpr } from "./types.ts";
import { readPath, resolveValue, type EvalContext } from "./expr.ts";

export const DRILL_STATE_PREFIX = "/__drills/";
export const DRILL_ROOT_KEY = "__drills";
const DRILL_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export interface DrillFrame {
  field: string;
  value: string;
}

/** 可序列化的下钻路径：context → 已选父级 frames（根节点为空数组） */
export type DrillSnapshot = Record<string, DrillFrame[]>;

/** 页面上下文解析后的计划（由 MetricSpec 目录 + PageSpec.drills 合成，运行时用） */
export interface DrillPlan {
  context: string;
  metric: string;
  hierarchy: string;
  title?: string;
  rootLabel: string;
  url: boolean;
  levels: MetricHierarchyLevel[];
  filter?: Record<string, ValueExpr>;
}

export type DrillPlans = Record<string, DrillPlan>;

/** 指标目录的最小子集：`GET /api/analytics/metrics` 的 metrics 形状可直接映射 */
export type DrillCatalog = Record<string, { hierarchies?: Record<string, MetricHierarchy> }>;

export interface DrillCrumb {
  title: string;
  /** 点击后保留的父级层数；null = 当前不可点（当前层或正在看的那一层） */
  depth: number | null;
}

/** 运行时暴露在 /__drills/<context> 的只读状态（供标题模板、DrillNav 使用） */
export interface DrillDerived {
  context: string;
  metric: string;
  hierarchy: string;
  depth: number;
  levels: MetricHierarchyLevel[];
  path: Array<DrillFrame & { label: string }>;
  current: { field: string; label: string; note?: string };
  dimensions: [string];
  filter: Record<string, string>;
  scopeText: string;
  rootLabel: string;
  canBack: boolean;
  canDrillDown: boolean;
  breadcrumb: DrillCrumb[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** state 路径属于运行时派生的下钻命名空间（只读，不接受用户写入） */
export function isReservedDrillPath(path: string): boolean {
  return path === DRILL_ROOT_KEY || path === "__drills" || path === "/__drills" || path.startsWith(DRILL_STATE_PREFIX);
}

/** 从指标目录解析页面 drills；缺失指标/层级/可见性时返回人话错误（页面 fail-closed，不静默画空图） */
export function resolveDrillPlans(
  spec: PageSpecV2,
  catalog: DrillCatalog,
): { plans: DrillPlans; errors: string[] } {
  const plans: DrillPlans = {};
  const errors: string[] = [];
  for (const [context, raw] of Object.entries(spec.drills ?? {})) {
    const drill = raw as DrillSpec;
    if (!isPlainObject(drill)) {
      errors.push(`drills.${context} 必须是对象`);
      continue;
    }
    const metricId = typeof drill.metric === "string" ? drill.metric.trim() : "";
    const hierarchyName = typeof drill.hierarchy === "string" ? drill.hierarchy.trim() : "";
    const metric = catalog[metricId];
    if (!metric) {
      errors.push(`drills.${context} 引用的指标不存在或当前用户不可见：${metricId || "(空)"}`);
      continue;
    }
    const hierarchy = metric.hierarchies?.[hierarchyName];
    if (!hierarchy || !Array.isArray(hierarchy.levels) || hierarchy.levels.length < 2) {
      errors.push(`drills.${context} 引用的层级不存在或未声明至少两层：${metricId} / ${hierarchyName || "(空)"}`);
      continue;
    }
    const levels = hierarchy.levels.filter(
      (level): level is MetricHierarchyLevel =>
        Boolean(level) && typeof level.field === "string" && level.field.trim() !== "",
    );
    if (levels.length < 2) {
      errors.push(`drills.${context} 的层级有效层数不足 2：${metricId} / ${hierarchyName}`);
      continue;
    }
    plans[context] = {
      context,
      metric: metricId,
      hierarchy: hierarchyName,
      ...(typeof hierarchy.title === "string" && hierarchy.title.trim() !== "" ? { title: hierarchy.title } : {}),
      rootLabel: typeof drill.rootLabel === "string" && drill.rootLabel.trim() !== "" ? drill.rootLabel.trim() : "全部",
      url: drill.url !== false,
      levels,
      ...(isPlainObject(drill.filter) ? { filter: drill.filter as Record<string, ValueExpr> } : {}),
    };
  }
  return { plans, errors };
}

/** 页面内结构校验（不依赖指标目录；跨文件校验在 resolveDrillPlans / modu check 做） */
export function validateDrillDeclarations(spec: PageSpecV2): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (spec.drills !== undefined && !isPlainObject(spec.drills)) {
    errors.push("drills 必须是对象（上下文名 → 下钻声明）");
    return { errors, warnings };
  }
  for (const [context, raw] of Object.entries(spec.drills ?? {})) {
    const at = `drills.${context}`;
    if (!DRILL_NAME.test(context)) errors.push(`${at}: 上下文名非法（[a-z][a-z0-9_-]）`);
    if (!isPlainObject(raw)) {
      errors.push(`${at}: 必须是对象`);
      continue;
    }
    const drill = raw as Record<string, unknown>;
    if (typeof drill.metric !== "string" || drill.metric.trim() === "") errors.push(`${at}: 缺少 metric`);
    if (typeof drill.hierarchy !== "string" || drill.hierarchy.trim() === "") errors.push(`${at}: 缺少 hierarchy`);
    if (drill.rootLabel !== undefined && (typeof drill.rootLabel !== "string" || drill.rootLabel.trim() === "")) {
      errors.push(`${at}.rootLabel 必须是非空字符串`);
    }
    if (drill.url !== undefined && typeof drill.url !== "boolean") errors.push(`${at}.url 必须是布尔值`);
    if (drill.filter !== undefined) {
      if (!isPlainObject(drill.filter)) errors.push(`${at}.filter 必须是对象（列 → 值表达式）`);
      else {
        for (const [key, value] of Object.entries(drill.filter)) {
          if (!IDENT.test(key)) errors.push(`${at}.filter 列名非法：${key}`);
          if (value === undefined) errors.push(`${at}.filter.${key} 缺少值`);
        }
      }
    }
  }
  for (const rawPath of Object.keys((spec.state ?? {}) as Record<string, unknown>)) {
    if (isReservedDrillPath(rawPath)) {
      errors.push(`state 不能声明保留路径 ${rawPath}（/__drills/** 由运行时派生，只读）`);
    }
  }
  return { errors, warnings };
}

/** 把 frames 按层级前缀规整；字段不对/越界/空值尾部一律丢弃（URL/恢复互不信任） */
export function normalizeDrillFrames(plan: DrillPlan, raw: unknown): DrillFrame[] {
  if (!Array.isArray(raw)) return [];
  const out: DrillFrame[] = [];
  const max = plan.levels.length - 1;
  for (let index = 0; index < max && index < raw.length; index += 1) {
    const item = raw[index];
    if (!isPlainObject(item)) break;
    if (item.field !== plan.levels[index]!.field) break;
    const value = typeof item.value === "string" ? item.value : undefined;
    if (!value || value.trim() === "") break;
    out.push({ field: item.field, value });
  }
  return out;
}

export function normalizeDrillSnapshot(plans: DrillPlans, raw: unknown): DrillSnapshot {
  const out: DrillSnapshot = {};
  if (!isPlainObject(raw)) return out;
  for (const [context, plan] of Object.entries(plans)) {
    const frames = normalizeDrillFrames(plan, raw[context]);
    if (frames.length > 0) out[context] = frames;
  }
  return out;
}

/** URL 只带启用 url 的上下文与非空路径；根路径整个省略 */
export function urlDrillSnapshot(plans: DrillPlans, framesByContext: DrillSnapshot): DrillSnapshot {
  const out: DrillSnapshot = {};
  for (const [context, plan] of Object.entries(plans)) {
    if (!plan.url) continue;
    const frames = framesByContext[context];
    if (Array.isArray(frames) && frames.length > 0) out[context] = frames.map((frame) => ({ field: frame.field, value: frame.value }));
  }
  return out;
}

/**
 * 派生每个上下文的只读状态。基线 filter 的值可以是 `$state`/`$template` 表达式；
 * 祖先过滤由路径覆盖（`eq.<value>`），因此父级切换/回跳时旧的下级过滤不可能残留。
 */
export function deriveDrillStates(
  plans: DrillPlans,
  framesByContext: DrillSnapshot,
  ctx: EvalContext,
): Record<string, DrillDerived> {
  const out: Record<string, DrillDerived> = {};
  for (const [context, plan] of Object.entries(plans)) {
    const frames = normalizeDrillFrames(plan, framesByContext[context]);
    const depth = frames.length;
    const currentLevel = plan.levels[depth]!;
    const filter: Record<string, string> = {};
    for (const [key, expr] of Object.entries(plan.filter ?? {})) {
      let value: unknown;
      try {
        value = resolveValue(expr, ctx);
      } catch {
        value = undefined;
      }
      if (value === null || value === undefined || value === "") continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") filter[key] = String(value);
    }
    const path = frames.map((frame, index) => ({
      ...frame,
      label: plan.levels[index]?.label ?? plan.levels[index]?.field ?? frame.field,
    }));
    for (const frame of frames) filter[frame.field] = `eq.${frame.value}`;
    const levelLabel = currentLevel.label ?? currentLevel.field;
    const breadcrumb: DrillCrumb[] = [
      { title: plan.rootLabel, depth: frames.length > 0 ? 0 : null },
    ];
    frames.forEach((frame, index) => {
      const targetDepth = index + 1;
      breadcrumb.push({ title: frame.value, depth: targetDepth < frames.length ? targetDepth : null });
    });
    breadcrumb.push({ title: levelLabel, depth: null });
    out[context] = {
      context,
      metric: plan.metric,
      hierarchy: plan.hierarchy,
      depth,
      levels: plan.levels,
      path,
      current: {
        field: currentLevel.field,
        label: levelLabel,
        ...(currentLevel.note ? { note: currentLevel.note } : {}),
      },
      dimensions: [currentLevel.field],
      filter,
      scopeText: frames.length > 0 ? frames.map((frame) => frame.value).join(" / ") : plan.rootLabel,
      rootLabel: plan.rootLabel,
      canBack: depth > 0,
      canDrillDown: depth < plan.levels.length - 1,
      breadcrumb,
    };
  }
  return out;
}

function asActions(value: ActionSpec | ActionSpec[] | undefined): ActionSpec[] {
  return value === undefined ? [] : Array.isArray(value) ? [...value] : [value];
}

function hasAction(actions: ActionSpec[], kind: string, context: string): boolean {
  return actions.some((action) => {
    const candidate = action as { kind?: string; context?: string };
    return candidate.kind === kind && candidate.context === context;
  });
}

/**
 * 把作者写的下钻语义展开成普通 Chart/DrillNav + 显式动作：
 *   Chart `drill: "geo"` → metric/dimensions/metricFilter 绑定 + select 前自动 drill.enter
 *   DrillNav `context: "geo"` → 注入面包屑/提示 + back/to 事件
 * 没有 drills 的页面原样返回（零性能/行为影响）。
 */
export function compileDrills(spec: PageSpecV2, plans: DrillPlans | undefined): PageSpecV2 {
  if (!plans || Object.keys(plans).length === 0) return spec;
  const elements: Record<string, ElementSpec> = {};
  for (const [id, element] of Object.entries(spec.elements ?? {})) {
    let props = { ...(element.props ?? {}) };
    let events = { ...(element.events ?? {}) };
    if (element.type === "Chart" && typeof props.drill === "string" && plans[props.drill]) {
      const context = props.drill;
      const plan = plans[context]!;
      props = {
        ...props,
        metric: plan.metric,
        dimensions: { $state: `/__drills/${context}/dimensions` },
        metricFilter: { $state: `/__drills/${context}/filter` },
      };
      const existing = asActions(events.select);
      const enter: ActionSpec = { kind: "drill.enter", context, value: { $event: "xValue" } };
      events.select = hasAction(existing, "drill.enter", context) ? existing : [enter, ...existing];
    }
    if (element.type === "DrillNav" && typeof props.context === "string" && plans[props.context]) {
      const context = props.context;
      props = {
        ...props,
        items: { $state: `/__drills/${context}/breadcrumb` },
        canBack: { $state: `/__drills/${context}/canBack` },
        note: { $state: `/__drills/${context}/current/note` },
      };
      const back = asActions(events.back);
      if (!hasAction(back, "drill.back", context)) events.back = [{ kind: "drill.back", context }, ...back];
      else events.back = back;
      const select = asActions(events.select);
      const to: ActionSpec = { kind: "drill.to", context, depth: { $event: "depth" } };
      events.select = hasAction(select, "drill.to", context) ? select : [to, ...select];
    }
    elements[id] = { ...element, props, ...(Object.keys(events).length > 0 ? { events } : {}) };
  }
  return { ...spec, elements };
}

/** 解析 PageSpec 中引用指标目录的跨文件校验（给服务端 check/构建用） */
export function validateDrillBindings(spec: PageSpecV2, catalog: DrillCatalog): string[] {
  return resolveDrillPlans(spec, catalog).errors;
}

export function encodeDrillParam(snapshot: DrillSnapshot): string {
  const clean: DrillSnapshot = {};
  for (const [context, frames] of Object.entries(snapshot)) {
    if (!Array.isArray(frames) || frames.length === 0) continue;
    clean[context] = frames.map((frame) => ({ field: String(frame.field), value: String(frame.value) }));
  }
  return Object.keys(clean).length > 0 ? JSON.stringify(clean) : "";
}

/** URL 解码：只接受合法形状与有界长度；非法返回空对象（根层），不抛错、不信任外部输入 */
export function decodeDrillParam(raw: string | null | undefined): DrillSnapshot {
  if (!raw || raw.length > 8192) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainObject(parsed)) return {};
  const out: DrillSnapshot = {};
  let contexts = 0;
  for (const [context, frames] of Object.entries(parsed)) {
    if (!DRILL_NAME.test(context)) continue;
    if (contexts >= 10) break;
    contexts += 1;
    if (!Array.isArray(frames)) continue;
    const clean: DrillFrame[] = [];
    for (const item of frames.slice(0, 10)) {
      if (!isPlainObject(item) || typeof item.field !== "string") break;
      if (typeof item.value !== "string" && typeof item.value !== "number") break;
      const value = String(item.value);
      if (value.length === 0 || value.length > 500) break;
      clean.push({ field: item.field, value });
    }
    if (clean.length > 0) out[context] = clean;
  }
  return out;
}

/** 给纯逻辑测试/运行时复用的表达式上下文初值构造 */
export function drillEvalContext(state: Record<string, unknown>, base?: Omit<EvalContext, "get">): EvalContext {
  return { ...(base ?? {}), get: (path) => readPath(state, path) };
}
