/**
 * `modu validate` 的执行实现（PageSpec v2 校验，与浏览器同一 validateSpec）。
 *
 * 实现原本住在仓库 dispatcher（scripts/modu.mjs cmdValidate，经 core-loader 动态装载），
 * L53 起收敛到这里：server 载体（仓库态 `node cli.ts validate` 与安装态二进制）跑同一份，
 * dispatcher 只转发。与 loadCatalog（scripts/modu.mjs）同一份装载序列——catalog 先于
 * contracts/refineContracts（注册是 import 副作用，顺序即 loadCore 的调用顺序）。
 * 输出格式（文本与 --json payload）与原实现逐字段一致；目标路径按 cwd 解析
 * （安装态没有「仓库根」概念，cwd 才是调用者的语境）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { validateSpec } from "@modu/core/spec/catalog.ts";
// 两个注册副作用必须在 catalog 之后（同 scripts/modu.mjs loadCatalog 的顺序）：
import "@modu/core/spec/contracts/index.ts";
import "@modu/core/pages/materials/refineContracts.ts";
import { PRESETS } from "@modu/core/spec/presets.ts";
import { parseManifest, validateManifest } from "@modu/core/apps/manifestFile.ts";
import { validateTheme } from "@modu/core/theme/spec.ts";
import { validateMenuItems } from "@modu/core/lowcode/menuSchema.ts";
import { validateDescriptorInput } from "@modu/core/datasources/operations.ts";
import { parseModelsFile } from "@modu/core/models/modelFile.ts";
import { validateModelSpec } from "@modu/core/models/types.ts";
import { parseChartsFile, parseMetricsFile } from "@modu/core/analytics/metrics.ts";
import { validateDrillBindings, type DrillCatalog } from "@modu/core/spec/drill.ts";
import { validateApiSpec } from "@modu/core/api/spec.ts";
import type { LogicBundle } from "@modu/core/logic/types.ts";
import { validateBundle } from "./logicFiles.ts";

const C = {
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

interface Source {
  file: string;
  spec?: Record<string, unknown>;
  parseError?: string;
}

function collectSpecFiles(target: string): string[] {
  const full = path.resolve(process.cwd(), target);
  const stat = statSync(full);
  if (stat.isFile()) return [full];
  return readdirSync(full)
    .map((entry) => path.join(full, entry))
    .filter((entry) => /\.(json|jsonc)$/.test(entry))
    .sort();
}

function extractSpecs(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record.pages)) return record.pages as Array<Record<string, unknown>>;
    if (record.elements) return [record];
  }
  return [];
}

/** manifest 交叉校验（auth 档位 × datasources × theme）——与原 dispatcher 实现逐字段一致 */
async function checkProjectManifest(dir: string, forceTheme: boolean) {
  const base = path.resolve(process.cwd(), dir);
  const manifestPath = path.join(base, ".modu", "project.json");
  const relative = path.relative(process.cwd(), manifestPath);
  const text = (() => {
    try {
      return readFileSync(manifestPath, "utf8");
    } catch {
      return undefined;
    }
  })();
  if (text === undefined) {
    return { file: relative, errors: [`读不到 ${relative}（该目录不是 modu 项目骨架）`], warnings: [] as string[] };
  }
  let rawId: unknown;
  try {
    rawId = JSON.parse(text)?.id;
  } catch {
    rawId = undefined;
  }
  const manifest = typeof rawId === "string" ? parseManifest(text, rawId) : undefined;
  if (!manifest) {
    return { file: relative, errors: ["project.json 解析失败（缺 id 或 id 非法）"], warnings: [] as string[] };
  }
  const validation = validateManifest(manifest);
  if ((manifest.auth ?? "org") === "none") {
    try {
      const list = JSON.parse(readFileSync(path.join(base, ".modu", "datasources.json"), "utf8"));
      const real = (Array.isArray(list) ? list : []).filter((item) => item?.kind && item.kind !== "mock");
      if (real.length > 0) {
        validation.warnings.push(
          `auth: "none" + ${real.length} 个非 mock 数据源（${real.map((item) => item.kind).join("、")}）：匿名部署建议只接只读演示源`,
        );
      }
    } catch {
      /* 没有 datasources.json：跳过交叉校验 */
    }
  }
  // 主题（theming.md §4/§8）：theme.json 走与发布同一套 validateTheme；--force-theme 降级低对比度主色。
  const themePath = path.join(base, ".modu", "theme.json");
  if (existsSync(themePath)) {
    const themeRelative = path.relative(process.cwd(), themePath);
    try {
      const raw = JSON.parse(readFileSync(themePath, "utf8"));
      const verdict = validateTheme(raw, { force: forceTheme });
      for (const line of verdict.errors) validation.errors.push(`${themeRelative}：${line}`);
      for (const line of verdict.warnings) validation.warnings.push(`${themeRelative}：${line}`);
    } catch (error) {
      validation.errors.push(`${themeRelative}：JSON 解析失败（${error instanceof Error ? error.message : String(error)}）`);
    }
  }
  // 下钻上下文跨文件校验：PageSpec.drills 引用的 metric/hierarchy 必须存在（与运行时 loader 同一份解析）。
  const specsDir = path.join(base, ".modu", "specs");
  if (existsSync(specsDir)) {
    let catalog: DrillCatalog = {};
    const metricsPath = path.join(base, ".modu", "metrics.json");
    if (existsSync(metricsPath)) {
      try {
        const parsed = parseMetricsFile(JSON.parse(readFileSync(metricsPath, "utf8")));
        if (parsed.errors.length === 0) {
          catalog = Object.fromEntries(
            parsed.metrics.map((metric) => [metric.id, metric.hierarchies ? { hierarchies: metric.hierarchies } : {}]),
          );
        }
      } catch {
        /* metrics.json 的 JSON 解析错误由指标检查负责；这里不重复报 */
      }
    }
    for (const file of readdirSync(specsDir).filter((name) => name.endsWith(".json")).sort()) {
      try {
        const spec = JSON.parse(readFileSync(path.join(specsDir, file), "utf8"));
        for (const message of validateDrillBindings(spec, catalog)) {
          validation.errors.push(`specs/${file}：${message}`);
        }
      } catch {
        /* spec JSON 解析错误由 spec 校验结果负责 */
      }
    }
  }
  return { file: relative, auth: manifest.auth ?? "org", errors: validation.errors, warnings: validation.warnings };
}

