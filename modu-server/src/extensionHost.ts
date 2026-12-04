/**
 * 扩展宿主接缝（edition-split.md S11）：**base 只定义接缝，插件机制全量在 mesa-pro**。
 *
 * 基础版（缺省 `MODU_EXTENSION_HOST=none`）：项目里存在真实插件物料（`.modu/scripts/*.js|mjs`
 * 或 `.modu/extensions/**\/*.json`）→ 显式报「本发行版不含插件机制」（`PLUGIN_UNSUPPORTED_IN_EDITION`），
 * 这是**能力缺失**，不是授权错误。
 *
 * Pro 发行版：发行启动器设置 `MODU_EXTENSION_HOST=<pro 宿主模块>`（模块导出 `createExtensionHost()`），
 * base 动态 import 该模块接管清单/脚本装载与贡献面——**base 源码零 pro 引用**（单向依赖）。
 *
 * 本文件的类型是 base 关心的最小结构面（与 pro 宿主实现按结构对齐，不共享代码）。
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import type { SlotHandler } from "@modu/core/logic/types.ts";

export interface PluginProblem {
  code: string;
  message: string;
}

/** 静态分析结果（check / serve / 热重载同一判定源；结构对齐 pro 宿主实现） */
export interface StaticPlugins {
  mode: "manifest" | "legacy";
  plugins: Set<string>;
  pluginFiles: Set<string>;
  disabled: Set<string>;
  declared: Map<string, { scope: string; manifestId: string; api: number }>;
  permissions: Map<string, { codes: string[]; manifestId: string }>;
  capabilities: Map<string, string[]>;
  problems: PluginProblem[];
}

export interface LoadedPlugin {
  name: string;
  api: number;
  scope: string | null;
}

export interface LoadedPlugins {
  handlers: Map<string, SlotHandler>;
  plugins: LoadedPlugin[];
  mode: "manifest" | "legacy";
}

/** 贡献面：外部 kind / 流程引擎（contribution-face.md；装载与校验在 pro 宿主内） */
export interface ExternalKind {
  kind: string;
  title?: string;
  endpoint: string;
  capabilities: string[];
  manifestId: string;
}

export interface ExternalFlowEngine {
  kind: string;
  title?: string;
  endpoint: string;
  capabilities: string[];
  manifestId: string;
}

/** 设计器面（contribution-face）：流程/表单设计器以 kind 插件声明（iframe/端点），宿主暴露给 appSummary */
export interface DesignerContribution {
  kind: string;
  title?: string;
  endpoint: string;
  capabilities: string[];
  manifestId: string;
}

export interface LoadedContributions {
  kinds: Map<string, ExternalKind>;
  flowEngine?: ExternalFlowEngine;
  /** N2：设计器（流程/表单）——kind 插件声明，UI 以 embed/iframe 消费 */
  designers?: DesignerContribution[];
  problems: string[];
}

export interface ManifestList {
  mode: "manifest" | "legacy";
  manifests: Array<{
    id: string;
    scope: string;
    file: string;
    enabled: boolean;
    plugins: string[];
    api: number;
    hostApi?: number;
    permissions?: Record<string, string[]>;
    capabilities?: string[];
    dependencies?: string[];
    trust?: string;
    contributes?: Array<{ face: string; kind: string; title?: string; endpoint: string; capabilities: string[] }>;
    note?: string;
  }>;
  problems: string[];
}

/** 宿主接口：base 的 serve/check/热重载只认识它 */
export interface ExtensionHost {
  /** 宿主标识（none / pro；进入诊断） */
  id: string;
  analyzeProject(projectDir: string): StaticPlugins;
  loadProject(projectDir: string): Promise<LoadedPlugins>;
  contributions(projectDir: string): LoadedContributions;
  listManifests(projectDir: string): ManifestList;
}

