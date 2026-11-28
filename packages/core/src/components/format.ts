import dayjs from "dayjs";

export function truncate(value: string, max = 60): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

const ISO_LIKE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?/;

export function looksLikeDate(value: unknown): boolean {
  return typeof value === "string" && ISO_LIKE.test(value);
}

export function formatDateTime(value: unknown): string {
  if (value === null || value === undefined) return "";
  const parsed = dayjs(value as string);
  return parsed.isValid() ? parsed.format("YYYY-MM-DD HH:mm:ss") : String(value);
}

export function formatDate(value: unknown): string {
  if (value === null || value === undefined) return "";
  const parsed = dayjs(value as string);
  return parsed.isValid() ? parsed.format("YYYY-MM-DD") : String(value);
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 数字列排序时的安全取值 */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 从任意错误对象里取可读消息（refine 的 HttpError 不含 Error.name，不能直接 as Error） */
export function errorMessage(error: unknown): string {
  if (!error) return "未知错误";
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const candidate = error as { message?: unknown; details?: unknown; hint?: unknown };
    const parts = [candidate.message, candidate.details, candidate.hint]
      .filter((part): part is string => typeof part === "string" && part.length > 0);
    if (parts.length > 0) return parts.join(" · ");
  }
  return String(error);
}
