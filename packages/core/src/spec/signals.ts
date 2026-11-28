/**
 * 命名信号：编译与校验（纯函数，可 Node 断言）。
 *
 * 设计（见 docs/requirements/page-editor-v2.md §5.3）：
 *   signal 是 `$state` 的**语义化别名**。运行时数据模型不变 ——
 *   编译期把 `{ $signal: "orgId" }` 展开成 `{ $state: "/__signals/orgId" }`，
 *   把 signal 的 initial 值预先灌进 initial state。
 *
 * 这样做的好处：
 *  - v1 的 spec 完全不受影响（没有 signals 字段就不编译）；
 *  - 校验器仍能静态检查「引用的信号是否存在」（悬空引用是一类真 bug）；
 *  - 编辑器可以做"一次连线、两端自动填"。
 */
import type { PageSpecV2, SignalSpec, StatePath } from "./types.ts";

/** 信号在 state 里的命名空间（加前缀避免与用户自己的路径撞车） */
export const SIGNAL_PREFIX = "/__signals/";

/** 信号名 → state 路径 */
export function signalPath(name: string): StatePath {
  return `${SIGNAL_PREFIX}${name}`;
}

/** 反解：state 路径 → 信号名（不是信号则返回 undefined） */
export function signalNameOf(path: StatePath): string | undefined {
  if (!path.startsWith(SIGNAL_PREFIX)) return undefined;
  const name = path.slice(SIGNAL_PREFIX.length);
  return name === "" ? undefined : name;
}

/** 合法的信号名：小写字母开头，可含数字/下划线/点（如 orgId、filter.status） */
export function isValidSignalName(name: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_.]*$/.test(name);
}

/** 收集 spec 里所有被引用的信号名（深度遍历 props / actions / visible / when） */
export function collectSignalRefs(spec: PageSpecV2): string[] {
  const found = new Set<string>();

  const walkValue = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) walkValue(item);
      return;
    }
    if (typeof value !== "object") return;

    const record = value as Record<string, unknown>;
    // $signal 引用
    if (typeof record.$signal === "string") found.add(record.$signal);
    // 兼容：直接写了 /__signals/x 的 $state
    if (typeof record.$state === "string") {
      const name = signalNameOf(record.$state);
      if (name) found.add(name);
    }
    for (const [key, item] of Object.entries(record)) {
      // $template 里可能内嵌 ${/__signals/x}
      if (key === "$template" && typeof item === "string") {
        for (const match of item.matchAll(/\$\{\s*\/__signals\/([a-zA-Z][\w.]*)/g)) {
          found.add(match[1]!);
        }
        continue;
      }
      walkValue(item);
    }
  };

  for (const element of Object.values(spec.elements ?? {})) {
    walkValue(element.props);
    walkValue(element.mount);
    walkValue(element.events);
    walkValue(element.watch);
    walkValue(element.visible);
    walkValue(element.when);
  }

  return [...found].sort();
}

/**
 * 校验信号：引用了未声明的信号 → 错误（与"悬空 children 引用"同级）。
 *
 * 注意：**声明了但没人用** 只给提示（warning），不算错 ——
 * 用户可能刚加了个信号还没接线，不该因此存不进。
 */
export function validateSignals(spec: PageSpecV2): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  const declared = new Set(Object.keys(spec.signals ?? {}));

  // 1) 名字合法性 + 声明里指向的元素必须存在
  for (const [name, signal] of Object.entries(spec.signals ?? {})) {
    if (!isValidSignalName(name)) {
      errors.push(`信号名「${name}」不合法：需以字母开头，只能含字母/数字/下划线/点`);
    }
    if (signal.from && !spec.elements[signal.from.elementId]) {
      errors.push(`信号「${name}」声明来自元素 ${signal.from.elementId}，但该元素不存在`);
    }
  }

  // 2) 引用必须已声明
  for (const name of collectSignalRefs(spec)) {
    if (!declared.has(name)) {
      errors.push(`引用了未声明的信号「${name}」：请先在页面信号里添加它`);
    }
  }

  // 3) 声明了但没人引用 → 提示
  const refs = new Set(collectSignalRefs(spec));
  for (const name of declared) {
    if (!refs.has(name)) {
      warnings.push(`信号「${name}」已声明但没有组件引用它`);
    }
  }

  return { errors, warnings };
}

/**
 * 编译：把 `$signal` 展开成 `$state`，并把 signal 的 initial 灌进 initial state。
 *
 * 幂等：对已编译过的 spec 再编译一次，结果不变（不会重复前缀）。
 */
export function compileSignals(spec: PageSpecV2): PageSpecV2 {
  if (!spec.signals || Object.keys(spec.signals).length === 0) return spec;

  const expand = (value: unknown): unknown => {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map(expand);
    if (typeof value !== "object") return value;

    const record = value as Record<string, unknown>;

    // { $signal: "x" } → { $state: "/__signals/x", default? }
    if (typeof record.$signal === "string") {
      const { $signal: name, ...rest } = record;
      return { ...rest, $state: signalPath(name) };
    }

    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) out[key] = expand(item);
    return out;
  };

  // signal 的 initial 值灌进 state（用户显式写的同名 state 优先）
  const state: Record<string, unknown> = { ...(spec.state ?? {}) };
  for (const [name, signal] of Object.entries(spec.signals)) {
    const path = signalPath(name);
    if (!(path in state) && signal.initial !== undefined) state[path] = signal.initial;
  }

  const elements: PageSpecV2["elements"] = {};
  for (const [id, element] of Object.entries(spec.elements)) {
    elements[id] = {
      ...element,
      props: element.props ? (expand(element.props) as Record<string, unknown>) : undefined,
      mount: element.mount ? (expand(element.mount) as typeof element.mount) : undefined,
      events: element.events ? (expand(element.events) as typeof element.events) : undefined,
      watch: element.watch ? (expand(element.watch) as typeof element.watch) : undefined,
      visible: element.visible ? (expand(element.visible) as typeof element.visible) : undefined,
      when: element.when === undefined ? undefined : (expand(element.when) as typeof element.when),
    };
  }

  return { ...spec, state, elements };
}

