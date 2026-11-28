/**
 * 「接上数据就生长」的实测脚本。
 *
 *   node --no-warnings scripts/grow-preview.ts [--demo-drift]
 *
 * 流程：
 *   1. 只读 introspect 真实数据源（public + ia_csc）
 *   2. growApp() 长出应用（纯函数）→ 写 docs/grown-app.json
 *   3. 确定性验证：再长一次，指纹与 JSON 必须完全一致
 *   4. 与上次快照 diff → 漂移报告（结构没变时应为"无变化"）
 *   5. --demo-drift：合成一次 schema 变更，验证漂移能被识别
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { SchemaMeta } from "../packages/core/src/postgrest/types.ts";

const root = path.resolve(import.meta.dirname, "..");
const demoDrift = process.argv.includes("--demo-drift");

function loadEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  try {
    for (const line of readFileSync(path.join(root, ".env"), "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const index = trimmed.indexOf("=");
      if (index > 0) env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
    }
  } catch {
    /* 忽略 */
  }
  return env;
}

const fileEnv = loadEnv();
for (const [key, value] of Object.entries(fileEnv)) {
  if (value && process.env[key] === undefined) process.env[key] = value;
}

const { introspectSchema } = await import("../packages/core/src/postgrest/introspect.ts");
const { openapiClient } = await import("../packages/core/src/postgrest/openapi.ts");
const { growApp } = await import("../packages/core/src/grow/generator.ts");
const { diffSchemas, formatDrift } = await import("../packages/core/src/grow/drift.ts");

const SCHEMAS = (process.env.VITE_PG_SCHEMAS ?? "public,ia_csc").split(",").map((s) => s.trim());
const DATA_SOURCE = "pg";

/** 剥离注释等不影响生成的信息，作为可比的目录快照 */
function toSnapshot(schemas: SchemaMeta[]) {
  return schemas.map((schema) => ({
    name: schema.name,
    tables: schema.tables.map((table) => ({
      schema: table.schema,
      name: table.name,
      kind: table.kind,
      writable: table.writable,
      primaryKey: table.primaryKey,
      columns: table.columns.map((column) => ({
        name: column.name,
        pgType: column.pgType,
        kind: column.kind,
        primaryKey: column.primaryKey,
        foreignKey: column.foreignKey ?? null,
        enumValues: column.enumValues ?? null,
        required: column.required,
        hasDefault: column.hasDefault,
      })),
    })),
  })) as unknown as SchemaMeta[];
}