export const EXTENSION_HOST_ABSENT_MESSAGE =
  "本发行版不含插件机制（Pro 发行版提供）：项目里存在 .modu/scripts/ 或 .modu/extensions/ —— 基础版只跑内核与内置能力（页面/模型/命令/规则/分析/记忆等）";

/** 物料 = 真文件：scripts/*.js|mjs 或 extensions/**\/*.json（空目录不算） */
export function hasExtensionMaterial(projectDir: string): boolean {
  const scriptsDir = path.join(projectDir, ".modu", "scripts");
  if (existsSync(scriptsDir)) {
    for (const entry of readdirSync(scriptsDir)) {
      if (/\.(m?js|jsx)$/.test(entry)) return true;
    }
  }
  const walk = (dir: string): boolean => {
    if (!existsSync(dir)) return false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (walk(path.join(dir, entry.name))) return true;
      } else if (/\.json$/.test(entry.name)) {
        return true;
      }
    }
    return false;
  };
  return walk(path.join(projectDir, ".modu", "extensions"));
}

function absentHost(): ExtensionHost {
  const emptyAnalysis = (problem?: string): StaticPlugins => ({
    mode: "legacy",
    plugins: new Set<string>(),
    pluginFiles: new Set<string>(),
    disabled: new Set<string>(),
    declared: new Map(),
    permissions: new Map(),
    capabilities: new Map(),
    problems: problem ? [{ code: "PLUGIN_UNSUPPORTED_IN_EDITION", message: problem }] : [],
  });
  return {
    id: "none",
    analyzeProject: (projectDir) => emptyAnalysis(hasExtensionMaterial(projectDir) ? EXTENSION_HOST_ABSENT_MESSAGE : undefined),
    loadProject: async (projectDir) => {
      if (hasExtensionMaterial(projectDir)) throw new Error(EXTENSION_HOST_ABSENT_MESSAGE);
      return { handlers: new Map(), plugins: [], mode: "legacy" };
    },
    contributions: (projectDir) =>
      hasExtensionMaterial(projectDir) ? { kinds: new Map(), problems: [EXTENSION_HOST_ABSENT_MESSAGE] } : { kinds: new Map(), problems: [] },
    listManifests: () => ({ mode: "legacy", manifests: [], problems: [] }),
  };
}

/** Pro 发行版在同一个进程里注入宿主（组合二进制）；返回 undefined = 回到 env seam。 */
export type ExtensionHostFactory = () => ExtensionHost | Promise<ExtensionHost>;
let hostOverride: ExtensionHostFactory | undefined;

/**
 * 进程内宿主注入点（MESA Pro 组合二进制用）。
 *
 * 与 `MODU_EXTENSION_HOST` 等价，但省掉「路径字符串 + 动态 import」：单文件二进制里
 * `/$bunfs` 路径外部进程不可读、变量 specifier 也不进 bundle，工厂函数是唯一稳的形态。
 * 不传 = 清除覆盖，回到 env seam（社区版行为不变）。
 */
export function setExtensionHostOverride(factory?: ExtensionHostFactory): void {
  hostOverride = factory;
}

/**
 * 解析宿主：进程内覆盖 > `MODU_EXTENSION_HOST`（缺省 `none`，基础版无插件能力）；
 * env 值为模块 specifier，动态 import 并调用其 `createExtensionHost()`（Pro 源码态注入点）。
 */
export async function resolveExtensionHost(projectDir?: string): Promise<ExtensionHost> {
  void projectDir;
  if (hostOverride) return await hostOverride();
  const spec = (process.env.MODU_EXTENSION_HOST ?? "none").trim();
  if (spec === "" || spec === "none") return absentHost();
  const module = (await import(spec)) as { createExtensionHost?: () => ExtensionHost | Promise<ExtensionHost> };
  if (typeof module.createExtensionHost !== "function") {
    throw new Error(`MODU_EXTENSION_HOST=${spec} 的模块必须导出 createExtensionHost()（Pro 扩展宿主契约）`);
  }
  return module.createExtensionHost();
}
