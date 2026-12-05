/**
 * F2-5 foundation 门禁：宿主 rt schema 贡献的命名空间迁移。
 *
 * 断言：base 迁移先跑、宿主命名空间表落库、版本键 `schema_version:<ns>`、二次运行幂等、
 * 形状非法 fail-closed（namespace/version/sql 校验）。用 PGlite 临时目录，零外网。
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { openRawDb, openServerDb } from "../modu-server/src/store.ts";
import { createApprovalInstanceStore } from "../modu-server/src/approvalsPort.ts";
import { migrateRtSchema } from "../modu-server/src/rtSchema.ts";
import { setRuntimeHostOverride } from "../modu-server/src/runtimeHost.ts";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
};

const dir = mkdtempSync(path.join(os.tmpdir(), "modu-runtime-host-"));
process.env.MODU_RUNTIME_HOST = "pro";
const db = await openRawDb({ dataDir: dir });
try {
  setRuntimeHostOverride({
    api: 1,
    schema: {
      migrations: [
        { namespace: "pro_test", version: 1, sql: "create table if not exists modu_rt.pro_test_thing (id text primary key);" },
        { namespace: "pro_test", version: 2, sql: "alter table modu_rt.pro_test_thing add column if not exists note text;" },
      ],
    },
  });
  const applied = await migrateRtSchema(db);
  check("base rt 迁移先跑", applied.length > 0, applied.length);

  const table = await db.query<{ name: string | null }>("select to_regclass('modu_rt.pro_test_thing')::text as name");
  check("宿主命名空间表落库", table.rows[0]?.name === "modu_rt.pro_test_thing", table.rows[0]);
  const version = await db.query<{ value: string }>(
    "select value from modu_rt.modu_rt_meta where key = 'schema_version:pro_test'",
  );
  check("宿主版本键记录到 v2", version.rows[0]?.value === "2", version.rows[0]);
  const column = await db.query<{ column_name: string }>(
    "select column_name from information_schema.columns where table_schema = 'modu_rt' and table_name = 'pro_test_thing' and column_name = 'note'",
  );
  check("v2 迁移已应用（新增列）", column.rows[0]?.column_name === "note");

  const second = await migrateRtSchema(db);
  const versionAgain = await db.query<{ value: string }>(
    "select value from modu_rt.modu_rt_meta where key = 'schema_version:pro_test'",
  );
  check("二次运行幂等（不重复应用）", second.length === 0 && versionAgain.rows[0]?.value === "2", { second, version: versionAgain.rows[0] });

  setRuntimeHostOverride({
    api: 1,
    schema: { migrations: [{ namespace: "Bad-NS", version: 1, sql: "select 1" }] },
  });
  let rejected = false;
  try {
    await migrateRtSchema(db);
  } catch (error) {
    rejected = /schema 贡献非法/.test(String(error));
  }
  check("非法命名空间 fail-closed", rejected);
} finally {
  setRuntimeHostOverride(undefined);
  await db.close();
}

// 审批实例行存储（F2-5 写委托基座）：真库上验 insert/get/list/update + 事务回滚。
{
  const serverDir = path.join(dir, "server");
  const serverDb = await openServerDb({ dataDir: serverDir });
  try {
    const store = createApprovalInstanceStore(serverDb);
    const record = {
      id: "apv-test-1",
      appId: "",
      definitionId: "po",
      title: "PO",
      status: "pending" as const,
      steps: [{ title: "mgr", approver: "u-1", status: "pending" as const }],
      createdBy: "u-0",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentStep: 0,
    };
    await store.insert(record);
    const fetched = await store.get("apv-test-1");
    check("审批实例 insert/get", fetched?.definitionId === "po" && fetched?.createdBy === "u-0", fetched);
    const updated = await store.update("apv-test-1", { status: "approved", steps: record.steps, currentStep: 0 });
    const after = await store.get("apv-test-1");
    check("审批实例 update", updated && after?.status === "approved", after?.status);
    const listed = await store.list(10);
    check("审批实例 list", listed.some((row) => row.id === "apv-test-1"));

    let rolledBack = false;
    try {
      await serverDb.transaction(async (tx) => {
        await createApprovalInstanceStore(tx).insert({ ...record, id: "apv-test-rollback" });
        throw new Error("rollback");
      });
    } catch {
      rolledBack = true;
    }
    const rollbackRow = await store.get("apv-test-rollback");
    check("审批实例写可回滚（事务内写不落库）", rolledBack && rollbackRow === undefined);
  } finally {
    await serverDb.close();
  }
}

rmSync(dir, { recursive: true, force: true });

console.log(`\n${failed === 0 ? "✓" : "✗"} 运行时宿主 schema 贡献：${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
