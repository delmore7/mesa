// @ts-nocheck —— 逐字节搬迁自 scripts/modu-pack.mjs（行为零漂移优先），类型化留待后续。
/**
 * 数据包（solution pack）v1 —— **单一实现**（任务卡 O 第 1 步：仓库态与安装态共用）。
 *
 * 边界（docs/requirements/zero-code-capability-roadmap.md §5.2）：
 *  - 包只含配置（models/menus/commands/rules/... + specs/seeds/tests），不含可执行代码；
 *  - apply 是**模板铺底**：目标已存在且内容不同 → 默认拒绝（要覆盖加 --force），
 *    先备份再写，写 packs.lock.json 与审计；
 *  - 不做运行时 live merge（--merge 例外）、不做依赖求解。
 *
 * 载体：`scripts/modu-pack.mjs`（仓库态 thin wrapper）、`modu-server/src/cli.ts` 的 `pack` 动词
 * （安装态/二进制）、MCP `pack_validate`/`pack_apply`（结构化调用 validatePackCore/applyPackCore）。
 *
 */

import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { canonicalForHash } from "../proposal/changeSet.ts";
import { verifyPackDirSignature } from "./signature.ts";
import { validateBindingDeclarations } from "../bindings/registry.ts";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT_CONTRIBUTIONS = new Set(["models", "menus", "commands", "rules", "machines", "approvals", "integrations", "schedules", "iam", "system", "theme", "datasources", "hooks"]);
const TARGET_FILE = {
  models: "models.json",
  menus: "menus.json",
  commands: "commands.json",
  rules: "rules.json",
  machines: "machines.json",
  approvals: "approvals.json",
  integrations: "integrations.json",
  schedules: "schedules.json",
  iam: "iam.json",
  system: "system.json",
  theme: "theme.json",
  datasources: "datasources.json",
  hooks: "hooks.json",
};

function fail(message) {
  console.error(`✗ ${message}`);
  process.exitCode = 1;
  return false;
}
function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}
function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
/** 骨架新建出的空配置（[] / {}）不算项目资产：允许 pack 直接铺底，不要求 --force */
function isEmptyJsonFile(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return (Array.isArray(value) && value.length === 0) || (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
  } catch {
    return false;
  }
}

function safeRel(raw, label) {
  const value = String(raw ?? "");
  if (!value || path.isAbsolute(value) || value.includes("..") || value.includes("\\")) {
    throw new Error(`${label} 必须是包内相对路径（不允许绝对路径/..）：${value}`);
  }
  return value;
}
const PACK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
function platformVersion() {
  if (process.env.MODU_PLATFORM_VERSION) return process.env.MODU_PLATFORM_VERSION;
  try { return String(JSON.parse(readFileSync(path.join(PACK_ROOT, "package.json"), "utf8")).version ?? "0.0.0"); } catch { return "0.0.0"; }
}
function compareSemver(a, b) {
  const parse = (value) => String(value).split("-")[0].split(".").map((part) => Number(part) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0) ? 1 : -1;
  }
  return 0;
}

function checkMinPlatform(manifest) {
  if (!manifest.minPlatform) return;
  const current = platformVersion();
  if (compareSemver(current, manifest.minPlatform) < 0) {
    throw new Error(`PACK_MIN_PLATFORM：包 ${manifest.id} 要求平台 >= ${manifest.minPlatform}，当前 ${current}`);
  }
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
  if (raw.kind !== undefined && !["data", "binding"].includes(raw.kind)) throw new Error('pack.kind 只支持 data / binding');
  if (raw.kind === "binding") {
    if (!Array.isArray(raw.bindings) || raw.bindings.length === 0) throw new Error("binding pack 必须声明非空 bindings");
    if (raw.contributions !== undefined && (typeof raw.contributions !== "object" || Array.isArray(raw.contributions))) throw new Error("pack.contributions 必须是对象");
  } else if (!raw.contributions || typeof raw.contributions !== "object" || Array.isArray(raw.contributions)) throw new Error("pack.contributions 必须是对象");
  if (raw.requires !== undefined) {
    if (!raw.requires || typeof raw.requires !== "object" || Array.isArray(raw.requires)) throw new Error("pack.requires 必须是对象");
    for (const key of ["packs", "features"]) {
      const value = raw.requires[key];
      if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === ""))) {
        throw new Error(`pack.requires.${key} 必须是字符串数组`);
      }
    }
  }
  const bindingErrors = validateBindingDeclarations(raw.bindings);
  if (bindingErrors.length > 0) throw new Error(`pack.bindings 校验失败：${bindingErrors.join("；")}`);
  return raw;
}

