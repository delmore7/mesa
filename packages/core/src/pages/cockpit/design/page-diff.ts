/**
 * 页面草稿的人可读 diff（提案详情用）。
 *
 * 不是 AST diff：只做"哪些顶层字段/元素/属性变了"的确定性摘要，
 * 让人在审批时先看懂，再展开 after 技术视图。
 */
import type { PageSpecV2 } from "../../../spec/types.ts";

function stable(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function labelOf(element: { type?: unknown; props?: Record<string, unknown> } | undefined): string {
  const props = element?.props ?? {};
  const label = props.title ?? props.text ?? props.label;
  return typeof label === "string" && label ? `${String(element?.type ?? "?")}「${label}」` : String(element?.type ?? "?");
}

export function pageDiff(before: unknown, after: PageSpecV2): string {
  const old = (before && typeof before === "object" ? before : {}) as Record<string, unknown>;
  const lines: string[] = [];
  for (const key of ["title", "group", "description", "root"] as const) {
    if (stable(old[key]) !== stable(after[key])) {
      lines.push(`${key}: ${JSON.stringify(old[key] ?? null)} → ${JSON.stringify(after[key] ?? null)}`);
    }
  }

  const oldElements = (old.elements && typeof old.elements === "object" ? old.elements : {}) as Record<string, unknown>;
  const nextElements = after.elements as Record<string, unknown>;
  const oldIds = new Set(Object.keys(oldElements));
  const nextIds = new Set(Object.keys(nextElements));
  for (const id of [...nextIds].filter((item) => !oldIds.has(item)).sort()) {
    lines.push(`+ 元素 ${id} · ${labelOf(nextElements[id] as { type?: unknown; props?: Record<string, unknown> })}`);
  }
  for (const id of [...oldIds].filter((item) => !nextIds.has(item)).sort()) {
    lines.push(`- 元素 ${id} · ${labelOf(oldElements[id] as { type?: unknown; props?: Record<string, unknown> })}`);
  }
  for (const id of [...nextIds].filter((item) => oldIds.has(item)).sort()) {
    const prev = oldElements[id] as { type?: unknown; props?: unknown; children?: unknown; slots?: unknown } | undefined;
    const next = nextElements[id] as { type?: unknown; props?: unknown; children?: unknown; slots?: unknown } | undefined;
    if (stable(prev?.type) !== stable(next?.type)) lines.push(`${id}.type: ${String(prev?.type ?? "?")} → ${String(next?.type ?? "?")}`);
    if (stable(prev?.children) !== stable(next?.children)) lines.push(`${id}.children 变更`);
    if (stable(prev?.slots) !== stable(next?.slots)) lines.push(`${id}.slots 变更`);
    if (stable(prev?.props) !== stable(next?.props)) {
      const prevProps = (prev?.props ?? {}) as Record<string, unknown>;
      const nextProps = (next?.props ?? {}) as Record<string, unknown>;
      const keys = [...new Set([...Object.keys(prevProps), ...Object.keys(nextProps)])].sort();
      const changed = keys.filter((key) => stable(prevProps[key]) !== stable(nextProps[key]));
      lines.push(`${id}.props: ${changed.length > 0 ? changed.join(", ") : "变更"}`);
    }
  }
  return lines.length > 0 ? lines.slice(0, 30).join("\n") : "页面内容未变化";
}
