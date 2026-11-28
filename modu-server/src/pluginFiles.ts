/**
 * 项目脚本插件：扫描 `.modu/scripts/`、读 `surface`、按启用清单加载 `server` 侧
 * （docs/requirements/project-extension-contract.md §C1–C4）。
 *
 * 契约（与 hub 的脚本端点同一条白名单）：
 *   - 目录：`<项目>/.modu/scripts/`，**只扫顶层**
 *   - 文件名：`^[a-z0-9_-]+\.m?js$`；插件名 = 文件名去掉扩展名
 *   - 一个文件一个角色，用静态字段声明：
 *       `export const surface = "server"` → default export 是 `SlotHandler`
 *       缺省（或 `"ui"`）→ default export 是 React 组件（hub 那边用）
 *   - 可选 `export const pluginApi = 1`
 *
 * 启用清单（L160）：`.modu/extensions/<scope>/<manifest>.json`，目录形态，
 * scope 约定 `generic`（平台通用）/ `business`（业务强相关），也允许自由命名。
 *   - 目录存在 = **权威**：只有 manifest 里 `plugins` 列出的 server 脚本才会加载；
 *     目录里未声明的 server 脚本直接拒绝启动（不静默加载，避免「放进去就生效」）
 *   - 目录不存在 = 兼容旧行为（加载全部 server 脚本），`mode:"legacy"` 会进 `/health`
 *   - `enabled:false` = 明确关闭（脚本可以留着；命令引用它 → check 报 PLUGIN_DISABLED）
 *   - 清单是**治理/运维**手段，不是安全沙箱：脚本仍是进程内代码（见 §C6）
 *
 * 三条纪律：
 *   1. **静态扫描不执行代码**：`check` 只读文件名与文件头，执行用户代码的校验器不是校验器；
 *   2. **fail-closed**：serve 启动期 import 失败 / 没 default / api 不符 / 清单坏 → 拒绝启动；
 *   3. 不热更新：改脚本/清单要重启，与 `.modu/commands.json` 同一口径。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { SlotHandler } from "@modu/core/logic/types.ts";

/** 宿主支持的插件 API 版本（`pluginApi` 缺省即 1） */
export const PLUGIN_API_VERSION = 1;

const SCRIPT_FILE_RE = /^([a-z0-9_-]+)\.m?js$/;
const SCOPE_RE = /^[a-z][a-z0-9_-]*$/;
const MANIFEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLUGIN_NAME_RE = /^[a-z0-9_-]+$/;

export interface ProjectScript {
  /** 插件名 = 文件名去扩展名 */
  name: string;
  file: string;
  /** 缺省 "ui"（兼容现有组件文件） */
  surface: "ui" | "server";
  pluginApi: number;
}

export interface ExtensionManifest {
  id: string;
  scope: string;
  /** 相对项目根的路径（`.modu/extensions/business/lab-idgen.json`） */
  file: string;
  enabled: boolean;
  /** 声明由本清单管理的插件名（= `.modu/scripts/<name>.js`） */
  plugins: string[];
  /** 期望的 pluginApi（缺省宿主版本；与脚本声明不符 → PLUGIN_API_MISMATCH） */
  api: number;
  /**
   * 插件声明需要的权限码（插件名 → 权限码数组，L179）。治理声明，不是授权：
   * check 期与 `.modu/iam.json` 的 rolePermissions 对账（verify:check），声明的码
   * 没有任何角色被授予 → 真实 casbin 会 403，DSL 权限桩发现不了。键必须 ⊆ plugins。
   */
  permissions?: Record<string, string[]>;
  note?: string;
}

export interface PluginProblem {
  code: PluginLoadError["code"];
  message: string;
}

/** 静态分析结果（不 import 任何脚本；check / serve / `modu test` 共用这一份判定） */
export interface StaticPlugins {
  mode: "manifest" | "legacy";
  /** 应加载的 server 插件名 */
  plugins: Set<string>;
  /** `.modu/scripts/` 全部脚本名（含 UI，用来区分「没文件」与「没声明 server」） */
  pluginFiles: Set<string>;
  /** 清单里 enabled:false 的插件名（引用了 → PLUGIN_DISABLED，而不是「文件没写 surface」） */
  disabled: Set<string>;
  /** 插件名 → 清单来源（legacy 模式为空 Map） */
  declared: Map<string, { scope: string; manifestId: string; api: number }>;
  /** 插件名 → 该插件声明需要的权限码（enabled 插件才有；legacy 模式为空 Map；L179） */
  permissions: Map<string, { codes: string[]; manifestId: string }>;
  problems: PluginProblem[];
}

/** 已加载插件（/health、日志、审计用；不暴露绝对路径） */
export interface LoadedPlugin {
  name: string;
  api: number;
  scope: string | null;
  manifest: string | null;
  /** 相对项目根的脚本路径（`.modu/scripts/x.js`） */
  file: string;
}

