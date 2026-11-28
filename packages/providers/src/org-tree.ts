import type { DirectoryOrgUnit, DirectoryOrgUnitNode } from "./types.ts";

export function buildOrgTree(units: DirectoryOrgUnit[]): DirectoryOrgUnitNode[] {
  const nodes = new Map<string, DirectoryOrgUnitNode>();
  for (const unit of units) {
    nodes.set(unit.id, { ...unit, children: [] });
  }
  const roots: DirectoryOrgUnitNode[] = [];
  for (const unit of units) {
    const node = nodes.get(unit.id)!;
    const parent = unit.parentId ? nodes.get(unit.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  // Cycles or orphan chains: break the parent link and surface a root.
  for (const unit of units) {
    if (isDescendant(roots, unit.id)) continue;
    const node = nodes.get(unit.id)!;
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (parent) parent.children = parent.children.filter((child) => child.id !== node.id);
    node.parentId = null;
    roots.push(node);
  }
  sortTree(roots);
  return roots;
}

function isDescendant(nodes: DirectoryOrgUnitNode[], id: string): boolean {
  for (const node of nodes) {
    if (node.id === id || isDescendant(node.children, id)) return true;
  }
  return false;
}

function sortTree(nodes: DirectoryOrgUnitNode[]): void {
  nodes.sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
  for (const node of nodes) sortTree(node.children);
}
