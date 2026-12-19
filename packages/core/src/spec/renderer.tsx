/**
 * SpecRenderer：解释执行 PageSpec v2。
 *
 * 职责边界（与 docs/archive/lowcode-benchmarks.md 第八节一致）：
 *  - 渲染器只做四件事：**可见性判断、属性求值、插槽装配、事件转发**
 *  - 取数一律由 spec 的 action 完成（见 runtime.ts），物料不取数（refineBacked 白名单除外）
 *  - 未知物料/悬空引用不崩页面，渲染成可读的错误块（手册页里就是靠这个做"故意写错"的演示）
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Alert, App as AntApp, Button, Space, Spin, Typography } from "antd";
import { useDataProvider } from "@refinedev/core";
import { useQueryClient } from "@tanstack/react-query";

import { applyHref } from "../router/hashRouter.tsx";
import { ensureMbel, isKernelReady, kernelLoadError, kernelLoadPending, KernelNotReadyError, subscribeKernel } from "../mbel/bridge.ts";
import type { MbelFunctions } from "../mbel/functions.ts";
import { isPlatformIssue, readableErrorMessage } from "../errors/messages.ts";
import { modelStore } from "../models/store.ts";
import { modelOptimisticLockOf } from "../models/db.ts";
import { getImpl, getMaterial } from "./catalog.ts";
import { readPath, resolveProps, resolveValue, truthy } from "./expr.ts";
import { compileSignals } from "./signals.ts";
import { migrateSpec } from "./migrate.ts";
import {
  compileDrills,
  resolveDrillPlans,
  type DrillCatalog,
  type DrillPlans,
  type DrillSnapshot,
} from "./drill.ts";
import { getServerUrl, getToken } from "../server/config.ts";
import { appApiPrefix } from "../datasources/proxyProvider.ts";
import { createSpecRuntime, type CommandInvokeResult, type SpecRuntime } from "./runtime.ts";
import type { PrefsAdapter } from "./prefs.ts";
import type { PageSpecV2 } from "./types.ts";

export interface DrillUrlBridge {
  /** 首次创建 runtime 时的 URL 路径（只取一次） */
  initial?: DrillSnapshot;
  /** 当前 URL 路径（浏览器前进/后退时变化 → 回放到 runtime） */
  current?: DrillSnapshot;
  /** runtime 路径变化 → 宿主写 URL/history */
  onNavigate?: (snapshot: DrillSnapshot, intent: "enter" | "back" | "to") => void;
}

export interface SpecRendererProps {
  spec: PageSpecV2;
  /** 手册/调试：把运行时交出去（可看执行日志） */
  onRuntime?: (runtime: SpecRuntime) => void;
  /** 渲染在内容之后的附加区域（如调试面板） */
  footer?: ReactNode;
  /**
   * 选中元素回调（编辑器用：点预览里的元素 → 选中结构树对应节点）。
   * 返回 true 表示"已消费"，阻止冒泡到父元素。
   */
  onSelectElement?: (elementId: string, event: React.MouseEvent) => void | boolean;
  /** 当前选中的元素 id（编辑器用：给预览里的元素加高亮环） */
  selectedId?: string;
  /**
   * 元素拖动回调（v2.1 编辑器用：拖动预览里的元素重排）。
   * 传入后元素包一层 draggable（仅编辑态；workbench 不传，行为不变）。
   */
  onDragElement?: (elementId: string, event: React.DragEvent) => void;
  /**
   * 元素右键回调（v2.2 编辑器用：画布为中心的上下文菜单）。
   * 浏览器默认菜单的阻止由编辑器回调负责（event.preventDefault）。
   */
  onContextMenuElement?: (elementId: string, event: React.MouseEvent) => void;
  /**
   * 写门禁（v2.3）：写动作只在该回调放行的数据源上执行；不提供 = 全部拒绝（安全默认）。
   * workbench 不注入 → spec 里的写动作一律零网络快速失败。
   */
  isWritableDataSource?: (dataSourceName?: string) => boolean;
  /** 保存视图适配器（workbench 注入服务端；缺省 localStorage） */
  prefs?: PrefsAdapter;
  /**
   * 业务命令执行器（business-logic.md §3.4）：studio 注入 mock 内存执行器（演示/预览）；
   * workbench 服务端落地前不注入 → command.invoke 零副作用快速失败。
   */
  runCommand?: (command: string, input: Record<string, unknown>) => Promise<CommandInvokeResult>;
  /** 声明式审批发起器（approval G5）；未注入时 approval.submit 零副作用失败 */
  runApprovalSubmit?: (definition: string, resourceId: string, payload: Record<string, unknown>) => Promise<CommandInvokeResult>;
  /** 页面 notify(to) 的站内信投递器 */
  deliverNotification?: (input: { to: string; title: string; kind?: string }) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }>;
  shareRecord?: (input: { dataSource?: string; resource: string; recordId: string; expiresAt?: string }) => Promise<{ ok: boolean; token?: string; pageUrl?: string; error?: { code?: string; message?: string } }>;
  /**
   * 项目表达式函数集（.modu/logic/functions.json）。$expr 可调用其中函数；
   * 不提供 = 只认内置函数（与引入 UDF 之前一致）。
   */
  mbelFunctions?: MbelFunctions | null;
  /** 下钻路径的 URL/history 桥（由 SpecPageHost 注入；预览不传 = 仅内存） */
  drillUrl?: DrillUrlBridge;
}

