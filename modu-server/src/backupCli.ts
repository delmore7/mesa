/**
 * `modu backup` / `modu restore` 的命令行面（薄壳：解析参数 → 调 backup.ts → 打印）。
 *
 *   modu backup  --project <目录> [--out <路径>] [--dry-run] [--json]
 *   modu backup  ls --project <目录> [--json]
 *   modu restore --project <目录> --from <备份文件> [--force] [--dry-run] [--json]
 *
 * 退出码即门禁：成功 0，失败 1。`--json` 给 CI/agent（不打印进度、只给结构化结果）。
 */
import { backupProject, listBackups, restoreProject } from "./backup.ts";

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export async function runBackup(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dryRun = argv.includes("--dry-run");
  const project = flag(argv, "--project");
  if (!project) {
    console.error("用法：modu backup --project <项目目录> [--out <路径>] [--dsn <连接串>] [--dry-run] [--json]");
    console.error("      modu backup ls --project <项目目录> [--json]");
    return 1;
  }

  if (argv[0] === "ls") {
    const backups = listBackups(project);
    if (json) {
      console.log(JSON.stringify({ backups }, null, 2));
      return 0;
    }
    if (backups.length === 0) {
      console.log("没有备份");
      return 0;
    }
    console.log(`已有备份（${backups.length}）：`);
    for (const backup of backups) console.log(`  ${backup.at}  ${human(backup.bytes).padStart(9)}  ${backup.file}`);
    return 0;
  }

  const result = await backupProject({ projectDir: project, out: flag(argv, "--out"), dryRun, dsn: flag(argv, "--dsn") });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    console.error("✗ 备份失败：");
    for (const problem of result.problems) console.error(`  - ${problem}`);
    return 1;
  }
  console.log(`${dryRun ? "[dry-run] " : ""}库：${result.databases.map((entry) => `${entry.kind}${entry.exists ? "" : "(无)"}`).join(" / ")}`);
  if (dryRun) {
    console.log(`[dry-run] 将写入：${result.output}`);
    return 0;
  }
  console.log(`✓ 已备份 → ${result.output}`);
  if (result.manifest) {
    for (const db of result.manifest.databases) {
      console.log(`  ${db.kind.padEnd(6)} ${human(db.bytes).padStart(9)}  ${db.tables.length} 张表  ← ${db.source}`);
    }
    console.log(`  清单：${(result.output ?? "").replace(/\.(modubak|pgdump)$/, ".json")}`);
  }
  return 0;
}

export async function runRestore(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dryRun = argv.includes("--dry-run");
  const project = flag(argv, "--project");
  const from = flag(argv, "--from");
  if (!project || !from) {
    console.error("用法：modu restore --project <项目目录> --from <备份文件> [--force] [--dsn <连接串>] [--dry-run] [--json]");
    return 1;
  }
  const result = await restoreProject({ projectDir: project, from, force: argv.includes("--force"), dryRun, dsn: flag(argv, "--dsn") });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    console.error("✗ 恢复失败：");
    for (const problem of result.problems) console.error(`  - ${problem}`);
    return 1;
  }
  if (result.safetyBackup) console.log(`已先备份现有库 → ${result.safetyBackup}`);
  for (const entry of result.restored) {
    console.log(`${dryRun ? "[dry-run] " : "✓ "}恢复 ${entry.kind} → ${entry.dir}（${human(entry.bytes)}）`);
  }
  return 0;
}
