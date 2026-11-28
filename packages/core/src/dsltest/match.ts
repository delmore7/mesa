/**
 * 断言匹配与差异渲染（runner 的比较原语）。
 *
 * 两种语义（dsl-testing-and-formal.md §2.2）：
 *  - subsetMatch：对象为键子集递归匹配（derived / state / 行匹配）；
 *  - 数组：store 行 = 每个期望行子集匹配一行实际行且行数一致；state / 其余数组 = 整体深比较。
 */

export function canonical(value: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (item: unknown): unknown => {
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item as object)) return "(circular)";
    seen.add(item as object);
    if (Array.isArray(item)) return item.map(walk);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(item as Record<string, unknown>).sort()) {
      out[key] = walk((item as Record<string, unknown>)[key]);
    }
    return out;
  };
  return JSON.stringify(walk(value)) ?? "undefined";
}

/** 对象键子集递归匹配；数组走 deepEqual（调用方对 store 行另有语义） */
export function subsetMatch(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected) || Array.isArray(actual)) return canonical(expected) === canonical(actual);
  if (expected !== null && typeof expected === "object" && actual !== null && typeof actual === "object") {
    const record = expected as Record<string, unknown>;
    return Object.keys(record).every((key) =>
      subsetMatch(record[key], (actual as Record<string, unknown>)[key]),
    );
  }
  if (Number.isNaN(expected as number) && Number.isNaN(actual as number)) return true;
  return expected === actual;
}

/** 每个期望行子集匹配一行实际行（一行只匹配一次），且期望行数 === 实际行数 */
export function rowsMatch(expectedRows: Array<Record<string, unknown>>, actualRows: Array<Record<string, unknown>>): boolean {
  if (expectedRows.length !== actualRows.length) return false;
  const used = new Set<number>();
  for (const expectedRow of expectedRows) {
    const hit = actualRows.findIndex((actualRow, index) => !used.has(index) && subsetMatch(expectedRow, actualRow));
    if (hit < 0) return false;
    used.add(hit);
  }
  return true;
}

export function diff(label: string, expected: unknown, actual: unknown): string {
  return `${label} 期望 ${truncate(canonical(expected))}，实际 ${truncate(canonical(actual))}`;
}

function truncate(text: string, max = 400): string {
  return text.length > max ? `${text.slice(0, max)}…(${text.length}B)` : text;
}
