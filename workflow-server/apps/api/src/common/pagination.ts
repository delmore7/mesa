import { ApiError } from "./errors";

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export function readLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw ApiError.badRequest(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return value;
}

export function decodeCursor(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  if (typeof raw !== "string") throw ApiError.badRequest("Invalid cursor");
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      offset?: unknown;
    };
    const offset = Number(parsed.offset);
    if (!Number.isInteger(offset) || offset < 0) throw new Error("invalid");
    return offset;
  } catch {
    throw ApiError.badRequest("Invalid cursor");
  }
}

export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

export function nextCursor(offset: number, limit: number, fetched: number): string | null {
  return fetched > limit ? encodeCursor(offset + limit) : null;
}
