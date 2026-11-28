/**
 * 主题 spec 的字段级 diff（应用前审阅用）。
 *
 * 为什么在 core：主题契约属于平台（theming.md）；studio 的「外观设置」页已随 headless 收敛下线，
 * 但 diff 仍需被 `verify:theme` 与将来的 CLI（`modu theme diff`）复用，不能跟着页面一起消失。
 */
import type { ThemeSpec } from "./tokens.ts";

export interface ThemeDiffEntry {
  /** 深路径（如 `colors.primary`） */
  path: string;
  from: unknown;
  to: unknown;
}

function flatten(value: unknown, prefix = "", out = new Map<string, unknown>()): Map<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    if (prefix) out.set(prefix, value);
    return out;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    flatten(child, prefix ? `${prefix}.${key}` : key, out);
  }
  return out;
}

/** 列出新增 / 修改 / 删除的字段；完全相同时返回空数组（避免无意义应用） */
export function themeDiff(before: ThemeSpec | undefined, after: ThemeSpec | undefined): ThemeDiffEntry[] {
  const left = flatten(before ?? {});
  const right = flatten(after ?? {});
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  const entries: ThemeDiffEntry[] = [];
  for (const path of paths) {
    const from = left.get(path);
    const to = right.get(path);
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    if (from === undefined && to === undefined) continue;
    entries.push({ path, from, to });
  }
  return entries;
}
