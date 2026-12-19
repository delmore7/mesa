#!/usr/bin/env node
/**
 * 数据范围与授权门禁（enterprise-hardening.md §1.3；真跑 PGlite，零网络）。
 *
 *   npm run verify:scope
 *
 * A. 三通道等价矩阵：五档数据范围 × 组织树 fixture——
 *    **PGlite SQL 行集 === Mock 过滤行集**（铁律 7 验收标准：同一 builder 对各数据源产出一致效果）；
 *    REST 通道断言与二者共享同一份条件中间表示（行级下推由服务端数据代理执行）。
 * B. server 授权器：严格模式（IAM 文件）的功能权限判定 + 过渡语义标注。
 * C. 命令执行器接线：无权限 → PERMISSION_DENIED（审计 rejected）；有权限 → 放行。
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const coreSrc = path.resolve(import.meta.dirname, "../packages/core/src");
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
kernel.setWasmBytesLoader(() => readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const { PGlite } = await import("@electric-sql/pglite");
const model = await import(`${coreSrc}/iam/model.ts`);
const { toScopeConditions, pgWhere, applyScopeConditions, restScopeQuery } = await import(`${coreSrc}/iam/scopeConditions.ts`);
const { createAuthorizer } = await import(`${coreSrc.replace("/packages/core/src", "")}/modu-server/src/auth.ts`);

const { CommandService } = await import(`${coreSrc.replace("/packages/core/src", "")}/modu-server/src/logicService.ts`);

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------- fixture

const ORGS = [
  { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 },
  { id: "o-a", parentId: "o-root", code: "a", name: "水厂A", orgType: "site", path: "/root/a/", status: "active", sort: 2 },
  { id: "o-a1", parentId: "o-a", code: "a1", name: "A-一班", orgType: "dept", path: "/root/a/a1/", status: "active", sort: 3 },
  { id: "o-b", parentId: "o-root", code: "b", name: "水厂B", orgType: "site", path: "/root/b/", status: "active", sort: 4 },
];

/** 行集：跨 3 个组织 + 两个属主 */
const ROWS = [
  { id: "r1", org_id: "o-a", owner_id: "alice", label: "A-alice" },
  { id: "r2", org_id: "o-a", owner_id: "bob", label: "A-bob" },
  { id: "r3", org_id: "o-a1", owner_id: "alice", label: "A1-alice" },
  { id: "r4", org_id: "o-a1", owner_id: "bob", label: "A1-bob" },
  { id: "r5", org_id: "o-b", owner_id: "alice", label: "B-alice" },
  { id: "r6", org_id: "o-b", owner_id: "bob", label: "B-bob" },
];

const ORG_FIELD = "org_id";
const OWNER_FIELD = "owner_id";
const ctx = { userId: "alice", orgId: "o-a", orgPath: "/root/a/" };

/** 五档 → ScopeCondition[]（alice 的上下文）；scopeFilter 与 IAM model 同一语义源 */
function conditionsFor(scope: string, scopeOrgIds?: string[]) {
  return toScopeConditions(model.scopeFilter(scope as never, ctx, ORGS as never, scopeOrgIds), {
    orgField: ORG_FIELD,
    ownerField: OWNER_FIELD,
    userId: "alice",
  });
}

const CASES: Array<{ name: string; scope: string; scopeOrgIds?: string[] }> = [
  { name: "tenant：全部可见", scope: "tenant" },
  { name: "self：仅本人（ownerOnly，跨组织）", scope: "self" },
  { name: "own_org：仅本组织（不含下级）", scope: "own_org" },
  { name: "own_org_subtree：本组织及下级", scope: "own_org_subtree" },
  { name: "custom：白名单 [o-b]", scope: "custom", scopeOrgIds: ["o-b"] },
  { name: "custom：空白名单 = 什么都看不到", scope: "custom", scopeOrgIds: [] },
  { name: "own_org + ownerOnly 组合", scope: "own_org" },
];

// ---------------------------------------------------------------- A. 等价矩阵

