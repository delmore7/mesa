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
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";

import {
  createAttachmentStore,
  type AttachmentByteRange,
  type AttachmentStore,
} from "./attachmentStore.ts";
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

/** 在线预览类型：只收能安全地以「只读、无脚本」方式呈现的格式；SVG/HTML 永不进入 */
export type AttachmentPreviewKind = "pdf" | "image" | "markdown" | "text" | "docx" | "xlsx";

export interface AttachmentPreviewContentResult {
  status: number;
  body?: unknown;
  stream?: Readable;
  headers?: Record<string, string>;
}

interface PreviewTicket {
  projectDir: string;
  attachmentId: string;
  actor: string | undefined;
  kind: AttachmentPreviewKind;
  mime: string;
  expiresAt: number;
}

/**
 * 预览票据：短 TTL、只读、绑定单个附件与项目。放进程内 Map 而不是 DB——
 * 票据是瞬态能力（重启即失效、不跨副本），单进程 modu serve 足够；不需要新表/新清理任务。
 */
const previewTickets = new Map<string, PreviewTicket>();
const MAX_PREVIEW_TICKETS = 4096;
const PREVIEW_SNIFF_BYTES = 4096;
const DEFAULT_PREVIEW_TEXT_KB = 512;

export function previewTicketTtlMs(): number {
  const raw = Number(process.env.MODU_PREVIEW_TICKET_TTL_S);
  const seconds = Number.isFinite(raw) && raw > 0 ? Math.min(Math.max(raw, 30), 3600) : 300;
  return seconds * 1000;
}

export function previewTextMaxBytes(): number {
  const raw = Number(process.env.MODU_PREVIEW_TEXT_MAX_KB);
  const kb = Number.isFinite(raw) && raw > 0 ? Math.min(Math.max(raw, 16), 4096) : DEFAULT_PREVIEW_TEXT_KB;
  return Math.floor(kb * 1024);
}

function prunePreviewTickets(now: number): void {
  for (const [ticket, value] of previewTickets) {
    if (value.expiresAt <= now) previewTickets.delete(ticket);
  }
  // 正常情况下过期清理已够；异常刷票时再淘汰最老票据，防内存无界增长
  if (previewTickets.size >= MAX_PREVIEW_TICKETS) {
    const oldest = previewTickets.keys().next().value;
    if (oldest !== undefined) previewTickets.delete(oldest);
  }
}

/** 内部权限判定：下载与预览共用，确保两条路径不会出现一条松一条紧 */
async function checkAttachmentRead(
  ctx: AttachmentContext,
  actor: string | undefined,
): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
  const anonymousOk = readProjectAuthTier(path.join(ctx.projectDir, ".modu")) === "none";
  if (!actor && !anonymousOk) return { ok: false, status: 401, code: "UNAUTHENTICATED", message: "附件读取需要认证" };
  if (!anonymousOk && !(await ctx.allow("modu.attachment.read", actor).catch(() => false))) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "缺少权限码：modu.attachment.read" };
  }
  return { ok: true };
}

async function loadAttachmentObject(
  ctx: AttachmentContext,
  id: string,
): Promise<
  | {
      meta: AttachmentMeta & { storage?: string | null; key?: string | null };
      filename: string;
      key: string;
      store: AttachmentStore;
    }
  | undefined
> {
  await ensureAttachmentTable(ctx.db);
  const rows = (
    await ctx.db.query(
      'select id, filename, mime, bytes as "size", actor, created_at as "createdAt", storage, key from modu_attachment where id = $1',
      [id],
    )
  ).rows;
  if (rows.length === 0) return undefined;
  const meta = rows[0] as unknown as AttachmentMeta & { storage?: string | null; key?: string | null };
  const filename = sanitizeFilename(meta.filename);
  return {
    meta,
    filename,
    // 老行 key 为 null → 按 legacy 规则推导，迁移期不断服
    key: meta.key ?? objectKey(meta.createdAt, meta.id, filename),
    store: ctx.store ?? createAttachmentStore(ctx.projectDir),
  };
}

function extOf(filename: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(filename);
  return match ? match[1]!.toLowerCase() : "";
}

function looksText(head: Buffer): boolean {
  if (head.length === 0) return false;
  const sample = head.subarray(0, Math.min(head.length, 1024));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 7 || (byte > 13 && byte < 32 && byte !== 27)) suspicious += 1;
  }
  return suspicious / sample.length < 0.02;
}

/**
 * 按内容魔数 + 扩展名判定预览类型，不信任上传时的 MIME。
 * 只返回安全白名单；SVG/HTML/XML/未知二进制一律 undefined（调用方回退下载）。
 */
