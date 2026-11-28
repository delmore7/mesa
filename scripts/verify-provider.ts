/**
 * Data Provider 契约测试（**默认打本地只读 fixture，零外网可重复**）。
 *
 *   node --no-warnings scripts/verify-provider.ts
 *
 * 两级目标：
 *  1. 未配置 `VITE_PG_URL`（或只写了相对路径 `/pgrest`）→ 自动拉起
 *     `scripts/fixtures/readonly-postgrest.mjs`（只读 PostgREST 子集，端口随机）。
 *     断言的是 provider 语义：分页/计数/过滤/主键/联合主键降级/只读拦截/全程 GET。
 *  2. 显式传**绝对地址** `VITE_PG_URL=https://…/pgrest` → 打该远端（需网络 + 只读 token）：
 *       VITE_PG_TOKEN=<只读 JWT> npm run verify:provider
 *
 * 为什么这样改：以前缺省值写死了一个客户生产地址，门禁只有该环境可达才能跑。
 * 框架不负责具体数据库（AGENTS.md 铁律 6 精神），门禁不该依赖任何客户环境。
 *
 * 覆盖：
 *  - 自研 OpenAPI introspection：schema/表/列/主键/外键/enum/视图可写性
 *  - @refinedev/supabase 适配层：schema.table 翻译、meta.schema、idColumnName
 *  - getList：分页 + count=exact、过滤操作符、排序
 *  - getOne / getMany：单列主键与联合主键
 *  - 只读强制：7 个写通道在到达 fetch 之前被拦截，且零写请求出网
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import type { CrudFilter } from "@refinedev/core";

import type { SchemaMeta, TableMeta } from "../packages/core/src/postgrest/types.ts";

const root = path.resolve(import.meta.dirname, "..");

function loadEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  try {
    const content = readFileSync(path.join(root, ".env"), "utf8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const index = trimmed.indexOf("=");
      if (index <= 0) continue;
      env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
    }
  } catch {
    /* 忽略 */
  }
  return env;
}

// 先把 .env 注入 process.env，再动态导入依赖 appConfig 的模块
// （Vite 在构建期注入 import.meta.env；Node 直接跑 TS 时需要这一步）
const fileEnv = loadEnv();
for (const [key, value] of Object.entries(fileEnv)) {
  if (value && process.env[key] === undefined) process.env[key] = value;
}

const env = { ...fileEnv, ...process.env } as Record<string, string | undefined>;

/**
 * 测什么由 `VITE_PG_URL` 决定（两级）：
 *  1. **未配置 → 打本地只读 fixture**（scripts/fixtures/readonly-postgrest.mjs）：
 *     零外网、可重复，断言的是 provider 语义（分页/计数/过滤/主键/只读拦截）。
 *  2. **显式配置 → 打该远端**：真实 schema 的抽样验证（需网络与只读 token）。
 *
 * 以前缺省值写死了一个客户生产地址 —— 框架不负责具体数据库（AGENTS.md 铁律 6 精神），
 * 门禁不该依赖任何客户环境可达。
 */
const REMOTE_PG_URL = (env.VITE_PG_URL ?? "").replace(/\/+$/, "");
// 相对路径（如 `/pgrest`）只有浏览器/代理能解析，Node 直连不到 → 同样回落 fixture
const USE_FIXTURE = REMOTE_PG_URL === "" || REMOTE_PG_URL.startsWith("/");
let PG_URL = REMOTE_PG_URL;
let SCHEMAS = (env.VITE_PG_SCHEMAS ?? "public,ia_csc").split(",").map((s) => s.trim());

