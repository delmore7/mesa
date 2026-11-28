/**
 * 微前端 / iframe 嵌入支持。
 *
 * 嵌入模式：URL 带 `?embed=1`（在 `#` 之前），渲染时去掉侧边栏与顶栏，只保留页面内容。
 * 宿主通信：postMessage 协议（子应用 <-> 宿主）。
 *  子 -> 父：oct-modu:ready / oct-modu:route-change / oct-modu:height / oct-modu:error
 *  父 -> 子：oct-modu:navigate（切换资源）/ oct-modu:readonly（强制只读）/ oct-modu:theme / oct-modu:env（注入运行时环境与 token）
 *
 * 说明：平台用 hash 路由，iframe 嵌入零构建改造、跨框架通用；如需 qiankun 原生挂载，
 * 以本页 URL 作为子应用地址即可（等价于 iframe）。
 */
import { useSyncExternalStore } from "react";

import { parseHash } from "../router/hashRouter.tsx";
import { bridgeTargetOrigin, embedBridgePolicy, isTrustedHost } from "./embedBridge.ts";

export interface EmbedState {
  /** 宿主强制只读 */
  forceReadOnly: boolean;
  /** 宿主指定主题（当前仅用于广播，不改变 antd 主题） */
  theme?: "light" | "dark";
  /** 是否处于嵌入模式 */
  embed: boolean;
}

function isTruthy(value: string | null | undefined): boolean {
  return value === "1" || value === "true" || value === "yes";
}

const EMBED_SESSION_KEY = "oct-modu:embed";

/**
 * 是否嵌入模式。
 *
 * 推荐写法（宿主侧）：`https://modu.example.com/?embed=1#/org`
 * —— `embed=1` 在 `#` 之前，因此页面内翻页/筛选都不会丢标记。
 *
 * 也兼容 `#/org?embed=1`；这种情况下标记会被写入 sessionStorage，
 * 避免列表页重写 hash 查询串后丢失嵌入模式。用 `?embed=0` 可显式关闭。
 */
/**
 * 当前文档是否运行在 frame 里。
 * 注意：同源 iframe 与父页面**共享 sessionStorage**，因此会话记忆只能对 frame 生效，
 * 否则 iframe 里的 embed 标记会泄漏到顶层页面（曾出现过这个 bug）。
 */
function inFrame(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    // 跨域访问 window.top 会抛错 —— 恰恰说明在 frame 里
    return true;
  }
}

