/**
 * workbench 侧：从本地 hub 只读拉取项目配置（AGENTS.md 窄例外 4）。
 *
 * 触发条件：URL 带 `?project=<id>`（hub serve 的地址会带上它）。
 * 行为：启动期**一次性** GET `/__modu/config`，把结果进内存只读配置源；
 *       不做 watch、不做写、不碰数据源凭据。
 *       iam：授权数据（users/roles/orgs/权限策略，无凭据）走 hub 快照；
 *       口令摘要与会话仍在浏览器本地键（studio-scope.md §1b 凭据模型）。
 *
 * 为什么需要它：workbench 产物是固定的壳，项目数据在 `.modu/` 里；
 * 业务用户打开 `http://127.0.0.1:3300/?project=demo` 就该看到这个项目的页面。
 */
import type { AppManifest } from "../apps/types.ts";
import type { ConfigName } from "./keys.ts";
import type { ConfigSource, ConfigSourceKind } from "./configSource.ts";
import type { IamAuthFile, IamCredentials } from "../iam/projectFile.ts";
import type { IamSession, IamState } from "../iam/model.ts";
import { mergeIamState, sanitizeIamAuth, splitIamState } from "../iam/projectFile.ts";

/** 项目配置快照（与 scripts/modu-hub.mjs 的 readConfig 对齐） */
export interface HubConfig {
  project?: Partial<AppManifest>;
  pages: unknown[];
  menus: unknown[];
  datasources: unknown[];
  resources: unknown[];
  /** 系统管理骨架声明（不含口令；运行时数据在浏览器 PGlite，不在这里） */
  system?: unknown;
  /** 项目模型 DSL 声明（.modu/models.json；表结构本体在项目 PGlite 的 modu_app schema） */
  models?: unknown[];
  /** 项目模型种子（.modu/seeds/*.json 聚合：{ "<table>": 行[] }；workbench 启动期表空时铺底） */
  seeds?: Record<string, unknown[]>;
  /** IAM 授权数据（`.modu/iam.json` 的内容；不含 passwordHash/session —— hub 侧也会再剥一次） */
  iam?: unknown;
  /** 主题（`.modu/theme.json` 的内容；theming.md —— 只读快照，workbench 不写配置） */
  theme?: unknown;
  /** 页面文案词典（`.modu/i18n.json`；会并入每页 spec.labels） */
  i18n?: Record<string, string>;
}

/** 当前 URL 是否要求「项目模式」，以及配置端点 */
export function hubEndpoint(): string | undefined {
  if (typeof window === "undefined") return undefined;
  return resolveConfigEndpoint({
    search: window.location.search,
    origin: `${window.location.protocol}//${window.location.host}`,
  });
}

/**
 * 纯函数：serve/hub 基址 → 只读配置端点（可单测，不读全局）。
 * 多应用实例：配置走显式应用前缀（与数据/命令同一套路由）。
 */
export function configEndpointForServer(baseUrl: string, appId?: string | null): string {
  const base = baseUrl.replace(/\/+$/, "");
  return appId ? `${base}/api/app/${encodeURIComponent(appId)}/__modu/config` : `${base}/__modu/config`;
}

/**
 * 纯函数：配置端点解析（可单测，不读全局）。
 *
 * 优先序：
 *   ① `?hub=`（显式配置源，最高）
 *   ② `?server=`（单参数模式：serve 也提供只读 /__modu/config，见 server-runtime.md §10.1）
 *   ③ `?project=`（同源 hub；旧行为）
 *   ④ 都没有 → 不是项目模式
 */
export function resolveConfigEndpoint(input: { search?: string; origin?: string } = {}): string | undefined {
  const params = new URLSearchParams((input.search ?? "").replace(/^\?/, ""));
  const explicit = params.get("hub");
  const server = params.get("server");
  const appId = params.get("app");
  if (explicit) return configEndpointForServer(explicit);
  if (server) return configEndpointForServer(server, appId);
  if (!params.has("project") || !input.origin) return undefined;
  return `${input.origin.replace(/\/+$/, "")}/__modu/config`;
}

/**
 * 发布模式：配置被内联进 index.html（`window.__MODU_RELEASE__`）。
 *
 * 为什么不放独立 config.json：单文件内联后，整个 dist/ 可直接丢到任意静态服务器
 * （含 file:// 与对象存储），不依赖 hub 起进程 —— 这是「发布」与「运行」的分界。
 */
