// @ts-nocheck —— pack 格式/签名校验（安装生命周期在 MESA Pro，本文件不再含安装器）
/**
 * Pack v1 base surface: manifest/contribution validation and detached signature verification.
 * Install/upgrade/rollback/disable/enable/remove live in MESA Pro (`mesa-pack`); the stubs below
 * keep platform evidence anchors stable while making the split explicit.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPackDirSignature } from "./signature.ts";

const ROOT_CONTRIBUTIONS = new Set(["models", "menus", "commands", "rules", "machines", "approvals", "integrations", "schedules", "iam", "system", "theme", "datasources", "hooks"]);
const TARGET_FILE = {
  models: "models.json", menus: "menus.json", commands: "commands.json", rules: "rules.json",
  machines: "machines.json", approvals: "approvals.json", integrations: "integrations.json",
  schedules: "schedules.json", iam: "iam.json", system: "system.json", theme: "theme.json",
  datasources: "datasources.json", hooks: "hooks.json",
};
const PACK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PRO_ONLY = "PACK_PRO_ONLY：pack 安装/升级/回滚在 MESA Pro（mesa-pack）；base 只做 validate/verify";

function readJson(file) { return JSON.parse(readFileSync(file, "utf8")); }

function safeRel(raw, label) {
  const value = String(raw ?? "");
  if (!value || path.isAbsolute(value) || value.includes("..") || value.includes("\\")) {
    throw new Error(`${label} 必须是包内相对路径（不允许绝对路径/..）：${value}`);
  }
  return value;
}

function readManifest(packDir) {
  const file = path.join(packDir, "pack.json");
  if (!existsSync(file)) throw new Error(`缺少 pack.json：${file}`);
  const raw = readJson(file);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("pack.json 必须是对象");
  if (raw.version !== 1) throw new Error("pack.json version 必须是 1");
  if (raw.sealed !== undefined && typeof raw.sealed !== "boolean") throw new Error("pack.sealed 必须是布尔值");
  if (raw.minPlatform !== undefined && (typeof raw.minPlatform !== "string" || !/^\d+\.\d+\.\d+$/.test(raw.minPlatform))) throw new Error("pack.minPlatform 必须是 x.y.z 版本号");
  if (typeof raw.id !== "string" || !/^[a-z][a-z0-9_.-]*$/.test(raw.id)) throw new Error(`pack.id 非法：${raw.id}`);
  if (typeof raw.title !== "string" || !raw.title.trim()) throw new Error("pack.title 不能为空");
  if (typeof raw.packVersion !== "string" || !raw.packVersion.trim()) throw new Error("pack.packVersion 不能为空");
  if (raw.kind !== undefined && !["data", "binding"].includes(raw.kind)) throw new Error("pack.kind 只支持 data / binding");
  if (raw.kind === "binding") {
    if (!Array.isArray(raw.bindings) || raw.bindings.length === 0) throw new Error("binding pack 必须声明非空 bindings");
  } else if (!raw.contributions || typeof raw.contributions !== "object" || Array.isArray(raw.contributions)) {
    throw new Error("pack.contributions 必须是对象");
  }
  if (raw.requires !== undefined && (typeof raw.requires !== "object" || Array.isArray(raw.requires))) throw new Error("pack.requires 必须是对象");
  return raw;
}

function planOf(packDir, manifest) {
  if (manifest.kind === "binding" && manifest.contributions === undefined) return [];
  const plan = [];
  const seen = new Set();
  const add = (fromRel, toRel) => {
    const from = path.join(packDir, safeRel(fromRel, "contribution"));
    if (!existsSync(from) || !statSync(from).isFile()) throw new Error(`贡献文件不存在：${fromRel}`);
    if (seen.has(toRel)) throw new Error(`目标路径重复：${toRel}`);
    seen.add(toRel);
    plan.push({ from, to: toRel });
  };
  for (const [key, value] of Object.entries(manifest.contributions ?? {})) {
    if (ROOT_CONTRIBUTIONS.has(key)) {
      if (typeof value !== "string") throw new Error(`contributions.${key} 必须是文件路径字符串`);
      add(value, TARGET_FILE[key]);
    } else if (key === "specs" || key === "pages") {
      if (!Array.isArray(value)) throw new Error(`contributions.${key} 必须是数组`);
      for (const item of value) {
        const rel = safeRel(item, `contributions.${key}`);
        add(rel, `specs/${path.basename(rel)}`);
      }
    } else if (key === "seeds" || key === "tests") {
      if (!Array.isArray(value)) throw new Error(`contributions.${key} 必须是数组`);
      for (const item of value) {
        const rel = safeRel(item, `contributions.${key}`);
        add(rel, key === "seeds" ? `seeds/${path.basename(rel)}` : `tests/${rel.replace(/^tests\//, "")}`);
      }
    } else if (key === "scripts" || key === "extensions" || key === "plugins") {
      throw new Error("PACK_PLUGIN_UNSUPPORTED：数据包 v1 不携带项目插件/启用清单");
    } else {
      throw new Error(`未知贡献类型：${key}`);
    }
  }
  for (const item of plan) {
    if (!item.to.startsWith("specs/")) continue;
    let spec;
    try { spec = JSON.parse(readFileSync(item.from, "utf8")); }
    catch (error) { throw new Error(`PACK_SPEC_INVALID：${item.to} 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`); }
    if (spec?.version !== 2 || typeof spec.id !== "string" || !spec.id || typeof spec.root !== "string" || !spec.elements || typeof spec.elements !== "object" || Array.isArray(spec.elements)) {
      throw new Error(`PACK_SPEC_INVALID：${item.to} 缺少 version:2/id/root/elements（只做结构预检）`);
    }
  }
  if (plan.length === 0 && manifest.kind !== "binding") throw new Error("contributions 为空：至少贡献一个文件");
  return plan;
}

export function validatePackCore(packDir) {
  const manifest = readManifest(packDir);
  const plan = planOf(packDir, manifest);
  return { ok: true, id: manifest.id, kind: manifest.kind ?? "data", packVersion: manifest.packVersion, files: plan.map((item) => item.to), bindings: Array.isArray(manifest.bindings) ? manifest.bindings : [] };
}

function validate(packDir, json) {
  try {
    const result = validatePackCore(packDir);
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`✓ pack ${result.id}@${result.packVersion} 合法（${result.files.length} 个文件）`);
      for (const file of result.files) console.log(`  - ${file}`);
    }
    return true;
  } catch (error) {
    if (json) { console.log(JSON.stringify({ ok: false, error: error.message }, null, 2)); process.exitCode = 1; }
    else console.error(`✗ ${error.message}`);
    process.exitCode = 1;
    return false;
  }
}

function verifyPack(packDir, publicKey, signature, json) {
  const result = verifyPackDirSignature(packDir, publicKey, signature);
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (result.ok) console.log(`✓ pack 签名有效（${result.files?.length ?? 0} 个文件，${result.createdAt}）`);
  else console.error(`✗ ${result.reason}`);
  if (!result.ok) process.exitCode = 1;
  return result.ok;
}

export async function runPackCli(argv) {
  const [command, ...rest] = argv;
  const json = rest.includes("--json");
  const args = rest.filter((arg) => arg !== "--json");
  if (command === "validate") {
    if (!args[0]) { console.error("用法：modu pack validate <packDir> [--json]"); process.exitCode = 2; }
    else validate(path.resolve(args[0]), json);
    return;
  }
  if (command === "verify") {
    const pkIndex = args.indexOf("--public-key");
    const publicKey = pkIndex >= 0 ? args[pkIndex + 1] : undefined;
    const sigIndex = args.indexOf("--signature");
    const signature = sigIndex >= 0 ? args[sigIndex + 1] : "pack.sig";
    if (!args[0] || !publicKey) { console.error("用法：modu pack verify <packDir> --public-key <base64> [--signature <file>] [--json]"); process.exitCode = 2; }
    else verifyPack(path.resolve(args[0]), publicKey, signature, json);
    return;
  }
  console.error("MESA Pro 承载 pack 安装/升级/回滚/停用/启用/移除；base 只保留 pack validate / pack verify。\n安装与生命周期请用 mesa-pack（MESA Pro）。");
  process.exitCode = 2;
}

/* ------------------------------------------------------------------ Pro-only stubs
 * Keep named anchors for platform claims/evidence; these are not base capabilities.
 * The real implementation lives in mesa-pro/src/pack/engine.mjs.
 */
export function planPack() { throw new Error(PRO_ONLY); }
export function applyPackCore() { throw new Error(PRO_ONLY); }
export function apply() { throw new Error(PRO_ONLY); }
export function upgrade() { throw new Error(PRO_ONLY); }
export function rollback() { throw new Error(PRO_ONLY); }
export function removePack() { throw new Error(PRO_ONLY); }
export function checkMinPlatform() { throw new Error(PRO_ONLY); }
export function mergeJson() { throw new Error(PRO_ONLY); }
void PACK_ROOT;
