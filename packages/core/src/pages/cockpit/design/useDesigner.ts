/**
 * 页面设计器的状态与草稿操作（不落盘）。
 *
 * 写路径只有一条：`submit()` → `POST /api/changes`（kind: page）。
 * 这里不调用任何写文件/写配置的接口，刷新即丢。
 *
 * B2（2026-11-05）新增「新建页面」模式（`pageId === CREATE_PAGE_ID`）：
 * 不 loadPageDetail，草稿 = 最小合法 spec（stack 根 + 契约默认 props）；页面 id 由用户输入，
 * 格式校验 + sidecar 查重（200=占用 / 404=可用），提交时 `beforeHash: null`、
 * target 由输入 id 组装。**不联动菜单**：menus.json 是整文件覆盖语义，挂菜单走
 * 既有 headless 通道（MCP menu_replace / 手改 + `modu check`）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isFailure, loadPageDetail, submitChange } from "../api.ts";
import { pageDiff } from "./page-diff.ts";
import { CREATE_PAGE_ID, pageIdProblem, pageTargetOf } from "./createMode.ts";
import type { CockpitCatalog, CockpitPageDetail, CockpitProposalConflict } from "../../../cockpit/types.ts";
import type { ChangeSet } from "../../../proposal/changeSet.ts";
import { catalogSchema, validateSpec } from "../../../spec/catalog.ts";
import { isPageSpecV2, type ElementSpec, type PageSpecV2 } from "../../../spec/types.ts";
// 注册纯物料契约（属性面板与校验都依赖它；不 import 渲染器/实现）
import "../../../spec/contracts/index.ts";
import "../../../pages/materials/refineContracts.ts";

export interface DesignerState {
  loading: boolean;
  error: string | null;
  detail: CockpitPageDetail | null;
  catalog: CockpitCatalog | null;
  draft: PageSpecV2 | null;
  baseline: PageSpecV2 | null;
  selectedId: string | null;
  dirty: boolean;
  errors: string[];
  warnings: string[];
  /** B2：新建页面模式（`#/design/+new`） */
  createMode: boolean;
  pageIdInput: string;
  /** B2：id 查重状态——提交前必须是 available */
  idStatus: "invalid" | "checking" | "available" | "taken" | "error";
  idMessage: string;
  setPageIdInput: (value: string) => void;
  select: (id: string) => void;
  setTop: (key: "title" | "description" | "group", value: unknown) => void;
  setProp: (key: string, value: unknown) => void;
  addChild: (type: string) => void;
  deleteSelected: () => void;
  moveSelected: (delta: -1 | 1) => void;
  reset: () => void;
  submit: (title?: string) => Promise<{ ok: true; id: string; conflicts: CockpitProposalConflict[] } | { ok: false; problems: string[] }>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function defaultPropsOf(catalog: CockpitCatalog | null, type: string): Record<string, unknown> {
  const material = catalog?.materials.find((item) => item.name === type);
  const schema = material?.props as
    | { properties?: Record<string, { default?: unknown }> }
    | undefined;
  const props: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema?.properties ?? {})) {
    if (field && typeof field === "object" && field.default !== undefined) props[key] = clone(field.default);
  }
  return props;
}

function labelOf(element: ElementSpec | undefined): string {
  const props = (element?.props ?? {}) as Record<string, unknown>;
  const label = props.title ?? props.text ?? props.label;
  return typeof label === "string" && label ? label : "";
}

