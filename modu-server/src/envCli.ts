/**
 * `modu env` 的命令行面（薄壳：解析参数 → 调 envs.ts → 打印）。
 *
 *   modu env create  <name> --project <目录> [--dir <目标>] [--force] [--dry-run] [--json]
 *   modu env list           --project <目录> [--json]
 *   modu env promote <name> --project <目录> [--id <cs-...>]... [--dry-run] [--json]
 *     （R3 C4：把该环境里已应用的提案按 ChangeSet 粒度晋升到 prod）
 *
 * 退出码即门禁：成功 0，失败 1。
 *
 * 为什么没有 `modu env delete`：删目录是不可逆的（里面有独立库）。
 * 要删就 `rm -rf` 那个目录再手工去掉 `envs.json` 里的条目——把「不可逆动作」
 * 交给用户显式执行，比给一个会被 `--yes` 顺手的子命令安全。
 */
import { promoteEnv } from "./envPromote.ts";
import { createEnv, listEnvs } from "./envs.ts";

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function runEnv(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const sub = argv[0];
  const project = flag(argv, "--project");

  if (sub === "list") {
    if (!project) {
      console.error("用法：modu env list --project <目录> [--json]");
      return 1;
    }
    const { entries, problems } = listEnvs(project);
    if (json) {
      console.log(JSON.stringify({ entries, problems }, null, 2));
      return problems.length === 0 ? 0 : 1;
    }
    for (const problem of problems) console.error(`  ! ${problem}`);
    if (entries.length === 0) {
      console.log("没有派生环境（modu env create uat --project <目录> 建一个）");
      return problems.length === 0 ? 0 : 1;
    }
    console.log(`已登记环境（${entries.length}）：`);
    for (const entry of entries) {
      const state = entry.exists ? " " : "缺目录";
      console.log(`  ${entry.name.padEnd(12)} ${entry.appId.padEnd(24)} ${state.padEnd(6)} ${entry.database ?? "PGlite(自有 dataDir)"}`);
      console.log(`  ${"".padEnd(12)} ${entry.dir}`);
    }
    return problems.length === 0 ? 0 : 1;
  }

  if (sub === "promote") {
    const name = argv[1];
    if (!project || !name || name.startsWith("--")) {
      console.error("用法：modu env promote <name> --project <目录> [--id <cs-...>]... [--dry-run] [--json]");
      return 1;
    }
    // `--id` 可重复：只晋升指定的几份提案（缺省 = 该环境下全部已应用的）
    const ids: string[] = [];
    argv.forEach((token, index) => {
      if (token === "--id" && argv[index + 1]) ids.push(argv[index + 1]);
    });
    const result = promoteEnv({
      projectDir: project,
      env: name,
      actor: flag(argv, "--actor") ?? process.env.MODU_ACTOR ?? "cli",
      ids: ids.length > 0 ? ids : undefined,
      dryRun: argv.includes("--dry-run"),
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    for (const problem of result.problems) console.error(`  ! ${problem}`);
    if (!result.ok) {
      console.error("✗ 没有可晋升的内容");
      return 1;
    }
    const dryRun = argv.includes("--dry-run");
    console.log(`${dryRun ? "[dry-run] " : "✓ "}从 ${name} 晋升 ${result.promoted.length} 个文件到 prod${result.skipped > 0 ? `（跳过 ${result.skipped}）` : ""}`);
    for (const file of result.promoted) {
      console.log(`  ${file.changeSetId}  ${file.kind} → ${file.target}${file.backup ? `（备份 ${file.backup}）` : "（新增）"}`);
    }
    return 0;
  }

  if (sub !== "create") {
    console.error("用法：modu env create <name> --project <目录> [--dir <目标>] [--force] [--dry-run] [--json]");
    console.error("      modu env list --project <目录> [--json]");
    console.error("      modu env promote <name> --project <目录> [--id <cs-...>]... [--dry-run] [--json]");
    return 1;
  }

  const name = argv[1];
  if (!project || !name || name.startsWith("--")) {
    console.error("用法：modu env create <name> --project <目录> [--dir <目标>] [--force] [--dry-run] [--json]");
    return 1;
  }

  const result = createEnv({
    projectDir: project,
    name,
    targetDir: flag(argv, "--dir"),
    force: argv.includes("--force"),
    dryRun: argv.includes("--dry-run"),
  });

  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    console.error("✗ 环境创建失败：");
    for (const problem of result.problems) console.error(`  - ${problem}`);
    return 1;
  }
  const dryRun = argv.includes("--dry-run");
  console.log(`${dryRun ? "[dry-run] " : "✓ "}环境 ${name} → ${result.envDir}`);
  console.log(`  appId：${result.appId}`);
  console.log(`  复制 ${result.copied.length} 项：${result.copied.join(", ")}`);
  if (result.skipped.length > 0) {
    console.log(`  未复制（运行时状态，UAT 从干净状态开始）：${result.skipped.join(", ")}`);
  }
  if (!dryRun) {
    console.log("");
    console.log("下一步：");
    console.log(`  npm run apps -- add --app ${name} --dir ${result.envDir} --hub-port <端口> --serve-port <端口>`);
    console.log("  （端口要避开生产占用；多应用下 DSN 必须用 MODU_PG_DSN_TEMPLATE，否则拒绝启动）");
  }
  return 0;
}