export interface LoadedPlugins {
  /** 本应用专用的插件表（createCommandExecutor 注入；不写进程级全局表） */
  handlers: Map<string, SlotHandler>;
  plugins: LoadedPlugin[];
  mode: StaticPlugins["mode"];
}

export class PluginLoadError extends Error {
  readonly code:
    | "PLUGIN_LOAD_FAILED"
    | "PLUGIN_API_MISMATCH"
    | "PLUGIN_NOT_FUNCTION"
    | "PLUGIN_MANIFEST_INVALID"
    | "PLUGIN_NOT_DECLARED"
    | "PLUGIN_FILE_MISSING"
    | "PLUGIN_SURFACE_UI";
  readonly file: string;
  constructor(code: PluginLoadError["code"], file: string, message: string) {
    super(message);
    this.code = code;
    this.file = file;
  }
}

/** 从源码里读 `export const surface = "..."`（静态，不执行） */
function readSurface(source: string): "ui" | "server" {
  const match = /export\s+const\s+surface\s*=\s*["']([^"']+)["']/.exec(source);
  return match?.[1] === "server" ? "server" : "ui";
}

/** 从源码里读 `export const pluginApi = <n>`（缺省 1） */
function readApiVersion(source: string): number {
  const match = /export\s+const\s+pluginApi\s*=\s*(\d+)/.exec(source);
  const parsed = match ? Number(match[1]) : PLUGIN_API_VERSION;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : PLUGIN_API_VERSION;
}

/** 扫 `.modu/scripts/`（顶层、白名单文件名）。目录不存在 = 没有插件，不算错误。 */
export function scanProjectScripts(projectDir: string): ProjectScript[] {
  const dir = path.join(projectDir, ".modu", "scripts");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const scripts: ProjectScript[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const matched = SCRIPT_FILE_RE.exec(entry);
    if (!matched) continue;
    const file = path.join(dir, entry);
    if (!statSync(file).isFile()) continue;
    let source = "";
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue; // 读不到就不算插件；真正的错误在加载期报
    }
    scripts.push({ name: matched[1]!, file, surface: readSurface(source), pluginApi: readApiVersion(source) });
  }
  return scripts;
}

interface ExtensionsScan {
  mode: "manifest" | "legacy";
  manifests: ExtensionManifest[];
  decision: Map<string, { enabled: boolean; scope: string; manifestId: string; api: number }>;
  problems: string[];
}

/**
 * 扫 `.modu/extensions/` 启用清单（一级 scope 子目录 + 每文件一条清单）。
 * 目录不存在 = legacy；存在但为空 = manifest 模式且零插件（「明确全关」是有效状态）。
 */
