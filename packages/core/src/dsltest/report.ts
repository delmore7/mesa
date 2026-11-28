export interface CoverageReport {
  specs: {
    rules: { total: number; tested: string[]; untested: string[] };
    machines: { total: number; tested: string[]; untested: string[] };
    commands: { total: number; tested: string[]; untested: string[] };
    pages: { total: number; tested: string[]; untested: string[] };
  };
  tiers: Record<string, number>;
  summary: { files: number; cases: number; passed: number; failed: number; fileErrors: number };
}

export function buildReport(project: DslTestProjectRef, results: FileResult[]): CoverageReport {
  const pick = (kind: string) => results.filter((item) => item.kind === kind).map((item) => item.target);
  const tested = (kind: string) => [...new Set(pick(kind))];
  const untested = (ids: Array<unknown>, testedIds: string[]) =>
    ids.map(String).filter((id) => !testedIds.includes(id));

  const rulesTested = tested("rule");
  const machinesTested = tested("machine");
  const commandsTested = tested("command");
  const pagesTested = tested("page");

  const tiers: Record<string, number> = {};
  for (const item of results) {
    if (item.tier) tiers[item.tier] = (tiers[item.tier] ?? 0) + 1;
  }

  const cases = results.flatMap((item) => item.cases);
  return {
    specs: {
      rules: {
        total: project.bundle.rules.length,
        tested: rulesTested,
        untested: untested(project.bundle.rules.map((item) => item.id), rulesTested),
      },
      machines: {
        total: project.bundle.machines.length,
        tested: machinesTested,
        untested: untested(project.bundle.machines.map((item) => item.id), machinesTested),
      },
      commands: {
        total: project.bundle.commands.length,
        tested: commandsTested,
        untested: untested(project.bundle.commands.map((item) => item.id), commandsTested),
      },
      pages: {
        total: project.pages.size,
        tested: pagesTested,
        untested: untested([...project.pages.keys()], pagesTested),
      },
    },
    tiers,
    summary: {
      files: results.length,
      cases: cases.length,
      passed: cases.filter((item) => item.pass).length,
      failed: cases.filter((item) => !item.pass).length,
      fileErrors: results.reduce((sum, item) => sum + item.errors.length, 0),
    },
  };
}

export function printReport(report: CoverageReport): void {
  const s = report.specs;
  console.log("\n=== spec 覆盖率与表达力台账 ===");
  for (const [label, entry] of [
    ["rules", s.rules],
    ["machines", s.machines],
    ["commands", s.commands],
    ["pages", s.pages],
  ] as const) {
    const mark = entry.untested.length === 0 ? "✓" : "!";
    console.log(
      ` ${mark} ${label.padEnd(9)} ${entry.tested.length}/${entry.total} 有用例` +
        (entry.untested.length > 0 ? `（未测：${entry.untested.join("、")}）` : ""),
    );
  }
  const tierText = Object.entries(report.tiers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tier, count]) => `${tier}×${count}`)
    .join("  ");
  console.log(` 台账：${tierText || "（无 tier 标注）"}`);
}

// 仅类型引用（避免与 runner.ts 循环 import 值）
import type { FileResult } from "./types.ts";

interface DslTestProjectRef {
  bundle: {
    rules: Array<Record<string, unknown>>;
    machines: Array<Record<string, unknown>>;
    commands: Array<Record<string, unknown>>;
    integrations: Array<Record<string, unknown>>;
  };
  pages: Map<string, unknown>;
}
