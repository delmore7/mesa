/**
 * 附件通道（AGENTS.md 铁律 2 v2.11 ②）：modu 自有存储，不是数据源。
 *
 * 为什么要有：报销单、工单、审批单据在企业场景都带附件——此前 Upload 物料只取
 * 元数据（「绝不上传」），业务只能绕行。本通道把「上传」变成一条**受控**路径：
 *   - 存储落 `<项目>/.modu/attachments/`（modu 自有目录；不进数据源、不进 .data——
 *     .data 是 PGlite 库目录，`modu restore` 会整目录重建，附件放里面会被恢复动作删掉）；
 *   - 元数据落自有库 `modu_attachment` 表（service.db，与命令审计同一库）；
 *   - 上传/下载都要过权限码（`modu.attachment.write` / `modu.attachment.read`）；
 *     auth:none 档位放行（与其它通道的匿名语义一致，部署形态限本机回环）；
 *   - 大小上限 `MODU_ATTACHMENT_MAX_MB`（缺省 10）；下载响应 `Content-Disposition: attachment`
 *     且危险 MIME（html/svg/xml）强制降级 octet-stream——附件绝不能变成 XSS 载体；
 *   - 每次上传/下载（含被拒）落 `.modu/audit/admin.jsonl`。
 *
 * 用 JSON base64 而不是 multipart：命令/数据通道都是 JSON，复用同一鉴权与 bodyLimit
 * 语义，不给服务端引入 multipart 解析面。限制在大小检查里，语义等价。
 */
import { createHash, randomUUID } from "node:crypto";

import { createAttachmentStore, type AttachmentStore } from "./attachmentStore.ts";
import path from "node:path";

import { appendAdminAudit } from "./adminAudit.ts";
import { readProjectAuthTier } from "./projectConfig.ts";

type Json = Record<string, unknown>;

export interface AttachmentDb {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  /** PGlite / PG 共用的执行入口（无结果集） */
  exec?: (sql: string, params?: unknown[]) => Promise<unknown>;
}

export interface AttachmentContext {
  /** 存储驱动（缺省按 MODU_ATTACH_DRIVER 现建；启动期已校验过的会传进来） */
  store?: AttachmentStore;
  projectDir: string;
  db: AttachmentDb;
  allow: (permission: string, actor: string | undefined) => Promise<boolean>;
  actor: string | undefined;
}

export interface AttachmentMeta {
  id: string;
  filename: string;
  mime: string;
  size: number;
  actor: string;
  createdAt: string;
}

const DEFAULT_MAX_MB = 10;

export function attachmentMaxBytes(): number {
  const raw = Number(process.env.MODU_ATTACHMENT_MAX_MB);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_MB;
  return Math.floor(mb * 1024 * 1024);
}

/** 存储根：`<项目>/.modu/attachments/`（modu 自有目录；restore 不动它，gitignore 掉） */
export function attachmentsDir(projectDir: string): string {
  return path.join(projectDir, ".modu", "attachments");
}

/** 建/补 modu_attachment 表（附件端点与打印渲染共用；幂等） */
export async function ensureAttachmentTable(db: AttachmentDb): Promise<void> {
  await db.query(
    `create table if not exists modu_attachment (
       id text primary key,
       filename text not null,
       mime text not null,
       bytes integer not null,
       sha256 text not null,
       actor text not null,
       created_at text not null
     )`,
  );
  /*
   * 对象存储接入（attachment-storage.md §3.3）：新增 storage/key 两列。
   * 老库自动补默认值 `local` 并回填 key=null——读取时 key 为 null 就按老规则（createdAt/id）推导，
   * 所以**迁移期不需要停机**：新写入按驱动走，老数据照旧能读。
   */
  await db.query("alter table modu_attachment add column if not exists storage text not null default 'local'");
  await db.query("alter table modu_attachment add column if not exists key text");
}

/** 附件对象的 key（两种驱动一致）：`YYYY/MM/<id>-<filename>` */
function objectKey(createdAt: string, id: string, filename: string): string {
  return `${createdAt.slice(0, 4)}/${createdAt.slice(5, 7)}/${id}-${filename}`;
}

/** 文件名消毒：只留 basename、去路径分隔与控制字符、限长（防穿越 + 防怪名） */
function sanitizeFilename(raw: unknown): string {
  const base = String(raw ?? "file").split(/[/\\]/).pop() ?? "file";
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "_").trim();
  return (cleaned || "file").slice(0, 180);
}

/** 下载时危险 MIME 强制降级：attachment disposition 已经挡了渲染，这里是纵深防御 */
const UNSAFE_MIME = /^(text\/html|xhtml|svg\+xml|xml|application\/xhtml)/i;

export interface AttachmentResult {
  status: number;
  body?: unknown;
  /** 下载命中时的文件载荷（route 层负责落响应头） */
  file?: { content: Buffer; mime: string; filename: string };
}

