/**
 * `modu admin iam migrate`：账号收敛的命令行面（N 卡 A1）。
 *
 *   modu admin iam migrate --project <目录>                      # 从 .modu/system.json 的 seed 引导
 *   modu admin iam migrate --project <目录> --from dump.json     # 从旧骨架账号转储迁移
 *   modu admin iam migrate --project <目录> --dry-run            # 只打印候选与冲突，不写盘
 *   modu admin iam migrate --project <目录> --into db            # file → db：把候选写进授权库（rev+1）
 *   modu admin iam migrate --project <目录> --from db --out x.json  # db → file：导出当前授权为文件
 *
 * 为什么必须走 CLI 引导：没有授权时无法判断谁是超管，端点若开放写入就是
 * 「谁先到谁占坑」（`systemApi.ts` 已把首次引导 409 掉）。CLI 要求能读写项目目录
 * （db 模式还有数据目录锁纪律「先停 serve」），这个门槛比网络身份强。
 *
 * 与端点/页面的分工：
 *   - 算法唯一实现在 `packages/core/src/system/iamMigrate.ts`（纯函数）；
 *   - 落点唯一实现在 `iamWrite.ts`（file：校验 → 备份 → 原子写 → 审计；
 *     db：校验 → 备份导出 → 乐观并发写 → 审计）；本文件只解析参数、打印、决定退出码。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  formatConflicts,
  planAccountMigration,
  skeletonFromSpecSeed,
  type SkeletonRole,
  type SkeletonUser,
} from "@modu/core/system/iamMigrate.ts";
import { mergeSystemSpec } from "@modu/core/system/spec.ts";
import { validateIamAuth } from "./iamWrite.ts";
import { openIamStorage, type OpenedIamStorage } from "./iamStorage.ts";
import { readIamSourceConfig } from "./projectConfig.ts";

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function readJson(file: string): unknown {
  if (!existsSync(file)) fail(`读不到文件：${file}`);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    fail(`${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 转储文件的形状：`{users, roles}`，也接受 `{system:{users,roles}}` 与裸数组（只有 users） */
