#!/usr/bin/env node
/**
 * 总数与聚合下推门禁（docs/requirements/relations-aggregation-forms-roadmap.md §5.1–§5.2；任务 F）。
 *
 *   npm run verify:agg
 *
 * 这个门禁守的不是「能不能求和」，而是三件更容易出错的事：
 *   ① 计数口径：**问了才数**，估不出来就写星号，绝不把「不知道」报成 0 行；
 *   ② 范围条件对计数同样生效——分页的总数如果绕过数据范围，界面就会自信地
 *      告诉用户「还有 9 页」，而每一页都只有他看不到的行；
 *   ③ 聚合函数名只从 `AGGREGATES` 白名单取（与标识符白名单同一条纪律），
 *      自由文本进 SQL 的那一刻，这一层就不再是「受控 SQL」了。
 *   ④ 键集分页（第 7 节）：`offset` 越翻越贵，而且并列值 + NULL 会让「第 N 页」
 *      静默漏行或重行。游标把队列钉在「上一行的键」上，ORDER BY 与游标谓词同源，
 *      所以这一节按「走完一遍正好覆盖每一行」断言，而不是按「看起来对」断言。
 *   ⑤ 传输层（第 8 节）：上面几件事**算对了**还得真的走到浏览器。F2 的教训是
 *      路由只 `send(result.rows)`，把 contentRange 丢在服务端，代理层门禁全绿、
 *      界面却永远只报当前页行数——所以那一节起真实 serve，从 HTTP 头一路走到
 *      provider，再走到 PageSpec runtime 的 `cursorFrom`/`cursorInto`（H22–H25：
 *      「到底」的空串与「发不出游标」的 null 必须是两个状态，前者不能再发请求）。
 *
 * 与 `Prefer: count=` 的关系：modu 的 HTTP 入口只透传 query，所以计数口径走
 * `?count=` 控制键；转发给外部 PostgREST 时再换回标准 `Prefer` 头。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const coreSrc = `${root}/packages/core/src`;
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
const fs = await import("node:fs");
kernel.setWasmBytesLoader(() => fs.readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const { CommandService } = await import(`${root}/modu-server/src/logicService.ts`);
await (await import(`${coreSrc}/mbel/bridge.ts`)).ensureMbel();

const { AGGREGATES, buildCount, buildRelTuples, buildSelect, encodeCursor, parseAggregatePlan, parseCountMode, parseResource } =
  await import(`${root}/modu-server/src/pgliteQuery.ts`);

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

const tmp = mkdtempSync(path.join(tmpdir(), "modu-agg-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });

const MODELS = [
  {
    version: 1,
    id: "sale",
    table: "sale",
    title: "销售行",
    columns: [
      { name: "region", type: "string", required: true },
      { name: "amount", type: "number" },
      { name: "qty", type: "integer" },
      { name: "org_id", type: "string" },
    ],
  },
];
writeFileSync(path.join(projectDir, ".modu/models.json"), JSON.stringify(MODELS, null, 2));

const IAM = {
  version: 1,
  users: [
    { id: "u-all", username: "all", nickname: "全可见", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
    // 主表 own_org：范围条件必须同时约束「取行」和「计数」
    { id: "u-east", username: "east", nickname: "只看东区", status: "active", orgId: "o-east", createdAt: 0, updatedAt: 0 },
    // own_org 且没有 orgId → constFalse：一行都不该看见，总数也不该是「未过滤」的行数
    { id: "u-noorg", username: "noorg", nickname: "无组织归属", status: "active", createdAt: 0, updatedAt: 0 },
    // 字段策略两个方向各测一条：聚合的**值列** hidden（u-blind-amount）与**分组列** hidden（u-blind-region）
    { id: "u-blind-amount", username: "blind-amount", nickname: "看不见金额", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
    { id: "u-blind-region", username: "blind-region", nickname: "看不见区域", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
  ],
  roles: [
    { id: "r-all", code: "all", name: "全可见", isBuiltin: false, isProtected: false },
    { id: "r-east", code: "east", name: "只看东区", isBuiltin: false, isProtected: false },
    { id: "r-noorg", code: "noorg", name: "无组织", isBuiltin: false, isProtected: false },
    // 与 r-all 同数据范围（tenant），只差一条字段策略：这样「拒绝」只能来自字段策略，不是范围
    { id: "r-blind-amount", code: "blind-amount", name: "看不见金额", isBuiltin: false, isProtected: false },
    { id: "r-blind-region", code: "blind-region", name: "看不见区域", isBuiltin: false, isProtected: false },
  ],
  userRoles: [
    { userId: "u-all", roleId: "r-all" },
    { userId: "u-east", roleId: "r-east" },
    { userId: "u-noorg", roleId: "r-noorg" },
    { userId: "u-blind-amount", roleId: "r-blind-amount" },
    { userId: "u-blind-region", roleId: "r-blind-region" },
  ],
  orgs: [
    { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 },
    { id: "o-east", parentId: "o-root", code: "east", name: "东区", orgType: "company", path: "/root/east/", status: "active", sort: 2 },
    { id: "o-west", parentId: "o-root", code: "west", name: "西区", orgType: "company", path: "/root/west/", status: "active", sort: 3 },
  ],
  rolePermissions: [
    { roleId: "r-all", permissionCode: "modu.resource.modu_app.sale.read", dataScope: "tenant" },
    { roleId: "r-east", permissionCode: "modu.resource.modu_app.sale.read", dataScope: "own_org" },
    { roleId: "r-noorg", permissionCode: "modu.resource.modu_app.sale.read", dataScope: "own_org" },
    { roleId: "r-blind-amount", permissionCode: "modu.resource.modu_app.sale.read", dataScope: "tenant" },
    { roleId: "r-blind-region", permissionCode: "modu.resource.modu_app.sale.read", dataScope: "tenant" },
  ],
  /*
   * 字段策略（P1-1 的回归面）：与 r-all **同一个数据范围**，只差这一列 hidden——
   * 于是「聚合被拒」只能归因于字段策略，不会混进范围条件造成的空结果。
   *
   * 第三条（r:east / org_id）专为 2c 的「服务端注入不自拒」而加：own_org 让代理**替**这个
   * 用户追加 `org_id=…`，而这一列对他又是 hidden。闸门若扫注入后的 query，症状是他全部
   * 请求变 403；扫用户原始 query 才既关掉探测、又留得住正常读。
   */
  fieldPolicies: [
    { resource: "modu_app.sale", subject: "r:blind-amount", field: "amount", policy: "hidden" },
    { resource: "modu_app.sale", subject: "r:blind-region", field: "region", policy: "hidden" },
    { resource: "modu_app.sale", subject: "r:east", field: "org_id", policy: "hidden" },
  ],
};
writeFileSync(path.join(projectDir, ".modu/iam.json"), JSON.stringify(IAM, null, 2));
writeFileSync(path.join(projectDir, ".modu/datasources.json"), JSON.stringify([{ id: "proj", kind: "pglite", label: "项目库" }]));
writeFileSync(path.join(projectDir, ".modu/commands.json"), JSON.stringify([]));

/*
 * 这里**故意不传** `projectDataDir`：进程内 `CommandService.create` 的缺省落点必须和
 * `serve`（apps.ts 的注册表装配）+ `modu backup`（backup.ts 的 `appDataDirOf`）是同一个库。
 * 三条路径各自演化的缺省曾是 `.modu/.data`（父目录），而 serve 打开 `.data/app`——
 * 于是第 8 节的 HTTP 断言全拿到「总数未知、零行」：serve 没错，它看的是另一座空库，
 * 而那座「另一座库」根本不在备份清单里。这条缺省对齐就靠本节端到端钉住。
 */
const service = await CommandService.create({ projectDir, jwtSecret: "agg-test-secret", env: { ...process.env } });
const db = service.projectDb;
if (!db) throw new Error("项目库未打开（models.json 没生效），agg 门禁无法验收");

/*
 * 5 行：east 3 行（含一个负数、一个 null 金额）、west 2 行。
 * 负数与 null 是故意的：客户端 reduce 常把 null 当 0、把「一条都没有」当 0，
 * 而下推给 SQL 时 `count(amount)` 与 `count(*)` 是**不同**的数。
 */
await db.query(`insert into modu_app.sale (region, amount, qty, org_id) values
  ('east', 10.5, 2, 'o-east'),
  ('east', -3.25, 1, 'o-east'),
  ('east', null, 4, 'o-east'),
  ('west', 1, 1, 'o-west'),
  ('west', 2, 1, 'o-west')`);

async function read(actor, params) {
  try {
    const result = await service.proxy.read(actor, "proj", "modu_app.sale", new URLSearchParams(params));
    /*
     * `cursor` 保留三种状态（串 / null / undefined），**不要**在这里折叠：
     * 折叠之后就没法断言「到底了」和「这条路发不出游标」是两件事。
     */
    return { rows: result.rows ?? null, contentRange: result.contentRange ?? null, cursor: result.nextCursor, statusCode: result.statusCode, error: null };
  } catch (error) {
    return { rows: null, contentRange: null, cursor: undefined, statusCode: error?.statusCode ?? null, error: error?.message ?? String(error) };
  }
}