export function isEmbedMode(): boolean {
  if (typeof window === "undefined") return false;

  const search = new URLSearchParams(window.location.search);
  const hash = window.location.hash;
  const queryIndex = hash.indexOf("?");
  const hashQuery =
    queryIndex >= 0 ? new URLSearchParams(hash.slice(queryIndex + 1)) : undefined;

  const explicitOn = isTruthy(search.get("embed")) || isTruthy(hashQuery?.get("embed"));
  if (explicitOn) {
    if (inFrame()) {
      try {
        window.sessionStorage.setItem(EMBED_SESSION_KEY, "1");
      } catch {
        /* 隐私模式忽略 */
      }
    }
    return true;
  }

  if (search.get("embed") === "0" || hashQuery?.get("embed") === "0") {
    try {
      window.sessionStorage.removeItem(EMBED_SESSION_KEY);
    } catch {
      /* 忽略 */
    }
    return false;
  }

  // 只有真的在 frame 里才继承会话记忆；顶层页面一律视为独立应用
  if (!inFrame()) {
    try {
      window.sessionStorage.removeItem(EMBED_SESSION_KEY);
    } catch {
      /* 忽略 */
    }
    return false;
  }

  try {
    return window.sessionStorage.getItem(EMBED_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 嵌入状态 store

let state: EmbedState = { forceReadOnly: false, embed: false };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export const embedStore = {
  init(): void {
    state = { ...state, embed: isEmbedMode() };
    emit();
  },
  setForceReadOnly(value: boolean): void {
    state = { ...state, forceReadOnly: value };
    emit();
  },
  setTheme(theme: "light" | "dark"): void {
    state = { ...state, theme };
    emit();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot(): EmbedState {
    return state;
  },
};

export function useEmbedState(): EmbedState {
  return useSyncExternalStore(embedStore.subscribe, embedStore.getSnapshot, embedStore.getSnapshot);
}

// ---------------------------------------------------------------- URL / 片段

export interface EmbedUrlOptions {
  /** 追加到 hash 之后的查询（如筛选 `f=...&sort=...`），不带 `?` */
  hashQuery?: string;
}

/** 生成可直接嵌入的页面 URL（`?embed=1` 在 `#` 之前，不影响页面自身筛选参数） */
export function buildEmbedUrl(resourcePath: string, options: EmbedUrlOptions = {}): string {
  if (typeof window === "undefined") return "";
  const clean = resourcePath.startsWith("/") ? resourcePath : `/${resourcePath}`;
  const base = `${window.location.origin}${window.location.pathname}`;
  const hashQuery = options.hashQuery ? `?${options.hashQuery}` : "";
  return `${base}?embed=1#${clean}${hashQuery}`;
}

/** 生成 iframe 代码片段 */
export function buildIframeSnippet(url: string, height = 720): string {
  return `<iframe\n  src="${url}"\n  title="Oct Modu"\n  style="width:100%;height:${height}px;border:0"\n  allow="clipboard-write"\n></iframe>`;
}

// ---------------------------------------------------------------- postMessage 桥
// 宿主来源策略与校验在 ./embedBridge.ts —— 单独成模块是因为这里的 react/hashRouter 依赖
// 让 Node 侧门禁载不动，而「未配置即禁用」（AGENTS.md 2.3 v2.11 ⑥，补强铁律 8）必须能被机器守住。

/**
 * 协议消息类型（单一事实源）。
 *
 * `docs/requirements/embedding.md` 的消息表与此对齐，`verify:shell` F 段逐个核发射/接收点位——
 * 此前那张表里 `oct-modu:error` 是「文档有、代码无」，正因为没有一份可对照的清单。
 */
export const EMBED_CHILD_TO_HOST = ["oct-modu:ready", "oct-modu:route-change", "oct-modu:height", "oct-modu:error"] as const;
export const EMBED_HOST_TO_CHILD = ["oct-modu:navigate", "oct-modu:readonly", "oct-modu:theme", "oct-modu:env"] as const;

function postToHost(payload: Record<string, unknown>): void {
  if (typeof window === "undefined") return;
  if (!embedBridgePolicy().enabled) return;
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(payload, bridgeTargetOrigin());
  }
}

/**
 * 嵌入模式下把内容高度上报给宿主，宿主可据此自适应 iframe 高度（避免出现双滚动条）。
 * 用 ResizeObserver + requestAnimationFrame 节流。
 */
function installAutoHeightReporter(): void {
  let frame = 0;
  const report = (): void => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const height = Math.max(
        document.body.scrollHeight,
        document.documentElement.scrollHeight,
        document.body.offsetHeight,
      );
      postToHost({ type: "oct-modu:height", height });
    });
  };

  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(report);
    observer.observe(document.body);
    observer.observe(document.documentElement);
  }
  window.addEventListener("load", report);
  window.addEventListener("hashchange", () => window.setTimeout(report, 60));
  report();
}

/**
 * 异常上报（`oct-modu:error`，嵌入协议八类消息里此前**只有文档没有实现**的那一类）。
 *
 * 为什么值得发：iframe 里出错时宿主看到的是一片空白，控制台又在另一个窗口里，
 * 现场排障只能靠猜。上报只走**已显式配置的宿主来源**（`postToHost` 内判桥策略，
 * 未配置即整条通道禁用，AGENTS 2.3 v2.11 ⑥），且只带错误摘要文本，不带业务行数据。
 */