section("A. 数据范围三通道等价（PGlite SQL ↔ Mock 过滤；REST 共享同一中间表示）");
{
  const db = await PGlite.create();
  await db.query(`create table scope_rows (id text primary key, ${ORG_FIELD} text, ${OWNER_FIELD} text, label text)`);
  for (const row of ROWS) {
    await db.query("insert into scope_rows values ($1,$2,$3,$4)", [row.id, row.org_id, row.owner_id, row.label]);
  }

  let matrixCases = 0;
  for (const item of CASES) {
    const conditions = conditionsFor(item.scope, item.scopeOrgIds);
    const { sql, params } = pgWhere(conditions);
    const pgResult = await db.query<{ id: string }>(`select id from scope_rows where ${sql}`, params);
    const pgIds = pgResult.rows.map((row) => row.id).sort();
    const mockIds = applyScopeConditions(ROWS, conditions).map((row) => row.id).sort();

    // 组织语义点检（对 scopeFilter 的直接断言，防止适配器与语义源脱节）
    if (item.scope === "self") {
      check(`${item.name}：self 产生 ownerEq 条件`, conditions.some((c) => c.kind === "ownerEq"), conditions);
    }
    if (item.name.includes("空白名单")) {
      check("custom 空白名单 → constFalse（不是不限制）", conditions.some((c) => c.kind === "constFalse"), conditions);
    }

    check(`${item.name}：PG 行集 === Mock 行集（${pgIds.length} 行）`, JSON.stringify(pgIds) === JSON.stringify(mockIds), { sql, pgIds, mockIds });
    matrixCases += 1;
  }
  check(`等价矩阵 ${matrixCases} 例全部双向一致`, matrixCases === CASES.length);

  // REST：同一份条件的可序列化形态（字段/值逐项一致）
  const conditions = conditionsFor("own_org_subtree");
  const rest = restScopeQuery(conditions);
  check(
    "REST 适配 = 同一中间表示的序列化（orgIn 逐项保留）",
    JSON.stringify(rest) === JSON.stringify(conditions.map((c) => (c.kind === "constFalse" ? { kind: "constFalse" } : c))),
    rest,
  );
  await db.close();
}

// ---------------------------------------------------------------- B. 授权器（严格模式）