// ---------------------------------------------------------------- 1. SQL 形态

section("1. 生成形态：单表 + 全参数化，函数名只从白名单取");

{
  const ref = parseResource("modu_app.sale");
  const query = new URLSearchParams({ select: "region(group),amount(sum),qty(max)", group: "region" });
  const built = buildSelect(ref, query, {});
  check(
    "①分组查询的 SQL 形态与 roadmap §5.2 一致（内部位置别名 + group by + 按分组列稳定排序）",
    built.sql ===
      // NULL 位置写死（asc→nulls last）：游标谓词按同一条规则展开，两边不同源就会跳行/重行
      'select "region" as __g0, sum("amount") as __a0, max("qty") as __a1 from "modu_app"."sale" group by "region" order by "region" asc nulls last limit 5000 offset 0',
    built.sql,
  );
  check("②SQL 文本里没有任何用户可控串：params 为空、别名是位置名", built.params.length === 0 && built.aggregate?.outKeys.join(",") === "region,amount_sum,qty_max", { params: built.params, outKeys: built.aggregate?.outKeys });
  check("③聚合函数表是单一常量（白名单外没有第二条来源）", Object.keys(AGGREGATES).join(",") === "count,sum,avg,min,max", Object.keys(AGGREGATES));

  const plain = buildSelect(ref, new URLSearchParams({ range: "[3,4]" }), {});
  check("④普通读的 range 闭区间换算不变（refine 的 [3,4] = limit 2 offset 3），且排序末尾必带唯一兜底键", plain.sql.endsWith('order by "id" asc nulls last limit 2 offset 3') && plain.aggregate === undefined, plain.sql);

  const structured = buildSelect(ref, new URLSearchParams({ status: "in.(todo,doing)", title: "ilike.%bug%" }), {});
  check(
    "④b 页面 where 产出的 in/ilike 在服务端编译成参数化条件（不是静默等值）",
    structured.sql.includes('"status" = any($1)') && structured.sql.includes('"title" ilike $2'),
    { sql: structured.sql, params: structured.params },
  );
  check(
    "④c in 的值集合进参数数组（不拼进 SQL 文本）",
    Array.isArray(structured.params[0]) && structured.params[0].join(",") === "todo,doing",
    structured.params,
  );

  const andGroup = buildSelect(ref, new URLSearchParams({ and: "(status.eq.todo,status.neq.done)" }), {});
  check(
    "④f and 组编译成同一字段的 AND（不静默变 OR）",
    andGroup.sql.includes('"status" = $1 and "status" <> $2'),
    { sql: andGroup.sql, params: andGroup.params },
  );

  const isNull = buildSelect(ref, new URLSearchParams({ completed_at: "is.null" }), {});
  check(
    "④d is.null 编译成 SQL is null（不是参数化的 = null）",
    isNull.sql.includes('"completed_at" is null') && isNull.params.length === 0,
    { sql: isNull.sql, params: isNull.params },
  );
  let badIs = null;
  try {
    buildSelect(ref, new URLSearchParams({ completed_at: "is.true" }), {});
  } catch (error) {
    badIs = String(error?.code ?? error?.message ?? error);
  }
  check("④e is 只支持 null（is.true 显式失败）", String(badIs).includes("FILTER_INVALID"), badIs);

  const count = buildCount(ref, new URLSearchParams({ select: "region(group),amount(sum)", group: "region", region: "eq.east" }), {});
  check("⑤分组总数是「组数」：count 裹了子查询，且条件与主查询同一份", count.sql === 'select count(*) from (select 1 from "modu_app"."sale" where "region" = $1 group by "region") x' && count.params.length === 1, count);

  const tuples = buildRelTuples(ref);
  check("⑥reltuples 的表名走参数（to_regclass($1)），不拼进 SQL 文本", tuples.sql.includes("to_regclass($1)") && tuples.params.join("|") === "modu_app.sale", tuples);

  check("⑦count 口径只认三个值，别的值不是「默认 exact」而是报错", parseCountMode("exact") === "exact" && parseCountMode("planned") === "planned" && parseCountMode(undefined) === undefined, [parseCountMode("exact"), parseCountMode("planned"), parseCountMode(undefined)]);
  let bogus = null;
  let composite = null;
  try {
    parseCountMode("guess");
  } catch (error) {
    bogus = error?.code;
  }
  try {
    // 入站是控制键的**值**，不是 Prefer 头：整串塞进来必须拒，不能按逗号捞出一个 exact 就当合法
    parseCountMode("return=representation,count=exact");
  } catch (error) {
    composite = error?.code;
  }
  check("⑧口径写错要显式失败：猜一个口径就等于替调用方决定要不要付计数成本", bogus === "COUNT_INVALID" && composite === "COUNT_INVALID", { bogus, composite });
}

// ---------------------------------------------------------------- 2. 分组正确

section("2. 分组正确：回的是声明式键，不是位置别名");

{
  const agg = await read("u-all", { select: "region(group),amount(sum),qty(max),amount(count)", group: "region" });
  const byRegion = new Map((agg.rows ?? []).map((row) => [row.region, row]));
  check(
    "⑨分组求和在 SQL 里完成：east=10.5+(-3.25)=7.25、west=3，且键是 region/amount_sum",
    agg.error === null && byRegion.get("east")?.amount_sum === 7.25 && byRegion.get("west")?.amount_sum === 3 && byRegion.get("east")?.qty_max === 4,
    agg.rows ?? agg.error,
  );
  check(
    "⑩count(列) 不数 null：east 有 3 行但 amount 只有 2 个值（客户端 reduce 只会给 3）",
    byRegion.get("east")?.amount_count === 2 && byRegion.get("west")?.amount_count === 2,
    agg.rows,
  );
  check("⑪界面读不到内部位置别名（__g0/__a0 只活在 SQL 里）", (agg.rows ?? []).every((row) => !Object.keys(row).some((key) => key.startsWith("__"))), agg.rows?.[0]);

  const single = await read("u-all", { select: "amount(sum)" });
  check("⑫整表一个合计（没有分组列）也走聚合形态：一行、键是 amount_sum", single.error === null && (single.rows ?? []).length === 1 && single.rows[0]?.amount_sum === 10.25, single.rows ?? single.error);
}

// ---------------------------------------------------------------- 2b. 字段策略打在聚合上

section("2b. 字段策略：hidden 列不能借聚合改名绕过（P1-1 回归）");

{
  /*
   * 这一节是 roadmap §9.7 P1-1 的回归面。修复前的实测：出口裁剪按**精确列名**匹配，
   * 而聚合在出口已把 `amount(sum)` 改名成 `amount_sum`，于是四个函数与分组值全部照传
   * （`sum`=31.1 / `max`=20 / `min`=0.6 / `count`=3 / east 11.1 west 20——那是另一份探针项目的数）。
   * 现在的口径：**先看有没有权限，再生成 SQL**，与 embed 侧「连接键 hidden 就拒」同一条纪律。
   */
  const sum = await read("u-blind-amount", { select: "amount(sum)" });
  check("㉞整表 sum 撞上 hidden 列：403 且错误点名这一列（不返回任何数）", sum.statusCode === 403 && String(sum.error).includes("amount") && sum.rows === null, sum);

  const grouped = await read("u-blind-amount", { select: "region(group),amount(sum)", group: "region" });
  check("㉟分组聚合同样拒：hidden 值不能摊进每一个桶（修复前回的是 east/west 两组和）", grouped.statusCode === 403 && grouped.rows === null, grouped);

  const fns = await Promise.all(
    ["max", "min", "count", "avg"].map((fn) => read("u-blind-amount", { select: `amount(${fn})` })),
  );
  check(
    "㊠四个函数逐个拒：值域（max/min）、非空计数（count）、平均（avg）都是泄漏面，不是只有 sum",
    fns.every((one) => one.statusCode === 403 && one.rows === null),
    fns.map((one) => [one.statusCode, one.rows]),
  );

  const groupHidden = await read("u-blind-region", { select: "region(group),qty(sum)", group: "region" });
  check("㊡分组列自己 hidden 也拒：分组值等于把这一列的内容逐桶念出来", groupHidden.statusCode === 403 && groupHidden.rows === null, groupHidden);

  const visibleCol = await read("u-blind-amount", { select: "qty(sum)" });
  check(
    "㊢判的是**源列**不是整张表：同一用户聚合没被隐藏的 qty 照算（east 7 + west 2 = 9）",
    visibleCol.error === null && visibleCol.rows?.[0]?.qty_sum === 9,
    visibleCol.rows ?? visibleCol.error,
  );

  const plainPruned = await read("u-blind-amount", { select: "region,qty" });
  check(
    "㊣普通读的口径不变：没请求 hidden 列就照常回（出口裁剪那条路没被这次改动动过）",
    plainPruned.error === null && (plainPruned.rows ?? []).length === 5 && (plainPruned.rows ?? []).every((row) => !("amount" in row)),
    plainPruned.rows?.[0] ?? plainPruned.error,
  );

  const withTotal = await read("u-blind-amount", { select: "amount(sum)", count: "exact" });
  check(
    "㊤拒绝发生在计数**之前**：越权请求不该先付一次 count 的成本再被告知没权限",
    withTotal.statusCode === 403 && withTotal.contentRange === null && withTotal.rows === null,
    withTotal,
  );

  const allowedStillWorks = await read("u-all", { select: "region(group),amount(sum)", group: "region" });
  check(
    "㊥同一条请求给有权限的用户照常出数（回归不是加闸门锁死能力）",
    allowedStillWorks.error === null && (allowedStillWorks.rows ?? []).length === 2,
    allowedStillWorks.rows ?? allowedStillWorks.error,
  );
}

