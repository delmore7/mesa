#!/usr/bin/env node
/**
 * IAM 授权数据源双后端（file | db）的契约测试：docs/requirements/iam-dual-source.md §6.2。
 *
 *   node --no-warnings scripts/verify-iam-db.ts
 *
 * 为什么单开一道门禁：db 模式的价值全在「授权数据源唯一」——写进库、判定就读库、
 * 备份/审计/并发语义与 file 模式逐条对齐。任何一个环节退回「判定走库、工具走文件」，
 * 症状都是「改完看似生效、换个人看又是旧授权」的静默漂移。这里逐条锁住：
 *   ① 首启/写入：rev 递增、审计带 storage=db、写前备份是上一版原文；
 *   ② 并发：同一 rev 两个写者 → 恰一个成功、一个 IAM_CONFLICT；
 *   ③ 快照：轮询热生效 + 写透失效；坏行 → last-good + stale，首读坏 → 起服抛错；
 *   ④ 自动导入：只在表不存在时发生；表存在但为空绝不自动导入（§8.5）；
 *   ⑤ 端点：db 模式下 GET/PUT 与 file 模式同一套前置判定（401/403/409）；
 *   ⑥ 旁路面：`modu check` 按 source 路由、ChangeSet 的 iam kind 在 db 模式被拒；
 *   ⑦ 锁纪律：本地 dataDir 被活着的进程持有 → CLI 拒绝直开（PGlite 单写者）。
 *
 * 全部零外网：PGlite 临时目录 + 临时项目目录。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import os from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const { openRawDb } = await import(`${root}modu-server/src/store.ts`);
const { ensureIamStateTable, readIamStateRow, writeIamStateRow } = await import(`${root}modu-server/src/iamState.ts`);
const { applyIamSetDb, readIamFromDb } = await import(`${root}modu-server/src/iamWrite.ts`);
const { createIamDbLoader } = await import(`${root}modu-server/src/iamDbLoader.ts`);
const { createAuthorizer } = await import(`${root}modu-server/src/auth.ts`);
const { dbIamStorage, fileIamStorage, openIamStorage, prepareIamDbState } = await import(`${root}modu-server/src/iamStorage.ts`);
const { handleIamGetAsync, handleIamPutAsync } = await import(`${root}modu-server/src/systemApi.ts`);
const { handleChangeCreate, handleChangeDecision } = await import(`${root}modu-server/src/proposalApi.ts`);
const { applyChangeSet } = await import(`${root}modu-server/src/changeApply.ts`);
const { hashOfValue } = await import(`${root}modu-server/src/proposalStore.ts`);
const { dataLockPathFor } = await import(`${root}modu-server/src/dataLock.ts`);

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-iam-db-"));
let seq = 0;

function iamFixture(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    users: [
      { id: "u1", username: "alice", nickname: "爱丽丝", status: "active" },
      { id: "u2", username: "bob", nickname: "鲍勃", status: "active" },
    ],
    roles: [
      { id: "r1", code: "super_admin", name: "超管" },
      { id: "r2", code: "viewer", name: "只读" },
    ],
    userRoles: [
      { userId: "u1", roleId: "r1" },
      { userId: "u2", roleId: "r2" },
    ],
    orgs: [{ id: "o1", name: "总部" }],
    rolePermissions: [{ roleId: "r1", permissionCode: "modu.page.home.read" }],
    ...overrides,
  };
}

/** 建项目目录；`iam` = project.json 的 iam 段；`file` = 是否放一份 iam.json */
function makeProject(iam: Record<string, unknown> | null, options: { file?: unknown } = {}): string {
  const dir = path.join(tmp, `proj-${seq++}`);
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(
    path.join(dir, ".modu", "project.json"),
    `${JSON.stringify({ version: 1, id: `p-${seq}`, title: "IAM db 门禁", auth: "password", ...(iam ? { iam } : {}) }, null, 2)}\n`,
  );
  if (options.file !== undefined) {
    writeFileSync(path.join(dir, ".modu", "iam.json"), `${JSON.stringify(options.file, null, 2)}\n`);
  }
  return dir;
}

