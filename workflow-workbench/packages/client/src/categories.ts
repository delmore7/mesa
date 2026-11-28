/**
 * Process category grouping.
 *
 * `workflow_definitions.category` is a slash-delimited path (`财务类/报销管理`),
 * the same convention the designer's process library uses. Both surfaces group
 * through these helpers so a category keeps one meaning everywhere.
 */
import type { DefinitionSummary } from "./types.ts";

export const UNCATEGORIZED = "未分类";
export const CATEGORY_SEPARATOR = "/";

export interface CategoryGroup {
  /** Segment label, e.g. `报销管理`. */
  name: string;
  /** Full path from the root, e.g. `财务类/报销管理`. Unique across the tree. */
  path: string;
  /** Definitions in this group and every descendant. */
  count: number;
  /** Definitions filed at exactly this level. */
  definitions: DefinitionSummary[];
  children: CategoryGroup[];
}

interface Draft {
  name: string;
  path: string;
  count: number;
  definitions: DefinitionSummary[];
  kids: Map<string, Draft>;
}

/** Splits `财务类/报销管理` into segments; a blank category becomes one bucket. */
export function categoryParts(category: string | null | undefined): string[] {
  const parts = (category ?? "")
    .split(CATEGORY_SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [UNCATEGORIZED];
}

/** The top-level bucket a definition belongs to. */
export function rootCategory(category: string | null | undefined): string {
  return categoryParts(category)[0] ?? UNCATEGORIZED;
}

/**
 * Builds the category tree from a flat definition list. A definition is filed
 * at its deepest segment and counted at every ancestor, so a parent's `count`
 * covers its whole subtree.
 */
export function groupByCategory(definitions: DefinitionSummary[]): CategoryGroup[] {
  const roots = new Map<string, Draft>();

  for (const definition of definitions) {
    const parts = categoryParts(definition.category);
    let level = roots;
    let path = "";

    for (const [index, part] of parts.entries()) {
      path = path ? `${path}${CATEGORY_SEPARATOR}${part}` : part;
      let node = level.get(part);
      if (!node) {
        node = { name: part, path, count: 0, definitions: [], kids: new Map() };
        level.set(part, node);
      }
      node.count += 1;
      if (index === parts.length - 1) node.definitions.push(definition);
      level = node.kids;
    }
  }

  return seal(roots);
}

function seal(level: Map<string, Draft>): CategoryGroup[] {
  return [...level.values()]
    .map((node) => ({
      name: node.name,
      path: node.path,
      count: node.count,
      definitions: node.definitions,
      children: seal(node.kids),
    }))
    .sort(compareGroups);
}

function compareGroups(left: CategoryGroup, right: CategoryGroup): number {
  const leftFallback = left.name === UNCATEGORIZED;
  const rightFallback = right.name === UNCATEGORIZED;
  if (leftFallback !== rightFallback) return leftFallback ? 1 : -1;
  if (right.count !== left.count) return right.count - left.count;
  return left.name.localeCompare(right.name, "zh-CN");
}

/** A rendered catalog row inside one category card: a flow, or a sub-heading. */
export type CategoryRow =
  | { kind: "flow"; key: string; definition: DefinitionSummary }
  | { kind: "subhead"; key: string; group: CategoryGroup };

/**
 * Flattens a group into render order: flows filed at this level first, then
 * each child preceded by its heading. Shared so PC and H5 cannot drift.
 */
export function flattenCategory(group: CategoryGroup): CategoryRow[] {
  const rows: CategoryRow[] = group.definitions.map((definition) => ({
    kind: "flow",
    key: definition.key,
    definition,
  }));
  for (const child of group.children) {
    rows.push({ kind: "subhead", key: child.path, group: child });
    for (const definition of child.definitions) {
      rows.push({ kind: "flow", key: definition.key, definition });
    }
  }
  return rows;
}

/**
 * Stable accent slot (0-7) for a category, so the same 大类 keeps its colour
 * across pages and reloads. Derived from the root segment only.
 */
export const CATEGORY_TONES = 8;

export function categoryTone(category: string | null | undefined): number {
  const label = rootCategory(category);
  let hash = 0;
  for (const char of label) {
    hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  }
  return hash % CATEGORY_TONES;
}
