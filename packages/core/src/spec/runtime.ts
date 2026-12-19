/**
 * Spec 运行时：状态模型 + 动作执行 + 声明式联动（watch）。
 *
 * 数据流（刻意只有一条路径）：
 *   action（resource.list/get） → refine dataProvider → 写入 state → 组件通过 $state 读到
 *
 * 这意味着：
 *  - 组件**不藏数据依赖**，AI/人都能从 spec 推断出"哪份数据从哪来、写到哪、谁在监听"
 *  - 取数走 refine 的 `dataProvider`（纯函数契约）+ 同一个 `QueryClient`，
 *    queryKey 用 refine 的 `keys()` 构造 —— 与 `useList` 形状一致，缓存不分裂
 *
 * 安全默认：
 *  - filter 求值为 null/undefined 时**跳过整次查询**（防止误拉全表；铁律 2）
 *  - watch 级联有最大深度，防止环
 *  - 写动作（resource.create/update/delete）默认拒绝：只有注入 `isWritableDataSource`
 *    且该数据源被显式标记可写时才执行；拒绝时**不发任何网络请求**（铁律 2 v2.3 修订）
 */
import type { CrudFilter, CrudSort, DataProvider } from "@refinedev/core";
import type { QueryClient } from "@tanstack/react-query";

import { readPath, resolveValue, truthy, writePath, type EvalContext } from "./expr.ts";
import {
  DRILL_ROOT_KEY,
  deriveDrillStates,
  normalizeDrillFrames,
  normalizeDrillSnapshot,
  urlDrillSnapshot,
  type DrillPlans,
  type DrillSnapshot,
} from "./drill.ts";
import { loadPref, savePref, type PrefsAdapter } from "./prefs.ts";
import { rowsToCsv } from "./export.ts";
import { platformIssue } from "../errors/messages.ts";
import type { MbelFunctions } from "../mbel/functions.ts";
import { MODEL_VERSION_COLUMN } from "../models/types.ts";
import type { ActionSpec, PageSpecV2, QueryCondition } from "./types.ts";
import { QUERY_OPERATOR_MAP } from "./types.ts";

/**
 * refine `keys()` 的本地等价实现（纯函数，business-logic.md §8.5.4）。
 *
 * 为什么不再 `import { keys } from "@refinedev/core"`：那是**值导入**，会把
 * `@refinedev/core`（连带 react）整包拖进 runtime.ts —— 而本文件要进
 * `CORE_SERVER_SAFE` 白名单（server 复用动作语义的前提是零第三方依赖）。
 * `keys()` 本身只是拼 queryKey 数组的纯函数，本地等价实现如下。
 *
 * 输出形状必须与 @refinedev/core 的 keys() 完全一致（否则与 useList/useQuery 的
 * 缓存分裂，invalidateQueries 失效）。对拍基线（Node 24 实测）：
 *   keys().data("ds").resource("r").get()                              → ["data","ds","r"]
 *   …action("list").params(P).get()                                    → ["data","ds","r","list",P]
 *   …action("one").id("x").params({}).get()                            → ["data","ds","r","one","x",{}]
 *   keys().data().resource("r").get()                                  → ["data","default","r"]
 */
function queryKeys(dataProviderName?: string): {
  resource: (resource: string) => ReturnType<typeof chainKey>;
  action: (action: string) => ReturnType<typeof chainKey>;
} {
  const parts: unknown[] = ["data", dataProviderName ?? "default"];
  const chainKey = () => ({
    resource: (resource: string) => {
      parts.push(resource);
      return chainKey();
    },
    action: (action: string) => {
      parts.push(action);
      return chainKey();
    },
    id: (id: string) => {
      parts.push(id);
      return chainKey();
    },
    params: (params: unknown) => {
      parts.push(params);
      return chainKey();
    },
    get: () => [...parts],
  });
  return {
    resource: (resource) => {
      parts.push(resource);
      return chainKey();
    },
    action: (action) => {
      parts.push(action);
      return chainKey();
    },
  };
}

/** 顶层逗号切分：引号内和括号内的逗号不算分隔（与 dataProxy 的 splitOutsideParens 同规则） */
function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let depth = 0;
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (!quoted) {
      if (char === "(") depth += 1;
      if (char === ")" && depth > 0) depth -= 1;
      if (char === "," && depth === 0) {
        out.push(current);
        current = "";
        continue;
      }
    }
    current += char;
  }
  out.push(current);
  return out;
}

/**
 * `select` 的规范形（单一口径）：逐项 trim、去空、去重，括号内的列名同样 trim。
 * 顺序保持——重排等于改 spec 的声明顺序，规范化只管空白不管语义。
 * 形态不合法（括号不配对等）原样留着，由服务端报 EMBED_FORM：客户端不重复裁决。
 *
 * 为什么要规范化：这个字符串同时进 **queryKey** 和 **HTTP 参数**。同一种 embed 的
 * 不同写法（`id, dept(name)` / `id,dept(name)`）折叠成同一个键，同一页两个组件才
 * 共用一条缓存，而不是各拉一次拿到两份形状不同的行。
 */
export function normalizeSelect(select: string): string {
  const items: string[] = [];
  for (const raw of splitTopLevel(select)) {
    const item = raw.trim();
    if (item === "") continue;
    const open = item.indexOf("(");
    const inner = open < 0 || !item.endsWith(")") ? null : item.slice(open + 1, -1);
    const canonical =
      inner === null
        ? item
        : `${item.slice(0, open)}(${inner.split(",").map((column) => column.trim()).filter((column) => column !== "").join(",")})`;
    if (!items.includes(canonical)) items.push(canonical);
  }
  return items.join(",");
}

/**
 * `resource.list` 的 queryKey（形状与 refine `keys()` 一致，见上方对拍基线）。
 *
 * embed 描述必须在键里：`select=department(name)` 决定这一行**带哪些列**。同 resource
 * 的不同关系组合若共用一条缓存，界面拿到的是缺列的旧结果——不报错，只是名字那格是空的，
 * 属于最难查的一类错。`meta` 由调用方规范化后传入，与真正发出去的参数是同一个字符串。
 */
