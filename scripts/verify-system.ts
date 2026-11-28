/**
 * 系统管理骨架契约测试（Node 环境，真跑 PGlite，零浏览器零网络）。
 *
 *   node --no-warnings scripts/verify-system.ts
 *
 * 为什么在 Node 里跑：PGlite 在 Node 下有同一个 wasm 实现（只是文件系统换成内存），
 * 因此这里断言的 SQL、迁移、约束、级联、事务行为，**就是浏览器里跑的同一套**。
 * 注入 `memory://` 得到隔离库；不需要 mock 数据库（mock 会掩盖真实的约束错误）。
 *
 * 覆盖（对应 docs/requirements/system-skeleton.md §7）：
 *  A. 迁移：可重复执行、版本单调、不重跑
 *  B. 种子：幂等、出厂角色/账号/字典
 *  C. 用户：唯一性、口令摘要、防事故（最后一个管理员/自己）
 *  E. 角色：内置与受保护不可删、有成员不可删、级联
 *  F. 字典：值唯一、改值、级联删项
 *  G. 审计：每个写操作一条
 *  H. spec：默认可用、坏 spec 报错、合并不丢默认
 *  I. 隔离：库名带 appId、全程零网络
 */
import assert from "node:assert/strict";

// 零网络断言：任何 fetch 调用都算失败（骨架是自有库，不该出网）
const realFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
  networkCalls += 1;
  return realFetch(...args);
}) as typeof fetch;

import { LATEST_SCHEMA_VERSION, SCHEMA_MIGRATIONS, databaseName } from "../packages/core/src/system/schema.ts";
import { migrateSystemSchema, systemSchemaVersion } from "../modu-server/src/systemSchema.ts";
import {
  defaultSystemSpec,
  mergeSystemSpec,
  validateSystemSpec,
  type SystemSpec,
} from "../packages/core/src/system/spec.ts";
import { seedSystem } from "../packages/core/src/system/seed.ts";
import {
  deleteRole,
  deleteUser,
  listDicts,
  listRoles,
  listUsers,
  saveDict,
  saveDictItem,
  saveRole,
  saveUser,
  verifyUserPassword,
} from "../packages/core/src/system/service.ts";
import { repositories } from "../packages/core/src/system/repository.ts";
import { resolveSection, systemMenuRows, systemPathOf } from "../packages/core/src/system/menu.ts";
import { DEMO_PASSWORD } from "../packages/core/src/security/password.ts";
import type { SystemDatabase } from "../packages/core/src/system/db.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`  ✗ ${name} -> ${detail}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

const actor = { actor: "tester" };

/**
 * 开一个隔离的内存库并升级到最新结构。
 *
 * N 卡 R2-A 之后浏览器不再持有数据库（`system/db.ts` 已删除），所以这里自己建实例：
 * 断言的对象没变（同一份 DDL、同一批 SQL），变的是「谁来开库」。
 * 不复用服务端 `openServerDb`：那会把原生绑定与整个 CommandService 拉进契约测试。
 */
async function openMemory(): Promise<SystemDatabase & { close: () => Promise<void> }> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = await PGlite.create({ dataDir: "memory://" });
  const adapter: SystemDatabase & { close: () => Promise<void> } = {
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      pg.query<T>(sql, params) as Promise<{ rows: T[] }>,
    transaction: <T>(fn: (tx: SystemDatabase) => Promise<T>) =>
      pg.transaction((tx) => fn(tx as unknown as SystemDatabase)),
    close: () => pg.close(),
  };
  await migrateSystemSchema(adapter as never);
  return adapter;
}

/**
 * 每个分组一套独立内存库，互不干扰（等价于「每个项目一套库」）。
 *
 * 角色是**测试夹具**（直接插 `modu_sys_role`）：产品路径已经不再往这张表写账号/角色
 * （N 卡 A1 账号归 IAM），但它仍然是迁移的输入源，SQL 级的不变式（唯一键、级联、
 * 防事故判定）也仍然由 `service.ts` 承担——不测它们，等于把迁移输入当成了不用保护的东西。
 */
async function freshDb(appId: string, spec: SystemSpec = defaultSystemSpec()): Promise<SystemDatabase> {
  const db = await openMemory();
  const roles = repositories(db).roles;
  for (const [index, seed] of spec.seed.roles.entries()) {
    await roles.insert({
      id: `rol_${seed.code}`,
      code: seed.code,
      name: seed.name,
      description: seed.description,
      dataScope: seed.dataScope,
      isBuiltin: seed.isBuiltin ?? true,
      isProtected: seed.isProtected ?? false,
      sort: seed.sort ?? index + 1,
      status: "active",
    });
  }
  const users = repositories(db).users;
  await users.insert({
    id: "usr_admin",
    username: "admin",
    // 测试夹具不写真摘要：防事故判定只看 roleCodes，不看口令
    passwordHash: "fixture$not-a-credential$",
    nickname: "系统管理员",
    status: "active",
  });
  await users.setRoles("usr_admin", [await repositories(db).roles.byCode("sys_admin").then((role) => role!.id)]);
  await seedSystem(db, spec, { actor: "system" });
  return db;
}

