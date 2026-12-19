#!/usr/bin/env node
/**
 * 发布物清单（P5，按需）：版本 + 三平台二进制/壳/能力目录的 hash 清单，可 `--check` 对拍。
 * 产物写 modu-server/dist/release-manifest.json（dist 已忽略，不进版本库）。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { RELEASE } from "./release-config.mjs";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const outFile = path.join(root, "modu-server", "dist", "release-manifest.json");
const checkOnly = process.argv.includes("--check");
const json = process.argv.includes("--json");

function sha256(file) { return createHash("sha256").update(readFileSync(file)).digest("hex"); }
function binaryHeaderProblem(rel) {
  const file = path.join(root, rel);
  if (!existsSync(file)) return `缺文件 ${rel}`;
  const head = readFileSync(file).subarray(0, 4).toString("hex");
  if (rel.includes("darwin-")) return ["cffaedfe", "cefaedfe"].includes(head) ? undefined : `${rel} 不是 Mach-O（${head}）`;
  if (rel.includes("linux-")) return head === "7f454c46" ? undefined : `${rel} 不是 ELF（${head}）`;
  if (rel.includes("windows-")) {
    const magic = readFileSync(file).subarray(0, 2).toString("ascii");
    return magic === "MZ" ? undefined : `${rel} 不是 PE（${magic}）`;
  }
  return undefined;
}
function artifact(rel) {
  const file = path.join(root, rel);
  return existsSync(file) ? { path: rel, size: statSync(file).size, sha256: sha256(file) } : null;
}

const artifacts = [
  ...RELEASE.platforms.map((platform) => `npm/${platform.dir}/${platform.outfile}`),
].map(artifact).filter(Boolean);
const workbenchIndex = artifact("modu-workbench/dist/index.html");
const catalog = JSON.parse(readFileSync(path.join(root, "platform", "catalog.json"), "utf8"));
const gaps = JSON.parse(readFileSync(path.join(root, "platform", "gaps.json"), "utf8"));
const manifest = {
  version: 1,
  name: pkg.name,
  release: pkg.version,
  generatedAt: new Date().toISOString(),
  artifacts,
  workbench: workbenchIndex,
  catalog: { capabilities: catalog.capabilities?.length ?? 0 },
  gaps: { total: gaps.gaps?.length ?? 0, open: gaps.gaps?.filter((gap) => gap.status === "open").length ?? 0 },
};

if (checkOnly) {
  if (!existsSync(outFile)) {
    console.error(`✗ 缺少 ${path.relative(root, outFile)}：先跑 node scripts/release-manifest.mjs`);
    process.exit(1);
  }
  const existing = JSON.parse(readFileSync(outFile, "utf8"));
  const currentByName = new Map(manifest.artifacts.map((item) => [item.path, item]));
  const problems = [];
  if (existing.release !== manifest.release) problems.push(`版本不一致：清单 ${existing.release}，package ${manifest.release}`);
  for (const item of manifest.artifacts) {
    const recorded = (existing.artifacts ?? []).find((candidate) => candidate.path === item.path);
    if (!recorded) problems.push(`清单缺 ${item.path}`);
    else if (recorded.sha256 !== currentByName.get(item.path)?.sha256) problems.push(`${item.path} hash 不一致`);
  }
  if (!existing.workbench?.sha256 && manifest.workbench) problems.push("清单缺 workbench");
  for (const item of manifest.artifacts) {
    const headerProblem = binaryHeaderProblem(item.path);
    if (headerProblem) problems.push(headerProblem);
  }
  if (json) console.log(JSON.stringify({ ok: problems.length === 0, problems }, null, 2));
  else if (problems.length === 0) console.log("✓ 发布物清单与当前产物一致");
  else for (const problem of problems) console.error(`✗ ${problem}`);
  process.exit(problems.length === 0 ? 0 : 1);
}

mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`);
if (json) console.log(JSON.stringify({ ok: true, out: path.relative(root, outFile), manifest }, null, 2));
else console.log(`✓ 发布物清单 → ${path.relative(root, outFile)}（${manifest.artifacts.length} 个二进制，${manifest.catalog.capabilities} 条能力）`);
