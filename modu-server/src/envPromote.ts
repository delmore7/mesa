/**
 * `modu env promote <env>`：把某个环境里**已应用**的提案按 ChangeSet 粒度晋升到 prod（N 卡 R3 C4）。
 *
 * 为什么按提案粒度而不是整目录覆盖：UAT 里总有临时试验（改个标题看效果、临时关个入口）。
 * 整目录覆盖会把这些顺手带进生产——那正是「有 UAT 反而更危险」的由来。
 *
 * 三条判据：
 *   1. **只晋升已应用的提案**：UAT 里手工改的文件不在提案里，因而不在晋升清单里；
 *      `--id` 可以只晋升指定的几份（默认全部）。
 *   2. **prod 侧并发保护**：prod 目标文件当前摘要必须等于提案里的 `beforeHash`。
 *      不等就跳过并报出来——说明提案生成之后 prod 被人改过，直接覆盖会丢改动。
 *   3. **写前备份 + 审计带 env 与 changeSetId**：晋升是最容易「事后想不起改了什么」的动作，
 *      所以这两样都不能省。
 *
 * 与 `applyChangeSet` 的关系：应用是「按提案内容写文件」，晋升是「把 UAT 里**已经验证过**的
 * 文件内容搬到 prod」。内容从 UAT 目录取（而不是从提案的 after 取），因为 UAT 上可能
 * 又按实际效果微调过——那种微调是有价值的，也正是「先 UAT 后 prod」的意义。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describeTarget, resolveTarget } from "@modu/core/proposal/target.ts";

import { appendProposalAudit, hashOfFile, readProposal } from "./proposalStore.ts";
import type { ApplyRecord } from "./changeApply.ts";
import { readEnvRegistry } from "./envs.ts";

export interface PromoteInput {
  projectDir: string;
  env: string;
  actor: string;
  /** 只晋升这些提案 id（缺省 = 该环境下全部已应用的） */
  ids?: string[];
  dryRun?: boolean;
  now?: () => Date;
}

export interface PromoteFile {
  changeSetId: string;
  target: string;
  kind: string;
  /** prod 侧应用前的摘要（null = 新建） */
  beforeHash: string | null;
  backup: string | null;
}

export interface PromoteResult {
  ok: boolean;
  problems: string[];
  /** 真正写了的文件 */
  promoted: PromoteFile[];
  /** 被跳过的（原因写在 problems 里） */
  skipped: number;
  envDir?: string;
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/** 该环境下已应用的提案清单（读 `.modu/proposals/.applied/*.json`） */
export function appliedInEnv(projectDir: string, env: string): ApplyRecord[] {
  const dir = path.join(projectDir, ".modu", "proposals", ".applied");
  if (!existsSync(dir)) return [];
  const records: ApplyRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const record = JSON.parse(readFileSync(file, "utf8")) as ApplyRecord;
      if (record?.target === env && Array.isArray(record.files)) records.push(record);
    } catch {
      // 坏记录跳过：一条坏记录不该让整个晋升不可用（它会以「提案没被晋升」的形式暴露）
    }
  }
  return records.sort((left, right) => (left.appliedAt < right.appliedAt ? -1 : 1));
}