// ---------------------------------------------------------------- A. 迁移

section("A. 迁移");

await check("空库升级到最新版本，版本号落库", async () => {
  const db = await openMemory();
  assert.equal(await systemSchemaVersion(db), LATEST_SCHEMA_VERSION);
  const stored = await db.query<{ value: string }>(
    "select value from modu_sys_meta where key = 'schema_version'",
  );
  assert.equal(Number(stored.rows[0]!.value), LATEST_SCHEMA_VERSION);
  await db.close();
});

await check("迁移可重复执行：第二次不重跑、不报错、版本不变", async () => {
  const db = await openMemory();
  const again = await migrateSystemSchema(db as never);
  assert.deepEqual(again, [], `已是最新时不应再执行任何版本，实际 ${again.join(",")}`);
  assert.equal(await systemSchemaVersion(db), LATEST_SCHEMA_VERSION);
  await db.close();
});

await check("表结构齐全（7 张业务表 + meta）", async () => {
  const db = await freshDb("sys-schema");
  const result = await db.query<{ table_name: string }>(
    `select table_name from information_schema.tables
     where table_schema = 'public' and table_name like 'modu_sys%' order by table_name`,
  );
  const names = result.rows.map((row) => row.table_name);
  for (const table of [
    "modu_sys_meta",
    "modu_sys_user",
    "modu_sys_role",
    "modu_sys_user_role",
    "modu_sys_menu",
    "modu_sys_dict",
    "modu_sys_dict_item",
    "modu_sys_audit",
  ]) {
    assert.ok(names.includes(table), `缺少表 ${table}，实际 ${names.join(",")}`);
  }
  await db.close();
});

// ---------------------------------------------------------------- B. 种子

section("B. 出厂种子");

await check("出厂种子只铺字典与菜单：4 个内置字典、骨架导航齐全", async () => {
  const db = await freshDb("sys-seed-a");
  const dicts = await listDicts(db);
  assert.equal(dicts.length, 4, `字典数 ${dicts.length}`);
  const totalItems = dicts.reduce((sum, dict) => sum + dict.items.length, 0);
  assert.equal(totalItems, 2 + 2 + 5 + 3, `字典项总数 ${totalItems}`);
  const menus = await repositories(db).menus.list();
  assert.ok(menus.length >= 5, `骨架菜单应含分组 + 五个分区，实际 ${menus.length}`);
  await db.close();
});

/*
 * 回归守卫（N 卡 A1）：种子**不得**创建账号或角色。
 * 以前 seedSystem 会照 spec.seed 往 modu_sys_user 插一个 admin，而登录查的是
 * iam.json + 凭据表——于是「页面上有个人，登录时不存在」。这条断言钉住那个行为。
 */
await check("种子不创建账号与角色（账号归 IAM）", async () => {
  const db = await openMemory();
  await seedSystem(db, defaultSystemSpec(), { actor: "system" });
  const [users, roles] = await Promise.all([listUsers(db), listRoles(db)]);
  assert.equal(users.length, 0, `modu_sys_user 应为空，实际 ${users.length}`);
  assert.equal(roles.length, 0, `modu_sys_role 应为空，实际 ${roles.length}`);
  await db.close();
});

await check("种子幂等：重复播种不产生重复字典", async () => {
  const db = await freshDb("sys-seed-b");
  const before = (await listDicts(db)).length;
  await seedSystem(db, defaultSystemSpec(), actor);
  await seedSystem(db, defaultSystemSpec(), actor);
  assert.equal((await listDicts(db)).length, before);
  await db.close();
});

await check("升级：新增内置字典能补进老库，且不覆盖用户改过的项", async () => {
  const db = await freshDb("sys-seed-d");
  const dicts = await listDicts(db);
  const status = dicts.find((dict) => dict.code === "sys_user_status")!;
  // 用户改了一个标签
  await saveDictItem(
    db,
    "sys_user_status",
    { value: "active", label: "正常（改过）" },
    { ...actor, originalValue: "active" },
  );
  // 模拟新版本 spec 多带一个字典与一个项
  const next = defaultSystemSpec();
  next.dictionaries.push({
    code: "sys_new_dict",
    name: "新增字典",
    items: [{ value: "a", label: "A" }],
  });
  next.dictionaries.find((dict) => dict.code === "sys_user_status")!.items.push({
    value: "locked",
    label: "锁定",
  });
  await seedSystem(db, next, actor);
  const after = await listDicts(db);
  assert.ok(after.some((dict) => dict.code === "sys_new_dict"), "新增字典应补入");
  const statusAfter = after.find((dict) => dict.code === "sys_user_status")!;
  assert.ok(statusAfter.items.some((item) => item.value === "locked"), "新增项应补入");
  assert.equal(
    statusAfter.items.find((item) => item.value === "active")!.label,
    "正常（改过）",
    "用户改过的标签不能被种子覆盖",
  );
  assert.ok(status.items.length > 0);
  await db.close();
});

