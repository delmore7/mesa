/**
 * 打印渲染（docs/requirements/print-templates.md 的 A 类实现）。
 *
 * 链路：`.modu/templates/<id>.html` + 数据 →（服务端渲染，占位符替换）→ HTML →
 *       POST `MODU_PRINT_URL/render` → PDF → 落附件（M1 的存储驱动 + `modu_attachment`）。
 *
 * 四个设计决定：
 *   1. **模板是 HTML/CSS**（不是 Word）：可 diff、可评审、可让 AI 生成；版式用 CSS 调。
 *   2. **占位符只三条**（`{{path}}` / `{{#each}}` / `{{#if}}`）——不做模板语言。
 *      模板里一旦能写表达式，就是第二套 DSL：校验、权限、AI 生成边界全要重来。
 *   3. **渲染在进程外**：PDF 引擎 + 中文字体不进单文件二进制（否则体积与版本矩阵都失控）。
 *   4. **失败不静默**：模板缺失 → `TEMPLATE_NOT_FOUND`；渲染服务没配 → `PRINT_UNAVAILABLE`；
 *      渲染失败 → `PRINT_FAILED`。绝不返回一个空 PDF 假装成功。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { PrintRequest, PrintResult } from "@modu/core/logic/types.ts";

import { ensureAttachmentTable } from "./attachments.ts";
import { createAttachmentStore } from "./attachmentStore.ts";

export interface PrintContext {
  projectDir: string;
  /** 附件元数据表（与 /api/attachments 同一张，页面用同一个下载端点） */
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };
  /** 落附件时记录的操作者 */
  actor?: string;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** 读模板（`.modu/templates/<id>.html` + 可选 `<id>.json` 的纸张/边距） */
export function readTemplate(projectDir: string, id: string): { html: string; page: Record<string, unknown> } {
  if (!ID_RE.test(id)) throw new Error(`模板 id 非法：${id}（只允许小写字母/数字/下划线/短横）`);
  const dir = path.join(projectDir, ".modu", "templates");
  const htmlFile = path.join(dir, `${id}.html`);
  if (!existsSync(htmlFile)) throw new Error(`TEMPLATE_NOT_FOUND：没有 ${path.relative(projectDir, htmlFile)}`);
  const html = readFileSync(htmlFile, "utf8");
  let page: Record<string, unknown> = {};
  const manifestFile = path.join(dir, `${id}.json`);
  if (existsSync(manifestFile)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as { page?: Record<string, unknown> };
      page = parsed.page ?? {};
    } catch {
      // 清单坏了不影响出文档：纸张参数退回默认（A4/16mm），在输出里说明
      page = {};
    }
  }
  return { html, page };
}

/** 列出模板中心可用的模板（只读；写模板仍走 headless 文件通道） */
export function listPrintTemplates(projectDir: string): Array<{ id: string; title: string; page: Record<string, unknown>; description?: string }> {
  const dir = path.join(projectDir, ".modu", "templates");
  if (!existsSync(dir)) return [];
  const out: Array<{ id: string; title: string; page: Record<string, unknown>; description?: string }> = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".html")) continue;
    const id = file.slice(0, -".html".length);
    if (!ID_RE.test(id)) continue;
    let meta: Record<string, unknown> = {};
    const metaFile = path.join(dir, `${id}.json`);
    if (existsSync(metaFile)) {
      try { meta = JSON.parse(readFileSync(metaFile, "utf8")) as Record<string, unknown>; } catch { meta = {}; }
    }
    out.push({
      id,
      title: typeof meta.title === "string" ? meta.title : id,
      description: typeof meta.description === "string" ? meta.description : undefined,
      page: (meta.page as Record<string, unknown> | undefined) ?? {},
    });
  }
  return out;
}

/** 模板中心预览：只渲染 HTML，不要求 MODU_PRINT_URL */
export function previewPrintTemplate(projectDir: string, id: string, data: Record<string, unknown>): { html: string; page: Record<string, unknown> } {
  const { html, page } = readTemplate(projectDir, id);
  return { html: renderTemplate(html, data), page };
}

