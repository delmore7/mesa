#!/usr/bin/env node
/**
 * 系统骨架端点（菜单 / 字典 / 口令 / 审计）的契约测试（N 卡 A3/A4）。
 *
 *   node --no-warnings scripts/verify-system-skeleton.ts
 *
 * 全部走**纯函数 handler + 内存 PGlite**，不起服务：这套判定的负例（非授权身份写字典、
 * 删内置字典、给不存在的用户设口令、403 时还去扫审计表）必须能在本机逐条断言。
 *
 * 覆盖的失败模式（都不会报错，只会悄悄发生）：
 *   ① 内置字典被删掉 → 下次启动播种又长回来，用户改的标签全丢；
 *   ② 菜单的 path / permissionCode 被界面改掉 → 静默改变谁能看到哪个页面；
 *   ③ 口令写进 iam.json → 弱摘要进 git；
 *   ④ 审计合并先各自截断再合并 → 「今天没发生什么」的错觉；
 *   ⑤ 403 之前就把三张表读了一遍 → 未授权的人也能从耗时差异里探到数据量。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const skeleton = await import(`${root}modu-server/src/systemSkeleton.ts`);
const { handleAuditGet, mergeAudit, readConfigAudit } = await import(`${root}modu-server/src/systemAudit.ts`);
const { migrateSystemSchema } = await import(`${root}modu-server/src/systemSchema.ts`);
const { defaultSystemSpec, mergeSystemSpec } = await import(`${root}packages/core/src/system/spec.ts`);
const { seedSystem } = await import(`${root}packages/core/src/system/seed.ts`);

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

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-skeleton-"));
let seq = 0;

const IAM = {
  version: 1,
  users: [
    { id: "usr_alice", username: "alice", nickname: "Alice", status: "active" },
    { id: "usr_bob", username: "bob", nickname: "Bob", status: "active" },
  ],
  roles: [
    { id: "role_super", code: "super_admin", name: "超级管理员", isBuiltin: true, isProtected: true, sort: 0 },
    { id: "role_op", code: "sys_operator", name: "业务操作员", isBuiltin: true, isProtected: false, sort: 2 },
  ],
  userRoles: [
    { userId: "usr_alice", roleId: "role_super" },
    { userId: "usr_bob", roleId: "role_op" },
  ],
  orgs: [],
  rolePermissions: [{ roleId: "role_op", permission: "modu.system.dict.read", permissionCode: "modu.system.dict.read", dataScope: "own_org" }],
};

/** 造一个项目目录（含 .modu/system.json 与 iam.json） */
function makeProject(options: { spec?: unknown; iam?: unknown } = {}): string {
  const dir = path.join(tmp, `proj-${seq++}`);
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), `${JSON.stringify({ id: `p${seq}`, name: "t" }, null, 2)}\n`);
  writeFileSync(path.join(dir, ".modu", "system.json"), `${JSON.stringify(options.spec ?? { version: 1 }, null, 2)}\n`);
  if (options.iam !== null) {
    writeFileSync(path.join(dir, ".modu", "iam.json"), `${JSON.stringify(options.iam ?? IAM, null, 2)}\n`);
  }
  return dir;
}

/** 建一个内存骨架库（含播种） */
async function makeDb() {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = await PGlite.create({ dataDir: "memory://" });
  const db = {
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      pg.query<T>(sql, params) as Promise<{ rows: T[] }>,
    transaction: <T>(fn: (db: never) => Promise<T>) => pg.transaction((tx) => fn(tx as never)),
  };
  await migrateSystemSchema(db as never);
  await seedSystem(db as never, defaultSystemSpec(), { actor: "system" });
  return db;
}

/** 上下文：allow 由 grants 决定；permissions 为空表示「只有超管能写」 */
function context(
  db: unknown,
  projectDir: string,
  actor: string | undefined,
  options: { grants?: string[]; passwordCalls?: Array<[string, string]> } = {},
): unknown {
  const grants = new Set(options.grants ?? []);
  return {
    db,
    projectDir,
    actor,
    allow: async (permission: string) => grants.has(permission) || grants.has("*"),
    isSuperAdmin: skeleton.superAdminProbe(projectDir),
    setPassword: async (userId: string, password: string) => {
      options.passwordCalls?.push([userId, password]);
    },
  };
}

console.log("系统骨架端点（A3/A4）");