export function detectAttachmentPreview(
  filename: string,
  mime: string,
  head: Buffer,
): { kind: AttachmentPreviewKind; mime: string } | undefined {
  const ext = extOf(filename);
  const declared = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  const first = (bytes: number[]): boolean => bytes.every((byte, index) => head[index] === byte);

  if (head.subarray(0, 1024).includes(Buffer.from("%PDF-"))) return { kind: "pdf", mime: "application/pdf" };
  if (first([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "image", mime: "image/png" };
  if (first([0xff, 0xd8, 0xff])) return { kind: "image", mime: "image/jpeg" };
  if (head.subarray(0, 6).toString("latin1") === "GIF87a" || head.subarray(0, 6).toString("latin1") === "GIF89a") {
    return { kind: "image", mime: "image/gif" };
  }
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") {
    return { kind: "image", mime: "image/webp" };
  }
  if (first([0x42, 0x4d])) return { kind: "image", mime: "image/bmp" };

  const zip = first([0x50, 0x4b, 0x03, 0x04]);
  if (zip && ext === "docx") {
    return { kind: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  }
  if (zip && ext === "xlsx") {
    return { kind: "xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  }

  // 活动文档永不进入预览：即使上传方把它声明成 text/plain 也不认
  if (ext === "html" || ext === "htm" || ext === "xhtml" || ext === "svg") return undefined;
  if (!looksText(head)) return undefined;
  const markdownHint = ext === "md" || ext === "markdown" || declared === "text/markdown" || declared === "text/x-markdown";
  if (markdownHint) return { kind: "markdown", mime: "text/markdown; charset=utf-8" };
  const textExt = new Set(["txt", "log", "csv", "tsv", "json", "yaml", "yml", "xml", "ini", "conf", "sql"]);
  if (textExt.has(ext) || declared.startsWith("text/plain") || declared === "application/json") {
    return { kind: "text", mime: "text/plain; charset=utf-8" };
  }
  return undefined;
}

/** 解析单段 `Range: bytes=...`；无 Range 返回 undefined，非法/多段返回 "invalid" */
export function parseByteRange(header: string | undefined, total: number): AttachmentByteRange | "invalid" | undefined {
  if (!header || header.trim() === "") return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  if (total <= 0) return "invalid";
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    start = Math.max(total - suffix, 0);
    end = total - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? total - 1 : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) return "invalid";
    end = Math.min(end, total - 1);
  }
  return { start, end };
}

async function readStreamBytes(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      const take = buffer.subarray(0, Math.max(limit - total, 0));
      if (take.length > 0) {
        chunks.push(take);
        total += take.length;
      }
      if (total >= limit) break;
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks);
}

async function readAttachmentPrefix(
  store: AttachmentStore,
  key: string,
  total: number,
  limit: number,
): Promise<Buffer | undefined> {
  if (total <= 0) return Buffer.alloc(0);
  const read = await store.read(key, { start: 0, end: Math.min(total, limit) - 1 });
  if (!read) return undefined;
  if (read.status === 416 || !read.body) return Buffer.alloc(0);
  return readStreamBytes(read.body, limit);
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
  const access = await checkAttachmentRead(ctx, ctx.actor);
  if (!access.ok) return reject(access.status, access.code, access.message);
  const found = await loadAttachmentObject(ctx, id);
  if (!found) return reject(404, "ATTACHMENT_NOT_FOUND", `附件不存在：${id}`);
  const { meta, filename: safe, key, store } = found;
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

/** 签发预览会话（POST /api/attachments/:id/preview）：权限与下载一致，返回短 TTL 票据与嗅探后的类型 */
export async function handleAttachmentPreviewTicket(ctx: AttachmentContext, id: string): Promise<AttachmentResult> {
  const now = new Date().toISOString();
  const reject = async (status: number, code: string, message: string): Promise<AttachmentResult> => {
    await appendAdminAudit(
      ctx.projectDir,
      {
        ts: now,
        action: "attachment.preview",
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
  const access = await checkAttachmentRead(ctx, ctx.actor);
  if (!access.ok) return reject(access.status, access.code, access.message);
  const found = await loadAttachmentObject(ctx, id);
  if (!found) return reject(404, "ATTACHMENT_NOT_FOUND", `附件不存在：${id}`);
  const { meta, filename: safe, key, store } = found;
  let head: Buffer | undefined;
  try {
    head = await readAttachmentPrefix(store, key, meta.size, PREVIEW_SNIFF_BYTES);
  } catch (error) {
    return reject(502, "ATTACHMENT_STORE_FAILED", `对象存储读取失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (head === undefined) return reject(404, "ATTACHMENT_FILE_MISSING", "附件文件缺失（元数据在，存储文件不在）");
  const detected = detectAttachmentPreview(safe, meta.mime, head);
  if (!detected) {
    return reject(415, "PREVIEW_UNSUPPORTED", "该类型暂不支持在线预览，请下载查看");
  }
  const nowMs = Date.now();
  prunePreviewTickets(nowMs);
  const ticket = randomBytes(32).toString("base64url");
  const expiresAt = nowMs + previewTicketTtlMs();
  previewTickets.set(ticket, {
    projectDir: ctx.projectDir,
    attachmentId: id,
    actor: ctx.actor ?? "anonymous",
    kind: detected.kind,
    mime: detected.mime,
    expiresAt,
  });
  await appendAdminAudit(
    ctx.projectDir,
    {
      ts: now,
      action: "attachment.preview",
      actor: ctx.actor,
      entity: "attachment",
      result: "ok",
      code: 200,
      summary: `${safe}（${detected.kind}）`,
      attachmentId: id,
    },
    { db: ctx.db },
  );
  return {
    status: 200,
    body: {
      ok: true,
      preview: {
        ticket,
        kind: detected.kind,
        mime: detected.mime,
        filename: safe,
        size: meta.size,
        expiresAt: new Date(expiresAt).toISOString(),
        textMaxBytes: previewTextMaxBytes(),
      },
    },
  };
}

/**
 * 预览内容（GET /api/preview/content，票据走 x-modu-preview-ticket 头）：票据即能力，支持 Range 流式读取。
 * 每次请求仍复核原 actor 的读权限——撤权在票据 TTL 内也能立即生效。
 */
export async function handleAttachmentPreviewContent(
  ctx: AttachmentContext,
  ticket: string,
  rangeHeader?: string,
): Promise<AttachmentPreviewContentResult> {
  const nowMs = Date.now();
  const entry = previewTickets.get(ticket);
  if (!entry || entry.expiresAt <= nowMs) {
    if (entry) previewTickets.delete(ticket);
    return { status: 404, body: { ok: false, error: { code: "PREVIEW_SESSION_INVALID", message: "预览会话不存在或已过期，请重新打开预览" } } };
  }
  if (entry.projectDir !== ctx.projectDir) {
    return { status: 404, body: { ok: false, error: { code: "PREVIEW_SESSION_INVALID", message: "预览会话不存在或已过期" } } };
  }
  const access = await checkAttachmentRead(ctx, entry.actor);
  if (!access.ok) return { status: access.status, body: { ok: false, error: { code: access.code, message: access.message } } };
  const found = await loadAttachmentObject(ctx, entry.attachmentId);
  if (!found) return { status: 404, body: { ok: false, error: { code: "ATTACHMENT_NOT_FOUND", message: "附件不存在" } } };
  const { meta, filename, key, store } = found;
  const total = meta.size;
  const range = parseByteRange(rangeHeader, total);
  if (range === "invalid") {
    return {
      status: 416,
      headers: {
        "content-range": `bytes */${total}`,
        "accept-ranges": "bytes",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    };
  }
  let read;
  try {
    read = await store.read(key, range);
  } catch (error) {
    return {
      status: 502,
      body: { ok: false, error: { code: "ATTACHMENT_STORE_FAILED", message: `对象存储读取失败：${error instanceof Error ? error.message : String(error)}` } },
    };
  }
  if (!read) return { status: 404, body: { ok: false, error: { code: "ATTACHMENT_FILE_MISSING", message: "附件文件缺失（元数据在，存储文件不在）" } } };
  if (read.status === 416) {
    return {
      status: 416,
      headers: {
        "content-range": `bytes */${read.totalBytes ?? total}`,
        "accept-ranges": "bytes",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    };
  }
  const asciiName = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  const headers: Record<string, string> = {
    "content-type": entry.mime,
    "content-disposition": `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    // 仅作纵深防御：内容由前端解析为字节，不作为可执行文档加载
    "content-security-policy": "default-src 'none'; sandbox",
  };
  if (read.length !== undefined) headers["content-length"] = String(read.length);
  const contentRange = read.contentRange ?? (range ? `bytes ${range.start}-${range.end}/${total}` : undefined);
  if (contentRange) headers["content-range"] = contentRange;
  return { status: read.status, stream: read.body, headers };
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
  for (const [ticket, entry] of previewTickets) {
    if (entry.projectDir === ctx.projectDir && entry.attachmentId === id) previewTickets.delete(ticket);
  }
  await audit("ok", 200);
  return { status: 200, body: { ok: true } };
}