function scanProjectExtensions(projectDir: string): ExtensionsScan {
  const root = path.join(projectDir, ".modu", "extensions");
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { mode: "legacy", manifests: [], decision: new Map(), problems: [] };
  }
  const problems: string[] = [];
  const manifests: ExtensionManifest[] = [];
  const decision = new Map<string, { enabled: boolean; scope: string; manifestId: string; api: number }>();
  const seenManifestIds = new Map<string, string>();
  const seenPlugins = new Map<string, string>();

  for (const scopeEntry of readdirSync(root).sort()) {
    // .DS_Store / 编辑器临时文件不是清单，也不是「放错位置」——直接忽略
    if (scopeEntry.startsWith(".")) continue;
    const scopePath = path.join(root, scopeEntry);
    if (!statSync(scopePath).isDirectory()) {
      problems.push(`.modu/extensions/${scopeEntry}：清单必须放在一级 scope 子目录里（如 extensions/generic/、extensions/business/）`);
      continue;
    }
    if (!SCOPE_RE.test(scopeEntry)) {
      problems.push(`.modu/extensions/${scopeEntry}/：scope 名只能是小写字母开头的 [a-z0-9_-]（约定 generic / business）`);
      continue;
    }
    for (const fileEntry of readdirSync(scopePath).sort()) {
      if (!fileEntry.endsWith(".json")) continue;
      const rel = `.modu/extensions/${scopeEntry}/${fileEntry}`;
      const full = path.join(scopePath, fileEntry);
      if (!statSync(full).isFile()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(full, "utf8")) as unknown;
      } catch (error) {
        problems.push(`${rel} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        problems.push(`${rel} 必须是对象（{ version, id, plugins:[...] }）`);
        continue;
      }
      const raw = parsed as Record<string, unknown>;
      const known = new Set(["version", "id", "enabled", "plugins", "api", "permissions", "note"]);
      for (const key of Object.keys(raw)) {
        if (!known.has(key)) problems.push(`${rel}：未知键 ${key}（允许 version/id/enabled/plugins/api/permissions/note）`);
      }
      if (raw.version !== 1) problems.push(`${rel}：version 必须是 1`);
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      if (!id || !MANIFEST_ID_RE.test(id)) {
        problems.push(`${rel}：id 必填且只能由字母/数字/._- 组成（如 lab.idgen）`);
        continue;
      }
      if (seenManifestIds.has(id)) {
        problems.push(`${rel}：清单 id "${id}" 与 ${seenManifestIds.get(id)} 重复`);
        continue;
      }
      seenManifestIds.set(id, rel);
      if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        problems.push(`${rel}：enabled 必须是布尔（true/false）`);
      }
      const enabled = raw.enabled !== false;
      if (raw.api !== undefined && (!Number.isInteger(raw.api) || (raw.api as number) < 1)) {
        problems.push(`${rel}：api 必须是 ≥1 的整数`);
      }
      const api = typeof raw.api === "number" && Number.isInteger(raw.api) && raw.api >= 1 ? raw.api : PLUGIN_API_VERSION;
      const pluginsRaw = raw.plugins ?? [];
      if (!Array.isArray(pluginsRaw)) {
        problems.push(`${rel}：plugins 必须是插件名数组（如 ["idgen"]）`);
        continue;
      }
      const plugins: string[] = [];
      for (const item of pluginsRaw) {
        const name = typeof item === "string" ? item.trim() : "";
        if (!name || !PLUGIN_NAME_RE.test(name)) {
          problems.push(`${rel}：插件名 "${String(item)}" 不合法（只能 [a-z0-9_-]+）`);
          continue;
        }
        if (seenPlugins.has(name)) {
          problems.push(`${rel}：插件 "${name}" 与 ${seenPlugins.get(name)} 重复声明（一个插件只允许一个清单）`);
          continue;
        }
        seenPlugins.set(name, rel);
        plugins.push(name);
        decision.set(name, { enabled, scope: scopeEntry, manifestId: id, api });
      }
      if (enabled && plugins.length === 0) {
        problems.push(`${rel}：enabled:true 但 plugins 为空（要么列出插件，要么 enabled:false）`);
      }
      let permissions: Record<string, string[]> | undefined;
      if (raw.permissions !== undefined) {
        // L179：permissions 是「插件名 → 该插件需要的权限码数组」；键必须 ⊆ plugins，
        // 值必须是非空字符串数组。声明只是治理面，授权仍在 iam.json（verify:check 对账）。
        if (raw.permissions === null || typeof raw.permissions !== "object" || Array.isArray(raw.permissions)) {
          problems.push(`${rel}：permissions 必须是对象（{ "<插件名>": ["<权限码>", …] }）`);
        } else {
          permissions = {};
          for (const [pluginName, codes] of Object.entries(raw.permissions as Record<string, unknown>)) {
            if (!plugins.includes(pluginName)) {
              problems.push(`${rel}：permissions 的键 "${pluginName}" 不在本清单 plugins 里（先在 plugins 声明插件）`);
              continue;
            }
            if (!Array.isArray(codes) || codes.length === 0) {
              problems.push(`${rel}：permissions.${pluginName} 必须是非空权限码数组`);
              continue;
            }
            const cleaned: string[] = [];
            for (const code of codes) {
              if (typeof code !== "string" || code.trim() === "") {
                problems.push(`${rel}：permissions.${pluginName} 里的权限码必须是非空字符串`);
                continue;
              }
              cleaned.push(code.trim());
            }
            if (cleaned.length > 0) permissions[pluginName] = cleaned;
          }
          if (Object.keys(permissions).length === 0) permissions = undefined;
        }
      }
      if (raw.note !== undefined && typeof raw.note !== "string") {
        problems.push(`${rel}：note 必须是字符串`);
      }
      manifests.push({
        id,
        scope: scopeEntry,
        file: rel,
        enabled,
        plugins,
        api,
        ...(permissions ? { permissions } : {}),
        ...(typeof raw.note === "string" ? { note: raw.note } : {}),
      });
    }
  }
  return { mode: "manifest", manifests, decision, problems };
}

/**
 * 静态解析项目插件（不执行代码）：check / serve / `modu test` 共用。
 * 清单、缺文件、未声明、API 期望不一致都在这里变成 problems（caller 决定报错还是拒绝启动）。
 */
export function analyzeProjectPlugins(projectDir: string): StaticPlugins {
  const scripts = scanProjectScripts(projectDir);
  const extensions = scanProjectExtensions(projectDir);
  const pluginFiles = new Set(scripts.map((script) => script.name));
  const problems: PluginProblem[] = extensions.problems.map((message) => ({ code: "PLUGIN_MANIFEST_INVALID" as const, message }));

  if (extensions.mode === "legacy") {
    return {
      mode: "legacy",
      plugins: new Set(scripts.filter((script) => script.surface === "server").map((script) => script.name)),
      pluginFiles,
      disabled: new Set(),
      declared: new Map(),
      permissions: new Map(),
      problems,
    };
  }

  const plugins = new Set<string>();
  const disabled = new Set<string>();
  const declared = new Map<string, { scope: string; manifestId: string; api: number }>();
  const permissions = new Map<string, { codes: string[]; manifestId: string }>();
  const byName = new Map(scripts.map((script) => [script.name, script]));

  for (const [name, entry] of [...extensions.decision].sort(([a], [b]) => a.localeCompare(b))) {
    declared.set(name, { scope: entry.scope, manifestId: entry.manifestId, api: entry.api });
    if (!entry.enabled) {
      disabled.add(name);
      continue;
    }
    const manifestEntry = extensions.manifests.find((manifest) => manifest.id === entry.manifestId);
    if (manifestEntry?.permissions?.[name]) {
      permissions.set(name, { codes: manifestEntry.permissions[name]!, manifestId: entry.manifestId });
    }
    const script = byName.get(name);
    if (!script) {
      problems.push({
        code: "PLUGIN_FILE_MISSING",
        message: `清单 ${entry.manifestId} 声明的插件 ${name} 没有对应文件 .modu/scripts/${name}.js`,
      });
      continue;
    }
    if (script.surface !== "server") {
      problems.push({
        code: "PLUGIN_SURFACE_UI",
        message: `清单 ${entry.manifestId} 声明的插件 ${name} 存在，但没声明 surface:"server"（清单管不到 UI 组件）`,
      });
      continue;
    }
    if (script.pluginApi !== entry.api) {
      problems.push({
        code: "PLUGIN_API_MISMATCH",
        message: `插件 ${name} 声明 pluginApi=${script.pluginApi}，但清单 ${entry.manifestId} 期望 api=${entry.api}`,
      });
      continue;
    }
    plugins.add(name);
  }

  for (const script of scripts) {
    if (script.surface === "server" && !extensions.decision.has(script.name)) {
      problems.push({
        code: "PLUGIN_NOT_DECLARED",
        message: `server 脚本 ${script.name} 未在 .modu/extensions/ 声明——启用清单存在时它是权威，不会「放进去就加载」`,
      });
    }
  }

  return { mode: "manifest", plugins, pluginFiles, disabled, declared, permissions, problems };
}

/**
 * 加载并返回 `surface:"server"` 的脚本（**不写进程级注册表**：多应用各持一份，
 * 由 createCommandExecutor 注入）。失败抛 `PluginLoadError`——调用方负责打印并拒绝启动。
 */
export async function loadProjectPlugins(projectDir: string): Promise<LoadedPlugins> {
  const analysis = analyzeProjectPlugins(projectDir);
  if (analysis.problems.length > 0) {
    const first = analysis.problems[0]!;
    throw new PluginLoadError(
      first.code,
      ".modu/scripts",
      analysis.problems.length === 1
        ? first.message
        : `${analysis.problems.length} 处插件/清单错误（先修再启动）：\n${analysis.problems.map((item) => `  - [${item.code}] ${item.message}`).join("\n")}`,
    );
  }

  const scripts = scanProjectScripts(projectDir);
  const byName = new Map(scripts.map((script) => [script.name, script]));
  const handlers = new Map<string, SlotHandler>();
  const plugins: LoadedPlugin[] = [];

  for (const name of [...analysis.plugins].sort()) {
    const script = byName.get(name)!;
    if (script.pluginApi !== PLUGIN_API_VERSION) {
      throw new PluginLoadError(
        "PLUGIN_API_MISMATCH",
        script.file,
        `插件 ${name} 声明 pluginApi=${script.pluginApi}，宿主只支持 ${PLUGIN_API_VERSION}`,
      );
    }
    let mod: { default?: unknown };
    try {
      mod = (await import(pathToFileURL(script.file).href)) as { default?: unknown };
    } catch (error) {
      throw new PluginLoadError(
        "PLUGIN_LOAD_FAILED",
        script.file,
        `插件 ${name} 加载失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (typeof mod.default !== "function") {
      throw new PluginLoadError(
        "PLUGIN_NOT_FUNCTION",
        script.file,
        `插件 ${name} 没有 default export 函数（surface:"server" 时 default 必须是 SlotHandler）`,
      );
    }
    handlers.set(name, mod.default as unknown as SlotHandler);
    const where = analysis.declared.get(name);
    plugins.push({
      name,
      api: script.pluginApi,
      scope: where?.scope ?? null,
      manifest: where?.manifestId ?? null,
      file: path.relative(projectDir, script.file).split(path.sep).join("/"),
    });
  }
  return { handlers, plugins, mode: analysis.mode };
}