async function main(): Promise<void> {
  console.log(`数据源: ${process.env.VITE_PG_URL ?? "(默认)"}  schemas: ${SCHEMAS.join(", ")}`);

  console.log("\n=== 1. 只读读取目录（soil）===");
  const schemas: SchemaMeta[] = [];
  for (const name of SCHEMAS) {
    const meta = await introspectSchema(openapiClient, name);
    schemas.push(meta);
    console.log(`  ${name}: ${meta.tables.length} 个对象`);
  }

  console.log("\n=== 2. 生长（growth）===");
  const app = growApp(schemas, { dataSource: DATA_SOURCE });
  console.log(`  指纹      : ${app.source.fingerprint}`);
  console.log(`  页面      : ${app.pages.length}`);
  console.log(`  菜单分组  : ${app.menus.length}（${app.menus.map((m) => `${m.group}:${m.pages.length}`).join(", ")}）`);
  for (const note of app.notes) console.log(`  提示      : ${note}`);

  const crud = app.pages.filter((page) => page.layout === "crud").length;
  console.log(`  可增删改查: ${crud} / 只读列表: ${app.pages.length - crud}`);
  const sample = app.pages.filter((page) => page.resource.includes("region_org") || page.resource.includes("app_menu"));
  for (const page of sample) {
    console.log(`  · ${page.id}  ${page.title}`);
    console.log(`      列(${page.columns.length}): ${page.columns.slice(0, 6).join(", ")}${page.columns.length > 6 ? " …" : ""}`);
    console.log(`      筛选: ${page.filters.map((f) => `${f.field}:${f.operator}`).join(", ") || "—"}`);
    console.log(`      表单字段: ${page.form.length}  布局: ${page.layout}  只读: ${page.readOnly}`);
    if (page.notes.length > 0) console.log(`      说明: ${page.notes.join("；")}`);
  }

  const appPath = path.join(root, "docs", "grown-app.json");
  writeFileSync(appPath, JSON.stringify(app, null, 2));
  console.log(`\n  已写出 ${path.relative(root, appPath)}（${(JSON.stringify(app).length / 1024).toFixed(1)} KB）`);

  console.log("\n=== 3. 确定性验证（同源必须长出同一棵树）===");
  const again = growApp(schemas, { dataSource: DATA_SOURCE });
  const same =
    again.source.fingerprint === app.source.fingerprint &&
    JSON.stringify(again.pages) === JSON.stringify(app.pages);
  console.log(`  指纹一致: ${again.source.fingerprint === app.source.fingerprint}   页面完全一致: ${same}`);
  if (!same) {
    console.error("  ✗ 生长不确定！同一份目录产生了不同结果");
    process.exitCode = 1;
    return;
  }

  console.log("\n=== 4. 漂移检测（当前目录 vs 上次快照）===");
  const snapshotPath = path.join(root, "docs", "catalog-snapshot.json");
  const currentSnapshot = toSnapshot(schemas);
  let previousSnapshot: SchemaMeta[] | undefined;
  if (existsSync(snapshotPath)) {
    try {
      previousSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as SchemaMeta[];
    } catch {
      previousSnapshot = undefined;
    }
  }

  if (previousSnapshot) {
    const report = diffSchemas(previousSnapshot, currentSnapshot, DATA_SOURCE);
    console.log(formatDrift(report).split("\n").map((line) => `  ${line}`).join("\n"));
  } else {
    console.log("  （首次运行，无历史快照；已写入 docs/catalog-snapshot.json 供下次对比）");
  }
  writeFileSync(snapshotPath, JSON.stringify(currentSnapshot));

  if (demoDrift) {
    console.log("\n=== 5. 漂移检测自检（合成变更）===");
    const mutated: SchemaMeta[] = JSON.parse(JSON.stringify(currentSnapshot));
    const target = mutated.find((schema) => schema.name === "ia_csc")!;
    const table = target.tables.find((item) => item.name === "region_org")!;
    table.columns.push({
      name: "demo_new_column",
      pgType: "text",
      jsonType: "string",
      kind: "text",
      required: false,
      hasDefault: false,
      primaryKey: false,
      isArray: false,
    } as (typeof table.columns)[number]);
    table.columns.find((column) => column.name === "org_name")!.pgType = "text";
    target.tables.push({
      name: "demo_new_table",
      schema: "ia_csc",
      kind: "table",
      writable: true,
      primaryKey: ["id"],
      columns: [
        {
          name: "id",
          pgType: "bigint",
          jsonType: "integer",
          kind: "integer",
          required: true,
          hasDefault: true,
          primaryKey: true,
          isArray: false,
        },
      ],
    } as (typeof target.tables)[number]);

    const nextApp = growApp(mutated, { dataSource: DATA_SOURCE });
    const report = diffSchemas(currentSnapshot, mutated, DATA_SOURCE, app, nextApp);
    console.log(formatDrift(report).split("\n").map((line) => `  ${line}`).join("\n"));

    const ok =
      report.addedTables.includes("ia_csc.demo_new_table") &&
      report.addedColumns.some((item) => item.column === "demo_new_column") &&
      report.changedColumns.some((item) => item.column === "org_name") &&
      report.addedPages.includes("page.ia_csc.demo_new_table");
    console.log(`\n  ${ok ? "✓" : "✗"} 漂移识别完整（新表/新列/类型变化/需新增页面都捕捉到了）`);
    if (!ok) process.exitCode = 1;
  }

  console.log("\n✓ 种子生长链路验证通过");
}

main().catch((error) => {
  console.error("生长脚本异常：", error);
  process.exitCode = 1;
});
