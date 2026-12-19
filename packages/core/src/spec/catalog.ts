/**
 * Catalog：组件契约（物料协议的实现）。
 *
 * 一句话：**契约是数据，实现是代码**（对标 LowCodeEngine 的物料协议 + json-render 的 catalog）。
 *   - `props` 用 zod 描述 → 同时承担：运行时校验、属性面板来源、**给 LLM 的生成边界**、文档来源
 *   - `events` / `slots` 声明组件对外的"钩子"（能否被编排、能否嵌套）
 *   - 物料只是**对既有组件的描述**（不重写组件库）
 *
 * 关键约束（见 docs/archive/lowcode-benchmarks.md 第八节）：
 *   数据依赖只能出现在两处 —— ① spec 的 action 里（推荐）；② `refineBacked` 白名单物料内部。
 *   禁止在普通物料里隐式取数，否则 AI 无法推理数据流、缓存也会分裂。
 */
import type { ComponentType, ReactNode } from "react";
import { z, type ZodTypeAny } from "zod";

import { collectExprRefs, exprKeyErrors, isExpr, listComputed } from "./expr.ts";
import { validateSignals } from "./signals.ts";
import { DRILL_STATE_PREFIX, isReservedDrillPath, validateDrillDeclarations } from "./drill.ts";
import type { ActionSpec, ElementSpec, PageSpecV2 } from "./types.ts";
import { QUERY_CONDITION_OPS } from "./types.ts";

export interface MaterialProps {
  /** 已求值的属性 */
  props: Record<string, unknown>;
  /** 默认插槽渲染结果 */
  children?: ReactNode;
  /** 具名插槽渲染结果 */
  slots?: Record<string, ReactNode>;
  /** 抛出事件（事件名需在契约里声明） */
  emit: (event: string, payload?: Record<string, unknown>) => void;
  /**
   * 按名字渲染一个具名插槽（v2.12，数据表格列插槽用）：extraCtx 会并入该插槽元素的求值环境
   * （如 `{ row }` 让插槽内 `{ "$row": true }` 读到当前行）。
   */
  renderSlot?: (name: string, extraCtx?: Record<string, unknown>) => ReactNode;
  /**
   * 广播命名信号（v2：组件间通信）。
   *
   * 数据组件选中/改变时调用它，值会写进 `/__signals/<name>`，
   * 别的组件用 `{ $signal: "<name>" }` 读到（编译期已展开成 `$state`）。
   * 不是信号声明里的组件调用它也无妨（运行时按需创建）。
   */
  broadcast?: (name: string, value: unknown) => void;
  /** 原始元素（物料可用于读取 note 等） */
  element: ElementSpec;
  /** 所属页面 spec */
  spec: PageSpecV2;
}

export type MaterialCategory = "layout" | "data" | "form" | "action" | "business" | "chart";

export interface EventContract {
  name: string;
  description: string;
  /** 载荷字段说明（给人/给 AI 看） */
  payload?: string;
}

export interface SlotContract {
  name: string;
  description: string;
}

/**
 * 物料契约（元数据部分）：**纯数据，可在 Node 里加载**。
 * 实现（impl）单独挂载，见 attachImpl —— 契约与实现分离，才能让 CLI/CI/MCP 复用同一份校验器。
 */
export interface ContractMeta {
  name: string;
  title: string;
  category: MaterialCategory;
  description: string;
  props: ZodTypeAny;
  events?: EventContract[];
  slots?: SlotContract[];
  /** 白名单：该物料内部允许使用 refine hooks 取数（如通用 CRUD 物料） */
  refineBacked?: boolean;
  /** 允许元素 slots 出现任意名字（如 DataTable 的列级插槽） */
  dynamicSlots?: boolean;
}

export interface ComponentContract extends ContractMeta {
  impl?: ComponentType<MaterialProps>;
}

const registry = new Map<string, ComponentContract>();

/** 注册契约（元数据）。可在 Node 里调用 —— 校验器只需要契约，不需要实现。 */
export function defineContract(meta: ContractMeta): ContractMeta {
  const existing = registry.get(meta.name);
  if (existing && !existing.impl) {
    // 契约重复注册是正常的（多个入口都可能 import 同一份契约），静默合并
    registry.set(meta.name, { ...existing, ...meta });
    return meta;
  }
  if (existing) console.warn(`[modu/spec] 物料重名，后者覆盖前者：${meta.name}`);
  registry.set(meta.name, { ...meta });
  return meta;
}