// ---------------------------------------------------------------- C. 用户

section("C. 用户");

await check("新建用户：用户名归一为小写、角色按 code 绑定", async () => {
  const db = await freshDb("sys-user-a");
  const created = await saveUser(
    db,
    {
      username: "  ZhangSan ",
      nickname: "张三",
      password: "abc12345",
      roleCodes: ["sys_operator"],
    },
    actor,
  );
  assert.equal(created.ok, true, created.message);
  assert.equal(created.value!.username, "zhangsan", "用户名应归一为小写");
  assert.deepEqual(created.value!.roleCodes, ["sys_operator"]);
  await db.close();
});

await check("用户名唯一（大小写不同也算重复）", async () => {
  const db = await freshDb("sys-user-b");
  await saveUser(db, { username: "dup", nickname: "A", password: "abc12345" }, actor);
  const second = await saveUser(db, { username: "DUP", nickname: "B", password: "abc12345" }, actor);
  assert.equal(second.ok, false);
  assert.equal(second.error, "DUPLICATE");
  await db.close();
});

await check("新建必须设置口令，且满足长度下限", async () => {
  const db = await freshDb("sys-user-c");
  const noPassword = await saveUser(db, { username: "nopass", nickname: "X" }, actor);
  assert.equal(noPassword.ok, false);
  assert.equal(noPassword.error, "INVALID_INPUT");

  const short = await saveUser(db, { username: "short", nickname: "X", password: "123" }, actor);
  assert.equal(short.ok, false);
  assert.equal(short.error, "INVALID_INPUT");
  await db.close();
});

await check("编辑用户：不传口令则保留原口令", async () => {
  const db = await freshDb("sys-user-d");
  const created = await saveUser(
    db,
    { username: "keep", nickname: "旧名", password: "abc12345" },
    actor,
  );
  const id = created.value!.id;
  const updated = await saveUser(db, { username: "keep", nickname: "新名", roleCodes: [] }, { ...actor, id });
  assert.equal(updated.ok, true, updated.message);
  assert.equal(updated.value!.nickname, "新名");
  const login = await verifyUserPassword(db, "keep", "abc12345");
  assert.equal(login.ok, true, "原口令必须仍然可用");
  await db.close();
});

await check("编辑用户：改口令后旧口令失效", async () => {
  const db = await freshDb("sys-user-e");
  const created = await saveUser(db, { username: "rotate", nickname: "X", password: "abc12345" }, actor);
  const id = created.value!.id;
  await saveUser(db, { username: "rotate", nickname: "X", password: "newpass99" }, { ...actor, id });
  assert.equal((await verifyUserPassword(db, "rotate", "abc12345")).ok, false);
  assert.equal((await verifyUserPassword(db, "rotate", "newpass99")).ok, true);
  await db.close();
});

await check("停用用户后口令校验被拒", async () => {
  const db = await freshDb("sys-user-f");
  const created = await saveUser(db, { username: "off", nickname: "X", password: "abc12345" }, actor);
  await saveUser(
    db,
    { username: "off", nickname: "X", status: "disabled" },
    { ...actor, id: created.value!.id },
  );
  const login = await verifyUserPassword(db, "off", "abc12345");
  assert.equal(login.ok, false);
  assert.match(login.message ?? "", /停用/);
  await db.close();
});

await check("非法用户名被拒（空格/大写归一后仍非法时）", async () => {
  const db = await freshDb("sys-user-g");
  const result = await saveUser(db, { username: "a b", nickname: "X", password: "abc12345" }, actor);
  assert.equal(result.ok, false);
  assert.equal(result.error, "INVALID_INPUT");
  await db.close();
});

await check("引用不存在的角色被拒", async () => {
  const db = await freshDb("sys-user-h");
  const result = await saveUser(
    db,
    { username: "badrole", nickname: "X", password: "abc12345", roleCodes: ["ghost_role"] },
    actor,
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "INVALID_INPUT");
  await db.close();
});

// ---------------------------------------------------------------- D. 防事故

section("D. 防事故（最后一个管理员 / 自己）");

await check("最后一个管理员不可删除（LAST_ADMIN）", async () => {
  const db = await freshDb("sys-guard-a");
  const admin = (await listUsers(db))[0]!;
  const result = await deleteUser(db, admin.id, { actor: "tester", currentUserId: "someone-else" });
  assert.equal(result.ok, false);
  assert.equal(result.error, "LAST_ADMIN");
  assert.equal((await listUsers(db)).length, 1, "不能真的删掉");
  await db.close();
});

