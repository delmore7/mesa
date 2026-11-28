/**
 * `modu gap list|report`：项目缺口台账（读 `.modu/proposals/gaps/*.json`）。
 *
 * 原实现只在仓库态 dispatcher；这里搬到 server 载体，安装态/二进制可用。
 * 只读项目文件，不写配置；report 可选 --out 落聚合 JSON。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function runGap(argv: string[]): Promise<number> {
  const project = flag(argv, "project") ?? process.cwd();
  const json = argv.includes("--json");
  const out = flag(argv, "out");
  const dir = path.join(path.resolve(project), ".modu", "proposals", "gaps");
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  const items: Record<string, unknown>[] = [];
  const problems: string[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof (raw as { id?: unknown }).id !== "string" || typeof (raw as { title?: unknown }).title !== "string") {
        problems.push(`${file}: 缺 id/title`);
        continue;
      }
      items.push(raw as Record<string, unknown>);
    } catch (error) {
      problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  items.sort((a, b) => String(a.priority ?? "P2").localeCompare(String(b.priority ?? "P2")) || String(a.id).localeCompare(String(b.id)));
  const sub = argv[0] ?? "list";
  if (sub !== "list" && sub !== "report") {
    console.error("用法：modu gap list --project <dir> [--json] | modu gap report --project <dir> [--out <file>] [--json]");
    return 2;
  }

  if (sub === "list") {
    if (json) {
      console.log(JSON.stringify({ ok: problems.length === 0, count: items.length, items, problems }, null, 2));
      return 0;
    }
    for (const item of items) {
      console.log(`${String(item.priority ?? "P2").padEnd(3)} ${String(item.layer ?? "?").padEnd(3)} ${String(item.id)}  ${String(item.title)}`);
    }
    if (items.length === 0) console.log("项目里没有缺口记录（report_gap 写入 .modu/proposals/gaps/）");
    if (problems.length > 0) console.error(`! ${problems.length} 个文件未解析：${problems.join("；")}`);
    return 0;
  }

  const countBy = (key: string) => {
    const acc: Record<string, number> = {};
    for (const item of items) {
      const value = String(item[key] ?? "?");
      acc[value] = (acc[value] ?? 0) + 1;
    }
    return acc;
  };
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    project: path.resolve(project),
    total: items.length,
    byStatus: countBy("status"),
    byLayer: countBy("layer"),
    byPriority: countBy("priority"),
    byCapability: countBy("capability"),
    items,
    problems,
  };
  if (out) writeFileSync(path.resolve(out), `${JSON.stringify(report, null, 2)}\n`);
  if (json) {
    console.log(JSON.stringify({ ok: problems.length === 0, out: out ?? null, report }, null, 2));
    return 0;
  }
  console.log(`缺口 ${report.total} 条 · layer ${JSON.stringify(report.byLayer)} · priority ${JSON.stringify(report.byPriority)}`);
  if (out) console.log(`✓ 聚合报告 → ${out}`);
  return 0;
}
