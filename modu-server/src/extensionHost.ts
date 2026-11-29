/**
 * 扩展宿主接缝（S11-S1 / edition-split.md）：**base 只定义接缝，不依赖 pro**。
 *
 * 目标态（S11-S2/S3 完成后）：插件机制整体在 mesa-pro——pro 发行版用本接口的实现
 * （`MODU_EXTENSION_HOST=<模块>` 注入）接管清单/脚本装载、贡献面与生命周期；
 * base 发行版（基础版）**没有这个能力**：`MODU_EXTENSION_HOST=none` 时，项目里存在
 * `.modu/scripts/` 或 `.modu/extensions/` 一律显式报「本发行版不含插件机制」（不是授权错误）。
 *
 * 过渡期（S11-S1）：base 内仍带一份 `builtin` 实现（= 现有 pluginFiles/externalKinds），
 * 门禁与开发默认用它；S11-S2 把它物理搬到 mesa-pro 后，base 的缺省改为 `none`。
 *
 * 单向依赖纪律：本文件只 import base 自己的模块；pro 的实现由调用方通过环境变量指定
 * （动态 import 用户给的模块），base 源码里没有任何 pro 引用。
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { analyzeProjectPlugins, listProjectExtensionManifests, loadProjectPlugins, type LoadedPlugins, type StaticPlugins } from "./pluginFiles.ts";
import { loadExternalKinds, type LoadedExternalKinds } from "./externalKinds.ts";

/** 扩展宿主接口：base 的 serve/check/热重载只认识它 */
export interface ExtensionHost {
  /** 宿主标识（builtin / pro / none；进入诊断与 /api/apps 可选面） */
  id: string;
  /** 静态分析（check / serve / precheck 同一判定源） */
  analyzeProject(projectDir: string): StaticPlugins;
  /** 装载 server 插件（serve 启动期；fail-closed） */
  loadProject(projectDir: string): Promise<LoadedPlugins>;
  /** 贡献面（外部 kind / 流程引擎）：每应用一张表 */
  contributions(projectDir: string): LoadedExternalKinds;
  /** 清单只读视图（管理面/诊断；基础版恒为空） */
  listManifests(projectDir: string): ReturnType<typeof listProjectExtensionManifests>;
}

export const EXTENSION_HOST_ABSENT_MESSAGE =
  "本发行版不含插件机制（Pro 发行版提供）：项目里存在 .modu/scripts/ 或 .modu/extensions/ —— 基础版只跑内核与内置能力（页面/模型/命令/规则/分析/记忆等）";

/** 基础版宿主：能力缺失（不是授权拒绝）——存在插件物料即 fail-closed 显式报错 */
function absentHost(): ExtensionHost {
  // 物料 = 真文件：scripts/*.js|mjs（含插件脚本）或 extensions/**/*.json（清单）。
  // 空目录不算（脚手架/空 extensions/business 目录不应阻断基础版运行）。
  const hasExtensionMaterial = (projectDir: string): boolean => {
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
  };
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
      if (hasExtensionMaterial(projectDir)) {
        throw new Error(EXTENSION_HOST_ABSENT_MESSAGE);
      }
      return { handlers: new Map(), plugins: [], mode: "legacy" };
    },
    contributions: (projectDir) =>
      hasExtensionMaterial(projectDir) ? { kinds: new Map(), problems: [EXTENSION_HOST_ABSENT_MESSAGE] } : { kinds: new Map(), problems: [] },
    listManifests: () => ({ mode: "legacy", manifests: [], problems: [] }),
  };
}

/** 过渡期内置宿主（S11-S2 物理搬迁到 mesa-pro 后删除） */
function builtinHost(): ExtensionHost {
  return {
    id: "builtin",
    analyzeProject: (projectDir) => analyzeProjectPlugins(projectDir),
    loadProject: (projectDir) => loadProjectPlugins(projectDir),
    contributions: (projectDir) => loadExternalKinds(projectDir),
    listManifests: (projectDir) => listProjectExtensionManifests(projectDir),
  };
}

/**
 * 解析宿主：
 *  - `MODU_EXTENSION_HOST` 缺省 / `builtin` → 过渡期内置实现；
 *  - `none` → 基础版（无插件能力）；
 *  - 其他值 → 模块 specifier，动态 import 并调用其 `createExtensionHost()`（Pro 注入点）。
 *    动态 import 是 base 唯一的"外接点"：base 不 import pro，pro 通过发行启动器设置该变量。
 */
export async function resolveExtensionHost(projectDir?: string): Promise<ExtensionHost> {
  void projectDir;
  const spec = (process.env.MODU_EXTENSION_HOST ?? "builtin").trim();
  if (spec === "none") return absentHost();
  if (spec === "" || spec === "builtin") return builtinHost();
  const module = (await import(spec)) as { createExtensionHost?: () => ExtensionHost | Promise<ExtensionHost> };
  if (typeof module.createExtensionHost !== "function") {
    throw new Error(`MODU_EXTENSION_HOST=${spec} 的模块必须导出 createExtensionHost()（Pro 扩展宿主契约）`);
  }
  return module.createExtensionHost();
}
