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
 *   - `trust`（S1 信任档位）/ `capabilities`（S1 能力声明）/ `dependencies`（S2 依赖声明，无环 ADP）：
 *     声明是治理面（同 permissions 口径）；结构/一致性校验在本文件，语义对账在 analyzeProjectPlugins 与 verify:check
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
import { PROVIDER_KINDS } from "@modu/core/datasources/kinds.ts";
import { resolveEntitlements } from "./entitlements.ts";

import { resolveExtensionOrder } from "./extensionDeps.ts";
import { readExtensionTrustKeys, verifyExtensionSignature } from "./extensionSignature.ts";

/** 宿主支持的插件 API 版本（`pluginApi` 缺省即 1） */
export const PLUGIN_API_VERSION = 1;

/**
 * 宿主 API 版本（S3 双向握手）：宿主面（清单契约 + ctx 可用面 + 生命周期）的版本轴，
 * 与脚本 ABI 轴（pluginApi / 清单 `api`）分开。清单用 `hostApi` 声明它需要的宿主版本
 * （缺省 1）；与宿主不符 → PLUGIN_HOST_API_MISMATCH（fail-closed）。旧清单不带此字段 = 需要 1。
 */
export const PLUGIN_HOST_API_VERSION = 1;

const SCRIPT_FILE_RE = /^([a-z0-9_-]+)\.m?js$/;
const SCOPE_RE = /^[a-z][a-z0-9_-]*$/;
const MANIFEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLUGIN_NAME_RE = /^[a-z0-9_-]+$/;

/**
 * S1 能力声明词表（closed）：SlotHandler ctx 里需要「声明 ↔ 源码使用」对账的宿主能力。
 * - `db`：ctx.db（PluginProjectDb，仅 afterCommit 注入）
 * - `call`：ctx.call(integrationId)（集成白名单调用）
 * 声明是治理面（同 permissions 口径），不是运行时强制；对账是源码文本级（`ctx.db` / `ctx.call(`），
 * 解构/别名写法会漏报——漏报时宿主注入（CALL_IN_TRANSACTION 等断言）仍是真实边界。
 */
export const MANIFEST_CAPABILITIES = ["db", "call"] as const;
export type ManifestCapability = (typeof MANIFEST_CAPABILITIES)[number];

/**
 * S1 信任档位（architecture.md §7.3 信任三档）：pack（声明式配置/物料/DSL）<
 * external（进程外服务）< signed（签名进程内）。结构一致性在这里校验；签名校验随 B5 宿主落地。
 */
export const MANIFEST_TRUST_TIERS = ["pack", "external", "signed"] as const;
export type ManifestTrustTier = (typeof MANIFEST_TRUST_TIERS)[number];

/**
 * 贡献面（contribution-face.md S1）：v1 只收 `datasource`（一等公民 kind 的登记面）。
 * 后续面（material / flow-engine / analysis / tool / policy / ir-kind）各自独立立项，
 * 每面三件套 = schema + 校验器 + 执行器；词表是唯一事实。
 */
export const MANIFEST_CONTRIBUTION_FACES = ["datasource", "flow-engine"] as const;
export type ManifestContributionFace = (typeof MANIFEST_CONTRIBUTION_FACES)[number];

/** 逐面的能力词表（唯一事实）：数据面只读；流程引擎面按 A2 的网关/回调交互能力 */
export const MANIFEST_CONTRIBUTION_CAPABILITIES_BY_FACE: Record<ManifestContributionFace, readonly string[]> = {
  datasource: ["read", "introspect", "test"],
  "flow-engine": ["start", "complete", "reconcile", "outbox"],
};
export type ManifestContributionCapability = string;

export interface ManifestContribution {
  face: ManifestContributionFace;
  /** 外部 kind 名（如 modbus）；不得与内置 PROVIDER_KINDS 冲突 */
  kind: string;
  /** 可选展示名 */
  title?: string;
  /** 进程外端点（http/https；不得含 userinfo——凭据只存引用） */
  endpoint: string;
  capabilities: ManifestContributionCapability[];
}

