/**
 * 记录 id 编解码。
 *
 * refine 的 record id 是字符串：
 *  - 单列主键：直接用该列的值（URL 干净，如 /show/17）
 *  - 联合主键：encodeURIComponent(JSON.stringify({col: val, ...}))
 */

export function encodeRecordId(
  primaryKey: string[],
  record: Record<string, unknown>,
): string | undefined {
  if (primaryKey.length === 0) return undefined;
  if (primaryKey.length === 1) {
    const value = record[primaryKey[0]!];
    return value === undefined || value === null ? undefined : String(value);
  }
  const picked: Record<string, unknown> = {};
  for (const key of primaryKey) picked[key] = record[key] ?? null;
  return JSON.stringify(picked);
}

/** 解析联合主键 id，返回列 -> 值；非 JSON 形式返回 null */
export function decodeRecordId(id: string | number): Record<string, unknown> | null {
  const raw = String(id);
  const decoded = (() => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  })();
  const trimmed = decoded.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fallthrough */
  }
  return null;
}

/** 联合主键 -> CrudFilters（供 provider / 页面按多列定位单条记录） */
export function recordIdToFilters(
  id: string | number,
  primaryKey: string[],
): Array<{ field: string; operator: "eq"; value: unknown }> {
  const decoded = decodeRecordId(id);
  if (decoded) {
    return Object.entries(decoded).map(([field, value]) => ({ field, operator: "eq", value }));
  }
  if (primaryKey.length === 1) {
    return [{ field: primaryKey[0]!, operator: "eq", value: id }];
  }
  return [{ field: "id", operator: "eq", value: id }];
}