// ---------------------------------------------------------------- 2c. hidden 列不能当过滤/排序键

section("2c. 字段策略：hidden 列出现在 where/order 里 = 403（两条探测路关掉）");

{
  /*
   * 2b 关掉的是「借聚合改名绕过」，这一节关掉的是 roadmap §9.7 P1-3 登记、当时**没实测就
   * 留给用户拍板**的那一半：字段策略只在**出口**生效，请求里照样能写 hidden 的列名。
   * 出口裁剪的是**返回的这一列**，但行集与行序没被裁剪，于是两条探测路都还开着：
   *   ①等值探测：`?amount=eq.10.5` 命中 1 行、`?amount=eq.99` 命中 0 行——逐值问下去
   *     等于每次请求拿到一个比特，问若干次就把这一列的值问出来了；
   *   ②二分：`?amount=gt.5&select=qty&limit=1` 只看**可见列**有没有返回，反推 hidden 列
   *     落在哪个区间，十来步收敛到一个浮点数的精确值。
   * 「看不见这一列的值」和「借行集行序看见这一列的值」是两个问题，裁剪只答了前者。
   * 口径与 2b 一致：**先问有没有权限，再生成 SQL / 转发**（外部通道见 verify:runtime §4）。
   */
  const eqProbe = await read("u-blind-amount", { amount: "eq.10.5" });
  check(
    "㊩等值探测被拒：403 且点名这一列、不返回任何行（修复前回的是命中的那一行）",
    eqProbe.statusCode === 403 && String(eqProbe.error).includes("amount") && eqProbe.rows === null,
    eqProbe,
  );

  const binaryProbe = await read("u-blind-amount", { amount: "gt.5", select: "qty", limit: "1" });
  check(
    "㊪二分探测第一步就死：hidden 列 + 可见投影 + limit 也拒（修复前靠 qty 是否返回反推区间）",
    binaryProbe.statusCode === 403 && binaryProbe.rows === null,
    binaryProbe,
  );

  const operators = await Promise.all([
    read("u-blind-amount", { amount: "gt.5" }),
    read("u-blind-amount", { amount: "lt.5" }),
    read("u-blind-amount", { amount: "gte.5" }),
    read("u-blind-amount", { amount: "neq.5" }),
    read("u-blind-amount", { amount: "in.(10.5,1)" }),
    read("u-blind-amount", { amount: "like.10*" }),
  ]);
  check(
    "㊫算子族逐个拒：比较/不等/集合/模糊都能反推值，不是只有 eq",
    operators.every((one) => one.statusCode === 403 && one.rows === null),
    operators.map((one) => one.statusCode),
  );

  const orTerms = await read("u-blind-amount", { amount: "eq.10.5,eq.1" });
  check(
    "㊬同列多值（OR）也拒：按列名拦，不等值拆成 OR 片段之后再拦就晚了",
    orTerms.statusCode === 403 && orTerms.rows === null,
    orTerms,
  );

  const orderRefine = await read("u-blind-amount", { order: "amount:desc", select: "qty" });
  check(
    "㊭按 hidden 列排序被拒（refine 写法 `列:desc`）：修复前返回的是按金额重排的行序",
    orderRefine.statusCode === 403 && String(orderRefine.error).includes("amount") && orderRefine.rows === null,
    orderRefine,
  );

  const orderPostgrest = await read("u-blind-amount", { order: "amount.desc", select: "qty" });
  check(
    "㊮同一条请求的 PostgREST 写法 `列.desc` 同样拒：两种分隔符是两条路，都得关",
    orderPostgrest.statusCode === 403 && orderPostgrest.rows === null,
    orderPostgrest,
  );

  const orderGroupHidden = await read("u-blind-region", { order: "region:asc" });
  check(
    "㊯分组列 hidden 时按它排序也拒：排序键把分组值直接念出来了",
    orderGroupHidden.statusCode === 403 && String(orderGroupHidden.error).includes("region"),
    orderGroupHidden,
  );

  const withCount = await read("u-blind-amount", { amount: "eq.10.5", count: "exact" });
  check(
    "㊰拒绝发生在计数**之前**：越权请求不该先付一次 count 的成本再被告知没权限",
    withCount.statusCode === 403 && withCount.contentRange === null && withCount.rows === null,
    withCount,
  );

  const visibleFilter = await read("u-blind-amount", { qty: "gte.2", order: "qty:desc" });
  check(
    "㊱没被隐藏的列不受影响：同一用户用 qty 过滤 + 排序照常出数（east 有 qty 2/4 两行）",
    visibleFilter.error === null && (visibleFilter.rows ?? []).length === 2 && visibleFilter.rows?.[0]?.qty === 4,
    visibleFilter.rows ?? visibleFilter.error,
  );

  const starStillPruned = await read("u-blind-amount", { select: "*", limit: "5" });
  check(
    "㊲`select=*` 的口径不变：仍只是出口裁剪（不是 403），且返回里没有 hidden 列",
    starStillPruned.error === null && (starStillPruned.rows ?? []).length === 5 && starStillPruned.rows?.every((row) => !("amount" in row)),
    starStillPruned.rows?.[0] ?? starStillPruned.error,
  );

  const allowedProbes = await read("u-all", { amount: "gt.5", order: "amount:desc" });
  check(
    "㊳闸门按策略判定，不按列名一刀切：有权限的用户照样能过滤/排序这一列",
    allowedProbes.error === null && (allowedProbes.rows ?? []).length === 1 && allowedProbes.rows?.[0]?.region === "east",
    allowedProbes.rows ?? allowedProbes.error,
  );

  /*
   * 服务端注入的范围条件**不能**自拒：u-east 的数据范围是 own_org，代理每次读都会追加
   * `org_id=in.("o-east")`；而这一列对它自己也是 hidden（本节的夹具就是为此加的）。
   * 判据必须是「客户端点名列」，所以扫的是**用户原始 query**，不是注入之后的那一份——
   * 扫错对象的症状是这个人所有请求全变 403，而不是这里出现一个泄漏。
   */
  const scopeInjected = await read("u-east", { select: "region,qty" });
  check(
    "㊴服务端注入的 hidden 范围列不自拒：org_id 对 u-east 是 hidden，但它自己的每次读都要注入它（修复后仍是 3 行，且 org_id 不返回）",
    scopeInjected.error === null && (scopeInjected.rows ?? []).length === 3 && scopeInjected.rows?.every((row) => !("org_id" in row)),
    scopeInjected.rows ?? scopeInjected.error,
  );

  const clientNamesScope = await read("u-east", { org_id: "eq.o-east" });
  check(
    "㊵客户端点名 hidden 的范围列照样拒：拒的是「你问了这一列」，与值是否恰好等于服务端要注入的那个无关",
    clientNamesScope.statusCode === 403 && String(clientNamesScope.error).includes("org_id"),
    clientNamesScope,
  );
}

// ---------------------------------------------------------------- 3. 白名单与注入

section("3. 白名单外函数被拒、注入进不了 SQL 文本");