function pickDump(raw: unknown): { users: SkeletonUser[]; roles: SkeletonRole[] } {
  const body = raw as Record<string, unknown> | undefined;
  const system = (body?.system ?? body) as Record<string, unknown> | undefined;
  const users = (system?.users ?? []) as SkeletonUser[];
  const roles = (system?.roles ?? []) as SkeletonRole[];
  if (!Array.isArray(users) || !Array.isArray(roles)) {
    fail("转储文件形状应为 { users: [...], roles: [...] }（或 system.users / system.roles）");
  }
  return { users, roles };
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function runIamMigrate(argv: string[]): Promise<number> {
  const projectArg = flagValue(argv, "project");
  const project = projectArg ? path.resolve(projectArg) : "";
  if (!project || !existsSync(path.join(project, ".modu"))) {
    fail("需要 --project <项目目录>（含 .modu/）");
  }

  const from = flagValue(argv, "from") ?? "spec";
  const into = flagValue(argv, "into");
  if (into !== undefined && into !== "db" && into !== "file") {
    fail("--into 只支持 db（file 是缺省落点，不用写）");
  }
  const intoDb = into === "db";
  const dsn = flagValue(argv, "dsn");
  const out = flagValue(argv, "out");
  const dryRun = argv.includes("--dry-run");
  const asJson = argv.includes("--json");
  const actor = process.env.USER ?? process.env.USERNAME ?? "unknown";

  /** 打开目标存储（--into db / --from db 显式走库；其余按 project.json 的 source） */
  const open = async (forceDb: boolean): Promise<OpenedIamStorage> => {
    try {
      return await openIamStorage(project, { forceDb, dsn });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  // ---- db → file：导出当前授权 ----
  if (from === "db") {
    const opened = await open(true);
    try {
      const current = await opened.storage.read();
      if (!current.ok) fail(`授权库读不出来：${current.problems.join("；")}`);
      if (!current.iam) fail("IAM 授权库里还没有授权（未引导），没有可导出的内容");
      const problems = validateIamAuth(current.iam);
      if (problems.length > 0) {
        fail(`授权库里的内容校验不通过，拒绝导出一份坏文件：${problems.slice(0, 5).join("；")}`);
      }
      const target = out ? path.resolve(out) : path.join(project, ".modu", "iam.json");
      const body = { ok: true, source: opened.source, target, iam: current.iam };
      if (asJson) {
        console.log(JSON.stringify(body, null, 2));
      }
      if (dryRun) {
        if (!asJson) console.log(`[dry-run] 将导出到 ${target}（${current.iam.users.length} 个用户）`);
        return 0;
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(current.iam, null, 2)}\n`, "utf8");
      if (!asJson) {
        console.log(`✓ 已从授权库导出 ${target}`);
        console.log("  切回文件模式：把 project.json 的 iam.source 改成 file（或删掉 iam 段）后重启 serve");
      }
      return 0;
    } finally {
      await opened.close();
    }
  }

  // ---- 迁移计划（file → db 时以库里的现状为基线，其余以文件为基线）----
  const storage = await open(intoDb);
  try {
    let input: { users: SkeletonUser[]; roles: SkeletonRole[] };
    if (from === "spec") {
      const file = path.join(project, ".modu", "system.json");
      const raw = existsSync(file) ? readJson(file) : undefined;
      const spec = mergeSystemSpec(raw);
      input = skeletonFromSpecSeed(spec);
      if (input.users.length === 0) {
        fail("system.json 的 seed.users 是空的：没有可迁移的账号。可以从旧骨架导出一份 dump 用 --from 指定");
      }
    } else {
      input = pickDump(readJson(path.resolve(from)));
    }

    const current = await storage.storage.read();
    if (!current.ok) fail(`现有授权读不出来，先修好再迁移：${current.problems.join("；")}`);

    // read 返回的是「授权形状」（字段宽松校验），迁移算法要的是同一份内容的类型视图
    const plan = planAccountMigration({
      ...input,
      iam: current.iam as unknown as import("@modu/core/iam/projectFile.ts").IamAuthFile | undefined,
    });

    if (intoDb) {
      const config = readIamSourceConfig(path.join(project, ".modu"));
      if (config.source !== "db") {
        console.warn("⚠ project.json 未声明 iam.source=db：本次只写授权库，serve 运行期不会读它（先改配置再迁移更稳妥）");
      }
    }

    if (asJson) {
      console.log(JSON.stringify({ ok: plan.ok, stats: plan.stats, conflicts: plan.conflicts, candidate: plan.candidate }, null, 2));
      if (!plan.ok) return 1;
      if (!dryRun) {
        const applied = await storage.storage.apply(plan.candidate, actor);
        if (!applied.ok) fail(`写入失败：${applied.problems.join("；")}`);
      }
      return 0;
    }

    console.log(`账号迁移${dryRun ? "（dry-run）" : ""}：用户 ${input.users.length} 个、角色 ${input.roles.length} 个`);
    console.log(
      `  新增角色 ${plan.stats.rolesAdded} / 沿用 ${plan.stats.rolesKept}；` +
        `新增用户 ${plan.stats.usersAdded} / 合并 ${plan.stats.usersMerged}；` +
        `新增绑定 ${plan.stats.linksAdded}；super_admin ${plan.stats.superAdmins} 个`,
    );
    if (plan.conflicts.length > 0) {
      console.log(`  冲突 ${plan.conflicts.length} 条（blocking ${plan.conflicts.filter((item) => item.severity === "blocking").length}）：`);
      for (const line of formatConflicts(plan.conflicts)) console.log(`    ${line}`);
    }

    if (!plan.ok) {
      console.error("✗ 存在 blocking 冲突，未写入（先按上面的 resolution 处理）");
      return 1;
    }
    if (dryRun) {
      console.log("  （dry-run：未写盘；确认无误后去掉 --dry-run）");
      return 0;
    }

    const applied = await storage.storage.apply(plan.candidate, actor);
    if (!applied.ok) {
      console.error(`✗ 写入失败（${applied.problems.length} 处）：`);
      for (const problem of applied.problems) console.error(`  - ${problem}`);
      return 1;
    }
    if (applied.backup) console.log(`  备份：${applied.backup}`);
    const target = applied.storage === "db" ? `${storage.source}（rev=${applied.rev ?? "?"}）` : path.join(project, ".modu", "iam.json");
    console.log(`✓ 已写入 ${target}：${applied.summary ?? ""}`);
    console.log("  口令不迁移：请用 `modu admin credential set --project <目录> --username <用户名> --password <口令>` 逐个设置");
    return 0;
  } finally {
    await storage.close();
  }
}
