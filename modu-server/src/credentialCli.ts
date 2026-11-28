/**
 * `modu admin credential set` —— 给 iam.json 里的某个用户设初始口令。
 *
 * 为什么 CLI 必须有这一步：`POST /api/auth/login` 验的是 server 自有库 `modu_auth_credential`
 * （`authStore.ts`，scrypt 摘要），而设口令的端点 `PUT /api/system/users/:id/credential`
 * 要求已登录且持有 `modu.system.user.write`——首个账号没有凭据就登不进去，是死锁。
 * 此前只有仓库脚本 `scripts/seed-example-credentials.ts` 能解（且是给 examples 批量播种用的），
 * 装成 npm 包的用户没有这条路，文档只能教人「直登」——把真实登录流程跳过去。
 *
 * 三条纪律（与 seed 脚本同源，缺一条就是隐患）：
 *   1. **只在本机执行**：与 CLI 同一信任边界；口令不回显、不进项目文件、只落 sqlite/PG 凭据表；
 *   2. **serve 持锁时拒绝**：PGlite 单写者，硬开同目录会双实例互踩（DSN 模式不碰本地目录，不受此限）；
 *   3. **口令走 core 的同一把尺**：`validatePassword`，服务端另写一份就是两份真相。
 *
 *   modu admin credential set --project <目录> --username admin --password <口令>
 *   modu admin credential set --project <目录> --username admin --password <口令> --dsn <url>
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

import { AuthCredentialStore } from "./authStore.ts";
import { dataLockPathFor, isPidAlive } from "./dataLock.ts";
import type { DataLockRecord } from "./dataLock.ts";
import { openIamStorage } from "./iamStorage.ts";
import { readIamSourceConfig } from "./projectConfig.ts";
import { openServerDb } from "./store.ts";
import { validatePassword } from "@modu/core/security/password.ts";

interface IamPickSource {
  users?: Array<{ id?: unknown; username?: unknown; status?: unknown }>;
  roles?: Array<{ id?: unknown; code?: unknown }>;
  userRoles?: Array<{ userId?: unknown; roleId?: unknown }>;
}

/** 从授权数据（file 或 db，同一形状）里找出目标用户（不传 --username 时取唯一超管）。 */
function pickUser(iam: IamPickSource, label: string, wanted: string | undefined): { id: string; username: string } | { error: string } {
  const users = (iam.users ?? []).filter(
    (user): user is { id: string; username: string; status?: unknown } =>
      typeof user.id === "string" && typeof user.username === "string",
  );
  if (users.length === 0) return { error: `${label} 里没有用户` };

  const superRoleIds = new Set(
    (iam.roles ?? [])
      .filter((role) => role.code === "super_admin" && typeof role.id === "string")
      .map((role) => role.id as string),
  );
  const superUserIds = new Set(
    (iam.userRoles ?? [])
      .filter((link) => typeof link.userId === "string" && typeof link.roleId === "string" && superRoleIds.has(link.roleId))
      .map((link) => link.userId as string),
  );

  if (wanted) {
    const hit = users.find((user) => user.username === wanted);
    if (!hit) return { error: `${label} 里没有用户 ${wanted}` };
    return { id: hit.id, username: hit.username };
  }
  const admins = users.filter((user) => superUserIds.has(user.id));
  if (admins.length !== 1) {
    return { error: `超管用户有 ${admins.length} 个，请显式 --username <用户名>` };
  }
  return { id: admins[0].id, username: admins[0].username };
}

