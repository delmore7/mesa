#!/usr/bin/env node
/**
 * embed（关系读的服务端解析）门禁（docs/requirements/relations-aggregation-forms-roadmap.md §4；任务 D）。
 *
 *   npm run verify:embed
 *
 * 本门禁的主角不是「能不能带出关联字段」，而是**带出关联字段会不会绕过授权**。
 * embed 把第二条取数请求藏在第一条请求里，于是天然是两条越权通道：
 *   ① 字段权限旁路：actor 没有 department 的 read 权限码，却借主表拿到了 dept.name；
 *   ② 数据范围旁路：actor 对 department 只有 own_org 范围，范围外的行却跟着主表回来了
 *      （`scopeConditions.ts` 的 orgIn / constFalse 条件在 embed 侧被丢掉 = 「不过滤」）。
 * 所以这两条断言先写、先跑红（TDD），实现必须让它们变绿。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const coreSrc = `${root}/packages/core/src`;
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
const fs = await import("node:fs");
kernel.setWasmBytesLoader(() => fs.readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const { CommandService } = await import(`${root}/modu-server/src/logicService.ts`);
await (await import(`${coreSrc}/mbel/bridge.ts`)).ensureMbel();

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------- fixture 项目

const tmp = mkdtempSync(path.join(tmpdir(), "modu-embed-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });

const DEPT_PLAT = "11111111-1111-1111-1111-111111111111"; // org o-a「平台部」
const DEPT_GROW = "22222222-2222-2222-2222-222222222222"; // org o-b「增长部」
const DEPT_GHOST = "33333333-3333-3333-3333-333333333333"; // 不存在（悬空引用）

const MODELS = [
  {
    version: 1,
    id: "employee",
    table: "employee",
    title: "员工",
    columns: [
      { name: "name", type: "string", required: true },
      { name: "dept_id", type: "uuid" },
      // 两条指向同一目标模型的外键列：专门用来证明「一个关系名命中多条列」会被拒而不是猜
      { name: "office_id", type: "uuid" },
      { name: "office_backup_id", type: "uuid" },
      { name: "org_id", type: "string" },
      // 计算列：读时由 MBEL 按行算，迁移不建物理列
      { name: "display", type: "string", computed: { expr: "row.name" } },
    ],
    relations: [
      { column: "dept_id", references: { model: "department", column: "id" } },
      { column: "office_id", references: { model: "office", column: "id" } },
      { column: "office_backup_id", references: { model: "office", column: "id" } },
    ],
    manyToMany: [{ name: "tags", through: "employee_tag", fromColumn: "id", toModel: "tag", toColumn: "id" }],
  },
  {
    version: 1,
    id: "office",
    table: "office",
    title: "办公点",
    columns: [
      { name: "name", type: "string", required: true },
      { name: "org_id", type: "string" },
    ],
  },
  {
    version: 1,
    id: "department",
    table: "department",
    title: "部门",
    columns: [
      { name: "name", type: "string", required: true },
      { name: "org_id", type: "string" },
    ],
  },
  {
    version: 1,
    id: "soft_note",
    table: "soft_note",
    title: "软删记录",
    softDelete: true,
    columns: [{ name: "title", type: "string", required: true }],
  },
  {
    version: 1,
    id: "tag",
    table: "tag",
    title: "标签",
    columns: [{ name: "name", type: "string", required: true }],
  },
];
writeFileSync(path.join(projectDir, ".modu/models.json"), JSON.stringify(MODELS, null, 2));

const IAM = {
  version: 1,
  users: [
    { id: "u-emp-only", username: "emponly", nickname: "只看员工", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
    { id: "u-dept-scope", username: "deptscope", nickname: "部门限本组织", status: "active", orgId: "o-b", createdAt: 0, updatedAt: 0 },
    { id: "u-no-org", username: "noorg", nickname: "无组织归属", status: "active", createdAt: 0, updatedAt: 0 },
    { id: "u-full", username: "full", nickname: "全可见", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
    { id: "u-emp-scope", username: "empscope", nickname: "员工限本组织", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
    { id: "u-blind-key", username: "blindkey", nickname: "看得见部门看不见钥匙", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
    { id: "u-blind-col", username: "blindcol", nickname: "部门隐藏普通列", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
  ],
  roles: [
    { id: "r-emp-only", code: "emp_only", name: "仅员工", isBuiltin: false, isProtected: false },
    { id: "r-dept-scope", code: "dept_scope", name: "部门限本组织", isBuiltin: false, isProtected: false },
    { id: "r-no-org", code: "no_org", name: "无组织", isBuiltin: false, isProtected: false },
    { id: "r-full", code: "full", name: "全可见", isBuiltin: false, isProtected: false },
    { id: "r-emp-scope", code: "emp_scope", name: "员工限本组织", isBuiltin: false, isProtected: false },
    { id: "r-blind-key", code: "blind_key", name: "隐藏连接键", isBuiltin: false, isProtected: false },
    { id: "r-blind-col", code: "blind_col", name: "隐藏普通列", isBuiltin: false, isProtected: false },
  ],
  userRoles: [
    { userId: "u-emp-only", roleId: "r-emp-only" },
    { userId: "u-dept-scope", roleId: "r-dept-scope" },
    { userId: "u-no-org", roleId: "r-no-org" },
    { userId: "u-full", roleId: "r-full" },
    { userId: "u-emp-scope", roleId: "r-emp-scope" },
    { userId: "u-blind-key", roleId: "r-blind-key" },
    { userId: "u-blind-col", roleId: "r-blind-col" },
  ],
  orgs: [
    { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 },
    { id: "o-a", parentId: "o-root", code: "a", name: "组织A", orgType: "company", path: "/root/a/", status: "active", sort: 2 },
    { id: "o-b", parentId: "o-root", code: "b", name: "组织B", orgType: "company", path: "/root/b/", status: "active", sort: 3 },
  ],
  // 连接键（目标主键）被字段策略隐藏的人：embed 必须判「没权限」，不能判「目标行不存在」
  fieldPolicies: [
    { resource: "modu_app.department", subject: "r:blind_key", field: "id", policy: "hidden" },
    // 第二条打在**普通列**上：用来证明 `department(*)` 给的是「全部可见列」而不是「全部列」
    { resource: "modu_app.department", subject: "r:blind_col", field: "org_id", policy: "hidden" },
  ],
  rolePermissions: [
    // 主表人人可读（tenant 档且未设租户 = 不设限），差别全在 department 这一侧
    { roleId: "r-emp-only", permissionCode: "modu.resource.modu_app.employee.read", dataScope: "tenant" },
    { roleId: "r-dept-scope", permissionCode: "modu.resource.modu_app.employee.read", dataScope: "tenant" },
    { roleId: "r-dept-scope", permissionCode: "modu.resource.modu_app.department.read", dataScope: "own_org" },
    { roleId: "r-no-org", permissionCode: "modu.resource.modu_app.employee.read", dataScope: "tenant" },
    { roleId: "r-no-org", permissionCode: "modu.resource.modu_app.department.read", dataScope: "own_org" },
    { roleId: "r-full", permissionCode: "modu.resource.modu_app.employee.read", dataScope: "tenant" },
    { roleId: "r-full", permissionCode: "modu.resource.modu_app.department.read", dataScope: "tenant" },
    { roleId: "r-full", permissionCode: "modu.resource.modu_app.tag.read", dataScope: "tenant" },
    { roleId: "r-full", permissionCode: "modu.resource.modu_app.soft_note.read", dataScope: "tenant" },
    { roleId: "r-full", permissionCode: "modu.resource.modu_app.soft_note.update", dataScope: "tenant" },
    // 主表自己的 own_org 档：orgIn 条件必须真的下推（历史上它被算子表丢掉 = 不过滤）
    { roleId: "r-emp-scope", permissionCode: "modu.resource.modu_app.employee.read", dataScope: "own_org" },
    { roleId: "r-blind-key", permissionCode: "modu.resource.modu_app.employee.read", dataScope: "tenant" },
    { roleId: "r-blind-key", permissionCode: "modu.resource.modu_app.department.read", dataScope: "tenant" },
    { roleId: "r-blind-col", permissionCode: "modu.resource.modu_app.employee.read", dataScope: "tenant" },
    { roleId: "r-blind-col", permissionCode: "modu.resource.modu_app.department.read", dataScope: "tenant" },
  ],
};
writeFileSync(path.join(projectDir, ".modu/iam.json"), JSON.stringify(IAM, null, 2));

writeFileSync(path.join(projectDir, ".modu/datasources.json"), JSON.stringify([{ id: "proj", kind: "pglite", label: "项目库", writable: true }]));

writeFileSync(path.join(projectDir, ".modu/commands.json"), JSON.stringify([
  { id: "soft.mark", permission: null, idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.department", values: { name: "auto-hit", org_id: "o-a" } }] },
]));
writeFileSync(path.join(projectDir, ".modu/automations.json"), JSON.stringify([
  { version: 1, id: "auto.soft", trigger: { type: "record", event: "created", resource: "modu_app.soft_note" }, command: "soft.mark", input: { k: "soft-hit" } },
]));

const service = await CommandService.create({ projectDir, jwtSecret: "embed-test-secret", env: { ...process.env } });

{
  const db = service.projectDb;
  if (!db) throw new Error("项目库未打开（models.json 没生效），embed 门禁无法验收");
  await db.query(`insert into modu_app.department (id, name, org_id) values
    ('${DEPT_PLAT}', '平台部', 'o-a'),
    ('${DEPT_GROW}', '增长部', 'o-b')`);
  await db.query(`insert into modu_app.employee (name, dept_id, org_id) values
    ('张三', '${DEPT_PLAT}', 'o-a'),
    ('李四', '${DEPT_GROW}', 'o-b'),
    ('王五', null, 'o-a')`);

  // N:M 夹具：标签 + 连接表（关系由 employee.manyToMany 声明，迁移已建 employee_tag）
  await db.query(`insert into modu_app.tag (id, name) values ('44444444-4444-4444-4444-444444444444', '重点')`);
  await db.query(`insert into modu_app.employee_tag (from_key, to_key) select id, '44444444-4444-4444-4444-444444444444'::uuid from modu_app.employee where name = '张三'`);

  /*
   * relations 不只是元数据：迁移引擎按它建**真外键**（employee_dept_id_fkey）。
   * 所以「引用悬空」在写入层就被拒，embed 侧的 __fk_missing 只可能来自连接键被裁剪
   * 或引用非唯一列——这条断言把它钉住，防止后来人把 __fk_missing 当成常态。
   */
  let fkGuard = null;
  try {
    await db.query(`insert into modu_app.employee (name, dept_id, org_id) values ('赵六', '${DEPT_GHOST}', 'o-b')`);
  } catch (error) {
    fkGuard = (error?.message ?? String(error)).includes("employee_dept_id_fkey") || String(error?.code) === "23503" ? "rejected" : String(error);
  }
  check("⓪外键由 relations 落成真实约束：悬空引用写不进去（23503）", fkGuard === "rejected", fkGuard);
}