/** 挂载实现（浏览器侧）。与 defineContract 配对使用。 */
export function attachImpl(name: string, impl: ComponentType<MaterialProps>): void {
  const existing = registry.get(name);
  if (!existing) {
    console.warn(`[modu/spec] attachImpl 找不到契约，请先 import 对应 contract：${name}`);
    return;
  }
  registry.set(name, { ...existing, impl });
}

/** 取实现（渲染器用）。缺实现时不崩，渲染器会给出可读提示。 */
export function getImpl(name: string): ComponentType<MaterialProps> | undefined {
  return registry.get(name)?.impl;
}

/** 一步注册契约 + 实现（feature 物料的便捷写法） */
export function defineMaterial(contract: ComponentContract): ComponentContract {
  const { impl, ...meta } = contract;
  defineContract(meta);
  if (impl) attachImpl(meta.name, impl);
  return contract;
}

export function getMaterial(name: string): ComponentContract | undefined {
  return registry.get(name);
}

export function listMaterials(): ComponentContract[] {
  return [...registry.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function materialsByCategory(): Array<[MaterialCategory, ComponentContract[]]> {
  const groups = new Map<MaterialCategory, ComponentContract[]>();
  for (const material of listMaterials()) {
    const list = groups.get(material.category) ?? [];
    list.push(material);
    groups.set(material.category, list);
  }
  return [...groups.entries()];
}

// ---------------------------------------------------------------- 校验

export interface SpecValidation {
  errors: string[];
  warnings: string[];
}

interface ZodObjectLike {
  shape?: Record<string, unknown>;
  partial?: () => ZodTypeAny;
}

function shapeOf(schema: ZodTypeAny): Record<string, unknown> | undefined {
  const candidate = schema as unknown as ZodObjectLike;
  return candidate.shape;
}

function partialOf(schema: ZodTypeAny): ZodTypeAny | undefined {
  const candidate = schema as unknown as ZodObjectLike;
  return typeof candidate.partial === "function" ? candidate.partial() : undefined;
}

export const ACTION_KINDS = new Set<ActionSpec["kind"]>([
  "state.set",
  "state.merge",
  "state.reset",
  "state.push",
  "state.updateAt",
  "state.removeAt",
  "state.move",
  "resource.list",
  "resource.get",
  "navigate",
  "notify",
  "if",
  "resource.create",
  "resource.update",
  "resource.assign",
  "resource.delete",
  "command.invoke",
  "approval.submit",
  "sequence",
  "pref.load",
  "pref.save",
  "resource.invalidate",
  "resource.export",
  "resource.share",
  "drill.enter",
  "drill.back",
  "drill.to",
]);

/** sequence 里的写动作统计（>1 个写动作 = 在页面里拼事务，反模式） */
const WRITE_KINDS = new Set(["resource.create", "resource.update", "resource.assign", "resource.delete"]);

/** 查询条件算子白名单：从 types.ts 的 QUERY_OPERATOR_MAP 键派生（与运行时翻译同一份声明，不再手抄；
 * server pgliteQuery.ts 的 OPERATORS 是线级 PostgREST 语法，由 provider 层翻译，域不同不硬合并） */
const QUERY_OPERATORS = new Set(QUERY_CONDITION_OPS);

function checkActions(
  actions: ActionSpec | ActionSpec[] | undefined,
  where: string,
  result: SpecValidation,
  drillContexts: ReadonlySet<string> = new Set(),
): void {
  const list = actions === undefined ? [] : Array.isArray(actions) ? actions : [actions];
  list.forEach((action, index) => {
    const at = `${where}[${index}]`;
    // 用宽松别名做结构校验：spec 可能来自手写 JSON / LLM，必须是"坏数据也不炸"
    const loose = action as {
      kind?: unknown;
      resource?: unknown;
      into?: unknown;
      path?: unknown;
      when?: unknown;
      then?: unknown;
      else?: unknown;
      values?: unknown;
      id?: unknown;
      where?: unknown;
      actions?: ActionSpec[];
      context?: unknown;
      depth?: unknown;
      value?: unknown;
    } | null;

    if (!loose || typeof loose !== "object") {
      result.errors.push(`${at}: 动作必须是对象`);
      return;
    }
    const kind = typeof loose.kind === "string" ? loose.kind : undefined;
    if (!kind) {
      result.errors.push(`${at}: 动作缺少 kind`);
      return;
    }
    if (!ACTION_KINDS.has(kind as ActionSpec["kind"])) {
      result.errors.push(`${at}: 未知动作 kind=${kind}`);
      return;
    }
    const isResourceAction = kind === "resource.list" || kind === "resource.get";
    if (isResourceAction && typeof loose.resource !== "string") {
      result.errors.push(`${at}: ${kind} 缺少 resource`);
    }
    if (isResourceAction && loose.into === undefined) {
      result.errors.push(`${at}: ${kind} 缺少 into（结果写往哪个状态路径）`);
    }
    if ((kind === "pref.load" || kind === "pref.save") && (typeof (loose as { key?: unknown }).key !== "string" || (loose as { key?: unknown }).key === "")) {
      result.errors.push(`${at}: ${kind} 缺少 key`);
    }
    if (kind === "pref.load" && loose.into === undefined) {
      result.errors.push(`${at}: pref.load 缺少 into（偏好写往哪个状态路径）`);
    }
    if (kind === "pref.save" && (loose as { value?: unknown }).value === undefined) {
      result.errors.push(`${at}: pref.save 缺少 value`);
    }
    if (kind === "resource.invalidate" && typeof (loose as { resource?: unknown }).resource !== "string") {
      result.errors.push(`${at}: resource.invalidate 缺少 resource`);
    }
    if (kind === "resource.export" && (loose as { rows?: unknown }).rows === undefined) {
      result.errors.push(`${at}: resource.export 缺少 rows`);
    }
    if (kind === "resource.export" && (loose as { fetchAll?: unknown }).fetchAll === true && typeof (loose as { resource?: unknown }).resource !== "string") {
      result.errors.push(`${at}: resource.export.fetchAll 需要 resource`);
    }
    if (kind === "resource.list" && (loose as { join?: unknown }).join !== undefined) {
      const joins = (loose as { join?: unknown }).join;
      if (!Array.isArray(joins)) {
        result.errors.push(`${at}: join 必须是数组`);
      } else {
        joins.forEach((item, joinIndex) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            result.errors.push(`${at}.join[${joinIndex}]: 必须是对象`);
          } else {
            const entry = item as { relation?: unknown; field?: unknown; as?: unknown };
            if (typeof entry.relation !== "string" || entry.relation === "") result.errors.push(`${at}.join[${joinIndex}]: 缺 relation`);
            if (typeof entry.field !== "string" || entry.field === "") result.errors.push(`${at}.join[${joinIndex}]: 缺 field`);
            if (entry.as !== undefined && (typeof entry.as !== "string" || entry.as === "")) result.errors.push(`${at}.join[${joinIndex}]: as 必须是非空字符串`);
          }
        });
      }
    }
    if (kind === "resource.list" && (loose as { rollup?: unknown }).rollup !== undefined) {
      const rollup = (loose as { rollup?: unknown }).rollup;
      if (!rollup || typeof rollup !== "object" || Array.isArray(rollup)) {
        result.errors.push(`${at}: rollup 必须是对象`);
      } else {
        const item = rollup as { by?: unknown; select?: unknown; valueField?: unknown };
        for (const key of ["by", "select", "valueField"] as const) {
          if (typeof item[key] !== "string" || item[key] === "") result.errors.push(`${at}: rollup.${key} 必须是非空字符串`);
        }
      }
    }
    if (kind === "resource.list" && loose.where !== undefined) {
      if (!Array.isArray(loose.where)) {
        result.errors.push(`${at}: where 必须是数组`);
      } else {
        loose.where.forEach((condition: unknown, conditionIndex: number) => {
          const whereAt = `${at}.where[${conditionIndex}]`;
          if (!condition || typeof condition !== "object" || Array.isArray(condition)) {
            result.errors.push(`${whereAt}: 条件必须是对象`);
            return;
          }
          const item = condition as { field?: unknown; op?: unknown; value?: unknown; relation?: unknown };
          if (typeof item.field !== "string" || item.field.trim() === "") {
            result.errors.push(`${whereAt}: 缺 field（列名/目标字段）`);
          }
          if (item.relation !== undefined && (typeof item.relation !== "string" || item.relation.trim() === "")) {
            result.errors.push(`${whereAt}: relation 必须是非空关系名`);
          }
          if (typeof item.op !== "string" || !QUERY_OPERATORS.has(item.op)) {
            result.errors.push(`${whereAt}: 未知算子 op=${String(item.op)}（支持 ${[...QUERY_OPERATORS].join("/")}）`);
          }
          if (item.op !== "isNull" && item.value === undefined) {
            result.errors.push(`${whereAt}: 缺 value（值表达式；isNull 不需要）`);
          }
        });
      }
    }
    if ((kind === "state.set" || kind === "state.merge") && typeof loose.path !== "string") {
      result.errors.push(`${at}: ${kind} 缺少 path`);
    }
    if ((kind === "state.set" || kind === "state.merge") && typeof loose.path === "string"
      && isReservedDrillPath(loose.path)) {
      result.errors.push(`${at}: ${kind} 不能写 ${loose.path}（/__drills/** 是运行时派生的只读下钻状态）`);
    }
    if (kind === "state.reset" && typeof loose.path === "string"
      && isReservedDrillPath(loose.path)) {
      result.errors.push(`${at}: state.reset 不能写 ${loose.path}（/__drills/** 是运行时派生的只读下钻状态）`);
    }
    if (["state.push", "state.updateAt", "state.removeAt", "state.move"].includes(kind)) {
      if (typeof loose.path !== "string" || loose.path === "") {
        result.errors.push(`${at}: ${kind} 缺少 path`);
      } else if (isReservedDrillPath(loose.path)) {
        result.errors.push(`${at}: ${kind} 不能写 ${loose.path}（/__drills/** 是运行时派生的只读下钻状态）`);
      }
      const extra = action as unknown as { index?: unknown; from?: unknown; to?: unknown; value?: unknown };
      if ((kind === "state.push" || kind === "state.updateAt") && extra.value === undefined) {
        result.errors.push(`${at}: ${kind} 缺少 value`);
      }
      if ((kind === "state.updateAt" || kind === "state.removeAt") && extra.index === undefined) {
        result.errors.push(`${at}: ${kind} 缺少 index`);
      }
      if (kind === "state.move" && (extra.from === undefined || extra.to === undefined)) {
        result.errors.push(`${at}: state.move 缺少 from / to`);
      }
    }
    if (kind === "drill.enter" || kind === "drill.back" || kind === "drill.to") {
      if (typeof loose.context !== "string" || loose.context === "") {
        result.errors.push(`${at}: ${kind} 缺少 context（PageSpec.drills 的 key）`);
      } else if (!drillContexts.has(loose.context)) {
        result.errors.push(`${at}: ${kind} 引用了未声明的下钻上下文 ${loose.context}`);
      }
      if (kind === "drill.enter" && loose.value === undefined) result.errors.push(`${at}: drill.enter 缺少 value（点击值表达式）`);
      if (kind === "drill.to" && loose.depth === undefined) result.errors.push(`${at}: drill.to 缺少 depth（目标父级层数表达式）`);
    }
    if (kind === "if") {
      if (loose.when === undefined) result.errors.push(`${at}: if 缺少 when（条件表达式）`);
      if (!Array.isArray(loose.then)) result.errors.push(`${at}: if 缺少 then（动作数组）`);
      checkActions(loose.then as ActionSpec[] | undefined, `${at}.then`, result, drillContexts);
      if (loose.else !== undefined) checkActions(loose.else as ActionSpec[], `${at}.else`, result, drillContexts);
    }
    if (kind === "resource.create" || kind === "resource.update") {
      if (typeof loose.resource !== "string") result.errors.push(`${at}: ${kind} 缺少 resource`);
      if (loose.values === undefined) result.errors.push(`${at}: ${kind} 缺少 values（求值为记录的表达式）`);
    }
    if ((kind === "resource.update" || kind === "resource.assign" || kind === "resource.delete") && loose.id === undefined) {
      result.errors.push(`${at}: ${kind} 缺少 id`);
    }
    if (kind === "resource.assign") {
      if (typeof loose.resource !== "string") result.errors.push(`${at}: resource.assign 缺少 resource`);
      if (typeof (loose as { field?: unknown }).field !== "string" || (loose as { field?: string }).field === "") result.errors.push(`${at}: resource.assign 缺少 field`);
      if ((loose as { value?: unknown }).value === undefined) result.errors.push(`${at}: resource.assign 缺少 value`);
    }
    if (kind === "command.invoke") {
      const commandName = (loose as { command?: unknown }).command;
      if (typeof commandName !== "string" || !commandName) {
        result.errors.push(`${at}: command.invoke 缺少 command（命令名）`);
      }
      // 命令是写用例的唯一入口（business-logic.md §3.4）；执行器未接入时零副作用失败
    }
    if (kind === "approval.submit") {
      const definition = (loose as { definition?: unknown }).definition;
      if (typeof definition !== "string" || !definition) {
        result.errors.push(`${at}: approval.submit 缺少 definition（审批定义 id）`);
      }
      if ((loose as { resourceId?: unknown }).resourceId === undefined) {
        result.errors.push(`${at}: approval.submit 缺少 resourceId（业务对象行 id 表达式）`);
      }
    }
    if (kind === "sequence") {
      // 「页面里用 sequence 拼多个写动作」是反模式（§3.4）：同一业务多入口必然复制、
      // 事务边界在页面里导致部分成功。校验器给 warning（不阻断存量页面），引导迁移到命令。
      const writes = countWrites(loose.actions);
      if (writes > 1) {
        result.warnings.push(
          `${at}: sequence 里有 ${writes} 个写动作——事务边界落在页面里，多入口会复制逻辑` +
            `（应改用 command.invoke 走插槽管道，business-logic.md §3.4）`,
        );
      }
      checkActions(loose.actions, `${at}.actions`, result, drillContexts);
    }
  });
}

