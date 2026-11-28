/**
 * spec 的可读 diff（给人过目用，不追求补丁级精确 —— 应用前必须人工看过，这是闸门的一部分）。
 */
import type { ElementSpec, PageSpecV2 } from "../spec/types.ts";

export interface SpecDiffLine {
  path: string;
  kind: "added" | "removed" | "changed";
  detail?: string;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function diffElement(id: string, before: ElementSpec | undefined, after: ElementSpec, lines: SpecDiffLine[]): void {
  const at = `elements.${id}`;
  if (!before) {
    lines.push({ path: at, kind: "added", detail: `新增元素 ${after.type}` });
    return;
  }
  if (before.type !== after.type) {
    lines.push({ path: `${at}.type`, kind: "changed", detail: `${before.type} → ${after.type}` });
  }
  const propKeys = new Set([...Object.keys(before.props ?? {}), ...Object.keys(after.props ?? {})]);
  for (const key of propKeys) {
    const a = before.props?.[key];
    const b = after.props?.[key];
    if (!sameValue(a, b)) {
      lines.push({
        path: `${at}.props.${key}`,
        kind: a === undefined ? "added" : b === undefined ? "removed" : "changed",
        detail: `${truncate(a)} → ${truncate(b)}`,
      });
    }
  }
  for (const key of ["children", "slots", "events", "watch", "mount", "visible", "when", "note"] as const) {
    if (!sameValue(before[key], after[key])) {
      lines.push({ path: `${at}.${key}`, kind: "changed" });
    }
  }
}

function truncate(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

export function diffSpecs(before: PageSpecV2 | undefined, after: PageSpecV2): SpecDiffLine[] {
  const lines: SpecDiffLine[] = [];
  if (!before) {
    lines.push({ path: "(整页)", kind: "added", detail: "新建页面" });
    return lines;
  }
  if (before.title !== after.title) {
    lines.push({ path: "title", kind: "changed", detail: `${before.title} → ${after.title}` });
  }
  if (before.group !== after.group) {
    lines.push({ path: "group", kind: "changed", detail: `${before.group ?? "（无）"} → ${after.group ?? "（无）"}` });
  }
  if (!sameValue(before.state, after.state)) {
    lines.push({ path: "state", kind: "changed" });
  }
  const beforeIds = new Set(Object.keys(before.elements ?? {}));
  const afterIds = new Set(Object.keys(after.elements ?? {}));
  for (const id of afterIds) {
    if (!beforeIds.has(id)) lines.push({ path: `elements.${id}`, kind: "added", detail: `新增元素 ${after.elements[id]?.type ?? ""}` });
  }
  for (const id of beforeIds) {
    if (!afterIds.has(id)) lines.push({ path: `elements.${id}`, kind: "removed", detail: `删除元素 ${before.elements[id]?.type ?? ""}` });
  }
  for (const id of afterIds) {
    if (beforeIds.has(id)) diffElement(id, before.elements[id], after.elements[id], lines);
  }
  return lines;
}