const EMBED_SELECT = "name,dept_id,department(name)";

// ---------------------------------------------------------------- 0b. 软删除/恢复

section("0b. 软删除/恢复");
{
  const note = await service.proxy.write("u-full", "proj", "modu_app.soft_note", "POST", { title: "可删" }, new URLSearchParams());
  const id = String(note.rows?.[0]?.id ?? "");
  check("软删模型可写", Boolean(id), note);
  const autoHit = await service.projectDb.query("select name from modu_app.department where name = 'auto-hit'");
  check("数据代理写 → record automation 调命令", autoHit.rows.length === 1, autoHit.rows);
  const beforeDelete = await service.proxy.read("u-full", "proj", "modu_app.soft_note", new URLSearchParams());
  check("软删模型默认读可见", (beforeDelete.rows ?? []).some((row) => row.id === id), beforeDelete.rows);
  await service.proxy.write("u-full", "proj", "modu_app.soft_note", "DELETE", undefined, new URLSearchParams({ id }));
  const afterDelete = await service.proxy.read("u-full", "proj", "modu_app.soft_note", new URLSearchParams());
  check("软删后默认读不返回", !(afterDelete.rows ?? []).some((row) => row.id === id), afterDelete.rows);
  await service.proxy.write("u-full", "proj", "modu_app.soft_note", "PATCH", undefined, new URLSearchParams({ id, restore: "1" }));
  const afterRestore = await service.proxy.read("u-full", "proj", "modu_app.soft_note", new URLSearchParams());
  check("restore=1 后重新可见", (afterRestore.rows ?? []).some((row) => row.id === id), afterRestore.rows);
}

