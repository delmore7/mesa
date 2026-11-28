/**
 * 首启口令种子（shop README 缺口 G9 的 CLI 收口）。
 *
 * 背景：`POST /api/auth/login` 验证的是 server 自有库 `modu_auth_credential`
 * （modu-server/src/authStore.ts，scrypt 摘要）；`.modu/iam.json` 按凭据纪律**永不含口令**。
 * 而设口令的端点（PUT /api/system/users/:id/credential）要求已持有
 * `modu.system.user.write` 的登录态——首个账号没有凭据就登不进去，成死锁。
 * 本脚本用与管理端点**同一个** AuthCredentialStore.setPassword 补上这一步：
 * 必须在本机执行（与 CLI 同一信任边界），且 serve 持有数据目录锁时拒绝运行。
 *
 * 用法：
 *   node scripts/seed-example-credentials.ts --project examples/leave --password <口令>
 *
 * 存储位置跟随 serve 的形态（同一张 `modu_auth_credential` 表，两处必须一致）：
 *  - 缺省（PGlite）：写 `<项目>/.modu/.data/system`——与 serve 的骨架库同目录；
 *  - `--dsn <url>`（或环境变量 MODU_PG_DSN，DSN 模式）：写真 PG——**不碰本地目录**，
 *    此时没有数据目录锁问题（真 PG 自带并发控制）。
 *
 * 口令至少 6 位；脚本只打印「谁被写了」，绝不回显口令本身。
 */
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { hostname } from "node:os";
import { openServerDb } from "../modu-server/src/store.ts";
import { AuthCredentialStore } from "../modu-server/src/authStore.ts";
import { dataLockPathFor, isPidAlive } from "../modu-server/src/dataLock.ts";
import type { DataLockRecord } from "../modu-server/src/dataLock.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const projectDir = arg("project");
const password = arg("password");
// DSN 只从显式参数或 MODU_PG_DSN 取（与 serve / migrate:pg-data 同一纪律：DSN 不进配置、不进日志）
const dsn = arg("dsn") ?? process.env.MODU_PG_DSN;
if (!projectDir) {
  console.error("✗ 需要 --project <项目目录>（含 .modu/）");
  process.exit(1);
}
if (!password || password.length < 6) {
  console.error("✗ 需要 --password <口令>（至少 6 位）");
  process.exit(1);
}

const root = resolve(projectDir);
const iamPath = join(root, ".modu", "iam.json");
if (!existsSync(iamPath)) {
  console.error(`✗ 找不到 ${iamPath}（项目还没有 iam.json）`);
  process.exit(1);
}

// serve 运行时骨架库被数据目录独占锁持有：PGlite 单写者，硬开会同目录双实例互踩。
// DSN 模式不碰本地目录（口令在真 PG），锁检查不适用。
if (!dsn) {
  const lockPath = dataLockPathFor(join(root, ".modu", ".data"));
  if (existsSync(lockPath)) {
    try {
      const record = JSON.parse(readFileSync(lockPath, "utf8")) as DataLockRecord;
      const sameHost = record.hostname === hostname();
      if (!sameHost || isPidAlive(record.pid)) {
        console.error(`✗ 数据目录被占用（${lockPath}，pid ${record.pid}${record.appId ? `，应用 ${record.appId}` : ""}）——先停 serve 再种子口令`);
        process.exit(1);
      }
      console.log(`· 陈旧锁文件（pid ${record.pid} 已不在），继续`);
    } catch {
      console.error(`✗ 锁文件读不懂（${lockPath}），保守拒绝——手动确认 serve 已停后删除它再试`);
      process.exit(1);
    }
  }
}

type IamUser = { id?: unknown; username?: unknown; status?: unknown };
const iam = JSON.parse(readFileSync(iamPath, "utf8")) as { users?: IamUser[] };
const users = (iam.users ?? []).filter((user): user is { id: string; username: string } =>
  typeof user.id === "string" && typeof user.username === "string",
);
if (users.length === 0) {
  console.error(`✗ ${iamPath} 里没有可用用户`);
  process.exit(1);
}

// PGlite 形态：PGlite 不会自建父目录，先备好（与 serve 启动期同一动作）
if (!dsn) mkdirSync(join(root, ".modu", ".data", "system"), { recursive: true });
const db = await openServerDb(dsn ? { dsn } : { dataDir: join(root, ".modu", ".data", "system") });
try {
  const credentials = new AuthCredentialStore(db);
  for (const user of users) {
    if (user.status !== undefined && user.status !== "active") {
      console.log(`· 跳过 ${user.username}（status=${String(user.status)}）`);
      continue;
    }
    // forceChange 显式 false：这是「让案例能登进去」的初始口令，
    // 与管理员重置（同样调 setPassword，但带 true）是两回事。
    // 设成 true 会让每个走查的人先被拦一次改密——本脚本的用途正是免掉这一步。
    await credentials.setPassword(user.id, password, { forceChange: false });
    console.log(`✓ ${user.username}（${user.id}）口令已写入骨架库`);
  }
  console.log(`完成：${users.length} 个用户，项目 ${root}`);
} finally {
  await db.close();
}
