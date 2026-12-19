/**
 * `mesa package`：把项目打成纯净部署包（类似 mvn package），缺省输出 `<项目>/target/`。
 *
 * 产物本身就是一个可运行的项目目录：
 *   target/.modu/...      只含运行期需要的配置/资产（不含 tests/proposals/运行态数据）
 *   target/<jsondir 文件> datasources.json 里 kind=jsondir 的相对数据文件
 *   target/mesa-package.json  打包清单（id/title/时间/版本/文件清单）
 *
 * 边界（铁律 4/1）：
 *  - 打包前跑 `mesa check` 同一套校验（collectCheckSections），有 error 直接拒绝；
 *  - 只读项目目录，只写输出目录；每次清空输出目录，杜绝旧残留混入；
 *  - `--out` 不能是项目目录、其父目录或 `.modu/` 内部，避免自引用/误删源码。
 *
 *   mesa package [--project <dir>] [--out <dir>] [--json]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { validateSpec } from "@modu/core/spec/catalog.ts";
import { parseMetricsFile } from "@modu/core/analytics/metrics.ts";
import { validateDrillBindings, type DrillCatalog } from "@modu/core/spec/drill.ts";
import "@modu/core/spec/contracts/index.ts";
import "@modu/core/pages/materials/refineContracts.ts";

import { collectCheckSections } from "./check.ts";
import { cliVersion } from "./version.ts";

const NAME = "mesa-package.json";

/** `.modu/` 下属于开发期/运行态的目录：不进部署包 */
const EXCLUDE_DIRS = new Set([
  "proposals",
  "tests",
  "audit",
  "attachments",
  "logs",
  "mcp",
  "workitems",
  "verify-logs",
  "reports",
]);

/** `.modu/` 下属于开发期/运行态的文件：不进部署包 */
const EXCLUDE_FILES = new Set([
  "ai.json",
  "demo-login.json",
  "apps.json",
  "apps.state.json",
  "envs.json",
  "releases.json",
  "work-lease.json",
  "scheduler.lock",
  "outbox.json",
  "scheduler.lock.json",
]);

/** 任意位置都排除的杂物（OS/调试产物/sourcemap/临时文件） */
function junk(name: string): boolean {
  return (
    name === ".DS_Store" ||
    name === "Thumbs.db" ||
    name === "node_modules" ||
    name === ".git" ||
    name.endsWith(".map") ||
    name.endsWith(".log") ||
    name.endsWith(".tmp") ||
    name.includes(".tmp-") ||
    name.startsWith("._")
  );
}

/** `.modu` 内是否排除（相对 `.modu` 的路径） */
function excludedModu(rel: string): boolean {
  if (!rel) return false;
  const parts = rel.split(path.sep);
  for (const part of parts) {
    if (part.startsWith(".")) return true; // .data / .backup / .release / .secrets / 锁文件等
    if (junk(part)) return true;
  }
  const head = parts[0] ?? "";
  if (parts.length === 1 && EXCLUDE_FILES.has(head)) return true;
  if (EXCLUDE_DIRS.has(head)) return true;
  return false;
}

interface Args {
  project?: string;
  out?: string;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (item === "--json") args.json = true;
    else if (item.startsWith("--project=")) args.project = item.slice("--project=".length);
    else if (item === "--project") args.project = argv[++index];
    else if (item.startsWith("--out=")) args.out = item.slice("--out=".length);
    else if (item === "--out") args.out = argv[++index];
  }
  return args;
}

function jsondirFiles(moduDir: string, projectDir: string): string[] {
  const file = path.join(moduDir, "datasources.json");
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return []; // 解析错误由 check 报
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { datasources?: unknown }).datasources)
      ? (raw as { datasources: unknown[] }).datasources
      : [];
  const files: string[] = [];
  for (const descriptor of list) {
    if (!descriptor || typeof descriptor !== "object") continue;
    const item = descriptor as { kind?: unknown; files?: unknown };
    if (item.kind !== "jsondir" || !Array.isArray(item.files)) continue;
    for (const rel of item.files) {
      if (typeof rel !== "string" || !/^[\w./-]+\.json$/.test(rel) || rel.includes("..")) continue;
      const source = path.resolve(projectDir, rel);
      if (!source.startsWith(projectDir + path.sep) || !existsSync(source)) continue;
      if (!files.includes(rel)) files.push(rel);
    }
  }
  return files.sort();
}

function copyModu(moduSrc: string, moduOut: string): void {
  mkdirSync(moduOut, { recursive: true });
  cpSync(moduSrc, moduOut, {
    recursive: true,
    filter: (from) => {
      const rel = path.relative(moduSrc, from);
      return !excludedModu(rel);
    },
  });
}

function listFiles(dir: string, base = dir, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, base, acc);
    else acc.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return acc.sort();
}

function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeOf(full) : statSync(full).size;
  }
  return total;
}