/** 包 → [{from,to}]（to 相对 .modu/） */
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
  const contributions = manifest.contributions;
  for (const key of Object.keys(contributions)) {
    if (ROOT_CONTRIBUTIONS.has(key)) {
      const value = contributions[key];
      if (typeof value !== "string") throw new Error(`contributions.${key} 必须是文件路径字符串`);
      add(value, TARGET_FILE[key]);
      continue;
    }
    if (key === "specs" || key === "pages") {
      if (!Array.isArray(contributions[key])) throw new Error(`contributions.${key} 必须是数组`);
      for (const item of contributions[key]) {
        const fromRel = safeRel(item, `contributions.${key}`);
        add(fromRel, `specs/${path.basename(fromRel)}`);
      }
      continue;
    }
    if (key === "seeds") {
      if (!Array.isArray(contributions.seeds)) throw new Error("contributions.seeds 必须是数组");
      for (const item of contributions.seeds) {
        const fromRel = safeRel(item, "contributions.seeds");
        add(fromRel, `seeds/${path.basename(fromRel)}`);
      }
      continue;
    }
    if (key === "tests") {
      if (!Array.isArray(contributions.tests)) throw new Error("contributions.tests 必须是数组");
      for (const item of contributions.tests) {
        const fromRel = safeRel(item, "contributions.tests");
        add(fromRel, `tests/${fromRel.replace(/^tests\//, "")}`);
      }
      continue;
    }
    /*
     * 插件与启用清单是**进程内代码/治理清单**，随项目目录部署，不走数据包铺底（L162 定口径）。
     * 报专用错误码而不是「未知贡献类型」：后者会让人以为只是漏了 key、换个名字再试。
     */
    if (key === "scripts" || key === "extensions" || key === "plugins") {
      throw new Error(
        "PACK_PLUGIN_UNSUPPORTED：数据包 v1 不携带项目插件/启用清单（.modu/scripts、.modu/extensions）——" +
          "插件是进程内代码，随项目目录部署；要跨项目复用代码请走 T2 进程外适配器（rest 数据源 / Embed 页）",
      );
    }
    throw new Error(`未知贡献类型：${key}（支持 ${[...ROOT_CONTRIBUTIONS].join("/")}/specs/seeds/tests）`);
  }
  // 包内 PageSpec 结构预检（不替代 modu validate：完整 catalog 校验留到项目 check）
  for (const item of plan) {
    if (!item.to.startsWith("specs/")) continue;
    let spec;
    try { spec = JSON.parse(readFileSync(item.from, "utf8")); }
    catch (error) { throw new Error(`PACK_SPEC_INVALID：${item.to} 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`); }
    const shape = spec && typeof spec === "object" && !Array.isArray(spec) ? spec : {};
    if (shape.version !== 2 || typeof shape.id !== "string" || shape.id === "" || typeof shape.root !== "string" || !shape.elements || typeof shape.elements !== "object" || Array.isArray(shape.elements)) {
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
    if (json) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
      process.exitCode = 1;
    } else fail(error.message);
    return false;
  }
}

/** 直接依赖：另一 pack 已应用 + project.features 已启用；不做传递求解 */
function checkRequires(projectDir, manifest) {
  const requires = manifest.requires ?? {};
  const preqs = requires.packs ?? [];
  const features = requires.features ?? [];
  const lockFile = path.join(projectDir, ".modu", "packs.lock.json");
  const lock = existsSync(lockFile) ? readJson(lockFile) : { packs: {} };
  const missingPacks = preqs.filter((id) => !lock.packs?.[id]);
  if (missingPacks.length > 0) throw new Error(`PACK_REQUIRES_MISSING：缺少依赖 pack：${missingPacks.join("、")}（先 apply 依赖包）`);
  const projectFile = path.join(projectDir, ".modu", "project.json");
  const project = existsSync(projectFile) ? readJson(projectFile) : {};
  const enabled = Array.isArray(project.features) ? project.features : [];
  const missingFeatures = features.filter((id) => !enabled.includes(id));
  if (missingFeatures.length > 0) throw new Error(`PACK_FEATURE_MISSING：项目未启用 features：${missingFeatures.join("、")}`);
}

/** 计算目标文件差异（只读，不写盘） */
function planPack(packDir, projectDir) {
  const manifest = readManifest(packDir);
  checkMinPlatform(manifest);
  checkRequires(projectDir, manifest);
  const plan = planOf(packDir, manifest);
  const moduDir = path.join(projectDir, ".modu");
  const lockFile = path.join(moduDir, "packs.lock.json");
  const lock = existsSync(lockFile) ? readJson(lockFile) : { version: 1, packs: {} };
  const locked = lock.packs?.[manifest.id]?.files ?? {};
  const ownersOf = (target) => Object.entries(lock.packs ?? {})
    .filter(([id, entry]) => id !== manifest.id && entry?.files && target in entry.files)
    .map(([id, entry]) => ({ id, packVersion: entry.packVersion ?? null }));
  const changes = plan.map((item) => {
    const target = path.join(moduDir, item.to);
    const sourceHash = sha256(item.from);
    const targetHash = existsSync(target) ? sha256(target) : null;
    const lockedHash = locked[item.to] ?? null;
    const action = targetHash === null ? "add" : targetHash === sourceHash ? "same" : "modify";
    return { path: item.to, action, sourceHash, targetHash, lockedHash, localModified: targetHash !== null && lockedHash !== null && targetHash !== lockedHash, owners: ownersOf(item.to) };
  });
  const planned = new Set(plan.map((item) => item.to));
  const removed = Object.keys(locked).filter((file) => !planned.has(file)).map((file) => {
    const target = path.join(moduDir, file);
    const targetHash = existsSync(target) ? sha256(target) : null;
    return { path: file, targetHash, lockedHash: locked[file], localModified: targetHash !== null && targetHash !== locked[file] };
  });
  return { manifest, plan, moduDir, lock, lockFile, changes, removed };
}