{
  const bogusFn = await read("u-all", { select: "region(group),amount(pg_sleep)" });
  check("⑬白名单外的函数名直接 400（AGG_FUNC），错误里点名支持的集合", bogusFn.statusCode === 400 && (bogusFn.error ?? "").includes("AGG_FUNC") && (bogusFn.error ?? "").includes("sum"), bogusFn.error);

  const injection = await read("u-all", { select: 'region(group),amount(sum) from modu_app.sale; drop table modu_app.sale; --' });
  check("⑭括号外的多余文本被拒（AGG_FORM/AGG_FUNC），不截断也不静默忽略", injection.statusCode === 400 && (injection.error ?? "").startsWith("AGG"), injection.error);

  const stillReadable = await read("u-all", { select: "region(group),amount(sum)", group: "region" });
  check("⑮注入尝试之后表还在、还能按原样读（失败必须是失败，不是删数据）", (stillReadable.rows ?? []).length === 2, stillReadable.rows ?? stillReadable.error);

  const bare = await read("u-all", { select: "region,amount(sum)" });
  check("⑯聚合形态里未标 (group) 的列被拒——不返回「任意一行的 region」", bare.statusCode === 400 && (bare.error ?? "").includes("AGG_FORM"), bare.error);

  const mixed = await read("u-all", { select: "region(group),amount(sum),sale(region)" });
  check("⑰聚合与 embed 混写显式拒绝（互斥），不各跑一半", mixed.statusCode === 400 && (mixed.error ?? "").startsWith("AGG"), mixed.error);

  const valueInjection = await read("u-all", { region: 'in.("east\' or 1=1--")', select: "region(group),amount(sum)" });
  const allStill = await read("u-all", { select: "region(group),amount(sum)" });
  check("⑱过滤值里的注入只影响取到的行，不影响 SQL 结构（组数仍是 2）", (allStill.rows ?? []).length === 2 && valueInjection.rows?.length === 0, { valueInjection, allStill: allStill.rows });

  /*
   * 「白名单」必须是**自有属性**判定。修复前用的是 `fn in AGGREGATES`，它连原型链一起放行：
   * `amount(toString)` 过检查后取到 `Object.prototype.toString`，被模板串拼成
   * `function toString() { [native code] }` 进 SQL——报的是 SQL 语法错（500），
   * 而不是「这个名字不在这儿」。收紧后它不进聚合，于是按 §5.2 的分界落到 embed 那条判：
   * `toString` 也不是合法列名，仍然 400。**断言钉的是结果**：400 而不是把原生函数拼进 SQL。
   */
  const protoFn = await read("u-all", { select: "amount(toString)" });
  check("㊦原型键不算白名单：amount(toString) 400 拒答，原生函数不被拼进 SQL（不是 500）", protoFn.statusCode === 400 && !String(protoFn.error).includes("native code"), protoFn.error);

  // 同一个坑在算子表上：`constructor.eq.x` 曾取到 Object.prototype.constructor 当 SQL 算子
  const protoOp = await read("u-all", { region: "constructor.eq.east", select: "region,qty" });
  check("㊧算子位同样按自有属性判：认不出算子就整串当等值值（0 行、不 500、表还在）", protoOp.error === null && (protoOp.rows ?? []).length === 0, protoOp.rows ?? protoOp.error);

  const afterProtoProbe = await read("u-all", { select: "region(group),amount(sum)", group: "region" });
  check("㊨两次探针之后正常聚合不受影响（判定收紧不牵连已支持的形态）", (afterProtoProbe.rows ?? []).length === 2, afterProtoProbe.rows ?? afterProtoProbe.error);
}

// ---------------------------------------------------------------- 4. 总数与 Content-Range

section("4. 总数：问了才数，估不出来写星号，范围条件同样生效");

{
  const exact = await read("u-all", { count: "exact", limit: "2" });
  check("⑲Content-Range 形如 0-1/5：取的行数与总数同源同口径", exact.contentRange === "0-1/5", exact);

  const deep = await read("u-all", { count: "exact", range: "[3,4]" });
  check("⑳深翻页换算不变：range=[3,4] → 起 3、止 4、总数 5", deep.contentRange === "3-4/5" && (deep.rows ?? []).length === 2, deep);

  const last = await read("u-all", { count: "exact", range: "[4,9]" });
  // 结束位按**实际返回的行数**算（4-4），总数仍是全表的 5：分页要能看出「这是最后一页」。
  check("㉑越界页不谎报行号：只有 1 行就写 4-4，不把结束位补到请求的 9", last.contentRange === "4-4/5" && (last.rows ?? []).length === 1, last);

  const notAsked = await read("u-all", { limit: "2" });
  check("㉒没问总数就没有总数：不默默多打一次 count（计数的克制）", notAsked.contentRange === null, notAsked);

  const scoped = await read("u-east", { count: "exact" });
  check("㉓范围条件同时约束总数：只看东区的人，总数是 3 不是 5", scoped.contentRange === "0-2/3", scoped);

  const blind = await read("u-noorg", { count: "exact" });
  check("㉔constFalse 的人总数是 0（不是「没数」也不是全表 5）", blind.contentRange === "0-*/0" && (blind.rows ?? []).length === 0, blind);

  const grouped = await read("u-all", { count: "exact", select: "region(group),amount(sum)", group: "region" });
  check("㉕分组查询的总数是「组数」2，不是底层行数 5", grouped.contentRange === "0-1/2", grouped);

  /*
   * ㉖与㉕是 roadmap §5.2 的歧义条款：`amount(count)` 是这一组的成员数，
   * `?count=exact` 是结果集有多少组。两个都叫 count，不同源、不能互换。
   */
  const both = await read("u-all", { count: "exact", select: "region(group),id(count)", group: "region" });
  const east = (both.rows ?? []).find((row) => row.region === "east");
  check("㉖同一响应里「组内计数」与「总组数」各说各话：east 组 3 行，但总共只有 2 组", east?.id_count === 3 && both.contentRange === "0-1/2", { east, range: both.contentRange });

  await db.query("analyze modu_app.sale");
  const planned = await read("u-all", { count: "planned", limit: "2" });
  check("㉗planned 走 pg_class.reltuples（与外部通道 estimateRows 同一个数），不扫表", planned.contentRange !== null && /^0-1\/(\d+|\*)$/.test(planned.contentRange) && (planned.rows ?? []).length === 2, planned.contentRange);

  const estimated = await read("u-all", { count: "estimated" });
  check("㉘estimated 与 planned 同一口径（同一张表不因写法换数）", (estimated.contentRange ?? "").split("/")[1] === (planned.contentRange ?? "").split("/")[1], { planned: planned.contentRange, estimated: estimated.contentRange });

  const bogusPrefer = await read("u-all", { count: "roughly" });
  check("㉙口径写错是 400，不是「退回 exact」也不是「退回不计数」", bogusPrefer.statusCode === 400 && (bogusPrefer.error ?? "").includes("COUNT_INVALID"), bogusPrefer.error);
}

// ---------------------------------------------------------------- 5. 解析层

section("5. 解析层：聚合与 embed 的边界");

{
  check("㉚不带聚合片段的 select 不进入聚合形态（embed 语法照旧由 D 那层解析）", parseAggregatePlan("name,department(name)", null) === undefined && parseAggregatePlan("id,name", null) === undefined);
  const plan = parseAggregatePlan("dept(group),amount(sum),amount(avg)", null);
  check("㉛同一列的多个函数不撞键：amount_sum 与 amount_avg 各一个", plan?.outKeys.join(",") === "dept,amount_sum,amount_avg", plan?.outKeys);
  const ordered = parseAggregatePlan("b(group),a(group),x(sum)", "a,b");
  check("㉜group= 决定分组与排序顺序（分页要确定性），且只认 select 里声明过的分组列", ordered?.groups.join(",") === "a,b", ordered?.groups);
  let notDeclared = null;
  try {
    parseAggregatePlan("a(group),x(sum)", "secret_col");
  } catch (error) {
    notDeclared = error?.code;
  }
  check("㉝按没读的列分组 = 拒绝：界面不能读到被折叠掉的东西", notDeclared === "AGG_FORM", notDeclared);
}

// ---------------------------------------------------------------- 6. 等价性语料（任务 G）

section("6. 合计下推 vs 旧客户端 reduce：10 万行、含负数、含 0.1 累加、含 numeric 精度边界");

