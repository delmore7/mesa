#!/usr/bin/env node
/**
 * 管理审计双落点（file + DB）的自检（工单 P-20261203）。
 *
 *   node --no-warnings scripts/verify-audit-sink.ts
 *
 * 覆盖：
 *   ① 默认（有 db）= both：ok + rejected(401) 各一条 → DB 2 行、JSONL 2 行、
 *      detail.result/code/reason 正确、eventId 与 JSONL 行逐一对应；
 *   ② 显式 sink=file：DB 0 行、JSONL 2 行；
 *   ③ 表不存在时首次写库自动建表；
 *   ④ mergeAudit 对同一 eventId（config + skeleton 双源）去重后只出 1 条；
 *   ⑤ 真handler接线：上传成功 / 401 / 403 与下载后，modu_sys_audit 都能查到
 *      （工单验收口径 1 的最小复现）。
 *
 * 全部本地内存 PGlite + 临时目录，零外网；结束清理临时目录。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";

const root = fileURLToPath(new URL("..", import.meta.url));
const { appendAdminAudit } = await import(`${root}modu-server/src/adminAudit.ts`);
const { mergeAudit } = await import(`${root}modu-server/src/systemAudit.ts`);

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}

function readJsonl(projectDir: string): Array<Record<string, unknown>> {
  const file = path.join(projectDir, ".modu", "audit", "admin.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-audit-sink-"));
const dbs: PGlite[] = [];
delete process.env.MODU_AUDIT_SINK;

try {
  console.log("管理审计双落点（file + DB）");

  // ---- ① + ③：默认 both，首次写库懒建表 ----
  const db = new PGlite();
  dbs.push(db);
  const projectBoth = path.join(tmp, "both");
  mkdirSync(projectBoth, { recursive: true });

  const before = (await db.query("select to_regclass('public.modu_sys_audit') as t")).rows[0] as {
    t: string | null;
  };
  check("③ 写库前 modu_sys_audit 不存在", before.t === null, before);

  const now = "2026-12-03T10:00:00.000Z";
  await appendAdminAudit(
    projectBoth,
    {
      ts: now,
      action: "attachment.upload",
      actor: "alice",
      entity: "attachment",
      result: "ok",
      code: 200,
      summary: "a.txt（3 字节）",
      attachmentId: "att-1",
    },
    { db },
  );
  await appendAdminAudit(
    projectBoth,
    {
      ts: "2026-12-03T10:00:01.000Z",
      action: "attachment.upload",
      actor: null,
      entity: "attachment",
      result: "rejected",
      code: 401,
      reason: "需要认证",
    },
    { db },
  );

  const after = (await db.query("select to_regclass('public.modu_sys_audit') as t")).rows[0] as {
    t: string | null;
  };
  check("③ 首次写库自动建表", after.t !== null, after);

  const dbRows = (
    await db.query(
      "select actor, action, entity, entity_id, detail from modu_sys_audit order by id",
    )
  ).rows as Array<Record<string, unknown>>;
  const lines = readJsonl(projectBoth);

  check("① 默认有 db → both：DB 2 行", dbRows.length === 2, dbRows.length);
  check("① JSONL 2 行", lines.length === 2, lines.length);

  const okRow = dbRows[0]!;
  const rejectedRow = dbRows[1]!;
  const okDetail = okRow.detail as Record<string, unknown>;
  const rejectedDetail = rejectedRow.detail as Record<string, unknown>;

  check("① ok 行 actor/action/entity/entity_id", okRow.actor === "alice" && okRow.action === "attachment.upload" && okRow.entity === "attachment" && okRow.entity_id === "att-1", okRow);
  check("① ok detail.result/code 正确", okDetail.result === "ok" && okDetail.code === 200, okDetail);
  check("① rejected(401) detail.result/code/reason 正确", rejectedDetail.result === "rejected" && rejectedDetail.code === 401 && rejectedDetail.reason === "需要认证", rejectedDetail);
  check("① rejected 无 entity_id（未拿到附件 id）", rejectedRow.entity_id === null, rejectedRow.entity_id);
  check("① rejected actor 缺省 system", rejectedRow.actor === "system", rejectedRow.actor);
  check("① detail.sink = admin", okDetail.sink === "admin" && rejectedDetail.sink === "admin", [okDetail.sink, rejectedDetail.sink]);

  check("① eventId 与 JSONL 行逐一对应", lines[0]?.eventId === okDetail.eventId && lines[1]?.eventId === rejectedDetail.eventId, {
    line0: lines[0]?.eventId,
    db0: okDetail.eventId,
    line1: lines[1]?.eventId,
    db1: rejectedDetail.eventId,
  });
  check("① JSONL 行也带 entity/attachmentId", lines[0]?.entity === "attachment" && lines[0]?.attachmentId === "att-1", lines[0]);

  // ---- ② 显式 sink=file：只写文件 ----
  const dbFileOnly = new PGlite();
  dbs.push(dbFileOnly);
  await dbFileOnly.query(`create table modu_sys_audit (
    id bigserial primary key,
    actor text not null,
    action text not null,
    entity text not null,
    entity_id text,
    detail jsonb,
    created_at timestamptz not null default now()
  )`);
  const projectFile = path.join(tmp, "file");
  mkdirSync(projectFile, { recursive: true });
  for (const result of ["ok", "rejected"] as const) {
    await appendAdminAudit(
      projectFile,
      {
        ts: now,
        action: "attachment.delete",
        actor: "bob",
        entity: "attachment",
        result,
        code: result === "ok" ? 200 : 403,
        ...(result === "rejected" ? { reason: "只能删除自己的附件" } : {}),
        attachmentId: "att-2",
      },
      { db: dbFileOnly, sink: "file" },
    );
  }
  const fileDbCount = (
    await dbFileOnly.query("select count(*)::int as n from modu_sys_audit")
  ).rows[0] as { n: number };
  const fileLines = readJsonl(projectFile);
  check("② sink=file → DB 0 行", fileDbCount.n === 0, fileDbCount);
  check("② sink=file → JSONL 2 行", fileLines.length === 2, fileLines.length);
  check("② sink=file 行仍带 eventId", typeof fileLines[0]?.eventId === "string", fileLines[0]?.eventId);

  // ---- ③b 同进程第二个库仍要建表（模块级 boolean 回归） ----
  const dbSecond = new PGlite();
  dbs.push(dbSecond);
  const projectSecond = path.join(tmp, "second");
  mkdirSync(projectSecond, { recursive: true });
  await appendAdminAudit(
    projectSecond,
    { ts: now, action: "attachment.upload", actor: "carol", entity: "attachment", result: "ok", code: 200, attachmentId: "att-3" },
    { db: dbSecond },
  );
  const secondRows = (await dbSecond.query("select count(*)::int as n from modu_sys_audit")).rows[0] as { n: number };
  check("③b 第二个库（同进程）也自动建表并写入", secondRows.n === 1, secondRows);

  // ---- ④ mergeAudit 按 eventId 去重 ----
  const configRow = lines[0]!;
  const skeletonRow = {
    id: 1,
    actor: okRow.actor,
    action: okRow.action,
    entity: okRow.entity,
    entity_id: okRow.entity_id,
    detail: okDetail,
    created_at: now,
  };
  const page = mergeAudit({ skeleton: [skeletonRow], config: [configRow] });
  check("④ 同 eventId 双源合并后只出 1 条", page.total === 1 && page.entries.length === 1, {
    total: page.total,
    entries: page.entries.length,
  });
  check("④ counts 保留各源原始条数（各 1，供源可用性判断）", page.counts.skeleton === 1 && page.counts.config === 1, page.counts);
  check("④ 保留条目带同一 eventId", page.entries[0]?.detail?.eventId === configRow.eventId, page.entries[0]?.detail);
  const configOnly = mergeAudit({ skeleton: [skeletonRow], config: [configRow] }, { source: "config" });
  check(
    "④ 按 source=config 过滤时去重不吞掉文件行",
    configOnly.total === 1 && configOnly.entries[0]?.source === "config",
    { total: configOnly.total, source: configOnly.entries[0]?.source },
  );
  // ---- ⑤ 真 handler 接线：附件上传 ok / 401 / 403 与下载都入库 ----
  const { handleAttachmentUpload, handleAttachmentDownload } = await import(
    `${root}modu-server/src/attachments.ts`
  );
  const dbAtt = new PGlite();
  dbs.push(dbAtt);
  const projectAtt = path.join(tmp, "att");
  mkdirSync(projectAtt, { recursive: true });
  const attCtx = (actor: string | undefined, allowed: boolean) => ({
    projectDir: projectAtt,
    db: dbAtt,
    actor,
    allow: async () => allowed,
  });
  const payload = {
    filename: "probe.txt",
    mime: "text/plain",
    contentBase64: Buffer.from("hello").toString("base64"),
  };
  const upOk = await handleAttachmentUpload(attCtx("alice", true), payload);
  const upAnon = await handleAttachmentUpload(attCtx(undefined, true), payload);
  const upForbidden = await handleAttachmentUpload(attCtx("bob", false), payload);
  check("⑤ 上传成功 200", upOk.status === 200, upOk.status);
  check("⑤ 未认证 401", upAnon.status === 401, upAnon.status);
  check("⑤ 缺权限码 403", upForbidden.status === 403, upForbidden.status);

  const attId = (upOk.body as { attachment: { id: string } }).attachment.id;
  const attRows = (
    await dbAtt.query(
      "select actor, action, entity, entity_id, detail from modu_sys_audit order by id",
    )
  ).rows as Array<Record<string, unknown>>;
  const codes = attRows.map((row) => (row.detail as Record<string, unknown>).code);
  check("⑤ DB 3 行（ok/401/403 都在）", attRows.length === 3, attRows.length);
  check("⑤ DB code 依次 200/401/403", codes.join(",") === "200,401,403", codes);
  check(
    "⑤ 三行都是 attachment.upload / entity=attachment",
    attRows.every((row) => row.action === "attachment.upload" && row.entity === "attachment"),
    attRows.map((row) => [row.action, row.entity]),
  );
  check("⑤ ok 行 entity_id = 附件 id", attRows[0]?.entity_id === attId, [attRows[0]?.entity_id, attId]);
  check(
    "⑤ 401/403 行带 reason/code（被拒也入库）",
    String((attRows[1]?.detail as Record<string, unknown>).reason ?? "").includes("认证") &&
      String((attRows[2]?.detail as Record<string, unknown>).reason ?? "").includes("权限码"),
    [attRows[1]?.detail, attRows[2]?.detail],
  );
  const attMeta = (await dbAtt.query("select count(*)::int as n from modu_attachment")).rows[0] as { n: number };
  check("⑤ 被拒请求不写附件元数据（只写审计）", attMeta.n === 1, attMeta);

  const downOk = await handleAttachmentDownload(attCtx("alice", true), attId);
  check("⑤ 下载成功 200", downOk.status === 200, downOk.status);
  const downRows = (
    await dbAtt.query("select action, detail from modu_sys_audit where action = 'attachment.download'")
  ).rows as Array<Record<string, unknown>>;
  check("⑤ 下载事件也入库且 result=ok", downRows.length === 1 && (downRows[0]!.detail as Record<string, unknown>).result === "ok", downRows);

} catch (error) {
  failed += 1;
  failures.push(error instanceof Error ? error.message : String(error));
  console.error(`  ✗ 自检异常：${error instanceof Error ? error.stack : String(error)}`);
} finally {
  for (const db of dbs) await db.close().catch(() => undefined);
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} ${passed} passed, ${failed} failed`);
if (failures.length > 0) console.log(`失败项：${failures.join("；")}`);
process.exitCode = failed === 0 ? 0 : 1;