export interface ProjectScript {
  /** 插件名 = 文件名去扩展名 */
  name: string;
  file: string;
  /** 缺省 "ui"（兼容现有组件文件） */
  surface: "ui" | "server";
  pluginApi: number;
  /** 脚本源码文本（S1 能力对账用；静态读取，不执行） */
  source: string;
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
  /** S3 双向握手：本清单需要的宿主 API 版本（缺省 1；与 PLUGIN_HOST_API_VERSION 不符 → PLUGIN_HOST_API_MISMATCH） */
  hostApi?: number;
  /**
   * 插件声明需要的权限码（插件名 → 权限码数组，L179）。治理声明，不是授权：
   * check 期与 `.modu/iam.json` 的 rolePermissions 对账（verify:check），声明的码
   * 没有任何角色被授予 → 真实 casbin 会 403，DSL 权限桩发现不了。键必须 ⊆ plugins。
   */
  permissions?: Record<string, string[]>;
  /**
   * S1 能力声明：本清单插件使用的宿主能力（词表 MANIFEST_CAPABILITIES）。
   * analyzeProjectPlugins 与插件源码使用对账（用了没声明 / 声明了没用都报）。
   */
  capabilities?: ManifestCapability[];
  /**
   * S2 依赖声明：本清单依赖的其他清单 id（同应用内、无环；enabled 不能依赖 disabled）。
   * 存在性 / 状态 / 环由 resolveExtensionOrder 统一判（extensionDeps.ts）。
   */
  dependencies?: string[];
  /** S1 信任档位声明：pack/external 档不携带进程内插件；带 plugins 必须显式 signed（签名校验随 B5 宿主落地） */
  trust?: ManifestTrustTier;
  /**
   * 贡献面（contribution-face.md S1）：本清单登记的进程外一等公民 kind。
   * 形态是「薄清单 + 外部端点」——通信逻辑在独立进程（T2），平台只登记 kind/端点/能力；
   * 不是进程内插件（不进 plugins 词表，不受 signed/pack 档约束）。
   */
  contributes?: ManifestContribution[];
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
  /** 插件名 → 其清单声明的宿主能力（S1；enabled 且清单有声明才有；legacy 模式为空 Map） */
  capabilities: Map<string, string[]>;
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
    | "PLUGIN_SURFACE_UI"
    | "PLUGIN_DEP_MISSING"
    | "PLUGIN_DEP_DISABLED"
    | "PLUGIN_DEP_CYCLE"
    | "PLUGIN_CAPABILITY_UNDECLARED"
    | "PLUGIN_CAPABILITY_UNUSED"
    | "PLUGIN_HOST_API_MISMATCH"
    | "PLUGIN_TRUST_UNSIGNED"
    | "PLUGIN_TRUST_UNVERIFIED"
    | "PLUGIN_TRUST_INVALID"
    | "PLUGIN_CONTRIBUTION_INVALID"
    | "PLUGIN_ENTITLEMENT_REQUIRED"
    | "PLUGIN_UNSUPPORTED_IN_EDITION";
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
    scripts.push({ name: matched[1]!, file, surface: readSurface(source), pluginApi: readApiVersion(source), source });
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
      const outcome = validateExtensionManifestObject(raw, rel, scopeEntry, seenManifestIds, seenPlugins, decision);
      problems.push(...outcome.problems);
      if (outcome.manifest) manifests.push(outcome.manifest);
    }
  }
  return { mode: "manifest", manifests, decision, problems };
}

interface ManifestDecisionEntry {
  enabled: boolean;
  scope: string;
  manifestId: string;
  api: number;
}

/**
 * 单清单结构校验（scanProjectExtensions 与 `modu extension install` 共用的同一把尺；
 * 消息文本勿随手改——verify:check 的沙箱断言钉死了其中大部分）。
 * 返回 problems + （结构合法时的）归一化清单；跨清单去重用调用方传入的 seen 表。
 */
