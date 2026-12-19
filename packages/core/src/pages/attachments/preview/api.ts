import { getServerBinding, getServerUrl, serverFetch } from "../../../server/config.ts";
import type { PreviewSession } from "./types.ts";

function apiPrefix(): string {
  const appId = getServerBinding().appId;
  return appId ? `/api/app/${encodeURIComponent(appId)}` : "/api";
}

function previewPath(scope: "ticket" | "content", key = ""): string {
  return scope === "ticket"
    ? `${apiPrefix()}/attachments/${encodeURIComponent(key)}/preview`
    : `${apiPrefix()}/preview/content`;
}

/** 票据是能力证明，不放 Authorization（也不放 URL），只通过专用请求头携带 */
export function previewContentUrl(): string {
  return `${getServerUrl().replace(/\/+$/, "")}${previewPath("content")}`;
}

export interface PreviewTicketResponse {
  ok: boolean;
  preview?: PreviewSession;
  error?: { code?: string; message?: string };
}

export async function createPreviewTicket(
  attachmentId: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: PreviewTicketResponse }> {
  const response = await serverFetch(previewPath("ticket", attachmentId), { method: "POST", signal });
  const body = (await response.json().catch(() => ({}))) as PreviewTicketResponse;
  return { status: response.status, body };
}

export async function previewErrorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  if (body.error?.code === "PREVIEW_SESSION_INVALID") return "预览会话已过期，请重新打开预览";
  return body.error?.message ?? `预览加载失败（HTTP ${response.status}）`;
}

/** 取预览字节；Range 让 PDF 按需取段、让 Markdown/文本只取前 N KB */
export async function fetchPreviewContent(
  ticket: string,
  options: { range?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "x-modu-preview-ticket": ticket };
  if (options.range) headers.range = options.range;
  const response = await fetch(previewContentUrl(), {
    headers,
    credentials: "omit",
    cache: "no-store",
    signal: options.signal,
  });
  if (!response.ok) throw new Error(await previewErrorMessage(response));
  return response;
}
