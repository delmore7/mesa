/**
 * 项目模型 DSL 门禁（docs/requirements/project-model-and-programmability.md §4-B1）。
 *
 *   node --no-warnings scripts/verify-model.ts
 *
 * 断言（全部零网络；PGlite 用 memory:// 隔离库）：
 *   V1 模型 spec 校验：合法通过；坏 id / modu_ 保留前缀 / 重复列 / 声明隐式 id / 坏索引引用 / 坏外键 拒收
 *   V2 迁移规划（纯函数）：空库 → 建表全量；已有表加列（可空/带默认=safe；必填无默认=破坏性）；
 *      类型漂移与删列只报告；SQL 全部带白名单标识符
 *   V3 真库迁移：memory PGlite 应用 → 回读 = 幂等零步；SchemaMeta 与库列一致
 *   V4 CRUD 契约：create/getList(过滤+排序+分页)/getOne/update/deleteOne；未声明资源与未声明列被拒
 *   V5 写门禁：WRITABLE_DATA_SOURCE_KINDS 含 pglite；全程劫持 fetch 断言零网络
 *   V8 页面级乐观锁（v2.11 ⑤）：optimisticLock 校验 → 迁移自动加 version 列 →
 *      服务端写网关（DataProxy，PGlite 后端）更新 bump、不符 409、缺版本 422
 *   V9 存量数据安全：枚举外值/唯一索引重复值预检降级（不阻塞启动）+ 迁移前自动备份
 *   V10 枚举值集漂移（改 enumValues 会 drop+add）+ DSN 低锁 DDL（CONCURRENTLY /
 *      NOT VALID + VALIDATE）+ 既有表缺隐式 id 的告警
 *   V11 date 列按日历日字符串进出（Date 写入按本地日历日、读出不是 Date 瞬间）
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  MODEL_APP_SCHEMA,
  MODEL_COLUMN_TYPES,
  MODEL_VERSION_COLUMN,
  columnSqlType,
  pgTypeLabel,
  sqlTypeOf,
  validateModelSpec,
  type ModelSpec,
} from "../packages/core/src/models/types.ts";
import { planMigrations, planModelComments, type LiveSchema } from "../packages/core/src/models/migrate.ts";
import { modelStore } from "../packages/core/src/models/store.ts";
import {
  applyMigrationPlan,
  modelSchemas,
  modelTableOf,
  openProjectDatabase,
  readLiveSchema,
  setProjectDatabaseOpener,
  syncModelComments,
} from "../packages/core/src/models/db.ts";
import { createPgliteDataProvider } from "../packages/core/src/pglite/provider.ts";
import { WRITABLE_DATA_SOURCE_KINDS } from "../packages/core/src/datasources/operations.ts";
import type { SystemDatabase } from "../packages/core/src/system/database.ts";

/**
 * 内存库按 dataDir 缓存：模型运行时会在「迁移 → 播种 → 回读」之间多次要库，
 * 每次新建实例会得到三个互不相干的空库（PGlite 的 memory:// 不共享）。
 * 浏览器侧的 `openSystemDatabase` 以前做的就是这件事的缓存，它已随 idb 通道一起删除。
 */
const memoryDbs = new Map<string, Promise<SystemDatabase>>();
async function memoryDb(dataDir: string): Promise<SystemDatabase> {
  const existing = memoryDbs.get(dataDir);
  if (existing) return existing;
  const promise = (async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = await PGlite.create({ dataDir });
    return {
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        pg.query<T>(sql, params) as Promise<{ rows: T[] }>,
      transaction: <T>(fn: (tx: SystemDatabase) => Promise<T>) =>
        pg.transaction((tx) => fn(tx as unknown as SystemDatabase)),
    } satisfies SystemDatabase;
  })();
  memoryDbs.set(dataDir, promise);
  return promise;
}

let passed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void | Promise<void>): void {
  // async 用例「入队时才执行函数体」（同 verify-programmability，避免异步用例并发）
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
          console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    return;
  }
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
  }
}

let queue: Promise<void> = Promise.resolve();