export function listQueryKey(params: {
  dataProviderName?: string;
  resource: string;
  filters: CrudFilter[];
  sorters: CrudSort[];
  pagination: unknown;
  meta?: { select?: string; cursor?: string; group?: string; relationFilters?: unknown; relationSorts?: unknown; flatJoins?: unknown };
}): unknown[] {
  return queryKeys(params.dataProviderName)
    .resource(params.resource)
    .action("list")
    .params({ filters: params.filters, sorters: params.sorters, pagination: params.pagination, meta: params.meta })
    .get();
}

export interface SpecRuntimeOptions {
  spec: PageSpecV2;
  /** 取 provider：`dataSource` 为空取默认，否则取该数据源的 provider（多数据源路由） */
  getDataProvider?: (dataSourceName?: string) => DataProvider;
  /** 兼容旧用法：直接给一个 provider（等价于 getDataProvider 恒返回它） */
  dataProvider?: DataProvider;
  queryClient: QueryClient;
  dataProviderName?: string;
  onNotify?: (type: "success" | "info" | "warning" | "error", message: string) => void;
  onNavigate?: (to: string, external: boolean) => void;
  onError?: (error: unknown, action: ActionSpec) => void;
  /**
   * 写门禁（v2.3）：给定动作的 dataSource 名，返回该数据源是否显式可写。
   * 未提供 = 全部拒绝（安全默认）。studio 注入 kind 白名单（当前仅 mock）。
   */
  isWritableDataSource?: (dataSourceName?: string) => boolean;
  /**
   * 页面级乐观锁判定（v2.11 ⑤）：给定资源名，返回其模型是否声明 `optimisticLock`。
   * 声明时 resource.update 把**行自带的 version** 作为 `meta.expectedVersion` 交给
   * provider（上行成 `?expected_version=`），并从写体剥离 version（引擎管理列）。
   * 未注入 = 永不携带版本（与旧行为逐字一致）。
   *
   * 为什么是宿主注入的回调而 runtime 不直接读 modelStore：modelStore 依赖 react
   * （useSyncExternalStore），而本文件必须零第三方依赖（server 复用动作语义的
   * 前提，见文件头）。判定逻辑本身仍是单源——由 renderer 注入 models/db.ts 的
   * modelOptimisticLockOf。
   */
  optimisticLockOf?: (resource: string) => boolean;
  /**
   * 业务命令执行器（business-logic.md §3.4 / §8.5.3）。
   *
   * 命令的**权威执行位置在服务端**；本回调由宿主注入：
   *  - studio：mock 内存 UoW 的执行器（演示/预览，不产生真实数据）；
   *  - workbench：服务端落地前**不注入**（command.invoke 零副作用快速失败）；
   *  - 服务端落地后：由 API 客户端转发 POST /api/cmd/<name>。
   * 未注入时 command.invoke 不做任何事（不发请求、不改状态），只记日志。
   */
  runCommand?: (command: string, input: Record<string, unknown>) => Promise<CommandInvokeResult>;
  /**
   * 声明式审批发起器（approval G5）：workbench 注入 POST /api/approvals/:id/submit。
   * 审批的权威执行位置在服务端引擎；未注入时 approval.submit 零副作用快速失败（与 runCommand 同纪律）。
   */
  runApprovalSubmit?: (definition: string, resourceId: string, payload: Record<string, unknown>) => Promise<CommandInvokeResult>;
  /** 页面 notify 指定 to 时投递站内信（workbench 注入；缺省只 toast） */
  deliverNotification?: (input: { to: string; title: string; kind?: string }) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }>;
  /** 记录分享链接：workbench 注入 POST /api/share；缺省失败闭合 */
  shareRecord?: (input: { dataSource?: string; resource: string; recordId: string; expiresAt?: string }) => Promise<{ ok: boolean; token?: string; pageUrl?: string; error?: { code?: string; message?: string } }>;
  /** 项目表达式函数集（functions.json）；页面 $expr 可调用其中函数 */
  mbelFunctions?: MbelFunctions | null;
  /** 保存视图适配器：有服务端时注入（异步）；缺省走浏览器 localStorage/内存 */
  prefs?: PrefsAdapter;
  /** 下钻计划（compile 前由 PageSpec.drills + 指标层级解析得到）；不传 = 无下钻 */
  drillPlans?: DrillPlans;
  /** 初始下钻路径（URL 深链/测试注入）；运行时按层级前缀规整 */
  initialDrills?: DrillSnapshot;
  /** 下钻路径变化回调（只带 url=true 的上下文）；宿主用它推 URL/history */
  onDrillChange?: (snapshot: DrillSnapshot, intent: "enter" | "back" | "to") => void;
  /** watch 级联最大深度 */
  maxCascade?: number;
}