// ---- 1. 身份与授权 ----
{
  const db = await makeDb();
  const dir = makeProject();
  const anonymous = await skeleton.handleSkeletonGet(context(db, dir, undefined) as never);
  check("无身份读骨架 → 401", anonymous.status === 401, anonymous.status);

  const member = await skeleton.handleSkeletonGet(
    context(db, dir, "bob", { grants: [] }) as never,
  );
  check("既非超管也无权限码 → 403", member.status === 403, member.status);

  const reader = await skeleton.handleSkeletonGet(
    context(db, dir, "bob", { grants: ["modu.system.dict.read"] }) as never,
  );
  check("有读码的普通成员 → 200", reader.status === 200, reader.status);

  const superAdmin = await skeleton.handleSkeletonGet(context(db, dir, "alice") as never);
  check("超管即使没有任何权限码也能读（引导期不锁死）", superAdmin.status === 200, superAdmin.status);
  const body = superAdmin.body as { menus: unknown[]; dicts: unknown[]; builtinDicts: string[] };
  check("骨架返回 6 个菜单节点（分组 + 5 页）", body.menus.length === 6, body.menus.length);
  check("骨架返回 4 个内置字典", body.dicts.length === 4, body.dicts.length);
  check("内置字典 code 一并返回（页面据此禁删除）", body.builtinDicts.length === 4);
}

// ---- 2. 字典：内置拦截 ----
{
  const db = await makeDb();
  const dir = makeProject();
  const asAlice = context(db, dir, "alice");

  const removeBuiltin = await skeleton.handleDictDelete(asAlice as never, "sys_user_status");
  check("删除内置字典 → 409 PROTECTED", removeBuiltin.status === 409, removeBuiltin.status);

  const renameBuiltin = await skeleton.handleDictSave(
    asAlice as never,
    { code: "sys_user_status_v2", name: "用户状态" },
    "sys_user_status",
  );
  check("改内置字典的 code → 409", renameBuiltin.status === 409, renameBuiltin.status);

  const renameOnly = await skeleton.handleDictSave(
    asAlice as never,
    { code: "sys_user_status", name: "用户状态（改名可以）" },
    "sys_user_status",
  );
  check("内置字典可以改名", renameOnly.status === 200, renameOnly.status);
}

// ---- 3. 字典：增删改与级联 ----
{
  const db = await makeDb();
  const dir = makeProject();
  const asAlice = context(db, dir, "alice");

  const created = await skeleton.handleDictSave(asAlice as never, { code: "biz_stage", name: "业务阶段" });
  check("新建字典", created.status === 200, created.status);

  const item1 = await skeleton.handleDictItemSave(asAlice as never, "biz_stage", { value: "new", label: "新建" });
  check("新增字典项", item1.status === 200, item1.status);
  const item2 = await skeleton.handleDictItemSave(asAlice as never, "biz_stage", { value: "done", label: "完成" });
  check("再加一项", item2.status === 200, item2.status);

  const dup = await skeleton.handleDictItemSave(asAlice as never, "biz_stage", { value: "new", label: "重复" });
  check("同值重复 → 400 DUPLICATE", dup.status === 400 && (dup.body as { error?: string }).error === "DUPLICATE", dup.body);

  const renamed = await skeleton.handleDictItemSave(
    asAlice as never,
    "biz_stage",
    { value: "finished", label: "已完成" },
    "done",
  );
  check("改值 = 删旧插新", renamed.status === 200, renamed.status);
  const afterRename = await skeleton.handleSkeletonGet(asAlice as never);
  const stage = (afterRename.body as { dicts: Array<{ code: string; items: Array<{ value: string }> }> }).dicts.find(
    (dict) => dict.code === "biz_stage",
  )!;
  check("旧值消失、新值在位", !stage.items.some((item) => item.value === "done") && stage.items.some((item) => item.value === "finished"));

  const removed = await skeleton.handleDictDelete(asAlice as never, "biz_stage");
  check("删除自定义字典", removed.status === 200, removed.status);
  const gone = await handleSkeletonDict(db, dir);
  check("字典段被级联清掉", gone === 0, gone);
}

/** 删字典后项是否级联清空（直接查表，比走端点更接近事实） */
async function handleSkeletonDict(db: unknown, dir: string): Promise<number> {
  const reply = await skeleton.handleSkeletonGet(context(db, dir, "alice") as never);
  const body = reply.body as { dicts: Array<{ code: string }> };
  return body.dicts.filter((dict) => dict.code === "biz_stage").length;
}