export function validateExtensionManifestObject(
  raw: Record<string, unknown>,
  rel: string,
  scopeEntry: string,
  seenManifestIds: Map<string, string>,
  seenPlugins: Map<string, string>,
  decision: Map<string, ManifestDecisionEntry>,
): { problems: string[]; manifest?: ExtensionManifest } {
  const problems: string[] = [];
  const known = new Set(["version", "id", "enabled", "plugins", "api", "permissions", "note", "trust", "capabilities", "dependencies", "hostApi", "contributes"]);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) {
      problems.push(`${rel}：未知键 ${key}（允许 version/id/enabled/plugins/api/hostApi/permissions/note/trust/capabilities/dependencies/contributes）`);
    }
  }
  if (raw.version !== 1) problems.push(`${rel}：version 必须是 1`);
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || !MANIFEST_ID_RE.test(id)) {
    problems.push(`${rel}：id 必填且只能由字母/数字/._- 组成（如 lab.idgen）`);
    return { problems };
  }
  if (seenManifestIds.has(id)) {
    problems.push(`${rel}：清单 id "${id}" 与 ${seenManifestIds.get(id)} 重复`);
    return { problems };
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
  // S3a：宿主 API 双向握手——清单声明需要的宿主版本，宿主不符即拒（fail-closed）
  let hostApi: number | undefined;
  if (raw.hostApi !== undefined) {
    if (!Number.isInteger(raw.hostApi) || (raw.hostApi as number) < 1) {
      problems.push(`${rel}：hostApi 必须是 ≥1 的整数`);
    } else {
      hostApi = raw.hostApi as number;
    }
  }
  const pluginsRaw = raw.plugins ?? [];
  if (!Array.isArray(pluginsRaw)) {
    problems.push(`${rel}：plugins 必须是插件名数组（如 ["idgen"]）`);
    return { problems };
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
  if (enabled && plugins.length === 0 && !(Array.isArray(raw.contributes) && raw.contributes.length > 0)) {
    problems.push(`${rel}：enabled:true 但 plugins 与 contributes 都为空（要么列出插件/贡献，要么 enabled:false）`);
  }
  // S1：信任档位——closed 词表 + 结构一致性（pack/external 不携带进程内插件；signed 必须有插件）。
  // 签名加密校验在 analyzeProjectPlugins（S3c）；这里是声明一致性的 fail-closed 部分。
  let trust: ManifestTrustTier | undefined;
  if (raw.trust !== undefined) {
    if (typeof raw.trust !== "string" || !MANIFEST_TRUST_TIERS.includes(raw.trust as ManifestTrustTier)) {
      problems.push(`${rel}：trust 必须是 ${MANIFEST_TRUST_TIERS.join(" / ")} 之一`);
    } else {
      trust = raw.trust as ManifestTrustTier;
      if ((trust === "pack" || trust === "external") && plugins.length > 0) {
        problems.push(`${rel}：trust "${trust}" 不携带进程内插件（pack/external 档是声明式/进程外，plugins 必须为空）`);
      }
      if (trust === "signed" && plugins.length === 0) {
        problems.push(`${rel}：trust "signed" 但 plugins 为空（签名档是给进程内插件的）`);
      }
    }
  }
  // S1（contribution-face.md）：贡献块——进程外一等公民 kind 的登记面（薄清单 + 端点 + 只读能力）
  const builtinKinds = new Set<string>(PROVIDER_KINDS.map((item) => item.kind as string));
  let contributes: ManifestContribution[] | undefined;
  if (raw.contributes !== undefined) {
    if (!Array.isArray(raw.contributes) || raw.contributes.length === 0) {
      problems.push(`${rel}：contributes 必须是非空数组（{ face: "datasource", kind, endpoint, capabilities }）`);
    } else {
      const cleaned: ManifestContribution[] = [];
      for (const [index, item] of (raw.contributes as unknown[]).entries()) {
        const where = `${rel}：contributes[${index}]`;
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          problems.push(`${where} 必须是对象`);
          continue;
        }
        const entry = item as Record<string, unknown>;
        const itemKnown = new Set(["face", "kind", "title", "endpoint", "capabilities"]);
        for (const key of Object.keys(entry)) {
          if (!itemKnown.has(key)) problems.push(`${where} 未知键 ${key}（允许 face/kind/title/endpoint/capabilities）`);
        }
        if (typeof entry.face !== "string" || !MANIFEST_CONTRIBUTION_FACES.includes(entry.face as ManifestContributionFace)) {
          problems.push(`${where}.face 必须是 ${MANIFEST_CONTRIBUTION_FACES.join(" / ")} 之一`);
        }
        const kind = typeof entry.kind === "string" ? entry.kind.trim() : "";
        const KIND_RE = /^[a-z][a-z0-9-]{0,39}$/;
        if (!KIND_RE.test(kind)) {
          problems.push(`${where}.kind 非法（[a-z][a-z0-9-]{0,39}）：${String(entry.kind)}`);
        } else if (builtinKinds.has(kind)) {
          problems.push(`${where}.kind "${kind}" 与内置数据源 kind 冲突（内置 kind 不可被插件顶掉）`);
        }
        if (typeof entry.title === "string" && entry.title.trim() === "") {
          problems.push(`${where}.title 不能为空字符串（可选字段，省略即可）`);
        }
        let endpoint = "";
        if (typeof entry.endpoint !== "string" || entry.endpoint.trim() === "") {
          problems.push(`${where}.endpoint 必填（http(s):// 进程外端点）`);
        } else {
          try {
            const url = new URL(entry.endpoint.trim());
            if (url.protocol !== "http:" && url.protocol !== "https:") {
              problems.push(`${where}.endpoint 只允许 http(s)：${entry.endpoint}`);
            } else if (url.username !== "" || url.password !== "") {
              problems.push(`${where}.endpoint 不得含 userinfo（凭据只存引用：authRef / *_FILE）`);
            } else {
              endpoint = entry.endpoint.trim();
            }
          } catch {
            problems.push(`${where}.endpoint 不是合法 URL：${entry.endpoint}`);
          }
        }
        let contributionCapabilities: ManifestContributionCapability[] | undefined;
        const face = MANIFEST_CONTRIBUTION_FACES.includes(entry.face as ManifestContributionFace)
          ? (entry.face as ManifestContributionFace)
          : undefined;
        const capabilityWords = face ? MANIFEST_CONTRIBUTION_CAPABILITIES_BY_FACE[face] : [];
        if (!Array.isArray(entry.capabilities) || entry.capabilities.length === 0) {
          problems.push(`${where}.capabilities 必须是非空数组（${face ?? "按 face"} 的词表：${capabilityWords.join(" / ")}）`);
        } else {
          const caps: string[] = [];
          for (const capability of entry.capabilities) {
            if (typeof capability !== "string" || !capabilityWords.includes(capability)) {
              problems.push(`${where}.capabilities 里的 "${String(capability)}" 不在 ${face ?? "该面"} 的词表里（允许：${capabilityWords.join(" / ")}）`);
              continue;
            }
            if (!caps.includes(capability)) caps.push(capability);
          }
          if (caps.length > 0) contributionCapabilities = caps;
        }
        if (kind && endpoint && contributionCapabilities) {
          cleaned.push({ face: entry.face as ManifestContributionFace, kind, ...(typeof entry.title === "string" && entry.title.trim() !== "" ? { title: entry.title.trim() } : {}), endpoint, capabilities: contributionCapabilities });
        } else {
          problems.push(`${where} 不完整：需要 face + kind + endpoint + capabilities 全部合法才生效`);
        }
      }
      const seenKinds = new Set<string>();
      for (const item of cleaned) {
        if (seenKinds.has(item.kind)) problems.push(`${rel}：contributes 里 kind "${item.kind}" 重复声明`);
        seenKinds.add(item.kind);
      }
      if (problems.length === 0 || cleaned.length > 0) contributes = cleaned.length > 0 ? cleaned : undefined;
    }
  }
  // S1：能力声明——closed 词表；「声明 ↔ 源码使用」对账在 analyzeProjectPlugins
  let capabilities: ManifestCapability[] | undefined;
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0) {
      problems.push(`${rel}：capabilities 必须是非空数组（词表：${MANIFEST_CAPABILITIES.join(" / ")}）`);
    } else {
      const cleaned: ManifestCapability[] = [];
      for (const item of raw.capabilities) {
        if (typeof item !== "string" || !MANIFEST_CAPABILITIES.includes(item as ManifestCapability)) {
          problems.push(`${rel}：capabilities 里的 "${String(item)}" 不在词表里（允许：${MANIFEST_CAPABILITIES.join(" / ")}）`);
          continue;
        }
        if (!cleaned.includes(item as ManifestCapability)) cleaned.push(item as ManifestCapability);
      }
      if (cleaned.length === 0) {
        problems.push(`${rel}：capabilities 没有一个合法词（词表：${MANIFEST_CAPABILITIES.join(" / ")}）`);
      } else if (plugins.length === 0) {
        problems.push(`${rel}：capabilities 声明了但没有 plugins（能力是给插件的，先声明插件）`);
      } else {
        capabilities = cleaned;
      }
    }
  }
  // S2：依赖声明——结构在这里（非空清单 id、不自依赖）；存在性/状态/环在 resolveExtensionOrder
  let dependencies: string[] | undefined;
  if (raw.dependencies !== undefined) {
    if (!Array.isArray(raw.dependencies)) {
      problems.push(`${rel}：dependencies 必须是清单 id 数组（如 ["business.helper"]）`);
    } else {
      const cleaned: string[] = [];
      for (const item of raw.dependencies) {
        const dep = typeof item === "string" ? item.trim() : "";
        if (!dep || !MANIFEST_ID_RE.test(dep)) {
          problems.push(`${rel}：dependencies 里的 "${String(item)}" 不是合法清单 id`);
          continue;
        }
        if (dep === id) {
          problems.push(`${rel}：dependencies 不能包含自己（自依赖即环）`);
          continue;
        }
        if (!cleaned.includes(dep)) cleaned.push(dep);
      }
      if (cleaned.length > 0) dependencies = cleaned;
    }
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
  return {
    problems,
    manifest: {
      id,
      scope: scopeEntry,
      file: rel,
      enabled,
      plugins,
      api,
      ...(hostApi !== undefined ? { hostApi } : {}),
      ...(trust ? { trust } : {}),
      ...(contributes ? { contributes } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(dependencies ? { dependencies } : {}),
      ...(permissions ? { permissions } : {}),
      ...(typeof raw.note === "string" ? { note: raw.note } : {}),
    },
  };
}

/** 清单级只读视图（extensionCli 用；结构 problems 在这里，语义 problems 走 analyzeProjectPlugins）。 */
export function listProjectExtensionManifests(projectDir: string): {
  mode: "manifest" | "legacy";
  manifests: ExtensionManifest[];
  problems: string[];
} {
  const scan = scanProjectExtensions(projectDir);
  return { mode: scan.mode, manifests: scan.manifests, problems: scan.problems };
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
    // S10：基础版不含插件机制——legacy 模式自动装载全部 server 脚本同样要授权
    const legacyServer = scripts.filter((script) => script.surface === "server");
    if (legacyServer.length > 0) {
      const entitlements = resolveEntitlements();
      if (!entitlements.claims.has("extension.scripts")) {
        problems.push({
          code: "PLUGIN_ENTITLEMENT_REQUIRED",
          message: `检测到 ${legacyServer.length} 个 server 脚本（.modu/scripts/），装载插件需要授权 extension.scripts（当前档位 ${entitlements.tier}；基础版不含插件机制）`,
        });
      }
    }
    return {
      mode: "legacy",
      plugins: new Set(scripts.filter((script) => script.surface === "server").map((script) => script.name)),
      pluginFiles,
      disabled: new Set(),
      declared: new Map(),
      permissions: new Map(),
      capabilities: new Map(),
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

  // S3a：宿主 API 双向握手——清单声明的宿主版本与宿主不符 → 拒（宿主先升级，或清单调低声明）
  for (const manifest of extensions.manifests) {
    if (manifest.hostApi !== undefined && manifest.hostApi !== PLUGIN_HOST_API_VERSION) {
      problems.push({
        code: "PLUGIN_HOST_API_MISMATCH",
        message: `清单 ${manifest.id} 声明需要宿主 API ${manifest.hostApi}，宿主只提供 ${PLUGIN_HOST_API_VERSION}（先升级宿主，或调低清单 hostApi）`,
      });
    }
  }

  // S1（contribution-face.md）：贡献块跨清单一致性——同一 kind 只能由一个启用清单登记
  // （清单内重复在结构校验里报；内置 kind 冲突也在结构校验里报——这里只判跨清单）
  {
    const contributed = new Map<string, string>();
    const flowEngines: Array<{ kind: string; manifestId: string }> = [];
    for (const manifest of extensions.manifests) {
      if (!manifest.enabled) continue;
      for (const item of manifest.contributes ?? []) {
        if (item.face === "flow-engine") {
          flowEngines.push({ kind: item.kind, manifestId: manifest.id });
          continue;
        }
        const owner = contributed.get(item.kind);
        if (owner) {
          problems.push({
            code: "PLUGIN_CONTRIBUTION_INVALID",
            message: `kind "${item.kind}" 同时被清单 ${owner} 与 ${manifest.id} 登记——一个 kind 只允许一个启用清单（同一端点请合并清单）`,
          });
          continue;
        }
        contributed.set(item.kind, manifest.id);
      }
    }
    // flow-engine 面：每应用至多一个启用声明（未声明 = 零存在；多个 = 所有权不明，fail-closed）
    if (flowEngines.length > 1) {
      problems.push({
        code: "PLUGIN_CONTRIBUTION_INVALID",
        message: `flow-engine 面每应用至多一个启用声明——${flowEngines.map((item) => `${item.manifestId}(${item.kind})`).join(" 与 ")} 同时登记`,
      });
    }
  }
  // S1：能力声明 ↔ 源码使用 对账（文本级，词表见 MANIFEST_CAPABILITIES）。
  // 只对「文件存在且是 server」的插件做——文件缺失/非 server 已在上面单独报，别用 UNUSED 噪音叠错误。
  const capabilities = new Map<string, string[]>();
  for (const manifest of extensions.manifests) {
    if (!manifest.enabled || manifest.plugins.length === 0) continue;
    const declared = manifest.capabilities ?? [];
    const used = new Set<ManifestCapability>();
    let resolvedAny = false;
    for (const name of manifest.plugins) {
      const script = byName.get(name);
      if (!script || script.surface !== "server") continue;
      resolvedAny = true;
      if (/ctx\.db\b/.test(script.source)) used.add("db");
      if (/ctx\.call\s*\(/.test(script.source)) used.add("call");
      if (declared.length > 0) capabilities.set(name, [...declared]);
    }
    if (!resolvedAny) continue;
    for (const cap of declared) {
      if (!used.has(cap)) {
        problems.push({
          code: "PLUGIN_CAPABILITY_UNUSED",
          message: `清单 ${manifest.id} 声明能力 "${cap}" 但插件源码未使用——声明要能对上实现（capabilities 是治理面，不是占位符）`,
        });
      }
    }
    for (const cap of used) {
      if (!declared.includes(cap)) {
        problems.push({
          code: "PLUGIN_CAPABILITY_UNDECLARED",
          message: `清单 ${manifest.id} 的插件源码使用了宿主能力 "${cap}"（${cap === "db" ? "ctx.db" : "ctx.call(integrationId)"}）但未在 capabilities 声明——声明 ↔ 实现不一致`,
        });
      }
    }
  }

  // S2：依赖解析（存在性 / 状态一致 / 无环 ADP）——全部清单收齐后统一判
  const depResult = resolveExtensionOrder(
    extensions.manifests.map((manifest) => ({
      id: manifest.id,
      file: manifest.file,
      enabled: manifest.enabled,
      dependencies: manifest.dependencies ?? [],
    })),
  );
  problems.push(...depResult.problems);

  // S10（edition-boundary「可插拔商业分层」）：授权判定——机制在 base、授权在 pro。
  // 单一判定源：check / serve / precheck 都调本函数，授权错误与坏清单同一口径 fail-closed。
  {
    const entitlements = resolveEntitlements();
    if (plugins.size > 0 && !entitlements.claims.has("extension.scripts")) {
      problems.push({
        code: "PLUGIN_ENTITLEMENT_REQUIRED",
        message: `启用清单装载了 ${plugins.size} 个项目脚本，需要授权 extension.scripts（当前档位 ${entitlements.tier}；基础版不含插件机制）`,
      });
    }
    for (const manifest of extensions.manifests) {
      if (!manifest.enabled) continue;
      if (manifest.trust === "signed" && !entitlements.claims.has("extension.signed")) {
        problems.push({
          code: "PLUGIN_ENTITLEMENT_REQUIRED",
          message: `清单 ${manifest.id} 使用 signed 信任档（进程内签名插件），需要授权 extension.signed（当前档位 ${entitlements.tier}；T1 未签名脚本不受限）`,
        });
      }
      for (const item of manifest.contributes ?? []) {
        const claim = item.face === "flow-engine" ? "contribution.flow-engine" : "contribution.datasource";
        if (!entitlements.claims.has(claim)) {
          problems.push({
            code: "PLUGIN_ENTITLEMENT_REQUIRED",
            message: `清单 ${manifest.id} 登记 ${item.face} 面 kind "${item.kind}"，需要授权 ${claim}（当前档位 ${entitlements.tier}）`,
          });
        }
      }
    }
  }
  // S3c：信任档位签名校验——enabled 且 trust:"signed" 的清单必须有 <清单>.sig，
  // 且能用 project.json 的 trustKeys 验过（无钥可验 = fail-closed）。只查 enabled：
  // 关闭的清单不装载，签名不参与运行。
  const trustKeys = readExtensionTrustKeys(projectDir);
  for (const manifest of extensions.manifests) {
    if (!manifest.enabled || manifest.trust !== "signed") continue;
    const sidecar = path.join(projectDir, `${manifest.file}.sig`);
    if (!existsSync(sidecar)) {
      problems.push({
        code: "PLUGIN_TRUST_UNSIGNED",
        message: `清单 ${manifest.id} 声明 trust:"signed" 但缺签名文件 ${manifest.file}.sig（用 modu extension sign 生成，或改回 pack/external 档）`,
      });
      continue;
    }
    if (trustKeys.length === 0) {
      problems.push({
        code: "PLUGIN_TRUST_UNVERIFIED",
        message: `清单 ${manifest.id} 是 signed 档，但项目 project.json 未配置 trustKeys（Ed25519 公钥 base64 数组）——无钥可验，fail-closed`,
      });
      continue;
    }
    const verdict = verifyExtensionSignature(
      projectDir,
      { manifestRel: manifest.file, scriptRels: manifest.plugins.map((name) => `.modu/scripts/${name}.js`) },
      readFileSync(sidecar, "utf8"),
      trustKeys,
    );
    if (!verdict.ok) {
      problems.push({
        code: "PLUGIN_TRUST_INVALID",
        message: `清单 ${manifest.id} 的签名验证失败：${verdict.reason ?? "未知原因"}（改了清单或脚本后要重新 modu extension sign）`,
      });
    }
  }

  return { mode: "manifest", plugins, pluginFiles, disabled, declared, permissions, capabilities, problems };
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