function countWrites(actions: unknown, depth = 0): number {
  if (depth > 8 || !Array.isArray(actions)) return 0;
  let count = 0;
  for (const action of actions) {
    if (!action || typeof action !== "object") continue;
    const kind = (action as { kind?: unknown }).kind;
    if (typeof kind === "string" && WRITE_KINDS.has(kind)) count += 1;
    if (kind === "if") {
      const branch = action as { then?: unknown; else?: unknown };
      count += countWrites(branch.then, depth + 1) + countWrites(branch.else, depth + 1);
    }
  }
  return count;
}

/**
 * 交互完整性（docs/requirements/authoring-recipes.md §5）。
 *
 * 为什么值得 warning 而不是放任：这四类「空交互」在语法上完全合法，运行时也**不报错**——
 * 页面能过 validate、能过页面测试（测试按元素 id 直接派发事件），但人一点就发现「按钮是死的」。
 * 交给校验器逐页点名，比靠人肉走查便宜；只提示不阻断，存量页面不受影响。
 */
function collectFlatActions(value: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (depth > 8 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectFlatActions(item, out, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const action = value as Record<string, unknown>;
  if (typeof action.kind === "string") out.push(action);
  if (action.kind === "if") {
    collectFlatActions(action.then, out, depth + 1);
    collectFlatActions(action.else, out, depth + 1);
  }
  if (action.kind === "sequence") collectFlatActions(action.actions, out, depth + 1);
}

function hasWriteActionDeep(value: unknown): boolean {
  const actions: Record<string, unknown>[] = [];
  collectFlatActions(value, actions);
  return actions.some((action) => action.kind === "command.invoke" || WRITE_KINDS.has(String(action.kind)));
}

/** 校验 spec：未知物料 / 未知属性 / 悬空引用 / 非法动作 / 未声明事件 */
export function validateSpec(spec: PageSpecV2): SpecValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (spec.version !== 2) errors.push(`version 必须是 2，当前 ${String(spec.version)}`);
  if (!spec.id) errors.push("缺少 id");
  if (!spec.elements || Object.keys(spec.elements).length === 0) errors.push("elements 为空");
  if (!spec.root) errors.push("缺少 root");
  if (spec.root && !spec.elements?.[spec.root]) errors.push(`root 指向不存在的元素：${spec.root}`);

  const ids = new Set(Object.keys(spec.elements ?? {}));
  const drillResult = validateDrillDeclarations(spec);
  errors.push(...drillResult.errors);
  warnings.push(...drillResult.warnings);
  const drillContexts = new Set(Object.keys(spec.drills ?? {}));

  if (spec.derived !== undefined) {
    if (!spec.derived || typeof spec.derived !== "object" || Array.isArray(spec.derived)) {
      errors.push("derived 必须是 路径 → 表达式 的对象");
    } else {
      for (const [path, expr] of Object.entries(spec.derived)) {
        if (!path.startsWith("/")) errors.push(`derived["${path}"]: 路径必须以 / 开头`);
        if (isReservedDrillPath(path)) errors.push(`derived["${path}"]: 不能写 /__drills/**（运行时派生的只读下钻状态）`);
        exprKeyErrors(expr, `derived["${path}"]`, errors);
      }
    }
  }

  /*
   * 可达性：从 root 沿 children / slots 走一遍，登记真正会被渲染的元素。
   *
   * 为什么值得一条提示：写在 elements 里但没有任何父元素引用的元素**完全不会渲染**，
   * 它的 mount 不跑、events 不触发、绑定的 state 改了也只是改了一个没人看的数。
   * 而页面测试是直接按元素 id 派发事件的——状态断言照样通过，于是「抽屉怎么点都打不开」
   * 这类问题既能过 check 又能过 test（lab-compliance 的编号规则页真实撞到过）。
   */
  const reachable = new Set<string>();
  const pending: string[] = spec.root ? [spec.root] : [];
  while (pending.length > 0) {
    const id = pending.pop() as string;
    if (!id || reachable.has(id)) continue;
    const element = spec.elements?.[id];
    if (!element) continue;
    reachable.add(id);
    for (const childId of element.children ?? []) pending.push(childId);
    for (const slotIds of Object.values(element.slots ?? {})) pending.push(...slotIds);
  }

  for (const [id, element] of Object.entries(spec.elements ?? {})) {
    const at = `elements.${id}`;
    const contract = getMaterial(element.type);
    if (!contract) {
      errors.push(`${at}: 未知物料 type=${element.type}（可用：${listMaterials().map((m) => m.name).join(", ")}）`);
      continue;
    }

    if (!reachable.has(id)) {
      warnings.push(
        `${at}: 未被任何父元素的 children / slots 引用，页面不会渲染它——它的 mount 与 events 都不会生效`,
      );
    }

    {
      const props = element.props ?? {};
      if (element.type === "Chart" && props.drill !== undefined) {
        if (typeof props.drill !== "string" || props.drill === "") {
          errors.push(`${at}.props.drill 必须是非空字符串（PageSpec.drills 的 key）`);
        } else if (!drillContexts.has(props.drill)) {
          errors.push(`${at}.props.drill 引用了未声明的下钻上下文 ${props.drill}`);
        }
        for (const conflict of ["metric", "dimensions", "xField", "metricFilter", "chartSpec", "granularity", "yFields", "colorField"]) {
          if (props[conflict] !== undefined) {
            errors.push(`${at}.props.${conflict}: 配置 drill 后由运行时接管查询，不能再手写 ${conflict}`);
          }
        }
      }
      if (element.type === "DrillNav") {
        if (typeof props.context !== "string" || props.context === "") {
          errors.push(`${at}.props.context 必须是非空字符串（PageSpec.drills 的 key）`);
        } else if (!drillContexts.has(props.context)) {
          errors.push(`${at}.props.context 引用了未声明的下钻上下文 ${props.context}`);
        }
      }
    }

    for (const childId of element.children ?? []) {
      if (!ids.has(childId)) errors.push(`${at}.children: 引用不存在的元素 ${childId}`);
    }

    // 表达式键静态检查（business-logic.md §1.4 断言 1）：未知算子 / 多算子在校验期失败，
    // 不得进入运行期（曾经的「拼错 $stat 恒为真」事故正是缺了这一层）。
    for (const message of exprKeyErrors(element, at)) errors.push(message);

    // G14：写在元素顶层的 props 键不会被渲染读到（运行时只认 element.props）——静态可判，
    // 按物料契约的 props 形状给出「疑似应写在 props 里」的提示（approval 案例的 PageHeader title 真实踩过）。
    {
      const shape = (contract.props as unknown as { shape?: Record<string, unknown> }).shape;
      const structural = new Set(["type", "props", "children", "events", "slots", "when", "mount", "watch", "note", "description"]);
      if (shape) {
        for (const key of Object.keys(element)) {
          if (structural.has(key)) continue;
          if (key in shape) {
            warnings.push(`${at}.${key}: 写在元素顶层不会生效（渲染只读 props）——疑似应写在 props 里`);
          }
        }
      }
    }

    for (const [slotName, slotIds] of Object.entries(element.slots ?? {})) {
      if (!contract.dynamicSlots && !contract.slots?.some((slot) => slot.name === slotName)) {
        errors.push(`${at}.slots.${slotName}: 物料 ${element.type} 未声明该插槽`);
      }
      for (const childId of slotIds) {
        if (!ids.has(childId)) errors.push(`${at}.slots.${slotName}: 引用不存在的元素 ${childId}`);
      }
    }

    for (const eventName of Object.keys(element.events ?? {})) {
      if (!contract.events?.some((event) => event.name === eventName)) {
        warnings.push(`${at}.events.${eventName}: 物料 ${element.type} 未声明该事件`);
      }
    }

    /*
     * 交互完整性（W1–W4，authoring-recipes.md §5）：静态可判定的「空交互」。
     */
    {
      const looseProps = element.props ?? {};
      const looseEvents = element.events ?? {};
      const flat: Record<string, unknown>[] = [];
      collectFlatActions(element.mount, flat);
      for (const actions of Object.values(element.watch ?? {})) collectFlatActions(actions, flat);
      for (const actions of Object.values(looseEvents)) collectFlatActions(actions, flat);

      if (Array.isArray((looseProps as { rowActions?: unknown }).rowActions) && (looseProps as { rowActions: unknown[] }).rowActions.length > 0 && !("rowAction" in looseEvents)) {
        warnings.push(`${at}: 声明了 rowActions 但没有绑定 events.rowAction——行操作按钮点了不会发生任何事（W1，authoring-recipes.md §5）`);
      }
      if ((element.type === "Modal" || element.type === "Drawer") && !("open" in looseProps)) {
        warnings.push(`${at}: ${element.type} 缺少 props.open——契约缺省 false，不绑状态就永远不会打开（W2，authoring-recipes.md §5）`);
      }
      if ("submit" in looseEvents && !hasWriteActionDeep((looseEvents as Record<string, unknown>).submit)) {
        warnings.push(`${at}.events.submit: 提交链里没有写动作（command.invoke / resource.*）——表单填了也存不下来（W3，authoring-recipes.md §5）`);
      }
      const lists = flat.filter((action) => action.kind === "resource.list");
      if (flat.some((action) => action.kind === "command.invoke") && lists.length > 0 && lists.every((action) => action.refresh !== true)) {
        warnings.push(`${at}: 元素内既有 command.invoke 又有重取，但重取都没写 "refresh": true——写后可能读到写之前的行（W4，authoring-recipes.md §5）`);
      }
    }

    // 属性校验：未知属性必须报错（最常见的手写/AI 错误是拼错 prop 名）
    const props = element.props ?? {};
    const shape = shapeOf(contract.props);
    if (shape) {
      for (const key of Object.keys(props)) {
        if (!(key in shape)) {
          errors.push(`${at}.props.${key}: 物料 ${element.type} 无此属性（可用：${Object.keys(shape).join(", ")}）`);
        }
      }
    }

    // 字面量属性做类型校验（表达式跳过，运行时才能定）
    const literals: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(props)) if (!isExpr(value)) literals[key] = value;
    if (Object.keys(literals).length > 0) {
      const partial = partialOf(contract.props);
      const outcome = (partial ?? contract.props).safeParse(literals);
      if (!outcome.success) {
        for (const issue of outcome.error.issues) {
          errors.push(`${at}.props.${issue.path.join(".") || "(root)"}: ${issue.message}`);
        }
      }
    }

    checkActions(element.mount, `${at}.mount`, { errors, warnings }, drillContexts);
    for (const [path, actions] of Object.entries(element.watch ?? {})) {
      checkActions(actions, `${at}.watch["${path}"]`, { errors, warnings }, drillContexts);
    }
    for (const [event, actions] of Object.entries(element.events ?? {})) {
      checkActions(actions, `${at}.events.${event}`, { errors, warnings }, drillContexts);
    }
  }

  // 静态可分析性：表达式引用的状态路径是否在初始 state 里声明过（未声明的只提示）
  const declared = new Set(Object.keys(spec.state ?? {}));
  const refs = { paths: new Set<string>(), computed: new Set<string>() };
  collectExprRefs(spec.elements, refs);
  if (spec.derived) collectExprRefs(spec.derived, refs);
  for (const path of refs.paths) {
    if (path.startsWith(DRILL_STATE_PREFIX)) {
      const context = path.slice(DRILL_STATE_PREFIX.length).split("/")[0] ?? "";
      if (context && drillContexts.has(context)) continue;
      errors.push(`表达式引用了未声明的下钻上下文：${path}`);
      continue;
    }
    // 声明的键可能是完整路径（"/filter/from"）或它的前缀（"/filter"），两者都算已声明。
    // 早期只比对第一段（"/filter"），导致显式声明了 "/filter/from" 仍被误报。
    const segments = path.split("/").filter(Boolean);
    const candidates = segments.map((_, index) => `/${segments.slice(0, index + 1).join("/")}`);
    const isDeclared = candidates.some((candidate) => declared.has(candidate));
    if (!isDeclared) {
      warnings.push(`表达式引用了未在 state 中声明的路径：${path}（会自动创建，但建议显式声明初始值）`);
    }
  }

  // v2：命名信号（组件间通信）—— 引用不存在的信号与"悬空 children"同级
  const signalResult = validateSignals(spec);
  errors.push(...signalResult.errors);
  warnings.push(...signalResult.warnings);

  return { errors, warnings };
}

