/**
 * server 认证态（浏览器侧）：把「401」与「业务失败」分开。
 *
 * 为什么需要它：前端连的是 `serve`，token 过期/缺失时数据代理与命令都会 401。
 * 没有这层时，页面只表现为「空表 / 点了没反应」，用户不知道是该去登录还是数据真没有。
 *
 * 纪律：
 *  - 只记「需要登录」这一个状态，不缓存 token、不碰凭据；
 *  - 任何一次成功响应都清掉它（避免过期状态粘住）；
 *  - 由 `proxyProvider`（数据读）与 `server/command.ts`（命令写）共同上报，单一状态源。
 */
import { useSyncExternalStore } from "react";

export interface ServerAuthState {
  /** true = 至少有一个请求被告知「需要登录」 */
  unauthorized: boolean;
  /** 给用户看的原因（不包含服务端原文之外的敏感信息） */
  message: string;
}

const DEFAULT_MESSAGE = "未登录或登录已过期：数据与命令需要先登录 modu server。";

let state: ServerAuthState = { unauthorized: false, message: DEFAULT_MESSAGE };
const listeners = new Set<() => void>();

function emit(next: ServerAuthState): void {
  if (next.unauthorized === state.unauthorized && next.message === state.message) return;
  state = next;
  for (const listener of listeners) listener();
}

/** 收到 401 时调用（幂等） */
export function markServerUnauthorized(message = DEFAULT_MESSAGE): void {
  emit({ unauthorized: true, message });
}

/** 任一请求成功时调用（幂等） */
export function clearServerUnauthorized(): void {
  emit({ unauthorized: false, message: DEFAULT_MESSAGE });
}

export function getServerAuthState(): ServerAuthState {
  return state;
}

export function subscribeServerAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React 消费点（外壳横幅用） */
export function useServerAuth(): ServerAuthState {
  return useSyncExternalStore(subscribeServerAuth, getServerAuthState, getServerAuthState);
}