/** 新增/改名信号时的引用同步（编辑器用：改名不能留下悬空引用） */
export function renameSignal(spec: PageSpecV2, from: string, to: string): PageSpecV2 {
  if (from === to) return spec;
  if (!isValidSignalName(to)) return spec;

  const renameIn = (value: unknown): unknown => {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map(renameIn);
    if (typeof value !== "object") return value;

    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (key === "$signal" && item === from) {
        out[key] = to;
        continue;
      }
      if (key === "$state" && item === signalPath(from)) {
        out[key] = signalPath(to);
        continue;
      }
      if (key === "$template" && typeof item === "string") {
        out[key] = item.replaceAll(`/__signals/${from}`, `/__signals/${to}`);
        continue;
      }
      out[key] = renameIn(item);
    }
    return out;
  };

  const signals: Record<string, SignalSpec> = {};
  for (const [name, signal] of Object.entries(spec.signals ?? {})) {
    signals[name === from ? to : name] = signal;
  }

  const elements: PageSpecV2["elements"] = {};
  for (const [id, element] of Object.entries(spec.elements)) {
    elements[id] = {
      ...element,
      props: element.props ? (renameIn(element.props) as Record<string, unknown>) : undefined,
      mount: element.mount ? (renameIn(element.mount) as typeof element.mount) : undefined,
      events: element.events ? (renameIn(element.events) as typeof element.events) : undefined,
      watch: element.watch ? (renameIn(element.watch) as typeof element.watch) : undefined,
    };
  }

  return { ...spec, signals, elements };
}

// ---------------------------------------------------------------- 连线视图（v2.1）

/** 一条信号的接线：谁广播（源）、谁在消费（目标）。连线图的数据源。 */
export interface SignalWire {
  name: string;
  /** 广播源元素 id（signals[name].from，或 props.broadcast === name 的元素） */
  fromElementId?: string;
  /** 广播源字段（如 value / row） */
  fromField?: string;
  /** 引用该信号的元素 id 列表（按 spec 中的元素顺序） */
  consumers: string[];
}

/**
 * 解析整个页面的信号接线（编辑器连线图用，纯函数可在 Node 断言）。
 *
 * 源的判定顺序：`signals[name].from.elementId` → 某元素 `props.broadcast === name`。
 * 消费者：props / actions / visible / when 里出现 `{ $signal: name }`（或裸 `/__signals/name`）的元素。
 * 没有声明信号的广播值不产出条目（运行时按需创建，编辑器只画已声明的）。
 */
export function signalWiring(spec: PageSpecV2): SignalWire[] {
  const names = new Set(Object.keys(spec.signals ?? {}));

  // 1) 广播源：显式 from 优先，props.broadcast 兜底
  const sourceOf = new Map<string, { elementId: string; field?: string }>();
  for (const [name, signal] of Object.entries(spec.signals ?? {})) {
    if (signal.from?.elementId) sourceOf.set(name, { elementId: signal.from.elementId, field: signal.from.field });
  }
  for (const [id, element] of Object.entries(spec.elements ?? {})) {
    const broadcast = element.props?.broadcast;
    if (typeof broadcast === "string" && names.has(broadcast) && !sourceOf.has(broadcast)) {
      sourceOf.set(broadcast, { elementId: id });
    }
  }

  // 2) 消费者：逐元素找 $signal 引用（复用 collectSignalRefs 的遍历规则，但要按元素分组）
  const consumersOf = new Map<string, string[]>();
  const walk = (value: unknown, elementId: string): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, elementId);
      return;
    }
    if (typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    let hit: string | undefined;
    if (typeof record.$signal === "string") hit = record.$signal;
    else if (typeof record.$state === "string") hit = signalNameOf(record.$state);
    if (hit && names.has(hit)) {
      const list = consumersOf.get(hit) ?? [];
      if (!list.includes(elementId)) list.push(elementId);
      consumersOf.set(hit, list);
    }
    for (const [key, item] of Object.entries(record)) {
      if (key === "$template" && typeof item === "string") continue; // 模板引用不做连线（罕见，列表里可见即可）
      walk(item, elementId);
    }
  };
  for (const [id, element] of Object.entries(spec.elements ?? {})) {
    walk(element.props, id);
    walk(element.mount, id);
    walk(element.events, id);
    walk(element.watch, id);
    walk(element.visible, id);
    walk(element.when, id);
  }

  // 3) 组装（按 signals 声明顺序）
  return Object.keys(spec.signals ?? {}).map((name) => ({
    name,
    fromElementId: sourceOf.get(name)?.elementId,
    fromField: sourceOf.get(name)?.field,
    consumers: consumersOf.get(name) ?? [],
  }));
}