export function useDesigner(pageId: string): DesignerState {
  const createMode = pageId === CREATE_PAGE_ID;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<CockpitPageDetail | null>(null);
  const [catalog, setCatalog] = useState<CockpitCatalog | null>(null);
  const [draft, setDraft] = useState<PageSpecV2 | null>(null);
  const [baseline, setBaseline] = useState<PageSpecV2 | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // B2 新建页面：id 输入与查重状态（格式校验同步、占用检查防抖走 sidecar）
  const [pageIdInput, setPageIdInputState] = useState("");
  const [idStatus, setIdStatus] = useState<DesignerState["idStatus"]>("invalid");
  const [idMessage, setIdMessage] = useState("先填页面 id（将作为 .modu/specs/<id>.json 的文件名）");
  const checkToken = useRef(0);

  const blankDraft = useCallback((cat: CockpitCatalog | null): PageSpecV2 => {
    const root: ElementSpec = { type: "Stack", props: defaultPropsOf(cat, "Stack") };
    return { version: 2, id: "", title: "新页面", root: "root", elements: { root } };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    if (createMode) {
      // catalog 是**契约**，不是项目数据：与 validateSpec 同源，由 cockpit 直接加载，
      // 不走服务端端点（server 的 CORE_SERVER_SAFE 白名单不允许引 zod/catalog）。
      const nextCatalog = catalogSchema() as CockpitCatalog;
      setCatalog(nextCatalog);
      setDraft(blankDraft(nextCatalog));
      setBaseline(null);
      setDetail(null);
      setSelectedId("root");
      setPageIdInputState("");
      setIdStatus("invalid");
      setIdMessage("先填页面 id（将作为 .modu/specs/<id>.json 的文件名）");
      setLoading(false);
      return;
    }
    void (async () => {
      const pageResult = await loadPageDetail(pageId);
      if (cancelled) return;
      if (isFailure(pageResult)) {
        setError(pageResult.problems.join("\n"));
        setLoading(false);
        return;
      }
      if (!isPageSpecV2(pageResult.detail.spec)) {
        setError(`页面 ${pageId} 不是 PageSpec v2，无法用设计器编辑`);
        setLoading(false);
        return;
      }
      const next = clone(pageResult.detail.spec) as PageSpecV2;
      setDetail(pageResult.detail);
      setCatalog(catalogSchema() as CockpitCatalog);
      setDraft(next);
      setBaseline(clone(next));
      setSelectedId(next.root);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [pageId, createMode]);

  // B2：id 输入 → 同步格式校验 + 防抖查重（`GET /api/cockpit/page/<id>`：200=占用、404=可用）。
  // 浏览器不算 hash 的纪律不适用于这里——查重只问「文件在不在」，不比对内容。
  useEffect(() => {
    if (!createMode) return;
    const problem = pageIdProblem(pageIdInput);
    if (problem) {
      setIdStatus("invalid");
      setIdMessage(problem);
      return;
    }
    setIdStatus("checking");
    setIdMessage("正在检查 id 是否被占用…");
    const token = ++checkToken.current;
    const timer = setTimeout(() => {
      void (async () => {
        const result = await loadPageDetail(pageIdInput);
        if (token !== checkToken.current) return;
        if (!isFailure(result)) {
          setIdStatus("taken");
          setIdMessage(`页面 id「${pageIdInput}」已存在（${result.detail.target}），换一个`);
          return;
        }
        if (result.kind === "offline") {
          setIdStatus("error");
          setIdMessage("sidecar 连不上，查不了重；提交前先启动 `modu cockpit`");
          return;
        }
        if (result.status === 404) {
          setIdStatus("available");
          setIdMessage(`「${pageIdInput}」可用，提交后落到 ${pageTargetOf(pageIdInput)}`);
          return;
        }
        setIdStatus("error");
        setIdMessage(result.problems.join("；"));
      })();
    }, 300);
    return () => clearTimeout(timer);
  }, [createMode, pageIdInput]);

  // B2：新建模式的 id 输入同时写进草稿（spec.id），预览走 `+draft` 通配，不受 id 变化影响。
  const dirty = useMemo(
    () => (createMode ? Boolean(draft) : Boolean(draft && baseline && JSON.stringify(draft) !== JSON.stringify(baseline))),
    [createMode, draft, baseline],
  );
  const validation = useMemo(() => (draft ? validateSpec(draft) : { errors: [], warnings: [] }), [draft]);

  const update = useCallback((mutate: (next: PageSpecV2) => void) => {
    setDraft((current) => {
      if (!current) return current;
      const next = clone(current);
      mutate(next);
      return next;
    });
  }, []);

  const select = useCallback((id: string) => setSelectedId(id), []);

  // B2：新建模式的 id 输入同时写进草稿（spec.id）；预览走 `+draft` 通配，不受 id 变化影响。
  const setPageIdInput = useCallback(
    (value: string) => {
      setPageIdInputState(value);
      update((next) => {
        next.id = value;
      });
    },
    [update],
  );

  const setTop = useCallback(
    (key: "title" | "description" | "group", value: unknown) => {
      update((next) => {
        if (value === undefined || value === "") delete (next as unknown as Record<string, unknown>)[key];
        else (next as unknown as Record<string, unknown>)[key] = value;
      });
    },
    [update],
  );

  const setProp = useCallback(
    (key: string, value: unknown) => {
      if (!selectedId) return;
      update((next) => {
        const element = next.elements[selectedId];
        if (!element) return;
        const props = { ...(element.props ?? {}) };
        if (value === undefined) delete props[key];
        else props[key] = value;
        element.props = props;
      });
    },
    [selectedId, update],
  );

  const addChild = useCallback(
    (type: string) => {
      if (!draft) return;
      const parentId = selectedId && draft.elements[selectedId] ? selectedId : draft.root;
      const parent = draft.elements[parentId];
      const parentMaterial = catalog?.materials.find((item) => item.name === parent?.type);
      // 没有默认插槽的物料不能塞子元素（结构树仍可选中，但物料面板要给出可读的禁用理由）。
      if (parentMaterial && !(parentMaterial.slots ?? []).some((slot) => slot.name === "default")) return;
      const id = `el_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      update((next) => {
        next.elements[id] = { type, props: defaultPropsOf(catalog, type) };
        const parent = next.elements[parentId];
        if (!parent) return;
        parent.children = [...(parent.children ?? []), id];
      });
      setSelectedId(id);
    },
    [catalog, draft, selectedId, update],
  );

  const deleteSelected = useCallback(() => {
    if (!draft || !selectedId || selectedId === draft.root) return;
    update((next) => {
      delete next.elements[selectedId];
      for (const element of Object.values(next.elements)) {
        if (element.children) element.children = element.children.filter((child) => child !== selectedId);
        if (element.slots) {
          for (const key of Object.keys(element.slots)) {
            element.slots[key] = (element.slots[key] ?? []).filter((child) => child !== selectedId);
          }
        }
      }
    });
    setSelectedId(draft.root);
  }, [draft, selectedId, update]);

  const moveSelected = useCallback(
    (delta: -1 | 1) => {
      if (!draft || !selectedId) return;
      const parentId = Object.keys(draft.elements).find((id) => draft.elements[id]?.children?.includes(selectedId));
      if (!parentId) return;
      update((next) => {
        const children = next.elements[parentId]?.children;
        if (!children) return;
        const index = children.indexOf(selectedId);
        const target = index + delta;
        if (index < 0 || target < 0 || target >= children.length) return;
        [children[index], children[target]] = [children[target]!, children[index]!];
      });
    },
    [draft, selectedId, update],
  );

  const reset = useCallback(() => {
    if (createMode) {
      setDraft(blankDraft(catalog));
      setSelectedId("root");
      setPageIdInputState("");
      setIdStatus("invalid");
      setIdMessage("先填页面 id（将作为 .modu/specs/<id>.json 的文件名）");
      return;
    }
    if (!baseline) return;
    setDraft(clone(baseline));
    setSelectedId(baseline.root);
  }, [createMode, catalog, blankDraft, baseline]);

  const submit = useCallback(
    async (title?: string): Promise<{ ok: true; id: string; conflicts: CockpitProposalConflict[] } | { ok: false; problems: string[] }> => {
      if (!draft) return { ok: false, problems: ["草稿还没就绪"] };
      if (!dirty) return { ok: false, problems: ["没有改动"] };
      const problems: string[] = [];
      // B2 新建页面：id 格式与占用是提交的前置门；编辑模式沿用加载时的 target/beforeHash。
      let target = detail?.target ?? "";
      let beforeHash: string | null = detail?.hash ?? null;
      let diff = "";
      if (createMode) {
        const formatProblem = pageIdProblem(pageIdInput);
        if (formatProblem) {
          problems.push(formatProblem);
        } else if (idStatus !== "available") {
          problems.push(idStatus === "checking" ? "正在检查页面 id 是否占用，稍候再提交" : idMessage);
        }
        target = pageIdInput ? pageTargetOf(pageIdInput) : "";
        beforeHash = null;
        diff = [
          `新建页面：${pageIdInput || "(未填 id)"}`,
          `标题：${draft.title || "(无)"}`,
          `根物料：${draft.elements[draft.root]?.type ?? "?"}`,
          `元素数：${Object.keys(draft.elements).length}`,
        ].join("\n");
      } else {
        if (!baseline || !detail) return { ok: false, problems: ["页面还没加载完"] };
        diff = pageDiff(baseline, draft);
      }
      if (problems.length > 0) return { ok: false, problems };
      if (validation.errors.length > 0) return { ok: false, problems: validation.errors };
      const stamped = new Date();
      const id = `cs-${stamped.toISOString().slice(0, 10).replace(/-/g, "")}-page-${stamped
        .toISOString()
        .slice(11, 19)
        .replace(/:/g, "")}-${Math.random().toString(36).slice(2, 6)}`;
      const changeSet: ChangeSet = {
        version: 1,
        id,
        title: title?.trim() || (createMode
          ? `新建页面：${draft.title || "(未命名)"}（${pageIdInput}）`
          : `页面设计：${draft.title}${labelOf(draft.elements[selectedId ?? ""] ) ? ` · ${labelOf(draft.elements[selectedId ?? ""])}` : ""}`),
        author: { kind: "human", id: "cockpit-local" },
        createdAt: stamped.toISOString(),
        status: "submitted",
        items: [
          {
            kind: "page",
            target,
            beforeHash,
            after: draft,
            diff,
          },
        ],
      };
      const result = await submitChange(changeSet);
      if (isFailure(result)) return { ok: false, problems: result.problems };
      // 提交成功也带撞车信息：同一页/同一菜单文件上有别的未应用提案时，
      // 两份的基线不可能同时成立——先说清，别等 CLI 应用时撞 beforeHash 409。
      return { ok: true, id, conflicts: result.conflicts };
    },
    [createMode, pageIdInput, idStatus, idMessage, baseline, detail, dirty, draft, selectedId, validation.errors],
  );

  return {
    loading,
    error,
    detail,
    catalog,
    draft,
    baseline,
    selectedId,
    dirty,
    errors: validation.errors,
    warnings: validation.warnings,
    createMode,
    pageIdInput,
    idStatus,
    idMessage,
    setPageIdInput,
    select,
    setTop,
    setProp,
    addChild,
    deleteSelected,
    moveSelected,
    reset,
    submit,
  };
}
