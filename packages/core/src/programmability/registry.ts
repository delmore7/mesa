/**
 * 可编程边界注册表（docs/requirements/project-model-and-programmability.md §3）。
 *
 * 三条命名口子，全部沿用「spec 只出现名字、feature 层注册、受控上下文」：
 *  - 路由   registerProjectRoute   → #/script/<name>（ProjectRouteHost 渲染）
 *  - 中间件 registerProjectMiddleware → 受控客户端请求管道（只观察、可拒绝、**无放行权**）
 *  - 脚本   registerProjectScript  → 命令插槽的 plugin 步骤（复用 SlotHandler 沙箱契约，零新运行时语义）
 *
 * 注册纪律：同名唯一（重复注册直接抛错——同一条业务逻辑只允许一个权威实现）。
 * 代码住址在项目 feature 层，不进 spec 文件树（与 Yao 的本质区别）。
 */
import type { ReactElement } from "react";

import { registerLogicPlugin, listLogicPlugins } from "../logic/command.ts";
import type { SlotHandler } from "../logic/types.ts";

// ---------------------------------------------------------------- 路由

/** 项目自定义页面组件：只拿路由参数，拿不到全局 store 之外的任何东西 */
export type ProjectRouteComponent = (props: { params: Record<string, string> }) => ReactElement;

const projectRoutes = new Map<string, ProjectRouteComponent>();

export function registerProjectRoute(name: string, component: ProjectRouteComponent): void {
  assertName(name);
  if (projectRoutes.has(name)) throw new Error(`项目路由重复注册：${name}`);
  projectRoutes.set(name, component);
}

export function getProjectRoute(name: string): ProjectRouteComponent | undefined {
  return projectRoutes.get(name);
}

export function listProjectRoutes(): string[] {
  return [...projectRoutes.keys()].sort();
}

// ---------------------------------------------------------------- 中间件

/** 请求上下文（只读视图：中间件不得改写请求） */
export interface RequestView {
  url: string;
  method: string;
  schema?: string;
}

export type ProjectMiddleware = (request: RequestView) => void | Promise<void>;

const projectMiddlewares = new Map<string, ProjectMiddleware>();

/**
 * 注册请求中间件。能力边界（铁律 2/3 优先于可编程性）：
 *  - 只会看到通过只读门禁的 GET/HEAD 请求（写请求在中间件之前就被拦截）；
 *  - 抛错 = 拒绝本次请求；**没有任何放行写请求的通道**。
 */
export function registerProjectMiddleware(name: string, middleware: ProjectMiddleware): void {
  assertName(name);
  if (projectMiddlewares.has(name)) throw new Error(`项目中间件重复注册：${name}`);
  projectMiddlewares.set(name, middleware);
}

export function listProjectMiddlewares(): string[] {
  return [...projectMiddlewares.keys()].sort();
}

/** 顺序执行全部中间件；任一抛错即整体拒绝（调用方把异常转成请求失败） */
export async function runRequestMiddlewares(request: RequestView): Promise<void> {
  for (const middleware of projectMiddlewares.values()) {
    await middleware(request);
  }
}

// ---------------------------------------------------------------- 脚本

/**
 * 注册项目脚本：**直接复用命令插槽的项目代码插件契约（SlotHandler）**——
 * 沙箱（只读数据 + 受控 call）、事务区间拒绝、快照审计全部继承，零新运行时语义。
 * 命令插槽里用 `{ plugin: "<name>" }` 步骤调用。
 */
export function registerProjectScript(name: string, handler: SlotHandler): void {
  assertName(name);
  registerLogicPlugin(name, handler); // 同名重复由 logic 层抛错（§1.4 断言 15）
}

export function listProjectScripts(): string[] {
  return listLogicPlugins();
}

// ---------------------------------------------------------------- spec 引用收集

/** 收集 PageSpec 里引用的项目路由名（navigate 到 #/script/<name>）；未注册 → 校验错误的素材 */
export function collectScriptRouteRefs(spec: unknown): string[] {
  const refs = new Set<string>();
  const elements = (spec as { elements?: Record<string, unknown> })?.elements ?? {};
  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.kind === "navigate") {
      const to = record.to;
      const target = typeof to === "string" ? to : ((to as { $template?: string } | undefined)?.$template ?? "");
      const match = /^#\/script\/([a-z0-9_-]+)/.exec(String(target));
      if (match?.[1]) refs.add(match[1]);
    }
    for (const child of Object.values(record)) walk(child);
  };
  for (const element of Object.values(elements)) walk(element);
  return [...refs].sort();
}

function assertName(name: string): void {
  if (!/^[a-z][a-z0-9_-]{0,57}$/.test(name)) {
    throw new Error(`可编程边界名称必须是 kebab/snake_case：${name}`);
  }
}