await check("最后一个管理员不可停用（LAST_ADMIN）", async () => {
  const db = await freshDb("sys-guard-b");
  const admin = (await listUsers(db))[0]!;
  const result = await saveUser(
    db,
    { username: admin.username, nickname: admin.nickname, status: "disabled", roleCodes: admin.roleCodes },
    { actor: "tester", id: admin.id },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "LAST_ADMIN");
  await db.close();
});

await check("最后一个管理员不可摘掉管理员角色（LAST_ADMIN）", async () => {
  const db = await freshDb("sys-guard-c");
  const admin = (await listUsers(db))[0]!;
  const result = await saveUser(
    db,
    { username: admin.username, nickname: admin.nickname, roleCodes: ["sys_operator"] },
    { actor: "tester", id: admin.id },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "LAST_ADMIN");
  await db.close();
});

await check("有两个管理员时可以删掉其中一个", async () => {
  const db = await freshDb("sys-guard-d");
  const created = await saveUser(
    db,
    { username: "admin2", nickname: "二号管理员", password: "abc12345", roleCodes: ["sys_admin"] },
    actor,
  );
  const result = await deleteUser(db, created.value!.id, { actor: "tester", currentUserId: "x" });
  assert.equal(result.ok, true, result.message);
  assert.equal((await listUsers(db)).length, 1, "留一个管理员即可删除另一个");
  await db.close();
});

await check("不能删除自己（SELF_DEMOTION）", async () => {
  const db = await freshDb("sys-guard-e");
  const created = await saveUser(
    db,
    { username: "selfdel", nickname: "自删", password: "abc12345", roleCodes: ["sys_operator"] },
    actor,
  );
  const id = created.value!.id;
  const result = await deleteUser(db, id, { actor: "selfdel", currentUserId: id });
  assert.equal(result.ok, false);
  assert.equal(result.error, "SELF_DEMOTION");
  await db.close();
});

await check("不能停用自己（SELF_DEMOTION）", async () => {
  const db = await freshDb("sys-guard-f");
  const created = await saveUser(
    db,
    { username: "selfoff", nickname: "自停", password: "abc12345", roleCodes: ["sys_operator"] },
    actor,
  );
  const id = created.value!.id;
  const result = await saveUser(
    db,
    { username: "selfoff", nickname: "自停", status: "disabled" },
    { actor: "selfoff", id, currentUserId: id },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "SELF_DEMOTION");
  await db.close();
});

// ---------------------------------------------------------------- E. 角色

section("E. 角色");

await check("新建角色：检查标识格式", async () => {
  const db = await freshDb("sys-role-a");
  const bad = await saveRole(db, { code: "Bad Code!", name: "X", dataScope: "own_org" }, actor);
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "INVALID_INPUT");

  const ok = await saveRole(db, { code: "biz_auditor", name: "审计员", dataScope: "tenant" }, actor);
  assert.equal(ok.ok, true, ok.message);
  assert.equal(ok.value!.isBuiltin, false, "界面新建的角色不能自称内置");
  assert.equal(ok.value!.isProtected, false);
  await db.close();
});

await check("角色标识唯一", async () => {
  const db = await freshDb("sys-role-b");
  const result = await saveRole(db, { code: "sys_admin", name: "撞码", dataScope: "tenant" }, actor);
  assert.equal(result.ok, false);
  assert.equal(result.error, "DUPLICATE");
  await db.close();
});

await check("受保护角色不可删除（PROTECTED）", async () => {
  const db = await freshDb("sys-role-c");
  const adminRole = (await listRoles(db)).find((role) => role.code === "sys_admin")!;
  const result = await deleteRole(db, adminRole.id, actor);
  assert.equal(result.ok, false);
  assert.equal(result.error, "PROTECTED");
  await db.close();
});

await check("有成员的角色不可删除（IN_USE），解绑后可删", async () => {
  const db = await freshDb("sys-role-d");
  // 用**自定义**角色：内置角色本身受 PROTECTED 保护，会把 IN_USE 挡在后面
  const role = await saveRole(db, { code: "biz_temp", name: "临时角色", dataScope: "own_org" }, actor);
  const user = await saveUser(
    db,
    { username: "member1", nickname: "成员", password: "abc12345", roleCodes: ["biz_temp"] },
    actor,
  );
  const blocked = await deleteRole(db, role.value!.id, actor);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "IN_USE");

  await saveUser(
    db,
    { username: "member1", nickname: "成员", roleCodes: [] },
    { ...actor, id: user.value!.id },
  );
  const deleted = await deleteRole(db, role.value!.id, actor);
  assert.equal(deleted.ok, true, deleted.message);
  await db.close();
});

