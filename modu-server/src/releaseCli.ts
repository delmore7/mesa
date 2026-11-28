/**
 * `modu release`：版本记录与备注（N 卡 R3 C2）。
 *
 *   modu release show --project <目录> [--json]
 *   modu release note --project <目录> --version <v> [--note "…"] [--force] [--json]
 *
 * 为什么版本记录要过发布检查：一份「记录下来了但其实发布检查没过」的版本，
 * 三个月后会被当成「那次是可以发的」。所以 `note` 默认在检查有 `fail` 时拒绝写入，
 * `--force` 才能压过去——而压过去这个动作本身会进审计。
 *
 * 写入 `.modu/releases.json`（随项目走，git 可跟踪）：
 *   { "version": "1.2.0", "at": "…", "note": "…", "history": [ {…}, … ] }
 * 只有 `version/at/note` 是当前版本，`history` 是只追加的流水。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { buildSnapshot, loadCockpitIam } from "./cockpitData.ts";
import { appendProposalAudit } from "./proposalStore.ts";

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

interface ReleaseRecord {
  version: string;
  at: string;
  note?: string;
  history: Array<{ version: string; at: string; note?: string }>;
}

function releasesFile(projectDir: string): string {
  return path.join(projectDir, ".modu", "releases.json");
}

function readReleases(projectDir: string): { record: ReleaseRecord | null; problems: string[] } {
  const file = releasesFile(projectDir);
  if (!existsSync(file)) return { record: null, problems: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<ReleaseRecord>;
    if (typeof raw?.version !== "string" || typeof raw?.at !== "string") {
      return { record: null, problems: [".modu/releases.json 缺 version 或 at"] };
    }
    return {
      record: { version: raw.version, at: raw.at, note: raw.note, history: Array.isArray(raw.history) ? raw.history : [] },
      problems: [],
    };
  } catch (error) {
    return { record: null, problems: [`.modu/releases.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`] };
  }
}

export async function runRelease(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "show";
  const projectFlag = flag(argv, "project");
  const projectDir = path.resolve(projectFlag ?? process.cwd());
  const json = argv.includes("--json");

  if (!existsSync(path.join(projectDir, ".modu"))) {
    console.error(`不是项目目录（缺 ${path.join(projectDir, ".modu")}）`);
    console.error("用法：modu release show --project <目录> | modu release note --project <目录> --version <v> [--note …] [--force]");
    return 1;
  }

  const { record, problems } = readReleases(projectDir);

  if (sub === "show") {
    if (json) {
      console.log(JSON.stringify({ ok: problems.length === 0, record, problems }, null, 2));
      return problems.length === 0 ? 0 : 1;
    }
    for (const problem of problems) console.error(`  ! ${problem}`);
    if (!record) {
      console.log("还没有版本记录（modu release note --version <v> 记一次）");
      return problems.length === 0 ? 0 : 1;
    }
    console.log(`当前版本 ${record.version}（${record.at}）${record.note ? ` —— ${record.note}` : ""}`);
    if (record.history.length > 0) {
      console.log(`历史（${record.history.length} 条）：`);
      for (const entry of record.history.slice().reverse().slice(0, 10)) {
        console.log(`  ${entry.version.padEnd(12)} ${entry.at}${entry.note ? `  ${entry.note}` : ""}`);
      }
    }
    return problems.length === 0 ? 0 : 1;
  }

  if (sub !== "note") {
    console.error(`未知子命令：${sub}`);
    return 1;
  }

  const version = flag(argv, "version");
  if (!version) {
    console.error("缺 --version（例：--version 1.2.0）");
    return 1;
  }
  const note = flag(argv, "note");
  const snapshot = buildSnapshot(projectDir, { iam: await loadCockpitIam(projectDir) });
  const blockers = snapshot.release.checks.filter((check) => check.status === "fail");

  if (blockers.length > 0 && !argv.includes("--force")) {
    if (json) {
      console.log(JSON.stringify({ ok: false, blockedBy: blockers.map((check) => check.id), checks: snapshot.release.checks }, null, 2));
      return 1;
    }
    console.error("✗ 发布检查未通过，不记版本：");
    for (const check of blockers) console.error(`  - ${check.label}：${check.detail}${check.hint ? `（${check.hint}）` : ""}`);
    console.error("  确认要强记请加 --force（会进审计）");
    return 1;
  }

  const at = new Date().toISOString();
  const next: ReleaseRecord = {
    version,
    at,
    ...(note ? { note } : {}),
    history: [...(record?.history ?? []), ...(record ? [{ version: record.version, at: record.at, ...(record.note ? { note: record.note } : {}) }] : [])],
  };
  writeFileSync(releasesFile(projectDir), `${JSON.stringify(next, null, 2)}\n`, "utf8");

  // 版本记录进审计：之后回看「这个版本是哪次检查之后发的、备注是什么」
  appendProposalAudit(projectDir, {
    ts: at,
    action: "release.note",
    actor: flag(argv, "actor") ?? process.env.MODU_ACTOR ?? "cli",
    project: projectDir,
    entity: "release",
    entityId: version,
    changeSetId: "",
    to: version,
    summary: `${version}${note ? `：${note}` : ""}${blockers.length > 0 ? "（检查未通过，--force 记录）" : ""}`,
    result: blockers.length > 0 ? "rejected" : "ok",
    code: 200,
    ...(blockers.length > 0 ? { reason: blockers.map((check) => check.id).join(",") } : {}),
  });

  if (json) {
    console.log(JSON.stringify({ ok: true, record: next, forced: blockers.length > 0 }, null, 2));
    return 0;
  }
  console.log(`✓ 记下版本 ${version}${blockers.length > 0 ? "（发布检查未通过，已按 --force 记录）" : ""}`);
  for (const warn of snapshot.release.checks.filter((check) => check.status === "warn")) {
    console.log(`  · 告警：${warn.label} — ${warn.detail}`);
  }
  return 0;
}