const CHANGE_KIND = {
  models: "model",
  menus: "menu",
  commands: "logic",
  rules: "logic",
  machines: "logic",
  integrations: "logic",
  schedules: "schedule",
  iam: "iam",
  theme: "theme",
  datasources: "datasource",
  hooks: "logic",
};

function buildChangeSet(result) {
  const items = [];
  const unsupported = [];
  for (const item of result.plan) {
    const rel = item.to;
    const root = rel.split("/")[0];
    const base = root.replace(/\.json$/, "");
    const kind = rel.startsWith("specs/") ? "page" : CHANGE_KIND[base];
    if (!kind) { unsupported.push(rel); continue; }
    let after;
    try { after = JSON.parse(readFileSync(item.from, "utf8")); } catch { unsupported.push(rel); continue; }
    const target = `.modu/${rel}`;
    const targetFile = path.join(result.moduDir, rel);
    let before = null;
    if (existsSync(targetFile)) {
      try {
        before = `sha256:${createHash("sha256").update(canonicalForHash(JSON.parse(readFileSync(targetFile, "utf8"))), "utf8").digest("hex")}`;
      } catch {
        before = `sha256:${sha256(targetFile)}`;
      }
    }
    items.push({ kind, target, beforeHash: before, after });
  }
  return {
    version: 1,
    id: `cs-pack-${result.manifest.id.replace(/[^a-z0-9]+/g, "-")}-${Date.now()}`,
    title: `数据包 ${result.manifest.id}@${result.manifest.packVersion}`,
    author: { kind: "human", id: "modu-pack" },
    createdAt: new Date().toISOString(),
    status: "draft",
    items,
    unsupported,
  };
}

async function printPlan(result, json, changesetPath, submit, projectDir) {
  const changeset = (changesetPath || submit) ? buildChangeSet(result) : null;
  let proposal = null;
  if (submit) {
    if (!changeset) throw new Error("没有可提交的 ChangeSet");
    if (changeset.items.length === 0) throw new Error("没有可转成 ChangeSet 的变更项");
    // 提案写入依赖仓库态 proposalStore（modu-server）：按 PACK_ROOT 动态解析——
    // 安装态/二进制里该文件不存在，`--submit` 会明确报错（用 --changeset 输出文件代替）
    const { createProposal } = await import(pathToFileURL(path.join(PACK_ROOT, "modu-server/src/proposalStore.ts")).href);
    const created = createProposal(projectDir, { ...changeset, unsupported: undefined });
    if (!created.ok) throw new Error(`提案写入失败：${created.problems.join("；")}`);
    proposal = created.changeSet.id;
  }
  if (changesetPath) {
    if (changeset.items.length === 0) throw new Error("没有可转成 ChangeSet 的变更项");
    writeFileSync(path.resolve(changesetPath), `${JSON.stringify({ ...changeset, unsupported: undefined }, null, 2)}\n`);
  }
  if (json) {
    console.log(JSON.stringify({ ok: true, id: result.manifest.id, packVersion: result.manifest.packVersion, changes: result.changes, removed: result.removed, changeset: changesetPath ? path.resolve(changesetPath) : null, proposal, unsupported: changeset?.unsupported ?? [] }, null, 2));
    return true;
  }
  console.log(`plan ${result.manifest.id}@${result.manifest.packVersion}`);
  for (const change of result.changes) console.log(`  ${change.action.padEnd(7)} ${change.path}${change.localModified ? "（本地已改）" : ""}`);
  for (const item of result.removed) console.log(`  remove  ${item.path}${item.localModified ? "（本地已改，升级将保留）" : ""}`);
  const counts = result.changes.reduce((acc, item) => ({ ...acc, [item.action]: (acc[item.action] ?? 0) + 1 }), {});
  console.log(`  合计：${counts.add ?? 0} add · ${counts.modify ?? 0} modify · ${counts.same ?? 0} same · ${result.removed.length} remove`);
  if (proposal) console.log(`  提案：.modu/proposals/changes/${proposal}.json`);
  return true;
}