type CoreRendererProps = SpecRendererProps & { drillPlans?: DrillPlans };

function hasDrillSpecs(spec: PageSpecV2): boolean {
  return Boolean(spec.drills && Object.keys(spec.drills).length > 0);
}

export function SpecRenderer(props: SpecRendererProps): ReactNode {
  if (!hasDrillSpecs(props.spec)) return <SpecRendererCore {...props} />;
  return <DrillSpecLoader {...props} />;
}

/** 页面含 drills 时先取当前 actor 可见的指标目录（层级定义的单源在 MetricSpec） */
function DrillSpecLoader(props: SpecRendererProps): ReactNode {
  const specId = props.spec.id;
  const [state, setState] = useState<{ loading: boolean; catalog?: DrillCatalog; error?: string }>({ loading: true });
  useEffect(() => {
    const controller = new AbortController();
    setState({ loading: true });
    const server = getServerUrl().replace(/\/+$/, "");
    const token = getToken();
    void (async () => {
      try {
        const response = await fetch(`${server}${appApiPrefix()}/analytics/metrics`, {
          headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          signal: controller.signal,
        });
        const body = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
          metrics?: unknown;
          error?: { code?: string; message?: string };
        };
        if (!response.ok || body.ok === false) {
          throw Object.assign(new Error(body.error?.message ?? `HTTP ${response.status}`), { code: body.error?.code });
        }
        const catalog: DrillCatalog = {};
        for (const item of Array.isArray(body.metrics) ? body.metrics : []) {
          if (!item || typeof item !== "object") continue;
          const metric = item as { id?: unknown; hierarchies?: unknown };
          if (typeof metric.id !== "string" || !metric.hierarchies || typeof metric.hierarchies !== "object") continue;
          catalog[metric.id] = { hierarchies: metric.hierarchies as DrillCatalog[string]["hierarchies"] };
        }
        if (controller.signal.aborted) return;
        setState({ loading: false, catalog });
      } catch (error) {
        if (controller.signal.aborted) return;
        const failure = error as { code?: string; message?: string };
        setState({
          loading: false,
          error: `${failure.code ? `${failure.code}：` : ""}${failure.message ?? "指标目录加载失败"}`,
        });
      }
    })();
    return () => controller.abort();
  }, [specId]);

  const catalog = state.catalog;
  const resolved = useMemo(
    () => (catalog ? resolveDrillPlans(props.spec, catalog) : { plans: {}, errors: [] as string[] }),
    [props.spec, catalog],
  );
  if (state.loading) {
    return (
      <div style={{ padding: "12px 0", textAlign: "center" }}>
        <Spin size="small" />
        <Typography.Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
          下钻层级加载中…
        </Typography.Text>
      </div>
    );
  }
  if (state.error) {
    return <Alert type="error" showIcon message="下钻元数据加载失败" description={state.error} />;
  }
  if (resolved.errors.length > 0) {
    return (
      <Alert
        type="error"
        showIcon
        message="下钻配置有误"
        description={
          <ul style={{ margin: 0, paddingInlineStart: 18 }}>
            {resolved.errors.map((message) => (
              <li key={message}>
                <Typography.Text code style={{ fontSize: 12 }}>
                  {message}
                </Typography.Text>
              </li>
            ))}
          </ul>
        }
      />
    );
  }
  return <SpecRendererCore {...props} drillPlans={resolved.plans} />;
}