/** command.invoke 的返回（页面据 into 写状态，不解析异常字符串） */
export interface CommandInvokeResult {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

export interface SpecRuntime {
  getState: () => Record<string, unknown>;
  getVersion: () => number;
  subscribe: (listener: () => void) => () => void;
  run: (actions: ActionSpec | ActionSpec[] | undefined, event?: Record<string, unknown>) => Promise<void>;
  reset: () => void;
  /** URL/history 回放：只恢复路径，不触发 onDrillChange */
  restoreDrills?: (snapshot: DrillSnapshot) => void;
  getDrills?: () => DrillSnapshot;
  /** 执行日志：手册页/调试用 */
  getLog: () => string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 把 group-by 汇总行按 by 键并回主行（键统一按字符串比较；缺组补 0） */
export function mergeRollupRows(
  rows: Array<Record<string, unknown>>,
  summary: Array<Record<string, unknown>>,
  by: string,
  valueField: string,
  into: string,
): Array<Record<string, unknown>> {
  const totals = new Map<string, unknown>();
  for (const item of summary) {
    const key = item[by];
    if (key === undefined || key === null) continue;
    totals.set(String(key), item[valueField]);
  }
  return rows.map((row) => {
    const key = row[by];
    const value = key === undefined || key === null ? undefined : totals.get(String(key));
    return { ...row, [into]: value ?? 0 };
  });
}

export function createSpecRuntime(options: SpecRuntimeOptions): SpecRuntime {
  const { spec, queryClient } = options;
  const pickProvider = (name?: string): DataProvider => {
    if (options.getDataProvider) return options.getDataProvider(name);
    if (options.dataProvider) return options.dataProvider;
    // 装配缺失是平台层问题（§3.2.4）→ 打标，renderer 分流 console，不弹业务界面
    throw platformIssue(new Error("SpecRuntime 缺少 provider（getDataProvider / dataProvider）"));
  };
  const dataProviderName = options.dataProviderName ?? "default";
  const maxCascade = options.maxCascade ?? 8;

  const drillPlans = options.drillPlans ?? {};
  const hasDrills = Object.keys(drillPlans).length > 0;
  let drillFrames: DrillSnapshot = normalizeDrillSnapshot(drillPlans, options.initialDrills ?? {});
  const drillEvalContext = (base: Record<string, unknown>): EvalContext => ({
    get: (path) => readPath(base, path),
    labels: spec.labels,
    functions: options.mbelFunctions ?? null,
  });
  const stripDerived = (value: Record<string, unknown>): Record<string, unknown> => {
    if (!hasDrills) return value;
    const { [DRILL_ROOT_KEY]: _ignored, ...rest } = value;
    return rest;
  };
  // ponytail: 派生状态每次状态写入全量重算（纯内存、无请求）；若派生链变重再做按路径依赖缓存
  const computeDerived = (base: Record<string, unknown>): Record<string, unknown> => {
    const derivedSpec = spec.derived;
    if (!derivedSpec || Object.keys(derivedSpec).length === 0) return base;
    let out = base;
    for (const [path, expr] of Object.entries(derivedSpec)) {
      const ctx: EvalContext = {
        get: (pointer) => readPath(out, pointer),
        labels: spec.labels,
        functions: options.mbelFunctions ?? null,
      };
      let value: unknown;
      try {
        value = resolveValue(expr, ctx);
      } catch {
        // 派生求值失败不炸整页：写 undefined，表达式错误由渲染期可见表达式块给出
        value = undefined;
      }
      out = writePath(out, path, value);
    }
    return out;
  };
  const deriveInto = (base: Record<string, unknown>): Record<string, unknown> => {
    const plain = stripDerived(base);
    const withDrills = hasDrills
      ? {
          ...plain,
          [DRILL_ROOT_KEY]: deriveDrillStates(drillPlans, drillFrames, drillEvalContext(plain)),
        }
      : plain;
    return computeDerived(withDrills);
  };
  const freshBaseState = (): Record<string, unknown> => ({ ...(spec.state ?? {}) });
  let state = deriveInto(freshBaseState());
  let version = 0;
  const listeners = new Set<() => void>();
  const log: string[] = [];
  let cascadeDepth = 0;
  /** 防抖序号：同一 (resource, into) 的连续触发只让最后一次执行 */
  const debounceSeq = new Map<string, number>();

  const emit = (): void => {
    version += 1;
    for (const listener of listeners) listener();
  };

  const note = (message: string): void => {
    log.unshift(`${new Date().toLocaleTimeString("zh-CN", { hour12: false })} ${message}`);
    if (log.length > 200) log.pop();
  };

  const contextFor = (event?: Record<string, unknown>): EvalContext => ({
    get: (path) => readPath(state, path),
    event,
    labels: spec.labels,
    functions: options.mbelFunctions ?? null,
  });

  const setState = (path: string, value: unknown): void => {
    state = deriveInto(writePath(state, path, value));
  };
  const drillSnapshotForUrl = (): DrillSnapshot => urlDrillSnapshot(drillPlans, drillFrames);
  const framesKey = (snapshot: DrillSnapshot): string => JSON.stringify(normalizeDrillSnapshot(drillPlans, snapshot));
  const applyDrillFrames = (next: DrillSnapshot): void => {
    drillFrames = normalizeDrillSnapshot(drillPlans, next);
    state = deriveInto(state);
  };

  // spec 值/表达式的求值失败是规格层问题（$expr 形状错、MBEL 语法错——business-logic.md §3.2.4）
  // → 打标，renderer 分流 console，不往业务界面弹平台术语。
  // 注意：provider 的 HTTP/网络错误不经这里（那是用户动作的结果，保持页面 toast）。
  const evalValue = (value: unknown, ctx: EvalContext): unknown => {
    try {
      return resolveValue(value, ctx);
    } catch (error) {
      throw platformIssue(error);
    }
  };

  // 写门禁（第 0 层）：拒绝时不触碰 provider，零网络
  const writeAllowed = (dataSourceName?: string): boolean =>
    options.isWritableDataSource ? options.isWritableDataSource(dataSourceName) === true : false;
  const denyWrite = (action: ActionSpec): void => {
    const message =
      "写通道未开通：写动作只允许在显式可写的数据源上执行（铁律 2 v2.3；当前数据源不在可写名单）";
    note(`${action.kind} 拒绝`);
    // 平台层问题（数据源可写名单是配置事实，业务用户无行动能力）→ 打标进 console（§3.2.4）
    options.onError?.(platformIssue(new Error(message)), action);
  };
  const invalidateResource = (dataSourceName: string | undefined, resource: string): void => {
    void queryClient.invalidateQueries({
      queryKey: queryKeys(dataSourceName ?? dataProviderName).resource(resource).get(),
    });
  };
  const resolveRecord = (value: unknown): Record<string, unknown> => {
    if (!isPlainObject(value)) throw platformIssue(new Error("values 必须求值为一个对象（记录）"));
    return value;
  };

  // 收集 watch（元素 -> 路径 -> 动作）
  const watchers: Array<{ key: string; from: string; path: string; actions: ActionSpec[] }> = [];
  for (const [elementId, element] of Object.entries(spec.elements ?? {})) {
    for (const [path, actions] of Object.entries(element.watch ?? {})) {
      watchers.push({
        key: `${elementId}::${path}`,
        from: elementId,
        path,
        actions: Array.isArray(actions) ? actions : [actions],
      });
    }
  }
  const lastSeen = new Map<string, unknown>();
  for (const watcher of watchers) lastSeen.set(watcher.key, readPath(state, watcher.path));

  async function runActions(
    actions: ActionSpec | ActionSpec[] | undefined,
    event?: Record<string, unknown>,
  ): Promise<void> {
    if (!actions) return;
    const list = Array.isArray(actions) ? actions : [actions];
    for (const action of list) await runAction(action, event);
  }

  async function runAction(action: ActionSpec, event?: Record<string, unknown>): Promise<void> {
    const ctx = contextFor(event);
    try {
      switch (action.kind) {
        case "drill.enter": {
          const plan = drillPlans[action.context];
          if (!plan) {
            note(`drill.enter 未知上下文 ${action.context}`);
            return;
          }
          const frames = normalizeDrillFrames(plan, drillFrames[action.context]);
          if (frames.length >= plan.levels.length - 1) {
            note(`drill.enter ${action.context} 已到末层`);
            return;
          }
          const rawValue = evalValue(action.value, ctx);
          if (rawValue === null || rawValue === undefined || typeof rawValue === "object") {
            note(`drill.enter ${action.context} 点击值无效`);
            return;
          }
          const value = String(rawValue).trim();
          if (value === "") {
            note(`drill.enter ${action.context} 点击值为空`);
            return;
          }
          const next = [...frames, { field: plan.levels[frames.length]!.field, value }];
          applyDrillFrames({ ...drillFrames, [action.context]: next });
          note(`drill.enter ${action.context} → ${value}`);
          options.onDrillChange?.(drillSnapshotForUrl(), "enter");
          return afterMutation();
        }
        case "drill.back": {
          const plan = drillPlans[action.context];
          if (!plan) {
            note(`drill.back 未知上下文 ${action.context}`);
            return;
          }
          const frames = normalizeDrillFrames(plan, drillFrames[action.context]);
          if (frames.length === 0) {
            note(`drill.back ${action.context} 已在根层`);
            return;
          }
          const next = frames.slice(0, -1);
          const all: DrillSnapshot = { ...drillFrames };
          if (next.length > 0) all[action.context] = next;
          else delete all[action.context];
          applyDrillFrames(all);
          note(`drill.back ${action.context}`);
          options.onDrillChange?.(drillSnapshotForUrl(), "back");
          return afterMutation();
        }
        case "drill.to": {
          const plan = drillPlans[action.context];
          if (!plan) {
            note(`drill.to 未知上下文 ${action.context}`);
            return;
          }
          const frames = normalizeDrillFrames(plan, drillFrames[action.context]);
          const rawDepth = evalValue(action.depth, ctx);
          const numericDepth = typeof rawDepth === "number" ? rawDepth : Number(rawDepth);
          if (!Number.isInteger(numericDepth)) {
            note(`drill.to ${action.context} 深度非整数`);
            return;
          }
          const target = Math.max(0, Math.min(frames.length, numericDepth));
          if (target === frames.length) return;
          const next = frames.slice(0, target);
          const all: DrillSnapshot = { ...drillFrames };
          if (next.length > 0) all[action.context] = next;
          else delete all[action.context];
          applyDrillFrames(all);
          note(`drill.to ${action.context} depth=${target}`);
          options.onDrillChange?.(drillSnapshotForUrl(), "to");
          return afterMutation();
        }
        case "state.set": {
          const value = evalValue(action.value, ctx);
          setState(action.path, value);
          note(`state.set ${action.path}`);
          return afterMutation();
        }
        case "state.merge": {
          const current = readPath(state, action.path);
          const patch = evalValue(action.value, ctx);
          setState(action.path, {
            ...(isPlainObject(current) ? current : {}),
            ...(isPlainObject(patch) ? patch : {}),
          });
          note(`state.merge ${action.path}`);
          return afterMutation();
        }
        case "state.reset": {
          if (action.path) setState(action.path, readPath(freshBaseState(), action.path));
          else state = deriveInto(freshBaseState());
          note(`state.reset ${action.path ?? "(all)"}`);
          return afterMutation();
        }
        case "state.push": {
          const current = readPath(state, action.path);
          const list = Array.isArray(current) ? current : [];
          const value = evalValue(action.value, ctx);
          const next = Array.isArray(value) ? [...list, ...value] : [...list, value];
          setState(action.path, next);
          note(`state.push ${action.path}（${next.length} 项）`);
          return afterMutation();
        }
        case "state.updateAt": {
          const current = readPath(state, action.path);
          if (!Array.isArray(current)) {
            note(`state.updateAt ${action.path} 跳过（不是数组）`);
            return;
          }
          const rawIndex = evalValue(action.index, ctx);
          const index = typeof rawIndex === "number" ? rawIndex : Number(rawIndex);
          if (!Number.isInteger(index) || index < 0 || index >= current.length) {
            note(`state.updateAt ${action.path} 跳过（下标无效：${String(rawIndex)}）`);
            return;
          }
          const value = evalValue(action.value, ctx);
          const next = [...current];
          const existing = next[index];
          next[index] = action.merge && isPlainObject(existing) && isPlainObject(value)
            ? { ...existing, ...value }
            : value;
          setState(action.path, next);
          note(`state.updateAt ${action.path}[${index}]`);
          return afterMutation();
        }
        case "state.removeAt": {
          const current = readPath(state, action.path);
          if (!Array.isArray(current)) {
            note(`state.removeAt ${action.path} 跳过（不是数组）`);
            return;
          }
          const rawIndex = evalValue(action.index, ctx);
          const index = typeof rawIndex === "number" ? rawIndex : Number(rawIndex);
          if (!Number.isInteger(index) || index < 0 || index >= current.length) {
            note(`state.removeAt ${action.path} 跳过（下标无效：${String(rawIndex)}）`);
            return;
          }
          setState(action.path, current.filter((_, itemIndex) => itemIndex !== index));
          note(`state.removeAt ${action.path}[${index}]`);
          return afterMutation();
        }
        case "state.move": {
          const current = readPath(state, action.path);
          if (!Array.isArray(current)) {
            note(`state.move ${action.path} 跳过（不是数组）`);
            return;
          }
          const rawFrom = evalValue(action.from, ctx);
          const rawTo = evalValue(action.to, ctx);
          const from = typeof rawFrom === "number" ? rawFrom : Number(rawFrom);
          const to = typeof rawTo === "number" ? rawTo : Number(rawTo);
          if (
            !Number.isInteger(from) || !Number.isInteger(to) ||
            from < 0 || from >= current.length || to < 0 || to >= current.length || from === to
          ) {
            note(`state.move ${action.path} 跳过（下标无效：${String(rawFrom)} → ${String(rawTo)}）`);
            return;
          }
          const next = [...current];
          const [moved] = next.splice(from, 1);
          next.splice(to, 0, moved);
          setState(action.path, next);
          note(`state.move ${action.path}[${from} → ${to}]`);
          return afterMutation();
        }

        case "pref.load": {
          const key = `modu.pref.${spec.id}.${action.key}`;
          let stored: unknown;
          try {
            stored = options.prefs ? await options.prefs.load(key) : loadPref(key);
          } catch {
            stored = undefined; // 服务端不可达时退回本地，不让页面打不开
          }
          if (stored === undefined || stored === null) stored = loadPref(key);
          const value = (stored === undefined || stored === null) && action.default !== undefined
            ? evalValue(action.default, ctx)
            : stored;
          setState(action.into, value);
          note(`pref.load ${action.key} → ${action.into}${stored === undefined ? "（无存储，用 default）" : ""}`);
          return afterMutation();
        }
        case "pref.save": {
          const key = `modu.pref.${spec.id}.${action.key}`;
          const value = evalValue(action.value, ctx);
          try {
            if (options.prefs) await options.prefs.save(key, value);
          } catch {
            // 服务端失败不丢用户这次操作
          }
          savePref(key, value); // 本地始终留一份，离线/断网时可回退
          note(`pref.save ${action.key}`);
          return afterMutation();
        }

        case "resource.invalidate": {
          invalidateResource(action.dataSource, action.resource);
          note(`resource.invalidate ${action.resource}`);
          return afterMutation();
        }
        case "resource.share": {
          if (!options.shareRecord) {
            note("resource.share 拒绝（未接入分享通道）");
            options.onError?.(platformIssue(new Error("分享通道未接入")), action);
            return;
          }
          const id = evalValue(action.id, ctx);
          if (id === null || id === undefined || id === "") {
            note(`resource.share ${action.resource} 跳过（id 未就绪）`);
            return;
          }
          const expiresAt = action.expiresAt === undefined ? undefined : String(evalValue(action.expiresAt, ctx) ?? "");
          try {
            const shared = await options.shareRecord({ ...(action.dataSource ? { dataSource: action.dataSource } : {}), resource: action.resource, recordId: String(id), ...(expiresAt ? { expiresAt } : {}) });
            if (!shared.ok) {
              options.onError?.(new Error(shared.error?.message ?? "创建分享失败"), action);
              return;
            }
            if (action.into) setState(action.into, { token: shared.token ?? "", pageUrl: shared.pageUrl ?? "" });
            options.onNotify?.("success", `分享链接：${shared.pageUrl ?? shared.token ?? ""}`);
            note(`resource.share ${action.resource}#${String(id)}`);
          } catch (error) {
            options.onError?.(error instanceof Error ? error : new Error(String(error)), action);
          }
          return;
        }

        case "resource.export": {
          const raw = evalValue(action.rows, ctx);
          let rows = Array.isArray(raw) ? raw : [];
          if (action.fetchAll) {
            const provider = pickProvider(action.dataSource);
            const filters = Object.entries(action.filter ?? {}).map(([field, expr]) => ({ field, operator: "eq" as const, value: evalValue(expr, ctx) }));
            const pageSize = Math.min(Math.max(action.pageSize ?? 500, 1), 5000);
            const maxRows = Math.min(Math.max(action.maxRows ?? 5000, 1), 50_000);
            rows = [];
            for (let currentPage = 1; rows.length < maxRows; currentPage += 1) {
              const page = await provider.getList({
                resource: action.resource as string,
                filters,
                pagination: { currentPage, pageSize, mode: "server" },
                meta: action.select ? { select: normalizeSelect(action.select) } : undefined,
                dataProviderName: action.dataSource,
              });
              const batch = page.data ?? [];
              rows.push(...batch);
              if (batch.length < pageSize) break;
            }
            rows = rows.slice(0, maxRows);
          }
          const mappedRows = action.columnMap
            ? rows.map((row) => {
                if (row === null || typeof row !== "object") return row;
                const source = row as Record<string, unknown>;
                return Object.fromEntries(Object.entries(action.columnMap!).map(([header, field]) => [header, source[field]]));
              })
            : rows;
          const csv = rowsToCsv(mappedRows, action.columns);
          if (action.into) {
            setState(action.into, csv);
          } else {
            const g = globalThis as unknown as {
              document?: { createElement: (tag: string) => { href: string; download: string; click: () => void } };
              Blob?: new (parts: string[], options: { type: string }) => unknown;
              URL?: { createObjectURL: (blob: unknown) => string; revokeObjectURL: (url: string) => void };
            };
            if (g.document && g.Blob && g.URL) {
              const filename = action.filename === undefined ? "export.csv" : String(evalValue(action.filename, ctx));
              const blob = new g.Blob([csv], { type: "text/csv;charset=utf-8" });
              const url = g.URL.createObjectURL(blob);
              const anchor = g.document.createElement("a");
              anchor.href = url;
              anchor.download = filename;
              anchor.click();
              g.URL.revokeObjectURL(url);
            }
          }
          note(`resource.export ${rows.length} 行`);
          return afterMutation();
        }
        case "resource.list": {
          if (typeof action.debounceMs === "number" && action.debounceMs > 0) {
            const key = `${action.dataSource ?? dataProviderName}::${action.resource}::${action.into}`;
            debounceSeq.set(key, (debounceSeq.get(key) ?? 0) + 1);
            const seq = debounceSeq.get(key);
            await new Promise((resolveWait) => setTimeout(resolveWait, action.debounceMs));
            if (debounceSeq.get(key) !== seq) {
              note(`resource.list ${action.resource} 防抖跳过（已触发更新一次查询）`);
              return;
            }
          }
          const filters: CrudFilter[] = [];
          const relationFilters: Array<{ relation: string; field: string; op: QueryCondition["op"]; value: unknown }> = [];
          let unset = false;
          for (const [field, expr] of Object.entries(action.filter ?? {})) {
            const value = evalValue(expr, ctx);
            if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
              unset = true;
              continue;
            }
            filters.push({ field, operator: "eq", value });
          }
          for (const condition of action.where ?? []) {
            if (condition.relation) {
              if (condition.op === "isNull") {
                relationFilters.push({ relation: condition.relation, field: condition.field, op: condition.op, value: null });
                continue;
              }
              const value = evalValue(condition.value, ctx);
              if (value === null || value === undefined || value === "") {
                unset = true;
                continue;
              }
              if (condition.op === "in" && (!Array.isArray(value) || value.length === 0)) {
                unset = true;
                continue;
              }
              relationFilters.push({ relation: condition.relation, field: condition.field, op: condition.op, value });
              continue;
            }
            if (condition.op === "isNull") {
              filters.push({ field: condition.field, operator: "null", value: null } as CrudFilter);
              continue;
            }
            const value = evalValue(condition.value, ctx);
            // 未就绪的 bound 与 filter 同一条读克制：跳过整次查询，绝不退化成全表。
            if (value === null || value === undefined || value === "") {
              unset = true;
              continue;
            }
            if (condition.op === "in" && (!Array.isArray(value) || value.length === 0)) {
              unset = true;
              continue;
            }
            filters.push({ field: condition.field, operator: QUERY_OPERATOR_MAP[condition.op], value } as CrudFilter);
          }
          if (unset && !action.allowUnsetFilters) {
            note(`resource.list ${action.resource} 跳过（filter 未就绪）`);
            return;
          }

          const relationSorts = (action.sort ?? [])
            .filter((item) => item.relation)
            .map((item) => ({ relation: item.relation!, field: item.field, order: item.order }));
          const sorters = (action.sort ?? []).filter((item) => !item.relation) as CrudSort[];
          const pagination = {
            currentPage: action.currentPage ?? 1,
            pageSize: action.pageSize ?? 50,
            mode: "server" as const,
          };
          /*
           * 游标也是 meta 的一部分：它会进 queryKey（同一页换了游标必须是另一次取数，
           * 不能命中缓存拿回旧行），也必须由 provider 拼进 URL——客户端不自己拼查询串。
           */
          const cursor = action.cursorFrom ? readPath(state, action.cursorFrom) : undefined;
          /*
           * `""` 是服务端说的「到底了」，不是「还没开始」。
           * 当成没游标发出去 = 退回 range 重取第一页——用户点「下一页」看到的却是第一页，
           * 而且永远停不下来。所以到底就不读（与「filter 未就绪就跳过」同一条读克制）。
           * `null`/未设置才是「第一页」。
           */
          if (cursor === "") {
            note(`resource.list ${action.resource} 跳过（游标已到链尾，没有下一页可读）`);
            return;
          }
          const metaValues = {
            ...(action.select ? { select: normalizeSelect(action.select) } : {}),
            ...(action.join && action.join.length > 0 ? { flatJoins: action.join } : {}),
            ...(action.group ? { group: String(action.group).trim() } : {}),
            ...(typeof cursor === "string" && cursor !== "" ? { cursor } : {}),
            ...(relationFilters.length > 0 ? { relationFilters } : {}),
            ...(relationSorts.length > 0 ? { relationSorts } : {}),
          };
          // 空 meta 仍是 undefined（不是 `{}`）：queryKey 的形状与 refine 的基线一致
          const meta = Object.keys(metaValues).length > 0 ? metaValues : undefined;
          const queryKey = listQueryKey({
            dataProviderName: action.dataSource ?? dataProviderName,
            resource: action.resource,
            filters,
            sorters,
            pagination,
            meta,
          });

          if (action.loadingInto) {
            setState(action.loadingInto, true);
            emit();
          }
          try {
            const provider = pickProvider(action.dataSource);
            const result = await queryClient.fetchQuery({
              queryKey,
              queryFn: () =>
                provider.getList({
                  resource: action.resource,
                  filters,
                  sorters,
                  pagination,
                  meta,
                  dataProviderName: action.dataSource,
                }),
              /*
               * `refresh: true` = 这次必须读库：staleTime 0 让同 queryKey 的缓存行立即失效，
               * 只作用于这次 fetch。默认仍吃 30 秒缓存（页面块多、联动读多，全关掉会让
               * 一次 watch 级联打出成串请求）。为什么不用 invalidateQueries：那是按
               * 「数据源 + 表」前缀失效，会把其他页面订阅同表的查询一并 refetch。
               */
              staleTime: action.refresh ? 0 : 30_000,
            });
            let fetchedRows = result.data;
            if (action.rollup) {
              const spec = action.rollup;
              const summary = await queryClient.fetchQuery({
                queryKey: [
                  "rollup",
                  action.dataSource ?? dataProviderName,
                  action.resource,
                  spec.select,
                  spec.group ?? spec.by,
                  filters,
                  relationFilters,
                ],
                queryFn: async () => {
                  const response = await pickProvider(action.dataSource).getList({
                    resource: action.resource,
                    filters,
                    sorters: [],
                    pagination: { currentPage: 1, pageSize: spec.pageSize ?? 5000, mode: "server" },
                    meta: {
                      select: spec.select,
                      group: spec.group ?? spec.by,
                      ...(relationFilters.length > 0 ? { relationFilters } : {}),
                    },
                    dataProviderName: action.dataSource,
                  });
                  return response.data as Array<Record<string, unknown>>;
                },
                staleTime: action.refresh ? 0 : 30_000,
              });
              fetchedRows = mergeRollupRows(result.data, summary, spec.by, spec.valueField, spec.into ?? spec.valueField);
            }
            const rows = action.derive
              ? fetchedRows.map((row) => {
                  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
                  const rowCtx: EvalContext = { ...ctx, row };
                  for (const [key, expr] of Object.entries(action.derive ?? {})) {
                    out[key] = resolveValue(expr, rowCtx);
                  }
                  return out;
                })
              : fetchedRows;
            setState(action.into, rows);
            /*
             * 总数未知就写 null，不写 0、也不写「这一页的行数」：
             * 0 会让页面说「一条都没有」，页长会让分页器以为只有一页（F2）。
             */
            if (action.totalInto) setState(action.totalInto, result.total ?? null);
            /*
             * 游标也是「问了才知道」的东西：头不在（外部通道）→ null，
             * 空串（服务端说到底了）→ 空串。把「到底」折成 null 会让界面以为
             * 「这条路不支持游标」而退回 range 重取第一页。
             */
            if (action.cursorInto) {
              const next = (result as { nextCursor?: string | null }).nextCursor;
              setState(action.cursorInto, next === undefined ? null : next);
            }
            note(`resource.list ${action.resource} → ${action.into}（${rows.length} 行${action.derive ? "，含 derive" : ""}）`);
          } finally {
            if (action.loadingInto) setState(action.loadingInto, false);
          }
          return afterMutation();
        }

        case "resource.get": {
          const id = evalValue(action.id, ctx);
          if (id === null || id === undefined || id === "") {
            note(`resource.get ${action.resource} 跳过（id 未就绪）`);
            return;
          }
          if (action.loadingInto) {
            setState(action.loadingInto, true);
            emit();
          }
          try {
            const provider = pickProvider(action.dataSource);
            // 单条读的 spec 契约里没有 select（types.ts 不在 embed 通路范围内），
            // 要带关系展开的详情走 resource.list + filter=id 那条路径。
            const result = await queryClient.fetchQuery({
              queryKey: queryKeys(action.dataSource ?? dataProviderName)
                .resource(action.resource)
                .action("one")
                .id(String(id))
                .params({})
                .get(),
              queryFn: () => provider.getOne({ resource: action.resource, id: String(id) }),
              staleTime: 30_000,
            });
            setState(action.into, result.data);
            note(`resource.get ${action.resource}#${String(id)} → ${action.into}`);
          } finally {
            if (action.loadingInto) setState(action.loadingInto, false);
          }
          return afterMutation();
        }

        case "navigate": {
          const to = String(evalValue(action.to, ctx) ?? "");
          note(`navigate ${to}`);
          options.onNavigate?.(to, Boolean(action.external));
          return;
        }

        case "notify": {
          const message = String(evalValue(action.message, ctx) ?? "");
          if (action.to !== undefined) {
            const to = String(evalValue(action.to, ctx) ?? "");
            if (!to) {
              note(`notify 跳过（收件人为空）`);
              return;
            }
            if (!options.deliverNotification) {
              note(`notify ${action.type} ${message} → ${to} 跳过（未接入站内信投递）`);
              return;
            }
            const delivered = await options.deliverNotification({ to, title: message, ...(action.notifyKind ? { kind: action.notifyKind } : {}) });
            note(`notify.inbox ${to} ${delivered.ok ? "ok" : "failed"} ${message}`);
            if (!delivered.ok) options.onError?.(new Error(delivered.error?.message ?? "站内信投递失败"), action);
            return;
          }
          note(`notify ${action.type} ${message}`);
          options.onNotify?.(action.type, message);
          return;
        }

        case "if": {
          const hit = truthy(evalValue(action.when, ctx));
          const branch = hit ? action.then : (action.else ?? []);
          note(`if ${hit ? "then" : "else"}（${branch.length} 个动作）`);
          return runActions(branch, event);
        }

        case "resource.create": {
          if (!writeAllowed(action.dataSource)) return denyWrite(action);
          const values = resolveRecord(evalValue(action.values, ctx));
          // 乐观锁列是引擎管理列：页面把整行 spread 进 values 时也不能把 version 写进新行（v2.11 ⑤）
          if (options.optimisticLockOf?.(action.resource) === true) delete values[MODEL_VERSION_COLUMN.name];
          const provider = pickProvider(action.dataSource);
          const result = await provider.create({ resource: action.resource, variables: values });
          invalidateResource(action.dataSource, action.resource);
          if (action.into) setState(action.into, result.data);
          note(`resource.create ${action.resource}（受控写入）`);
          return afterMutation();
        }

        case "resource.update": {
          if (!writeAllowed(action.dataSource)) return denyWrite(action);
          const id = evalValue(action.id, ctx);
          if (id === null || id === undefined || id === "") {
            note(`resource.update ${action.resource} 跳过（id 未就绪）`);
            return;
          }
          const values = resolveRecord(evalValue(action.values, ctx));
          /*
           * 页面级乐观锁上行（v2.11 ⑤）：仅当模型声明 optimisticLock 时携带。
           * 版本值的来源必须是**行本身**——显式 expectedVersion 表达式（指向加载进
           * state 的行的 version 字段），缺省再退到整行展开时 values 里的 version。
           * 永远不读用户输入：表单没有这一格，有也只是可篡改面。
           *
           * version 随后被从写体剥离：引擎管理列，写回去等于「把旧版本号当数据存」，
           * CAS 会当场失效（后写者带着被覆盖的旧版本照样赢）。
           *
           * 缺版本的语义由**服务端写网关**裁决（单一裁判，铁律 7）：声明了乐观锁
           * 而请求没带 expected_version → 422 VERSION_REQUIRED **显式报错**。
           * 不选「静默不带 CAS」：那正是本功能要消灭的「后写者静默覆盖」——老页面
           * 未接线时宁可当场失败并被文案点名（见 errors/messages.ts），也不悄悄
           * 退回无保护写。
           */
          const versioned = options.optimisticLockOf?.(action.resource) === true;
          let expectedVersion: number | undefined;
          if (versioned) {
            const rawVersion =
              action.expectedVersion !== undefined ? evalValue(action.expectedVersion, ctx) : values[MODEL_VERSION_COLUMN.name];
            delete values[MODEL_VERSION_COLUMN.name];
            const numeric = typeof rawVersion === "number" ? rawVersion : Number(rawVersion);
            if (rawVersion !== null && rawVersion !== undefined && rawVersion !== "" && Number.isInteger(numeric) && numeric >= 0) {
              expectedVersion = numeric;
            }
          }
          const provider = pickProvider(action.dataSource);
          const result = await provider.update({
            resource: action.resource,
            id: String(id),
            variables: values,
            ...(expectedVersion !== undefined ? { meta: { expectedVersion } } : {}),
          });
          invalidateResource(action.dataSource, action.resource);
          if (action.into) setState(action.into, result.data);
          note(
            `resource.update ${action.resource}#${String(id)}（受控写入${
              versioned ? ` · 乐观锁${expectedVersion === undefined ? "缺版本（服务端将拒绝）" : ` v=${expectedVersion}`}` : ""
            }）`,
          );
          return afterMutation();
        }

        case "resource.assign": {
          if (!writeAllowed(action.dataSource)) return denyWrite(action);
          const id = evalValue(action.id, ctx);
          if (id === null || id === undefined || id === "") {
            note(`resource.assign ${action.resource} 跳过（id 未就绪）`);
            return;
          }
          const value = evalValue(action.value, ctx);
          if (value === null || value === undefined) {
            note(`resource.assign ${action.resource} 跳过（value 未就绪）`);
            return;
          }
          const provider = pickProvider(action.dataSource);
          const result = await provider.update({ resource: action.resource, id: String(id), variables: { [action.field]: value } });
          invalidateResource(action.dataSource, action.resource);
          if (action.into) setState(action.into, result.data);
          note(`resource.assign ${action.resource}#${String(id)}.${action.field}（受控写入）`);
          return afterMutation();
        }

        case "resource.delete": {
          if (!writeAllowed(action.dataSource)) return denyWrite(action);
          const id = evalValue(action.id, ctx);
          if (id === null || id === undefined || id === "") {
            note(`resource.delete ${action.resource} 跳过（id 未就绪）`);
            return;
          }
          const provider = pickProvider(action.dataSource);
          await provider.deleteOne({ resource: action.resource, id: String(id) });
          invalidateResource(action.dataSource, action.resource);
          note(`resource.delete ${action.resource}#${String(id)}（受控写入）`);
          return afterMutation();
        }

        case "command.invoke": {
          const name = action.command;
          if (!options.runCommand) {
            // 命令的权威执行位置在服务端（business-logic.md §8.5.3）；
            // 未接入执行器 = 零副作用快速失败，不发任何请求、不改任何状态。
            note(`command.invoke ${name} 拒绝（未接入命令执行器）`);
            return;
          }
          const rawInput = evalValue(action.input ?? {}, ctx);
          const input = isPlainObject(rawInput) ? rawInput : {};
          if (action.loadingInto) {
            setState(action.loadingInto, true);
            emit();
          }
          try {
            const result = await options.runCommand(name, input);
            /*
             * G8：命令成功后默认失效读缓存（v1 全量失效）。
             * 命令可能写任意资源，而返回体目前不携带 affectedResources；只失效
             * 「同表」需要命令返回写目标，属于下一步。全量失效的代价是多一次
             * 页面级 refetch，收益是「成功但表格不动」不再需要每个 action 手写 refresh。
             */
            if (result.ok) void queryClient.invalidateQueries();
            if (action.into) setState(action.into, result);
            note(`command.invoke ${name} → ${result.ok ? "ok" : (result.error?.code ?? "error")}`);
            if (!result.ok) {
              options.onError?.(new Error(result.error?.message ?? `命令 ${name} 执行失败`), action);
            }
            return afterMutation();
          } finally {
            if (action.loadingInto) setState(action.loadingInto, false);
          }
        }

        case "approval.submit": {
          if (!options.runApprovalSubmit) {
            // 审批发起的权威执行位置在服务端引擎；未接入 = 零副作用快速失败
            note(`approval.submit ${action.definition} 拒绝（未接入审批发起器）`);
            return;
          }
          const rawResourceId = evalValue(action.resourceId, ctx);
          const resourceId = typeof rawResourceId === "string" || typeof rawResourceId === "number" ? String(rawResourceId) : "";
          if (resourceId === "") {
            note(`approval.submit ${action.definition} 跳过（resourceId 未就绪）`);
            return;
          }
          const rawPayload = evalValue(action.payload ?? {}, ctx);
          const payload = isPlainObject(rawPayload) ? rawPayload : {};
          if (action.loadingInto) {
            setState(action.loadingInto, true);
            emit();
          }
          try {
            const result = await options.runApprovalSubmit(action.definition, resourceId, payload);
            if (result.ok) void queryClient.invalidateQueries();
            if (action.into) setState(action.into, result);
            note(`approval.submit ${action.definition} → ${result.ok ? "ok" : (result.error?.code ?? "error")}`);
            if (!result.ok) {
              options.onError?.(new Error(result.error?.message ?? `审批发起失败（${action.definition}）`), action);
            }
            return afterMutation();
          } finally {
            if (action.loadingInto) setState(action.loadingInto, false);
          }
        }

        case "sequence":
          return runActions(action.actions, event);

        default: {
          const unknown = action as { kind?: string };
          note(`未知动作 ${String(unknown.kind)}`);
          return;
        }
      }
    } catch (error) {
      note(`动作失败 ${action.kind}: ${error instanceof Error ? error.message : String(error)}`);
      options.onError?.(error, action);
    }
  }