await check("内置角色不可删除（PROTECTED），但可停用", async () => {
  const db = await freshDb("sys-role-g");
  const builtin = (await listRoles(db)).find((item) => item.code === "sys_operator")!;
  assert.equal(builtin.isBuiltin, true);
  assert.equal(builtin.isProtected, false);
  const blocked = await deleteRole(db, builtin.id, actor);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "PROTECTED");

  const disabled = await saveRole(
    db,
    { code: "sys_operator", name: builtin.name, dataScope: builtin.dataScope, status: "disabled" },
    { ...actor, id: builtin.id },
  );
  assert.equal(disabled.ok, true, disabled.message);
  assert.equal(disabled.value!.status, "disabled");
  await db.close();
});

await check("删角色后 user_role 无孤儿行（外键级联）", async () => {
  const db = await freshDb("sys-role-e");
  const created = await saveRole(db, { code: "temp_role", name: "临时", dataScope: "own_org" }, actor);
  const user = await saveUser(
    db,
    { username: "cascade", nickname: "级联", password: "abc12345", roleCodes: ["temp_role"] },
    actor,
  );
  await saveUser(db, { username: "cascade", nickname: "级联", roleCodes: [] }, { ...actor, id: user.value!.id });
  await deleteRole(db, created.value!.id, actor);
  const orphans = await db.query<{ n: number }>(
    `select count(*)::int as n from modu_sys_user_role ur
     where not exists (select 1 from modu_sys_role r where r.id = ur.role_id)`,
  );
  assert.equal(orphans.rows[0]!.n, 0);
  await db.close();
});

await check("受保护角色不可停用（PROTECTED）", async () => {
  const db = await freshDb("sys-role-f");
  const adminRole = (await listRoles(db)).find((role) => role.code === "sys_admin")!;
  const result = await saveRole(
    db,
    { code: "sys_admin", name: adminRole.name, dataScope: "tenant", status: "disabled" },
    { ...actor, id: adminRole.id },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "PROTECTED");
  await db.close();
});

// ---------------------------------------------------------------- F. 字典

section("F. 数据字典");

await check("字典标识唯一 + 格式校验", async () => {
  const db = await freshDb("sys-dict-a");
  const dup = await saveDict(db, { code: "sys_user_status", name: "撞码" }, actor);
  assert.equal(dup.ok, false);
  assert.equal(dup.error, "DUPLICATE");

  const bad = await saveDict(db, { code: "Bad-Code", name: "X" }, actor);
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "INVALID_INPUT");
  await db.close();
});

await check("同一字典内值唯一", async () => {
  const db = await freshDb("sys-dict-b");
  const dup = await saveDictItem(db, "sys_user_status", { value: "active", label: "重复" }, actor);
  assert.equal(dup.ok, false);
  assert.equal(dup.error, "DUPLICATE");
  await db.close();
});

await check("改字典项的值 = 删旧插新，值跟着变", async () => {
  const db = await freshDb("sys-dict-c");
  const result = await saveDictItem(
    db,
    "sys_priority",
    { value: "urgent", label: "紧急", color: "red" },
    { ...actor, originalValue: "high" },
  );
  assert.equal(result.ok, true, result.message);
  const values = result.value!.items.map((item) => item.value);
  assert.ok(values.includes("urgent"), `实际 ${values.join(",")}`);
  assert.ok(!values.includes("high"), "旧值必须消失");
  await db.close();
});

await check("删除字典级联删项（不报外键错）", async () => {
  const db = await freshDb("sys-dict-d");
  const created = await saveDict(db, { code: "sys_test_dict", name: "临时" }, actor);
  assert.equal(created.ok, true, created.message);
  await saveDictItem(db, "sys_test_dict", { value: "k1", label: "键一" }, actor);
  await saveDictItem(db, "sys_test_dict", { value: "k2", label: "键二" }, actor);

  const { deleteDict } = await import("../packages/core/src/system/service.ts");
  const deleted = await deleteDict(db, "sys_test_dict", actor);
  assert.equal(deleted.ok, true, deleted.message);
  const leftovers = await db.query<{ n: number }>(
    "select count(*)::int as n from modu_sys_dict_item where dict_code = 'sys_test_dict'",
  );
  assert.equal(leftovers.rows[0]!.n, 0, "字典项应被级联清掉");
  await db.close();
});

await check("不存在的字典不能加项（NOT_FOUND）", async () => {
  const db = await freshDb("sys-dict-e");
  const result = await saveDictItem(db, "no_such_dict", { value: "x", label: "X" }, actor);
  assert.equal(result.ok, false);
  assert.equal(result.error, "NOT_FOUND");
  await db.close();
});

// ---------------------------------------------------------------- G. 审计

section("G. 审计");

