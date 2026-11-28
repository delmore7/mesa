/**
 * `modu model`：业务模型的设计面与建表面（**不启动 serve**）。
 *
 *   modu model get     --project <目录> [--json]         # 看现有模型（表/列/关系）+ 校验
 *   modu model apply   --project <目录> --file <json|-> [--dry]   # 校验后整体替换 models.json（备份+原子写）
 *   modu model migrate --project <目录> [--dsn <url>] [--json]   # 把 models.json 迁移成真表（幂等）
 *
 * 为什么单独一个动词而不是塞进 `modu check`：
 *   - `check` 是只读体检，**绝不改库**；
 *   - 建表是有副作用的动作（加列/加表），要能被单独审计、单独在发布窗口执行；
 *   - PGlite 单写者：migrate 要求 serve 已停（同一把锁），报错要明确说「先停 serve」而不是默默失败。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parseModelsFile } from "@modu/core/models/modelFile.ts";
import type { ModelSpec } from "@modu/core/models/types.ts";

function arg(argv: string[], name: string, fallback = ""): string {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : fallback;
}

function modelsFile(projectDir: string): string {
  return path.join(projectDir, ".modu", "models.json");
}

function readModels(projectDir: string): ModelSpec[] | { error: string } {
  const file = modelsFile(projectDir);
  if (!existsSync(file)) return { error: `没有 ${path.relative(projectDir, file)}（项目未声明任何模型）` };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    // 形态解析走 parseModelsFile 单源：裸数组或 { models: [...] } 信封都收（与 serve 装载同一口径）
    return parseModelsFile(parsed, "models.json");
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** `modu model get` */
async function runGet(argv: string[]): Promise<number> {
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  const json = argv.includes("--json");
  const models = readModels(projectDir);
  if (!Array.isArray(models)) {
    if (json) console.log(JSON.stringify({ ok: false, error: models.error }, null, 2));
    else console.error(`✗ ${models.error}`);
    return 1;
  }
  const { validateModelsFile } = await import("./projectValidate.ts");
  const verdict = validateModelsFile(models);
  const summary = {
    ok: verdict.errors.length === 0,
    count: models.length,
    models: models.map((model) => ({
      id: model.id,
      table: `modu_app.${model.table}`,
      columns: model.columns.map((column) => `${column.name}:${column.type}${column.required ? "!" : ""}`),
      relations: (model.relations ?? []).map((relation) => `${relation.column}→${relation.references.model}.${relation.references.column}`),
    })),
    errors: verdict.errors,
    warnings: verdict.warnings,
  };
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`models.json：${summary.ok ? "✓ 通过" : "✗ 有错误"}（${summary.count} 张表）`);
    for (const model of summary.models) {
      console.log(`  - ${model.id} → ${model.table}`);
      console.log(`      列：${model.columns.join("、")}`);
      if (model.relations.length > 0) console.log(`      关系：${model.relations.join("、")}`);
    }
    for (const error of verdict.errors) console.error(`  ✗ ${error}`);
    for (const warning of verdict.warnings) console.log(`  · ${warning}`);
  }
  return summary.ok ? 0 : 1;
}