  /** 状态变化后：检查 watch 并触发联动（带深度保护） */
  async function afterMutation(): Promise<void> {
    emit();
    if (watchers.length === 0) return;
    if (cascadeDepth >= maxCascade) {
      note(`watch 级联超过 ${maxCascade} 层，已停止（疑似环）`);
      return;
    }
    cascadeDepth += 1;
    try {
      for (const watcher of watchers) {
        const value = readPath(state, watcher.path);
        const previous = lastSeen.get(watcher.key);
        if (Object.is(previous, value)) continue;
        lastSeen.set(watcher.key, value);
        note(`watch ${watcher.from} ← ${watcher.path}`);
        await runActions(watcher.actions, undefined);
      }
    } finally {
      cascadeDepth -= 1;
    }
  }

  return {
    getState: () => state,
    getVersion: () => version,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    run: runActions,
    reset: () => {
      drillFrames = normalizeDrillSnapshot(drillPlans, options.initialDrills ?? {});
      state = deriveInto(freshBaseState());
      for (const watcher of watchers) lastSeen.set(watcher.key, readPath(state, watcher.path));
      emit();
    },
    restoreDrills: (snapshot: DrillSnapshot) => {
      if (!hasDrills) return;
      const next = normalizeDrillSnapshot(drillPlans, snapshot);
      if (framesKey(next) === framesKey(drillFrames)) return;
      drillFrames = next;
      state = deriveInto(state);
      emit();
    },
    getDrills: () => urlDrillSnapshot(drillPlans, drillFrames),
    getLog: () => [...log],
  };
}
