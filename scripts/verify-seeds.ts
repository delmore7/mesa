#!/usr/bin/env node
/**
 * 服务端种子导入门禁（docs/requirements/multi-app-and-real-tables-evaluation.md §3.7 P1 的验收形态）。
 *
 *   npm run verify:seeds
 *
 * 守的东西（待建 docs/requirements/local-prototype.md 的地基）：seeds 在 serve 启动时落进
 * 服务端项目库（modu_app.*），页面经 DataProxy 读同一张表——「写成功但界面不变」
 * 的旧裂缝由这里的纪律兜底。
 *
 * 断言（零网络；PGlite memory 隔离库）：
 *   S1 首次铺底按外键拓扑序：父表先于子表（字母序会排错，故子表名刻意以 a_ 开头）；
 *   S2 幂等：非刷新表二次导入跳过（表已有数据），**人工事实绝不被种子覆盖**——
 *      种子文件内容改了也一样，手工插入的行原样保留；
 *   S3 校验先于写入：列 typo / 未声明模型的种子表逐表跳过并给出原因，不阻断其它表；
 *   S4 参考表：只有种子文件显式 `{ refresh: true, rows }` 才重灌——指纹不变跳过、
 *      种子变则整表重灌（含清掉手插的行），指纹台账 modu_seed_state 同步更新；
 *      同一张表改回数组形态 = 未声明，种子变了也只首次铺底（绝不按表名 delete）；
 *   S5 只写 modu_app.*：导入过程不在其它 schema 建表；
 *   S6 铺底结果真的在库里（DataProxy 读的就是这批行——读写同源的冒烟）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

const { applySeeds } = await import(`${root}/modu-server/src/seedImport.ts`);
const { migrateProjectTables } = await import(`${root}/modu-server/src/projectDb.ts`);
const { PGlite } = await import("@electric-sql/pglite");
const { MODEL_APP_SCHEMA } = await import(`${root}/packages/core/src/models/types.ts`);

let passed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void | Promise<void>): void {
  if (fn.constructor?.name === "AsyncFunction") {
    queue = queue
      .then(() => Promise.resolve().then(fn))
      .then(
        () => {
          passed += 1;
          console.log(`  ✓ ${name}`);
        },
        (error) => {
          failures.push(name);
          console.log(`  ✗ ${name} -> ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    return;
  }
  try {
    (fn as () => void)();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name} -> ${error instanceof Error ? error.message : String(error)}`);
  }
}

let queue: Promise<void> = Promise.resolve();
function section(title: string): void {
  queue = queue.then(() => {
    console.log(`\n=== ${title} ===`);
  });
}

// ---------------------------------------------------------------- fixture 项目
//
// 模型刻意选了「字母序与拓扑序冲突」的形状：a_orders（子）按字母序排在 customers（父）
// 前面——S1 若退回字母序，先插子表就会撞外键（或把顺序错误静默带进运行时）。
// 外键按 shop 案例的姿势走**业务键**（code → customers.code），不引用隐式 uuid 主键：
// 种子行才有稳定的引用可写（隐式 id 由迁移生成，种子文件里不可预知）。
// snapshot 用 `{ refresh: true, rows }` 对象形态：可刷新是**文件显式声明**，不靠表名。

const tmp = mkdtempSync(path.join(tmpdir(), "modu-seeds-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu", "seeds"), { recursive: true });

const MODELS = [
  {
    version: 1,
    id: "customers",
    table: "customers",
    title: "客户",
    columns: [
      { name: "code", type: "string" as const, required: true, unique: true },
      { name: "name", type: "string" as const, required: true },
    ],
  },
  {
    version: 1,
    id: "a_orders",
    table: "a_orders",
    title: "订单",
    columns: [
      { name: "customer_code", type: "string" as const, required: true },
      { name: "amount", type: "integer" as const, required: true },
    ],
    relations: [{ column: "customer_code", references: { model: "customers", column: "code" } }],
  },
  {
    version: 1,
    id: "snapshot",
    table: "snapshot",
    title: "参考快照（可刷新）",
    columns: [
      { name: "metric", type: "string" as const, required: true },
      { name: "value", type: "integer" as const, required: true },
    ],
  },
];

const CUSTOMER_ROWS = [
  { code: "C-01", name: "海川纺织" },
  { code: "C-02", name: "华南印染" },
  { code: "C-03", name: "恒益水务" },
];
const ORDER_ROWS = [
  { customer_code: "C-01", amount: 1200 },
  { customer_code: "C-02", amount: 850 },
];
const SNAPSHOT_ROWS = [
  { metric: "ph", value: 7 },
  { metric: "turbidity", value: 3 },
];

/** 参考表必须显式声明；数组形态 = 只首次铺底 */
const SNAPSHOT_SEED = { refresh: true, rows: SNAPSHOT_ROWS };