/*
 * 物料里的 `reduce` 删掉之后，「删对了」只有拿同一批数据比对两条路的数才知道。
 * 语料故意做成三类都踩（roadmap §5.3 末段 + 任务 G 的硬验收）：
 *   ① 0.1 × 50000 —— double 累加必然漂移（旧路的第 2 个错）；
 *   ② -0.3 × 20000 —— 负数：截断时差额只朝一个方向偏，正负混着才像真报表；
 *   ③ 未标度 numeric 的 21 位小数 —— 服务端按十进制算，`Number()` 一进一出就没了。
 * 纪律：**允许旧路错，不允许新路错**。所以新路先与独立手算的十进制真值逐分比，
 * 再要求旧路明显偏离——「按当前页当全量」这条也用同一个语料钉住。
 */
{
  await db.query(`alter table modu_app.sale add column money numeric(18,2)`);
  await db.query(`alter table modu_app.sale add column exact numeric`);
  await db.query(`insert into modu_app.sale (region, org_id, money)
    select 'bulk-a', 'o-east', 0.10 from generate_series(1, 50000)`);
  await db.query(`insert into modu_app.sale (region, org_id, money)
    select 'bulk-b', 'o-east', -0.30 from generate_series(1, 20000)`);
  // west 那 3 万行故意留给「有范围的人看不见」：下推的合计必须跟着数据范围换数
  await db.query(`insert into modu_app.sale (region, org_id, money)
    select 'bulk-c', 'o-west', 1.05 from generate_series(1, 30000)`);
  await db.query(`insert into modu_app.sale (region, org_id, exact) values
    ('exact', 'o-east', 0.100000000000000000005),
    ('exact', 'o-east', 0.2),
    ('exact', 'o-east', -0.3)`);

  // 独立真值（按「分」用整数算，不复用任何一条被测路径）：10 分 × 5 万 − 30 分 × 2 万
  const cents = 50000n * 10n - 20000n * 30n;
  const centsAll = cents + 30000n * 105n;
  const truth = (whole) => `${whole < 0n ? "-" : ""}${(whole < 0n ? -whole : whole) / 100n}.${String((whole < 0n ? -whole : whole) % 100n).padStart(2, "0")}`;

  const sumAll = await read("u-all", { select: "money(sum)" });
  check(`G1 新路口径：整表一行、键 money_sum、与手算真值 ${truth(centsAll)} 逐分相等（十进制字符串，不是 double）`, sumAll.rows?.[0]?.money_sum === truth(centsAll), sumAll.rows?.[0] ?? sumAll.error);

  const sumEast = await read("u-east", { select: "money(sum)" });
  check(`G2 范围条件跟着合计走：只看东区的人拿到 ${truth(cents)}，不是全表的 ${truth(centsAll)}`, sumEast.rows?.[0]?.money_sum === truth(cents), sumEast.rows?.[0] ?? sumEast.error);

  // ---- 旧路 A：只取当前页（旧 DataStat 的 pageSize 上限），再 reduce ----
  const page = await read("u-all", { select: "money", range: "[0,999]" });
  const pageRows = (page.rows ?? []).length;
  const oldPageSum = (page.rows ?? []).reduce((acc, row) => {
    const n = Number(row.money);
    return Number.isFinite(n) ? acc + n : acc;
  }, 0);
  console.log(`  · 旧路 A（当前页 ${pageRows} 行 reduce）= ${oldPageSum.toFixed(2)} / 新路 = ${sumAll.rows?.[0]?.money_sum} / 差 ${(Number(sumAll.rows?.[0]?.money_sum) - oldPageSum).toFixed(2)}`);
  check("G3 旧路把当前页当全量：1000 行的和远小于真值（这正是物料里必须删掉的那段）", Math.abs(oldPageSum - Number(truth(centsAll))) > 1000, { oldPageSum, truth: truth(centsAll) });

  // ---- 旧路 B：全量行拉回浏览器，用 JS `+=` 累加 ----
  let acc = 0;
  let pulled = 0;
  for (let start = 0; ; start += 5000) {
    const chunk = await read("u-all", { select: "money", range: `[${start},${start + 4999}]` });
    const rows = chunk.rows ?? [];
    if (rows.length === 0) break;
    pulled += rows.length;
    for (const row of rows) {
      const n = Number(row.money);
      if (Number.isFinite(n)) acc += n;
    }
  }
  const drift = acc - Number(truth(centsAll));
  console.log(`  · 旧路 B（全量 ${pulled} 行 JS 累加）= ${acc} / 新路 = ${sumAll.rows?.[0]?.money_sum} / 漂 ${drift}`);
  check("G4 旧路 B 行数取全了也仍然漂：double 累加十万次不等于十进制和（新路零漂）", Math.abs(drift) > 0 && Math.abs(drift) < 0.01, { acc, drift, pulled });

  // ---- 精度边界：21 位小数 ----
  const exactSum = await read("u-all", { select: "exact(sum)" });
  const jsExact = 0.100000000000000000005 + 0.2 - 0.3;
  console.log(`  · 新路（十进制）= ${exactSum.rows?.[0]?.exact_sum} / 旧路（double）= ${jsExact}`);
  check("G5 精度边界：新路保住 5e-21，旧路给的是 5.55e-17——数量级都不对，不是差一点点", exactSum.rows?.[0]?.exact_sum === "0.000000000000000000005", { server: exactSum.rows?.[0], js: jsExact });

  const exactAvg = await read("u-all", { select: "exact(avg)" });
  check("G6 avg 同样不落到 double：回的是十进制文本（字符串），页面按文本展示", typeof exactAvg.rows?.[0]?.exact_avg === "string" && exactAvg.rows[0].exact_avg.startsWith("0.00000000000000000000"), exactAvg.rows?.[0]);

  // ---- 计数与空集：count 数谁、没值是不是 0 ----
  const counts = await read("u-all", { select: "money(count),id(count)" });
  check("G7 十万行里 money 有 8 个 null：count(money)=100000、count(id)=100008（旧 reduce 用 rows.length 只会得到一个数）", counts.rows?.[0]?.money_count === 100000 && counts.rows?.[0]?.id_count === 100008, counts.rows?.[0]);

  const empty = await read("u-all", { select: "money(sum),id(count)", region: "eq.no_such_region" });
  check("G8 空集：sum 是 null（一个值都没有，不补 0），count 是 0（确实没有行）——两种「没有」不糊在一起", empty.rows?.[0]?.money_sum === null && empty.rows?.[0]?.id_count === 0, empty.rows?.[0]);

  const trio = [
    await read("u-all", { select: "id(count)" }),
    await read("u-all", { select: "money(sum)" }),
    await read("u-all", { select: "money(avg)" }),
  ];
  check("G9 指标卡发的三种形态都回「列_函数」键（客户端 outKey 约定与服务端同源）", trio.every((item, index) => Object.keys(item.rows?.[0] ?? {})[0] === ["id_count", "money_sum", "money_avg"][index]), trio.map((item) => Object.keys(item.rows?.[0] ?? {})));
}

// ---------------------------------------------------------------- 7. 键集分页（游标）

section("7. 键集分页：接着走而不是跳页（不重、不漏、绑排序、值全参数化）");