// ---------------------------------------------------------------- 1. 两条安全断言

section("1. embed 的两条越权通道（先跑红）");

/*
 * 断言①：字段权限旁路。
 * u-emp-only 只有 employee 的 read 权限码，没有 department 的。embed 必须**替主表行使
 * 目标资源的授权**——拿不到就明说拿不到，而不是悄悄把 dept.name 塞进主表行里。
 */
{
  let leaked = null;
  let rows = null;
  try {
    const result = await service.proxy.read("u-emp-only", "proj", "modu_app.employee", new URLSearchParams({ select: EMBED_SELECT }));
    rows = result.rows ?? null;
    const serialized = JSON.stringify(rows);
    leaked = serialized.includes("平台部") || serialized.includes("增长部") ? serialized : null;
  } catch (error) {
    rows = { threw: error instanceof Error ? error.message : String(error) };
  }
  const linked = (rows ?? []).filter((row) => row.dept_id !== null && row.dept_id !== undefined);
  const unlinked = (rows ?? []).filter((row) => row.dept_id === null || row.dept_id === undefined);
  const deniedMarked =
    linked.length === 2 &&
    linked.every((row) => row.department === null && Array.isArray(row.__permission_denied) && row.__permission_denied.includes("department")) &&
    // 「没关联」不能顺手标成权限拒绝——它是第三种状态，页面要能分清「无」与「不给」
    unlinked.every((row) => row.department === null && row.__permission_denied === undefined);
  check(
    "①字段权限旁路：无 department.read 时 embed 拿不到部门名，且显式标记权限拒绝",
    leaked === null && deniedMarked,
    { leaked, rows },
  );
}

/*
 * 断言②：数据范围旁路。
 * u-dept-scope 对 department 只有 own_org(o-b)：李四的部门必须解析出来，张三的部门必须
 * 是 null + __scope_denied（「问了但不在范围」，与「没问」「fk 为空」是不同状态，不能折叠）。
 * u-no-org 的 own_org 在 scopeFilter 里是 orgIds=[] → **constFalse**：一行部门都不许回来。
 */
{
  let scoped = null;
  let constFalse = null;
  try {
    const byScope = await service.proxy.read("u-dept-scope", "proj", "modu_app.employee", new URLSearchParams({ select: EMBED_SELECT }));
    const byConstFalse = await service.proxy.read("u-no-org", "proj", "modu_app.employee", new URLSearchParams({ select: EMBED_SELECT }));
    scoped = byScope.rows ?? null;
    constFalse = byConstFalse.rows ?? null;
  } catch (error) {
    scoped = { threw: error instanceof Error ? error.message : String(error) };
  }
  const byName = new Map((Array.isArray(scoped) ? scoped : []).map((row) => [row.name, row]));
  const zhang = byName.get("张三");
  const li = byName.get("李四");
  const scopeOk =
    zhang !== undefined && zhang.department === null && Array.isArray(zhang.__scope_denied) && zhang.__scope_denied.includes("department") &&
    li !== undefined && li.department !== null && li.department?.name === "增长部" && !(li.__scope_denied ?? []).includes("department");
  const constFalseOk =
    Array.isArray(constFalse) && constFalse.length === 3 && !JSON.stringify(constFalse).includes("平台部") && !JSON.stringify(constFalse).includes("增长部");
  check("②数据范围旁路：范围外一行 null+__scope_denied，constFalse 不等于不过滤", scopeOk && constFalseOk, {
    zhang,
    li,
    constFalse,
    scoped: Array.isArray(scoped) ? undefined : scoped,
  });
}