function writeSeed(table: string, content: unknown): void {
  writeFileSync(path.join(projectDir, ".modu", "seeds", `${table}.json`), `${JSON.stringify(content, null, 2)}\n`);
}

writeFileSync(path.join(projectDir, ".modu", "models.json"), `${JSON.stringify(MODELS, null, 2)}\n`);
writeSeed("customers", CUSTOMER_ROWS);
writeSeed("a_orders", ORDER_ROWS);
writeSeed("snapshot", SNAPSHOT_SEED);

/** 单实例内存 PGlite 适配成 ProjectDb（与 projectDb.ts 的接口一致；测试里不复用 openProjectDb 的 dataDir 缓存） */
async function openMemoryDb() {
  const pg = await PGlite.create();
  await pg.exec(`create schema if not exists "${MODEL_APP_SCHEMA}"`);
  return {
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      pg.query<T>(sql, params) as Promise<{ rows: T[] }>,
    exec: (sql: string) => pg.exec(sql),
    transaction: async <T>(fn: (tx: never) => Promise<T>) => pg.transaction((tx) => fn(tx as never)) as Promise<T>,
    close: async () => {
      await pg.close();
    },
  };
}

const db = await openMemoryDb();

async function count(table: string): Promise<number> {
  const result = await db.query<{ count: string }>(`select count(*)::text as count from "${MODEL_APP_SCHEMA}"."${table}"`);
  return Number(result.rows[0]?.count ?? 0);
}

// ---------------------------------------------------------------- S1 首次铺底

section("S1 首次铺底：外键拓扑序 + 全量落库");

check("迁移后三张模型表都在 modu_app", async () => {
  const report = await migrateProjectTables(db, MODELS as never);
  assert.equal(report.applied > 0, true);
});

let first!: Awaited<ReturnType<typeof applySeeds>>;

check("首次导入：applied = 3+2+2 行", async () => {
  first = await applySeeds(db, MODELS as never, projectDir);
  assert.equal(first.applied, 7);
  assert.equal(first.skipped, 0);
});

check("铺底顺序按外键拓扑（customers 先于 a_orders，字母序会让 a_orders 抢先）", async () => {
  const appliedOrder = first.outcomes.filter((item) => item.applied !== undefined).map((item) => item.table);
  /*
   * 断言的是**偏序**（父先于子），不是某个全序：orderByRelations 是按批的 Kahn，
   * 每轮把整个 ready 批一次推出，独立表（snapshot 无外键）落在哪一批都合法。
   * 钉死全序会把「合法的拓扑序」判红，逼实现去迎合一个契约没要求的顺序。
   * 这条断言同时是非空转的：退回字母序会得到 a_orders 在 customers 之前，直接红。
   */
  assert.deepEqual([...appliedOrder].sort(), ["a_orders", "customers", "snapshot"]);
  assert.ok(
    appliedOrder.indexOf("customers") < appliedOrder.indexOf("a_orders"),
    `父表必须先于子表铺底，实际顺序：${appliedOrder.join(" → ")}`,
  );
});

check("铺底结果真的在库里（页面经 DataProxy 读的就是这批行）", async () => {
  assert.equal(await count("customers"), 3);
  assert.equal(await count("a_orders"), 2);
  assert.equal(await count("snapshot"), 2);
  const rows = await db.query<{ name: string }>(`select name from "${MODEL_APP_SCHEMA}"."customers" order by code`);
  assert.deepEqual(rows.rows.map((row) => row.name), CUSTOMER_ROWS.map((row) => row.name));
});

// ---------------------------------------------------------------- S2/S3 幂等 + 校验

section("S2 幂等：人工事实不被种子覆盖（种子改了也不覆盖）");

check("二次导入（种子未变）：非刷新表全部跳过", async () => {
  const again = await applySeeds(db, MODELS as never, projectDir);
  assert.equal(again.applied, 0);
  assert.equal(again.skipped, 3);
  assert.equal(again.outcomes.filter((item) => item.skipped?.includes("已有")).length, 2);
});

check("手插一行（人工事实）→ 改种子内容 → 再导入：行还在、总数不变", async () => {
  await db.query(`insert into "${MODEL_APP_SCHEMA}"."a_orders" (customer_code, amount) values ($1, $2)`, ["C-01", 999]);
  writeSeed("a_orders", [...ORDER_ROWS, { customer_code: "C-03", amount: 60 }]);
  const again = await applySeeds(db, MODELS as never, projectDir);
  const outcome = again.outcomes.find((item) => item.table === "a_orders");
  assert.equal(outcome?.skipped?.includes("已有"), true);
  assert.equal(await count("a_orders"), 3); // 2 种子 + 1 人工，新增的种子行没有进来
  const manual = await db.query<{ amount: number }>(
    `select amount from "${MODEL_APP_SCHEMA}"."a_orders" where customer_code = $1 and amount = 999`,
    ["C-01"],
  );
  assert.equal(manual.rows.length, 1);
});