/*
 * 为什么要这一节：`offset` 的每一页都要先扫过前 offset 行再丢掉——第 21 页和第 1 页
 * 付的不是同一个钱（verify-perf 里 offset=50000 是实测出来的）。游标把「第几页」换成
 * 「接着这行走」，每页只付一页。
 *
 * 但游标最容易犯的错不是慢，而是**静默漏行 / 重复行**，所以这里全部按「走完一遍必须
 * 正好覆盖每一行」来断言，语料故意做成最容易撞车的形态：
 *   ① 排序列只有 3 个不同值 + 8 个 null（十万行里全是并列）；
 *   ② 走 asc（NULLS LAST）和 desc（NULLS FIRST）两条方向——NULL 的位置两边不同，
 *      谓词和 ORDER BY 必须同源，不同源就会在 null 那块跳行；
 *   ③ 兜底键是 `id`：并列行全靠它才谈得上「严格在后」。
 *
 * 为什么排在传输层之前：第 8 节开头要 `service.close()` 把库让给 serve 子进程，
 * 进程内这条链只能在关之前走。
 */
{
  const PAGE = 5000;

  /** 走完一条游标链：返回取到的行、跳数、以及链是怎么停的（null=到底 / undefined=发不出游标） */
  async function chain(params, maxHops = 40) {
    const rows = [];
    let cursor;
    let hops = 0;
    let ended;
    for (;;) {
      const page = await read("u-all", { limit: String(PAGE), ...params, ...(cursor ? { cursor } : {}) });
      hops += 1;
      if (page.error) return { error: page.error, rows, hops };
      rows.push(...(page.rows ?? []));
      ended = page.cursor;
      if (typeof page.cursor !== "string") break;
      cursor = page.cursor;
      if (hops >= maxHops) return { error: null, rows, hops, overflow: true };
    }
    return { error: null, rows, hops, ended };
  }

  const truth = (await db.query("select id from modu_app.sale")).rows.map((row) => String(row.id));

  const asc = await chain({ select: "id,money", order: "money:asc" });
  const ascIds = asc.rows.map((row) => String(row.id));
  check(`K1 十万行按并列值 + null 走 asc：游标链不重复（${ascIds.length} 行、${asc.hops} 跳）`, new Set(ascIds).size === ascIds.length && !asc.error && !asc.overflow, { rows: ascIds.length, unique: new Set(ascIds).size, hops: asc.hops, error: asc.error });
  check("K2 游标链不漏行：取到的 id 集合与直查全表逐行相等（不是「差不多」）", new Set(ascIds).size === truth.length, { chain: new Set(ascIds).size, truth: truth.length });
  check("K3 链的终点是「到底了」（null），不是「发不出游标」（undefined）：界面才知道该置灰", asc.ended === null, { ended: asc.ended === null ? "null" : String(asc.ended) });
  check(`K4 十万行 = ${Math.ceil(truth.length / PAGE)} 跳吃完（每跳一页，没有空跳也没有重复跳）`, asc.hops === Math.ceil(truth.length / PAGE), { hops: asc.hops, expect: Math.ceil(truth.length / PAGE) });

  // NULLS LAST：null 那 8 行排在最后，且必须在链尾被取到
  const nullTail = asc.rows.slice(-8).filter((row) => row.money === null).length;
  check("K5 asc 的 NULLS LAST 落在链尾：最后 8 行正是 money 为 null 的那批（跳不到就说明谓词与 ORDER BY 不同源）", nullTail === 8, { tail: asc.rows.slice(-8).map((row) => row.money) });

  const desc = await chain({ select: "id,money", order: "money:desc" });
  const descIds = desc.rows.map((row) => String(row.id));
  check("K6 desc 方向同样完整（NULLS FIRST：null 在最前）：换方向不漏行、不重复", !desc.error && new Set(descIds).size === truth.length && desc.rows.slice(0, 8).every((row) => row.money === null), { unique: new Set(descIds).size, head: desc.rows.slice(0, 3).map((row) => row.money) });

  const first = await read("u-all", { limit: "2", select: "id,money", order: "money:asc" });
  check("K7 没有显式要游标的普通读也发游标（第一跳不需要额外模式，界面想接就能接）", typeof first.cursor === "string" && first.rows?.length === 2, { cursor: first.cursor?.slice(0, 12), rows: first.rows?.length });

  const second = await read("u-all", { limit: "2", select: "id,money", order: "money:asc", cursor: first.cursor });
  const overlap = (first.rows ?? []).map((row) => String(row.id)).filter((id) => (second.rows ?? []).map((row) => String(row.id)).includes(id));
  check("K8 第二跳与第一跳不重叠（游标谓词是「严格在后」，不是「大于等于」）", overlap.length === 0 && second.rows?.length === 2, { overlap, ids: second.rows?.map((row) => row.id) });

  const conflict = await read("u-all", { limit: "2", range: "[0,1]", cursor: first.cursor });
  check("K9 游标与行号互斥：同时发是 422 PAGING_CONFLICT，不是「挑一个听」（静默选一个 = 翻页结果不可预期）", conflict.statusCode === 422 && conflict.error?.includes("PAGING_CONFLICT"), { status: conflict.statusCode, error: conflict.error });

  const flipped = await read("u-all", { limit: "2", select: "id,money", order: "money:desc", cursor: first.cursor });
  check("K10 游标绑定它自己的排序：换排序继续翻 = 422 CURSOR_MISMATCH（按新排序接着翻会静默漏掉前半段）", flipped.statusCode === 422 && flipped.error?.includes("CURSOR_MISMATCH"), { status: flipped.statusCode, error: flipped.error });

  const junk = await read("u-all", { limit: "2", select: "id,money", order: "money:asc", cursor: "not-a-cursor" });
  check("K11 乱写的游标是 422 CURSOR_INVALID，不退回第一页（退回等于把「翻页」变成「重看」）", junk.statusCode === 422 && junk.error?.includes("CURSOR_INVALID"), { status: junk.statusCode, error: junk.error });

  const blind = await read("u-all", { limit: "2", select: "id", order: "money:asc", cursor: first.cursor });
  check("K12 投影没带排序列时接游标 = 422 PAGING_KEYS_MISSING（这一跳读得出、下一跳发不出，不能默默卡在第二页）", blind.statusCode === 422 && blind.error?.includes("PAGING_KEYS_MISSING"), { status: blind.statusCode, error: blind.error });
  const blindCursor = await read("u-all", { limit: "2", select: "id", order: "money:asc" });
  check("K13 同一形态但**没要**游标时不报错，只是发不出游标（undefined ≠ 到底）", blindCursor.error === null && blindCursor.cursor === undefined, { cursor: String(blindCursor.cursor), rows: blindCursor.rows?.length });

  /*
   * 游标是客户端回传的东西：列名要先过标识符白名单，值一律走占位符。
   * 这里直接把「SQL 片段」当键值塞进去，看它是不是被当成一个**值**。
   */
  const hostile = encodeCursor([{ column: "money", dir: "asc" }, { column: "id", dir: "asc" }], ["0.10' or '1'='1", "x; drop table modu_app.sale; --"]);
  const injected = await read("u-all", { limit: "2", select: "id,money", order: "money:asc", cursor: hostile });
  const after = await read("u-all", { limit: "2", select: "id,money", order: "money:asc" });
  check("K14 游标值当参数不当文本：注入串只是被当成一个装不进 numeric 列的值（422，不是 500），表还在、后续读正常", injected.statusCode === 422 && injected.error?.includes("VALUE_INVALID") && after.rows?.length === 2, { status: injected.statusCode, error: injected.error, after: after.rows?.length });
  const forged = Buffer.from(JSON.stringify({ k: [["money); drop table sale; --", "asc"]], v: ["1"] }), "utf8").toString("base64url");
  const forgedRead = await read("u-all", { limit: "1", select: "id,money", cursor: forged });
  check("K15 游标列名过白名单：伪造 k=[[\"money); drop table sale; --\",\"asc\"]] 是 CURSOR_INVALID（不是拼进 SQL）", forgedRead.statusCode === 422 && forgedRead.error?.includes("CURSOR_INVALID"), { status: forgedRead.statusCode, error: forgedRead.error });

  check("K16 游标是 base64url（只含 URL 安全字符）：里面不该看得见原始值，也不该需要调用方自己转义", /^[A-Za-z0-9_-]+$/.test(String(first.cursor)), { cursor: first.cursor?.slice(0, 24) });

  const withTotal = await read("u-all", { limit: "2", select: "id,money", order: "money:asc", count: "exact", cursor: first.cursor });
  const [position, total] = String(withTotal.contentRange ?? "").split("/");
  check("K17 游标请求的行号写星号（位置未知），总数照数：不补 0 起点冒充「第 1 页」", position === "*-*" && Number(total) === truth.length, { contentRange: withTotal.contentRange, total });

  const groups = await chain({ select: "region(group),money(sum)", group: "region", order: "region:asc", limit: "2" }, 20);
  const regions = new Set(groups.rows.map((row) => row.region));
  check("K18 聚合也能走游标：按分组列接龙，6 个区域 3 跳取完 + 1 跳收空（分组列本身唯一，不补 id）", regions.size === 6 && groups.hops === 4 && groups.ended === null, { regions: [...regions], hops: groups.hops, ended: String(groups.ended) });
}

// ---------------------------------------------------------------- 8. 传输层（F2 + 游标）

section("8. 传输层：总数经真实 serve 走到 provider（代理层绿不等于用户看得见）");