// ---------------------------------------------------------------- 2. 正路与三态

section("2. 正路：解析出来、只回请求的列、三种「拿不到」不折叠");

async function readEmbed(actor, select, extra = {}) {
  try {
    const result = await service.proxy.read(actor, "proj", "modu_app.employee", new URLSearchParams({ select, ...extra }));
    return { rows: result.rows ?? null, statusCode: result.statusCode, error: null };
  } catch (error) {
    return { rows: null, statusCode: error?.statusCode ?? null, error: error?.message ?? String(error) };
  }
}

{
  const full = await readEmbed("u-full", "name,department(name)");
  const blind = await readEmbed("u-blind-key", "name,department(name)");
  const byName = new Map((full.rows ?? []).map((row) => [row.name, row]));
  const blindByName = new Map((blind.rows ?? []).map((row) => [row.name, row]));
  const zhang = byName.get("张三");
  const wang = byName.get("王五");
  const zhangBlind = blindByName.get("张三");
  check("③正路：授权范围内两个部门都解析出来，且只带请求的列", zhang?.department?.name === "平台部" && !("id" in (zhang.department ?? {})) && !("dept_id" in (zhang ?? {})), { zhang, full: full.error });
  check("④外键列没被请求就不回传（页面读什么 = 声明要什么）", (full.rows ?? []).every((row) => !("dept_id" in row)), (full.rows ?? [])[0]);
  check("⑤三态：未关联（外键为空）= null 且不带任何拒绝标记", wang?.department === null && wang.__scope_denied === undefined && wang.__permission_denied === undefined && wang.__fk_missing === undefined, wang);
  /*
   * 连接键（目标主键 id）被字段策略隐藏时，行**查得到但拼不上**。
   * 这时候标 __fk_missing（目标不存在）是撒谎——真相是没权限用这把钥匙。
   */
  check("⑥三态：连接键被裁剪 → 标 __permission_denied，绝不标成「目标行不存在」", zhangBlind?.department === null && (zhangBlind.__permission_denied ?? []).includes("department") && zhangBlind.__fk_missing === undefined, zhangBlind);
}

// ---------------------------------------------------------------- 2b. 关系(*) 的投影语义

/*
 * `department(*)` 的语义是「该关系的**全部可见**列」，不是「没列」。
 * 历史上解析把 `*` 归一成 `columns: undefined`，取数时又只补主键，出口再把没显式请求的
 * 主键删掉——三步各自合理，连起来是每次 `rel(*)` 都回一个空对象（roadmap §9.7 P1-2）。
 * 这组断言钉三件事：回全列、全列=目标资源自己的可见列集合（不是绕过字段策略）、混写不静默丢。
 */
section("2b. `关系(*)`：全部可见列，不是空对象");

async function readDepartmentPlain(actor) {
  const result = await service.proxy.read(actor, "proj", "modu_app.department", new URLSearchParams());
  return result.rows ?? [];
}

