/**
 * `modu metric` / `modu chart`：分析 IR 的单一写者（校验 → 备份 → 原子写）。
 *
 *   modu metric apply --project <目录> --file <metrics.json | -> [--dry] [--json]
 *   modu chart  apply --project <目录> --file <charts.json  | -> [--dry] [--json]
 *
 * 与 model/menu/datasource 同一条纪律：写前校验（与 serve/check 同一份解析器）、
 * 写前备份、原子替换；跨文件引用也在落盘前对账（指标变更不得让既有 charts.json 失效，
 * 图表变更必须引用当前 models/metrics 里存在的指标与维度）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parseChartsFile, parseMetricsFile, type MetricSpec } from "@modu/core/analytics/metrics.ts";
import { validateChartsFile, validateMetricsFile } from "./projectValidate.ts";

function arg(argv: string[], name: string, fallback = ""): string {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : fallback;
}

function readInput(file: string | undefined, usage: string): { raw?: unknown; error?: string; code: number } {
  if (!file) return { error: usage, code: 2 };
  let text: string;
  try {
    text = file === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(file), "utf8");
  } catch (error) {
    return { error: `读不到输入：${error instanceof Error ? error.message : String(error)}`, code: 1 };
  }
  try {
    return { raw: JSON.parse(text), code: 0 };
  } catch (error) {
    return { error: `输入不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, code: 1 };
  }
}

function metricsOf(projectDir: string): MetricSpec[] {
  const file = path.join(projectDir, ".modu", "metrics.json");
  if (!existsSync(file)) return [];
  try {
    return parseMetricsFile(JSON.parse(readFileSync(file, "utf8"))).metrics;
  } catch {
    return [];
  }
}

function writeWithBackup(projectDir: string, fileName: string, data: unknown): string {
  const target = path.join(projectDir, ".modu", fileName);
  const backupDir = path.join(projectDir, ".modu", ".backup");
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (existsSync(target)) {
    writeFileSync(path.join(backupDir, `${fileName.replace(/\.json$/u, "")}-${stamp}.json`), readFileSync(target, "utf8"), "utf8");
  }
  const temp = `${target}.tmp-${stamp}`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(temp, target);
  return target;
}

async function applyKind(kind: "metric" | "chart", argv: string[]): Promise<number> {
  const name = kind === "metric" ? "metrics.json" : "charts.json";
  const usage = `用法：modu ${kind} apply --project <目录> --file <${name} | -> [--dry] [--json]`;
  const sub = argv[0] ?? "apply";
  if (sub !== "apply") {
    console.error(usage);
    return 2;
  }
  const rest = argv.slice(1);
  const projectDir = path.resolve(arg(rest, "project", process.cwd()));
  const dry = rest.includes("--dry");
  const json = rest.includes("--json");
  const input = readInput(arg(rest, "file"), usage);
  if (input.error !== undefined) {
    if (json) console.log(JSON.stringify({ ok: false, error: { code: input.code === 2 ? "USAGE" : "INPUT_INVALID", message: input.error } }));
    else console.error(`✗ ${input.error}`);
    return input.code;
  }
  const raw = input.raw;

  let errors: string[];
  let summary: string;
  if (kind === "metric") {
    const verdict = validateMetricsFile(raw);
    errors = verdict.errors;
    const metrics = parseMetricsFile(raw).metrics;
    summary = `${metrics.length} 个指标`;
    // 既有 charts.json 不能因指标变更变成坏引用（与 change apply 同一口径）
    const chartsFile = path.join(projectDir, ".modu", "charts.json");
    if (errors.length === 0 && existsSync(chartsFile)) {
      try {
        const charts = parseChartsFile(JSON.parse(readFileSync(chartsFile, "utf8")), metrics);
        errors.push(...charts.errors.map((message) => `既有 charts.json 将失效：${message}`));
      } catch (error) {
        errors.push(`既有 charts.json 无法读取：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } else {
    const verdict = validateChartsFile(raw, metricsOf(projectDir));
    errors = verdict.errors;
    summary = `${parseChartsFile(raw, metricsOf(projectDir)).charts.length} 个图表`;
  }

  if (errors.length > 0) {
    if (json) console.log(JSON.stringify({ ok: false, error: { code: kind === "metric" ? "METRIC_INVALID" : "CHART_INVALID", message: errors.join("；") }, errors }));
    else {
      for (const message of errors) console.error(`✗ ${message}`);
      console.error(`（${name} 没有写入；修完再来）`);
    }
    return 1;
  }
  if (dry) {
    if (json) console.log(JSON.stringify({ ok: true, dry: true, kind, summary }));
    else console.log(`✓ 校验通过（${summary}）· dry-run，未写盘`);
    return 0;
  }
  const target = writeWithBackup(projectDir, name, raw);
  if (json) console.log(JSON.stringify({ ok: true, kind, wrote: target, summary }));
  else console.log(`✓ 已写入 ${name}（${summary}）`);
  if (kind === "metric") console.log("  注意：新指标/改维度后，已装载的图表若按 ChartSpec 引用需同步更新 charts.json");
  return 0;
}

export async function runMetric(argv: string[]): Promise<number> {
  return applyKind("metric", argv);
}

export async function runChart(argv: string[]): Promise<number> {
  return applyKind("chart", argv);
}
