/**
 * 组织页的状态与派生：选中、展开、搜索、树数据、统计。
 */
import { useMemo, useState } from "react";
import type { ReactElement } from "react";
import { Space, Tag, Typography } from "antd";

import { parseHash } from "../../../router/hashRouter.tsx";

import {
  buildTree,
  collectKeys,
  filterTree,
  pathOf,
  typeColor,
  type AntTreeNode,
  type OrgNode,
  type OrgRow,
} from "./model.ts";

export interface OrgState {
  keyword: string;
  setKeyword: (value: string) => void;
  expandedKeys: number[];
  autoExpand: boolean;
  setExpandedKeys: (keys: number[]) => void;
  setAutoExpand: (value: boolean) => void;
  selectedId: number | undefined;
  setSelectedId: (id: number) => void;
  effectiveSelectedId: number | undefined;
  effectiveExpanded: number[];
  rows: OrgRow[];
  roots: OrgNode[];
  nodes: Map<number, OrgNode>;
  selected: OrgRow | undefined;
  children: OrgRow[];
  chain: OrgRow[];
  stats: {
    total: number;
    byType: Array<[string, number]>;
    depth: number;
    roots: number;
  };
  treeData: AntTreeNode[];
  searched: { tree: AntTreeNode[]; keys: number[] };
}

export function useOrgState(rows: OrgRow[]): OrgState {
  const [keyword, setKeyword] = useState("");
  // 支持 `#/org?t=3` 深链：嵌入到主应用时可用 URL 固定初始选中组织
  const [selectedId, setSelectedId] = useState<number | undefined>(() => {
    const t = Number(parseHash(window.location.hash).query.get("t"));
    return Number.isFinite(t) && t !== 0 ? t : undefined;
  });
  const [expandedKeys, setExpandedKeys] = useState<number[]>([]);
  const [autoExpand, setAutoExpand] = useState(true);

  const { roots, nodes, childrenOf } = useMemo(() => buildTree(rows), [rows]);

  const effectiveSelectedId = selectedId ?? roots[0]?.key;
  const effectiveExpanded = useMemo(() => {
    if (expandedKeys.length > 0) return expandedKeys;
    return collectKeys(roots).filter((key) => pathOf(nodes.get(key)!.org, nodes).length <= 3);
  }, [expandedKeys, roots, nodes]);

  const selected = effectiveSelectedId !== undefined ? nodes.get(effectiveSelectedId)?.org : undefined;
  const children = effectiveSelectedId !== undefined ? (childrenOf.get(effectiveSelectedId) ?? []) : [];
  const chain = selected ? pathOf(selected, nodes) : [];

  const stats = useMemo(() => {
    const byType = new Map<string, number>();
    let maxDepth = 0;
    for (const row of rows) {
      const type = row.org_type ?? "未分类";
      byType.set(type, (byType.get(type) ?? 0) + 1);
      maxDepth = Math.max(maxDepth, pathOf(row, nodes).length);
    }
    return {
      total: rows.length,
      byType: [...byType.entries()].sort((a, b) => b[1] - a[1]),
      depth: maxDepth,
      roots: roots.length,
    };
  }, [rows, nodes, roots]);

  const treeData: AntTreeNode[] = useMemo(() => {
    const toNode = (node: OrgNode): AntTreeNode => ({
      key: node.key,
      title: (
        <Space size={6}>
          <span>{node.org.org_name}</span>
          {node.org.org_type ? (
            <Tag color={typeColor(node.org.org_type)} style={{ marginInlineEnd: 0 }}>
              {node.org.org_type}
            </Tag>
          ) : null}
          {node.children.length > 0 ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {node.children.length}
            </Typography.Text>
          ) : null}
        </Space>
      ) as ReactElement,
      children: node.children.map(toNode),
    });
    return roots.map(toNode);
  }, [roots]);

  const searched = useMemo(() => filterTree(treeData, rows, keyword), [keyword, treeData, rows]);

  return {
    keyword,
    setKeyword,
    expandedKeys,
    autoExpand,
    setExpandedKeys,
    setAutoExpand,
    selectedId,
    setSelectedId,
    effectiveSelectedId,
    effectiveExpanded,
    rows,
    roots,
    nodes,
    selected,
    children,
    chain,
    stats,
    treeData,
    searched,
  };
}