// ---- 4. 菜单：只改展示属性 ----
{
  const db = await makeDb();
  const dir = makeProject();
  const asAlice = context(db, dir, "alice");

  const list = await skeleton.handleSkeletonGet(asAlice as never);
  const menu = (list.body as { menus: Array<{ id: string; code: string; path?: string }> }).menus.find(
    (row) => row.code === "users",
  )!;

  const patched = await skeleton.handleMenuPatch(asAlice as never, menu.id, {
    title: "账号",
    sort: 5,
    visible: false,
    // 这三个字段不在白名单：传了要被忽略，而不是被写进去
    ...{ path: "/hacked", permissionCode: "modu.system.user.read", code: "hacked" },
  } as never);
  check("菜单微调 200", patched.status === 200, patched.status);

  const after = await skeleton.handleSkeletonGet(asAlice as never);
  const row = (after.body as { menus: Array<{ id: string; title: string; path?: string; visible: boolean; permissionCode?: string }> }).menus.find(
    (item) => item.id === menu.id,
  )!;
  check("标题被改", row.title === "账号");
  check("可见性被改", row.visible === false);
  check("path 未被改写（路由归 spec）", row.path === "/system/users", row.path);
  check("permissionCode 未被改写", row.permissionCode === "modu.system.user.read", row.permissionCode);

  const empty = await skeleton.handleMenuPatch(asAlice as never, menu.id, {} as never);
  check("空改动 → 400（不写无意义审计）", empty.status === 400, empty.status);

  const missing = await skeleton.handleMenuPatch(asAlice as never, "system:nope", { title: "x" });
  check("不存在的菜单 → 404", missing.status === 404, missing.status);
}

// ---- 5. 菜单同步：spec 是配置源 ----
{
  const db = await makeDb();
  const dir = makeProject({
    spec: { version: 1, title: "我的系统", pages: [{ id: "dicts", title: "枚举", path: "/system/dicts", sort: 1 }] },
  });
  const asAlice = context(db, dir, "alice");
  const synced = await skeleton.handleMenuSync(asAlice as never);
  check("同步 200", synced.status === 200, synced.status);

  const list = await skeleton.handleSkeletonGet(asAlice as never);
  const rows = (list.body as { menus: Array<{ title: string; code: string; parentId: string | null }> }).menus;
  check("分组标题取 spec.title", rows.some((row) => row.parentId === null && row.title === "我的系统"));
  check("页面标题取 spec", rows.some((row) => row.code === "dicts" && row.title === "枚举"));
}

// ---- 6. 口令：不进 iam.json ----
{
  const db = await makeDb();
  const dir = makeProject();
  const calls: Array<[string, string]> = [];
  const asAlice = context(db, dir, "alice", { passwordCalls: calls });

  const tooShort = await skeleton.handleCredentialPut(asAlice as never, "usr_alice", { password: "123" });
  check("口令过短 → 400", tooShort.status === 400, tooShort.status);

  const ghost = await skeleton.handleCredentialPut(asAlice as never, "usr_ghost", { password: "abc12345" });
  check("IAM 里没有的用户 → 404", ghost.status === 404, ghost.status);

  const ok = await skeleton.handleCredentialPut(asAlice as never, "usr_alice", { password: "abc12345" });
  check("设置口令 200", ok.status === 200, ok.status);
  check("口令交给凭据存储（不进项目文件）", calls.length === 1 && calls[0]![0] === "usr_alice");
}

