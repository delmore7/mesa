/**
 * 工作区 Port 的浏览器实现：File System Access API（Chromium）。
 *
 * 能力边界（诚实声明）：
 *  - 只能读写**用户显式选择**的目录；句柄持久化在 IndexedDB（可跨会话恢复）
 *  - 不能起进程、不能 watch —— 那些是本地伴生 hub（L2）的事，port 契约不变
 *  - Firefox / Safari 无 FSA：`supportsWorkspace()` 为 false，studio 页给出明确提示
 *
 * 安全：本文件只碰用户选中的项目目录；**不触任何数据源**（铁律 1/2 不受影响）。
 */
import { clearHandle, getHandle, setCurrentProjectId, upsertProject } from "./projects.ts";
import type {
  ProjectSkeleton,
  WorkspaceEntry,
  WorkspacePort,
  WorkspaceProject,
} from "./types.ts";

/** 单目录下的最大枚举条目，避免超大目录卡死 UI */
const MAX_ENTRIES = 500;
/** `.modu/` 树的最大深度 */
const MAX_DEPTH = 4;

type DirHandle = FileSystemDirectoryHandle;
type Handle = DirHandleCompat;

/**
 * FSA 的最小结构类型（不依赖全局声明）。
 *
 * 项目 tsconfig 的 lib.dom 版本缺 `showDirectoryPicker` / `entries()` /
 * `queryPermission` / `requestPermission`；这里用结构类型局部补齐，不用 `any` 糊。
 */
/**
 * 用 `Omit` 而不是 `extends`：新版 lib.dom 的 `FileSystemDirectoryHandle.entries()`
 * 返回类型带了 `[Symbol.asyncDispose]`，与这里的结构类型不兼容，`extends` 会报 TS2430。
 * 这里只换掉 `entries` 这一个成员，其余（含异步释放符号）原样保留。
 */
type DirHandleCompat = Omit<DirHandle, "entries"> & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  queryPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
  requestPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
};

interface WindowWithFsa extends Window {
  showDirectoryPicker(options?: {
    id?: string;
    mode?: "read" | "readwrite";
  }): Promise<DirHandleCompat>;
}

function fsaWindow(): WindowWithFsa | undefined {
  const candidate = typeof window === "undefined" ? undefined : (window as unknown as WindowWithFsa);
  return candidate && typeof candidate.showDirectoryPicker === "function" ? candidate : undefined;
}

async function getDir(
  root: Handle,
  segments: string[],
  create = false,
): Promise<Handle | undefined> {
  let current = root;
  for (const segment of segments) {
    try {
      current = (await current.getDirectoryHandle(segment, { create })) as Handle;
    } catch {
      return undefined;
    }
  }
  return current;
}

async function walk(
  dir: Handle,
  prefix: string,
  depth: number,
): Promise<WorkspaceEntry[]> {
  if (depth > MAX_DEPTH) return [];
  const out: WorkspaceEntry[] = [];
  let count = 0;
  for await (const [name, handle] of dir.entries()) {
    if (count >= MAX_ENTRIES) break;
    count += 1;
    const path = `${prefix}/${name}`;
    if (handle.kind === "directory") {
      out.push({
        name,
        path,
        isDirectory: true,
        children: await walk(handle as Handle, path, depth + 1),
      });
    } else {
      out.push({ name, path, isDirectory: false });
    }
  }
  out.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-Hans-CN");
  });
  return out;
}

async function writeOne(
  root: Handle,
  path: string,
  content: string,
): Promise<void> {
  const segments = path.split("/").filter(Boolean);
  const fileName = segments.pop();
  if (!fileName) return;
  const parent = await getDir(root, segments, true);
  if (!parent) throw new Error(`无法创建目录：${segments.join("/")}`);
  const fileHandle = await parent.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

async function readOne(root: Handle, path: string): Promise<string | undefined> {
  const segments = path.split("/").filter(Boolean);
  const fileName = segments.pop();
  if (!fileName) return undefined;
  try {
    const parent = await getDir(root, segments);
    if (!parent) return undefined;
    const fileHandle = await parent.getFileHandle(fileName);
    return await (await fileHandle.getFile()).text();
  } catch {
    return undefined;
  }
}

/** 存句柄（按项目 id 分开存，避免坏句柄毁掉整份清单） */
async function saveHandleFor(projectId: string, handle: Handle): Promise<void> {
  const { saveHandle } = await import("./projects.ts");
  await saveHandle(projectId, handle);
}

/** 已连接的句柄缓存（按项目 id），供页面读取复用 */
const handles = new Map<string, Handle>();

function remember(handle: Handle, id: string): WorkspaceProject {
  handles.set(id, handle);
  return { id, rootName: handle.name, handle };
}

/** 从目录里读 project.json 拿项目 id（= appId）；不存在则返回 undefined */
async function readManifestId(handle: Handle): Promise<{ id: string; title: string } | undefined> {
  const text = await readOne(handle, ".modu/project.json");
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { id?: unknown; title?: unknown };
    if (typeof parsed.id !== "string" || !parsed.id.trim()) return undefined;
    return { id: parsed.id.trim(), title: typeof parsed.title === "string" ? parsed.title : parsed.id.trim() };
  } catch {
    return undefined;
  }
}