await check("每个写操作恰好一条审计，含 actor / action / entity", async () => {
  const db = await freshDb("sys-audit-a");
  const audit = repositories(db).audit;
  const before = await audit.count();

  await saveUser(db, { username: "audited", nickname: "被审计", password: "abc12345" }, { actor: "alice" });
  await saveRole(db, { code: "audit_role", name: "审计角色", dataScope: "own_org" }, { actor: "bob" });

  const after = await audit.count();
  assert.equal(after, before + 2, `审计增量 ${after - before}`);

  const recent = await audit.recent(5);
  const actions = recent.map((row) => row.action);
  assert.ok(actions.includes("user.create"), actions.join(","));
  assert.ok(actions.includes("role.create"), actions.join(","));
  assert.equal(recent[0]!.actor, "bob", "最近一条应是角色创建的 actor");
  assert.equal(recent[0]!.entity, "role");
  await db.close();
});

await check("失败的写操作不产生审计（事务回滚）", async () => {
  const db = await freshDb("sys-audit-b");
  const audit = repositories(db).audit;
  const before = await audit.count();
  const result = await saveUser(db, { username: "willfail", nickname: "X", password: "1" }, actor);
  assert.equal(result.ok, false);
  assert.equal(await audit.count(), before, "失败不应留下审计记录");
  await db.close();
});

await check("失败写操作不留下半截数据（事务原子性）", async () => {
  const db = await freshDb("sys-audit-c");
  const result = await saveUser(db, { username: "atomic", nickname: "X", password: "1" }, actor);
  assert.equal(result.ok, false);
  const found = await db.query("select 1 from modu_sys_user where username = 'atomic'");
  assert.equal(found.rows.length, 0, "失败的用户不能被插入");
  await db.close();
});

// ---------------------------------------------------------------- H. spec

section("H. spec 声明");

await check("缺省 spec 零错误，含五个分区（含只读审计面）", async () => {
  const spec = defaultSystemSpec();
  const verdict = validateSystemSpec(spec);
  assert.deepEqual(verdict.errors, []);
  assert.deepEqual(spec.pages.map((page) => page.id), ["users", "roles", "menus", "dicts", "audit"]);
});

await check("坏 spec 报错且信息可读（不是静默降级）", async () => {
  const verdict = validateSystemSpec({
    version: 1,
    title: "",
    pages: [{ id: "unknown", title: "", path: "/bad", sort: 1 }],
    dictionaries: [{ code: "Bad-Code", name: "", items: [{ value: "", label: "" }] }],
    seed: { roles: [], users: [] },
  });
  assert.ok(verdict.errors.length >= 5, `应有多条错误，实际 ${verdict.errors.length}`);
  const joined = verdict.errors.join("\n");
  assert.match(joined, /title 不能为空/);
  assert.match(joined, /pages\[0\]\.id/);
  assert.match(joined, /dictionaries\[0\]\.code/);
  assert.match(joined, /seed\.roles 不能为空/);
});

await check("版本号非 1 被拒", async () => {
  const verdict = validateSystemSpec({ ...defaultSystemSpec(), version: 2 });
  assert.ok(verdict.errors.some((item) => item.includes("version")));
});

await check("合并：只写部分页面时不丢默认分区", async () => {
  const merged = mergeSystemSpec({
    version: 1,
    title: "我的系统",
    pages: [{ id: "users", title: "账号", path: "/system/users", sort: 1 }],
  });
  assert.equal(merged.title, "我的系统");
  assert.equal(merged.pages.length, 5, "其余四个分区应保留默认");
  assert.equal(merged.pages.find((page) => page.id === "users")!.title, "账号");
  assert.equal(merged.pages.find((page) => page.id === "users")!.icon, "TeamOutlined", "缺的字段取默认");
  assert.equal(merged.dictionaries.length, 4, "字典也应保留默认");
});

await check("合并：非法分区 id 被忽略（不污染路由）", async () => {
  const merged = mergeSystemSpec({
    version: 1,
    title: "X",
    pages: [
      { id: "users", title: "账号", path: "/system/users", sort: 1 },
      { id: "hacked" as never, title: "入侵", path: "/system/hacked", sort: 2 },
    ],
  });
  assert.deepEqual(merged.pages.map((page) => page.id).sort(), ["audit", "dicts", "menus", "roles", "users"]);
});

/*
 * 回归探针（改造计划 P1 · 决策 D5）：scaffold 不得全量拷贝 base。
 * 场景：平台在后续版本里修了某页的 icon；「无定制的历史项目」的 system.json
 * 由「创建工程」生成、用户没改过任何 system 字段 → 合并后必须拿到**新** icon。
 * 若 scaffold 全量拷贝 base，项目文件里的旧 icon 会在合并时盖掉平台修复 → 此探针红。
 */
