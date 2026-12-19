#!/usr/bin/env node
/**
 * 附件在线预览门禁（零外网、零浏览器）：
 *   - 类型嗅探只认魔数白名单（SVG/HTML 不得进入预览）
 *   - Range 解析边界；短票据签发/读取/跨项目隔离/撤权复核/过期 TTL
 *   - 本地存储流式 Range 读取；拒绝路径不签票据
 *
 * 浏览器端 PDF/Word/Excel 渲染由 verify-attach-preview-browser 覆盖。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  detectAttachmentPreview,
  handleAttachmentPreviewContent,
  handleAttachmentPreviewTicket,
  parseByteRange,
  previewTextMaxBytes,
  previewTicketTtlMs,
  type AttachmentContext,
  type AttachmentDb,
} from "../modu-server/src/attachments.ts";
import { localStore } from "../modu-server/src/attachmentStore.ts";
import { handleAttachmentUpload } from "../modu-server/src/attachments.ts";

process.env.MODU_AUDIT_SINK = "file";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}

class MemoryDb implements AttachmentDb {
  rows = new Map<string, Record<string, unknown>>();
  async query(sql: string, params: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>> }> {
    const text = sql.trim().toLowerCase();
    if (text.startsWith("create table") || text.startsWith("alter table")) return { rows: [] };
    if (text.startsWith("insert into modu_attachment")) {
      const [id, filename, mime, bytes, sha256, actor, created_at, storage, key] = params as string[];
      this.rows.set(id!, { id, filename, mime, bytes: Number(bytes), sha256, actor, created_at, storage, key });
      return { rows: [] };
    }
    if (text.startsWith("select") && text.includes("from modu_attachment where id = $1")) {
      const row = this.rows.get(String(params[0]));
      return { rows: row ? [{ ...row, size: row.bytes, createdAt: row.created_at }] : [] };
    }
    if (text.startsWith("delete from modu_attachment")) {
      this.rows.delete(String(params[0]));
      return { rows: [] };
    }
    return { rows: [] };
  }
}

async function drain(stream: NodeJS.ReadableStream | undefined): Promise<Buffer> {
  if (!stream) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function makePdf(): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length 42 >>\nstream\nBT /F1 18 Tf 20 100 Td (Preview OK) Tj ET\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-attach-preview-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "preview-gate", auth: "org" }));
const store = localStore(path.join(projectDir, ".modu", "attachments"));
const db = new MemoryDb();
let allowRead = true;
const ctx: AttachmentContext = {
  projectDir,
  db,
  store,
  actor: "alice",
  allow: async (permission) => (permission === "modu.attachment.read" ? allowRead : true),
};

try {
  console.log("类型嗅探 / Range 纯函数");
  const pdf = makePdf();
  check("PDF 魔数 → pdf", detectAttachmentPreview("a.pdf", "application/octet-stream", pdf)?.kind === "pdf");
  check("PNG 魔数 → image/png", detectAttachmentPreview("scan.bin", "image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.mime === "image/png");
  check("DOCX 需 ZIP 魔数 + .docx 扩展", detectAttachmentPreview("a.docx", "text/plain", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))?.kind === "docx");
  check("伪装 .docx 的非 ZIP 文件不进入预览", detectAttachmentPreview("a.docx", "application/msword", Buffer.from("hello")) === undefined);
  check("Markdown 文本 → markdown", detectAttachmentPreview("README.md", "text/plain", Buffer.from("# 标题\n\n正文"))?.kind === "markdown");
  check("纯文本 → text", detectAttachmentPreview("notes.txt", "text/plain", Buffer.from("hello\nworld"))?.kind === "text");
  check("HTML 即使声明 text/plain 也不进入", detectAttachmentPreview("a.html", "text/plain", Buffer.from("<html><script>alert(1)</script>")) === undefined);
  check("SVG 不进入预览", detectAttachmentPreview("a.svg", "image/svg+xml", Buffer.from('<svg onload="alert(1)">')) === undefined);
  check("二进制乱码不进入", detectAttachmentPreview("a.txt", "text/plain", Buffer.from([0, 1, 2, 3])) === undefined);

  check("Range: bytes=0-4", JSON.stringify(parseByteRange("bytes=0-4", 100)) === JSON.stringify({ start: 0, end: 4 }));
  check("Range: bytes=90- 截到末字节", JSON.stringify(parseByteRange("bytes=90-", 100)) === JSON.stringify({ start: 90, end: 99 }));
  check("Range: bytes=-10 后缀", JSON.stringify(parseByteRange("bytes=-10", 100)) === JSON.stringify({ start: 90, end: 99 }));
  check("Range 越界 → invalid", parseByteRange("bytes=100-", 100) === "invalid");
  check("Range 多段 → invalid", parseByteRange("bytes=0-1,2-3", 100) === "invalid");
  check("无 Range → undefined", parseByteRange(undefined, 100) === undefined);
  check("票据 TTL 默认 300s、文本上限默认 512KB", previewTicketTtlMs() === 300_000 && previewTextMaxBytes() === 512 * 1024);

  console.log("预览票据 / 内容读取");
  const upload = async (filename: string, mime: string, content: Buffer) => {
    const out = await handleAttachmentUpload(ctx, { filename, mime, contentBase64: content.toString("base64") });
    return (out.body as { attachment?: { id: string } }).attachment?.id ?? "";
  };
  const pdfId = await upload("report.pdf", "application/octet-stream", pdf);
  const ticketOut = await handleAttachmentPreviewTicket(ctx, pdfId);
  const ticketBody = ticketOut.body as { ok?: boolean; preview?: { ticket: string; kind: string; expiresAt: string } };
  check("PDF 签发预览票据", ticketOut.status === 200 && ticketBody.ok === true && ticketBody.preview?.kind === "pdf", ticketOut);
  const ticket = ticketBody.preview?.ticket ?? "";
  check("票据足够随机且不含附件 id", ticket.length >= 40 && !ticket.includes(pdfId));
  check("票据有 TTL", Boolean(ticketBody.preview?.expiresAt) && Date.parse(ticketBody.preview!.expiresAt) > Date.now());

  const full = await handleAttachmentPreviewContent(ctx, ticket);
  const fullBody = await drain(full.stream);
  check("无 Range 返回 200 全文", full.status === 200 && fullBody.equals(pdf), { status: full.status, bytes: fullBody.length });
  check("响应头：PDF MIME + nosniff + CSP + no-store", full.headers?.["content-type"] === "application/pdf" && full.headers?.["x-content-type-options"] === "nosniff" && Boolean(full.headers?.["content-security-policy"]?.includes("default-src 'none'")) && full.headers?.["cache-control"]?.includes("no-store"));
  const part = await handleAttachmentPreviewContent(ctx, ticket, "bytes=0-4");
  const partBody = await drain(part.stream);
  check("Range 返回 206 与准确切片", part.status === 206 && partBody.toString("latin1") === "%PDF-" && part.headers?.["content-range"] === `bytes 0-4/${pdf.length}`, { status: part.status, body: partBody.toString("latin1"), headers: part.headers });
  const suffix = await handleAttachmentPreviewContent(ctx, ticket, "bytes=-5");
  check("后缀 Range 返回最后 5 字节", suffix.status === 206 && (await drain(suffix.stream)).toString("latin1") === pdf.subarray(-5).toString("latin1"));
  const invalid = await handleAttachmentPreviewContent(ctx, ticket, "bytes=999999-");
  check("越界 Range → 416 + Content-Range */total", invalid.status === 416 && invalid.headers?.["content-range"] === `bytes */${pdf.length}`, invalid);
  check("无票据 → 404", (await handleAttachmentPreviewContent(ctx, "")).status === 404);
  check("错误票据 → 404", (await handleAttachmentPreviewContent(ctx, "not-a-real-ticket")).status === 404);

  const otherCtx: AttachmentContext = { ...ctx, projectDir: path.join(tmp, "other") };
  check("票据跨项目不可用", (await handleAttachmentPreviewContent(otherCtx, ticket)).status === 404);
  allowRead = false;
  check("撤销读权限后票据立即失效", (await handleAttachmentPreviewContent(ctx, ticket)).status === 403);
  allowRead = true;

  const noActor: AttachmentContext = { ...ctx, actor: undefined };
  check("未认证不签发预览票据", (await handleAttachmentPreviewTicket(noActor, pdfId)).status === 401);
  allowRead = false;
  const denied = await handleAttachmentPreviewTicket(ctx, pdfId);
  check("缺 modu.attachment.read 不签发预览票据", denied.status === 403 && (denied.body as { error?: { code?: string } }).error?.code === "FORBIDDEN", denied);
  allowRead = true;

  console.log("支持的类型 / 拒绝兜底");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const pngId = await upload("image.bin", "application/octet-stream", png);
  const pngTicket = await handleAttachmentPreviewTicket(ctx, pngId);
  check("按魔数识别图片并返回真实 MIME", (pngTicket.body as { preview?: { kind?: string; mime?: string } }).preview?.kind === "image" && (pngTicket.body as { preview?: { mime?: string } }).preview?.mime === "image/png");
  const pngRead = await handleAttachmentPreviewContent(ctx, (pngTicket.body as { preview?: { ticket?: string } }).preview?.ticket ?? "");
  check("图片正文读回一致", (await drain(pngRead.stream)).equals(png));
  const mdId = await upload("guide.md", "text/markdown", Buffer.from("# Title\n\nhello"));
  const mdTicket = await handleAttachmentPreviewTicket(ctx, mdId);
  check("Markdown 签发成功且提示截断上限", (mdTicket.body as { preview?: { kind?: string; textMaxBytes?: number } }).preview?.kind === "markdown" && ((mdTicket.body as { preview?: { textMaxBytes?: number } }).preview?.textMaxBytes ?? 0) > 0);
  const docId = await upload("spec.docx", "application/octet-stream", Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
  check("DOCX 签发成功", (await handleAttachmentPreviewTicket(ctx, docId)).status === 200);
  const xlsId = await upload("data.xlsx", "application/octet-stream", Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
  check("XLSX 签发成功", (await handleAttachmentPreviewTicket(ctx, xlsId)).status === 200);
  const htmlId = await upload("x.html", "text/html", Buffer.from("<html><script>alert(1)</script></html>"));
  const htmlTicket = await handleAttachmentPreviewTicket(ctx, htmlId);
  check("HTML 不签发预览票据（415 兜底下载）", htmlTicket.status === 415 && (htmlTicket.body as { error?: { code?: string } }).error?.code === "PREVIEW_UNSUPPORTED", htmlTicket);
  const legacyId = await upload("old.doc", "application/msword", Buffer.from("legacy binary"));
  check("旧版 .doc 不签发预览票据", (await handleAttachmentPreviewTicket(ctx, legacyId)).status === 415);
  check("不存在的附件 → 404", (await handleAttachmentPreviewTicket(ctx, "missing-id")).status === 404);

  console.log("存储流式 Range（本地驱动）");
  const read = await store.read("2026/12/demo.bin", { start: 2, end: 5 });
  check("不存在对象 read → undefined", read === undefined);
  await store.put("2026/12/demo.bin", Buffer.from("abcdefghij"));
  const sliced = await store.read("2026/12/demo.bin", { start: 2, end: 5 });
  check("localStore.read Range 正确", sliced?.status === 206 && (await drain(sliced.body)).toString() === "cdef" && sliced.contentRange === "bytes 2-5/10");
  const tail = await store.read("2026/12/demo.bin", { start: 12, end: 20 });
  check("localStore.read 越界 → 416", tail?.status === 416 && tail.totalBytes === 10);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} attach-preview: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