export function promoteEnv(input: PromoteInput): PromoteResult {
  const now = input.now ?? (() => new Date());
  const projectDir = path.resolve(input.projectDir);
  const problems: string[] = [];

  const { registry, problems: registryProblems } = readEnvRegistry(projectDir);
  if (registryProblems.length > 0) return { ok: false, problems: registryProblems, promoted: [], skipped: 0 };
  const resolution = resolveTarget({ target: input.env, projectDir, envs: registry.envs });
  if (!resolution.ok) return { ok: false, problems: resolution.problems, promoted: [], skipped: 0 };
  if (resolution.isProd) {
    return { ok: false, problems: ["promote 的目标必须是一个派生环境（prod 不需要晋升）"], promoted: [], skipped: 0 };
  }
  const envDir = resolution.dir;
  if (!existsSync(path.join(envDir, ".modu"))) {
    return { ok: false, problems: [`环境目录不是 modu 项目：${envDir}（modu env list 看看还在不在）`], promoted: [], skipped: 0 };
  }

  const records = appliedInEnv(projectDir, input.env).filter(
    (record) => !input.ids || input.ids.includes(record.changeSetId),
  );
  if (records.length === 0) {
    return {
      ok: false,
      problems: [`环境 ${input.env} 里没有已应用的提案：先 modu change apply <id> --target ${input.env}`],
      promoted: [],
      skipped: 0,
    };
  }

  const promoted: PromoteFile[] = [];
  let skipped = 0;
  for (const record of records) {
    // 提案本体要读得到：状态与 item 的 beforeHash 都从它来（apply record 只记落点）
    const read = readProposal(projectDir, record.changeSetId);
    if (!read.ok || !read.changeSet) {
      problems.push(`${record.changeSetId}: 提案读不出来（${read.problems.join("；")}），跳过`);
      skipped += record.files.length;
      continue;
    }
    const items = new Map(read.changeSet.items.map((item) => [item.target, item]));
    for (const file of record.files) {
      const item = items.get(file.target);
      const source = path.join(envDir, file.target);
      if (!existsSync(source)) {
        problems.push(`${record.changeSetId}: 环境里没有 ${file.target}（被手工删了？），跳过`);
        skipped += 1;
        continue;
      }
      // prod 侧并发保护：用提案里的 beforeHash（= 提案生成时 prod 的内容）
      const prodHash = hashOfFile(projectDir, file.target);
      if (item && prodHash !== item.beforeHash) {
        problems.push(
          `${record.changeSetId}: prod 的 ${file.target} 在提案生成后被改过（期望 ${item.beforeHash ?? "不存在"}，实际 ${prodHash ?? "不存在"}），跳过`,
        );
        skipped += 1;
        continue;
      }
      if (input.dryRun) {
        promoted.push({ changeSetId: record.changeSetId, target: file.target, kind: file.kind, beforeHash: prodHash, backup: null });
        continue;
      }
      const absolute = path.join(projectDir, file.target);
      let backup: string | null = null;
      if (existsSync(absolute)) {
        const relative = path.join(".modu", ".backup", file.kind, `${stamp(now())}-${path.basename(file.target)}`);
        mkdirSync(path.dirname(path.join(projectDir, relative)), { recursive: true });
        copyFileSync(absolute, path.join(projectDir, relative));
        backup = relative.split(path.sep).join("/");
      }
      mkdirSync(path.dirname(absolute), { recursive: true });
      copyFileSync(source, absolute);
      promoted.push({ changeSetId: record.changeSetId, target: file.target, kind: file.kind, beforeHash: prodHash, backup });
    }
  }

  if (!input.dryRun && promoted.length > 0) {
    const at = now().toISOString();
    const file = path.join(projectDir, ".modu", "proposals", ".promoted", `${stamp(now())}-${input.env}.json`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ env: input.env, envDir, at, actor: input.actor, files: promoted }, null, 2)}\n`,
      "utf8",
    );
    for (const changeSetId of new Set(promoted.map((entry) => entry.changeSetId))) {
      appendProposalAudit(projectDir, {
        ts: at,
        action: "changes.promote",
        actor: input.actor,
        project: projectDir,
        entity: "proposal",
        entityId: changeSetId,
        changeSetId,
        from: input.env,
        to: "prod",
        summary: `从 ${describeTarget(resolution)} 晋升 ${promoted.filter((entry) => entry.changeSetId === changeSetId).length} 个文件到 prod`,
        result: "ok",
        code: 200,
      });
    }
  }

  return { ok: promoted.length > 0 || input.dryRun === true, problems, promoted, skipped, envDir };
}
