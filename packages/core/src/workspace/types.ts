/**
 * 工作区 Port 契约（docs/requirements/studio-scope.md §2 / §7）。
 *
 * 把「项目 = 本地目录」抽象成可替换能力：
 *  - 当前实现：浏览器 File System Access API（Chromium，`fsa.ts`）
 *  - 将来：本地伴生 hub（L2）/ 桌面壳（L3）各自实现同一个 port，壳负责注入
 *
 * 为什么放在 core：它是**契约**，studio 页面只认 port，不认 FSA；
 * workbench 不出现工作区（surface 归属 studio）。
 */

/** `.modu/` 下的一个条目（树形） */
export interface WorkspaceEntry {
  /** 相对项目根的路径，如 `.modu/specs/home.json` */
  path: string;
  /** 文件名（不含路径） */
  name: string;
  isDirectory: boolean;
  children?: WorkspaceEntry[];
}

/** 一个已连接/新建的项目（句柄是不透明的，只有适配器认识） */
export interface WorkspaceProject {
  /** 项目 id（= appId，来自 .modu/project.json；创建时即确定） */
  id: string;
  /** 项目根目录名（浏览器里读不到绝对路径） */
  rootName: string;
  /** 适配器私有句柄（FSA 下是 FileSystemDirectoryHandle） */
  handle: unknown;
}

/** 项目注册表里的一条记录（可 JSON，句柄另存） */
export interface ProjectRecord {
  /** = appId */
  id: string;
  title: string;
  /** 目录名，仅用于展示 */
  rootName: string;
  createdAt: number;
  openedAt: number;
}

/** 项目运行状态（启停，P3 用；P1 先只做 stopped） */
export type ProjectRuntime = "stopped" | "starting" | "running" | "error";

/** 新建项目时要写入的文件清单：key = 相对项目根的路径 */
export interface ProjectSkeleton {
  /** 项目 id（= appId），用于注册表登记 */
  projectId: string;
  files: Record<string, string>;
}

export interface WorkspacePort {
  /** 连接一个**已有**项目（目录里应有 `.modu/project.json`） */
  connect(): Promise<WorkspaceProject | null>;
  /** **创建**项目：选一个空目录，按 modu-workbench 骨架写入工程文件 */
  create(skeleton: ProjectSkeleton): Promise<WorkspaceProject | null>;
  /** 按注册表记录重新打开（用户点击清单项）：优先复用句柄，必要时重新选择目录 */
  open(projectId: string): Promise<WorkspaceProject | null>;
  /** 恢复上次连接的项目（仅当权限仍是 granted；不弹权限询问） */
  restore(): Promise<WorkspaceProject | null>;
  /** 断开连接（不删任何文件） */
  disconnect(project: WorkspaceProject): void;
  /** 列出 `.modu/` 下的文件树 */
  listModu(project: WorkspaceProject): Promise<WorkspaceEntry[]>;
  /** 读文件（相对项目根） */
  readFile(project: WorkspaceProject, path: string): Promise<string | undefined>;
  /** 写文件（相对项目根，自动建目录） */
  writeFile(project: WorkspaceProject, path: string, content: string): Promise<void>;
}

/**
 * 浏览器全局的窄化读取。本文件会被 modu-server（tsconfig lib 无 DOM）编译进去，
 * 裸 `window` 标识符在服务端 tsc 下直接报 TS2304——运行时判空语义不变，类型上显式窄化。
 */
type BrowserWindow = { isSecureContext?: boolean; showDirectoryPicker?: unknown };

function browserWindow(): BrowserWindow | undefined {
  const scope = globalThis as { window?: BrowserWindow };
  return typeof scope.window === "undefined" ? undefined : scope.window;
}

/** 本机是否具备「连接/创建项目」的能力（FSA 只在 Chromium + 安全上下文有） */
export function supportsWorkspace(): boolean {
  const scope = browserWindow();
  return scope !== undefined && "showDirectoryPicker" in scope;
}

/**
 * 为什么工作区不可用 —— 精确到原因，而不是笼统说「不支持」。
 *
 * FSA 有两个硬前提，缺一个 API 就不存在：
 *  1. **Chromium 内核**（Chrome/Edge/Opera；Firefox/Safari 至今未实现）
 *  2. **安全上下文**（https 或 localhost/127.0.0.1）—— 用 `http://192.168.x.x:5173`
 *     这类内网 IP 访问时，浏览器虽是 Chrome，API 也不会挂到 window 上
 *
 * 区分两者很重要：第 2 种情况换成本机访问就能用，第 1 种只能换浏览器。
 */
export type WorkspaceUnsupportedReason =
  | "no-window"
  | "insecure-context"
  | "unsupported-browser"
  | "no-fsa";

export interface WorkspaceSupport {
  supported: boolean;
  reason?: WorkspaceUnsupportedReason;
  /** 人话解释 + 下一步怎么办 */
  message?: string;
  /** 当前是否安全上下文（localhost / https） */
  secureContext: boolean;
}

export function detectWorkspaceSupport(): WorkspaceSupport {
  const scope = browserWindow();
  if (scope === undefined) {
    return { supported: false, reason: "no-window", secureContext: false, message: "非浏览器环境" };
  }
  const secureContext = scope.isSecureContext === true;
  if ("showDirectoryPicker" in scope) {
    return { supported: true, secureContext };
  }
  if (!secureContext) {
    return {
      supported: false,
      reason: "insecure-context",
      secureContext,
      message:
        "当前页面不是安全上下文（需 https 或 localhost）。用内网 IP 访问时，浏览器会禁用目录访问 API —— 换成本机 localhost 打开同一份 studio 即可（页面下方已给出确切地址）。",
    };
  }
  const ua = navigator.userAgent;
  const isFirefox = /firefox/i.test(ua);
  const isSafari = /safari/i.test(ua) && !/chrome|chromium|edg\//i.test(ua);
  return {
    supported: false,
    reason: isFirefox || isSafari ? "unsupported-browser" : "no-fsa",
    secureContext,
    message: isFirefox
      ? "Firefox 尚未实现 File System Access API。改用 Chrome / Edge 打开即可；其余配置能力不受影响。"
      : isSafari
        ? "Safari 尚未实现 File System Access API。改用 Chrome / Edge 打开即可；其余配置能力不受影响。"
        : "当前浏览器未提供目录访问 API（可能是内嵌 WebView 或精简内核）。用 Chrome / Edge 直接打开即可。",
  };
}
