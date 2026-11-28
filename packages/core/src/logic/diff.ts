/**
 * diffLogic（business-logic.md §7 配套函数）：供「校验 → diff → 应用」闸门（铁律 4）使用。
 *
 * 按 kind + id 对齐，逐字段比较；数组字段（rules/transitions/persist/slots）整体比较。
 * 输出可读条目——diff 是给人过目的，不是给机器回放的。
 */
import type { LogicBundle } from "./types.ts";

export interface LogicDiffEntry {
  kind: "rule" | "machine" | "command" | "integration";
  id: string;
  type: "added" | "removed" | "changed";
  /** changed 时列出不同的字段 */
  fields?: string[];
  before?: unknown;
  after?: unknown;
}

export function diffLogic(prev: LogicBundle, next: LogicBundle): LogicDiffEntry[] {
  const entries: LogicDiffEntry[] = [];
  const pairs: Array<[LogicDiffEntry["kind"], Map<string, Record<string, unknown>>, Map<string, Record<string, unknown>>]> = [
    ["rule", index(prev.rules), index(next.rules)],
    ["machine", index(prev.machines), index(next.machines)],
    ["command", index(prev.commands), index(next.commands)],
    ["integration", index(prev.integrations), index(next.integrations)],
  ];
  for (const [kind, before, after] of pairs) {
    for (const id of before.keys()) {
      if (!after.has(id)) entries.push({ kind, id, type: "removed" });
    }
    for (const [id, nextEntity] of after) {
      const prevEntity = before.get(id);
      if (!prevEntity) {
        entries.push({ kind, id, type: "added" });
        continue;
      }
      const fields: string[] = [];
      for (const key of new Set([...Object.keys(prevEntity), ...Object.keys(nextEntity)])) {
        if (JSON.stringify(prevEntity[key]) !== JSON.stringify(nextEntity[key])) fields.push(key);
      }
      if (fields.length > 0) {
        entries.push({ kind, id, type: "changed", fields, before: prevEntity, after: nextEntity });
      }
    }
  }
  return entries;
}

function index(list: object[]): Map<string, Record<string, unknown>> {
  return new Map(
    list.map((item) => [String((item as { id?: unknown }).id), item as Record<string, unknown>] as const),
  );
}