/*
 * 第 4 节测的是 `proxy.read` 的返回值，浏览器拿到的却是 HTTP 响应。这两层之间断过一次：
 * `reply.send(result.rows ?? {})` 把 contentRange 丢在原地，provider 只能拿
 * `rows.length` 当总数——分页器从此只会自信地报当前页行数，而 `verify:agg` 当时全绿。
 * 所以这一节**只走 HTTP**，并且把「代理层算出来的那一串」当基准去比传输结果：
 * 断言写成字面量数字会在第 6 节灌入 10 万行后失真，所以基准在第 6 节之后现取。
 *
 * 为什么关掉进程内 service：PGlite 是单写者（同一 dataDir 双开会抢锁），
 * 让位之后 serve 重开同一个库——顺带也验证了「迁移过的项目能被产物直接接着用」。
 */
{
  const EXPECT = {
    page2: (await read("u-all", { count: "exact", limit: "2" })).contentRange,
    deep: (await read("u-all", { count: "exact", range: "[3,4]" })).contentRange,
    notAsked: (await read("u-all", { limit: "2" })).contentRange,
    east: (await read("u-east", { count: "exact", limit: "2" })).contentRange,
    blind: (await read("u-noorg", { count: "exact" })).contentRange,
    grouped: (await read("u-all", { count: "exact", select: "region(group),amount(sum)", group: "region" })).contentRange,
    planned: (await read("u-all", { count: "planned", limit: "2" })).contentRange,
    // 游标的基准同样在进程内现取（第 7 节那批断言用过的同一条链的第一个跳）
    hop1: await read("u-all", { limit: "2", select: "id,money", order: "money:asc" }),
    tail: await read("u-all", { limit: "5", select: "id,money", order: "money:asc", region: "west" }),
  };
  const TOTAL_ALL = Number(EXPECT.page2.split("/")[1]);
  check("H0 基准自洽：第 6 节灌完 10 万行后，代理层的总数确实远大于页长（否则后面的断言没意义）", Number.isFinite(TOTAL_ALL) && TOTAL_ALL > 100_000, { page2: EXPECT.page2 });

  await service.close();

  // 起 serve 需要项目身份与其余配置件（第 1–6 节只用得上 models/iam/datasources/commands）
  writeFileSync(path.join(projectDir, ".modu/project.json"), JSON.stringify({ version: 1, id: "agg-proj", title: "agg 传输层" }));
  for (const name of ["integrations.json", "rules.json", "machines.json", "schedules.json"]) {
    writeFileSync(path.join(projectDir, ".modu", name), "[]");
  }

  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
    probe.on("error", reject);
  });
  const base = `http://127.0.0.1:${port}`;
  const logs = [];
  const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server/src/cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_PROJECT_DIR: projectDir,
      VITE_PORT_SERVER: String(port),
      // actor 走显式头；DEV_ACTOR 只兜「provider 那种不带头的请求」，与浏览器端形态一致
      MODU_AUTH_DISABLED: "1",
      MODU_DEV_ACTOR: "u-all",
      MODU_CORS_ORIGINS: "http://127.0.0.1:3305",
      MODU_LOG_LEVEL: "error",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));

  try {
    const deadline = Date.now() + 90_000;
    let health = null;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) { health = await response.json(); break; }
      } catch {
        /* 尚未就绪 */
      }
      if (logs.join("").includes("启动失败")) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    check("H1 迁移过的项目由 serve 重开（单写者让位后 dataDir 可直接接手）", Boolean(health), logs.join("").slice(-400));
    if (!health) throw new Error("serve 未就绪，跳过其余传输层断言");

    const DATA = "/api/data/proj/modu_app.sale";
    async function get(pathname, actor, origin) {
      const headers = {};
      if (actor) headers["x-modu-actor"] = actor;
      if (origin) headers.origin = origin;
      const response = await fetch(`${base}${pathname}`, { headers, signal: AbortSignal.timeout(20_000) });
      const text = await response.text();
      return { status: response.status, range: response.headers.get("content-range"), cursor: response.headers.get("x-modu-next-cursor"), text, headers: response.headers };
    }

    const page = await get(`${DATA}?limit=2&count=exact`);
    check(
      "H2 content-range 与代理层同一串，而响应体只有 2 行（旧代码在这里根本没有这个头）",
      page.status === 200 && page.range === EXPECT.page2 && JSON.parse(page.text).length === 2,
      { range: page.range, expect: EXPECT.page2 },
    );

    const deep = await get(`${DATA}?range=${encodeURIComponent("[3,4]")}&count=exact`);
    check("H3 深翻页起位照传：3-4/<总数>，前端据此算得出第几页", deep.range === EXPECT.deep && deep.range.startsWith("3-4/"), { range: deep.range, expect: EXPECT.deep });

    const silent = await get(`${DATA}?limit=2`);
    check("H4 没问总数就没有这个头：传输层不替调用方补一个口径", silent.range === null && EXPECT.notAsked === null, silent.range);

    const east = await get(`${DATA}?count=exact&limit=2`, "u-east");
    const eastTotal = Number((east.range ?? "").split("/")[1]);
    check(
      "H5 数据范围跟着总数走：东区的人头里的总数小于全表，且与代理层给他的那串相等",
      east.range === EXPECT.east && Number.isFinite(eastTotal) && eastTotal < TOTAL_ALL,
      { range: east.range, expect: EXPECT.east, all: TOTAL_ALL },
    );

    const blind = await get(`${DATA}?count=exact`, "u-noorg");
    check("H6 星号与 0 原样出去：0-*/0（没行数用星号占位，总数 0 是真数出来的 0）", blind.range === "0-*/0", blind.range);

    const bogus = await get(`${DATA}?count=roughly`);
    check("H7 非法口径到浏览器还是 400：不退回 exact、也不塌成 500", bogus.status === 400 && bogus.text.includes("COUNT_INVALID"), { status: bogus.status, text: bogus.text.slice(0, 120) });

    const grouped = await get(`${DATA}?select=${encodeURIComponent("region(group),amount(sum)")}&group=region&count=exact`);
    check("H8 聚合与总数同时出去：分组查询的总数是组数那一串，与代理层相等", grouped.range === EXPECT.grouped, { range: grouped.range, expect: EXPECT.grouped });

    const cors = await get(`${DATA}?count=exact`, undefined, "http://127.0.0.1:3305");
    const exposed = cors.headers.get("access-control-expose-headers") ?? "";
    check("H9 跨源时 expose content-range：否则浏览器读得到 200、读不到总数", exposed.includes("content-range"), exposed);

    const multi = await get(`/api/app/${health.appId}/data/proj/modu_app.sale?limit=2&count=exact`);
    check("H10 多应用显式路由同一口径（workbench 带 appId 时走的就是这条路）", multi.range === EXPECT.page2, { range: multi.range, expect: EXPECT.page2 });

    /*
     * 页面真正调用的是 provider。把它指向这台真实 serve 跑一次 getList：
     * 这是不引 chromium 的前提下，离用户最近的一条断言。
     */
    const { configureProxyServer, createProxyDataProvider, totalFromContentRange } = await import(`${coreSrc}/datasources/proxyProvider.ts`);
    configureProxyServer({ serverUrl: base });
    const provider = createProxyDataProvider("proj");

    const list = await provider.getList({ resource: "modu_app.sale", pagination: { mode: "server", currentPage: 1, pageSize: 2 } });
    check("H11 provider 拿到的是真实总数而不是页长：total=10 万量级、data 只有 2 行", list.total === TOTAL_ALL && list.data.length === 2, { total: list.total, data: list.data.length });

    const degraded = await provider.getList({ resource: "modu_app.sale", pagination: { mode: "server", currentPage: 3, pageSize: 2 }, meta: { count: "planned" } });
    check("H12 meta.count 显式降级仍走同一出口（planned=reltuples，与代理层同口径）", degraded.total === totalFromContentRange(EXPECT.planned), { total: degraded.total, planned: EXPECT.planned });

    const clientPaged = await provider.getList({ resource: "modu_app.sale", pagination: { mode: "off" } });
    check("H13 客户端分页不替页面付那次计数（没问 → 头里没总数 → total 为 null，不是 0）", clientPaged.total === null, clientPaged.total);

    /* ---- 游标（第 7 节那条链）经 HTTP 与 provider 的可达性 ---- */

    const httpHop1 = await get(`${DATA}?limit=2&select=${encodeURIComponent("id,money")}&order=money:asc`);
    check(
      "H14 游标从头里出去，且与代理层发给同一个调用方的那串相等（算对了还得传得到）",
      httpHop1.status === 200 && httpHop1.cursor === EXPECT.hop1.cursor && JSON.parse(httpHop1.text).map((row) => row.id).join() === EXPECT.hop1.rows.map((row) => row.id).join(),
      { cursor: httpHop1.cursor?.slice(0, 16), expect: EXPECT.hop1.cursor?.slice(0, 16) },
    );

    const httpHop2 = await get(`${DATA}?limit=2&select=${encodeURIComponent("id,money")}&order=money:asc&cursor=${encodeURIComponent(String(EXPECT.hop1.cursor))}`);
    const hop1Ids = new Set(EXPECT.hop1.rows.map((row) => String(row.id)));
    const hop2Ids = JSON.parse(httpHop2.text).map((row) => String(row.id));
    check("H15 带着游标的第二跳：HTTP 上拿到的是**后面**的两行（与第一跳零重叠）", hop2Ids.length === 2 && hop2Ids.every((id) => !hop1Ids.has(id)), { hop2: hop2Ids, hop1: [...hop1Ids] });

    const httpPosition = await get(`${DATA}?limit=2&count=exact&select=${encodeURIComponent("id,money")}&order=money:asc&cursor=${encodeURIComponent(String(EXPECT.hop1.cursor))}`);
    const TOTAL_HOP = Number((httpPosition.range ?? "").split("/")[1]);
    check("H16 游标请求的行号写星号、总数照数：不补 0 起点冒充「第 1 页」", String(httpPosition.range ?? "").startsWith("*-*/") && TOTAL_HOP === TOTAL_ALL, { range: httpPosition.range, all: TOTAL_ALL });

    const httpTail = await get(`${DATA}?limit=5&select=${encodeURIComponent("id,money")}&order=money:asc&region=eq.west`);
    check(
      "H17 「到底了」在头里是可见的：游标头存在且为空串，而不是干脆没有这个头（后者=这条通道不发游标）",
      httpTail.headers.has("x-modu-next-cursor") && httpTail.cursor === "" && EXPECT.tail.cursor === null,
      { hasHeader: httpTail.headers.has("x-modu-next-cursor"), cursor: JSON.stringify(httpTail.cursor) },
    );

    const httpConflict = await get(`${DATA}?limit=2&range=${encodeURIComponent("[0,1]")}&cursor=${encodeURIComponent(String(EXPECT.hop1.cursor))}`);
    check("H18 cursor 与 range 互斥到浏览器还是 422（不是服务端替调用方挑一个）", httpConflict.status === 422 && httpConflict.text.includes("PAGING_CONFLICT"), { status: httpConflict.status, text: httpConflict.text.slice(0, 120) });

    const exposedCursor = (await get(`${DATA}?limit=1`, undefined, "http://127.0.0.1:3305")).headers.get("access-control-expose-headers") ?? "";
    check("H19 跨源时 expose x-modu-next-cursor：不 expose 就等于只给了「翻页的数」、没给「翻页的钥匙」", exposedCursor.includes("x-modu-next-cursor"), exposedCursor);

    /*
     * 方案 A 的闸门要经真 HTTP：代理层的 403 若在传输层被折叠成 500/200，页面就学不到「别这么问」。
     * 这里拿的是**浏览器实际会收到的那一串**（状态码 + 点名列的文案），不是异常对象。
     */
    const httpEqProbe = await get(`${DATA}?amount=eq.10.5`, "u-blind-amount");
    check(
      "H19b hidden 列的等值探测到 HTTP 还是 403（不是 200 空集、不是 500），文案点名列名",
      httpEqProbe.status === 403 && httpEqProbe.text.includes("HIDDEN_FIELD_FILTER") && httpEqProbe.text.includes("amount"),
      { status: httpEqProbe.status, text: httpEqProbe.text.slice(0, 160) },
    );

    const httpOrderProbe = await get(`${DATA}?order=amount:desc&select=qty`, "u-blind-amount");
    check("H19c hidden 列排序到 HTTP 还是 403 HIDDEN_FIELD_ORDER（有权限的用户同一条请求不受影响）", httpOrderProbe.status === 403 && httpOrderProbe.text.includes("HIDDEN_FIELD_ORDER"), { status: httpOrderProbe.status, text: httpOrderProbe.text.slice(0, 160) });

    const httpAllowedOrder = await get(`${DATA}?order=amount:desc&select=amount`, "u-all");
    check("H19d 同一条请求给有权限的用户照样 200 出数", httpAllowedOrder.status === 200 && JSON.parse(httpAllowedOrder.text).length > 0, { status: httpAllowedOrder.status, text: httpAllowedOrder.text.slice(0, 120) });

    const cursorList = await provider.getList({
      resource: "modu_app.sale",
      pagination: { mode: "server", currentPage: 1, pageSize: 2 },
      sorters: [{ field: "money", order: "asc" }],
      meta: { select: "id,money", cursor: String(EXPECT.hop1.cursor) },
    });
    check(
      "H20 provider 的 meta.cursor 走通整条链：拿到后面两行 + 下一个游标（页面只要把它写回状态）",
      cursorList.data.length === 2 && cursorList.data.every((row) => !hop1Ids.has(String(row.id))) && typeof cursorList.nextCursor === "string" && cursorList.nextCursor !== "",
      { rows: cursorList.data.map((row) => row.id), next: String(cursorList.nextCursor)?.slice(0, 12) },
    );

    const providerTail = await provider.getList({
      resource: "modu_app.sale",
      pagination: { mode: "server", currentPage: 1, pageSize: 5 },
      filters: [{ field: "region", operator: "eq", value: "west" }],
      sorters: [{ field: "money", order: "asc" }],
      meta: { select: "id,money" },
    });
    check("H21 provider 把「到底」读成空串游标（不是 undefined、不是随便一个串）：界面的「下一页」该灰就灰", providerTail.nextCursor === "" && providerTail.data.length === 2, { nextCursor: JSON.stringify(providerTail.nextCursor), rows: providerTail.data.length });

    /*
     * 页面（PageSpec v2 的 `resource.list`）才是最终用户。把 runtime 架在这台真 serve 上，
     * 用 `cursorFrom`/`cursorInto` 走一条两个游标 + 一次「到底后再点」的链。
     * provider 外面套一层计数器：断言「零请求」要靠它，不能靠日志好看。
     * west 只有 2 行（H17/H21 用的就是它），页长 2 → 第二跳必然是空页。
     */
    const { createSpecRuntime } = await import(`${coreSrc}/spec/runtime.ts`);
    const { QueryClient } = await import("@tanstack/query-core");
    let calls = 0;
    const countedProvider = {
      ...provider,
      getList: async (params) => {
        calls += 1;
        return provider.getList(params);
      },
    };
    const westIds = (EXPECT.tail.rows ?? []).map((row) => String(row.id));
    const listAction = {
      kind: "resource.list",
      resource: "modu_app.sale",
      filter: { region: "west" },
      sort: [{ field: "money", order: "asc" }],
      select: "id,money",
      pageSize: 2,
      into: "/rows",
      totalInto: "/total",
      cursorFrom: "/cursor",
      cursorInto: "/cursor",
    };
    const runtime = createSpecRuntime({
      spec: { version: 2, id: "agg-cursor", title: "游标链", root: "a", elements: { a: { type: "div" } } },
      queryClient: new QueryClient(),
      dataProvider: countedProvider,
      dataProviderName: "proj",
    });

    await runtime.run([listAction]);
    const hop1State = runtime.getState();
    check(
      "H22 页面第一跳不写游标也能拿到下一页的钥匙：/cursor 是服务端给的串，/total 是被过滤后的总数（2，不是全表）",
      (hop1State.rows ?? []).length === 2 && typeof hop1State.cursor === "string" && hop1State.cursor !== "" && hop1State.total === 2,
      { rows: (hop1State.rows ?? []).map((row) => row.id), cursor: String(hop1State.cursor).slice(0, 12), total: hop1State.total },
    );

    await runtime.run([listAction]);
    const hop2State = runtime.getState();
    check(
      "H23 同一个动作再跑一次就是下一页：行是空的（west 只有 2 行）、游标变空串，且没有退回第一页那 2 行",
      JSON.stringify((hop2State.rows ?? []).map((row) => row.id)) !== JSON.stringify(westIds) && (hop2State.rows ?? []).length === 0 && hop2State.cursor === "",
      { rows: (hop2State.rows ?? []).map((row) => row.id), cursor: JSON.stringify(hop2State.cursor) },
    );

    const callsAfterHop2 = calls;
    await runtime.run([listAction]);
    check(
      "H24 到底之后再点「下一页」= 零请求：空串游标是「链尾」，不是「还没开始」，绝不能被当成没游标而重取第一页",
      calls === callsAfterHop2 && JSON.stringify((runtime.getState().rows ?? []).map((row) => row.id)) === "[]" && runtime.getLog().some((line) => line.includes("游标已到链尾")),
      { calls, rows: runtime.getState().rows, log: runtime.getLog()[0] },
    );

    /*
     * 第三种状态（这条通道发不出游标 → provider 给 null）不能和「到底」混：
     * null 时必须照常读第一页，否则外部数据源的页面会永远停在空表。
     */
    const blindProvider = {
      ...provider,
      getList: async (params) => {
        calls += 1;
        return { ...(await provider.getList(params)), nextCursor: null };
      },
    };
    const blindRuntime = createSpecRuntime({
      spec: { version: 2, id: "agg-blind", title: "发不出游标", root: "a", elements: { a: { type: "div" } }, state: { cursor: null } },
      queryClient: new QueryClient(),
      dataProvider: blindProvider,
      dataProviderName: "proj",
    });
    const callsBeforeBlind = calls;
    await blindRuntime.run([listAction]);
    const blindState = blindRuntime.getState();
    check(
      "H25 状态里是 null（通道发不出游标）时照常读第一页——「到底」（空串）与「不知道」（null）是两件事，后者不该把页面钉死",
      calls === callsBeforeBlind + 1 && (blindState.rows ?? []).length === 2 && blindState.cursor === null,
      { calls: calls - callsBeforeBlind, rows: (blindState.rows ?? []).length, cursor: JSON.stringify(blindState.cursor) },
    );
  } catch (error) {
    check("H* 传输层链路可跑", false, error instanceof Error ? error.message : String(error));
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
}