/** 上传（POST /api/attachments）：body = { filename, mime?, contentBase64 } */
export async function handleAttachmentUpload(ctx: AttachmentContext, body: unknown): Promise<AttachmentResult> {
  const now = new Date().toISOString();
  const reject = async (status: number, code: string, message: string): Promise<AttachmentResult> => {
    await appendAdminAudit(
      ctx.projectDir,
      {
        ts: now,
        action: "attachment.upload",
        actor: ctx.actor ?? null,
        entity: "attachment",
        result: "rejected",
        code: status,
        reason: message,
      },
      { db: ctx.db },
    );
    return { status, body: { ok: false, error: { code, message } } };
  };
  // auth:none 档位放行（与其它通道的匿名语义一致；该档位部署形态限本机回环）
  const anonymousOk = readProjectAuthTier(path.join(ctx.projectDir, ".modu")) === "none";
  if (!ctx.actor && !anonymousOk) return reject(401, "UNAUTHENTICATED", "附件上传需要认证：登录后携带 token 重试");
  if (!anonymousOk && !(await ctx.allow("modu.attachment.write", ctx.actor).catch(() => false))) {
    return reject(403, "FORBIDDEN", "缺少权限码：modu.attachment.write");
  }
  const input = (body ?? {}) as Json;
  const filename = sanitizeFilename(input.filename);
  const mimeRaw = typeof input.mime === "string" && input.mime.trim() !== "" ? input.mime.trim() : "application/octet-stream";
  const contentBase64 = typeof input.contentBase64 === "string" ? input.contentBase64 : "";
  if (contentBase64 === "") return reject(400, "ATTACHMENT_EMPTY", "contentBase64 必填（文件内容 base64）");
  const content = Buffer.from(contentBase64, "base64");
  if (content.length === 0) return reject(400, "ATTACHMENT_EMPTY", "文件内容为空");
  const maxBytes = attachmentMaxBytes();
  if (content.length > maxBytes) {
    return reject(413, "ATTACHMENT_TOO_LARGE", `附件超过大小上限：${content.length} > ${maxBytes} 字节（MODU_ATTACHMENT_MAX_MB）`);
  }

  const id = randomUUID();
  const sha256 = createHash("sha256").update(content).digest("hex");
  const key = objectKey(now, id, filename);
  const store = ctx.store ?? createAttachmentStore(ctx.projectDir);
  // fail-closed：写对象失败直接 500，**不回落本地**（否则「以为进了对象存储，其实在本机磁盘」）
  try {
    await store.put(key, content);
  } catch (error) {
    return reject(502, "ATTACHMENT_STORE_FAILED", `对象存储写入失败：${error instanceof Error ? error.message : String(error)}`);
  }

  await ensureAttachmentTable(ctx.db);
  await ctx.db.query(
    "insert into modu_attachment (id, filename, mime, bytes, sha256, actor, created_at, storage, key) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [id, filename, mimeRaw, content.length, sha256, ctx.actor ?? "anonymous", now, store.driver, key],
  );
  await appendAdminAudit(
    ctx.projectDir,
    {
      ts: now,
      action: "attachment.upload",
      actor: ctx.actor,
      entity: "attachment",
      result: "ok",
      code: 200,
      summary: `${filename}（${content.length} 字节）`,
      attachmentId: id,
    },
    { db: ctx.db },
  );
  return {
    status: 200,
    body: { ok: true, attachment: { id, filename, mime: mimeRaw, size: content.length } satisfies Partial<AttachmentMeta> },
  };
}