// ---------------------------------------------------------------- 给 AI / 文档用

/** 生成给 LLM 的组件目录说明（"AI 只能在这个目录内生成"） */
export function catalogPrompt(): string {
  const lines: string[] = [];
  lines.push("你可以使用的物料（只能使用下列 type 与 props，禁止发明新组件）：");
  for (const material of listMaterials()) {
    lines.push("");
    lines.push(`## ${material.name} · ${material.title}（${material.category}）`);
    lines.push(material.description);
    const schema = shapeOf(material.props);
    if (schema) {
      lines.push(`props: ${Object.keys(schema).join(", ")}`);
    } else {
      lines.push("props: （自由形态）");
    }
    if (material.slots?.length) {
      lines.push(`插槽: ${material.slots.map((slot) => `${slot.name}（${slot.description}）`).join("; ")}`);
    }
    if (material.events?.length) {
      lines.push(`事件: ${material.events.map((event) => `${event.name}（${event.description}）`).join("; ")}`);
    }
  }
  lines.push("");
  lines.push("规则：");
  lines.push("1. 取数只用 action（resource.list / resource.get），结果写进 state，组件通过 $state 读取；禁止在组件内部隐式取数。");
  lines.push(
    "2. 写动作（resource.create / resource.update / resource.delete）只在显式可写的数据源上生效" +
      "（运行时写门禁，当前仅 mock 内存源）；面向真实数据源的页面不要生成写动作。" +
      "业务写入优先用 command.invoke 走命令插槽管道（同一业务多入口共享事务/审计/幂等）。",
  );
  lines.push("3. 条件交互用 if 动作（when 求值为真走 then，否则走 else）；表单用 DataForm 物料采集值（submit 事件 payload.values）再接写动作。");
  lines.push("4. elements 是**扁平 map**：子元素用 id 字符串引用，不要嵌套。");
  lines.push("5. 联动优先用 watch（状态变化 → 动作），不要写命令式流程。");
  lines.push(
    "6. 值表达式：管道用 $state / $event / $signal / $template（纯取数）；计算用 $expr（MBEL 表达式字符串，" +
      "env 必填且显式，如 { \"$expr\": \"row.cod > params.cod\", \"env\": { \"row\": { \"$state\": \"/row\" }, \"params\": { \"$state\": \"/params\" } } }）。" +
      "$expr 的 MBEL 语法：比较/逻辑（> < >= <= == != && || !）、三元（a ? b : c）、算术、字符串、正则 matches、" +
      "聚合（count/sum/map/filter/groupBy）、相对过滤（items[.price <= 2]）。禁止发明 $ 前缀的其他算子（未知算子校验期即报错）。",
  );
  return lines.join("\n");
}

/** 生成机器可读的目录（JSON Schema 形态，适合放进 tools/MCP 描述） */
export function catalogSchema(): {
  materials: Array<{
    name: string;
    title: string;
    category: MaterialCategory;
    description: string;
    props: unknown;
    events: EventContract[];
    slots: SlotContract[];
    refineBacked: boolean;
  }>;
  computed: string[];
} {
  return {
    materials: listMaterials().map((material) => ({
      name: material.name,
      title: material.title,
      category: material.category,
      description: material.description,
      props: z.toJSONSchema(material.props, { io: "input" }),
      events: material.events ?? [],
      slots: material.slots ?? [],
      refineBacked: Boolean(material.refineBacked),
    })),
    computed: listComputed(),
  };
}