function installErrorReporter(): void {
  const send = (error: string): void => postToHost({ type: "oct-modu:error", error });
  window.addEventListener("error", (event) => {
    send(String(event.message ?? event.error ?? "unknown error"));
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason: unknown = event.reason;
    const detail =
      typeof reason === "string" ? reason : String((reason as { message?: string } | undefined)?.message ?? "unhandled rejection");
    send(detail);
  });
}

// ---------------------------------------------------------------- 运行时环境注入（waitEnv）

let envArrived = false;
const envWaiters = new Set<() => void>();

/** 宿主注入 env（oct-modu:env 或同源直接写 __MODU_ENV__ 后调用） */
export function markEnvInjected(): void {
  envArrived = true;
  for (const resolve of envWaiters) resolve();
  envWaiters.clear();
}

/** 是否等待宿主注入 env 后再加载数据（iframe 首屏取数早于宿主 onLoad 注入的问题） */
export function shouldWaitForEnv(): boolean {
  try {
    return isEmbedMode() && new URLSearchParams(window.location.search).has("waitEnv");
  } catch {
    return false;
  }
}

/** 等待宿主 env（或超时兜底）。非 waitEnv 场景立即返回。 */
export function waitForEnv(timeoutMs = 3000): Promise<void> {
  if (!shouldWaitForEnv() || envArrived) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      envWaiters.delete(done);
      resolve();
    };
    envWaiters.add(done);
    setTimeout(done, timeoutMs);
  });
}

export function installPostMessageBridge(): void {
  if (typeof window === "undefined") return;
  embedStore.init();

  /*
   * 缺省禁用（v2.11 ⑥）：没配置宿主来源时**不注册 message 监听、不上报任何消息**。
   * 监听器本身就是攻击面（`oct-modu:env` 能把任意键值合并进 `window.__MODU_ENV__`，
   * 而凭据解析每请求都读它），所以「不收」必须在注册前决定，而不是在回调里 return。
   */
  if (!embedBridgePolicy().enabled) return;

  window.addEventListener("message", (event) => {
    if (!isTrustedHost(event.origin)) return;
    const data = event.data as { type?: string; [key: string]: unknown } | null;
    if (!data || typeof data.type !== "string") return;
    switch (data.type) {
      case "oct-modu:navigate": {
        const to = typeof data.to === "string" ? data.to : "/";
        const target = to.startsWith("#") ? to : `#${to.startsWith("/") ? to : `/${to}`}`;
        window.location.hash = target.slice(1);
        break;
      }
      case "oct-modu:readonly": {
        embedStore.setForceReadOnly(Boolean(data.value));
        break;
      }
      case "oct-modu:theme": {
        if (data.value === "light" || data.value === "dark") embedStore.setTheme(data.value);
        break;
      }
      case "oct-modu:env": {
        // 宿主向 iframe 注入运行时环境（典型用途：短期只读 token）。
        // 合并进 window.__MODU_ENV__，数据源凭据解析（resolveAuth）每请求都会读取，因此注入后立即生效、无需刷新。
        const env = data.env;
        if (env && typeof env === "object") {
          const w = window as unknown as { __MODU_ENV__?: Record<string, string> };
          w.__MODU_ENV__ = { ...(w.__MODU_ENV__ ?? {}), ...(env as Record<string, string>) };
        }
        markEnvInjected();
        break;
      }
      default:
        break;
    }
  });

  window.addEventListener("hashchange", () => {
    postToHost({ type: "oct-modu:route-change", path: parseHash().pathname });
  });

  postToHost({ type: "oct-modu:ready", path: parseHash().pathname });

  // 桥开启即挂异常上报（放在策略判定**之后**：未配置宿主来源时不收也不发）
  installErrorReporter();

  // 仅嵌入模式需要：把内容高度上报宿主，供 iframe 自适应
  if (embedStore.getSnapshot().embed) installAutoHeightReporter();
}