// ---------------------------------------------------------------- 9. 指标卡的失败文案（P1-3 的界面那一半）

/*
 * §8 证明服务端会**显式拒**外部通道上的聚合形态；这一节证明界面把它说成边界而不是错误。
 * 判据是服务端返回的码，不是页面自己再查一遍数据源类型——通道能力只由代理裁决一次。
 * 纯函数在 proxyProvider（与 embed 的 EMBED_CELL_TEXT 同一落点），所以这里能在 Node 下断言，
 * 不必为验证把 React/antd 拖进门禁链。
 */
section("9. 界面文案：通道边界说得出口，且不折叠成 0");

{
  const { statFailureText, STAT_FAILURE_TEXT } = await import(`${coreSrc}/datasources/proxyProvider.ts`);
  const boundary = statFailureText(new Error("AGGREGATE_UNSUPPORTED_UPSTREAM：select 里的聚合形态只在本机项目库通道实现"));
  const other = statFailureText(new Error("500 Internal Server Error"));
  const noError = statFailureText(undefined);
  check("H26 服务端点名通道边界 → 文案说「不支持服务端聚合」，不是笼统的取数失败", boundary === STAT_FAILURE_TEXT.channelUnsupported && boundary.includes("不支持服务端聚合"), boundary);
  check("H27 其它失败保持原句，且两种文案都带着「不是 0」：取数失败 ≠ 一行都没有", other === STAT_FAILURE_TEXT.generic && other.includes("不是 0") && boundary.includes("不是 0"), { other, boundary });
  check("H28 没有错误对象也不抛（文案函数不许把界面弄崩成白屏）", typeof noError === "string" && noError !== "", noError);
}

// ---- G3 截断可见性（任务 G 主张 3，R2 风险关闭项）：截断结果不允许当全量呈现 ----
{
  const { truncationNotice } = await import(`${coreSrc}/spec/materials/notice.ts`);
  check("G3-1 总数已知且大于行数 → 「按当前页」脚注把局部说出口", truncationNotice(1200, 50) === "共 1200 行，按当前页显示前 50 行（截断，不是全量）", truncationNotice(1200, 50));
  check("G3-2 总数 ≤ 行数 → 不说废话（全量就是全量）", truncationNotice(50, 50) === null && truncationNotice(30, 50) === null, truncationNotice(50, 50));
  check("G3-3 总数未知但顶满页长 → 「总数未知」脚注（未知 ≠ 全量）", truncationNotice(null, 1000, 1000) === "总数未知，按当前页显示 1000 行（截断，不是全量）", truncationNotice(null, 1000, 1000));
  check("G3-4 总数未知且没顶满页长 → 无脚注（页长只是上限，没顶满就说截断是撒谎）", truncationNotice(null, 20, 1000) === null && truncationNotice(undefined, 20, 1000) === null, truncationNotice(null, 20, 1000));
  check("G3-5 空结果不 出脚注（「一行都没有」是事实不是截断）", truncationNotice(0, 0, 50) === null && truncationNotice(null, 0, 50) === null, truncationNotice(0, 0, 50));
  const contracts = await import(`${coreSrc}/spec/contracts/data.ts`);
  const tableProps = contracts.dataTableContract.props;
  check("G3-6 DataTable 契约带 total（缺省可空；$state 绑定 resource.list 的 totalInto）", "total" in tableProps.shape, Object.keys(tableProps.shape));
}

console.log(`\nagg 总数与聚合：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}
rmSync(tmp, { recursive: true, force: true });