/** 执行 `admin credential …`；返回退出码。 */
export async function runCredential(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "";
  if (sub !== "set") {
    console.error("用法：modu admin credential set --project <目录> --password <口令> [--username <用户名>] [--dsn <url>]");
    return 1;
  }
  const flags = argv.slice(1);
  const arg = (name: string): string | undefined => {
    const index = flags.indexOf(`--${name}`);
    return index >= 0 ? flags[index + 1] : undefined;
  };

  const projectArg = arg("project");
  const password = arg("password");
  const dsn = arg("dsn") ?? process.env.MODU_PG_DSN;
  if (!projectArg) {
    console.error("✗ 需要 --project <项目目录>（含 .modu/project.json）");
    return 1;
  }
  const root = path.resolve(projectArg);
  const iamPath = path.join(root, ".modu", "iam.json");
  const iamConfig = readIamSourceConfig(path.join(root, ".modu"));

  /*
   * 账号来源与授权数据源同一个（docs/requirements/iam-dual-source.md §4 #4）：
   * db 模式下 pickUser 查库，而不是读一份运行期根本不用的 iam.json。
   * 本地 dataDir 被 serve 占着时 openIamStorage 会明确拒绝（PGlite 单写者）。
   */
  let iamData: IamPickSource;
  if (iamConfig.source === "db") {
    if (iamConfig.problem) {
      console.error(`✗ IAM 数据源配置无效：${iamConfig.problem}`);
      return 1;
    }
    let opened: Awaited<ReturnType<typeof openIamStorage>>;
    try {
      opened = await openIamStorage(root);
    } catch (error) {
      console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    try {
      const read = await opened.storage.read();
      if (!read.ok) {
        console.error(`✗ 授权库读不出来：${read.problems.join("；")}`);
        return 1;
      }
      if (!read.iam) {
        console.error("✗ IAM 授权库里还没有授权：先用 modu admin iam set / migrate --into db 引导");
        return 1;
      }
      iamData = read.iam as IamPickSource;
    } finally {
      await opened.close();
    }
  } else {
    if (!existsSync(iamPath)) {
      console.error(`✗ 没有 ${iamPath}：先用 modu admin iam set 引导授权，再设口令`);
      return 1;
    }
    try {
      iamData = JSON.parse(readFileSync(iamPath, "utf8")) as IamPickSource;
    } catch (error) {
      console.error(`✗ ${iamPath} 解析失败：${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  if (!password) {
    console.error("✗ 需要 --password <口令>");
    return 1;
  }
  const problem = validatePassword(password);
  if (problem) {
    console.error(`✗ 口令不合格：${problem}`);
    return 1;
  }

  const picked = pickUser(iamData, iamConfig.source === "db" ? "IAM 授权库" : "iam.json", arg("username"));
  if ("error" in picked) {
    console.error(`✗ ${picked.error}`);
    return 1;
  }

  // PGlite 单写者：serve 还在跑就拒绝（DSN 模式不受此限）
  if (!dsn) {
    const lockPath = dataLockPathFor(path.join(root, ".modu", ".data"));
    if (existsSync(lockPath)) {
      try {
        const record = JSON.parse(readFileSync(lockPath, "utf8")) as DataLockRecord;
        if (record.hostname !== hostname() || isPidAlive(record.pid)) {
          console.error(
            `✗ 数据目录被占用（${lockPath}，pid ${record.pid}${record.appId ? `，应用 ${record.appId}` : ""}）——先停 serve 再设口令`,
          );
          return 1;
        }
        console.log(`· 陈旧锁文件（pid ${record.pid} 已不在），继续`);
      } catch {
        console.error(`✗ 锁文件读不懂（${lockPath}），保守拒绝——确认 serve 已停后删掉它再试`);
        return 1;
      }
    }
    mkdirSync(path.join(root, ".modu", ".data", "system"), { recursive: true });
  }

  const db = await openServerDb(dsn ? { dsn } : { dataDir: path.join(root, ".modu", ".data", "system") });
  try {
    const credentials = new AuthCredentialStore(db);
    // forceChange=false：口令是调用方自己定的（与「管理员重置」不同），不逼他再改一次。
    await credentials.setPassword(picked.id, password, { forceChange: false });
  } finally {
    await db.close();
  }
  console.log(`✓ 已为 ${picked.username}（${picked.id}）设口令（口令不回显、不落项目文件）`);
  console.log("  下一步：modu serve 起服务，然后用该账号在登录页正常登录。");
  return 0;
}