function SpecRendererCore({ spec, onRuntime, footer, onSelectElement, selectedId, onDragElement, onContextMenuElement, isWritableDataSource, runCommand, runApprovalSubmit, deliverNotification, shareRecord, mbelFunctions, prefs, drillPlans, drillUrl }: CoreRendererProps): ReactNode {
  // 编译命名信号：把 $signal 展开成 $state（/__signals/<name>），并灌 initial 值。
  // 幂等：重复编译结果不变。没有 signals 的页面原样返回。
  /*
   * 先编译信号，再跑已注册的 spec 迁移：初始 state 的历史写法 `{ "/x": 1 }` 必须规整成嵌套键
   * （否则 readPath("/x") 找不到初值——初值有意义的页面会静默丢状态，如切片器默认值）。
   */
  const withDrills = useMemo(() => compileDrills(spec, drillPlans), [spec, drillPlans]);
  const compiled = useMemo(() => migrateSpec(compileSignals(withDrills)).spec, [withDrills]);
  // MBEL 内核懒加载（business-logic.md §7）：含 $expr 的元素在就绪前渲染 loading 态；
  // 就绪后 isKernelReady 翻转 → 本组件重渲 → 表达式重算。**禁止**在 bootstrap 无条件预载
  // （会把 570KB wasm 压进所有页面首屏，而绝大多数页面不含表达式）。
  const kernelReady = useSyncExternalStore(subscribeKernel, isKernelReady, () => false);
  void kernelReady; // 订阅即目的：翻转时触发重渲染
  const hasExpr = useMemo(() => specContainsExpr(compiled), [compiled]);
  // refine 的 useDataProvider 返回"取 provider"的函数：spec 的 dataSource 字段由此路由到不同数据源
  const getDataProvider = useDataProvider();
  const pickProvider = useMemo(
    () => (name?: string) => {
      try {
        return getDataProvider(name);
      } catch {
        // 数据源不存在时退回默认，避免整页崩掉（runtime 会记录日志）
        return getDataProvider();
      }
    },
    [getDataProvider],
  );
  const queryClient = useQueryClient();
  const { message } = AntApp.useApp();

  const latest = useRef({ message });
  latest.current.message = message;
  const initialDrillsRef = useRef<DrillSnapshot | undefined>(undefined);
  if (initialDrillsRef.current === undefined) initialDrillsRef.current = drillUrl?.initial;
  const drillNavigateRef = useRef(drillUrl?.onNavigate);
  drillNavigateRef.current = drillUrl?.onNavigate;

  const runtime = useMemo(
    () =>
      createSpecRuntime({
        spec: compiled,
        getDataProvider: pickProvider,
        queryClient,
        onNotify: (type, text) => {
          const fn = latest.current.message[type] ?? latest.current.message.info;
          fn(text);
        },
        onNavigate: (to, external) => {
          if (external) window.open(to, "_blank");
          else applyHref(to.startsWith("#") ? to : `#${to}`);
        },
        onError: (error) => {
          // 反馈通道分界（business-logic.md §3.2.4）：业务层错误（命令业务拒绝、保存失败、
          // VERSION_CONFLICT 等）是用户动作的结果，上页面 toast，人话映射不变；
          // 平台/规格层问题（写门禁、$expr/spec 形状、装配缺失，runtime 已 platformIssue 打标）
          // 业务用户无行动能力，只进 console（实施人员排障面），不再往业务界面弹平台术语。
          if (isPlatformIssue(error)) {
            console.warn("[modu]", readableErrorMessage(error));
            return;
          }
          // 错误可能是 Error / 响应对象 / 任意值——一律转成可读文本（曾直接弹 [object Object]）；
          // 已知错误码（VERSION_CONFLICT 等）走单源人话映射（errors/messages.ts，P2 收口）。
          latest.current.message.error(readableErrorMessage(error));
        },
        isWritableDataSource,
        // 页面级乐观锁（v2.11 ⑤）：模型是否声明 optimisticLock —— runtime 保持零第三方依赖，
        // 模型读取由渲染层注入（modelStore 带 react，runtime 不能直接 import 它）。
        optimisticLockOf: (resource) => modelOptimisticLockOf(modelStore.list(), resource),
        runCommand,
        runApprovalSubmit,
        mbelFunctions,
        ...(drillPlans ? { drillPlans } : {}),
        ...(initialDrillsRef.current ? { initialDrills: initialDrillsRef.current } : {}),
        onDrillChange: (snapshot, intent) => {
          drillNavigateRef.current?.(snapshot, intent);
        },
        ...(prefs ? { prefs } : {}),
      }),
    [compiled, pickProvider, queryClient, isWritableDataSource, runCommand, runApprovalSubmit, deliverNotification, shareRecord, mbelFunctions, prefs, drillPlans],
  );

  // 状态快照：state 对象每次写入都会换新引用，正好作为 useSyncExternalStore 的快照
  const state = useSyncExternalStore(runtime.subscribe, runtime.getState, runtime.getState);

  // URL 前进/后退：宿主把当前 URL 路径传进来，回放到 runtime（runtime 会深比较，同值 no-op）
  const currentDrillsKey = drillUrl?.current ? JSON.stringify(drillUrl.current) : "";
  useEffect(() => {
    if (!drillUrl?.current) return;
    runtime.restoreDrills?.(drillUrl.current);
  }, [currentDrillsKey, runtime]);

  useEffect(() => {
    onRuntime?.(runtime);
  }, [runtime, onRuntime]);

  // mount：每个元素的 mount 只执行一次（按 spec.id + elementId 记忆）。
  // 页面含 $expr 时先等内核就绪再跑（mount 里可能就有表达式），失败不静默——
  // 错误会以错误块渲染（能力缺失不是 loading 态）。
  const mountedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    mountedRef.current = new Set();
  }, [compiled.id]);
  useEffect(() => {
    const mountCtx = { get: (path: string) => readPath(state, path), functions: mbelFunctions };
    const activeOf = (element: (typeof compiled.elements)[string]): boolean => {
      try {
        if (element.when !== undefined && !truthy(resolveValue(element.when, mountCtx))) return false;
        if (element.visible && !element.visible.every((item) => truthy(resolveValue(item, mountCtx)))) return false;
        return true;
      } catch {
        return false;
      }
    };
    for (const [elementId, element] of Object.entries(compiled.elements)) {
      if (!element.mount) continue;
      // 懒加载（v2.12）：mount 只在该元素条件成立（when/visible）时执行一次——
      // Tabs/抽屉内的内容未展开前不发请求；状态翻转后生效，不重复执行。
      if (!activeOf(element)) continue;
      const key = `${compiled.id}::${elementId}`;
      if (mountedRef.current.has(key)) continue;
      mountedRef.current.add(key);
      const run = (): void => {
        void runtime.run(element.mount);
      };
      if (hasExpr) void ensureMbel().then(run, (error: unknown) => {
        console.error("[modu/spec] 表达式内核加载失败，mount 未执行：", error);
      });
      else run();
    }
  }, [runtime, compiled, hasExpr, state]);

  const renderElement = (id: string, extraCtx?: Record<string, unknown>): ReactNode => {
    const element = compiled.elements[id];
    if (!element) {
      return (
        <Alert
          key={id}
          type="warning"
          showIcon
          message={`spec 引用了不存在的元素：${id}`}
        />
      );
    }

    const ctx = { get: (path: string) => readPath(state, path), functions: mbelFunctions, ...(extraCtx ?? {}) };
    // 表达式求值（when/visible/props）三态：正常 / 内核未就绪（loading）/ 求值错误（可读错误块）。
    // 错误必须让人看见——曾经的「未知算子静默恒真」正是缺了这一层（business-logic.md §3.2.0）。
    let hidden = false;
    let exprError: unknown;
    try {
      if (element.when !== undefined && !truthy(resolveValue(element.when, ctx))) hidden = true;
      if (!hidden && element.visible) {
        hidden = !element.visible.every((item) => truthy(resolveValue(item, ctx)));
      }
    } catch (error) {
      exprError = error;
    }
    if (exprError) return expressionBlock(id, element.type, exprError);
    if (hidden) return null;

    const contract = getMaterial(element.type);
    if (!contract) {
      return (
        <Alert
          key={id}
          type="warning"
          showIcon
          message={`未知物料：${element.type}`}
          description={<Typography.Text type="secondary">请在 catalog 里注册该物料，或改用已注册物料。</Typography.Text>}
        />
      );
    }

    // 契约必须在**运行时生效**：zod 解析带来默认值、类型收敛与运行时校验。
    // （曾经漏掉这一步 → 物料默认值全部失效，OrgTree 的 idField 变成 undefined）
    let resolvedProps: Record<string, unknown>;
    try {
      resolvedProps = resolveProps(element.props, ctx);
    } catch (error) {
      return expressionBlock(id, element.type, error);
    }
    const parsed = contract.props.safeParse(resolvedProps);
    const props = parsed.success ? (parsed.data as Record<string, unknown>) : resolvedProps;
    const propIssues = parsed.success
      ? []
      : parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);

    const Impl = getImpl(contract.name);
    if (!Impl) {
      return (
        <Alert
          key={id}
          type="warning"
          showIcon
          message={`物料 ${element.type} 尚未注册实现`}
          description={
            <Typography.Text type="secondary">
              契约已存在（可在 CLI 中校验），但渲染实现未加载 —— 检查是否 import 了对应 materials 模块。
            </Typography.Text>
          }
        />
      );
    }

    const isSelected = selectedId === id;
    const inner = (
      <Impl
        key={id}
        props={props}
        children={(element.children ?? []).map((childId) => renderElement(childId))}
        slots={Object.fromEntries(
          Object.entries(element.slots ?? {}).map(([name, ids]) => [name, ids.map((childId) => renderElement(childId))]),
        )}
        emit={(event, payload) => {
          void runtime.run(element.events?.[event], payload);
        }}
        renderSlot={(name, extra) => {
          const slotIds = element.slots?.[name] ?? [];
          return slotIds.map((slotId) => renderElement(slotId, extra));
        }}
        broadcast={(name, value) => {
          // 信号：写进 /__signals/<name>，其他组件通过 $signal 读（v2 组件通信）
          void runtime.run([{ kind: "state.set", path: `/__signals/${name}`, value }]);
        }}
        element={element}
        spec={compiled}
      />
    );

    const rendered = onSelectElement
      ? (
        <div
          key={id}
          data-spec-id={id}
          onClick={(event) => {
            onSelectElement(id, event);
            // 子元素已处理，不再冒泡到父元素的选中逻辑
            event.stopPropagation();
          }}
          draggable={Boolean(onDragElement) && id !== compiled.root}
          onDragStart={onDragElement ? (event) => onDragElement(id, event) : undefined}
          onContextMenu={
            onContextMenuElement
              ? (event) => {
                  onContextMenuElement(id, event);
                  // 最深元素优先：右键到子元素时不要让父元素的菜单覆盖
                  event.stopPropagation();
                }
              : undefined
          }
          style={{
            outline: isSelected ? "2px solid var(--modu-primary)" : undefined,
            outlineOffset: 1,
            borderRadius: 2,
            cursor: onDragElement && id !== compiled.root ? "grab" : undefined,
          }}
        >
          {inner}
        </div>
      )
      : inner;

    if (propIssues.length === 0) return rendered;
    return (
      <div key={id}>
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 8 }}
          message={`物料 ${element.type} 的属性未通过契约校验（已按原值渲染）`}
          description={
            <ul style={{ margin: 0, paddingInlineStart: 18 }}>
              {propIssues.slice(0, 6).map((issue) => (
                <li key={issue}>
                  <Typography.Text code style={{ fontSize: 12 }}>
                    {issue}
                  </Typography.Text>
                </li>
              ))}
            </ul>
          }
        />
        {rendered}
      </div>
    );
  };

  return (
    <>
      {compiled.elements[compiled.root]
        ? renderElement(compiled.root)
        : (
          <Alert type="error" showIcon message={`root 指向不存在的元素：${compiled.root}`} />
        )}
      {footer}
    </>
  );
}