section("S3 校验先于写入：typo / 幽灵表逐表跳过并给原因");

check("列 typo：整表跳过，理由点名列不在模型声明里", async () => {
  writeSeed("customers", [{ nam: "错列名" } as never]);
  const again = await applySeeds(db, MODELS as never, projectDir);
  const outcome = again.outcomes.find((item) => item.table === "customers");
  assert.equal(outcome?.applied, undefined);
  assert.equal(outcome?.skipped?.includes("nam"), true);
  writeSeed("customers", CUSTOMER_ROWS); // 还原，供后续轮次
});

check("幽灵表（模型未声明）：跳过且不影响其它表", async () => {
  writeSeed("ghost_table", [{ whatever: 1 }]);
  const again = await applySeeds(db, MODELS as never, projectDir);
  const outcome = again.outcomes.find((item) => item.table === "ghost_table");
  assert.equal(outcome?.applied, undefined);
  assert.match(String(outcome?.skipped), /ghost_table/);
  assert.equal(again.outcomes.length, 4); // 其它表照常被处理（customers/a_orders/snapshot/ghost_table）
});

// ---------------------------------------------------------------- S4 可刷新表

section("S4 参考表：显式声明才重灌，未声明时种子改了也不碰已有数据");

check("显式声明的参考表：指纹未变 → 跳过（不重复刷）", async () => {
  const again = await applySeeds(db, MODELS as never, projectDir);
  const outcome = again.outcomes.find((item) => item.table === "snapshot");
  assert.equal(outcome?.skipped?.includes("种子未变"), true);
  assert.equal(await count("snapshot"), 2);
});

check("种子变了：整表重灌，手插行被清掉（声明过的参考表语义），指纹台账同步", async () => {
  await db.query(`insert into "${MODEL_APP_SCHEMA}"."snapshot" (metric, value) values ($1, $2)`, ["manual", 42]);
  writeSeed("snapshot", { refresh: true, rows: [{ metric: "ph", value: 8 }] });
  const again = await applySeeds(db, MODELS as never, projectDir);
  const outcome = again.outcomes.find((item) => item.table === "snapshot");
  assert.equal(outcome?.applied, 1);
  assert.equal(await count("snapshot"), 1); // 手插的 manual 行没了——这是声明过的语义
  const state = await db.query<{ table_name: string; fingerprint: string }>(
    `select table_name, fingerprint from "${MODEL_APP_SCHEMA}"."modu_seed_state" where table_name = $1`,
    ["snapshot"],
  );
  assert.equal(state.rows.length, 1);
  // 再跑一次：新指纹已记档，回到「种子未变」分支
  const steady = await applySeeds(db, MODELS as never, projectDir);
  assert.equal(steady.outcomes.find((item) => item.table === "snapshot")?.skipped?.includes("种子未变"), true);
});

check("同一张表改回数组形态（未声明）：种子变了也只首次铺底，绝不按表名 delete", async () => {
  writeSeed("snapshot", [{ metric: "ph", value: 9 }]);
  const again = await applySeeds(db, MODELS as never, projectDir);
  const outcome = again.outcomes.find((item) => item.table === "snapshot");
  assert.equal(outcome?.applied, undefined);
  assert.equal(outcome?.skipped?.includes("已有"), true, String(outcome?.skipped));
  const rows = await db.query<{ value: number }>(
    `select value from "${MODEL_APP_SCHEMA}"."snapshot" where metric = $1`,
    ["ph"],
  );
  assert.equal(rows.rows[0]?.value, 8, "未声明 refresh 的表被重灌了——这正是要被禁掉的删除路径");
  writeSeed("snapshot", { refresh: true, rows: SNAPSHOT_ROWS }); // 还原
});

// ---------------------------------------------------------------- S5 边界

section("S5 只写 modu_app.*");

check("导入过程没有在其它 schema 建表", async () => {
  const tables = await db.query<{ table_schema: string; table_name: string }>(
    `select table_schema, table_name from information_schema.tables
      where table_schema not like 'pg_%' and table_schema <> 'information_schema'`,
  );
  const schemas = new Set(tables.rows.map((row) => row.table_schema));
  assert.deepEqual([...schemas], [MODEL_APP_SCHEMA]);
  const names = tables.rows.map((row) => row.table_name).sort();
  assert.deepEqual(names, ["a_orders", "customers", "modu_seed_state", "snapshot"]);
});

// ---------------------------------------------------------------- 收尾

queue = queue.then(async () => {
  await db.close();
  rmSync(tmp, { recursive: true, force: true });

  console.log(`\n${failures.length === 0 ? "✓" : "✗"} verify:seeds —— ${passed} 项通过，${failures.length} 项失败`);
  if (failures.length > 0) {
    for (const name of failures) console.log(`  ✗ ${name}`);
    process.exit(1);
  }
});
