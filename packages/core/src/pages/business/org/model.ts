/**
 * 组织树的模型与纯函数（无副作用，可 Node 验证）。
 *
 * 数据源是示例库 `ia_csc.region_org` 的 `parent_id + ancestors` 物化路径；
 * 这是**业务成品页**的呈现逻辑，不是平台 IAM（平台组织见 packages/core/src/iam）。
 */
import type { ReactElement } from "react";

export const ORG_SCHEMA = "ia_csc";
export const ORG_RESOURCE = "ia_csc.region_org";
export const MEMBER_RESOURCE = "ia_csc.region_user";

export interface OrgRow {
  org_id: number;
  parent_id: number | null;
  org_name: string;
  org_type: string | null;
  outfall_count: number | null;
  ancestors: string | null;
  order_num: number | null;
  status: string | null;
  create_time: string | null;
  alias_name: string | null;
  [key: string]: unknown;
}

export interface OrgNode {
  key: number;
  org: OrgRow;
  children: OrgNode[];
}

export interface AntTreeNode {
  key: number;
  title: ReactElement;
  children: AntTreeNode[];
}

const TYPE_COLOR: Record<string, string> = {
  集团: "magenta",
  中心区域: "geekblue",
  项目公司: "cyan",
  项目: "green",
};

export function typeColor(type: string | null | undefined): string {
  return (type && TYPE_COLOR[type]) || "default";
}

export function parentOf(org: OrgRow): number | undefined {
  const parent = org.parent_id;
  if (parent === null || parent === undefined || Number(parent) === 0) return undefined;
  return Number(parent);
}

/** 由平铺数据构建树 + 索引（parent_id 缺失的挂到根） */
export function buildTree(rows: OrgRow[]): {
  roots: OrgNode[];
  nodes: Map<number, OrgNode>;
  childrenOf: Map<number, OrgRow[]>;
} {
  const nodes = new Map<number, OrgNode>();
  for (const row of rows) nodes.set(Number(row.org_id), { key: Number(row.org_id), org: row, children: [] });

  const roots: OrgNode[] = [];
  const childrenOf = new Map<number, OrgRow[]>();

  for (const row of rows) {
    const node = nodes.get(Number(row.org_id))!;
    const parentId = parentOf(row);
    const parentNode = parentId === undefined ? undefined : nodes.get(parentId);
    if (parentId !== undefined && parentNode) {
      parentNode.children.push(node);
      const list = childrenOf.get(parentId) ?? [];
      list.push(row);
      childrenOf.set(parentId, list);
    } else {
      roots.push(node);
    }
  }
  return { roots, nodes, childrenOf };
}

export function collectKeys(nodes: OrgNode[]): number[] {
  return nodes.flatMap((node) => [node.key, ...collectKeys(node.children)]);
}

export function pathOf(org: OrgRow, nodes: Map<number, OrgNode>): OrgRow[] {
  const ids = (org.ancestors ?? "")
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((id) => Number.isFinite(id) && id !== 0);
  const chain = ids.map((id) => nodes.get(id)?.org).filter((row): row is OrgRow => Boolean(row));
  return [...chain, org];
}

/** 按关键字过滤树：只保留命中节点及其祖先链 */
export function filterTree(
  tree: AntTreeNode[],
  rows: OrgRow[],
  keyword: string,
): { tree: AntTreeNode[]; keys: number[] } {
  const text = keyword.trim().toLowerCase();
  if (!text) return { tree, keys: [] };

  const keep = new Set<number>();
  for (const row of rows) {
    const hit =
      String(row.org_name ?? "").toLowerCase().includes(text) ||
      String(row.alias_name ?? "").toLowerCase().includes(text) ||
      String(row.org_id) === text;
    if (!hit) continue;
    keep.add(Number(row.org_id));
    for (const ancestor of (row.ancestors ?? "").split(",")) {
      const id = Number(ancestor.trim());
      if (Number.isFinite(id) && id !== 0) keep.add(id);
    }
  }

  const filterNodes = (list: AntTreeNode[]): AntTreeNode[] =>
    list.filter((node) => keep.has(node.key)).map((node) => ({ ...node, children: filterNodes(node.children) }));

  return { tree: filterNodes(tree), keys: [...keep] };
}