function backupsOf(dir: string): string[] {
  const backupDir = path.join(dir, ".modu", ".backup");
  return existsSync(backupDir) ? readdirSync(backupDir).filter((name) => name.startsWith("iam-")) : [];
}

function auditLines(dir: string): Array<Record<string, unknown>> {
  const file = path.join(dir, ".modu", "audit", "admin.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

console.log("IAM 授权数据源双后端（file | db）");

// ---- 1. 写入闭环：bootstrap → set → unchanged → 拒绝 ----
{
  const project = makeProject({ source: "db" });
  const db = await openRawDb({ ignoreEnvDsn: true, dataDir: path.join(tmp, "data-main") });
  try {
    const first = await applyIamSetDb({ projectDir: project, candidate: iamFixture(), actor: "alice", db });
    check("首次引导 → 200、storage=db、rev=1", first.ok && first.status === 200 && first.storage === "db" && first.rev === 1, first);
    check("首次引导无备份（没有上一版可备份）", first.backup === undefined && backupsOf(project).length === 0, backupsOf(project));
    const audit1 = auditLines(project);
    check(
      "审计 action=iam.bootstrap.db 形态（storage=db + rev）",
      audit1.length === 1 && audit1[0]?.action === "iam.bootstrap" && audit1[0]?.storage === "db" && audit1[0]?.rev === 1,
      audit1,
    );

    const row = await readIamStateRow(db);
    check("库里落的是候选原文（users 2 个）", (row?.json as { users?: unknown[] })?.users?.length === 2, row?.json);

    const second = await applyIamSetDb({
      projectDir: project,
      candidate: iamFixture({ users: [...(iamFixture().users as unknown[]), { id: "u3", username: "carol", status: "active" }] }),
      actor: "alice",
      db,
    });
    check("第二次写入 → rev=2", second.ok && second.rev === 2, second);
    const backups = backupsOf(project);
    check("db 分支写前备份出现在 .modu/.backup/iam-*.json", backups.length === 1, backups);
    const backupBody = JSON.parse(readFileSync(path.join(project, ".modu", ".backup", backups[0]!), "utf8")) as { users?: unknown[] };
    check("备份内容是**上一版**（users 2 个，与 file 模式同格式）", backupBody.users?.length === 2, backupBody.users);

    const currentRow = await readIamStateRow(db);
    const same = await applyIamSetDb({
      projectDir: project,
      candidate: JSON.parse(JSON.stringify(currentRow!.json)) as unknown,
      actor: "alice",
      db,
    });
    check("内容无变化 → unchanged 且不写库", same.ok && same.unchanged === true && same.rev === 2, same);

    const dangling = await applyIamSetDb({
      projectDir: project,
      candidate: iamFixture({ userRoles: [{ userId: "u1", roleId: "r1" }, { userId: "ghost", roleId: "r2" }] }),
      actor: "alice",
      db,
    });
    check("引用不存在的用户 → 400 且 rev 不动", dangling.status === 400 && (await readIamStateRow(db))?.rev === 2, dangling);

    const noAdmin = await applyIamSetDb({
      projectDir: project,
      candidate: iamFixture({ userRoles: [{ userId: "u2", roleId: "r2" }] }),
      actor: "alice",
      db,
    });
    check("删掉最后一个超管 → 400（超管兜底与 file 模式同一实现）", noAdmin.status === 400 && noAdmin.problems.some((p) => p.includes("super_admin")), noAdmin);

    const read = await readIamFromDb(db);
    check("readIamFromDb 返回同一份授权 + 零校验问题", read.ok && read.iam !== undefined && read.problems.length === 0, read);
  } finally {
    await db.close();
  }
}

// ---- 2. 乐观并发：同一 rev 两个写者，恰一个成功 ----
{
  const project = makeProject({ source: "db" });
  const db = await openRawDb({ ignoreEnvDsn: true, dataDir: path.join(tmp, "data-conflict") });
  try {
    await ensureIamStateTable(db);
    const base = await readIamStateRow(db);
    check("未引导时读不到行（readIamStateRow → null）", base === null);
    const first = await writeIamStateRow(db, iamFixture(), null);
    const second = await writeIamStateRow(db, iamFixture({ orgs: [] }), null);
    check("两个首写者：恰一个拿到 rev=1、另一个 conflict", first.ok && first.rev === 1 && !second.ok, { first, second });

    const rev = (await readIamStateRow(db))!.rev;
    const a = await writeIamStateRow(db, iamFixture(), rev);
    const b = await writeIamStateRow(db, iamFixture({ orgs: [] }), rev);
    check("同一 rev 两个写者：恰一个成功、一个冲突（409 的底层语义）", a.ok && !b.ok, { a, b });
    check("成功者的 rev 恰好 +1", a.ok && a.rev === rev + 1, a);
  } finally {
    await db.close();
  }
  void project;
}

// ---- 3. 快照：轮询热生效 + 写透失效 + 坏行 last-good ----
{
  const project = makeProject({ source: "db" });
  const db = await openRawDb({ ignoreEnvDsn: true, dataDir: path.join(tmp, "data-loader") });
  await ensureIamStateTable(db);
  await writeIamStateRow(db, iamFixture(), null);
  const loader = await createIamDbLoader(db, { source: "db:test", pollMs: 250 });
  try {
    const boot = loader.current();
    check("首读快照：fingerprint=rev:1、state 就绪", boot.fingerprint === "rev:1" && boot.state?.users.length === 2 && !boot.stale, boot);
    check("超管判读走同一快照（alice 是超管、bob 不是）", loader.isSuperAdmin("alice") && !loader.isSuperAdmin("bob"));

    const current = await readIamStateRow(db);
    await writeIamStateRow(db, iamFixture({ users: [{ id: "u1", username: "alice", status: "active" }], userRoles: [{ userId: "u1", roleId: "r1" }] }), current!.rev);
    await new Promise((resolve) => setTimeout(resolve, 600));
    check("轮询发现 rev 变化 → 快照热生效（users 1 个）", loader.current().fingerprint === "rev:2" && loader.current().state?.users.length === 1, loader.current());

    // 写透失效：不等轮询，invalidate() 后立刻是新授权
    const rev2 = (await readIamStateRow(db))!.rev;
    await writeIamStateRow(db, iamFixture({ users: [...(iamFixture().users as unknown[]), { id: "u3", username: "carol", status: "active" }] }), rev2);
    await loader.invalidate!();
    check("写透失效：invalidate() 后立即按新授权（users 3 个）", loader.current().fingerprint === "rev:3" && loader.current().state?.users.length === 3, loader.current());

    // 运行期坏行：last-good + stale + 同指纹只警告一次
    const warnings: string[] = [];
    const loader2 = await createIamDbLoader(db, { source: "db:warn", pollMs: 250, log: (message) => warnings.push(message) });
    const rev3 = (await readIamStateRow(db))!.rev;
    await writeIamStateRow(db, { version: 1, users: "not-an-array" }, rev3);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const stale = loader2.current();
    check(
      "运行期坏行 → 保留 last-good + stale + problem（判定不中断）",
      stale.stale === true && stale.state?.users.length === 3 && typeof stale.problem === "string" && stale.problem.includes("users"),
      stale,
    );
    check("坏行警告出声（不静默）", warnings.some((message) => message.includes("IAM 授权库行解析失败")), warnings);
    const warnCount = warnings.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    check("同一个坏 rev 不重复告警", warnings.length === warnCount, warnings.length);
    loader2.close();

    // 修好之后恢复 stale=false
    await writeIamStateRow(db, iamFixture(), (await readIamStateRow(db))!.rev);
    await loader.refresh();
    check("坏行修好 → 快照恢复 stale=false", loader.current().stale === false && loader.current().state?.users.length === 2, loader.current());
  } finally {
    loader.close();
    // 启动首读坏行 → 抛出（与 file 模式「启动首读坏文件」同语义）
    await writeIamStateRow(db, { version: 1, roles: "nope" }, (await readIamStateRow(db))!.rev);
    let bootError: string | undefined;
    try {
      await createIamDbLoader(db, { source: "db:boot", pollMs: 1000 });
    } catch (error) {
      bootError = error instanceof Error ? error.message : String(error);
    }
    check("启动首读坏行 → 抛出且文案可见", typeof bootError === "string" && bootError.includes("无法解析"), bootError);
    await db.close();
  }
  void project;
}

// ---- 4. describe().source / 端点 db 分支 ----
{
  const project = makeProject({ source: "db" });
  const db = await openRawDb({ ignoreEnvDsn: true, dataDir: path.join(tmp, "data-auth") });
  await ensureIamStateTable(db);
  await writeIamStateRow(db, iamFixture(), null);
  const loader = await createIamDbLoader(db, { source: "db:data-auth", pollMs: 1000 });
  try {
    const authorizer = await createAuthorizer(project, loader);
    const described = authorizer.describe();
    check("describe().source = db:<...>（运维看得见 source，不是空）", described.source === "db:data-auth", described);
    check("describe() 的 strict/计数与快照一致", described.strict === true && described.users === 2 && described.roles === 2, described);

    const storage = dbIamStorage({ projectDir: project, db, source: "db:data-auth", invalidate: () => loader.invalidate!() });
    const anonymous = await handleIamGetAsync({ projectDir: project, storage });
    check("端点 db 模式：无身份读 → 401", anonymous.status === 401, anonymous);

    const asAlice = await handleIamGetAsync({ projectDir: project, actor: "alice", storage });
    check("端点 db 模式：超管读 → 200 + canWrite=true", asAlice.status === 200 && (asAlice.body as { canWrite?: boolean }).canWrite === true, asAlice);
    const asBob = await handleIamGetAsync({ projectDir: project, actor: "bob", storage });
    check("端点 db 模式：非超管读得到但 canWrite=false", asBob.status === 200 && (asBob.body as { canWrite?: boolean }).canWrite === false, asBob);

    const notAdmin = await handleIamPutAsync({ projectDir: project, actor: "bob", storage }, iamFixture({ users: [] }));
    check("端点 db 模式：非超管写 → 403", notAdmin.status === 403, notAdmin);

    const next = iamFixture({ users: [...(iamFixture().users as unknown[]), { id: "u3", username: "carol", status: "active" }] });
    const ok = await handleIamPutAsync({ projectDir: project, actor: "alice", storage }, next);
    check("端点 db 模式：超管写 → 200 + rev=2 + storage=db", ok.status === 200 && (ok.body as { rev?: number }).rev === 2 && (ok.body as { storage?: string }).storage === "db", ok);
    check("端点写透失效：同一实例的下一次判定按新授权", loader.current().fingerprint === "rev:2" && loader.current().state?.users.length === 3, loader.current());

    const emptyProject = makeProject({ source: "db" });
    const emptyDb = await openRawDb({ ignoreEnvDsn: true, dataDir: path.join(tmp, "data-empty") });
    try {
      const emptyStorage = dbIamStorage({ projectDir: emptyProject, db: emptyDb, source: "db:empty" });
      const notBootstrapped = await handleIamPutAsync({ projectDir: emptyProject, actor: "alice", storage: emptyStorage }, iamFixture());
      check(
        "端点 db 模式：库空 → 409 IAM_NOT_BOOTSTRAPPED（首启不开放端点，防占坑）",
        notBootstrapped.status === 409 && (notBootstrapped.body as { error?: string }).error === "IAM_NOT_BOOTSTRAPPED",
        notBootstrapped,
      );
      const readEmpty = await handleIamGetAsync({ projectDir: emptyProject, actor: "alice", storage: emptyStorage });
      check("端点 db 模式：库空读 → 200 + iam:null（新项目不是错误）", readEmpty.status === 200 && (readEmpty.body as { iam?: unknown }).iam === null, readEmpty);
    } finally {
      await emptyDb.close();
    }
  } finally {
    loader.close();
    await db.close();
  }
}

// ---- 5. 首启自动导入（§8.5）：只在表不存在时发生 ----
{
  const project = makeProject({ source: "db" }, { file: iamFixture() });
  const db = await openRawDb({ ignoreEnvDsn: true, dataDir: path.join(tmp, "data-seed") });
  try {
    const prepared = await prepareIamDbState({ projectDir: project, db, log: () => {} });
    check("首启：表不存在 + iam.json 存在 → 导入种子 rev=1", prepared.created === true && prepared.seeded === true && prepared.rev === 1, prepared);
    check("导入动作打审计 iam.bootstrap.db", auditLines(project).some((line) => line.action === "iam.bootstrap.db" && line.storage === "db"), auditLines(project));
    check("导入后 iam.json 仍在（不删除，但运行期不再读）", existsSync(path.join(project, ".modu", "iam.json")));

    // 表存在但为空（被清过）→ 绝不自动导入
    const emptyProject = makeProject({ source: "db" }, { file: iamFixture() });
    const emptyData = path.join(tmp, "data-seed-empty");
    const emptyDb = await openRawDb({ ignoreEnvDsn: true, dataDir: emptyData });
    try {
      await ensureIamStateTable(emptyDb);
      const again = await prepareIamDbState({ projectDir: emptyProject, db: emptyDb, log: () => {} });
      check("表已存在（哪怕为空）→ 不自动导入，必须显式 migrate", again.created === false && again.seeded === false, again);
      check("没有偷偷写审计", auditLines(emptyProject).length === 0, auditLines(emptyProject));
    } finally {
      await emptyDb.close();
    }
  } finally {
    await db.close();
  }
}

// ---- 6. 锁纪律 + 存储路由（CLI 侧） ----
{
  const fileProject = makeProject(null, { file: iamFixture() });
  const openedFile = await openIamStorage(fileProject);
  check("缺省（不写 iam 段）→ file 落点（存量项目零迁移）", openedFile.kind === "file", openedFile.kind);
  await openedFile.close();

  const dbProject = makeProject({ source: "db" });
  const dataDir = path.join(dbProject, ".modu", ".data", "system");
  const db = await openRawDb({ dataDir });
  await ensureIamStateTable(db);
  await writeIamStateRow(db, iamFixture(), null);
  await db.close();

  const lockPath = dataLockPathFor(path.join(dbProject, ".modu", ".data"));
  writeFileSync(
    lockPath,
    JSON.stringify({ token: "gate-holder", pid: process.pid, hostname: hostname(), startedAt: Date.now() }),
  );
  let lockedMessage: string | undefined;
  try {
    await openIamStorage(dbProject);
  } catch (error) {
    lockedMessage = error instanceof Error ? error.message : String(error);
  } finally {
    rmSync(lockPath, { force: true });
  }
  check(
    "本地 dataDir 被活着的进程持有 → CLI 拒绝直开（「先停 serve」的锁纪律）",
    typeof lockedMessage === "string" && lockedMessage.includes("数据目录被占用") && lockedMessage.includes("先停 serve"),
    lockedMessage,
  );

  const openedDb = await openIamStorage(dbProject);
  try {
    const read = await openedDb.storage.read();
    check("锁释放后 db 落点可读（与 serve 看的是同一份授权）", openedDb.kind === "db" && read.iam !== undefined, { kind: openedDb.kind, read });
  } finally {
    await openedDb.close();
  }
  check("file 落点的读取与 sync handler 同源", (await fileIamStorage(fileProject).read()).iam !== undefined);
}

// ---- 7. 旁路面：modu check 路由 + ChangeSet iam kind 禁用 ----
{
  const project = makeProject({ source: "db" }, { file: iamFixture() });
  const dataDir = path.join(project, ".modu", ".data", "system");
  const db = await openRawDb({ dataDir });
  await ensureIamStateTable(db);
  await writeIamStateRow(db, iamFixture(), null);
  await db.close();

  const checked = spawnSync(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "check", "--project", project], {
    encoding: "utf8",
  });
  check("modu check（source=db）→ 退出码 0", checked.status === 0, checked.stdout?.slice(-500) ?? checked.stderr);
  check(
    "modu check 警告「iam.json 存在但运行期未使用」",
    String(checked.stdout).includes("iam.json 存在但 project.json 声明 iam.source=db"),
    checked.stdout?.slice(-800),
  );
  check("modu check 输出 iam（source=db）分节", String(checked.stdout).includes("iam（source=db）"), checked.stdout?.slice(-800));

  // ChangeSet 的 iam kind：db 模式在应用前就被拒（不是「批准了照写」）
  const iamFile = path.join(project, ".modu", "iam.json");
  const before = JSON.parse(readFileSync(iamFile, "utf8")) as unknown;
  const envelope = {
    version: 1,
    id: "cs-20261126-iam-db-refused",
    title: "db 模式下的 iam 提案",
    author: { kind: "human", id: "alice" },
    createdAt: "2026-11-26T09:00:00.000Z",
    status: "submitted",
    items: [
      {
        kind: "iam",
        target: ".modu/iam.json",
        beforeHash: hashOfValue(before),
        after: iamFixture({ users: [{ id: "u1", username: "alice", status: "active" }] }),
      },
    ],
  };
  const created = handleChangeCreate({ projectDir: project, actor: "alice", allowed: true }, envelope);
  handleChangeDecision({ projectDir: project, actor: "alice", allowed: true }, envelope.id, { action: "approve", note: "门禁" });
  const applied = applyChangeSet({ projectDir: project, id: envelope.id, target: "prod", actor: "alice", channel: "cli" });
  check(
    "ChangeSet 的 iam kind 在 db 模式被拒（409，指向 CLI/端点）",
    created.status === 201 && applied.ok === false && applied.status === 409 && applied.problems.join(" ").includes("iam.source=db"),
    { created, applied },
  );
  check("被拒后 iam.json 逐字节未变（没有被提案写回去）", readFileSync(iamFile, "utf8") === `${JSON.stringify(before, null, 2)}\n`);
}

// ---- 8. 真 serve 端到端：自动导入 → 端点热生效 → CLI 锁纪律 → 停服 CLI 写入后起服生效 ----
{
  const { spawn } = await import("node:child_process");
  const { SignJWT } = await import("jose");
  const SECRET = "iam-db-gate-secret";
  const project = makeProject({ source: "db" }, { file: iamFixture({ rolePermissions: [{ roleId: "r2", permissionCode: "biz.http.run" }] }) });
  writeFileSync(
    path.join(project, ".modu", "models.json"),
    `${JSON.stringify([{ version: 1, id: "row", table: "row", title: "行", columns: [{ name: "k", type: "string", required: true }] }], null, 2)}\n`,
  );
  writeFileSync(
    path.join(project, ".modu", "commands.json"),
    `${JSON.stringify(
      [{ id: "http.ok", permission: "biz.http.run", idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.row", values: { k: "$input.k" } }] }],
      null,
      2,
    )}\n`,
  );

  const key = new TextEncoder().encode(SECRET);
  const sign = async (sub: string, username: string): Promise<string> =>
    new SignJWT({ username }).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setIssuedAt().setExpirationTime("300s").sign(key);
  const alice = await sign("u1", "alice");
  let bob = await sign("u2", "bob");

  const port = 37000 + (process.pid % 200);
  const startServe = async (): Promise<{ child: ReturnType<typeof spawn>; log: () => string }> => {
    const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
      env: { ...process.env, MODU_PROJECT_DIR: project, VITE_PORT_SERVER: String(port), MODU_JWT_SECRET: SECRET, MODU_SCHEDULER_LOCK: "off" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (chunk) => { log += String(chunk); });
    child.stderr.on("data", (chunk) => { log += String(chunk); });
    for (let i = 0; i < 900; i++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) return { child, log: () => log };
      } catch { /* 未就绪 */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    child.kill("SIGKILL");
    throw new Error(`serve 未就绪：${log.slice(-800)}`);
  };
  const post = async (url: string, body: unknown, token: string): Promise<{ status: number; json: unknown }> => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    let json: unknown;
    try { json = JSON.parse(await response.text()); } catch { json = undefined; }
    return { status: response.status, json };
  };
  const put = async (url: string, body: unknown, token: string): Promise<{ status: number; json: unknown }> => {
    const response = await fetch(url, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    let json: unknown;
    try { json = JSON.parse(await response.text()); } catch { json = undefined; }
    return { status: response.status, json };
  };
  const runCli = (args: string[]): { code: number; out: string } => {
    const result = spawnSync(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), ...args], {
      encoding: "utf8",
    });
    return { code: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  };

  let first: Awaited<ReturnType<typeof startServe>> | undefined;
  try {
    first = await startServe();
    const base = `http://127.0.0.1:${port}`;
    check("serve（source=db）启动日志明示数据源与轮询", first.log().includes("IAM 数据源：db:") && first.log().includes("轮询"), first.log().slice(-800));
    check("首启自动导入：日志明示「已从 iam.json 导入 IAM 种子」", first.log().includes("已从 iam.json 导入 IAM 种子"), first.log().slice(-800));

    const before = await post(`${base}/api/cmd/http.ok`, { input: { k: "e2e-1" } }, bob);
    check("启动快照 + 库种子：viewer 有 biz.http.run → 命令 200", before.status === 200 && (before.json as { ok?: boolean }).ok === true, before.json);

    const configBefore = (await (await fetch(`${base}/__modu/config`)).json()) as { iam?: { users?: unknown[] } };
    check(
      "db 模式：/__modu/config 的 iam 来自运行中的授权库（浏览器权限 UI 不读运行期没用的 iam.json）",
      configBefore.iam?.users?.length === 2,
      configBefore.iam,
    );

    const revoked = iamFixture({ rolePermissions: [] });
    const written = await put(`${base}/api/system/iam`, revoked, alice);
    check(
      "端点（db 落点）改授权 → 200 + storage=db + rev 递增",
      written.status === 200 && (written.json as { storage?: string }).storage === "db" && (written.json as { rev?: number }).rev === 2,
      written.json,
    );
    const after = await post(`${base}/api/cmd/http.ok`, { input: { k: "e2e-2" } }, bob);
    check("端点写入写透失效：下一次请求立即 403（无需重启/等轮询）", after.status === 403, after.json);
    const configAfter = (await (await fetch(`${base}/__modu/config`)).json()) as { iam?: { rolePermissions?: unknown[] } };
    check(
      "db 模式：配置端点的 iam 跟随写透失效（不是启动时那份）",
      Array.isArray(configAfter.iam?.rolePermissions) && configAfter.iam.rolePermissions.length === 0,
      configAfter.iam,
    );

    // 口令端点：删掉 iam.json 后仍按库里的用户判存在（迁移后「文件退役」的常态）
    rmSync(path.join(project, ".modu", "iam.json"), { force: true });
    const credential = await put(`${base}/api/system/users/u2/credential`, { password: "db-mode-pass" }, alice);
    check("db 模式：口令端点按库里的用户判存在（无 iam.json 也可设口令）", credential.status === 200, credential.json);
    const ghostCredential = await put(`${base}/api/system/users/u-ghost/credential`, { password: "db-mode-pass" }, alice);
    check("db 模式：库里没有的用户设口令 → 404（不静默建凭据）", ghostCredential.status === 404, ghostCredential.json);
    // 改口令即失效（v2.11 ③）：bob 的旧票被上一行判死，重签一张给第二段用
    bob = await sign("u2", "bob");

    const locked = runCli(["admin", "iam", "get", "--project", project]);
    check(
      "serve 运行中 CLI 直改授权被锁拒绝（「先停 serve」）",
      locked.code !== 0 && locked.out.includes("数据目录被占用") && locked.out.includes("先停 serve"),
      locked.out,
    );
  } finally {
    first?.child.kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  // 停服后 CLI 写入（停服态 = 允许持锁写库），再起服验证「CLI 写库 → 起服后生效」
  const candidateFile = path.join(tmp, "iam-db-e2e-grant.json");
  writeFileSync(candidateFile, `${JSON.stringify(iamFixture({ rolePermissions: [{ roleId: "r2", permissionCode: "biz.http.run" }] }), null, 2)}\n`);
  const cliSet = runCli(["admin", "iam", "set", "--project", project, "--file", candidateFile]);
  check("停服态 CLI 写库成功（rev=3，备份+审计）", cliSet.code === 0 && cliSet.out.includes("rev=3"), cliSet.out);
  check("CLI 写库也落了上一版备份", backupsOf(project).length >= 1, backupsOf(project));

  let second: Awaited<ReturnType<typeof startServe>> | undefined;
  try {
    second = await startServe();
    const resumed = await post(`http://127.0.0.1:${port}/api/cmd/http.ok`, { input: { k: "e2e-3" } }, bob);
    check("CLI 停服态写入的授权在下次起服后生效（viewer 又能执行）", resumed.status === 200 && (resumed.json as { ok?: boolean }).ok === true, resumed.json);
    check("第二次起服不再自动导入（表已存在）", !second.log().includes("已从 iam.json 导入 IAM 种子"), second.log().slice(-500));
  } finally {
    second?.child.kill("SIGKILL");
  }
}

// ---- 9. 双向迁移：file → db（--into db）与 db → file（--from db --out） ----
{
  const project = makeProject({ source: "db" });
  const dumpFile = path.join(tmp, "iam-dump.json");
  writeFileSync(
    dumpFile,
    `${JSON.stringify({ users: [{ username: "root", nickname: "管理员", roleCodes: ["super_admin"] }], roles: [{ code: "super_admin", name: "超管" }] }, null, 2)}\n`,
  );
  const runCli = (args: string[]): { code: number; out: string } => {
    const result = spawnSync(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), ...args], { encoding: "utf8" });
    return { code: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  };

  const into = runCli(["admin", "iam", "migrate", "--project", project, "--from", dumpFile, "--into", "db"]);
  check("file → db：migrate --into db 写入授权库（rev=1）", into.code === 0 && into.out.includes("rev=1"), into.out);
  const got = runCli(["admin", "iam", "get", "--project", project, "--json"]);
  check("migrate 之后 admin iam get 读到库里的授权", got.code === 0 && (JSON.parse(got.out) as { users?: unknown[] }).users?.length === 1, got.out.slice(0, 400));

  const exported = path.join(tmp, "iam-exported.json");
  const back = runCli(["admin", "iam", "migrate", "--project", project, "--from", "db", "--out", exported]);
  check("db → file：migrate --from db --out 导出文件", back.code === 0 && existsSync(exported), back.out);
  const exportedBody = JSON.parse(readFileSync(exported, "utf8")) as { users?: unknown[]; roles?: unknown[] };
  check("导出的文件与库一致（users/roles 计数相同）", exportedBody.users?.length === 1 && exportedBody.roles?.length === 1, exportedBody);
}

rmSync(tmp, { recursive: true, force: true });

console.log(`\nIAM 双后端：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
assert.ok(true);
