/**
 * 工作区状态（当前项目）。
 *
 * 与其它 store 一致的形态：内存同步读 + 订阅。真正的读写能力在 WorkspacePort（壳注入）。
 * 关键约束：**打开/断开项目都是整页跳转**（由 studio 页触发），这里不尝试热切换配置源，
 * 避免 IndexedDB 与项目文件两套源的内存残留（见 studio-scope.md §7.5）。
 */
import { useSyncExternalStore } from "react";

import { getWorkspacePort } from "./registry.ts";
import type { ProjectSkeleton, WorkspaceEntry, WorkspaceProject } from "./types.ts";

interface WorkspaceState {
  project: WorkspaceProject | null;
  /** 最近一次连接的失败原因（页面提示用） */
  error: string | null;
  busy: boolean;
  /**
   * 项目清单的版本号：登记/移除/接管后 +1。
   *
   * 为什么需要它：项目清单在 IndexedDB 里，与 store 的同步快照不是一回事。
   * 页面靠这个计数器感知「清单变了，去重读一次」——否则 CLI 接管/新建的项目
   * 要等下一次与项目无关的状态变化才会出现在列表里。
   */
  revision: number;
}

let state: WorkspaceState = { project: null, error: null, busy: false, revision: 0 };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<WorkspaceState>): void {
  state = { ...state, ...patch };
  emit();
}

export const workspaceStore = {
  getSnapshot: (): WorkspaceState => state,

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /** 连接已有项目 */
  async connect(): Promise<void> {
    const port = getWorkspacePort();
    if (!port) return setState({ error: "当前环境不支持目录访问（需要 Chromium 的 File System Access API）" });
    setState({ busy: true, error: null });
    try {
      const project = await port.connect();
      setState({ project, busy: false, revision: state.revision + 1 });
    } catch (error) {
      setState({ busy: false, error: describe(error) });
    }
  },

  /** 按 id 打开清单里的项目（句柄失效时会要求重新选目录） */
  async open(projectId: string): Promise<boolean> {
    const port = getWorkspacePort();
    if (!port) {
      setState({ error: "当前环境不支持目录访问（需要 Chromium 的 File System Access API）" });
      return false;
    }
    setState({ busy: true, error: null });
    try {
      const project = await port.open(projectId);
      if (!project) {
        setState({ busy: false, error: "已取消打开" });
        return false;
      }
      setState({ project, busy: false, revision: state.revision + 1 });
      // 切换项目需要整页重载，让 configSource 重新水合（§7.5 决策 4）
      return true;
    } catch (error) {
      setState({ busy: false, error: describe(error) });
      return false;
    }
  },

  /** 创建新项目（安装 modu-workbench 骨架） */
  async create(skeleton: ProjectSkeleton): Promise<boolean> {
    const port = getWorkspacePort();
    if (!port) {
      setState({ error: "当前环境不支持目录访问（需要 Chromium 的 File System Access API）" });
      return false;
    }
    setState({ busy: true, error: null });
    try {
      const project = await port.create(skeleton);
      if (!project) {
        setState({ busy: false });
        return false;
      }
      setState({ project, busy: false, revision: state.revision + 1 });
      return true;
    } catch (error) {
      setState({ busy: false, error: describe(error) });
      return false;
    }
  },

  /** 启动时尝试恢复上次的项目（仅在权限仍 granted 时成功） */
  async restore(): Promise<void> {
    const port = getWorkspacePort();
    if (!port || state.project) return;
    try {
      const project = await port.restore();
      if (project) setState({ project });
    } catch {
      /* 恢复失败不打扰用户，保持未连接态 */
    }
  },

  disconnect(): void {
    const port = getWorkspacePort();
    if (port && state.project) port.disconnect(state.project);
    setState({ project: null, error: null, revision: state.revision + 1 });
  },

  /** 让页面知道清单变了（移除/外部变更后调用） */
  bumpRevision(): void {
    setState({ revision: state.revision + 1 });
  },

  async listFiles(): Promise<WorkspaceEntry[]> {
    const port = getWorkspacePort();
    if (!port || !state.project) return [];
    try {
      return await port.listModu(state.project);
    } catch (error) {
      setState({ error: describe(error) });
      return [];
    }
  },

  async readFile(path: string): Promise<string | undefined> {
    const port = getWorkspacePort();
    if (!port || !state.project) return undefined;
    return port.readFile(state.project, path);
  },

  async writeFile(path: string, content: string): Promise<boolean> {
    const port = getWorkspacePort();
    if (!port || !state.project) return false;
    try {
      await port.writeFile(state.project, path, content);
      return true;
    } catch (error) {
      setState({ error: describe(error) });
      return false;
    }
  },
};

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "已取消选择目录";
    if (error.name === "NotFoundError") return "目录不存在或已被移动";
    return error.message;
  }
  return String(error);
}

export function useWorkspace(): WorkspaceState {
  return useSyncExternalStore(workspaceStore.subscribe, workspaceStore.getSnapshot, workspaceStore.getSnapshot);
}