/** 与 `mesa build` 同一套 PageSpec/下钻校验（铁律 4：非法 spec 不能进部署包） */
function validateSpecs(projectDir: string): string[] {
  const specsDir = path.join(projectDir, ".modu", "specs");
  if (!existsSync(specsDir)) return [];
  const errors: string[] = [];
  let drillCatalog: DrillCatalog = {};
  try {
    const metricsFile = path.join(projectDir, ".modu", "metrics.json");
    if (existsSync(metricsFile)) {
      const parsedMetrics = parseMetricsFile(JSON.parse(readFileSync(metricsFile, "utf8")));
      drillCatalog = Object.fromEntries(
        parsedMetrics.metrics.map((metric) => [metric.id, metric.hierarchies ? { hierarchies: metric.hierarchies } : {}]),
      );
    }
  } catch {
    // metrics.json 的格式问题由 project.json check 段报告
  }
  for (const file of readdirSync(specsDir).filter((name) => name.endsWith(".json")).sort()) {
    let spec: Record<string, unknown>;
    try {
      spec = JSON.parse(readFileSync(path.join(specsDir, file), "utf8")) as Record<string, unknown>;
    } catch (error) {
      errors.push(`specs/${file}：JSON 解析失败（${error instanceof Error ? error.message : String(error)}）`);
      continue;
    }
    const verdict = validateSpec(spec as never);
    const drillErrors = validateDrillBindings(spec as never, drillCatalog);
    if (verdict.errors.length > 0) errors.push(`specs/${file}：${verdict.errors.slice(0, 3).join("；")}`);
    else if (drillErrors.length > 0) errors.push(`specs/${file}：${drillErrors.slice(0, 3).join("；")}`);
  }
  return errors;
}

export async function runPackage(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const projectDir = path.resolve(process.cwd(), args.project || process.cwd());
  const moduDir = path.join(projectDir, ".modu");
  const emit = (payload: Record<string, unknown>, text: string, code: number): number => {
    if (args.json) console.log(JSON.stringify(payload, null, 2));
    else if (code === 0) console.log(text);
    else console.error(text);
    return code;
  };
  if (!existsSync(path.join(moduDir, "project.json"))) {
    return emit(
      { ok: false, error: `不是项目目录（缺 ${path.join(moduDir, "project.json")}）` },
      `✗ 不是项目目录（缺 ${path.join(moduDir, "project.json")}）`,
      2,
    );
  }

  const outDir = path.resolve(process.cwd(), args.out || path.join(projectDir, "target"));
  if (
    outDir === projectDir ||
    projectDir.startsWith(outDir + path.sep) ||
    outDir === moduDir ||
    outDir.startsWith(moduDir + path.sep)
  ) {
    const message = `拒绝输出到 ${outDir}：不能是项目目录、项目父目录或 .modu/ 内部`;
    return emit({ ok: false, error: message }, `✗ ${message}`, 2);
  }

  // 打包前自检：与 mesa check 同一套判定；有 error 拒绝打包（铁律 4）
  let sections;
  try {
    sections = await collectCheckSections(projectDir, {});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emit({ ok: false, error: message }, `✗ 自检失败：${message}`, 1);
  }
  const errors = [
    ...sections.flatMap((section) => section.errors.map((message) => `${section.name}：${message}`)),
    ...validateSpecs(projectDir),
  ];
  if (errors.length > 0) {
    const message = `打包被拒绝（自检未通过，${errors.length} 处错误）`;
    if (!args.json) {
      console.error(`✗ ${message}`);
      for (const line of errors) console.error(`   - ${line}`);
    } else {
      console.log(JSON.stringify({ ok: false, error: message, errors }, null, 2));
    }
    return 1;
  }

  let project: { id?: string; title?: string };
  try {
    project = JSON.parse(readFileSync(path.join(moduDir, "project.json"), "utf8")) as { id?: string; title?: string };
  } catch (error) {
    const message = `project.json 解析失败：${error instanceof Error ? error.message : String(error)}`;
    return emit({ ok: false, error: message }, `✗ ${message}`, 1);
  }

  try {
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    copyModu(moduDir, path.join(outDir, ".modu"));
    for (const rel of jsondirFiles(moduDir, projectDir)) {
      const target = path.join(outDir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(path.resolve(projectDir, rel), target);
    }
    const files = listFiles(outDir);
    const manifest = {
      version: 1,
      id: project.id ?? path.basename(projectDir),
      title: project.title ?? project.id ?? path.basename(projectDir),
      packagedAt: new Date().toISOString(),
      mesaVersion: cliVersion(),
      fileCount: files.length,
      files,
    };
    writeFileSync(path.join(outDir, NAME), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const bytes = sizeOf(outDir);
    const lines = [
      `✓ 打包完成 → ${outDir}`,
      `  项目 ${manifest.id} · ${manifest.fileCount} 个文件 · ${(bytes / 1024).toFixed(1)} KB`,
      `  部署：mesa serve --project ${path.relative(process.cwd(), outDir) || "."}（hub 同理）`,
    ];
    return emit(
      { ok: true, out: outDir, id: manifest.id, title: manifest.title, files: manifest.fileCount, bytes },
      lines.join("\n"),
      0,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emit({ ok: false, error: message }, `✗ 打包失败：${message}`, 1);
  }
}