export function releaseConfig(): HubConfig | undefined {
  if (typeof window === "undefined") return undefined;
  const injected = (window as unknown as { __MODU_RELEASE__?: HubConfig }).__MODU_RELEASE__;
  if (!injected || typeof injected !== "object") return undefined;
  return {
    project: injected.project,
    pages: Array.isArray(injected.pages) ? injected.pages : [],
    menus: Array.isArray(injected.menus) ? injected.menus : [],
    datasources: Array.isArray(injected.datasources) ? injected.datasources : [],
    resources: Array.isArray(injected.resources) ? injected.resources : [],
    models: Array.isArray(injected.models) ? injected.models : [],
    seeds: injected.seeds,
    system: injected.system,
    // 发布产物刻意不含 iam（studio-scope §1b：静态发布物流向不可控）；兼容旧字段读取
    iam: injected.iam,
    // 主题随快照内联（theming.md §8：发布产物带上项目外观）
    theme: injected.theme,
    i18n: injected.i18n,
  };
}

/**
 * 最近一次配置拉取的失败原因（2026-12-11 intake #3）。
 *
 * 为什么要有它：`fetchHubConfig` 过去把**所有**失败（非 2xx / 4s 超时 / 抛错）都吞成
 * `undefined`，调用方只 `console.warn` 一行 —— 用户看到的是「登录后空壳、菜单/页面全无、
 * 无任何报错」。失败原因必须能被首屏读到（`App.tsx` 的 banner 与 `__moduBootError` 同一出口），
 * 否则下一次同样的问题还要靠人开控制台猜。
 */
export interface HubConfigFailure {
  endpoint: string;
  /** HTTP 状态码；网络异常/超时为 undefined */
  status?: number;
  reason: string;
}

let lastFailure: HubConfigFailure | undefined;

/** 首屏可读的失败原因；成功或未尝试过项目模式时为 undefined */
export function hubConfigFailure(): HubConfigFailure | undefined {
  return lastFailure;
}

/**
 * 从 hub 拉配置。失败返回 undefined（调用方回退本地库，业务台仍可用）。
 */
export async function fetchHubConfig(endpoint: string): Promise<HubConfig | undefined> {
  try {
    const response = await fetch(endpoint, {
      method: "GET", // 只读，唯一允许的方法
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
    });
    if (!response.ok) {
      lastFailure = { endpoint, status: response.status, reason: `${response.status} ${response.statusText || "请求被拒绝"}` };
      return undefined;
    }
    const data = (await response.json()) as HubConfig;
    lastFailure = undefined;
    return {
      project: data.project,
      pages: Array.isArray(data.pages) ? data.pages : [],
      menus: Array.isArray(data.menus) ? data.menus : [],
      datasources: Array.isArray(data.datasources) ? data.datasources : [],
      resources: Array.isArray(data.resources) ? data.resources : [],
      models: Array.isArray(data.models) ? data.models : [],
      seeds: data.seeds,
      system: data.system,
      iam: data.iam,
      theme: data.theme,
      i18n: data.i18n,
    };
  } catch (error) {
    lastFailure = {
      endpoint,
      reason: error instanceof DOMException && error.name === "TimeoutError"
        ? "拉取超时（4s）"
        : error instanceof Error
          ? error.message
          : String(error),
    };
    return undefined;
  }
}

/** 项目配置里可以覆盖本地库的项（rbac/ai 不在其中：身份与运行态必须留本地） */
const FROM_HUB: ConfigName[] = ["pages", "menus", "datasources", "resources", "system", "iam", "models", "seeds", "theme"];

/** 项目模式下 IAM 的本机态键（与 workspaceSource.ts 对齐） */
const IAM_LOCAL_KEYS: { credentials: ConfigName; session: ConfigName } = {
  credentials: "iam-credentials",
  session: "iam-session",
};

/**
 * 只读配置源：读走 hub 快照，写一律忽略（workbench 从不改配置）。
 * 例外：iam 的口令摘要与会话（本机态）写入委托给 fallback 本地源 ——
 * workbench 登录后要能刷新保持会话、改密码要能落本机，但都不允许进项目文件。
 */
