// @ts-nocheck —— pack 格式/签名校验（安装生命周期在 MESA Pro，本文件不再含安装器）
/**
 * Pack v1 base surface: manifest/contribution validation and detached signature verification.
 * Install/upgrade/rollback/disable/enable/remove live in MESA Pro (`mesa-pack`); the stubs below
 * keep platform evidence anchors stable while making the split explicit.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRecipeOrder, type RecipeGraphNode, type RecipeGraphProblem } from "./recipe.ts";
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

const RECIPE_GATES = new Set(["check", "test"]);

/**
 * S7 配方段校验（extension-model.md §5：配方 = 内核 pin + 插件集 pin + IR 模板 + 种子 + 门禁 + 签名）。
 * 插件集是**引用**（{ packId, packVersion }，钉版）而非携带——组合而非继承；携带代码仍被
 * PACK_PLUGIN_UNSUPPORTED 拒（contributions 的 scripts/extensions/plugins 白名单不变）。
 * 验收门禁 closed 词表且两把全开：没门禁的组合不是配方，是目录。
 */
function validateRecipeSection(raw) {
  const section = raw.recipe;
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    throw new Error("recipe pack 必须声明 recipe 段（{ plugins?, recipes?, gates }）");
  }
  if (section.plugins !== undefined) {
    if (!Array.isArray(section.plugins)) throw new Error("recipe.plugins 必须是数组（{ packId, packVersion } 列表）");
    const seen = new Set();
    for (const item of section.plugins) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("recipe.plugins 每项必须是对象（{ packId, packVersion }）");
      if (typeof item.packId !== "string" || !/^[a-z][a-z0-9_.-]*$/.test(item.packId)) throw new Error(`recipe.plugins packId 非法：${String(item.packId)}`);
      if (typeof item.packVersion !== "string" || !item.packVersion.trim()) throw new Error(`recipe.plugins.${item.packId} 缺 packVersion pin（配方必须钉版本）`);
      if (seen.has(item.packId)) throw new Error(`recipe.plugins 重复引用：${item.packId}`);
      seen.add(item.packId);
    }
  }
  if (section.recipes !== undefined) {
    if (!Array.isArray(section.recipes)) throw new Error("recipe.recipes 必须是 recipe.* 清单 id 数组");
    const seen = new Set();
    for (const item of section.recipes) {
      if (typeof item !== "string" || !/^recipe\.[a-z][a-z0-9_.-]*$/.test(item)) throw new Error(`recipe.recipes 项非法（必须 recipe.* 清单 id）：${String(item)}`);
      if (item === raw.id) throw new Error("recipe.recipes 不能包含自己（自依赖即环）");
      if (seen.has(item)) throw new Error(`recipe.recipes 重复引用：${item}`);
      seen.add(item);
    }
  }
  const gates = section.gates;
  if (!gates || typeof gates !== "object" || Array.isArray(gates)) throw new Error("recipe.gates 必须是对象（{ check: true, test: true }）");
  for (const key of Object.keys(gates)) {
    if (!RECIPE_GATES.has(key)) throw new Error(`recipe.gates 未知门禁：${key}（允许 check / test）`);
    if (gates[key] !== true) throw new Error(`recipe.gates.${key} 必须是 true（配方必须自带验收门禁）`);
  }
  if (gates.check !== true || gates.test !== true) throw new Error("recipe.gates 必须同时包含 check:true 与 test:true（配方必须自带验收门禁）");
}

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
  if (raw.kind !== undefined && !["data", "binding", "recipe"].includes(raw.kind)) throw new Error("pack.kind 只支持 data / binding / recipe");
  if (raw.kind === "binding") {
    if (!Array.isArray(raw.bindings) || raw.bindings.length === 0) throw new Error("binding pack 必须声明非空 bindings");
  } else if (raw.kind === "recipe") {
    // S7：配方 = contributions（IR 模板/种子，可空=纯组合）+ recipe 段（插件集 pin / 子配方引用 / 验收门禁）
    validateRecipeSection(raw);
  } else if (!raw.contributions || typeof raw.contributions !== "object" || Array.isArray(raw.contributions)) {
    throw new Error("pack.contributions 必须是对象");
  }
  if (raw.requires !== undefined && (typeof raw.requires !== "object" || Array.isArray(raw.requires))) throw new Error("pack.requires 必须是对象");
  return raw;
}

function planOf(packDir, manifest) {
  if ((manifest.kind === "binding" || manifest.kind === "recipe") && manifest.contributions === undefined) return [];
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
  if (plan.length === 0 && manifest.kind !== "binding" && manifest.kind !== "recipe") throw new Error("contributions 为空：至少贡献一个文件");
  return plan;
}

export function validatePackCore(packDir) {
  const manifest = readManifest(packDir);
  const plan = planOf(packDir, manifest);
  return { ok: true, id: manifest.id, kind: manifest.kind ?? "data", packVersion: manifest.packVersion, files: plan.map((item) => item.to), bindings: Array.isArray(manifest.bindings) ? manifest.bindings : [], ...(manifest.kind === "recipe" ? { recipe: manifest.recipe } : {}) };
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
  if (command === "recipes") {
    // S7：配方图只读校验（组合无环；先逐包跑完整 validate，再对 kind:"recipe" 建图）
    const dirs = args.filter((arg) => !arg.startsWith("--"));
    if (dirs.length === 0) { console.error("用法：modu pack recipes <packDir>... [--json]"); process.exitCode = 2; return; }
    const problems = [];
    const packs = [];
    for (const dir of dirs) {
      try {
        const core = validatePackCore(path.resolve(dir));
        packs.push(core);
      } catch (error) {
        problems.push({ code: "RECIPE_PACK_INVALID", message: `${path.resolve(dir)}：${error.message}` });
      }
    }
    const graph = resolveRecipeOrder(packs as RecipeGraphNode[]);
    problems.push(...(graph.problems as RecipeGraphProblem[]));
    if (json) console.log(JSON.stringify({ ok: problems.length === 0, order: graph.order, problems }, null, 2));
    else {
      console.log(`配方图：${packs.length} 个 pack（${packs.filter((pack) => pack.kind === "recipe").length} 条配方）`);
      for (const id of graph.order) console.log(`  - ${id}`);
      for (const problem of problems) console.error(`  ✗ [${problem.code}] ${problem.message}`);
    }
    if (problems.length > 0) process.exitCode = 1;
    return;
  }
  console.error("MESA Pro 承载 pack 安装/升级/回滚/停用/启用/移除；base 只保留 pack validate / pack verify。\n安装与生命周期请用 mesa-pack（MESA Pro）。");
  process.exitCode = 2;
}