{
  const star = await readEmbed("u-full", "name,department(*)");
  const byName = new Map((star.rows ?? []).map((row) => [row.name, row]));
  const zhang = byName.get("张三");
  const wang = byName.get("王五");
  check("㉗`department(*)` 回全部可见列：不是空对象、不是只有主键", typeof zhang?.department?.name === "string" && Object.keys(zhang?.department ?? {}).length >= 2, { zhang, err: star.error });
  check("㉘未关联仍是 null（`*` 不改变三态）", wang?.department === null && wang.__fk_missing === undefined && wang.__permission_denied === undefined, wang);

  // 「全部可见列」的定义：与同一 actor 直接读目标资源拿到的列集合**逐字相同**
  const plainCols = new Set(Object.keys((await readDepartmentPlain("u-full"))[0] ?? {}));
  const starCols = new Set(Object.keys(zhang?.department ?? {}));
  const sameAsPlain = plainCols.size > 0 && [...plainCols].every((c) => starCols.has(c)) && [...starCols].every((c) => plainCols.has(c));
  check("㉙`department(*)` 的列集合 = 直接读 department 的可见列集合（同一 actor）", sameAsPlain, { plain: [...plainCols], star: [...starCols] });

  /*
   * 字段策略打在普通列上时，`*` 必须**跟着目标的裁剪走**：sub-read 不写 select，
   * 让 department 自己的读路径裁掉 org_id。若这里改成「本地展开成模型全列再 select」，
   * 隐藏列就会从 `*` 这条路回来。
   */
  const blindCol = await readEmbed("u-blind-col", "name,department(*)");
  const blindZhang = (blindCol.rows ?? []).find((row) => row.name === "张三");
  const blindPlainCols = new Set(Object.keys((await readDepartmentPlain("u-blind-col"))[0] ?? {}));
  check("㉚hidden 列不借 `department(*)` 回来：org_id 不在，name 在", blindZhang?.department?.name === "平台部" && !("org_id" in (blindZhang?.department ?? {})) && !blindPlainCols.has("org_id"), { dept: blindZhang?.department, plain: [...blindPlainCols], err: blindCol.error });
  check("㉛被隐藏的列集合与直读一致（`*` 不是「模型声明的全列」）", (() => {
    const got = new Set(Object.keys(blindZhang?.department ?? {}));
    return blindPlainCols.size > 0 && [...blindPlainCols].every((c) => got.has(c)) && [...got].every((c) => blindPlainCols.has(c));
  })(), { plain: [...blindPlainCols], star: Object.keys(blindZhang?.department ?? {}) });

  // 混写：`*` 与具体列并列。静默丢掉 `*` 等于把「要全部」改成「要这一列」，必须报错
  const mixed = await readEmbed("u-full", "name,department(*,name)");
  check("㉜混写 `department(*,列)` → 400 EMBED_FORM，不静默丢掉 `*`", mixed.statusCode === 400 && (mixed.error ?? "").includes("EMBED_FORM"), mixed);

  // `*` 不是绕过连接键权限的后门：键被 hidden 的人依旧标 __permission_denied，不是空对象/不是 fk_missing
  const blindKey = await readEmbed("u-blind-key", "name,department(*)");
  const blindKeyZhang = (blindKey.rows ?? []).find((row) => row.name === "张三");
  check("㉝`department(*)` 不绕过连接键策略：标权限拒绝，不标「目标行不存在」", blindKeyZhang?.department === null && (blindKeyZhang.__permission_denied ?? []).includes("department") && blindKeyZhang.__fk_missing === undefined, blindKeyZhang);

  // 不写 select 时数据范围照样生效（sub-read 走同一条 read 路径）
  const scoped = await readEmbed("u-dept-scope", "name,department(*)");
  const scopedLi = (scoped.rows ?? []).find((row) => row.name === "李四");
  const scopedZhang = (scoped.rows ?? []).find((row) => row.name === "张三");
  check("㉞`department(*)` 仍受目标数据范围约束：范围内出对象、范围外标 __scope_denied", typeof scopedLi?.department?.name === "string" && scopedZhang?.department === null && (scopedZhang.__scope_denied ?? []).includes("department"), { li: scopedLi?.department, zhang: scopedZhang });
}


// ---------------------------------------------------------------- 3. 闸门

section("3. 闸门：超限 400 带原因，不静默降级、不截断后继续");

{
  const depth = await readEmbed("u-full", "name,department(employee(name))");
  check("⑦embed 深度=1：二层嵌套直接 400（EMBED_DEPTH）", depth.statusCode === 400 && (depth.error ?? "").includes("EMBED_DEPTH"), depth);

  const many = await readEmbed("u-full", "name," + Array(5).fill("department(name)").join(","));
  check("⑧关联目标 ≤4：第五个 400（EMBED_TOO_MANY_RELATIONS）", many.statusCode === 400 && (many.error ?? "").includes("EMBED_TOO_MANY_RELATIONS"), many);

  const unknown = await readEmbed("u-full", "name,boss(name)");
  check("⑨关系名必须来自 models.json 的 relations（猜列名一律拒）", unknown.statusCode === 400 && (unknown.error ?? "").includes("EMBED_RELATION_UNKNOWN"), unknown);

  const ambiguous = await readEmbed("u-full", "name,office(name)");
  check("⑩一个关系名命中多条外键列 → 拒（EMBED_RELATION_AMBIGUOUS），不按数组顺序猜", ambiguous.statusCode === 400 && (ambiguous.error ?? "").includes("EMBED_RELATION_AMBIGUOUS"), ambiguous);

  const byColumn = await readEmbed("u-full", "name,dept_id(name)");
  // 行序不保证（uuid 主键随机），按名字取——门禁断言不能挂在物理顺序上
  const zhangByColumn = (byColumn.rows ?? []).find((row) => row.name === "张三");
  check("⑪歧义时按外键列名请求可以命中唯一关系（逃生口是显式的）", byColumn.statusCode === 200 && typeof zhangByColumn?.dept_id?.name === "string", byColumn);

  const empty = await readEmbed("u-full", "name,department()");
  check("⑫空括号 400（EMBED_FORM），不当成「全部列」也不当成 count", empty.statusCode === 400 && (empty.error ?? "").includes("EMBED_FORM"), empty);
}

// ---------------------------------------------------------------- 4. 值走参数，不走字符串

section("4. in 的值只进 params：注入与含逗号值");