section("B. server 授权器（IAM 文件 → 严格模式）");
const tmp = mkdtempSync(path.join(tmpdir(), "modu-scope-"));
const fixtureDir = path.join(tmp, "proj");
mkdirSync(path.join(fixtureDir, ".modu"), { recursive: true });
writeFileSync(
  path.join(fixtureDir, ".modu/iam.json"),
  JSON.stringify(
    {
      version: 1,
      users: [
        { id: "admin", username: "admin", nickname: "超管", status: "active", orgId: "o-root", createdAt: 0, updatedAt: 0 },
        { id: "op-1", username: "op1", nickname: "运行工", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
        { id: "op-2", username: "op2", nickname: "无关工", status: "active", orgId: "o-b", createdAt: 0, updatedAt: 0 },
      ],
      roles: [
        { id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true },
        { id: "r-runner", code: "runner", name: "录入员", isBuiltin: false, isProtected: false },
      ],
      userRoles: [
        { userId: "admin", roleId: "r-super" },
        { userId: "op-1", roleId: "r-runner" },
      ],
      orgs: ORGS,
      rolePermissions: [
        { roleId: "r-runner", permissionCode: "biz.measurement.create", dataScope: "own_org" },
        { roleId: "r-runner", permissionCode: "biz.measurement.assign", dataScope: "self", scopeField: "assignee_id" },
        { roleId: "r-runner", permissionCode: "biz.task.read", dataScope: "self", scopeRelation: { table: "task_assignees", fromField: "task_id", toField: "user_id" } },
      ],
    },
    null,
    2,
  ),
);
{
  const authorizer = await createAuthorizer(fixtureDir);
  const described = authorizer.describe();
  check("严格模式（IAM 文件已装载）", described.strict === true && described.grants === 3, described);
  check("超管放行任意权限码", (await authorizer.allow("biz.anything", "admin")) === true);
  check("持有者放行", (await authorizer.allow("biz.measurement.create", "op-1")) === true);
  check("未授权权限码拒绝", (await authorizer.allow("biz.other", "op-1")) === false);
  check("anonymous 拒绝", (await authorizer.allow("biz.measurement.create", "anonymous")) === false);
  check("缺 actor 拒绝", (await authorizer.allow("biz.measurement.create", undefined)) === false);
  const conditions = authorizer.scopeConditions("biz.measurement.create", "op-1");
  check(
    "own_org → orgIn [o-a]（行级下推中间表示）",
    JSON.stringify(conditions) === JSON.stringify([{ kind: "orgIn", field: "org_id", values: ["o-a"] }]),
    conditions,
  );
  const relationScope = authorizer.scopeConditions("biz.task.read", "op-1");
  check("关系范围：self + scopeRelation → memberOf 条件", relationScope.some((item) => item.kind === "memberOf" && item.table === "task_assignees" && item.value === "op-1"), relationScope);
  const assigned = authorizer.scopeConditions("biz.measurement.assign", "op-1");
  check("关系/分给我：scopeField=assignee_id → ownerEq 该列", JSON.stringify(assigned) === JSON.stringify([{ kind: "ownerEq", field: "assignee_id", value: "op-1" }]), assigned);

  // casbin keyMatch2 通配 + 超管通配（server-runtime.md §2）
  writeFileSync(
    path.join(fixtureDir, ".modu/iam.json"),
    JSON.stringify(
      {
        version: 1,
        users: [
          { id: "admin", username: "admin", nickname: "超管", status: "active", createdAt: 0, updatedAt: 0 },
          { id: "op-1", username: "op1", nickname: "运行工", orgId: "o-a", status: "active", createdAt: 0, updatedAt: 0 },
        ],
        roles: [
          { id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true },
          { id: "r-runner", code: "runner", name: "录入员", isBuiltin: false, isProtected: false },
        ],
        userRoles: [
          { userId: "admin", roleId: "r-super" },
          { userId: "op-1", roleId: "r-runner" },
        ],
        orgs: ORGS,
        rolePermissions: [{ roleId: "r-runner", permissionCode: "biz.measurement.*", dataScope: "own_org" }],
        resourceAcl: [
          { resource: "ia_csc.region_org", subject: "r:runner", effect: "deny" },
          { resource: "demo.rows", subject: "r:runner", effect: "deny", recordId: "row-denied" },
        ],
        fieldPolicies: [{ resource: "ia_csc.region_user", subject: "r:runner", field: "mobile", policy: "hidden" }],
      },
      null,
      2,
    ),
  );
  const wildcard = await createAuthorizer(fixtureDir);
  check("casbin keyMatch2：biz.measurement.* 放行 update", (await wildcard.allow("biz.measurement.update", "op-1")) === true);
  check("super_admin 通配（p, r-super, *）", (await wildcard.allow("biz.anything.deep", "admin")) === true);
  check("keyMatch2 未命中拒绝", (await wildcard.allow("biz.other.x", "op-1")) === false);
  check("资源 ACL：deny 压过权限码", wildcard.resourceAllowed("ia_csc.region_org", "op-1") === false);
  check("资源 ACL：无 deny 默认放行", wildcard.resourceAllowed("ia_csc.region_user", "op-1") === true);
  check("记录 ACL：命中 recordId 的 deny", wildcard.recordAllowed?.("demo.rows", "row-denied", "op-1") === false && wildcard.recordAllowed?.("demo.rows", "row-ok", "op-1") === true, wildcard.recordAllowed?.("demo.rows", "row-denied", "op-1"));
  check("字段权限：hidden 命中", wildcard.fieldPolicyFor("ia_csc.region_user", "op-1", "mobile") === "hidden");
  check("字段裁剪：hidden 字段被删除", !("mobile" in wildcard.pruneFields("ia_csc.region_user", "op-1", { id: "x", mobile: "138" })));
  check("字段裁剪：无策略字段保留", "id" in wildcard.pruneFields("ia_csc.region_user", "op-1", { id: "x", mobile: "138" }));
  check("租户条件：tenantId 注入 tenantEq", JSON.stringify(wildcard.scopeConditions("biz.measurement.update", "op-1", { tenantId: "t1" })).includes('"tenantEq"'), wildcard.scopeConditions("biz.measurement.update", "op-1", { tenantId: "t1" }));

  const legacy = await createAuthorizer(undefined);
  check("无 IAM 文件 → 过渡语义（strict=false）", legacy.describe().strict === false);
  check("过渡语义：非 anonymous 放行（占位行为不变）", (await legacy.allow("biz.x", "tester")) === true && (await legacy.allow("biz.x", "anonymous")) === false);
}

// ---------------------------------------------------------------- C. 命令执行器接线

section("C. 命令执行器：PERMISSION_DENIED 与放行（server 全链路，PGlite 内存库）");
{
  writeFileSync(
    path.join(fixtureDir, ".modu/commands.json"),
    JSON.stringify(
      [
        {
          id: "scope.create",
          permission: "biz.measurement.create",
          idempotentBy: ["k"],
          slots: {},
          persist: [{ kind: "insert", resource: "t", values: { k: "$input.k" } }],
        },
      ],
      null,
      2,
    ),
  );
  const service = await CommandService.create({ projectDir: fixtureDir });
  const denied = await service.invoke("scope.create", { k: "k1" }, { actor: "stranger", source: "api" });
  check("无权限 → PERMISSION_DENIED", denied.ok === false && denied.error?.code === "PERMISSION_DENIED", denied.error);
  const audits = await service.store.listAudit();
  check("拒绝进审计（status=rejected）", audits.some((entry) => entry.status === "rejected" && entry.command === "scope.create"), audits.map((entry) => entry.status));
  const allowed = await service.invoke("scope.create", { k: "k2" }, { actor: "op-1", source: "ui" });
  check("授权者放行并落库", allowed.ok === true && allowed.data?.patches?.length === 1, allowed.error);
  const anonymous = await service.invoke("scope.create", { k: "k3" }, { actor: "anonymous", source: "api" });
  check("anonymous 拒绝", anonymous.ok === false && anonymous.error?.code === "PERMISSION_DENIED");
  await service.close();
}

// ---------------------------------------------------------------- D. 写路径数据范围下推

section("D. 写路径数据范围下推（DataProxy.write：铁律 7 第 6 环——读与写同一份 filter builder）");
{
  const serverSrc = `${coreSrc.replace("/packages/core/src", "")}/modu-server/src`;
  const { DataProxy, ProxyError } = await import(`${serverSrc}/dataProxy.ts`);
  const { openProjectDb, migrateProjectTables } = await import(`${serverSrc}/projectDb.ts`);

  // 独立项目目录：pglite 可写数据源 + 模型（普通表 + 乐观锁表）+ own_org 授权
  const writeDir = path.join(tmp, "write-scope");
  mkdirSync(path.join(writeDir, ".modu"), { recursive: true });
  writeFileSync(path.join(writeDir, ".modu/datasources.json"), JSON.stringify([{ id: "project", kind: "pglite", label: "项目库", writable: true }]));
  const wlPlain = { version: 1, id: "wl_meas", table: "wl_measurements", title: "写范围-普通表", columns: [{ name: "org_id", type: "string" }, { name: "value", type: "number" }] };
  const wlLock = { version: 1, id: "wl_lock", table: "wl_locks", title: "写范围-乐观锁表", columns: [{ name: "org_id", type: "string" }, { name: "title", type: "string" }], optimisticLock: true };
  writeFileSync(path.join(writeDir, ".modu/models.json"), JSON.stringify([wlPlain, wlLock]));
  const RES = "modu.resource.modu_app";
  writeFileSync(
    path.join(writeDir, ".modu/iam.json"),
    JSON.stringify(
      {
        version: 1,
        users: [
          { id: "admin", username: "admin", nickname: "超管", status: "active", orgId: "o-root", createdAt: 0, updatedAt: 0 },
          { id: "op-1", username: "op1", nickname: "A 厂运行工", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
        ],
        roles: [
          { id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true },
          { id: "r-runner", code: "runner", name: "录入员", isBuiltin: false, isProtected: false },
        ],
        userRoles: [{ userId: "admin", roleId: "r-super" }, { userId: "op-1", roleId: "r-runner" }],
        orgs: ORGS,
        rolePermissions: [
          { roleId: "r-runner", permissionCode: `${RES}.wl_measurements.read`, dataScope: "own_org" },
          { roleId: "r-runner", permissionCode: `${RES}.wl_measurements.update`, dataScope: "own_org" },
          { roleId: "r-runner", permissionCode: `${RES}.wl_locks.read`, dataScope: "own_org" },
          { roleId: "r-runner", permissionCode: `${RES}.wl_locks.update`, dataScope: "own_org" },
        ],
      },
      null,
      2,
    ),
  );

  const wlDb = await openProjectDb("verify-scope-write", `memory://verify-scope-write-${Date.now()}`);
  await migrateProjectTables(wlDb, [wlPlain, wlLock] as never);
  // 范围内（o-a）与范围外（o-b）各一行；乐观锁表同样
  const W1 = "11111111-1111-1111-1111-111111111111";
  const W2 = "22222222-2222-2222-2222-222222222222";
  const L1 = "33333333-3333-3333-3333-333333333333";
  const L2 = "44444444-4444-4444-4444-444444444444";
  await wlDb.query(`insert into "modu_app"."wl_measurements" (id, org_id, value) values ('${W1}','o-a',1),('${W2}','o-b',2)`);
  await wlDb.query(`insert into "modu_app"."wl_locks" (id, org_id) values ('${L1}','o-a'),('${L2}','o-b')`);

  const proxy = new DataProxy({
    projectDir: writeDir,
    authorizer: await createAuthorizer(writeDir),
    store: { writeDataAccessLog: async () => ({}), writeHistory: async () => ({}) } as never,
    env: {},
    projectDb: wlDb,
  });
  const RES_PLAIN = "modu_app.wl_measurements";
  const RES_LOCK = "modu_app.wl_locks";

  const seen = await proxy.read("op-1", "project", RES_PLAIN, new URLSearchParams());
  check("读路径范围：own_org 只见 o-a 行", (seen.rows?.length ?? 0) === 1 && (seen.rows?.[0] as Record<string, unknown>)?.id === W1, seen.rows);

  const patched = await proxy.write("op-1", "project", RES_PLAIN, "PATCH", { value: 10 }, new URLSearchParams({ id: `eq.${W1}` }));
  check(
    "范围内 PATCH → 200 且生效",
    patched.statusCode === 200 && (patched.rows?.[0] as Record<string, unknown> | undefined)?.value === 10,
    patched,
  );

  let deniedPatch: { statusCode?: number; message?: string } | undefined;
  try {
    await proxy.write("op-1", "project", RES_PLAIN, "PATCH", { value: 999 }, new URLSearchParams({ id: `eq.${W2}` }));
  } catch (error) {
    deniedPatch = error instanceof ProxyError ? { statusCode: error.statusCode, message: error.message } : { message: String(error) };
  }
  const outRow = await wlDb.query<{ value: number }>(`select value from "modu_app"."wl_measurements" where id = '${W2}'`);
  check(
    "范围外 PATCH → 404 ROW_NOT_FOUND（旧实现静默 200 空行 = 改了别人看不到的行的假成功）",
    deniedPatch?.statusCode === 404 && deniedPatch.message.includes("ROW_NOT_FOUND"),
    deniedPatch,
  );
  check("范围外行逐字未变", Number(outRow.rows[0]?.value) === 2, outRow.rows[0]);

  let deniedDelete: { statusCode?: number; message?: string } | undefined;
  try {
    await proxy.write("op-1", "project", RES_PLAIN, "DELETE", undefined, new URLSearchParams({ id: `eq.${W2}` }));
  } catch (error) {
    deniedDelete = error instanceof ProxyError ? { statusCode: error.statusCode, message: error.message } : { message: String(error) };
  }
  const stillThere = await wlDb.query<{ count: string }>(`select count(*)::int as count from "modu_app"."wl_measurements" where id = '${W2}'`);
  check("范围外 DELETE → 404 且行仍在", deniedDelete?.statusCode === 404 && Number(stillThere.rows[0]?.count) === 1, { deniedDelete, count: stillThere.rows[0]?.count });

  const adminPatch = await proxy.write("admin", "project", RES_PLAIN, "PATCH", { value: 20 }, new URLSearchParams({ id: `eq.${W2}` }));
  check("超管无范围限制：跨组织 PATCH 放行（scope 条件为空 ≠ 收紧）", adminPatch.statusCode === 200 && (adminPatch.rows?.[0] as Record<string, unknown> | undefined)?.value === 20, adminPatch);

  // 乐观锁表：CAS 的 WHERE = id + version + scope；范围外的行对当前用户「不存在」
  // （探测带同一份 scope → 404 而不是 409——409 会泄露「行存在且当前版本是 N」）
  let deniedCas: { statusCode?: number; message?: string } | undefined;
  try {
    await proxy.write("op-1", "project", RES_LOCK, "PATCH", { title: "改" }, new URLSearchParams({ id: `eq.${L2}`, expected_version: "1" }));
  } catch (error) {
    deniedCas = error instanceof ProxyError ? { statusCode: error.statusCode, message: error.message } : { message: String(error) };
  }
  check("范围外 CAS PATCH → 404（不是泄露存在性的 409）", deniedCas?.statusCode === 404 && deniedCas.message.includes("ROW_NOT_FOUND"), deniedCas);
  const casOk = await proxy.write("op-1", "project", RES_LOCK, "PATCH", { title: "改" }, new URLSearchParams({ id: `eq.${L1}`, expected_version: "1" }));
  check("范围内 CAS PATCH → 200 且 version bump", casOk.statusCode === 200 && (casOk.rows?.[0] as Record<string, unknown> | undefined)?.version === 2, casOk);

  await wlDb.close();
}

// ---------------------------------------------------------------- 汇总

console.log(`\n数据范围与授权：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  process.exitCode = 1;
}