await check("回归探针：base 改 users 页 icon，无定制项目合并后拿到新 icon", async () => {
  const oldBase = defaultSystemSpec();
  // 平台演进：base 的 users 页换新 icon
  const newBase: SystemSpec = structuredClone(oldBase);
  const usersPage = newBase.pages.find((page) => page.id === "users")!;
  usersPage.icon = "UserSwitchOutlined";
  assert.notEqual(oldBase.pages.find((page) => page.id === "users")!.icon, usersPage.icon);
  // 「无定制的历史项目」：system.json 由创建工程生成（向导没有 system 选项 → 应为纯差异文件）
  const { buildProjectSkeleton } = await import("../packages/core/src/workspace/scaffold.ts");
  const projectFile = JSON.parse(
    buildProjectSkeleton({ id: "probe-p1", title: "探针项目" }).files[".modu/system.json"],
  );
  const merged = mergeSystemSpec(projectFile, newBase);
  assert.equal(
    merged.pages.find((page) => page.id === "users")!.icon,
    "UserSwitchOutlined",
    "平台对 icon 的修复没到达无定制项目——scaffold 疑似全量拷贝了 base（漏水）",
  );
  // 反向不误伤：用户真定制过的字段合并后必须保留
  const customized = mergeSystemSpec({
    version: 1,
    title: "我的系统",
    pages: [{ id: "users", title: "账号", path: "/system/users", icon: "MyIcon", sort: 1 }],
  }, newBase);
  assert.equal(customized.pages.find((page) => page.id === "users")!.icon, "MyIcon");
  assert.equal(customized.title, "我的系统");
});

await check("spec 的页面声明驱动路由与菜单", async () => {
  const spec = mergeSystemSpec({
    version: 1,
    title: "运营后台",
    pages: [
      { id: "dicts", title: "枚举维护", path: "/system/dicts", sort: 1 },
      { id: "users", title: "账号", path: "/system/users", sort: 2 },
    ],
  });
  assert.equal(systemPathOf(spec, "users"), "/system/users");

  const rows = systemMenuRows(spec);
  assert.equal(rows.length, 6, "1 个分组 + 5 个页面");
  const group = rows.find((row) => row.parentId === null)!;
  assert.equal(group.title, "运营后台", "分组标题取 spec.title");
  const dictRow = rows.find((row) => row.code === "dicts")!;
  assert.equal(dictRow.title, "枚举维护");
  assert.equal(dictRow.sort, 1);

  // `#/system` 落到排序最前的分区
  assert.equal(resolveSection(["system"], spec), "dicts");
  assert.equal(resolveSection(["system", "users"], spec), "users");
  assert.equal(resolveSection(["system", "nope"], spec), undefined);
  assert.equal(resolveSection(["other"], spec), undefined);
});

await check("全部内置页都有权限码（不能出现无保护的骨架页）", async () => {
  const rows = systemMenuRows(defaultSystemSpec()).filter((row) => row.kind === "page");
  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.match(row.permissionCode ?? "", /^modu\.system\.[a-z]+\.read$/, `${row.code} 缺权限码`);
  }
});

// ---------------------------------------------------------------- I. 隔离

section("I. 隔离与零网络");

await check("库名按 appId 隔离", async () => {
  assert.equal(databaseName("demo-shop"), "modu-system-demo-shop");
  assert.equal(databaseName("Demo Shop!"), "modu-system-demo-shop");
  assert.equal(databaseName(""), "modu-system-default");
  assert.notEqual(databaseName("a"), databaseName("b"));
});

await check("两个应用的数据互不可见", async () => {
  const a = await freshDb("sys-iso-a");
  const b = await freshDb("sys-iso-b");
  await saveUser(a, { username: "only-in-a", nickname: "A", password: "abc12345" }, actor);
  const inB = (await listUsers(b)).filter((user) => user.username === "only-in-a");
  assert.equal(inB.length, 0, "B 不应看到 A 的用户");
  await a.close();
  await b.close();
});

await check("intranet：整个测试过程零网络请求", async () => {
  assert.equal(networkCalls, 0, `发生了 ${networkCalls} 次 fetch`);
});

await check("口令工具：摘要不含明文、长度下限生效", async () => {
  const { hashPassword, verifyPassword, validatePassword } = await import(
    "../packages/core/src/security/password.ts"
  );
  const hash = hashPassword("secret123");
  assert.ok(hash.startsWith("argon2id$"));
  assert.ok(!hash.includes("secret123"));
  assert.ok(verifyPassword("secret123", hash).ok);
  assert.ok(!verifyPassword("secret124", hash).ok);
  assert.equal(validatePassword("12345"), "口令至少 6 位");
  assert.equal(validatePassword("123456"), undefined);
});

// ---------------------------------------------------------------- J. 服务端建库（N 卡 R1）

section("J. 服务端骨架表（serve 启动路径）");