{
  const injected = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ select: "name", "name": "in.(\"z' or '1'='1\")" }));
  const stillThere = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ select: "name" }));
  check("⑬in 注入串只当普通值比较：0 行且表还在（值没拼进 SQL）", injected.rows?.length === 0 && stillThere.rows?.length >= 3, { injected: injected.rows, count: stillThere.rows?.length });

  // 逗号在引号内部属于**一个值**，不能被 OR 语义切开
  const db = service.projectDb;
  await db.query(`insert into modu_app.employee (name, dept_id, org_id) values ('甲,乙', null, 'o-a')`);
  const comma = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ select: "name", name: 'in.("甲,乙")' }));
  check("⑭in 列表里的引号值含逗号 = 单个值（不被顶层逗号切成 OR）", comma.rows?.length === 1 && comma.rows[0].name === "甲,乙", comma.rows);
  await db.query(`delete from modu_app.employee where name = '甲,乙'`);
}

// ---------------------------------------------------------------- 5. 主表范围下推（orgIn 历史上被丢掉）

section("5. 主表数据范围：orgIn 必须真的进 WHERE");

{
  const scoped = await service.proxy.read("u-emp-scope", "proj", "modu_app.employee", new URLSearchParams({ select: "name" }));
  const names = (scoped.rows ?? []).map((row) => row.name);
  /*
   * `org_id=in.("o-a")` 在算子表里没有 `in` 的时候，buildSelect 的 extraConditions 分支
   * 走的是「解析不出算子 → continue」——整条范围条件被静默删除，结果是**不过滤**。
   * 现在算子表有 in，且解析不出算子改成报错（fail-closed）。
   */
  check("⑮主表 own_org：orgIn 下推生效，范围外的人不回（历史上这里等于不过滤）", names.length === 2 && names.includes("张三") && names.includes("王五") && !names.includes("李四"), names);
}

// ---------------------------------------------------------------- 6. 批量与行数闸门（真数据）

section("6. 单批 id ≤1000 与主表 >2000 行拒展开");

{
  const db = service.projectDb;
  // 外键是真约束：先铺 1001 个部门，再让 1001 个员工各指一个（凑出 1001 个**不同**的 id）
  await db.query(`insert into modu_app.department (id, name, org_id)
    select gen_random_uuid(), 'bulkdept' || g, 'o-a' from generate_series(1, 1001) g`);
  await db.query(`insert into modu_app.employee (name, dept_id, org_id)
    select 'bulk' || g, d.id, 'o-a'
      from generate_series(1, 1001) g
      join modu_app.department d on d.name = 'bulkdept' || g`);
  const batch = await readEmbed("u-full", "name,department(name)");
  check("⑯单批 id 超上限 → 400 EMBED_BATCH_TOO_LARGE（不是截断后继续）", batch.statusCode === 400 && (batch.error ?? "").includes("EMBED_BATCH_TOO_LARGE"), { code: batch.statusCode, error: batch.error });
  await db.query(`delete from modu_app.employee where name like 'bulk%'`);
  await db.query(`delete from modu_app.department where name like 'bulkdept%'`);

  await db.query(`insert into modu_app.employee (name, dept_id, org_id)
    select 'wide' || g, null, 'o-a' from generate_series(1, 2001) g`);
  const wide = await readEmbed("u-full", "name,department(name)");
  check("⑰主表行数超阈值 → 400 EMBED_TOO_MANY_ROWS", wide.statusCode === 400 && (wide.error ?? "").includes("EMBED_TOO_MANY_ROWS"), { code: wide.statusCode, error: wide.error });

  // 同一批数据不带 embed 时必须照常可读——闸门只关 embed，不能把主表读也一起关掉
  const plain = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ select: "name" }));
  check("⑱闸门只拒关系展开，不牵连主表普通读（2001 行仍可读）", (plain.rows ?? []).length >= 2001, plain.rows?.length);
  await db.query(`delete from modu_app.employee where name like 'wide%'`);
}

// ---------------------------------------------------------------- 7. 前端通路（任务 E）

section("6b. N:M embed：经过连接表，权限/空关系不折叠");

const m2mFull = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ select: "name,tags(name)" }));
const m2mByName = new Map((m2mFull.rows ?? []).map((row) => [row.name, row]));
const zhangTags = m2mByName.get("张三");
const wangTags = m2mByName.get("王五");
check(
  "㊱N:M 正路：张三带出 1 个标签，只回请求的列（不带 id）",
  Array.isArray(zhangTags?.tags) && zhangTags.tags.length === 1 && zhangTags.tags[0]?.name === "重点" && !("id" in (zhangTags.tags[0] ?? {})),
  zhangTags,
);
check("㊲N:M 未关联：没有连接行的员工回空数组（不是 null、不是拒绝标记）", Array.isArray(wangTags?.tags) && wangTags.tags.length === 0 && wangTags.__permission_denied === undefined, wangTags);

const m2mDenied = await service.proxy.read("u-emp-only", "proj", "modu_app.employee", new URLSearchParams({ select: "name,tags(name)" }));
const deniedZhang = (m2mDenied.rows ?? []).find((row) => row.name === "张三");
check(
  "㊳N:M 权限：无 tag.read 时回空数组 + __permission_denied，不泄露标签名",
  Array.isArray(deniedZhang?.tags) && deniedZhang.tags.length === 0 && Array.isArray(deniedZhang.__permission_denied) && deniedZhang.__permission_denied.includes("tags"),
  deniedZhang,
);

