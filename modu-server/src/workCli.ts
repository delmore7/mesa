/**
 * `modu work` —— 工作项的建 / 列 / 看（交付闭环 P1）。
 *
 *   modu work start --project <目录> --title "…" --kinds page,menu [--targets a,b] [--requirement req-…]
 *   modu work list  --project <目录> [--json]
 *   modu work show  --project <目录> --id wi-… [--json]
 *
 * 状态不在这里维护：`listWorkItems` 现扫提案现算（deriveStatus），所以本命令没有 `set-status`——
 * 状态落盘就会和提案漂移，这条是 [agent-delivery-loop.md](docs/requirements/agent-delivery-loop.md) §8-V2 的定案。
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { attentionItems } from "./attention.ts";
import { createWorkItem, listWorkItems } from "./workItems.ts";

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

const USAGE = `用法：
  modu work start --project <目录> --title "…" --kinds page,menu [--targets a,b] [--requirement req-…] [--json]
  modu work list  --project <目录> [--json]
  modu work show  --project <目录> --id wi-… [--json]
  modu work attention --project <目录> [--json]`;

const STATUS_LABEL: Record<string, string> = {
  open: "待提案",
  in_review: "待应用",
  blocked: "卡住",
  done: "已完成",
};

export async function runWorkCli(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "list";
  const json = argv.includes("--json");
  const projectDir = path.resolve(arg(argv, "project") ?? process.env.MODU_PROJECT_DIR ?? process.cwd());
  if (!existsSync(path.join(projectDir, ".modu"))) {
    console.error(`不是项目目录（缺 ${path.join(projectDir, ".modu")}）\n\n${USAGE}`);
    return 1;
  }

  if (sub === "start") {
    const result = createWorkItem(projectDir, {
      title: arg(argv, "title") ?? "",
      kinds: (arg(argv, "kinds") ?? "").split(",").map((item) => item.trim()).filter(Boolean),
      targets: (arg(argv, "targets") ?? "").split(",").map((item) => item.trim()).filter(Boolean),
      channel: "cli",
      requirement: arg(argv, "requirement"),
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (!result.ok || !result.workItem) {
      console.error("✗ 建工作项失败：");
      for (const problem of result.problems) console.error(`    ${problem}`);
      return 1;
    }
    console.log(`✓ 工作项 ${result.workItem.id}「${result.workItem.title}」（kinds=${result.workItem.kinds.join(",")}）`);
    console.log(`  下一步：modu change verify --project <目录> --id <cs-…> --work-item ${result.workItem.id}`);
    return 0;
  }

  if (sub === "attention") {
    const result = attentionItems(projectDir);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result.problems.length > 0 ? 1 : 0;
    }
    const total = Object.values(result.totals).reduce((sum, count) => sum + count, 0);
    if (total === 0) console.log("没有需要人处理的事项");
    for (const bucket of result.buckets) {
      if (bucket.items.length === 0) continue;
      console.log(`${bucket.label}（${bucket.items.length}）`);
      for (const item of bucket.items) console.log(`  · ${item.id}  ${item.title} —— ${item.why}`);
    }
    for (const problem of result.problems) console.log(`  ! ${problem}`);
    return result.problems.length > 0 ? 1 : 0;
  }

  const { entries, problems } = listWorkItems(projectDir);

  if (sub === "list") {
    if (json) {
      console.log(JSON.stringify({ ok: problems.length === 0, count: entries.length, entries, problems }, null, 2));
      return problems.length > 0 ? 1 : 0;
    }
    if (entries.length === 0) console.log("没有工作项（modu work start 建一个）");
    for (const entry of entries) {
      console.log(
        `· ${entry.id}  [${STATUS_LABEL[entry.status] ?? entry.status}]  ${entry.title}  （${entry.kinds.join(",")} / ${entry.changesets.length} 项提案）`,
      );
    }
    for (const problem of problems) console.log(`  ! ${problem}`);
    return problems.length > 0 ? 1 : 0;
  }

  if (sub === "show") {
    const id = arg(argv, "id");
    if (!id) {
      console.error(`缺 --id\n\n${USAGE}`);
      return 1;
    }
    const found = entries.find((entry) => entry.id === id);
    if (!found) {
      console.error(`找不到工作项：${id}`);
      return 1;
    }
    if (json) {
      console.log(JSON.stringify(found, null, 2));
      return 0;
    }
    console.log(`${found.id}「${found.title}」  [${STATUS_LABEL[found.status] ?? found.status}]`);
    console.log(`  kinds：${found.kinds.join(",")}`);
    console.log(`  目标：${found.targets.length > 0 ? found.targets.join(", ") : "（未指定）"}`);
    console.log(`  来源：${found.origin.channel}${found.origin.requirement ? ` / 需求 ${found.origin.requirement}` : ""}`);
    console.log(`  提案：${found.changesets.length > 0 ? found.changesets.join(", ") : "（还没有）"}`);
    return 0;
  }

  console.error(`未知子命令：${sub}\n\n${USAGE}`);
  return 1;
}