/** 下载（GET /api/attachments/:id）：权限 → 元数据 → 文件；响应头由 route 层落 */
export async function handleAttachmentDownload(ctx: AttachmentContext, id: string): Promise<AttachmentResult> {
  const now = new Date().toISOString();
  const reject = async (status: number, code: string, message: string): Promise<AttachmentResult> => {
    await appendAdminAudit(
      ctx.projectDir,
      {
        ts: now,
        action: "attachment.download",
        actor: ctx.actor ?? null,
        entity: "attachment",
        result: "rejected",
        code: status,
        reason: message,
        attachmentId: id,
      },
      { db: ctx.db },
    );
    return { status, body: { ok: false, error: { code, message } } };
  };
  if (!ctx.actor && !readProjectAuthTier(path.join(ctx.projectDir, ".modu")).includes("none")) {
    return reject(401, "UNAUTHENTICATED", "附件下载需要认证：登录后携带 token 重试");
  }
  if (
    ctx.actor &&
    readProjectAuthTier(path.join(ctx.projectDir, ".modu")) !== "none" &&
    !(await ctx.allow("modu.attachment.read", ctx.actor).catch(() => false))
  ) {
    return reject(403, "FORBIDDEN", "缺少权限码：modu.attachment.read");
  }
  await ensureAttachmentTable(ctx.db);
  // 列别名对齐 AttachmentMeta（PGlite/PG 都按别名返回 camelCase）
  const rows = (
    await ctx.db.query(
      'select id, filename, mime, bytes as "size", actor, created_at as "createdAt", storage, key from modu_attachment where id = $1',
      [id],
    )
  ).rows;
  if (rows.length === 0) return reject(404, "ATTACHMENT_NOT_FOUND", `附件不存在：${id}`);
  const meta = rows[0] as unknown as AttachmentMeta & { storage?: string | null; key?: string | null };
  // 元数据里的 id/filename 已在写入时消毒；这里仍按「id 前缀 + 消毒名」定位，双保险
  const safe = sanitizeFilename(meta.filename);
  // 老行 key 为 null → 按 legacy 规则推导，迁移期不断服
  const key = meta.key ?? objectKey(meta.createdAt, meta.id, safe);
  const store = ctx.store ?? createAttachmentStore(ctx.projectDir);
  let content: Buffer | undefined;
  try {
    content = await store.get(key);
  } catch (error) {
    return reject(502, "ATTACHMENT_STORE_FAILED", `对象存储读取失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!content) return reject(404, "ATTACHMENT_FILE_MISSING", "附件文件缺失（元数据在，存储文件不在）");
  const mime = UNSAFE_MIME.test(meta.mime) ? "application/octet-stream" : meta.mime;
  await appendAdminAudit(
    ctx.projectDir,
    {
      ts: now,
      action: "attachment.download",
      actor: ctx.actor,
      entity: "attachment",
      result: "ok",
      code: 200,
      summary: `${meta.filename}（${meta.size} 字节）`,
      attachmentId: id,
    },
    { db: ctx.db },
  );
  return { status: 200, file: { content, mime, filename: safe } };
}

/** 附件列表（文件管理器）：只返回元数据，按创建时间倒序；默认只看自己的。 */
export async function handleAttachmentList(
  ctx: AttachmentContext,
  options: { limit?: number; all?: boolean } = {},
): Promise<AttachmentResult> {
  const anonymousOk = readProjectAuthTier(path.join(ctx.projectDir, ".modu")) === "none";
  if (!ctx.actor && !anonymousOk) return { status: 401, body: { ok: false, error: { code: "UNAUTHENTICATED", message: "附件列表需要认证" } } };
  if (!anonymousOk && !(await ctx.allow("modu.attachment.read", ctx.actor).catch(() => false))) {
    return { status: 403, body: { ok: false, error: { code: "FORBIDDEN", message: "缺少权限码：modu.attachment.read" } } };
  }
  await ensureAttachmentTable(ctx.db);
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const all = options.all === true && (anonymousOk || (await ctx.allow("modu.attachment.delete", ctx.actor).catch(() => false)));
  const result = await ctx.db.query(
    `select id, filename, mime, bytes, sha256, actor, created_at, storage, key
     from modu_attachment ${all ? "" : "where actor = $1"} order by created_at desc limit $${all ? 1 : 2}`,
    all ? [limit] : [ctx.actor, limit],
  );
  return { status: 200, body: { ok: true, attachments: result.rows.map((row) => ({ ...row, size: row.bytes })) } };
}

/** 删除附件：元数据 + 对象一起删；只能删自己的，或持有 delete 权限的管理员。 */
export async function handleAttachmentDelete(ctx: AttachmentContext, id: string): Promise<AttachmentResult> {
  const now = new Date().toISOString();
  const audit = async (result: "ok" | "rejected", code: number, reason?: string): Promise<void> => {
    await appendAdminAudit(
      ctx.projectDir,
      {
        ts: now,
        action: "attachment.delete",
        actor: ctx.actor ?? null,
        entity: "attachment",
        result,
        code,
        ...(reason ? { reason } : {}),
        attachmentId: id,
      },
      { db: ctx.db },
    );
  };
  if (!ctx.actor) {
    await audit("rejected", 401, "删除附件需要认证");
    return { status: 401, body: { ok: false, error: { code: "UNAUTHENTICATED", message: "删除附件需要认证" } } };
  }
  await ensureAttachmentTable(ctx.db);
  const found = await ctx.db.query("select actor, storage, key from modu_attachment where id = $1", [id]);
  const row = found.rows[0];
  if (!row) {
    await audit("rejected", 404, "附件不存在");
    return { status: 404, body: { ok: false, error: { code: "ATTACHMENT_NOT_FOUND", message: "附件不存在" } } };
  }
  const privileged = await ctx.allow("modu.attachment.delete", ctx.actor).catch(() => false);
  if (!privileged && row.actor !== ctx.actor) {
    await audit("rejected", 403, "只能删除自己的附件");
    return { status: 403, body: { ok: false, error: { code: "FORBIDDEN", message: "只能删除自己的附件" } } };
  }
  const store = ctx.store ?? createAttachmentStore(ctx.projectDir);
  const key = typeof row.key === "string" && row.key !== "" ? row.key : undefined;
  if (key) await store.del(key).catch(() => undefined);
  await ctx.db.query("delete from modu_attachment where id = $1", [id]);
  await audit("ok", 200);
  return { status: 200, body: { ok: true } };
}