/** spec 里是否出现 $expr（决定 mount 前是否等待 MBEL 内核懒加载） */
function specContainsExpr(value: unknown, depth = 0): boolean {
  if (depth > 12 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => specContainsExpr(item, depth + 1));
  for (const [key, item] of Object.entries(value)) {
    if (key === "$expr") return true;
    if (specContainsExpr(item, depth + 1)) return true;
  }
  return false;
}

/** 表达式求值三态中的后两态：内核加载中（loading）/ 求值失败（可读错误块，不崩整页） */
function expressionBlock(id: string, type: string, error: unknown): ReactNode {
  if (error instanceof KernelNotReadyError) {
    // 上一次加载已失败且当前不在重试中：显示错误块而不是无限转圈。
    // 失败通常是浏览器能力缺失（iOS Safari < 26.2 缺 JS String Builtins 是实拍案例），
    // 自动重试只会闪圈——把原因与升级建议亮出来，用户刷新页面可重试。
    const lastError = kernelLoadError();
    if (lastError && !kernelLoadPending()) {
      const message = lastError instanceof Error ? lastError.message : String(lastError);
      const hint = /JS String Builtins|编译失败/.test(message)
        ? "本内核需要 WebAssembly JS String Builtins：iOS 需 Safari 26.2 及以上（升级系统后重开此页），桌面请用新版 Chrome/Edge。"
        : "刷新页面可重试；若反复出现请检查网络与浏览器版本。";
      return (
        <Alert
          key={id}
          type="error"
          showIcon
          message="表达式内核加载失败"
          description={
            <div>
              <Typography.Paragraph style={{ marginBottom: 4 }}>{message}</Typography.Paragraph>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0, fontSize: 12 }}>
                {hint}
              </Typography.Paragraph>
            </div>
          }
        />
      );
    }
    // 触发懒加载；就绪后 renderer 的内核订阅翻转 → 整树重算
    void ensureMbel();
    return (
      <div key={id} style={{ padding: "12px 0", textAlign: "center" }}>
        <Spin size="small" />
        <Typography.Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
          表达式内核加载中…
        </Typography.Text>
      </div>
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    <Alert
      key={id}
      type="error"
      showIcon
      message={`表达式求值失败（物料 ${type}，元素 ${id}）`}
      description={
        <Typography.Text code style={{ fontSize: 12 }}>
          {message}
        </Typography.Text>
      }
    />
  );
}

