/**
 * `modu change`（N 卡 R2-B B3/B4）：提案的清单、查看、应用、回滚。
 *
 *   modu change list   --project <目录> [--json]
 *   modu change show   --project <目录> --id <cs-...>
 *   modu change apply  --project <目录> --id <cs-...> --target uat|prod [--dry-run] [--json]
 *   modu change rollback --project <目录> --id <cs-...> [--reason "…"]
 *
 * 为什么应用必须在 CLI：驾驶舱是评审面，它的两条写端点只碰 `proposals/` 与 `audit/`。
 * 「点一下就改生产配置」的 API 是不做的（D6）——但「人确认过、再执行」的路径必须有，
 * 否则提案就成了只读的摆设。
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { CHANGE_SET_STATUS_LABEL, actionsFrom, changeSetSummary } from "@modu/core/proposal/changeSet.ts";

import { applyChangeSet, readApplyRecord, rollbackChangeSet } from "./changeApply.ts";
import { verifyChangeSet } from "./changeVerify.ts";
import { listProposals, readProposal } from "./proposalStore.ts";

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

const USAGE = `用法：
  modu change list     --project <目录> [--json]
  modu change show     --project <目录> --id <cs-...> [--json]
  modu change verify   --project <目录> --id <cs-...> [--target uat|prod] [--work-item wi-...] [--json]
  modu change apply    --project <目录> --id <cs-...> --target uat|prod [--dry-run] [--allow-unverified] [--json]
  modu change rollback --project <目录> --id <cs-...> [--reason "…"] [--json]`;

export async function runChange(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "list";
  const projectFlag = arg(argv, "project");
  const projectDir = path.resolve(projectFlag ?? process.cwd());
  const json = argv.includes("--json");

  if (!existsSync(path.join(projectDir, ".modu"))) {
    console.error(`不是项目目录（缺 ${path.join(projectDir, ".modu")}）\n\n${USAGE}`);
    return 1;
  }

  if (sub === "list") {
    const { entries, problems } = listProposals(projectDir);
    if (json) {
      console.log(JSON.stringify({ ok: true, count: entries.length, entries, problems }, null, 2));
      return 0;
    }
    if (entries.length === 0) console.log("没有提案（驾驶舱提交后会落在 .modu/proposals/changes/）");
    for (const entry of entries) {
      const mark = entry.broken ? "✗" : "·";
      console.log(
        `${mark} ${entry.id}  [${CHANGE_SET_STATUS_LABEL[entry.status] ?? entry.status}]  ${entry.title}  （${entry.itemCount} 项 / ${entry.author.id} / ${entry.createdAt}）`,
      );
    }
    for (const problem of problems) console.log(`  ! ${problem}`);
    return 0;
  }

  if (sub === "show") {
    const id = arg(argv, "id");
    if (!id) {
      console.error(`缺 --id\n\n${USAGE}`);
      return 1;
    }
    const read = readProposal(projectDir, id);
    if (!read.ok || !read.changeSet) {
      console.error(read.problems.join("\n"));
      return 1;
    }
    const record = readApplyRecord(projectDir, id);
    if (json) {
      console.log(JSON.stringify({ ok: true, changeSet: read.changeSet, problems: read.problems, applyRecord: record ?? null }, null, 2));
      return read.problems.length === 0 ? 0 : 1;
    }
    const changeSet = read.changeSet;
    console.log(changeSetSummary(changeSet));
    console.log(`  标题：${changeSet.title}`);
    console.log(`  作者：${changeSet.author.kind}/${changeSet.author.id}  提交：${changeSet.createdAt}`);
    if (changeSet.decision) console.log(`  审批：${changeSet.decision.by} @ ${changeSet.decision.at}${changeSet.decision.note ? ` —— ${changeSet.decision.note}` : ""}`);
    if (changeSet.apply) console.log(`  应用：${changeSet.apply.by} @ ${changeSet.apply.at}（${changeSet.apply.channel} / ${changeSet.apply.result}）`);
    if (changeSet.rollback) console.log(`  回滚：${changeSet.rollback.by} @ ${changeSet.rollback.at}${changeSet.rollback.reason ? ` —— ${changeSet.rollback.reason}` : ""}`);
    for (const item of changeSet.items) {
      console.log(`    · ${item.kind} → ${item.target}  beforeHash=${item.beforeHash ?? "（新增）"}`);
    }
    console.log(`  可执行动作：${actionsFrom(changeSet.status).join(" / ") || "无（终态）"}`);
    if (record) console.log(`  应用落点：${record.target}（${record.targetDir}），${record.files.length} 个文件`);
    for (const problem of read.problems) console.log(`  ! ${problem}`);
    return read.problems.length === 0 ? 0 : 1;
  }

  if (sub === "apply") {
    const id = arg(argv, "id");
    const target = arg(argv, "target") ?? "prod";
    if (!id) {
      console.error(`缺 --id\n\n${USAGE}`);
      return 1;
    }
    const dryRun = argv.includes("--dry-run");
    const result = applyChangeSet({
      projectDir,
      id,
      target,
      actor: arg(argv, "actor") ?? process.env.MODU_ACTOR ?? "cli",
      channel: "cli",
      dryRun,
      allowUnverified: argv.includes("--allow-unverified"),
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      console.error(`✗ 未应用：`);
      for (const problem of result.problems) console.error(`    ${problem}`);
      return 1;
    }
    console.log(dryRun ? "✓ 预检通过（--dry-run：一个文件都没写）" : `✓ 已写入 ${result.applied.length} 个文件`);
    for (const file of result.applied) {
      console.log(`    ${file.kind} → ${file.target}${file.backup ? `  （备份 ${file.backup}）` : "（新增）"}`);
    }
    return 0;
  }

  if (sub === "verify") {
    const id = arg(argv, "id");
    if (!id) {
      console.error(`缺 --id\n\n${USAGE}`);
      return 1;
    }
    const result = await verifyChangeSet({
      projectDir,
      id,
      target: arg(argv, "target") ?? "prod",
      actor: arg(argv, "actor") ?? process.env.MODU_ACTOR ?? "cli",
      workItemId: arg(argv, "work-item"),
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      console.error("✗ 判决 failed（内容门禁未过，已写入提案）：");
      for (const problem of result.problems) console.error(`    ${problem}`);
      return 1;
    }
    const gateText = (result.verification?.gates ?? []).map((gate) => `${gate.id}:${gate.status}`).join("、");
    console.log(`✓ 判决 passed（afterHash=${result.verification?.afterHash.slice(0, 19)}…；门禁 ${gateText}）——apply 的门已具备`);
    return 0;
  }

  if (sub === "rollback") {
    const id = arg(argv, "id");
    if (!id) {
      console.error(`缺 --id\n\n${USAGE}`);
      return 1;
    }
    const result = rollbackChangeSet({
      projectDir,
      id,
      actor: arg(argv, "actor") ?? process.env.MODU_ACTOR ?? "cli",
      reason: arg(argv, "reason"),
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      console.error("✗ 未回滚：");
      for (const problem of result.problems) console.error(`    ${problem}`);
      return 1;
    }
    console.log(`✓ 已回滚（恢复 ${result.restored} 项）`);
    return 0;
  }

  console.error(`未知子命令：${sub}\n\n${USAGE}`);
  return 1;
}