export function createFsaWorkspacePort(): WorkspacePort {
  return {
    async connect(): Promise<WorkspaceProject | null> {
      const picker = fsaWindow();
      if (!picker) return null;
      const handle = await picker.showDirectoryPicker({ mode: "readwrite" });
      const manifest = await readManifestId(handle);
      if (!manifest) {
        throw new Error("该目录不是 modu 项目（缺少 .modu/project.json）—— 请用「创建工程」或选对目录");
      }
      await upsertProject({ id: manifest.id, title: manifest.title, rootName: handle.name });
      await saveHandleFor(manifest.id, handle);
      await setCurrentProjectId(manifest.id);
      return remember(handle, manifest.id);
    },

    async create(skeleton: ProjectSkeleton): Promise<WorkspaceProject | null> {
      const picker = fsaWindow();
      if (!picker) return null;
      const handle = await picker.showDirectoryPicker({ mode: "readwrite" });
      for (const [path, content] of Object.entries(skeleton.files)) {
        await writeOne(handle, path, content);
      }
      const manifest = await readManifestId(handle);
      const id = manifest?.id ?? skeleton.projectId;
      await upsertProject({ id, title: manifest?.title ?? id, rootName: handle.name });
      await saveHandleFor(id, handle);
      await setCurrentProjectId(id);
      return remember(handle, id);
    },

    async open(projectId: string): Promise<WorkspaceProject | null> {
      const stored = await getHandle<Handle>(projectId);
      if (stored) {
        try {
          const permission = await (stored.queryPermission?.({ mode: "readwrite" }) ?? "prompt");
          if (permission === "granted") {
            await setCurrentProjectId(projectId);
            return remember(stored, projectId);
          }
        } catch {
          /* 句柄失效则回退到重新选择 */
        }
      }
      // 句柄丢失/失效：让用户重新选目录，再用 project.json 校验 id 是否一致
      const picker = fsaWindow();
      if (!picker) return null;
      const handle = await picker.showDirectoryPicker({ mode: "readwrite" });
      const manifest = await readManifestId(handle);
      if (!manifest) {
        throw new Error("该目录不是 modu 项目（缺少 .modu/project.json）");
      }
      if (manifest.id !== projectId) {
        throw new Error(`目录里的项目 id 是「${manifest.id}」，与要打开的项目「${projectId}」不一致`);
      }
      await upsertProject({ id: manifest.id, title: manifest.title, rootName: handle.name });
      await saveHandleFor(manifest.id, handle);
      await setCurrentProjectId(manifest.id);
      return remember(handle, manifest.id);
    },

    async restore(): Promise<WorkspaceProject | null> {
      const { getCurrentProjectId } = await import("./projects.ts");
      const projectId = await getCurrentProjectId();
      if (!projectId) return null;
      const stored = await getHandle<Handle>(projectId);
      if (!stored) return null;
      try {
        const permission = await (stored.queryPermission?.({ mode: "readwrite" }) ?? "prompt");
        if (permission !== "granted") {
          // 不主动弹窗（页面加载时弹权限询问会被浏览器拦截）；由用户点「重新连接」
          return null;
        }
        return remember(stored, projectId);
      } catch {
        return null;
      }
    },

    disconnect(project: WorkspaceProject): void {
      handles.delete(project.id);
      // 只解除当前连接，不清句柄（下次「打开项目」还能直接用）
      void setCurrentProjectId(undefined);
      void clearHandle(project.id);
    },

    async listModu(project: WorkspaceProject): Promise<WorkspaceEntry[]> {
      const root = handles.get(project.id) ?? (project.handle as Handle);
      const modu = await getDir(root, [".modu"]);
      if (!modu) return [];
      return walk(modu, ".modu", 0);
    },

    async readFile(project, path) {
      const root = handles.get(project.id) ?? (project.handle as Handle);
      return readOne(root, path);
    },

    async writeFile(project, path, content) {
      const root = handles.get(project.id) ?? (project.handle as Handle);
      await writeOne(root, path, content);
    },
  };
}

/** 页面上的「重新授权」入口：对已存句柄主动请求权限（必须由用户手势触发） */
export async function requestStoredPermission(projectId: string): Promise<WorkspaceProject | null> {
  const stored = await getHandle<Handle>(projectId);
  if (!stored) return null;
  try {
    const permission = await (stored.requestPermission?.({ mode: "readwrite" }) ?? "prompt");
    if (permission !== "granted") return null;
    await setCurrentProjectId(projectId);
    return remember(stored, projectId);
  } catch {
    return null;
  }
}
