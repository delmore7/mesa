/**
 * 当前应用解析与订阅。
 *
 * 解析优先级：
 *   1. URL 查询串 `?app=<id>`（宿主/运维可显式指定，且不受 hash 路由改写影响）
 *   2. 构建期 `VITE_APP_ID`（独立部署：一个镜像=一个应用，固定不可切换）
 *   3. sessionStorage（同源承载多应用时的会话记忆）
 *   4. 默认应用
 *
 * 切换应用通过整页跳转完成（`?app=` + reload）—— 应用之间本来就是独立的，
 * 这样能确保数据目录、低码配置、权限策略全部重新初始化，不留上一棵树的残留。
 */
import { useSyncExternalStore } from "react";

import { dataSourceStore } from "../datasources/store.ts";
import { APPS, DEFAULT_APP_ID, findApp } from "./manifests.ts";
import type { AppManifest, BuiltinFeature } from "./types.ts";

const SESSION_KEY = "oct-modu:app";

function envValue(key: string): string | undefined {
  const env =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env ??
    (typeof process !== "undefined" ? (process.env as Record<string, string | undefined>) : {});
  return env[key];
}

function readQueryApp(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const value = new URLSearchParams(window.location.search).get("app");
  return value ?? undefined;
}

function readSessionApp(): string | undefined {
  try {
    return window.sessionStorage.getItem(SESSION_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeSessionApp(id: string): void {
  try {
    window.sessionStorage.setItem(SESSION_KEY, id);
  } catch {
    /* 忽略 */
  }
}

/** 构建期固定（独立部署模式）时为 non-null —— 此时不允许切换应用 */
export const pinnedAppId: string | undefined = envValue("VITE_APP_ID") || undefined;

function resolveApp(): AppManifest {
  const fromQuery = findApp(readQueryApp());
  const fromEnv = findApp(pinnedAppId);
  const fromSession = findApp(readSessionApp());
  const app =
    (pinnedAppId ? fromEnv : (fromQuery ?? fromSession)) ?? findApp(DEFAULT_APP_ID) ?? APPS[0]!;
  if (typeof window !== "undefined") writeSessionApp(app.id);
  return app;
}

// 应用在进程生命周期内固定（切换应用 = 整页跳转），因此快照恒等、无需通知。
// 但**项目模式**下 manifest 来自项目文件（异步），所以这里允许在 bootstrap 里覆盖一次。
let currentApp: AppManifest = resolveApp();

/**
 * 用项目文件里的 manifest 覆盖当前应用（仅 bootstrap 调用，且必须早于 React 渲染）。
 *
 * 见 docs/requirements/studio-scope.md §2「实现前置：AppManifest 文件化」：
 * 现状是模块加载期就固定静态 APPS，项目模型要求启动期可注入。
 */
export function setAppForProject(manifest: AppManifest): void {
  currentApp = manifest;
}

export function getApp(): AppManifest {
  return currentApp;
}

export function listApps(): AppManifest[] {
  return APPS;
}

export function canSwitchApp(): boolean {
  return !pinnedAppId && APPS.length > 1;
}

export function useApp(): AppManifest {
  return useSyncExternalStore(
    () => () => undefined,
    () => currentApp,
    () => currentApp,
  );
}

/** 切换应用：整页跳转，保证上一棵树的状态不残留 */
export function switchApp(id: string): void {
  const target = findApp(id);
  if (!target || target.id === currentApp.id || pinnedAppId) return;
  writeSessionApp(target.id);
  const url = new URL(window.location.href);
  url.searchParams.set("app", target.id);
  url.hash = target.defaultRoute;
  window.location.href = url.toString();
}

export function isFeatureEnabled(app: AppManifest, feature: BuiltinFeature): boolean {
  return app.features.includes(feature);
}

/**
 * 资源是否属于当前应用场景（多应用隔离的关键：菜单、路由、refine resources 都以此为准）。
 *
 * 三层规则（顺序即优先级）：
 *  1. **数据源开放**：带前缀的资源（`crm:posts` / `biz:ia_csc.region_org`）先看该数据源的 `exposeToApps`
 *     （省略 = 对所有应用开放）；未开放则直接排除。
 *  2. **无 schema 的资源**（REST 手工声明的 `crm:posts`）：开放即视为在范围内 ——
 *     因为 manifest 的正则是按 `schema.table` 写的，无从匹配。
 *  3. **有 schema 的资源**：再按应用 manifest 的 include/exclude 正则匹配
 *     （带前缀与裸 `schema.table` 两种写法都试）—— 换数据源不改变业务范围语义。
 */
export function isResourceInScope(app: AppManifest, resource: string): boolean {
  const colon = resource.indexOf(":");
  const dataSourceId = colon > 0 ? resource.slice(0, colon) : undefined;
  const body = colon > 0 ? resource.slice(colon + 1) : resource;

  if (dataSourceId) {
    const descriptor = dataSourceStore.get(dataSourceId);
    const exposed =
      !descriptor || !descriptor.exposeToApps || descriptor.exposeToApps.includes(app.id);
    if (!exposed) return false;
    // REST 这类没有 schema 的资源：数据源级开放即为范围判定
    if (!body.includes(".")) return true;
  }

  const forms = [resource, body];
  const include = forms.some((form) =>
    app.resources.include.some((pattern) => new RegExp(pattern).test(form)),
  );
  if (!include) return false;
  const excluded = forms.some((form) =>
    (app.resources.exclude ?? []).some((pattern) => new RegExp(pattern).test(form)),
  );
  return !excluded;
}