function upgrade(packDir, projectDir, allowBreaking, json) {
  try {
    const result = planPack(packDir, projectDir);
    const { manifest, plan, moduDir, lock, lockFile, changes, removed } = result;
    if (manifest.sealed === true) {
      const touched = [...changes.filter((item) => item.localModified), ...removed.filter((item) => item.localModified)];
      if (touched.length > 0) {
        throw new Error(`PACK_SEALED：包 ${manifest.id} 声明 sealed，项目改过的文件不允许被升级覆盖：${touched.map((item) => item.path).join("、")}`);
      }
    }
    if (removed.length > 0 && !allowBreaking) {
      throw new Error(`升级包含 ${removed.length} 个移除文件，需 --allow-breaking 明确确认：${removed.map((item) => item.path).join("、")}`);
    }
    const previousEntry = lock.packs?.[manifest.id] ? JSON.parse(JSON.stringify(lock.packs[manifest.id])) : null;
    const previousHistory = previousEntry?.history ?? [];
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = path.join(moduDir, ".backup", `pack-upgrade-${manifest.id}-${stamp}`);
    mkdirSync(backupDir, { recursive: true });
    const written = [];
    const deleted = [];
    const adopted = [];
    const backup = (rel) => {
      const target = path.join(moduDir, rel);
      if (!existsSync(target)) return;
      const dest = path.join(backupDir, rel);
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(target, dest);
    };
    for (const change of changes) {
      if (change.action === "same") continue;
      if (change.localModified) { adopted.push(change.path); continue; }
      backup(change.path);
      const item = plan.find((entry) => entry.to === change.path);
      const target = path.join(moduDir, change.path);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(item.from, target);
      written.push(change.path);
    }
    for (const item of removed) {
      if (item.localModified) { adopted.push(item.path); continue; }
      backup(item.path);
      rmSync(path.join(moduDir, item.path), { force: true });
      deleted.push(item.path);
    }
    lock.version = 1;
    lock.packs = { ...(lock.packs ?? {}) };
    const beforeEntry = previousEntry ? (({ history: _history, ...rest }) => rest)(previousEntry) : null;
    lock.packs[manifest.id] = {
      packVersion: manifest.packVersion,
      ...(manifest.kind === "binding" ? { kind: "binding", bindings: manifest.bindings } : { kind: "data" }),
      appliedAt: new Date().toISOString(),
      files: Object.fromEntries(plan.map((item) => [item.to, sha256(item.from)])),
      removed: deleted,
      adopted,
      localOverrides: adopted,
      history: [...previousHistory, {
        at: new Date().toISOString(),
        action: "upgrade",
        backup: path.relative(moduDir, backupDir),
        written,
        deleted,
        adopted,
        before: beforeEntry,
      }].slice(-20),
    };
    writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    const auditDir = path.join(moduDir, "audit");
    mkdirSync(auditDir, { recursive: true });
    appendFileSync(path.join(auditDir, "pack.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), action: "pack.upgrade", pack: manifest.id, packVersion: manifest.packVersion, written, deleted, adopted, allowBreaking })}\n`);
    const out = { ok: true, id: manifest.id, packVersion: manifest.packVersion, written, deleted, adopted, backup: written.length + deleted.length > 0 ? path.relative(moduDir, backupDir) : null };
    if (json) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`✓ 升级 pack ${manifest.id}@${manifest.packVersion}`);
      console.log(`  写入 ${written.length} · 删除 ${deleted.length} · 保留本地修改 ${adopted.length}${out.backup ? ` · 备份 ${out.backup}` : ""}`);
    }
    return true;
  } catch (error) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
      process.exitCode = 1;
    } else fail(error.message);
    return false;
  }
}

async function plan(packDir, projectDir, json, changesetPath, submit) {
  try {
    return await printPlan(planPack(packDir, projectDir), json, changesetPath, submit, projectDir);
  } catch (error) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
      process.exitCode = 1;
    } else fail(error.message);
    return false;
  }
}

function listPacks(projectDir, json) {
  try {
    const lockFile = path.join(projectDir, ".modu", "packs.lock.json");
    if (!existsSync(lockFile)) throw new Error("没有 packs.lock.json");
    const lock = readJson(lockFile);
    const packs = Object.entries(lock.packs ?? {}).map(([id, entry]) => ({ id, packVersion: entry.packVersion ?? null, appliedAt: entry.appliedAt ?? null, files: Object.keys(entry.files ?? {}).length, adopted: entry.adopted ?? [] }));
    if (json) console.log(JSON.stringify({ ok: true, packs }, null, 2));
    else { for (const item of packs) console.log(`${item.id}@${item.packVersion ?? "?"} · ${item.files} 文件${item.adopted?.length ? ` · 本地保留 ${item.adopted.length}` : ""}`); }
    return true;
  } catch (error) {
    if (json) { console.log(JSON.stringify({ ok: false, error: error.message }, null, 2)); process.exitCode = 1; } else fail(error.message);
    return false;
  }
}

function showPack(packDir, json) {
  try {
    const manifest = readManifest(packDir);
    const plan = planOf(packDir, manifest);
    const out = { ok: true, id: manifest.id, title: manifest.title, kind: manifest.kind ?? "data", packVersion: manifest.packVersion, minPlatform: manifest.minPlatform ?? null, sealed: manifest.sealed ?? false, requires: manifest.requires ?? {}, bindings: manifest.bindings ?? [], files: plan.map((item) => item.to) };
    if (json) console.log(JSON.stringify(out, null, 2));
    else console.log(`${manifest.id}@${manifest.packVersion} · ${manifest.title}\n  ${out.files.join("\n  ")}`);
    return true;
  } catch (error) {
    if (json) { console.log(JSON.stringify({ ok: false, error: error.message }, null, 2)); process.exitCode = 1; } else fail(error.message);
    return false;
  }
}