/** 规格错误块：spec 结构非法时给人和 AI 看（手册里也用它展示"故意写错"） */
export function SpecErrors({ errors, warnings }: { errors: string[]; warnings: string[] }): ReactNode {
  // 提示（warnings）默认折叠：它们是开发期静态诊断，不该霸占业务页首屏；
  // 错误（errors）仍默认展开——spec 结构非法必须第一眼看见。
  const [warningsOpen, setWarningsOpen] = useState(false);
  if (errors.length === 0 && warnings.length === 0) return null;
  return (
    <Space direction="vertical" size={8} style={{ width: "100%" }}>
      {errors.length > 0 ? (
        <Alert
          type="error"
          showIcon
          message={`spec 有 ${errors.length} 处错误`}
          description={
            <ul style={{ margin: 0, paddingInlineStart: 18 }}>
              {errors.slice(0, 12).map((error) => (
                <li key={error}>
                  <Typography.Text code style={{ fontSize: 12 }}>
                    {error}
                  </Typography.Text>
                </li>
              ))}
            </ul>
          }
        />
      ) : null}
      {warnings.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          message={
            <span
              role="button"
              tabIndex={0}
              style={{ cursor: "pointer" }}
              onClick={() => setWarningsOpen((open) => !open)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") setWarningsOpen((open) => !open);
              }}
            >
              {warnings.length} 条提示 · {warningsOpen ? "收起" : "展开"}
            </span>
          }
          description={
            warningsOpen ? (
              <ul style={{ margin: 0, paddingInlineStart: 18 }}>
                {warnings.slice(0, 8).map((warning) => (
                  <li key={warning}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {warning}
                    </Typography.Text>
                  </li>
                ))}
              </ul>
            ) : undefined
          }
        />
      ) : null}
    </Space>
  );
}

/** 兜底按钮（spec 页不可用时的出口） */
export function SpecFallback(): ReactNode {
  return (
    <Space>
      <Button onClick={() => applyHref("#/pages")}>返回页面列表</Button>
    </Space>
  );
}