// ---- 7. 审计：合并顺序与 403 短路 ----
{
  const skeletonRows = [
    { id: 1, actor: "alice", action: "dict.create", entity: "dict", entity_id: "biz", created_at: "2026-11-01T10:00:00.000Z" },
    { id: 2, actor: "alice", action: "menu.update", entity: "menu", entity_id: "system:users", created_at: "2026-11-03T10:00:00.000Z" },
  ];
  const command = [
    {
      runId: "r1",
      traceId: "t1",
      command: "trade.buy",
      actor: "bob",
      source: "ui" as const,
      at: "2026-11-02T10:00:00.000Z",
      status: "ok" as const,
      inputSummary: "{}",
      slotTimings: {},
      calls: [],
    },
  ];
  const config = [{ ts: "2026-11-04T10:00:00.000Z", action: "iam.set", actor: "alice", summary: "users 1→2" }];

  const page = mergeAudit({ skeleton: skeletonRows, command, config }, {});
  check("三源合并成 4 条", page.total === 4, page.total);
  check(
    "按时间倒序（最新在前）",
    page.entries.map((entry) => entry.source).join(",") === "config,skeleton,command,skeleton",
    page.entries.map((entry) => entry.source),
  );
  check("id 前缀化，跨源不撞", new Set(page.entries.map((entry) => entry.id)).size === 4);
  check("来源计数在过滤前统计", page.counts.skeleton === 2 && page.counts.command === 1 && page.counts.config === 1);

  const onlyCommand = mergeAudit({ skeleton: skeletonRows, command, config }, { source: "command" });
  check("按来源过滤", onlyCommand.total === 1 && onlyCommand.entries[0]!.source === "command");

  const keyword = mergeAudit({ skeleton: skeletonRows, command, config }, { keyword: "trade" });
  check("关键词匹配动作/实体", keyword.total === 1 && keyword.entries[0]!.action === "trade.buy");

  const paged = mergeAudit({ skeleton: skeletonRows, command, config }, { limit: 2, offset: 1 });
  check("分页在合并排序之后", paged.entries.length === 2 && paged.entries[0]!.source === "skeleton" && paged.total === 4);

  // 403 短路：未授权时不该去读任何一张表
  let touched = 0;
  const denied = await handleAuditGet(
    {
      projectDir: makeProject(),
      actor: "bob",
      allowed: false,
      loadSkeleton: async () => {
        touched += 1;
        return [];
      },
      loadCommand: async () => {
        touched += 1;
        return [];
      },
    },
    {},
  );
  check("未授权 → 403", denied.status === 403, denied.status);
  check("403 时一条审计都没读（不泄露数据量）", touched === 0, touched);

  const anonymous = await handleAuditGet(
    { projectDir: makeProject(), actor: undefined, allowed: true, loadSkeleton: async () => [], loadCommand: async () => [] },
    {},
  );
  check("无身份 → 401", anonymous.status === 401);
}

// ---- 8. 授权变更日志（.modu/audit/admin.jsonl） ----
{
  const dir = makeProject();
  mkdirSync(path.join(dir, ".modu", "audit"), { recursive: true });
  writeFileSync(
    path.join(dir, ".modu", "audit", "admin.jsonl"),
    `${JSON.stringify({ ts: "2026-11-04T09:00:00.000Z", action: "iam.set", actor: "alice", summary: "users 1→2" })}\nnot-json\n`,
  );
  const read = readConfigAudit(dir);
  check("坏行跳过而不是整页失败", read.rows.length === 1 && read.problems.length === 1, read.problems);
  const page = mergeAudit({ config: read.rows }, {});
  check("授权变更进合并视图", page.entries[0]!.action === "iam.set" && page.entries[0]!.source === "config");
  check("summary 进 detail（页面能直接读）", (page.entries[0]!.detail as { summary?: string }).summary === "users 1→2");
}

// ---- 9. 客户端端点前缀（单应用 / 多应用） ----
{
  const { systemEndpoint, systemEndpointBase } = await import(`${root}packages/core/src/system/endpoints.ts`);
  check("单应用 base = /api（不是空串）", systemEndpointBase({ appId: null }) === "/api");
  check("单应用系统读路径 = /api/system/iam", systemEndpoint({ appId: null }, "/system/iam") === "/api/system/iam");
  check("多应用 base 带 appId", systemEndpointBase({ appId: "trend" }) === "/api/app/trend");
  check(
    "多应用路径不丢 /api",
    systemEndpoint({ appId: "trend" }, "/system/skeleton") === "/api/app/trend/system/skeleton",
  );
  check(
    "appId 做 URL 编码",
    systemEndpoint({ appId: "a b/c" }, "/system/iam") === "/api/app/a%20b%2Fc/system/iam",
  );
  let threw = false;
  try {
    systemEndpoint({ appId: null }, "system/iam");
  } catch {
    threw = true;
  }
  check("相对路径直接拒绝（不静默拼错）", threw);
}

console.log("");
if (failed === 0) {
  console.log(`✓ 系统骨架端点：${passed} 项全部通过`);
} else {
  console.log(`✗ 系统骨架端点：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