/** `modu model apply` */
async function runApply(argv: string[]): Promise<number> {
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  const file = arg(argv, "file");
  const dryRun = argv.includes("--dry");
  if (!file) {
    console.error("用法：modu model apply --project <目录> --file <models.json | -> [--dry]");
    return 2;
  }
  let text: string;
  try {
    text = file === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(file), "utf8");
  } catch (error) {
    console.error(`✗ 读不到输入：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    console.error(`✗ 输入不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const { validateModelsFile } = await import("./projectValidate.ts");
  const verdict = validateModelsFile(raw);
  if (verdict.errors.length > 0) {
    for (const error of verdict.errors) console.error(`✗ ${error}`);
    console.error("（模型没有写入；修完再来）");
    return 1;
  }
  const models = raw as ModelSpec[];
  if (dryRun) {
    console.log(`✓ 校验通过（${models.length} 张表）· dry-run，未写盘`);
    return 0;
  }
  // 与 iam/menu/api 同一纪律：写前备份 + 原子替换
  const target = modelsFile(projectDir);
  const backupDir = path.join(projectDir, ".modu", ".backup");
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (existsSync(target)) {
    writeFileSync(path.join(backupDir, `models-${stamp}.json`), readFileSync(target, "utf8"), "utf8");
  }
  const temp = `${target}.tmp-${stamp}`;
  writeFileSync(temp, `${JSON.stringify(models, null, 2)}\n`, "utf8");
  renameSync(temp, target);
  console.log(`✓ 已写入 models.json（${models.length} 张表）`);
  console.log("  下一步建表：modu model migrate --project .（PGlite 项目需先停 serve）");
  return 0;
}

/** `modu model migrate`：把模型迁移成真表（幂等；只执行 safety=safe 的步骤） */
async function runMigrate(argv: string[]): Promise<number> {
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  const json = argv.includes("--json");
  const dsn = arg(argv, "dsn", process.env.MODU_PG_DSN ?? "");
  const models = readModels(projectDir);
  if (!Array.isArray(models)) {
    if (json) console.log(JSON.stringify({ ok: false, error: models.error }, null, 2));
    else console.error(`✗ ${models.error}`);
    return 1;
  }
  if (models.length === 0) {
    console.log("模型为空，没有可迁移的表");
    return 0;
  }
  const { migrateProjectTables, openProjectDb, assertModelIdentifiers } = await import("./projectDb.ts");
  assertModelIdentifiers(models).forEach((problem) => {
    console.error(`✗ 模型标识符不安全，拒绝建表：${problem}`);
  });
  try {
    // PGlite 不会自建目录（与 apps.ts 同一条注释）：先补 mkdir，否则第一次迁移直接 ENOENT
    const dataDir = path.join(projectDir, ".modu", ".data", "app");
    if (!dsn) mkdirSync(dataDir, { recursive: true });
    const db = dsn
      ? await openProjectDb(`dsn:${dsn}`, dataDir, { dsn })
      : await openProjectDb(dataDir, dataDir);
    try {
      const migrated = await migrateProjectTables(db, models, { projectDir, dsn: dsn || undefined });
      const summary = {
        ok: !migrated.blocked,
        applied: migrated.applied,
        comments: migrated.comments,
        manual: migrated.manual,
        warnings: migrated.warnings,
        backup: migrated.backup,
        blocked: migrated.blocked,
      };
      if (json) console.log(JSON.stringify(summary, null, 2));
      else {
        console.log(`✓ 模型迁移：应用 ${migrated.applied} 条${migrated.comments > 0 ? ` · 同步表/字段说明 ${migrated.comments} 条` : ""}`);
        if (migrated.backup) console.log(`  迁移前已自动备份 → ${migrated.backup}`);
        for (const warning of migrated.warnings) console.log(`  · ${warning}`);
        for (const sql of migrated.manual) console.error(`  ⚠ 需人工确认（未执行）：${sql}`);
        if (migrated.blocked) console.error(`✗ ${migrated.blocked}`);
      }
      return migrated.blocked ? 1 : 0;
    } finally {
      await (db as unknown as { close?: () => Promise<void> }).close?.();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint = /lock|锁定|已获取|EBUSY|exclusive/i.test(message)
      ? "（PGlite 单写者：先停 serve 再迁移；DSN 模式可直接用 --dsn）"
      : "";
    if (json) console.log(JSON.stringify({ ok: false, error: message + hint }, null, 2));
    else console.error(`✗ 迁移失败：${message}${hint}`);
    return 1;
  }
}

/** `modu model <get|apply|migrate>` 入口 */
export async function runModel(argv: string[]): Promise<number> {
  const verb = argv[0] ?? "get";
  const rest = argv.slice(1);
  switch (verb) {
    case "get":
      return runGet(rest);
    case "apply":
      return runApply(rest);
    case "migrate":
      return runMigrate(rest);
    default:
      console.error(
        "用法：modu model <get|apply|migrate> --project <目录>\n" +
          "  modu model get     --project . [--json]\n" +
          "  modu model apply   --project . --file models.json [--dry]\n" +
          "  modu model migrate --project . [--dsn <url>] [--json]",
      );
      return 2;
  }
}