await check("migrateSystemSchema：建表齐全 + 版本落库 + 幂等", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { migrateSystemSchema, systemSchemaVersion } = await import("../modu-server/src/systemSchema.ts");
  const pglite = await PGlite.create({ dataDir: "memory://" });
  await pglite.waitReady;
  const db = {
    query: (sql: string, params?: unknown[]) => pglite.query(sql, params),
    transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      pglite.transaction((tx) =>
        fn({
          query: (sql: string, params?: unknown[]) => tx.query(sql, params),
          transaction: () => {
            throw new Error("不支持嵌套事务");
          },
          close: async () => {},
        }),
      ),
    close: async () => {},
  };

  const first = await migrateSystemSchema(db as never);
  assert.deepEqual(first, SCHEMA_MIGRATIONS.map((item) => item.version), "首次应跑完全部版本");

  // 多语句 DDL 被正确拆分：八张表一个不少（拆错会静默漏建后几张）
  const tables = await pglite.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public'",
  );
  const names = tables.rows.map((row) => row.table_name);
  for (const expected of [
    "modu_sys_meta",
    "modu_sys_user",
    "modu_sys_role",
    "modu_sys_user_role",
    "modu_sys_menu",
    "modu_sys_dict",
    "modu_sys_dict_item",
    "modu_sys_audit",
  ]) {
    assert.ok(names.includes(expected), `缺表 ${expected}（实际：${names.join(",")}）`);
  }

  const second = await migrateSystemSchema(db as never);
  assert.deepEqual(second, [], "重复执行应为空操作");
  assert.equal(await systemSchemaVersion(db as never), LATEST_SCHEMA_VERSION);
  await pglite.close();
});

// ---------------------------------------------------------------- K. 项目种子铺底顺序（shop 案例 G8）

section("K. 项目种子铺底顺序（外键拓扑，不是表名字母序）");

await check("有 models.json 声明外键时：父表排在子表之前（products → inventories）", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadSeedFiles } = await import("../modu-server/src/seedImport.ts");
  const dir = mkdtempSync(join(tmpdir(), "modu-seed-order-"));
  mkdirSync(join(dir, ".modu", "seeds"), { recursive: true });
  // 字母序会给出 inventories 在前——那正是修复前的行为，也是外键会撞的顺序
  writeFileSync(join(dir, ".modu", "seeds", "inventories.json"), "[]");
  writeFileSync(join(dir, ".modu", "seeds", "products.json"), "[]");
  writeFileSync(
    join(dir, ".modu", "models.json"),
    JSON.stringify([
      { version: 1, id: "product", table: "products", title: "商品", columns: [] },
      {
        version: 1,
        id: "inventory",
        table: "inventories",
        title: "库存",
        columns: [],
        relations: [{ column: "sku", references: { model: "product", column: "sku" } }],
      },
    ]),
  );
  assert.deepEqual(
    loadSeedFiles(dir).map((file) => file.table),
    ["products", "inventories"],
    "父表必须排在子表前",
  );
});

await check("没有 models.json 时退回字母序（可复现，不猜）", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadSeedFiles } = await import("../modu-server/src/seedImport.ts");
  const dir = mkdtempSync(join(tmpdir(), "modu-seed-alpha-"));
  mkdirSync(join(dir, ".modu", "seeds"), { recursive: true });
  writeFileSync(join(dir, ".modu", "seeds", "inventories.json"), "[]");
  writeFileSync(join(dir, ".modu", "seeds", "products.json"), "[]");
  assert.deepEqual(
    loadSeedFiles(dir).map((file) => file.table),
    ["inventories", "products"],
    "没有模型声明就没有依赖可排，保持字母序",
  );
});

await check("外键成环：不崩、退回字母序并打印环（不猜谁先）", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadSeedFiles } = await import("../modu-server/src/seedImport.ts");
  const dir = mkdtempSync(join(tmpdir(), "modu-seed-cycle-"));
  mkdirSync(join(dir, ".modu", "seeds"), { recursive: true });
  writeFileSync(join(dir, ".modu", "seeds", "alpha.json"), "[]");
  writeFileSync(join(dir, ".modu", "seeds", "beta.json"), "[]");
  writeFileSync(
    join(dir, ".modu", "models.json"),
    JSON.stringify([
      {
        version: 1,
        id: "alpha",
        table: "alpha",
        title: "A",
        columns: [],
        relations: [{ column: "beta_id", references: { model: "beta", column: "id" } }],
      },
      {
        version: 1,
        id: "beta",
        table: "beta",
        title: "B",
        columns: [],
        relations: [{ column: "alpha_id", references: { model: "alpha", column: "id" } }],
      },
    ]),
  );
  const order = loadSeedFiles(dir).map((file) => file.table);
  assert.deepEqual(order, ["alpha", "beta"], "环内按字母序给出确定结果");
});

// ---------------------------------------------------------------- 汇总

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 系统管理骨架：${passed} 项全部通过`);
} else {
  console.log(`✗ 系统管理骨架：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