/** 取 `a.b.c`；缺失返回空串（模板缺字段不该让整张单子失败） */
function pick(data: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
    return undefined;
  }, data);
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 占位符渲染（只这三条）：
 *   `{{path.to.value}}`        取数据（HTML 转义；缺失渲染成空）
 *   `{{#each rows}}…{{/each}}` 循环（当前项字段可直接写 `{{name}}`，整体是 `{{this}}`）
 *   `{{#if cond}}…{{/if}}`     条件（真值判断，不做表达式）
 */
export function renderTemplate(html: string, data: Record<string, unknown>): string {
  let out = html;

  // #each（支持一层嵌套：当前项字段直接可见）
  out = out.replace(/\{\{#each\s+([\w.]+)\s*\}\}([\s\S]*?)\{\{\/each\}\}/g, (_match, key: string, body: string) => {
    const rows = pick(data, key);
    if (!Array.isArray(rows) || rows.length === 0) return "";
    return rows
      .map((row) => {
        const scoped: Record<string, unknown> = { ...data, ...(row && typeof row === "object" ? (row as Record<string, unknown>) : {}) };
        scoped.this = row;
        return renderTemplate(body, scoped);
      })
      .join("");
  });

  // #if（真值：非空数组/非空串/非 0/true）
  out = out.replace(/\{\{#if\s+([\w.]+)\s*\}\}([\s\S]*?)\{\{\/if\}\}/g, (_match, key: string, body: string) => {
    const value = pick(data, key);
    const truthy = Array.isArray(value)
      ? value.length > 0
      : typeof value === "string"
        ? value !== ""
        : Boolean(value);
    return truthy ? renderTemplate(body, data) : "";
  });

  // 普通占位符
  out = out.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, key: string) => escapeHtml(pick(data, key)));
  return out;
}

/** 调渲染服务出 PDF（外部服务，进程外；超时可配） */
async function renderPdf(html: string, page: Record<string, unknown>): Promise<Buffer> {
  const base = (process.env.MODU_PRINT_URL ?? "").replace(/\/+$/, "");
  if (!base) throw new Error("PRINT_UNAVAILABLE：未设置 MODU_PRINT_URL（打印渲染服务地址）");
  const timeoutMs = Number(process.env.MODU_PRINT_TIMEOUT_MS) || 30_000;
  const response = await fetch(`${base}/render`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/pdf" },
    body: JSON.stringify({ html, page }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`PRINT_FAILED：渲染服务返回 HTTP ${response.status}${detail ? `（${detail.slice(0, 200)}）` : ""}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error("PRINT_FAILED：渲染服务返回空响应");
  return bytes;
}

/** 把 PDF 落成附件（与 /api/attachments 同一个存储驱动与元数据表） */
async function saveAttachment(ctx: PrintContext, filename: string, bytes: Buffer): Promise<PrintResult> {
  const now = new Date();
  const id = randomUUID();
  const iso = now.toISOString();
  const key = `print/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${id}-${filename}`;
  const store = createAttachmentStore(ctx.projectDir);
  await store.put(key, bytes);
  // 与 /api/attachments 同一张表：打印产物和上传附件共用下载端点，必须先确保表存在
  await ensureAttachmentTable(ctx.db as never);
  await ctx.db.query(
    `insert into modu_attachment (id, filename, mime, bytes, sha256, actor, created_at, storage, key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, filename, "application/pdf", bytes.length, "", ctx.actor ?? "anonymous", iso, store.driver, key],
  );
  return { attachmentId: id, filename, mime: "application/pdf", size: bytes.length };
}

/**
 * 造一个打印执行器（供命令执行器的 deps.print 用）。
 * 模板缺失/服务未配都会抛错，由执行器转成 `PRINT_FAILED` / `PRINT_UNAVAILABLE` 并落审计。
 */
export function createPrintRunner(ctx: PrintContext): (request: PrintRequest) => Promise<PrintResult> {
  return async (request) => {
    const { html, page } = readTemplate(ctx.projectDir, request.template);
    const rendered = renderTemplate(html, request.data);
    const pdf = await renderPdf(rendered, page);
    return saveAttachment({ ...ctx, actor: ctx.actor ?? request.actor }, `${request.template}-${Date.now()}.pdf`, pdf);
  };
}