section("6c. join filter：EXISTS 子查询 + 目标权限/范围");

const computedRows = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ select: "name,display" }));
check(
  "㊳computed：模型计算列读时求值（库里无物理列，select 只带计算列也能回）",
  (computedRows.rows ?? []).length > 0 && (computedRows.rows ?? []).every((row) => row.display === row.name),
  computedRows.rows,
);

const joinFull = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ rel: "department:name:eq:平台部" }));
check(
  "㊴join FK：按部门名过滤主表（只回平台部员工）",
  (joinFull.rows ?? []).length === 1 && (joinFull.rows ?? [])[0]?.name === "张三",
  joinFull.rows,
);

const joinScoped = await service.proxy.read("u-dept-scope", "proj", "modu_app.employee", new URLSearchParams({ rel: "department:name:eq:增长部" }));
check(
  "㊵join FK：目标 own_org 范围进 EXISTS（增长部可见、平台部不可见）",
  (joinScoped.rows ?? []).length === 1 && (joinScoped.rows ?? [])[0]?.name === "李四",
  joinScoped.rows,
);

let joinDenied = false;
try {
  await service.proxy.read("u-emp-only", "proj", "modu_app.employee", new URLSearchParams({ rel: "department:name:eq:平台部" }));
} catch (error) {
  joinDenied = error?.statusCode === 403;
}
check("㊶join FK：缺目标资源读权限 → 403（不靠主表权限借道）", joinDenied);

const joinM2M = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ rel: "tags:name:eq:重点" }));
check(
  "㊷join M2M：经连接表过滤主表（只回带「重点」标签的员工）",
  (joinM2M.rows ?? []).length === 1 && (joinM2M.rows ?? [])[0]?.name === "张三",
  joinM2M.rows,
);

section("6d. join sort：关系字段排序 + 目标权限/范围");

const sortFull = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ relorder: "department:org_id:asc" }));
const sortNames = (sortFull.rows ?? []).map((row) => row.name);
check(
  "㊸join sort FK：按部门 org_id 升序，无部门行排最后",
  sortNames[0] === "张三" && sortNames[sortNames.length - 1] === "王五",
  sortNames,
);

const sortScoped = await service.proxy.read("u-dept-scope", "proj", "modu_app.employee", new URLSearchParams({ relorder: "department:org_id:asc" }));
const sortScopedNames = (sortScoped.rows ?? []).map((row) => row.name);
check(
  "㊹join sort FK：目标 own_org 范围进排序子查询（范围外的部门按 null 排最后）",
  sortScopedNames[0] === "李四",
  sortScopedNames,
);

let sortDenied = false;
try {
  await service.proxy.read("u-emp-only", "proj", "modu_app.employee", new URLSearchParams({ relorder: "department:org_id:asc" }));
} catch (error) {
  sortDenied = error?.statusCode === 403;
}
check("㊺join sort FK：缺目标读权限 → 403", sortDenied);

const sortM2M = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ relorder: "tags:name:asc" }));
check(
  "㊻join sort M2M：经连接表聚合排序（有标签者在前）",
  (sortM2M.rows ?? [])[0]?.name === "张三",
  (sortM2M.rows ?? []).map((row) => row.name),
);

let sortCursor = false;
try {
  await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ relorder: "department:org_id:asc", cursor: "x" }));
} catch (error) {
  sortCursor = error?.statusCode === 400 && String(error?.message ?? "").includes("JOIN_SORT_CURSOR");
}
check("㊼join sort：与键集游标互斥（显式拒绝）", sortCursor);

section("6e. flat join：FK 平铺投影 + 目标权限/范围");

const flatFull = await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ select: "name", flat: "department:name:department_name" }));
const flatByName = new Map((flatFull.rows ?? []).map((row) => [row.name, row.department_name]));
check(
  "㊽flat join FK：部门名拍平成主行列（平台部/增长部/无部门 null）",
  flatByName.get("张三") === "平台部" && flatByName.get("李四") === "增长部" && flatByName.get("王五") === null,
  flatFull.rows,
);

let flatDenied = false;
try {
  await service.proxy.read("u-emp-only", "proj", "modu_app.employee", new URLSearchParams({ flat: "department:name:department_name" }));
} catch (error) {
  flatDenied = error?.statusCode === 403;
}
check("㊾flat join：缺目标读权限 → 403", flatDenied);

const flatScoped = await service.proxy.read("u-dept-scope", "proj", "modu_app.employee", new URLSearchParams({ select: "name", flat: "department:name:department_name" }));
const flatScopedByName = new Map((flatScoped.rows ?? []).map((row) => [row.name, row.department_name]));
check(
  "㊿flat join：目标 own_org 范围进 JOIN ON（范围外部门拍成 null）",
  flatScopedByName.get("张三") === null && flatScopedByName.get("李四") === "增长部",
  flatScoped.rows,
);