async function main(): Promise<void> {
  console.log("V1. 模型 spec 校验");
  const goodModel: ModelSpec = {
    version: 1,
    id: "order",
    table: "orders",
    title: "订单",
    columns: [
      { name: "code", type: "string", required: true, unique: true, default: "ORD-001" },
      { name: "amount", type: "number" },
      { name: "status", type: "string", enumValues: ["draft", "paid"] },
      { name: "meta", type: "json" },
      { name: "paid_at", type: "datetime" },
    ],
    indexes: [{ columns: ["code"], unique: true }],
  };
  check("合法模型通过校验", () => {
    assert.equal(validateModelSpec(goodModel).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, softDelete: true }).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, softDelete: "yes" }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, softDelete: true, columns: [...goodModel.columns, { name: "deleted_at", type: "datetime" }] }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, columns: goodModel.columns.map((c, i) => i === 0 ? { ...c, label: "金额", ui: { widget: "number", width: 120 } } : c) }).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, columns: [{ ...goodModel.columns[0]!, label: "" }] }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, columns: [{ ...goodModel.columns[0]!, ui: { widget: 1 } }] }).ok, false);
    // 表/字段说明：字符串合法；非字符串拒收（说明会进 DB COMMENT，不能是数字/对象）
    assert.equal(validateModelSpec({ ...goodModel, note: "订单台账" }).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, note: 123 }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, columns: [{ ...goodModel.columns[0]!, note: "单据号" }] }).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, columns: [{ ...goodModel.columns[0]!, note: 123 }] }).ok, false);
    const computedColumn = { name: "display", type: "string" as const, computed: { expr: "row.code" } };
    assert.equal(validateModelSpec({ ...goodModel, columns: [...goodModel.columns, computedColumn] }).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, columns: [...goodModel.columns, { ...computedColumn, required: true }] }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, columns: [...goodModel.columns, computedColumn], indexes: [{ columns: ["display"] }] }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, columns: [...goodModel.columns, computedColumn], relations: [{ column: "display", references: { model: "order", column: "id" } }] }).ok, false);
    const labeled = { ...goodModel, columns: goodModel.columns.map((c, i) => i === 0 ? { ...c, label: "金额", ui: { widget: "number", width: 120 } } : c) };
    const labeledSchema = modelSchemas([labeled], "probe")[0];
    assert.equal(labeledSchema?.tables[0]?.columns.find((c) => c.name === "code")?.label, "金额");
  });
  check("坏 id / 保留前缀 / 重复列 / 隐式 id / 坏索引 / 坏外键 全部拒收", () => {
    assert.equal(validateModelSpec({ ...goodModel, id: "Bad-Id" }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, id: "modu_x" }).ok, false);
    assert.equal(
      validateModelSpec({ ...goodModel, columns: [...goodModel.columns, { name: "amount", type: "number" }] }).ok,
      false,
    );
    assert.equal(
      validateModelSpec({ ...goodModel, columns: [...goodModel.columns, { name: "id", type: "uuid" }] }).ok,
      false,
    );
    assert.equal(validateModelSpec({ ...goodModel, indexes: [{ columns: ["ghost"] }] }).ok, false);
    assert.equal(
      validateModelSpec({ ...goodModel, relations: [{ column: "ghost", references: { model: "x", column: "id" } }] }).ok,
      false,
    );
    assert.equal(validateModelSpec({ ...goodModel, columns: [] }).ok, false);
  });

  check("V1 optimisticLock 只认真布尔：true/false 通过，\"true\"/1/0 一律拒收", () => {
    // 与 decimal 越界同罪：写了个 1 以为开了乐观锁、实际没开，是把并发保护静默换成假象
    assert.equal(validateModelSpec({ ...goodModel, optimisticLock: true }).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, optimisticLock: false }).ok, true);
    assert.equal(validateModelSpec({ ...goodModel, optimisticLock: "true" }).ok, false);
    assert.equal(validateModelSpec({ ...goodModel, optimisticLock: 1 }).ok, false);
    const bad = validateModelSpec({ ...goodModel, optimisticLock: "yes" });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((error) => error.includes("optimisticLock")), JSON.stringify(bad.errors));
  });
  check("V1 乐观锁下 version 是引擎列（重复声明拒收）；未声明的模型写 version 仍合法", () => {
    const dup = validateModelSpec({
      ...goodModel,
      optimisticLock: true,
      columns: [...goodModel.columns, { name: MODEL_VERSION_COLUMN.name, type: "integer" }],
    });
    assert.equal(dup.ok, false);
    assert.ok(
      dup.errors.some((error) => error.includes(`"${MODEL_VERSION_COLUMN.name}"`)),
      JSON.stringify(dup.errors),
    );
    // 反向：没开锁的模型不受新功能反噬（version 只是普通列名）
    assert.equal(
      validateModelSpec({ ...goodModel, columns: [...goodModel.columns, { name: MODEL_VERSION_COLUMN.name, type: "integer" }] })
        .ok,
      true,
    );
  });

  // ---- H. decimal：精度是 spec 的一部分，写错就不能靠钳制糊过去 ----
  // 下面都摘掉 indexes：goodModel 的索引挂在 code 上，换掉 columns 会先撞上「索引引用不存在的列」
  const bareMoney = { ...goodModel, indexes: undefined };
  check("H decimal：带 precision/scale 通过；缺省也合法（= 不限制精度的 numeric）", () => {
    assert.equal(validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "decimal", precision: 18, scale: 2 }] }).ok, true);
    assert.equal(validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "decimal", precision: 18 }] }).ok, true);
    assert.equal(validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "decimal" }] }).ok, true);
    assert.equal(validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "decimal", precision: 18, scale: 18 }] }).ok, true);
  });
  check("H decimal：precision/scale 越界与非整数拒收（不静默钳制）", () => {
    for (const precision of [0, -1, 1001, 1.5]) {
      assert.equal(
        validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "decimal", precision }] }).ok,
        false,
        `precision=${precision} 应当被拒`,
      );
    }
    for (const scale of [-1, 1001, 2.5]) {
      assert.equal(
        validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "decimal", precision: 18, scale }] }).ok,
        false,
        `scale=${scale} 应当被拒`,
      );
    }
  });
  check("H decimal：scale > precision 拒收（numeric 存不下，PG 连表都建不出来）", () => {
    assert.equal(validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "decimal", precision: 4, scale: 6 }] }).ok, false);
  });
  check("H decimal：precision/scale 写在非 decimal 列上拒收（写了等于没写的那种错法）", () => {
    assert.equal(validateModelSpec({ ...bareMoney, columns: [{ name: "amount", type: "number", precision: 18, scale: 2 }] }).ok, false);
    assert.equal(validateModelSpec({ ...bareMoney, columns: [{ name: "qty", type: "integer", scale: 2 }] }).ok, false);
  });
  check("H 类型清单是单一常量：MODEL_COLUMN_TYPES 与 sqlTypeOf 同源，decimal 在册", () => {
    assert.ok(MODEL_COLUMN_TYPES.includes("decimal"));
    assert.equal(sqlTypeOf("decimal"), "numeric");
    assert.equal(columnSqlType({ type: "decimal", precision: 18, scale: 2 }), "numeric(18,2)");
    assert.equal(columnSqlType({ type: "decimal", precision: 18 }), "numeric(18,0)");
    assert.equal(columnSqlType({ type: "decimal" }), "numeric");
    assert.equal(columnSqlType({ type: "number", precision: 18, scale: 2 } as never), "double precision");
    // 每个在册类型都有映射（sqlTypeOf 的 switch 是穷尽的：漏一个就编译不过）
    for (const type of MODEL_COLUMN_TYPES) assert.ok(sqlTypeOf(type).length > 0, `${type} 没有 PG 映射`);
  });
  check("H 反向映射：pgTypeLabel 读回 numeric 的 typmod，且不被 float8 的 numeric_precision 带跑", () => {
    assert.equal(pgTypeLabel("numeric", null, { precision: 18, scale: 2 }), "numeric(18,2)");
    assert.equal(pgTypeLabel("numeric", null, { precision: null, scale: null }), "numeric");
    assert.equal(pgTypeLabel("float8", null, { precision: 53, scale: null }), "double precision");
  });

  console.log("V2. 迁移规划（纯函数）");
  const emptyLive: LiveSchema = { schemaExists: false, tables: new Map(), enumChecks: new Map() };

  // ---- M2M（P1）：声明 + 连接表 DDL + 双向列解析 ----
  console.log("V1b. N:M 关系（连接表 + 迁移）");
  const userModel: ModelSpec = {
    version: 1,
    id: "user",
    table: "users",
    title: "用户",
    columns: [{ name: "code", type: "string", required: true, unique: true }],
  };
  const taskModel: ModelSpec = {
    version: 1,
    id: "task",
    table: "tasks",
    title: "任务",
    columns: [{ name: "title", type: "string", required: true }],
    manyToMany: [{ name: "assignees", through: "task_assignees", fromColumn: "id", toModel: "user", toColumn: "code" }],
  };
  check("M2M：合法声明通过校验", () => {
    assert.equal(validateModelSpec(taskModel).ok, true);
  });
  check("M2M：坏 through / 坏 fromColumn / 坏 toModel / 重名 全部拒收", () => {
    assert.equal(validateModelSpec({ ...taskModel, manyToMany: [{ ...taskModel.manyToMany![0]!, through: "Bad-Name" }] }).ok, false);
    assert.equal(validateModelSpec({ ...taskModel, manyToMany: [{ ...taskModel.manyToMany![0]!, fromColumn: "ghost" }] }).ok, false);
    assert.equal(validateModelSpec({ ...taskModel, manyToMany: [{ ...taskModel.manyToMany![0]!, toModel: "Bad-Id" }] }).ok, false);
    assert.equal(
      validateModelSpec({ ...taskModel, manyToMany: [taskModel.manyToMany![0]!, taskModel.manyToMany![0]!] }).ok,
      false,
    );
  });
  check("M2M：连接表 DDL 含两列复合主键 + 两端 FK + 反向索引", () => {
    const plan = planMigrations([userModel, taskModel], emptyLive);
    const link = plan.steps.find((step) => step.kind === "create-link-table");
    assert.ok(link, JSON.stringify(plan.steps.map((step) => step.kind)));
    assert.ok(link!.sql.includes('"from_key" uuid not null'), link!.sql);
    assert.ok(link!.sql.includes('"to_key" character varying(255) not null'), link!.sql);
    assert.ok(link!.sql.includes('primary key ("from_key", "to_key")'), link!.sql);
    assert.ok(link!.sql.includes('references "modu_app"."users" ("code")'), link!.sql);
    assert.ok(plan.steps.some((step) => step.kind === "add-index" && step.detail.includes("连接表反向索引")), plan.steps);
  });
  check("空库：create schema + create table（含隐式 id / 外键 / 索引 / 枚举约束），全部 safe", () => {
    const plan = planMigrations(
      [{ ...goodModel, relations: [{ column: "paid_at", references: { model: "order", column: "paid_at" } }] }],
      emptyLive,
    );
    const kinds = plan.steps.map((step) => step.kind);
    assert.deepEqual(kinds, ["create-schema", "create-table", "add-index", "add-enum-check"]);
    const computedPlan = planMigrations(
      [{ ...goodModel, columns: [...goodModel.columns, { name: "display", type: "string", computed: { expr: "row.code" } }] }],
      emptyLive,
    );
    const computedCreate = computedPlan.steps.find((step) => step.kind === "create-table");
    assert.ok(computedCreate, JSON.stringify(computedPlan.steps.map((step) => step.kind)));
    assert.equal(computedCreate!.sql.includes('"display"'), false);

    assert.ok(plan.steps.every((step) => step.safety === "safe"));
    assert.ok(plan.steps[1]!.sql.includes(`"${MODEL_APP_SCHEMA}"."orders"`));
    assert.ok(plan.steps[1]!.sql.includes(`"id" uuid primary key default gen_random_uuid()`));
    assert.equal(plan.manual.length, 0);
  });
  check("已有表加列：可空=safe；必填带默认=safe；必填无默认=破坏性（只报告）", () => {
    const live: LiveSchema = {
      schemaExists: true,
      enumChecks: new Map(),
      tables: new Map([
        [
          "orders",
          {
            columns: new Map([
              ["id", { pgType: "uuid", nullable: false, hasDefault: true }],
              ["code", { pgType: "character varying(255)", nullable: false, hasDefault: false }],
              ["amount", { pgType: "double precision", nullable: true, hasDefault: false }],
            ]),
            indexes: new Set(),
          },
        ],
      ]),
    };
    const plan = planMigrations(
      [
        {
          ...goodModel,
          columns: [
            ...goodModel.columns,
            { name: "remark", type: "text" },
            { name: "level", type: "integer", required: true, default: 1 },
            { name: "owner", type: "string", required: true },
          ],
        },
      ],
      live,
    );
    const safeSqls = plan.steps.filter((step) => step.kind === "add-column").map((step) => step.sql);
    // 缺失列共 6：status/meta/paid_at/remark/level 走 safe（5 条），owner（必填无默认）进 manual
    assert.equal(safeSqls.length, 5);
    assert.ok(safeSqls.some((sql) => sql.includes(`add column "remark" text`)));
    assert.ok(safeSqls.some((sql) => sql.includes(`add column "level" integer not null default 1`)));
    assert.equal(plan.manual.length, 1);
    assert.ok(plan.manual[0]!.detail.includes('"owner"'));
  });
  check("类型漂移与 spec 删列：只报告，永不 drop", () => {
    const live: LiveSchema = {
      schemaExists: true,
      enumChecks: new Map(),
      tables: new Map([
        [
          "orders",
          {
            columns: new Map([
              ["id", { pgType: "uuid", nullable: false, hasDefault: true }],
              ["code", { pgType: "integer", nullable: false, hasDefault: false }],
              ["ghost_col", { pgType: "text", nullable: true, hasDefault: false }],
            ]),
            indexes: new Set(),
          },
        ],
      ]),
    };
    const plan = planMigrations([goodModel], live);
    assert.equal(plan.manual.filter((step) => step.kind === "report-only").length, 1);
    assert.ok(plan.warnings.some((warning) => warning.includes("ghost_col")));
    assert.ok(!plan.steps.some((step) => step.sql.toLowerCase().includes("drop column")));
  });

  /*
   * V2 乐观锁列的规划（v2.11 ⑤）：建表与补列是两条拼 SQL 的路径，
   * 只测一条就会让「已有表后来才声明乐观锁」长出另一套 DDL。
   */
  const lockModel: ModelSpec = {
    version: 1,
    id: "lock_doc",
    table: "lock_docs",
    title: "乐观锁文档",
    columns: [{ name: "title", type: "string" }],
    optimisticLock: true,
  };
  const lockLiveOf = (withVersion: boolean): LiveSchema => ({
    schemaExists: true,
    enumChecks: new Map(),
    tables: new Map([
      [
        "lock_docs",
        {
          columns: new Map([
            ["id", { pgType: "uuid", nullable: false, hasDefault: true }],
            ["title", { pgType: "character varying(255)", nullable: true, hasDefault: false }],
            ...(withVersion
              ? ([[MODEL_VERSION_COLUMN.name, { pgType: "integer", nullable: false, hasDefault: true }]] as [
                  string,
                  { pgType: string; nullable: boolean; hasDefault: boolean },
                ][])
              : []),
          ]),
          indexes: new Set(),
        },
      ],
    ]),
  });
  check("V8 规划：optimisticLock 建表 DDL 自动含 \"version\" integer not null default 1", () => {
    const step = planMigrations([lockModel], emptyLive).steps.find((s) => s.kind === "create-table")!;
    assert.ok(step.safety === "safe");
    assert.ok(
      step.sql.includes(`"${MODEL_VERSION_COLUMN.name}" integer not null default 1`),
      step.sql,
    );
    assert.ok(step.detail.includes(MODEL_VERSION_COLUMN.name), step.detail);
  });
  check("V8 规划：已有表声明乐观锁 → 补列为 safe（存量行回填 1），且只发一次", () => {
    const plan = planMigrations([lockModel], lockLiveOf(false));
    const adds = plan.steps.filter((s) => s.kind === "add-column");
    assert.equal(adds.length, 1, JSON.stringify(plan.steps));
    assert.equal(adds[0]!.safety, "safe");
    assert.ok(
      adds[0]!.sql.includes(`add column "${MODEL_VERSION_COLUMN.name}" integer not null default 1`),
      adds[0]!.sql,
    );
  });
  check("V8 规划：库已有 version → 幂等零步，且不误报「spec 已移除的列」", () => {
    const plan = planMigrations([lockModel], lockLiveOf(true));
    assert.equal(plan.steps.length, 0, JSON.stringify(plan.steps));
    assert.equal(plan.manual.length, 0);
    assert.ok(!plan.warnings.some((w) => w.includes(MODEL_VERSION_COLUMN.name)), JSON.stringify(plan.warnings));
  });
  check("V8 规划：未声明 optimisticLock 的模型逐字不变（不加列、version 当普通列）", () => {
    const plan = planMigrations([{ ...lockModel, optimisticLock: undefined }], emptyLive);
    const step = plan.steps.find((s) => s.kind === "create-table")!;
    assert.ok(!step.sql.includes(`"${MODEL_VERSION_COLUMN.name}"`), step.sql);
    const existing = planMigrations([{ ...lockModel, optimisticLock: false }], lockLiveOf(false));
    assert.equal(existing.steps.length, 0, JSON.stringify(existing.steps));
  });

  check("H decimal：DDL 带 typmod（建表与加列两条路径同一个来源）", () => {
    const money: ModelSpec = {
      version: 1,
      id: "money",
      table: "money",
      title: "金额",
      columns: [
        { name: "amount", type: "decimal", precision: 18, scale: 2 },
        { name: "unit_price", type: "decimal" },
      ],
    };
    const create = planMigrations([money], emptyLive).steps.find((step) => step.kind === "create-table")!;
    assert.ok(create.sql.includes('"amount" numeric(18,2)'), create.sql);
    assert.ok(create.sql.includes('"unit_price" numeric'), create.sql);
    // 已有表补列走的是另一条拼 SQL 的路径：漏改它就会加出一个不限制精度的 numeric，
    // 而页面以为自己在存 18,2。
    const existing = planMigrations(
      [{ ...money, table: "orders" }],
      {
        schemaExists: true,
        enumChecks: new Map(),
        tables: new Map([["orders", { columns: new Map([["id", { pgType: "uuid", nullable: false, hasDefault: true }]]), indexes: new Set() }]]),
      },
    ).steps.find((step) => step.kind === "add-column")!;
    assert.ok(existing.sql.includes('add column "amount" numeric(18,2)'), existing.sql);
  });
  check("H number → decimal 判破坏性、只给注释不给 DDL（引擎绝不自动改钱的类型）", () => {
    const live: LiveSchema = {
      schemaExists: true,
      enumChecks: new Map(),
      tables: new Map([
        [
          "orders",
          {
            columns: new Map([
              ["id", { pgType: "uuid", nullable: false, hasDefault: true }],
              ["amount", { pgType: "double precision", nullable: true, hasDefault: false }],
            ]),
            indexes: new Set(),
          },
        ],
      ]),
    };
    const plan = planMigrations(
      [{ ...goodModel, columns: [{ name: "amount", type: "decimal", precision: 18, scale: 2 }] }],
      live,
    );
    const drift = plan.manual.filter((step) => step.sql.includes('alter column "amount"'));
    assert.equal(drift.length, 1);
    assert.equal(drift[0]!.safety, "breaking");
    assert.ok(drift[0]!.sql.startsWith("--"), "破坏性步骤必须是注释掉的 SQL，不会被执行");
    assert.ok(
      drift[0]!.detail.includes("modu backup") && drift[0]!.detail.includes("modu model migrate"),
      drift[0]!.detail,
    );
    assert.ok(!plan.steps.some((step) => step.sql.includes("alter column")), "safe 步骤里不能出现改类型");
    // spec 删列/改类型都不落 DDL：这一步保证「报告」不会变成「顺手执行」
    assert.ok(!plan.steps.some((step) => step.sql.toLowerCase().includes("drop column")));
  });

  console.log("V3/V4/V5. 真库迁移 + CRUD 契约（memory PGlite，零网络）");
  // 零网络：劫持 fetch，任何出网都算失败
  let networkCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => {
    networkCalls += 1;
    throw new Error(`verify:model 期间发生了网络请求：${String(args[0])}`);
  }) as typeof fetch;

  try {
    // 注入隔离库
    const dataDir = `memory://verify-model-${Date.now()}`;
    setProjectDatabaseOpener(async () => ({ db: await memoryDb(dataDir) }));

    // 注册模型（provider 的资源解析读 modelStore）
    modelStore.upsert(goodModel);
    modelStore.upsert({
      version: 1,
      id: "order_item",
      table: "order_items",
      title: "订单明细",
      columns: [{ name: "order_id", type: "uuid", required: true }, { name: "qty", type: "integer", default: 1 }],
      relations: [{ column: "order_id", references: { model: "order", column: "id" } }],
    });
    /*
     * 钱的表：decimal 的三种形态（带精度/带精度缺标度/不限制）与 double 并排放，
     * 「回读后规划零差异」就是类型映射双射的证据；下面还有往返与累加的实测。
     */
    modelStore.upsert({
      version: 1,
      id: "money",
      table: "money",
      title: "金额",
      columns: [
        { name: "code", type: "string", required: true },
        { name: "amount", type: "decimal", precision: 18, scale: 2 },
        { name: "rate", type: "decimal", precision: 10 },
        { name: "exact", type: "decimal" },
        { name: "legacy", type: "number" },
      ],
    });

    const db = await openProjectDatabase();
    const firstPlan = planMigrations(modelStore.list(), await readLiveSchema(db));
    const applied = await applyMigrationPlan(db, firstPlan);
    check("V3 真库：全量迁移成功（含 FK 建表）", () => {
      assert.ok(applied > 0);
    });

    const secondPlan = planMigrations(modelStore.list(), await readLiveSchema(db));
    check("V3 幂等：回读后规划为零步", () => {
      assert.equal(secondPlan.steps.length, 0);
      assert.equal(secondPlan.manual.length, 0);
    });

    // ---- V3c. 说明（models.json 的 note/label）→ 数据库 COMMENT ----
    check("V3c 表/字段说明同步为 PG COMMENT（幂等 + 变更覆盖 + 手工注释不误删）", async () => {
      const commentModel: ModelSpec = {
        version: 1,
        id: "comment_demo",
        table: "comment_demo",
        title: "说明演示",
        note: "表备注",
        columns: [
          { name: "code", type: "string", required: true, note: "业务编码说明" },
          { name: "tagged", type: "string", label: "只有标签" },
          { name: "bare", type: "string" },
        ],
      };
      await applyMigrationPlan(db, planMigrations([commentModel], await readLiveSchema(db)));
      const before = await readLiveSchema(db);
      assert.ok(planModelComments([commentModel], before).length > 0, "迁移后应先规划出 COMMENT");
      const first = await syncModelComments(db, [commentModel]);
      assert.ok(first > 0, `首次同步应写 COMMENT（实际 ${first}）`);

      const live1 = await readLiveSchema(db);
      assert.equal(live1.tables.get("comment_demo")?.comment, "说明演示 · 表备注");
      assert.equal(live1.tables.get("comment_demo")?.columns.get("code")?.comment, "业务编码说明");
      assert.equal(live1.tables.get("comment_demo")?.columns.get("tagged")?.comment, "只有标签");
      assert.equal(live1.tables.get("comment_demo")?.columns.get("bare")?.comment, undefined);
      assert.ok(live1.tables.get("comment_demo")?.columns.get("id")?.comment, "引擎主键列也该有说明");

      // 幂等：说明没变就不重发
      assert.equal(planModelComments([commentModel], live1).length, 0, "说明一致时不该再发 COMMENT");
      assert.equal(await syncModelComments(db, [commentModel]), 0);

      // 改说明：覆盖库里的旧注释（模型是权威源）
      const changed: ModelSpec = {
        ...commentModel,
        note: "新表备注",
        columns: commentModel.columns.map((column) => (column.name === "code" ? { ...column, note: "新编码说明" } : column)),
      };
      assert.equal(await syncModelComments(db, [changed]), 2, "表说明 + 列说明各一条");
      const live2 = await readLiveSchema(db);
      assert.equal(live2.tables.get("comment_demo")?.comment, "说明演示 · 新表备注");
      assert.equal(live2.tables.get("comment_demo")?.columns.get("code")?.comment, "新编码说明");

      // spec 没说明的列：不清空手工注释（只增不减）
      await db.query(`comment on column "${MODEL_APP_SCHEMA}"."comment_demo"."bare" is '手工注释'`);
      assert.equal(await syncModelComments(db, [changed]), 0);
      const live3 = await readLiveSchema(db);
      assert.equal(live3.tables.get("comment_demo")?.columns.get("bare")?.comment, "手工注释");
    });

    check("V3b M2M 真库：连接表建表 + 幂等 + 两列可写 + 内省可见", async () => {
      const m2mModels = [userModel, taskModel];
      const plan = planMigrations(m2mModels, await readLiveSchema(db));
      assert.ok(plan.steps.some((step) => step.kind === "create-link-table"), JSON.stringify(plan.steps.map((step) => step.kind)));
      await applyMigrationPlan(db, plan);
      const live = await readLiveSchema(db);
      assert.ok(live.tables.get("task_assignees"), "连接表没建出来");
      assert.equal(planMigrations(m2mModels, live).steps.length, 0, "回读后连接表还有步骤 = 幂等失败");

      await db.query("insert into modu_app.users (code) values ('u1')");
      const insertedTask = await db.query<{ id: string }>("insert into modu_app.tasks (title) values ('t1') returning id");
      await db.query("insert into modu_app.task_assignees (from_key, to_key) values ($1, $2)", [
        insertedTask.rows[0]!.id,
        "u1",
      ]);
      const rows = await db.query<{ from_key: string; to_key: string }>("select from_key, to_key from modu_app.task_assignees");
      assert.equal(rows.rows.length, 1);
      assert.equal(rows.rows[0]!.to_key, "u1");

      const linkTarget = modelTableOf(m2mModels, "modu_app.task_assignees");
      assert.ok(linkTarget, "modelTableOf 不认识连接表");
      assert.deepEqual(linkTarget!.columns.map((column) => column.name), ["from_key", "to_key"]);
      const schemaTables = modelSchemas(m2mModels, "pglite")[0]!.tables;
      assert.ok(schemaTables.some((table) => table.name === "task_assignees" && table.primaryKey.length === 2));
    });

    check("V3 SchemaMeta 与库列一致", async () => {
      const live = await liveColumns(db, "orders");
      const meta = modelSchemas(modelStore.list(), "pglite")[0]!.tables.find((table) => table.name === "orders")!;
      assert.ok(live.has("id") && live.has("code") && live.has("status"));
      assert.equal(meta.schema, MODEL_APP_SCHEMA);
      assert.ok(meta.columns.some((column) => column.name === "status" && column.enumValues?.length === 2));
    });

    /*
     * 双射的实测形态：不靠手写的「类型对照表」自证，而是让真库把 DDL 读回来比对。
     * `回读后规划零差异`（V3 幂等）已经覆盖全部模型，这里把 decimal 单独点名，
     * 因为它的 typmod（numeric_precision / numeric_scale）是这一轮新读回来的字段。
     */
    check("H 双射实测：decimal 三种形态建完读回，标签与 spec 生成的 DDL 逐字相同", async () => {
      const live = await readLiveSchema(db);
      const moneyLive = live.tables.get("money");
      assert.ok(moneyLive, "money 表没建出来（迁移步骤漏了？）");
      const moneyModel = modelStore.list().find((model) => model.id === "money")!;
      for (const column of moneyModel.columns) {
        assert.equal(moneyLive!.columns.get(column.name)?.pgType, columnSqlType(column), `列 ${column.name}`);
      }
      assert.equal(moneyLive!.columns.get("amount")?.pgType, "numeric(18,2)");
      assert.equal(moneyLive!.columns.get("rate")?.pgType, "numeric(10,0)");
      assert.equal(moneyLive!.columns.get("exact")?.pgType, "numeric");
      assert.equal(planMigrations([moneyModel], live).steps.length, 0, "回读后还有步骤 = 双向映射不一致");
    });

    const provider = createPgliteDataProvider();
    const resource = `${MODEL_APP_SCHEMA}.orders`;
    const created = await provider.create({ resource, variables: { code: "ORD-1", amount: 9.5, status: "draft", meta: { a: 1 } } });
    check("V4 create：返回生成的主键", () => {
      const row = (created as { data: Record<string, unknown> }).data;
      assert.ok(typeof row.id === "string" && row.id.length > 20);
      assert.equal(row.code, "ORD-1");
    });

    await provider.create({ resource, variables: { code: "ORD-2", amount: 20, status: "paid" } });
    const list = await provider.getList({
      resource,
      filters: [{ field: "status", operator: "eq", value: "paid" }],
      sorters: [{ field: "code", order: "desc" }],
      pagination: { currentPage: 1, pageSize: 10, mode: "server" },
    });
    check("V4 getList：过滤/排序/计数", () => {
      assert.equal(list.total, 1);
      assert.equal((list.data[0] as Record<string, unknown>).code, "ORD-2");
    });

    const paged = await provider.getList({ resource, pagination: { currentPage: 1, pageSize: 1, mode: "server" } });
    check("V4 getList：分页（total 与行数解耦）", () => {
      assert.equal(paged.data.length, 1);
      assert.equal(paged.total, 2);
    });

    const id = String((created as { data: Record<string, unknown> }).data.id);
    await provider.update({ resource, id, variables: { status: "paid", amount: 12 } });
    const after = await provider.getOne({ resource, id });
    check("V4 update + getOne", () => {
      assert.equal((after as { data: Record<string, unknown> }).data.status, "paid");
      assert.equal((after as { data: Record<string, unknown> }).data.amount, 12);
    });

    const refused = await provider
      .getList({ resource: `${MODEL_APP_SCHEMA}.ghost_table` })
      .then(() => "allowed" as const)
      .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
    check("V4 未声明资源被拒", () => {
      assert.ok(String(refused).includes("没有模型资源"));
    });

    const badColumn = await provider
      .getList({ resource, filters: [{ field: "hacker", operator: "eq", value: "1" }] })
      .then(() => "allowed" as const)
      .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
    check("V4 未声明列被拒（SQL 注入面收口）", () => {
      assert.ok(String(badColumn).includes("hacker"));
    });

    await provider.deleteOne({ resource, id });
    const afterDelete = await provider.getList({ resource });
    check("V4 deleteOne", () => {
      assert.equal(afterDelete.total, 1);
    });

    /*
     * 白名单用 deepEqual 钉死（不是逐条 has）：多一条即红。
     * `proxy` 是铁律 2 v2.11 ① 追认的第 3 条——它放行的是「浏览器 → serve 数据代理」，
     * 写请求全部落到服务端写网关（数据源白名单 → casbin → 资源 ACL → 字段策略 → 审计），
     * 与「前端直连数据源写入仍被禁止」不矛盾；移出集合即回滚到命令管道唯一通道。
     */
    check("V5 写门禁白名单恰为 mock|pglite|proxy（铁律 2 v2.5 + v2.11 ① 追认）", () => {
      assert.deepEqual([...WRITABLE_DATA_SOURCE_KINDS].sort(), ["mock", "pglite", "proxy"]);
      assert.ok(!WRITABLE_DATA_SOURCE_KINDS.has("postgrest"));
      assert.ok(!WRITABLE_DATA_SOURCE_KINDS.has("rest"));
      assert.ok(!WRITABLE_DATA_SOURCE_KINDS.has("jsondir")); // jsondir 恒只读（datasources.md §3.5）
    });

    check("V5 写门禁按数据源判定：proxy 放行、真实源与未知名一律拒（安全默认）", async () => {
      const { isWritableDataSource } = await import("../packages/core/src/datasources/writeGate.ts");
      const { dataSourceStore } = await import("../packages/core/src/datasources/store.ts");
      dataSourceStore.upsert({ id: "gate-proxy", kind: "proxy", label: "serve 数据代理", baseUrl: "http://127.0.0.1:5199" } as never);
      dataSourceStore.upsert({ id: "gate-crmsql", kind: "postgrest", label: "客户库", baseUrl: "https://crm.example.com" } as never);
      assert.equal(isWritableDataSource("gate-proxy"), true, "proxy 在集合内（写经服务端网关）");
      assert.equal(isWritableDataSource("gate-crmsql"), false, "真实接入源不得因 proxy 追认而被放行");
      assert.equal(isWritableDataSource("gate-nope"), false, "查无此源 = 拒");
    });

    // ---- V6. 种子契约（project-model doc §2.5，2026-10-31）----
    const { validateSeed, applySeed } = await import("../packages/core/src/models/seed.ts");
    check("V6 种子校验：合法行通过 + 列收敛到模型声明", () => {
      const verdict = validateSeed(modelStore.list(), "orders", [
        { code: "SEED-1", amount: 1.5 },
        { code: "SEED-2" },
      ]);
      assert.equal(verdict.ok, true);
      assert.equal(verdict.rows?.length, 2);
    });
    check("V6 种子校验：未声明列拒收（防 typo 漏数据）", () => {
      const verdict = validateSeed(modelStore.list(), "orders", [{ code: "S1", ghost: 1 }]);
      assert.equal(verdict.ok, false);
      assert.ok(verdict.errors.some((error) => error.includes("ghost")));
    });
    check("V6 种子校验：没有对应模型的表拒收", () => {
      const verdict = validateSeed(modelStore.list(), "nope", []);
      assert.equal(verdict.ok, false);
    });
    // orders 表 V4 已写过数据 → 种子应整表跳过（幂等：表非空不铺）
    const seedSkipped = await applySeed(db, modelStore.list(), "orders", [{ code: "SEED-X", amount: 9 }]);
    check("V6 种子幂等：表非空整表跳过", () => {
      assert.equal(seedSkipped.skipped !== undefined, true);
    });
    // 空表 order_items：种子应插入且行数正确（order_id 是必填 + FK，种子行带上现存订单的 id）
    const remainingOrders = await provider.getList({ resource });
    const seedOrderId = String((remainingOrders.data[0] as Record<string, unknown>).id);
    const seedApplied = await applySeed(db, modelStore.list(), "order_items", [
      { order_id: seedOrderId, qty: 3 },
      { order_id: seedOrderId, qty: 5 },
    ]);
    check("V6 种子插入：空表铺底成功", () => {
      assert.equal(seedApplied.inserted, 2);
    });
    const seeded = await provider.getList({ resource: `${MODEL_APP_SCHEMA}.order_items` });
    check("V6 种子插入：provider 能查到种子行", () => {
      assert.equal(seeded.total, 2);
    });
    const seedAgain = await applySeed(db, modelStore.list(), "order_items", [{ qty: 99 }]);
    check("V6 种子幂等：第二次应用跳过（不翻倍）", () => {
      assert.equal(seedAgain.skipped !== undefined, true);
    });

    // json 列的三态纪律（2026-10-31 实测补）：种子里的裸字符串 "UNKNOWN" 必须先序列化成
    // JSON 字符串再进 jsonb，否则 PGlite 按 JSON 字面量解析报 22P02（趋势动物 strength 列的真实故障）。
    // 按 id 取，不用 list()[0]：modelStore 是按 id 排序的，加一个新模型会把它顶到首位（money 就排在 order 前）
    const jsonModel = { ...modelStore.get("order")!, table: "order_json_probe", id: "order_json_probe" };
    const { migrateProjectModels: migrateProbe } = await import("../packages/core/src/models/db.ts");
    await migrateProbe([jsonModel], { appId: "verify-model" });
    const jsonSeeded = await applySeed(db, [jsonModel], "order_json_probe", [
      { code: "J-1", meta: "UNKNOWN" },
      { code: "J-2", meta: { nested: true } },
    ]);
    check("V6 种子 json 列：裸字符串转 JSON 字符串 + 对象序列化（不触发 22P02）", () => {
      assert.equal(jsonSeeded.inserted, 2);
    });
    const jsonRows = await db.query<{ code: string; meta: unknown }>(
      `select code, meta from "${MODEL_APP_SCHEMA}"."order_json_probe" order by code`,
    );
    check("V6 种子 json 列：'UNKNOWN' 存成 JSON 字符串、对象存成 JSON 对象", () => {
      const first = jsonRows.rows.find((row) => row.code === "J-1");
      const second = jsonRows.rows.find((row) => row.code === "J-2");
      assert.equal(first?.meta, "UNKNOWN");
      assert.deepEqual(second?.meta, { nested: true });
    });

    // ---- H. numeric 的往返一律字符串（任务 H 的存在理由）----
    const moneyResource = `${MODEL_APP_SCHEMA}.money`;
    // 21 位有效数字：任何一步过 JS double 都会被吃成 0.1，肉眼可见
    const EXACT_IN = "0.100000000000000000005";
    const moneyCreated = await provider.create({
      resource: moneyResource,
      variables: { code: "M-1", amount: "0.10", rate: "12345", exact: EXACT_IN, legacy: EXACT_IN },
    });
    const moneyId = String((moneyCreated as { data: Record<string, unknown> }).data.id);
    const moneyRow = (await provider.getOne({ resource: moneyResource, id: moneyId })) as { data: Record<string, unknown> };
    check("H 往返：numeric 出参是字符串，不是 number（Number() 一旦出现在这一路上就作废）", () => {
      assert.equal(typeof moneyRow.data.exact, "string", `exact 的类型是 ${typeof moneyRow.data.exact}`);
      assert.equal(moneyRow.data.exact, EXACT_IN, `读回来变成了 ${String(moneyRow.data.exact)}`);
      assert.equal(typeof moneyRow.data.amount, "string");
      assert.equal(moneyRow.data.amount, "0.10");
      // 同一行的 double 列就是对照组：它已经变成 number 且精度没了
      assert.equal(typeof moneyRow.data.legacy, "number");
      assert.notEqual(String(moneyRow.data.legacy), EXACT_IN);
      console.log(`  · 原始 JSON（左 numeric / 右 double）：${JSON.stringify({ exact: moneyRow.data.exact, legacy: moneyRow.data.legacy })}`);
    });

    let roundTrip = EXACT_IN;
    for (let i = 0; i < 10; i += 1) {
      await provider.update({ resource: moneyResource, id: moneyId, variables: { exact: roundTrip, amount: "0.10" } });
      const again = (await provider.getOne({ resource: moneyResource, id: moneyId })) as { data: Record<string, unknown> };
      roundTrip = String(again.data.exact);
    }
    check("H 往返 10 次：写回再读回，字符串逐字不变（不失真、不缩成 0.1）", () => {
      assert.equal(roundTrip, EXACT_IN);
    });

    for (let i = 0; i < 10; i += 1) {
      await provider.create({ resource: moneyResource, variables: { code: "ADD", amount: "0.1", legacy: 0.1 } });
    }
    const sums = await db.query<{ s_numeric: string; s_double: number }>(
      `select sum(amount) as s_numeric, sum(legacy) as s_double from "${MODEL_APP_SCHEMA}"."money" where code = 'ADD'`,
    );
    check("H 累加：10 个 0.1 在 numeric 上正好 1.00，在 double 上是 0.9999999999999999", () => {
      assert.equal(String(sums.rows[0]?.s_numeric), "1.00", `numeric 合计=${String(sums.rows[0]?.s_numeric)}`);
      assert.notEqual(sums.rows[0]?.s_double, 1, "double 对照组居然精确了——说明这行没测到东西");
      console.log(`  · 原始 JSON（10×0.1 合计）：${JSON.stringify(sums.rows[0])}`);
    });

    const overflow = await provider
      .create({ resource: moneyResource, variables: { code: "OVER", amount: "12345678901234567890.5" } })
      .then(() => null)
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    check("H 越界：超出 numeric(18,2) 的值报错，不四舍五入存进去（静默改数比失败更糟）", async () => {
      assert.ok(overflow !== null, "溢出没报错");
      assert.ok(/22003|overflow/i.test(overflow ?? ""), String(overflow));
      const kept = await provider.getList({ resource: moneyResource, filters: [{ field: "code", operator: "eq", value: "OVER" }] });
      assert.equal(kept.total, 0);
    });

    // ---- V7. 运行时自动迁移（workbench 启动期，project-model doc §2.5）----
    const { ensureModelRuntime, modelsRuntimeStore, resetModelRuntimeForTest } = await import(
      "../packages/core/src/models/runtime.ts"
    );
    // 新隔离库 + 新模型（未迁移）：ensureModelRuntime 应自动建表
    const dataDir2 = `memory://verify-model-runtime-${Date.now()}`;
    setProjectDatabaseOpener(async () => ({ db: await memoryDb(dataDir2) }));
    resetModelRuntimeForTest();
    check("V7 初始状态：idle（未迁移）", () => {
      assert.equal(modelsRuntimeStore.getSnapshot().status, "idle");
    });
    await ensureModelRuntime();
    check("V7 自动迁移：状态 ready", () => {
      assert.equal(modelsRuntimeStore.getSnapshot().status, "ready");
      assert.ok(modelsRuntimeStore.getSnapshot().applied > 0);
    });
    const runtimeDb = await openProjectDatabase();
    const runtimePlan = planMigrations(modelStore.list(), await readLiveSchema(runtimeDb));
    check("V7 自动迁移：库结构与声明一致（幂等零步）", () => {
      assert.equal(runtimePlan.steps.length, 0);
      assert.equal(runtimePlan.manual.length, 0);
    });
    // provider 在自动迁移后立即可 CRUD（ready 门不阻塞）
    const runtimeCreated = await provider.create({ resource, variables: { code: "RUNTIME-1", amount: 1, status: "draft" } });
    check("V7 迁移后 provider 立即可写", () => {
      assert.ok(typeof (runtimeCreated as { data: Record<string, unknown> }).data.id === "string");
    });
    // 无模型时：直接 ready（不碰库）
    const kept = modelStore.list();
    for (const item of kept) modelStore.remove(item.id);
    resetModelRuntimeForTest();
    await ensureModelRuntime();
    check("V7 无模型：不迁移直接 ready", () => {
      assert.equal(modelsRuntimeStore.getSnapshot().status, "ready");
      assert.equal(modelsRuntimeStore.getSnapshot().applied, 0);
    });
    for (const item of kept) modelStore.upsert(item);

    // ---- V8. 页面级乐观锁：真库 + 服务端写网关（v2.11 ⑤，PGlite 通道，零网络）----
    const { openProjectDb, migrateProjectTables, readLiveSchema: readServerLiveSchema } = await import(
      "../modu-server/src/projectDb.ts"
    );
    const { DataProxy, ProxyError } = await import("../modu-server/src/dataProxy.ts");
    const lockKey = `verify-model-lock-${Date.now()}`;
    const lockDb = await openProjectDb(lockKey, `memory://${lockKey}`);
    const plainModel: ModelSpec = {
      version: 1,
      id: "plain_doc",
      table: "plain_docs",
      title: "普通文档",
      columns: [{ name: "title", type: "string" }],
    };
    const lockMigrated = await migrateProjectTables(lockDb, [lockModel, plainModel]);
    const versionCol = await lockDb.query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `select data_type, is_nullable, column_default from information_schema.columns
        where table_schema = $1 and table_name = $2 and column_name = $3`,
      [MODEL_APP_SCHEMA, lockModel.table, MODEL_VERSION_COLUMN.name],
    );
    check("V8 真库迁移：声明 optimisticLock → version 列 integer / not null / 默认 1", () => {
      assert.ok(lockMigrated.applied > 0);
      const col = versionCol.rows[0];
      assert.ok(col, "version 列没建出来");
      assert.equal(col!.data_type, "integer");
      assert.equal(col!.is_nullable, "NO");
      assert.equal(col!.column_default, "1");
    });

    // 写网关需要一个真项目目录（数据源 + 模型声明都从磁盘读）
    const lockProjectDir = mkdtempSync(path.join(tmpdir(), "modu-verify-lock-"));
    mkdirSync(path.join(lockProjectDir, ".modu"), { recursive: true });
    writeFileSync(
      path.join(lockProjectDir, ".modu", "datasources.json"),
      JSON.stringify([{ id: "project", kind: "pglite", label: "项目库", writable: true }]),
    );
    writeFileSync(path.join(lockProjectDir, ".modu", "models.json"), JSON.stringify([lockModel, plainModel]));
    const lockProxy = new DataProxy({
      projectDir: lockProjectDir,
      // 门禁只测 CAS 这一段：权限/ACL/字段策略全开，判定层由 verify:scope / verify:runtime 负责
      authorizer: {
        allow: async () => true,
        resourceAllowed: () => true,
        fieldPolicyFor: () => undefined,
        hiddenFieldsOf: () => new Set<string>(),
        scopeConditions: () => [],
        scopeOf: () => undefined,
        pruneFields: (_resource: string, _actor: string, row: Record<string, unknown>) => row,
        describe: () => ({ strict: false, users: 0, roles: 0, orgs: 0, grants: 0, casbinPolicies: 0, aclEntries: 0, fieldPolicies: 0 }),
        iam: { load: async () => ({}) },
      } as never,
      store: { writeDataAccessLog: async () => ({}) } as never,
      env: {},
      projectDb: lockDb,
    });
    const lockResource = `${MODEL_APP_SCHEMA}.${lockModel.table}`;
    const createdRow = (await lockProxy.write(
      "u-lock",
      "project",
      lockResource,
      "POST",
      { title: "初稿" },
      new URLSearchParams(),
    )) as { statusCode: number; rows?: Record<string, unknown>[] };
    check("V8 写网关 POST：新行 version=1（引擎默认值，调用方没写也没法写）", () => {
      assert.equal(createdRow.statusCode, 201);
      assert.equal(createdRow.rows?.[0]?.version, 1);
    });
    const lockId = String(createdRow.rows?.[0]?.id);

    const bumped = await lockProxy.write(
      "u-lock",
      "project",
      lockResource,
      "PATCH",
      { title: "二稿", [MODEL_VERSION_COLUMN.name]: 999 },
      new URLSearchParams({ id: `eq.${lockId}`, expected_version: "1" }),
    );
    check("V8 版本相符 → 更新成功且 version bump +1（写体里的 version 被剥掉，引擎列不可被页面写）", () => {
      assert.equal(bumped.statusCode, 200);
      const row = (bumped.rows?.[0] ?? {}) as Record<string, unknown>;
      assert.equal(row.version, 2, `bump 后是 ${String(row.version)}`);
      assert.equal(row.title, "二稿");
    });

    let conflictError: { statusCode?: number; message?: string } | undefined;
    try {
      await lockProxy.write(
        "u-lock",
        "project",
        lockResource,
        "PATCH",
        { title: "抢写" },
        new URLSearchParams({ id: `eq.${lockId}`, expected_version: "1" }),
      );
    } catch (error) {
      conflictError = error instanceof ProxyError ? { statusCode: error.statusCode, message: error.message } : { message: String(error) };
    }
    const afterConflict = await lockDb.query<{ title: string; version: number }>(
      `select title, "${MODEL_VERSION_COLUMN.name}" as version from "${MODEL_APP_SCHEMA}"."${lockModel.table}" where "id" = $1`,
      [lockId],
    );
    check("V8 版本不符 → 409 VERSION_CONFLICT，且行逐字未变（后写者不静默覆盖）", () => {
      assert.ok(conflictError, "陈旧版本写入居然成功了");
      assert.equal(conflictError!.statusCode, 409);
      assert.ok(String(conflictError!.message).includes("VERSION_CONFLICT"), conflictError!.message);
      assert.equal(afterConflict.rows[0]?.title, "二稿");
      assert.equal(afterConflict.rows[0]?.version, 2);
    });

    let missingError: { statusCode?: number; message?: string } | undefined;
    try {
      await lockProxy.write(
        "u-lock",
        "project",
        lockResource,
        "PATCH",
        { title: "盲写" },
        new URLSearchParams({ id: `eq.${lockId}` }),
      );
    } catch (error) {
      missingError = error instanceof ProxyError ? { statusCode: error.statusCode, message: error.message } : { message: String(error) };
    }
    check("V8 缺 expected_version → 422 VERSION_REQUIRED（显式拒绝，不放行无保护盲写）", () => {
      assert.equal(missingError?.statusCode, 422);
      assert.ok(String(missingError?.message).includes("VERSION_REQUIRED"), missingError?.message);
    });

    let ghostError: { statusCode?: number; message?: string } | undefined;
    try {
      await lockProxy.write(
        "u-lock",
        "project",
        lockResource,
        "PATCH",
        { title: "幽灵" },
        new URLSearchParams({ id: "eq.00000000-0000-0000-0000-000000000000", expected_version: "1" }),
      );
    } catch (error) {
      ghostError = error instanceof ProxyError ? { statusCode: error.statusCode, message: error.message } : { message: String(error) };
    }
    check("V8 目标行不存在 → 404 ROW_NOT_FOUND（0 行不都算版本冲突）", () => {
      assert.equal(ghostError?.statusCode, 404);
      assert.ok(String(ghostError?.message).includes("ROW_NOT_FOUND"), ghostError?.message);
    });

    const plainRow = await lockProxy.write(
      "u-lock",
      "project",
      `${MODEL_APP_SCHEMA}.${plainModel.table}`,
      "POST",
      { title: "p" },
      new URLSearchParams(),
    );
    const plainId = String((plainRow.rows?.[0] ?? {}).id);
    const plainBlind = await lockProxy.write(
      "u-lock",
      "project",
      `${MODEL_APP_SCHEMA}.${plainModel.table}`,
      "PATCH",
      { title: "q" },
      new URLSearchParams({ id: `eq.${plainId}` }),
    );
    let notDeclaredError: { statusCode?: number; message?: string } | undefined;
    try {
      await lockProxy.write(
        "u-lock",
        "project",
        `${MODEL_APP_SCHEMA}.${plainModel.table}`,
        "PATCH",
        { title: "r" },
        new URLSearchParams({ id: `eq.${plainId}`, expected_version: "1" }),
      );
    } catch (error) {
      notDeclaredError = error instanceof ProxyError ? { statusCode: error.statusCode, message: error.message } : { message: String(error) };
    }
    check("V8 未声明乐观锁：盲写照旧 200（老模型零回归），带 expected_version → 422 CAS_NOT_DECLARED（不假装保护）", () => {
      assert.equal(plainBlind.statusCode, 200);
      assert.equal((plainBlind.rows?.[0] ?? {} as Record<string, unknown>)[MODEL_VERSION_COLUMN.name], undefined, "未声明的表不该有 version 列");
      assert.equal(notDeclaredError?.statusCode, 422);
      assert.ok(String(notDeclaredError?.message).includes("CAS_NOT_DECLARED"), notDeclaredError?.message);
    });
    await lockDb.close();
    rmSync(lockProjectDir, { recursive: true, force: true });

    // ---- V9. 存量数据预检 + 迁移前自动备份（P0-B / P0-C，2026-11-20）----
    const dirtyKey = `verify-model-preflight-${Date.now()}`;
    const dirtyDb = await openProjectDb(dirtyKey, `memory://${dirtyKey}`);
    const dirtyDir = mkdtempSync(path.join(tmpdir(), "modu-verify-preflight-"));
    mkdirSync(path.join(dirtyDir, ".modu"), { recursive: true });
    const dirtyModel: ModelSpec = {
      version: 1,
      id: "dirty_doc",
      table: "dirty_docs",
      title: "存量脏数据",
      columns: [
        { name: "code", type: "text" },
        { name: "status", type: "text", enumValues: ["draft", "paid"] },
      ],
      indexes: [{ columns: ["code"], unique: true }],
    };
    await dirtyDb.exec(`create schema if not exists "${MODEL_APP_SCHEMA}"`);
    await dirtyDb.exec(
      `create table "${MODEL_APP_SCHEMA}"."dirty_docs" ("id" uuid primary key default gen_random_uuid(), "code" text, "status" text)`,
    );
    await dirtyDb.query(
      `insert into "${MODEL_APP_SCHEMA}"."dirty_docs" (code, status) values ('DUP', 'bad'), ('DUP', 'draft'), (null, 'draft')`,
    );
    const dirtyPlan = planMigrations([dirtyModel], await readLiveSchema(dirtyDb));
    check("V9 规划：枚举约束与唯一索引都带存量预检（不是盲执行）", () => {
      const enumStep = dirtyPlan.steps.find((step) => step.kind === "add-enum-check");
      const indexStep = dirtyPlan.steps.find((step) => step.kind === "add-index" && step.sql.includes("unique"));
      assert.equal(enumStep?.preflight?.kind, "enum");
      assert.equal(indexStep?.preflight?.kind, "unique-index");
    });
    const dirtyRun = await migrateProjectTables(dirtyDb, [dirtyModel], { projectDir: dirtyDir });
    const dirtyCount = await dirtyDb.query<{ count: string }>(
      `select count(*)::text as count from "${MODEL_APP_SCHEMA}"."dirty_docs"`,
    );
    check("V9 预检命中：两条 safe 步骤降级 manual，不执行、不阻塞（applied=0）", () => {
      assert.equal(dirtyRun.applied, 0);
      assert.equal(dirtyRun.manual.length, 2, JSON.stringify(dirtyRun.manual));
      assert.ok(dirtyRun.warnings.some((warning) => warning.includes("预检")), JSON.stringify(dirtyRun.warnings));
      assert.equal(dirtyRun.backup, undefined, "没有可执行步骤时不该落备份");
      assert.equal(Number(dirtyCount.rows[0]?.count), 3);
    });
    const dirtyIndex = await dirtyDb.query(
      `select 1 from pg_indexes where schemaname = $1 and indexname = $2`,
      [MODEL_APP_SCHEMA, "idx_dirty_docs_code"],
    );
    check("V9 预检失败后原表原样保留（没有半套约束/索引）", () => {
      assert.equal(dirtyIndex.rows.length, 0);
    });
    // 清洗：去掉枚举外值、拆掉重复 code；NULL code 不参与唯一冲突（NULLS DISTINCT）
    await dirtyDb.query(`delete from "${MODEL_APP_SCHEMA}"."dirty_docs" where status = 'bad'`);
    await dirtyDb.query(`update "${MODEL_APP_SCHEMA}"."dirty_docs" set code = 'D1' where code = 'DUP'`);
    const cleanRun = await migrateProjectTables(dirtyDb, [dirtyModel], { projectDir: dirtyDir });
    check("V9 清洗后重跑：两条变更应用，且库非空时先自动备份", () => {
      assert.equal(cleanRun.applied, 2);
      assert.ok(cleanRun.backup, "没有生成迁移前备份");
      assert.equal(existsSync(cleanRun.backup!), true, cleanRun.backup);
      assert.ok(cleanRun.backup!.includes("modu-before-migrate-"), cleanRun.backup);
    });
    const cleanIndex = await dirtyDb.query(
      `select 1 from pg_indexes where schemaname = $1 and indexname = $2`,
      [MODEL_APP_SCHEMA, "idx_dirty_docs_code"],
    );
    const cleanConstraint = await dirtyDb.query(
      `select 1 from pg_constraint where conname = $1 and contype = 'c'`,
      ["ck_dirty_docs_status_enum"],
    );
    const dirtyLiveAfter = await readLiveSchema(dirtyDb);
    const serverLiveAfter = await readServerLiveSchema(dirtyDb);
    const liveEnum = dirtyLiveAfter.enumCheckValues?.get("dirty_docs")?.get("ck_dirty_docs_status_enum");
    const serverEnum = serverLiveAfter.enumCheckValues?.get("dirty_docs")?.get("ck_dirty_docs_status_enum");
    check("V9 回读枚举约束的值集与校验状态（core 与服务端读取器同口径，P2-E 的输入）", () => {
      assert.deepEqual([...liveEnum!.values].sort(), ["draft", "paid"]);
      assert.equal(liveEnum?.validated, true);
      assert.deepEqual(serverEnum, liveEnum);
    });
    check("V9 清洗后约束与唯一索引真的建出来了", () => {
      assert.equal(cleanIndex.rows.length, 1);
      assert.equal(cleanConstraint.rows.length, 1);
    });
    // 服务端路径的说明同步（同步用例：dirtyDb 紧接着要关，不能入异步队列）
    const commentsAgain = await migrateProjectTables(dirtyDb, [dirtyModel], { projectDir: dirtyDir });
    const withNote: ModelSpec = { ...dirtyModel, note: "迁移预检夹具" };
    const commentsChanged = await migrateProjectTables(dirtyDb, [withNote], { projectDir: dirtyDir });
    const serverLiveCommented = await readServerLiveSchema(dirtyDb);
    check("V9b 服务端路径同样同步说明（title/note → COMMENT，幂等、不进 applied）", () => {
      const afterClean = serverLiveAfter;
      assert.equal(cleanRun.comments, 0, "V9 第一次跑就该把表说明写进去");
      assert.equal(afterClean.tables.get("dirty_docs")?.comment, "存量脏数据");
      assert.equal(commentsAgain.applied, 0, "结构已一致");
      assert.equal(commentsAgain.comments, 0, "说明一致时幂等");
      assert.equal(commentsChanged.applied, 0, "只改说明不算结构变更");
      assert.equal(commentsChanged.comments, 1);
      assert.equal(commentsChanged.backup, undefined, "只改说明不该落备份");
      assert.equal(serverLiveCommented.tables.get("dirty_docs")?.comment, "存量脏数据 · 迁移预检夹具");
    });
    await dirtyDb.close();
    rmSync(dirtyDir, { recursive: true, force: true });

    /*
     * 新表 + 枚举列：预检不能把「表还不存在」当成脏数据。
     * 旧行为：预检查询 42P01 → 降级 manual → 首次建库没有枚举约束，第二次启动才补。
     */
    const freshKey = `verify-model-enum-fresh-${Date.now()}`;
    const freshDb = await openProjectDb(freshKey, `memory://${freshKey}`);
    const enumFresh: ModelSpec = {
      version: 1,
      id: "enum_fresh",
      table: "enum_fresh",
      title: "新表枚举",
      columns: [{ name: "status", type: "text", enumValues: ["draft", "paid"] }],
    };
    const freshRun = await migrateProjectTables(freshDb, [enumFresh]);
    const freshConstraint = await freshDb.query(`select 1 from pg_constraint where conname = $1`, [
      "ck_enum_fresh_status_enum",
    ]);
    check("V9c 首建表 + 枚举列：预检不因表不存在而降级（枚举约束一次建到位）", () => {
      assert.equal(freshRun.manual.length, 0, JSON.stringify(freshRun.manual));
      assert.equal(freshRun.applied, 3, "schema + 建表 + 枚举约束");
      assert.equal(freshConstraint.rows.length, 1);
    });
    await freshDb.close();

    // ---- V10. 枚举值集漂移 + DSN 低锁 DDL（P2-E / P1-D，2026-11-20）----
    const enumModel: ModelSpec = {
      version: 1,
      id: "enum_doc",
      table: "enum_docs",
      title: "枚举漂移",
      columns: [{ name: "status", type: "text", enumValues: ["draft", "paid", "refunded"] }],
    };
    const enumLive = (values: string[], validated = true): LiveSchema => ({
      schemaExists: true,
      tables: new Map([
        [
          "enum_docs",
          {
            columns: new Map([
              ["id", { pgType: "uuid", nullable: false, hasDefault: true }],
              ["status", { pgType: "text", nullable: true, hasDefault: false }],
            ]),
            indexes: new Set<string>(),
          },
        ],
      ]),
      enumChecks: new Map([["enum_docs", new Set(["ck_enum_docs_status_enum"])]]),
      enumCheckValues: new Map([
        [
          "enum_docs",
          new Map([["ck_enum_docs_status_enum", { values, validated }]]),
        ],
      ]),
    });
    check("V10 枚举值集相同（顺序无关）→ 幂等零步", () => {
      const plan = planMigrations([enumModel], enumLive(["paid", "draft", "refunded"]));
      assert.equal(plan.steps.length, 0, JSON.stringify(plan.steps));
    });
    check("V10 枚举值集变化 → drop+add 新约束（不被旧约束静默卡住）", () => {
      const plan = planMigrations([enumModel], enumLive(["draft", "paid"]));
      const step = plan.steps.find((item) => item.kind === "add-enum-check");
      assert.ok(step, JSON.stringify(plan.steps.map((item) => item.kind)));
      assert.ok(step!.sql.includes("drop constraint if exists"), step!.sql);
      assert.ok(step!.sql.includes("'refunded'"), step!.sql);
      assert.equal(step!.preflight?.kind, "enum");
      assert.ok(step!.detail.includes("值集变化"), step!.detail);
    });
    check("V10 值集变化在 DSN 走 NOT VALID + VALIDATE 两段（PGlite 仍单条原子）", () => {
      const step = planMigrations([enumModel], enumLive(["draft", "paid"])).steps.find(
        (item) => item.kind === "add-enum-check",
      )!;
      assert.equal(step.pgSql?.length, 2);
      assert.ok(step.pgSql![0]!.includes("not valid"), step.pgSql![0]);
      assert.ok(step.pgSql![1]!.includes("validate constraint"), step.pgSql![1]);
      assert.ok(!step.sql.includes("not valid"), "PGlite 的原子语句不该被拆成两段");
    });
    check("V10 约束只做到 NOT VALID → 补 VALIDATE，不重建约束", () => {
      const plan = planMigrations([enumModel], enumLive(["draft", "paid", "refunded"], false));
      const step = plan.steps.find((item) => item.kind === "add-enum-check");
      assert.ok(step, JSON.stringify(plan.steps));
      assert.ok(step!.sql.includes("validate constraint"), step!.sql);
      assert.ok(!step!.sql.includes("drop constraint"), step!.sql);
    });
    check("V10 读取器不提供值集（旧 fixture）→ 按约束名幂等，行为不倒退", () => {
      const legacyLive: LiveSchema = {
        schemaExists: true,
        tables: new Map([
          [
            "enum_docs",
            {
              columns: new Map([
                ["id", { pgType: "uuid", nullable: false, hasDefault: true }],
                ["status", { pgType: "text", nullable: true, hasDefault: false }],
              ]),
              indexes: new Set<string>(),
            },
          ],
        ]),
        enumChecks: new Map([["enum_docs", new Set(["ck_enum_docs_status_enum"])]]),
      };
      assert.equal(planMigrations([enumModel], legacyLive).steps.length, 0);
    });
    check("V10 既有表缺隐式 id → 只告警（CRUD 按 id 定位会失败，不自动补列）", () => {
      const plan = planMigrations([enumModel], {
        schemaExists: true,
        tables: new Map([
          [
            "enum_docs",
            {
              columns: new Map([["status", { pgType: "text", nullable: true, hasDefault: false }]]),
              indexes: new Set<string>(),
            },
          ],
        ]),
        enumChecks: new Map(),
      });
      assert.ok(plan.warnings.some((warning) => warning.includes('"id"')), JSON.stringify(plan.warnings));
    });
    check("V10 索引在 DSN 走 CONCURRENTLY（PGlite 仍用普通 create index）", () => {
      const model: ModelSpec = {
        version: 1,
        id: "idx_doc",
        table: "idx_docs",
        title: "索引",
        columns: [{ name: "code", type: "text" }],
        indexes: [{ columns: ["code"], unique: true }],
      };
      const live: LiveSchema = {
        schemaExists: true,
        tables: new Map([
          [
            "idx_docs",
            {
              columns: new Map([
                ["id", { pgType: "uuid", nullable: false, hasDefault: true }],
                ["code", { pgType: "text", nullable: true, hasDefault: false }],
              ]),
              indexes: new Set<string>(),
            },
          ],
        ]),
        enumChecks: new Map(),
      };
      const step = planMigrations([model], live).steps.find((item) => item.kind === "add-index")!;
      assert.ok(step.pgSql?.[0]?.includes("index concurrently if not exists"), step.pgSql?.[0]);
      assert.ok(!step.sql.includes("concurrently"), step.sql);
    });

    // ---- V11. date 列按日历日字符串进出（驱动/时区都不该改业务日）----
    {
      const { normalizeValues, buildTableIndex } = await import("../modu-server/src/businessTables.ts");
      const dateKey = `verify-model-date-${Date.now()}`;
      const dateDb = await openProjectDb(dateKey, `memory://${dateKey}`);
      const dateModel: ModelSpec = {
        version: 1,
        id: "date_probe",
        table: "date_probe",
        title: "日期探针",
        columns: [{ name: "biz_date", type: "date" }],
      };
      await migrateProjectTables(dateDb, [dateModel]);
      const dateIndex = buildTableIndex([dateModel]);
      const target = dateIndex.get(`${MODEL_APP_SCHEMA}.date_probe`)!;
      check("V11 模型 id 是 persist.resource 别名（与 modu_app.<table> 解析到同一张表）", () => {
        assert.equal(dateIndex.get("date_probe"), target);
      });
      // 命令把业务日当 Date 传（本地零点 2026-12-03）——落库必须还是同一天
      const localMidnight = new Date(2026, 11, 3);
      await dateDb.query(`insert into "${MODEL_APP_SCHEMA}"."date_probe" (id, "biz_date") values ($1, $2)`, [
        crypto.randomUUID(),
        normalizeValues(target, { biz_date: localMidnight }).biz_date,
      ]);
      const readBack = await dateDb.query<{ biz_date: unknown }>(
        `select "biz_date" from "${MODEL_APP_SCHEMA}"."date_probe"`,
      );
      const stored = readBack.rows[0]?.biz_date;
      check("V11 date 列：Date 写入按本地日历日落库（不因 UTC 截断提前一天）", () => {
        assert.equal(stored, "2026-12-03");
      });
      check("V11 date 列：读出是 YYYY-MM-DD 字符串而不是 Date 瞬间（读侧不再出现 12-02T16:00Z）", () => {
        assert.equal(typeof stored, "string");
        assert.equal(stored, "2026-12-03");
      });
      await dateDb.close();
      // DSN 侧同一条口径：pg 的 DATE(1082) 解析器必须原文返回（pg 默认给本地零点 Date）
      const { pgDateStringTypes } = await import("../modu-server/src/sqlTypes.ts");
      check("V11 DSN 侧：pg DATE(1082) 解析器原文返回（不再给本地零点 Date）", () => {
        assert.equal(pgDateStringTypes().getTypeParser(1082, "text")("2026-12-03"), "2026-12-03");
      });
    }

    check("V5 零网络：全程未发生任何 fetch", () => {
      assert.equal(networkCalls, 0);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  await queue;

  console.log("────────────────────────────────────────────");
  if (failures.length > 0) {
    console.log(`✗ 项目模型：${passed} 通过 / ${failures.length} 失败`);
    for (const failure of failures) console.log(`   - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`✓ 项目模型：${passed} 项全部通过`);
  }
}

async function liveColumns(db: Awaited<ReturnType<typeof openProjectDatabase>>, table: string): Promise<Set<string>> {
  const result = await db.query<{ column_name: string }>(
    `select column_name from information_schema.columns where table_schema = $1 and table_name = $2`,
    [MODEL_APP_SCHEMA, table],
  );
  return new Set(result.rows.map((row) => row.column_name));
}

void main();
