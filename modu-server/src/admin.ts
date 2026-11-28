/**
 * 管理命令（headless 通道）：`modu admin …`。
 *
 * 为什么需要它：studio 的 IAM / 权限 / 主题 / 数据源页面按 headless 路线逐刀下线，
 * 但「改授权」这件事必须有一个**带校验、带备份、带审计**的通道——手编 `.modu/iam.json`
 * 没有这三样，改错组织树会直接改掉数据可见范围。
 *
 * 本模块只做**命令行面**：解析参数、打印、决定退出码。
 * 校验/备份/原子写/审计的唯一实现在 `iamWrite.ts`（管理页端点 `PUT /api/system/iam`
 * 走同一份代码）。这是 N 卡「端点内复用 iam set 语义」的落点——
 * 两个入口如果各写一套，迟早出现「页面能存、CLI 拒绝」，最后没人知道哪条可信。
 *
 * 凭据纪律：`.modu/iam.json` 永不含 passwordHash/session；带凭据的输入会被拒绝（不是静默剥离）。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { countSuperAdmins, summarizeIam, validateIamAuth, type IamFile } from "./iamWrite.ts";
import { openIamStorage, type IamStorage } from "./iamStorage.ts";

/** 兼容旧引用：这两个校验函数原在本文件定义，现归 `iamWrite.ts` 统一实现 */
export { countSuperAdmins, validateIamAuth };

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function readJsonFile(file: string): unknown {
  if (!existsSync(file)) fail(`读不到文件：${file}`);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    fail(`${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `modu admin iam <get|validate|set>`（数据源由 project.json#iam.source 决定） */
async function iamCommand(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "get";
  const projectFlag = argv.indexOf("--project");
  const project = projectFlag >= 0 ? path.resolve(argv[projectFlag + 1] ?? "") : "";
  if (!project || !existsSync(path.join(project, ".modu"))) fail("需要 --project <项目目录>（含 .modu/）");

  const fileFlag = argv.indexOf("--file");
  const inputFile = fileFlag >= 0 ? argv[fileFlag + 1] ?? "" : "";
  const dsnFlag = argv.indexOf("--dsn");
  const dsn = dsnFlag >= 0 ? argv[dsnFlag + 1] ?? "" : undefined;

  if (sub !== "get" && sub !== "validate" && sub !== "set") {
    fail(`未知子命令：iam ${sub}（可用：get / validate / set）`);
  }

  // validate --file 不需要任何存储：纯候选校验（两个模式同一把尺）
  if (sub === "validate" && inputFile) {
    return validateCandidate(readJsonFile(path.resolve(inputFile)));
  }

  let opened: Awaited<ReturnType<typeof openIamStorage>>;
  try {
    opened = await openIamStorage(project, { dsn });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const storage: IamStorage = opened.storage;
  try {
    if (sub === "get") {
      const read = await storage.read();
      if (!read.ok) fail(`IAM 读不出来：${read.problems.join("；")}`);
      if (!read.iam) {
        fail(
          storage.kind === "db"
            ? "IAM 授权库还没有授权（未引导）：用 modu admin iam set --file <json> 或 modu admin iam migrate --into db 引导"
            : `没有 ${path.relative(process.cwd(), path.join(project, ".modu", "iam.json"))}`,
        );
      }
      if (argv.includes("--json")) {
        console.log(JSON.stringify(read.iam, null, 2));
      } else {
        console.log(`IAM：${storage.kind === "db" ? opened.source : path.join(project, ".modu", "iam.json")}`);
        console.log(read.summary ?? summarizeIam(undefined, read.iam as IamFile));
      }
      for (const problem of read.problems) console.error(`  ! ${problem}`);
      return read.problems.length === 0 ? 0 : 1;
    }

    if (sub === "validate") {
      const current = await storage.read();
      if (!current.iam) fail(storage.kind === "db" ? "IAM 授权库还没有授权，也没有 --file" : "既没有 iam.json，也没有 --file");
      return validateCandidate(current.iam);
    }

    if (!inputFile) fail("iam set 需要 --file <json|->");
    const raw = inputFile === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(inputFile), "utf8");
    let candidate: unknown;
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch (error) {
      fail(`--file 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    }

    const dryRun = argv.includes("--dry-run");
    const result = await storage.apply(candidate, process.env.USER ?? process.env.USERNAME ?? "unknown", { dryRun });
    if (!result.ok) {
      console.error(`✗ IAM 校验失败，未写入（${result.problems.length} 处）：`);
      for (const problem of result.problems) console.error(`  - ${problem}`);
      return 1;
    }
    console.log(`${dryRun ? "[dry-run] " : ""}${result.summary}`);
    if (dryRun || result.unchanged) return 0;
    if (result.backup) console.log(`  备份：${result.backup}`);
    const target = storage.kind === "db" ? `${opened.source}（rev=${result.rev ?? "?"}）` : path.join(project, ".modu", "iam.json");
    console.log(`✓ 已写入 ${target}（备份与审计已记录）`);
    return 0;
  } finally {
    await opened.close();
  }
}

/** 候选校验（get/validate 共用；与写路径同一实现 + 超管兜底） */
function validateCandidate(candidate: unknown): number {
  const problems = validateIamAuth(candidate);
  if (problems.length > 0) {
    console.error(`✗ IAM 校验失败（${problems.length} 处）：`);
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }
  const admins = countSuperAdmins(candidate as IamFile);
  if (admins === 0) {
    console.error("✗ 校验失败：没有任何 super_admin 用户（会导致无人可管理权限）");
    return 1;
  }
  console.log(`✓ IAM 校验通过（super_admin 用户 ${admins} 个）`);
  return 0;
}

/** `modu admin <group> …` 入口；未知组返回非零 */
export async function runAdmin(argv: string[]): Promise<number> {
  const group = argv[0];
  const rest = argv.slice(1);
  if (group === "credential") {
    // 首个口令是死锁点：设口令的端点要求已登录，而新项目没有凭据可登。
    // 单独一个组，落在 CLI 侧（本机信任边界 + 数据目录锁纪律）。
    const { runCredential } = await import("./credentialCli.ts");
    return runCredential(rest);
  }
  if (group === "iam") {
    // `iam migrate` 单独一个模块：它要读 spec、算迁移计划、再走同一份 applyIamSet，
    // 放进本文件会把「参数解析」和「账号映射算法」混在一起。
    if (rest[0] === "migrate") {
      const { runIamMigrate } = await import("./iamMigrateCli.ts");
      return runIamMigrate(rest.slice(1));
    }
    return iamCommand(rest);
  }
  console.error(
    "用法：modu admin iam <get|validate|set|migrate> --project <目录> [--file <json|->] [--dry-run] [--from spec|<dump.json>] | " +
      "modu admin credential set --project <目录> --password <口令> [--username <用户名>] [--dsn <url>]",
  );
  return 1;
}