let flatM2M = false;
try {
  await service.proxy.read("u-full", "proj", "modu_app.employee", new URLSearchParams({ flat: "tags:name:tag_name" }));
} catch (error) {
  flatM2M = error?.statusCode === 422 && String(error?.message ?? "").includes("FLAT_JOIN_M2M");
}
check("flat join：N:M 明确拒绝（会复制主行）", flatM2M);

section("7. 前端通路：embed 进 queryKey，三态不在单元格里塌成「—」");

const { listQueryKey, normalizeSelect } = await import(`${coreSrc}/spec/runtime.ts`);
const { EMBED_CELL_TEXT, EMBED_DENIAL_KEY, attachEmbedDenials, readEmbedCell, relatedLabel } = await import(
  `${coreSrc}/datasources/proxyProvider.ts`
);

{
  const base = {
    dataProviderName: "proj",
    resource: "modu_app.employee",
    filters: [],
    sorters: [],
    pagination: { currentPage: 1, pageSize: 50, mode: "server" },
  };
  const keyOf = (select) => listQueryKey({ ...base, meta: { select: normalizeSelect(select) } });
  const keyPlain = keyOf("name,dept_id");
  const keyEmbed = keyOf("name,dept_id,department(name)");
  const keyOtherEmbed = keyOf("name,department(id)");
  const keyMessy = keyOf(" name , dept_id , department( name ) ");
  check(
    "⑲同 resource 不同 embed 必须不同 queryKey（共用缓存=界面拿到缺列的旧结果，且不报错）",
    JSON.stringify(keyPlain) !== JSON.stringify(keyEmbed) && JSON.stringify(keyEmbed) !== JSON.stringify(keyOtherEmbed),
    { keyPlain, keyEmbed, keyOtherEmbed },
  );
  check(
    "⑳queryKey 形状仍是 refine keys() 那一套（[data,ds,resource,list,params]，不与 useList 缓存分裂）",
    keyEmbed.length === 5 && keyEmbed[0] === "data" && keyEmbed[1] === "proj" && keyEmbed[2] === "modu_app.employee" && keyEmbed[3] === "list",
    keyEmbed,
  );
  check(
    "㉑规范化只管空白不管语义：同一 embed 的不同写法折叠成一个键，列顺序不动",
    JSON.stringify(keyEmbed) === JSON.stringify(keyMessy) &&
      normalizeSelect("name, department(id, name)") === "name,department(id,name)" &&
      normalizeSelect("*") === "*" &&
      normalizeSelect("name, dept(name") === "name,dept(name",
    { keyEmbed, messy: keyMessy, cjk: normalizeSelect("name, department(id, name)") },
  );
}

/*
 * 从**真实的服务端响应**走一遍客户端通路：范围外的部门在界面上必须说「无权限」，
 * 而不是和「王五本来没部门」共用一个空单元格。
 */
{
  const byScope = await service.proxy.read("u-dept-scope", "proj", "modu_app.employee", new URLSearchParams({ select: "name,department(name)" }));
  const rows = attachEmbedDenials(byScope.rows ?? []);
  const cellOf = (name) => readEmbedCell(rows.find((row) => row.name === name)?.department);
  const denied = cellOf("张三");
  const linked = cellOf("李四");
  const unlinked = cellOf("王五");
  check("㉒范围外的关系单元格标成 denied，文案是「无权限」类，不是空串也不是「—」", denied.kind === "denied" && denied.reason === "scope" && EMBED_CELL_TEXT.denied !== EMBED_CELL_TEXT.unlinked && EMBED_CELL_TEXT.denied !== "", { denied, text: EMBED_CELL_TEXT });
  check("㉓范围内的关系显示目标的名字（不是 [object Object]，也不是裸 uuid）", linked.kind === "linked" && relatedLabel(linked.row) === "增长部", { linked });
  check("㉔未关联仍是第四种状态（unlinked），与 denied 不是同一个值", unlinked.kind === "unlinked" && unlinked.kind !== denied.kind, unlinked);
  check(
    "㉕悬空引用（__fk_missing）标成 missing：目标记录不存在 ≠ 无权限 ≠ 无关联",
    readEmbedCell(attachEmbedDenials([{ name: "赵六", department: null, __fk_missing: ["department"] }])[0].department).kind === "missing" &&
      new Set([EMBED_CELL_TEXT.denied, EMBED_CELL_TEXT.missing, EMBED_CELL_TEXT.unlinked]).size === 3,
    EMBED_CELL_TEXT,
  );
  const liRow = rows.find((row) => row.name === "李四");
  const zhangRow = rows.find((row) => row.name === "张三");
  check(
    "㉖标记归位不覆盖已命中的关系对象：命中的只有请求的列，被拒的才是哨兵",
    Object.keys(liRow?.department ?? {}).join(",") === "name" &&
      !(EMBED_DENIAL_KEY in (liRow?.department ?? {})) &&
      zhangRow?.department?.[EMBED_DENIAL_KEY] === "scope" &&
      relatedLabel({}) === null &&
      relatedLabel({ id: "9", name: "平台部" }) === "平台部",
    { li: liRow?.department, zhang: zhangRow?.department },
  );
}

console.log(`\nembed 关系读：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}
rmSync(tmp, { recursive: true, force: true });