export class HubConfigSource implements ConfigSource {
  readonly kind: ConfigSourceKind = "hub";
  readonly appId: string;
  private cache = new Map<string, unknown>();
  private fallback?: ConfigSource;

  constructor(appId: string, config: HubConfig, fallback?: ConfigSource) {
    this.appId = appId;
    this.fallback = fallback;
    const labels = config.i18n && typeof config.i18n === "object" && !Array.isArray(config.i18n) ? config.i18n : {};
    const pages = config.pages.map((page) =>
      page && typeof page === "object" && !Array.isArray(page)
        ? { ...(page as Record<string, unknown>), labels: { ...labels, ...((page as Record<string, unknown>).labels as Record<string, string> | undefined) } }
        : page,
    );
    const map: Partial<Record<ConfigName, unknown>> = {
      pages,
      menus: config.menus,
      datasources: config.datasources,
      resources: config.resources,
      // 项目模型声明：只读快照（workbench 从不改配置）
      models: config.models,
      // 模型种子：workbench 启动期表空时铺底（models/runtime.ts 消费；studio 模式不用）
      seeds: config.seeds,
      // system 是对象（不是数组）：只在项目声明了才放，避免顶掉内置默认
      system: config.system,
      // iam 授权数据：防御性清洗（hub/手编载荷误带 passwordHash/session 也绝不入内存）
      iam: sanitizeHubIam(config.iam),
      // 主题：原样进快照（themeStore 的 parseThemeSpec 是唯一闸门，坏形状会被拒绝并回默认）
      theme: config.theme,
    };
    for (const name of FROM_HUB) {
      const value = map[name];
      if (value === undefined) continue;
      this.cache.set(this.keyOf(name), value);
    }
  }

  private keyOf(name: ConfigName): string {
    return `oct-modu:${this.appId}:${name}:v1`;
  }

  read<T>(name: ConfigName): T | undefined {
    if (name === "iam") return this.readIam() as T | undefined;
    if (!FROM_HUB.includes(name)) return undefined; // 交给调用方回退本地源
    const value = this.cache.get(this.keyOf(name));
    // 空数组视为「项目未声明」：返回 undefined，让 store 走自己的种子/本地兜底
    // （否则 datasources 空数组会顶掉内置 mock，导致 catalog 无表、页面表格空数据）
    if (Array.isArray(value) && value.length === 0) return undefined;
    if (value === undefined) return undefined;
    return value as T | undefined;
  }

  private readIam(): IamState | undefined {
    const auth = this.cache.get(this.keyOf("iam")) as IamAuthFile | undefined;
    if (!auth) return undefined; // 项目没带 iam.json → store 走本地种子（与既有行为一致）
    const credentials = this.fallback?.read<IamCredentials>(IAM_LOCAL_KEYS.credentials);
    const session = this.fallback?.read<IamSession>(IAM_LOCAL_KEYS.session);
    return mergeIamState(auth, credentials, session ?? undefined);
  }

  write(name: ConfigName, value: unknown): void {
    if (name === "iam") {
      // 授权数据只读；口令摘要与会话是本机态，落 fallback（不落任何文件）
      const { credentials, session } = splitIamState(value as IamState);
      this.fallback?.write(IAM_LOCAL_KEYS.credentials, credentials);
      this.fallback?.write(IAM_LOCAL_KEYS.session, session);
      return;
    }
    /* 其余只读：workbench 不写配置 */
  }

  remove(name: ConfigName): void {
    if (name === IAM_LOCAL_KEYS.credentials || name === IAM_LOCAL_KEYS.session) {
      this.fallback?.remove(name);
      return;
    }
    /* 只读 */
  }

  keys(): string[] {
    return [...this.cache.keys()];
  }
}

/** hub 载荷里的 iam 只认授权数据：形状非法 → undefined（交回种子）；混入凭据 → 剥掉 */
function sanitizeHubIam(raw: unknown): IamAuthFile | undefined {
  if (raw === undefined || raw === null) return undefined;
  const { auth, problem, stripped } = sanitizeIamAuth(raw);
  if (!auth) {
    console.warn(`[modu] hub/发布载荷里的 iam 形状不合法，已忽略（${problem ?? "未知"}）`);
    return undefined;
  }
  if (stripped) {
    console.warn(`[modu] hub/发布载荷里的 iam 混入凭据字段并已剥离（${stripped}）`);
  }
  return auth;
}