/** 拉起 fixture 并返回实际端口（--port 0 由系统分配，避免端口冲突） */
async function startFixture(): Promise<{ url: string; stop: () => void }> {
  const { spawn } = await import("node:child_process");
  const child = spawn(
    process.execPath,
    [path.join(root, "scripts", "fixtures", "readonly-postgrest.mjs"), "--port", "0"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("fixture 启动超时（10s）")), 10_000);
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const match = /READONLY_POSTGREST_READY (\S+)/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    child.stderr.on("data", (chunk) => {
      buffer += String(chunk);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fixture 退出（code=${code}）：${buffer.slice(0, 400)}`));
    });
  });
  return { url, stop: () => child.kill("SIGTERM") };
}

let stopFixture: (() => void) | undefined;
if (USE_FIXTURE) {
  const fixture = await startFixture();
  PG_URL = fixture.url;
  stopFixture = fixture.stop;
  SCHEMAS = ["public", "ia_csc"];
  process.env.VITE_PG_SCHEMAS = SCHEMAS.join(",");
}
// **必须在确定 PG_URL 之后**再导入 core 模块：openapiClient 在模块加载期就用
// appConfig.pgUrl 固化了 apiUrl（否则会打到 .env 里的 /pgrest）
process.env.VITE_PG_URL = PG_URL;
const { introspectSchema } = await import("../packages/core/src/postgrest/introspect.ts");
const { openapiClient } = await import("../packages/core/src/postgrest/openapi.ts");
const { requestLog } = await import("../packages/core/src/postgrest/requestLog.ts");
const { createSupabaseClient } = await import("../packages/core/src/supabase/client.ts");
// 前置：数据源可能已关闭匿名访问（PGRST302）。此时用 VITE_PG_TOKEN 提供只读 token：
//   VITE_PG_TOKEN=<只读 JWT> npm run verify:provider
const { createSupabaseDataProvider, parseResourceName, setTableResolver } = await import(
  "../packages/core/src/supabase/dataProvider.ts"
);
const { ReadOnlyViolationError } = await import("../packages/core/src/postgrest/http.ts");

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 200)}`}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

/** 记录所有出网请求，确保没有任何写方法 */
const networkLog: Array<{ method: string; url: string }> = [];
const countingFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  networkLog.push({ method: (init?.method ?? "GET").toUpperCase(), url });
  return fetch(input, init);
};

const tableIndex = new Map<string, TableMeta>();

async function main(): Promise<void> {
  console.log(`PostgREST: ${PG_URL}（${USE_FIXTURE ? "本地只读 fixture" : "远端 VITE_PG_URL"}）`);
  console.log(`schemas  : ${SCHEMAS.join(", ")}`);
  console.log(`客户端   : @refinedev/supabase (supabase-js -> postgrest-js)`);

  section("1. OpenAPI introspection（自研只读客户端）");
  const schemas: SchemaMeta[] = [];
  for (const name of SCHEMAS) {
    const meta = await introspectSchema(openapiClient, name);
    schemas.push(meta);
    for (const table of meta.tables) tableIndex.set(`${name}.${table.name}`, table);
    const tables = meta.tables.filter((t) => t.kind === "table").length;
    console.log(`  ${name}: ${meta.tables.length} 个对象（表 ${tables} / 视图 ${meta.tables.length - tables}）`);
  }
  check("public 已加载", (schemas.find((s) => s.name === "public")?.tables.length ?? 0) > 0);
  check("ia_csc 已加载", (schemas.find((s) => s.name === "ia_csc")?.tables.length ?? 0) > 0);

  const plant = tableIndex.get("ia_csc.ia_cn_plant");
  check("主键识别", plant?.primaryKey.join(",") === "id", plant?.primaryKey);

  const menu = tableIndex.get("public.app_menu");
  check(
    "外键识别（自引用）",
    menu?.columns.find((c) => c.name === "parent_id")?.foreignKey?.table === "app_menu",
  );

  const rolePermission = tableIndex.get("public.app_role_permission");
  check("联合主键识别", rolePermission?.primaryKey.join(",") === "role_id,menu_id", rolePermission?.primaryKey);

  const view = tableIndex.get("ia_csc.v_threshold_limits");
  check("视图标记为只读", view?.writable === false && view.kind === "view");

  const enumColumn = tableIndex
    .get("ia_csc.ia_daily_maintenance_config")
    ?.columns.find((c) => c.name === "node_type");
  check("PG enum 候选值", (enumColumn?.enumValues?.length ?? 0) >= 5, enumColumn?.enumValues);

  const arrayColumn = tableIndex
    .get("ia_csc.ia_indicator_warning_config")
    ?.columns.find((c) => c.name === "receiver_ids");
  check("数组列识别", arrayColumn?.isArray === true, arrayColumn?.kind);

  section("2. 适配层：schema.table 翻译 + 只读");
  setTableResolver((resource) => {
    const bare = resource.includes(":") ? resource.slice(resource.indexOf(":") + 1) : resource;
    const resolved = tableIndex.get(bare);
    if (!resolved) return undefined;
    return {
      schema: resolved.schema,
      table: resolved.name,
      primaryKey: resolved.primaryKey,
      dataSourceId: "pg",
    };
  });

  check("parseResourceName 解析 schema.table", parseResourceName("ia_csc.ia_cn_plant").schema === "ia_csc");
  check("parseResourceName 回退默认 schema", parseResourceName("app_menu").schema === "public");

  // Node 环境没有 vite 代理：把 <baseUrl>/rest/v1 改写到真实 PostgREST
  const client = createSupabaseClient({
    baseUrl: "http://localhost",
    rewriteTo: PG_URL,
    fetchImpl: countingFetch,
  });
  const dataProvider = createSupabaseDataProvider({ client, readOnly: true });

  section("3. getList：分页 / count / 排序（postgrest-js .range + count=exact）");
  const list = await dataProvider.getList({
    resource: "ia_csc.ia_cn_plant",
    pagination: { currentPage: 1, pageSize: 3, mode: "server" },
    sorters: [{ field: "id", order: "asc" }],
  });
  check("返回 3 行", list.data.length === 3, list.data.length);
  check("total 来自 count=exact", list.total === 47, list.total);
  check("排序生效", Number(list.data[0]?.id) <= Number(list.data[1]?.id));

  const page2 = await dataProvider.getList({
    resource: "ia_csc.ia_cn_plant",
    pagination: { currentPage: 2, pageSize: 3, mode: "server" },
    sorters: [{ field: "id", order: "asc" }],
  });
  check("第二页不重复", page2.data[0]?.id !== list.data[0]?.id);

  const capped = await dataProvider.getList({
    resource: "ia_csc.region_org",
    pagination: { currentPage: 1, pageSize: 5, mode: "server" },
    meta: { select: "org_id,org_name,org_type" },
    sorters: [{ field: "org_id", order: "asc" }],
  });
  check("meta.select 生效（只返回 3 列）", Object.keys(capped.data[0] ?? {}).length === 3, capped.data[0]);
  check("region_org 总数 178", capped.total === 178, capped.total);

  section("4. 过滤操作符（provider 的 generateFilter 语义）");
  const cases: Array<[string, CrudFilter, (rows: Array<Record<string, unknown>>, total: number) => boolean]> = [
    ["eq", { field: "id", operator: "eq", value: 17 }, (rows) => rows.length === 1 && rows[0]?.id === 17],
    [
      "contains -> ilike %v%",
      { field: "plant_name", operator: "contains", value: "潮南" },
      (rows, total) => rows.length > 0 && total > 0,
    ],
    ["in", { field: "id", operator: "in", value: [17, 50] }, (rows) => rows.length === 2],
    ["null", { field: "company_status", operator: "null", value: true }, (_rows, total) => total === 0],
    [
      "between",
      { field: "id", operator: "between", value: [10, 30] },
      (rows) => rows.length > 0 && rows.every((row) => Number(row.id) >= 10 && Number(row.id) <= 30),
    ],
    [
      "startswith",
      { field: "company_name", operator: "startswith", value: "汕头" },
      (rows) => rows.length > 0,
    ],
    [
      "or（嵌套逻辑）",
      {
        operator: "or",
        value: [
          { field: "id", operator: "eq", value: 17 },
          { field: "id", operator: "eq", value: 50 },
        ],
      } as CrudFilter,
      (rows) => rows.length === 2,
    ],
  ];

  for (const [name, filter, predicate] of cases) {
    const result = await dataProvider.getList({
      resource: "ia_csc.ia_cn_plant",
      filters: [filter],
      pagination: { currentPage: 1, pageSize: 100, mode: "server" },
    });
    check(`${name} 过滤`, predicate(result.data, result.total), {
      rows: result.data.length,
      total: result.total,
    });
  }

  section("5. getOne / getMany / 详情定位");
  const one = await dataProvider.getOne({ resource: "ia_csc.ia_cn_plant", id: 17 });
  check("getOne 单列主键（meta.idColumnName）", one.data.company_name === "汕头市潮南区汉明印染厂", one.data);

  const missing = await dataProvider.getOne({ resource: "ia_csc.ia_cn_plant", id: 99999999 });
  check("getOne 未命中返回空（不抛错）", !missing.data, missing.data);

  const nonIdKey = await dataProvider.getOne({ resource: "ia_csc.region_org", id: 11 });
  check("非 id 主键也能定位（org_id）", nonIdKey.data?.org_name === "山东", nonIdKey.data);

  const many = await dataProvider.getMany!({ resource: "ia_csc.ia_cn_plant", ids: [17, 50] });
  check("getMany 单列主键", many.data.length === 2, many.data.length);

  const compositeId = JSON.stringify({ role_id: 1, menu_id: 2 });
  const compositeOne = await dataProvider.getOne({
    resource: "public.app_role_permission",
    id: compositeId,
  });
  check(
    "getOne 联合主键（适配层降级为条件查询）",
    compositeOne.data?.role_id === 1 && compositeOne.data?.menu_id === 2,
    compositeOne.data,
  );

  const compositeMany = await dataProvider.getMany!({
    resource: "public.app_role_permission",
    ids: [compositeId, JSON.stringify({ role_id: 1, menu_id: 4 })],
  });
  check("getMany 联合主键", Array.isArray(compositeMany.data), compositeMany.data.length);

  section("6. 只读强制（写通道必须在 fetch 之前被拦截）");
  const before = networkLog.length;
  const writeCases: Array<[string, () => Promise<unknown>]> = [
    ["create", () => dataProvider.create({ resource: "ia_csc.ia_cn_plant", variables: { company_name: "x" } })],
    ["update", () => dataProvider.update({ resource: "ia_csc.ia_cn_plant", id: 17, variables: { company_name: "x" } })],
    ["deleteOne", () => dataProvider.deleteOne({ resource: "ia_csc.ia_cn_plant", id: 17 })],
    ["updateMany", () => dataProvider.updateMany!({ resource: "ia_csc.ia_cn_plant", ids: [17], variables: { company_name: "x" } })],
    ["deleteMany", () => dataProvider.deleteMany!({ resource: "ia_csc.ia_cn_plant", ids: [17] })],
    ["createMany", () => dataProvider.createMany!({ resource: "ia_csc.ia_cn_plant", variables: [{ company_name: "x" }] })],
    ["custom POST", () => dataProvider.custom!({ url: "rpc/whatever", method: "post", payload: {} })],
  ];

  for (const [name, run] of writeCases) {
    let error: unknown;
    try {
      await run();
    } catch (caught) {
      error = caught;
    }
    check(`${name} 被 ReadOnlyViolationError 拦截`, error instanceof ReadOnlyViolationError, String(error));
  }
  check("写操作未产生任何网络请求", networkLog.length === before, networkLog.slice(before));

  section("7. 只读证据：全部出网请求均为 GET");
  const methods = new Set(networkLog.map((entry) => entry.method));
  check("所有出网请求均为 GET", methods.size === 1 && methods.has("GET"), [...methods]);
  const clientLogMethods = new Set(requestLog.all().map((entry) => entry.method));
  check("客户端请求日志也只有 GET", clientLogMethods.size > 0 && [...clientLogMethods].every((m) => m === "GET"), [...clientLogMethods]);
  check(
    "Accept-Profile 由 postgrest-js 正确下发",
    requestLog.all().some((entry) => entry.schema === "ia_csc"),
    requestLog.all().slice(0, 3).map((e) => e.schema),
  );
  console.log(`  共 ${networkLog.length} 次出网请求，全部为 GET`);
  if (process.env.PROVIDER_DEBUG) {
    for (const entry of networkLog) console.log(`    - ${entry.method} ${entry.url}`);
  }

  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`);
  if (failed > 0) {
    console.log(`失败用例：\n  - ${failures.join("\n  - ")}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error("\n契约测试异常终止：", error);
    process.exitCode = 1;
  })
  .finally(() => {
    stopFixture?.();
  });