function kindOf(args: string[]): string {
  const inline = args.find((item) => item.startsWith("--kind="));
  if (inline) return inline.slice("--kind=".length);
  const index = args.indexOf("--kind");
  return index >= 0 ? args[index + 1] ?? "" : "spec";
}

function positionalTargets(args: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--kind") {
      index += 1;
      continue;
    }
    if (!arg.startsWith("--")) out.push(arg);
  }
  return out;
}

/** 从一个待校验文件向上找项目目录（含 .modu/ 的最近祖先）；找不到返回 undefined。 */
function projectDirOfFile(file: string): string | undefined {
  let dir = path.dirname(path.resolve(file));
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(path.join(dir, ".modu"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

async function runKindValidate(kind: string, args: string[], json: boolean): Promise<number> {
  if (!["menu", "datasource", "model", "logic", "metric", "chart", "api"].includes(kind)) {
    console.error(C.red(`--kind 支持 spec|page|menu|datasource|model|logic|metric|chart|api（test 走 modu test）；收到 "${kind}"`));
    return 2;
  }
  const targets = positionalTargets(args);
  if (targets.length === 0) {
    console.error(C.red(`modu validate --kind ${kind} 需要一个 JSON 文件`));
    return 1;
  }

  const results: Array<{ file: string; ok: boolean; errors: string[]; notices: string[] }> = [];
  for (const target of targets) {
    const file = path.resolve(process.cwd(), target);
    const relative = path.relative(process.cwd(), file);
    const errors: string[] = [];
    const notices: string[] = [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      results.push({ file: relative, ok: false, errors: [`JSON 解析/读取失败：${error instanceof Error ? error.message : String(error)}`], notices });
      continue;
    }

    if (kind === "menu") {
      const verdict = validateMenuItems(raw);
      errors.push(...verdict.errors);
    } else if (kind === "datasource") {
      const verdict = validateDescriptorInput(raw);
      errors.push(...verdict.errors);
      notices.push(...verdict.notices);
    } else if (kind === "logic") {
      const bundle = raw as Record<string, unknown>;
      for (const key of ["rules", "machines", "commands", "integrations"]) {
        if (!Array.isArray(bundle?.[key])) errors.push(`${key} 必须是数组`);
      }
      if (errors.length === 0) {
        try {
          const verdict = await validateBundle(raw as LogicBundle);
          errors.push(...verdict.errors);
          notices.push(...verdict.warnings);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    } else if (kind === "metric") {
      const verdict = parseMetricsFile(raw);
      errors.push(...verdict.errors);
    } else if (kind === "chart") {
      // 跨文件引用（metric）需要项目里的 metrics.json；找不到就当空清单，会以「metric 引用不存在」报出
      let metrics: ReturnType<typeof parseMetricsFile>["metrics"] = [];
      const projectDir = projectDirOfFile(file);
      const metricsFile = projectDir ? path.join(projectDir, ".modu", "metrics.json") : undefined;
      if (metricsFile && existsSync(metricsFile)) {
        try {
          metrics = parseMetricsFile(JSON.parse(readFileSync(metricsFile, "utf8"))).metrics;
        } catch (error) {
          errors.push(`项目 metrics.json 无法读取：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (errors.length === 0) errors.push(...parseChartsFile(raw, metrics).errors);
    } else if (kind === "api") {
      let models: ReturnType<typeof parseModelsFile> = [];
      const projectDir = projectDirOfFile(file);
      const modelsFile = projectDir ? path.join(projectDir, ".modu", "models.json") : undefined;
      if (modelsFile && existsSync(modelsFile)) {
        try {
          models = parseModelsFile(JSON.parse(readFileSync(modelsFile, "utf8")), "models.json");
        } catch (error) {
          errors.push(`项目 models.json 无法读取：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (errors.length === 0) {
        const verdict = validateApiSpec(raw, models);
        errors.push(...verdict.errors);
        notices.push(...verdict.warnings);
      }
    } else {
      try {
        const models = parseModelsFile(raw);
        for (const [index, model] of models.entries()) {
          const verdict = validateModelSpec(model);
          for (const error of verdict.errors) errors.push(`models[${index}]（${String((model as { id?: unknown })?.id ?? "?")}）：${error}`);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    results.push({ file: relative, ok: errors.length === 0, errors, notices });
  }

  const ok = results.every((result) => result.ok);
  if (json) {
    console.log(JSON.stringify({ ok, kind, files: results }, null, 2));
  } else {
    console.log(`${C.bold("modu validate")} · --kind ${kind}（${results.length} 个文件）\n`);
    for (const result of results) {
      const mark = result.ok ? C.green("✓") : C.red("✗");
      console.log(`${mark} ${result.file}`);
      for (const error of result.errors) console.log(`    ${C.red("错误")} ${error}`);
      for (const notice of result.notices) console.log(`    ${C.yellow("提示")} ${notice}`);
    }
  }
  return ok ? 0 : 1;
}

export async function runSpecValidate(args: string[] = process.argv.slice(3)): Promise<number> {
  const json = args.includes("--json");
  const kind = kindOf(args);
  if (kind !== "spec" && kind !== "page") return runKindValidate(kind, args, json);
  const ignoreUnknown = args.includes("--ignore-unknown-materials");
  const wantsPresets = args.includes("--presets");
  const projectFlag = args.find((item) => item.startsWith("--project="));
  const targets = positionalTargets(args);

  const sources: Source[] = [];
  if (wantsPresets) {
    for (const spec of PRESETS) sources.push({ file: `preset:${spec.id}`, spec: spec as unknown as Record<string, unknown> });
  }
  try {
    for (const target of targets) {
      for (const file of collectSpecFiles(target)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(file, "utf8"));
        } catch (error) {
          sources.push({ file: path.relative(process.cwd(), file), parseError: String(error) });
          continue;
        }
        for (const spec of extractSpecs(parsed)) {
          sources.push({ file: path.relative(process.cwd(), file), spec });
        }
      }
    }
  } catch (error) {
    // 目标不存在/不可读：与「没有可校验的 spec」同一条快速失败路径，不给崩溃栈
    console.error(C.red(`校验目标不可读：${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }

  if (sources.length === 0 && !projectFlag) {
    console.error(C.red("没有找到可校验的 spec（给一个文件/目录，或用 --presets）"));
    return 1;
  }

  const results = sources.map((source) => {
    if (source.parseError) {
      return { file: source.file, id: "(解析失败)", elements: 0, errors: [source.parseError], warnings: [] as string[] };
    }
    const validation = validateSpec(source.spec as never);
    let errors = validation.errors;
    let warnings = validation.warnings;
    if (ignoreUnknown) {
      const unknown = errors.filter((error) => error.includes("未知物料"));
      errors = errors.filter((error) => !error.includes("未知物料"));
      warnings = [...warnings, ...unknown.map((item) => `${item}（已按 --ignore-unknown-materials 降级）`)];
    }
    return {
      file: source.file,
      id: String(source.spec?.id ?? "(无 id)"),
      elements: Object.keys((source.spec?.elements as Record<string, unknown>) ?? {}).length,
      errors,
      warnings,
    };
  });

  // failed 只用 errors 决定退出码与 ok（manifest 结果形状与 spec 结果不同源，原 dispatcher 同此语义）
  const failed: Array<{ errors: string[] }> = results.filter((result) => result.errors.length > 0);

  const manifestResult = projectFlag
    ? await checkProjectManifest(projectFlag.slice("--project=".length), args.includes("--force-theme"))
    : undefined;
  if (manifestResult && manifestResult.errors.length > 0) failed.push(manifestResult);

  if (json) {
    console.log(JSON.stringify({ ok: failed.length === 0, specs: results, manifest: manifestResult }, null, 2));
    return failed.length > 0 ? 1 : 0;
  }

  console.log(`${C.bold("modu validate")} · 校验 PageSpec v2（${results.length} 个）\n`);
  for (const result of results) {
    const mark = result.errors.length === 0 ? C.green("✓") : C.red("✗");
    const tail = [
      `${result.elements} 元素`,
      result.errors.length > 0 ? C.red(`${result.errors.length} 错误`) : "0 错误",
      result.warnings.length > 0 ? C.yellow(`${result.warnings.length} 提示`) : "0 提示",
    ].join(" · ");
    console.log(`${mark} ${result.file.padEnd(44)} ${C.dim(result.id.padEnd(22))} ${tail}`);
    for (const error of result.errors.slice(0, 8)) console.log(`    ${C.red("错误")} ${error}`);
    if (result.errors.length > 8) console.log(`    ${C.dim(`… 其余 ${result.errors.length - 8} 条错误`)}`);
    for (const warning of result.warnings.slice(0, 4)) console.log(`    ${C.yellow("提示")} ${warning}`);
    if (result.warnings.length > 4) console.log(`    ${C.dim(`… 其余 ${result.warnings.length - 4} 条提示`)}`);
  }

  if (manifestResult) {
    const mark = manifestResult.errors.length === 0 ? C.green("✓") : C.red("✗");
    console.log(
      `\n${mark} manifest ${manifestResult.file.padEnd(36)} ${C.dim(`auth=${manifestResult.auth}`)} ` +
        [
          manifestResult.errors.length > 0 ? C.red(`${manifestResult.errors.length} 错误`) : "0 错误",
          manifestResult.warnings.length > 0 ? C.yellow(`${manifestResult.warnings.length} 提示`) : "0 提示",
        ].join(" · "),
    );
    for (const error of manifestResult.errors) console.log(`    ${C.red("错误")} ${error}`);
    for (const warning of manifestResult.warnings) console.log(`    ${C.yellow("提示")} ${warning}`);
  }

  console.log(
    `\n共 ${results.length} 个 spec：${C.green(`${results.length - results.filter((r) => r.errors.length > 0).length} 通过`)} / ${
      results.some((r) => r.errors.length > 0) ? C.red(`${results.filter((r) => r.errors.length > 0).length} 失败`) : "0 失败"
    }${manifestResult ? ` · manifest ${manifestResult.errors.length === 0 ? C.green("通过") : C.red("失败")}` : ""}`,
  );
  return failed.length > 0 ? 1 : 0;
}