function disablePack(projectDir, packId, json) {
  try {
    const moduDir = path.join(projectDir, ".modu");
    const lockFile = path.join(moduDir, "packs.lock.json");
    if (!existsSync(lockFile)) throw new Error("没有 packs.lock.json");
    const lock = readJson(lockFile);
    const entry = lock.packs?.[packId];
    if (!entry) throw new Error(`lockfile 里没有 pack：${packId}`);
    if (entry.disabled === true) throw new Error(`pack ${packId} 已经是停用状态`);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = path.join(moduDir, ".backup", `pack-disable-${packId}-${stamp}`);
    const removed = [];
    const adopted = [];
    for (const [file, expected] of Object.entries(entry.files ?? {})) {
      const target = path.join(moduDir, file);
      if (!existsSync(target)) continue;
      if (sha256(target) !== expected) { adopted.push(file); continue; }
      mkdirSync(path.dirname(path.join(backupDir, file)), { recursive: true });
      copyFileSync(target, path.join(backupDir, file));
      rmSync(target, { force: true });
      removed.push(file);
    }
    lock.packs[packId] = { ...entry, disabled: true, disabledAt: new Date().toISOString(), adopted: [...new Set([...(entry.adopted ?? []), ...adopted])] };
    writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    const auditDir = path.join(moduDir, "audit");
    mkdirSync(auditDir, { recursive: true });
    appendFileSync(path.join(auditDir, "pack.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), action: "pack.disable", pack: packId, removed, adopted })}\n`);
    const out = { ok: true, id: packId, disabled: true, removed, adopted, backup: removed.length > 0 ? path.relative(moduDir, backupDir) : null };
    if (json) console.log(JSON.stringify(out, null, 2));
    else console.log(`✓ 停用 pack ${packId}：移除 ${removed.length} · 保留本地修改 ${adopted.length}`);
    return true;
  } catch (error) {
    if (json) { console.log(JSON.stringify({ ok: false, error: error.message }, null, 2)); process.exitCode = 1; } else fail(error.message);
    return false;
  }
}

function enablePack(packDir, projectDir, json) {
  try {
    const manifest = readManifest(packDir);
    checkMinPlatform(manifest);
    checkRequires(projectDir, manifest);
    const plan = planOf(packDir, manifest);
    const moduDir = path.join(projectDir, ".modu");
    const lockFile = path.join(moduDir, "packs.lock.json");
    if (!existsSync(lockFile)) throw new Error("没有 packs.lock.json");
    const lock = readJson(lockFile);
    const entry = lock.packs?.[manifest.id];
    if (!entry) throw new Error(`lockfile 里没有 pack：${manifest.id}（先 apply）`);
    const written = [];
    const adopted = [];
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = path.join(moduDir, ".backup", `pack-enable-${manifest.id}-${stamp}`);
    for (const item of plan) {
      const target = path.join(moduDir, item.to);
      if (!existsSync(target)) {
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(item.from, target);
        written.push(item.to);
        continue;
      }
      if (sha256(target) !== sha256(item.from)) adopted.push(item.to);
    }
    lock.packs[manifest.id] = { ...entry, ...(manifest.kind === "binding" ? { kind: "binding", bindings: manifest.bindings } : { kind: "data" }), disabled: false, enabledAt: new Date().toISOString(), files: Object.fromEntries(plan.map((item) => [item.to, sha256(item.from)])), adopted: [...new Set([...(entry.adopted ?? []), ...adopted])] };
    writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    const auditDir = path.join(moduDir, "audit");
    mkdirSync(auditDir, { recursive: true });
    appendFileSync(path.join(auditDir, "pack.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), action: "pack.enable", pack: manifest.id, written, adopted })}\n`);
    const out = { ok: true, id: manifest.id, disabled: false, written, adopted, backup: written.length > 0 ? path.relative(moduDir, backupDir) : null };
    if (json) console.log(JSON.stringify(out, null, 2));
    else console.log(`✓ 启用 pack ${manifest.id}：写入 ${written.length} · 保留本地修改 ${adopted.length}`);
    return true;
  } catch (error) {
    if (json) { console.log(JSON.stringify({ ok: false, error: error.message }, null, 2)); process.exitCode = 1; } else fail(error.message);
    return false;
  }
}

function removePack(projectDir, packId, json) {
  try {
    const moduDir = path.join(projectDir, ".modu");
    const lockFile = path.join(moduDir, "packs.lock.json");
    if (!existsSync(lockFile)) throw new Error("没有 packs.lock.json");
    const lock = readJson(lockFile);
    const entry = lock.packs?.[packId];
    if (!entry) throw new Error(`lockfile 里没有 pack：${packId}`);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = path.join(moduDir, ".backup", `pack-remove-${packId}-${stamp}`);
    const removed = [];
    const adopted = [];
    for (const [file, expected] of Object.entries(entry.files ?? {})) {
      const target = path.join(moduDir, file);
      if (!existsSync(target)) continue;
      if (sha256(target) !== expected) { adopted.push(file); continue; }
      mkdirSync(path.dirname(path.join(backupDir, file)), { recursive: true });
      copyFileSync(target, path.join(backupDir, file));
      rmSync(target, { force: true });
      removed.push(file);
    }
    delete lock.packs[packId];
    writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    const auditDir = path.join(moduDir, "audit");
    mkdirSync(auditDir, { recursive: true });
    appendFileSync(path.join(auditDir, "pack.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), action: "pack.remove", pack: packId, removed, adopted })}\n`);
    const out = { ok: true, id: packId, removed, adopted, backup: removed.length > 0 ? path.relative(moduDir, backupDir) : null };
    if (json) console.log(JSON.stringify(out, null, 2));
    else console.log(`✓ 移除 pack ${packId}：删除 ${removed.length} · 保留本地修改 ${adopted.length}`);
    return true;
  } catch (error) {
    if (json) { console.log(JSON.stringify({ ok: false, error: error.message }, null, 2)); process.exitCode = 1; } else fail(error.message);
    return false;
  }
}

function rollback(projectDir, packId, json) {
  try {
    if (!packId) throw new Error("rollback 需要 pack id");
    const moduDir = path.join(projectDir, ".modu");
    const lockFile = path.join(moduDir, "packs.lock.json");
    if (!existsSync(lockFile)) throw new Error("没有 packs.lock.json，无法回滚");
    const lock = readJson(lockFile);
    const entry = lock.packs?.[packId];
    if (!entry) throw new Error(`lockfile 里没有 pack：${packId}`);
    const history = Array.isArray(entry.history) ? entry.history : [];
    const last = history[history.length - 1];
    if (!last) throw new Error(`pack ${packId} 没有可回滚的升级历史`);
    const backupDir = path.join(moduDir, last.backup);
    if (!existsSync(backupDir)) throw new Error(`回滚备份不存在：${last.backup}`);
    cpSync(backupDir, moduDir, { recursive: true, force: true });
    const removed = [];
    for (const file of last.written ?? []) {
      if (existsSync(path.join(backupDir, file))) continue;
      const target = path.join(moduDir, file);
      if (existsSync(target)) { rmSync(target, { force: true }); removed.push(file); }
    }
    if (last.before) lock.packs[packId] = last.before;
    else delete lock.packs[packId];
    writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    const auditDir = path.join(moduDir, "audit");
    mkdirSync(auditDir, { recursive: true });
    appendFileSync(path.join(auditDir, "pack.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), action: "pack.rollback", pack: packId, restoredFrom: last.backup, removed })}\n`);
    const out = { ok: true, id: packId, restoredFrom: last.backup, removed, packVersion: lock.packs?.[packId]?.packVersion ?? null };
    if (json) console.log(JSON.stringify(out, null, 2));
    else console.log(`✓ 回滚 pack ${packId}（${last.backup}；删除本次新增 ${removed.length}）`);
    return true;
  } catch (error) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
      process.exitCode = 1;
    } else fail(error.message);
    return false;
  }
}

/**
 * pack merge v1：JSON 数组按 id 合并；纯对象递归合并；标量/同 id 不同内容冲突。
 * 不做任意 JSON Patch；规则固定、错误可读。
 */
function mergeJson(existing, incoming, where) {
  if (Array.isArray(existing) && Array.isArray(incoming)) {
    const byId = new Map();
    for (const row of existing) {
      if (row && typeof row === "object" && row.id !== undefined) byId.set(String(row.id), row);
      else byId.set(`__anon_${byId.size}`, row);
    }
    for (const row of incoming) {
      if (!row || typeof row !== "object" || row.id === undefined) throw new Error(`PACK_MERGE_UNSUPPORTED：${where} 的数组条目需要 id`);
      const key = String(row.id);
      if (!byId.has(key)) { byId.set(key, row); continue; }
      const current = byId.get(key);
      if (JSON.stringify(current) === JSON.stringify(row)) continue;
      throw new Error(`PACK_MERGE_CONFLICT：${where} 的 id=${key} 内容冲突`);
    }
    return [...byId.values()];
  }
  const isObj = (value) => value && typeof value === "object" && !Array.isArray(value);
  if (isObj(existing) && isObj(incoming)) {
    const out = { ...existing };
    for (const [key, value] of Object.entries(incoming)) {
      if (!(key in out)) out[key] = value;
      else out[key] = mergeJson(out[key], value, `${where}.${key}`);
    }
    return out;
  }
  if (JSON.stringify(existing) === JSON.stringify(incoming)) return existing;
  throw new Error(`PACK_MERGE_CONFLICT：${where} 内容冲突`);
}

export function applyPackCore(packDir, projectDir, force = false, merge = false) {
  {
    const manifest = readManifest(packDir);
    checkMinPlatform(manifest);
    checkRequires(projectDir, manifest);
    const plan = planOf(packDir, manifest);
    const moduDir = path.join(projectDir, ".modu");
    if (!existsSync(moduDir)) mkdirSync(moduDir, { recursive: true });

    /*
     * 目录布局（2026-11-20）：项目已把 `rules.json` 拆成 `.modu/rules/<module>.json` 时，
     * 包再铺一个 `rules.json` 会造出「两种形态并存」——`readKind` 直接拒收，应用起不来。
     * 判据只看「同名目录是否存在」，不为包引入第二套布局清单；在写任何文件之前拦住。
     */
    const layoutClash = plan.filter((item) => {
      if (!item.to.endsWith(".json")) return false;
      const sibling = path.join(moduDir, path.basename(item.to, ".json"));
      return existsSync(sibling) && statSync(sibling).isDirectory();
    });
    if (layoutClash.length > 0) {
      throw new Error(
        `PACK_LAYOUT_CONFLICT：项目使用目录布局（${layoutClash.map((item) => `${path.basename(item.to, ".json")}/`).join("、")}），` +
          `包贡献的 ${layoutClash.map((item) => item.to).join("、")} 会造出「单文件与目录并存」——读取会直接拒收，应用起不来。` +
          `处理：先 logic_apply(kind, layout:"file") 合并回单文件再装包`,
      );
    }

    // 先全量冲突检查：一个冲突都不写，避免半套配置。
    const conflicts = [];
    const lockFileForOwners = path.join(moduDir, "packs.lock.json");
    const lockForOwners = existsSync(lockFileForOwners) ? readJson(lockFileForOwners) : { packs: {} };
    const ownersOf = (target) => Object.entries(lockForOwners.packs ?? {})
      .filter(([id, entry]) => id !== manifest.id && entry?.files && target in entry.files)
      .map(([id, entry]) => `${id}@${entry.packVersion ?? "?"}`);
    for (const item of plan) {
      const target = path.join(moduDir, item.to);
      if (!existsSync(target)) continue;
      if (isEmptyJsonFile(target)) continue;
      if (sha256(target) !== sha256(item.from)) conflicts.push({ path: item.to, owners: ownersOf(item.to) });
    }
    if (conflicts.length > 0 && manifest.sealed === true) {
      throw new Error(`PACK_SEALED：包 ${manifest.id} 声明 sealed，不允许覆盖项目文件：${conflicts.map((item) => item.path).join("、")}`);
    }
    const crossPack = conflicts.filter((item) => item.owners.length > 0);
    const mergedContent = new Map();
    if (crossPack.length > 0 && !merge) {
      throw new Error(`PACK_CONFLICT：目标已由其它包贡献，不能整文件覆盖：${crossPack.map((item) => `${item.path}（${item.owners.join("、")}）`).join("；")}。字段级 merge 尚未实现，请先移除/停用来源包或由平台补 merge 原语`);
    }
    if (merge) {
      for (const conflict of crossPack) {
        const item = plan.find((entry) => entry.to === conflict.path);
        const targetFile = path.join(moduDir, conflict.path);
        let existing;
        let incoming;
        try {
          existing = readJson(targetFile);
          incoming = readJson(item.from);
        } catch {
          throw new Error(`PACK_MERGE_UNSUPPORTED：${conflict.path} 不是 JSON，无法 merge`);
        }
        mergedContent.set(conflict.path, mergeJson(existing, incoming, conflict.path));
      }
    }
    if (conflicts.length > 0 && !force && !merge) {
      throw new Error(`目标已存在且内容不同：${conflicts.map((item) => item.path).join("、")}（要覆盖请加 --force，会先备份）`);
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = path.join(moduDir, ".backup", `pack-${manifest.id}-${stamp}`);
    const written = [];
    const skipped = [];
    for (const item of plan) {
      const target = path.join(moduDir, item.to);
      const merged = mergedContent.get(item.to);
      if (!merged && existsSync(target) && sha256(target) === sha256(item.from)) {
        skipped.push(item.to);
        continue;
      }
      if (existsSync(target)) {
        const backup = path.join(backupDir, item.to);
        mkdirSync(path.dirname(backup), { recursive: true });
        copyFileSync(target, backup);
      }
      mkdirSync(path.dirname(target), { recursive: true });
      if (merged) writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`);
      else copyFileSync(item.from, target);
      written.push(item.to);
    }

    const lockFile = path.join(moduDir, "packs.lock.json");
    const lock = existsSync(lockFile) ? readJson(lockFile) : { version: 1, packs: {} };
    lock.version = 1;
    lock.packs = { ...(lock.packs ?? {}) };
    lock.packs[manifest.id] = {
      packVersion: manifest.packVersion,
      ...(manifest.kind === "binding" ? { kind: "binding", bindings: manifest.bindings } : { kind: "data" }),
      appliedAt: new Date().toISOString(),
      files: Object.fromEntries(plan.map((item) => [item.to, sha256(item.from)])),
      ...(mergedContent.size > 0 ? { merged: Object.fromEntries([...mergedContent.keys()].map((key) => [key, "json-recursive"])) } : {}),
    };
    writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);

    const auditDir = path.join(moduDir, "audit");
    mkdirSync(auditDir, { recursive: true });
    appendFileSync(
      path.join(auditDir, "pack.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), action: "pack.apply", pack: manifest.id, packVersion: manifest.packVersion, written, skipped, force })}\n`,
    );

    return { ok: true, id: manifest.id, packVersion: manifest.packVersion, written, skipped, backup: written.length > 0 && existsSync(backupDir) ? path.relative(moduDir, backupDir) : null };
  }
}

function apply(packDir, projectDir, force, json, merge = false) {
  try {
    const result = applyPackCore(packDir, projectDir, force, merge);
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`✓ 应用 pack ${result.id}@${result.packVersion}`);
      console.log(`  写入 ${result.written.length} · 跳过 ${result.skipped.length}${result.backup ? ` · 备份 ${result.backup}` : ""}`);
    }
    return true;
  } catch (error) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
      process.exitCode = 1;
    } else fail(error.message);
    return false;
  }
}



export async function runPackCli(argv) {
const [command, ...rest] = argv;
// 迁移中：安装器测试仍用 MODU_PACK_DEV=1 跑旧实现；公开 CLI 只留 validate/verify。
if (process.env.MODU_PACK_DEV !== "1" && command !== "validate" && command !== "verify") {
  console.error(
    "MESA Pro 承载 pack 安装/升级/回滚/停用/启用/移除；base 只保留 pack validate / pack verify。\n" +
      "安装与生命周期请用 mesa-pack（MESA Pro）。",
  );
  process.exitCode = 2;
  return;
}
const json = rest.includes("--json");
const args = rest.filter((arg) => arg !== "--json");
if (command === "validate") {
  if (!args[0]) {
    console.error("用法：modu pack validate <packDir> [--json]");
    process.exitCode = 2;
  } else validate(path.resolve(args[0]), json);
} else if (command === "plan") {
  const packArg = args[0];
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  const changesetIndex = args.indexOf("--changeset");
  const changeset = changesetIndex >= 0 ? args[changesetIndex + 1] : undefined;
  const submit = args.includes("--submit");
  if (!packArg || !project) {
    console.error("用法：modu pack plan <packDir> --project <dir> [--changeset <file>|--submit] [--json]");
    process.exitCode = 2;
  } else await plan(path.resolve(packArg), path.resolve(project), json, changeset, submit);
} else if (command === "upgrade") {
  const packArg = args[0];
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  const allowBreaking = args.includes("--allow-breaking");
  if (!packArg || !project) {
    console.error("用法：modu pack upgrade <packDir> --project <dir> [--allow-breaking] [--json]");
    process.exitCode = 2;
  } else upgrade(path.resolve(packArg), path.resolve(project), allowBreaking, json);
} else if (command === "list") {
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  if (!project) { console.error("用法：modu pack list --project <dir> [--json]"); process.exitCode = 2; } else listPacks(path.resolve(project), json);
} else if (command === "show") {
  if (!args[0]) { console.error("用法：modu pack show <packDir> [--json]"); process.exitCode = 2; } else showPack(path.resolve(args[0]), json);
} else if (command === "disable") {
  const packId = args[0];
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  if (!packId || !project) { console.error("用法：modu pack disable <packId> --project <dir> [--json]"); process.exitCode = 2; } else disablePack(path.resolve(project), packId, json);
} else if (command === "enable") {
  const packArg = args[0];
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  if (!packArg || !project) { console.error("用法：modu pack enable <packDir> --project <dir> [--json]"); process.exitCode = 2; } else enablePack(path.resolve(packArg), path.resolve(project), json);
} else if (command === "remove") {
  const packId = args[0];
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  if (!packId || !project) { console.error("用法：modu pack remove <packId> --project <dir> [--json]"); process.exitCode = 2; } else removePack(path.resolve(project), packId, json);
} else if (command === "rollback") {
  const packId = args[0];
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  if (!packId || !project) {
    console.error("用法：modu pack rollback <packId> --project <dir> [--json]");
    process.exitCode = 2;
  } else rollback(path.resolve(project), packId, json);
} else if (command === "verify") {
  const packArg = args[0];
  const pkIndex = args.indexOf("--public-key");
  const publicKey = pkIndex >= 0 ? args[pkIndex + 1] : undefined;
  const sigIndex = args.indexOf("--signature");
  const signature = sigIndex >= 0 ? args[sigIndex + 1] : "pack.sig";
  if (!packArg || !publicKey) {
    console.error("用法：modu pack verify <packDir> --public-key <base64> [--signature <file>] [--json]");
    process.exitCode = 2;
  } else {
    const result = verifyPackDirSignature(path.resolve(packArg), publicKey, signature);
    if (json) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) console.log(`✓ pack 签名有效（${result.files?.length ?? 0} 个文件，${result.createdAt}）`);
    else console.error(`✗ ${result.reason}`);
    if (!result.ok) process.exitCode = 1;
  }
} else if (command === "apply") {
  const packArg = args[0];
  const projectIndex = args.indexOf("--project");
  const project = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
  const force = args.includes("--force");
  const merge = args.includes("--merge");
  if (!packArg || !project) {
    console.error("用法：modu pack apply <packDir> --project <dir> [--force|--merge] [--json]");
    process.exitCode = 2;
  } else apply(path.resolve(packArg), path.resolve(project), force, json, merge);
} else {
  console.error("用法：modu pack <validate|verify> ...（安装/升级/回滚在 MESA Pro 的 mesa-pack）");
  process.exitCode = 2;
}
}
