/**
 * 组织架构领域组件：OrgTree（树选择）与 OrgTreeSelect（表单/筛选下拉树）。
 *
 * 三层组件化模式：
 *   数据层  useOrgRows —— 组织数据只请求一次（react-query 去重缓存），多组件复用
 *   UI 层   OrgTree / OrgTreeSelect —— 受控组件，对外暴露 value / onChange，
 *           可直接放进 antd Form.Item，也能配合业务页面的 useState 驱动筛选
 *   组装层  业务表单/筛选/列表通过外键元数据自动接线（见 relations.tsx 与 FilterBar）
 *
 * 数据只读自 ia_csc.region_org，不向远端写入任何内容。
 */
import { useMemo, useState, type ReactElement } from "react";
import { Empty, Input, Spin, Tag, Tree, TreeSelect } from "antd";
import { ApartmentOutlined, SearchOutlined } from "@ant-design/icons";
import { useList, type BaseRecord } from "@refinedev/core";

import { ORG_RESOURCE } from "./relations.tsx";

const TYPE_COLOR: Record<string, string> = {
  集团: "magenta",
  中心区域: "geekblue",
  项目公司: "cyan",
  项目: "green",
};

interface OrgRow {
  org_id: number;
  parent_id: number | null;
  org_name: string;
  org_type: string | null;
  ancestors: string | null;
  order_num: number | null;
  [key: string]: unknown;
}

interface OrgNode {
  key: number;
  org: OrgRow;
  children: OrgNode[];
}

// ---------------------------------------------------------------- 数据层

/** 组织数据共享 hook：多组件同时使用只发一次请求（react-query 缓存去重） */
export function useOrgRows(): { rows: OrgRow[]; loading: boolean } {
  const { result, query } = useList<BaseRecord>({
    resource: ORG_RESOURCE,
    pagination: { currentPage: 1, pageSize: 1000, mode: "server" },
    sorters: [
      { field: "order_num", order: "asc" },
      { field: "org_id", order: "asc" },
    ],
    queryOptions: { staleTime: 5 * 60_000, refetchOnWindowFocus: false },
  });
  return {
    rows: (result.data ?? []) as unknown as OrgRow[],
    loading: query.isLoading,
  };
}

function parentOf(org: OrgRow): number | undefined {
  const parent = org.parent_id;
  if (parent === null || parent === undefined || Number(parent) === 0) return undefined;
  return Number(parent);
}

/** 平铺组织数据 -> 树节点（parent_id 缺失/悬空的挂到根） */
function buildOrgNodes(rows: OrgRow[]): { roots: OrgNode[]; nodes: Map<number, OrgNode> } {
  const nodes = new Map<number, OrgNode>();
  for (const row of rows) {
    nodes.set(Number(row.org_id), { key: Number(row.org_id), org: row, children: [] });
  }
  const roots: OrgNode[] = [];
  for (const row of rows) {
    const node = nodes.get(Number(row.org_id));
    if (!node) continue;
    const parentId = parentOf(row);
    const parentNode = parentId === undefined ? undefined : nodes.get(parentId);
    if (parentId !== undefined && parentNode) parentNode.children.push(node);
    else roots.push(node);
  }
  return { roots, nodes };
}

// ---------------------------------------------------------------- UI 组件层

interface TreeDatum {
  key: number;
  value: number;
  title: ReactElement;
  children: TreeDatum[];
}

function toTreeData(
  nodes: OrgNode[],
  decorate?: (org: OrgRow) => ReactElement,
): TreeDatum[] {
  return nodes.map((node) => ({
    key: node.key,
    value: node.key,
    title: decorate ? decorate(node.org) : <span>{node.org.org_name}</span>,
    children: toTreeData(node.children, decorate),
  }));
}

function OrgTag({ type }: { type: string | null | undefined }): ReactElement | null {
  if (!type) return null;
  return (
    <Tag color={TYPE_COLOR[type] ?? "default"} style={{ marginInlineEnd: 0 }}>
      {type}
    </Tag>
  );
}

export interface OrgTreeProps {
  /** 当前选中的 org_id（受控） */
  value?: number | string | null;
  /** 选中/取消选中回调（取消 = undefined，方便业务页驱动筛选） */
  onChange?: (orgId: number | undefined) => void;
  /** 显示类型标签与子组织数量 */
  showMeta?: boolean;
  /** 显示搜索框 */
  showSearch?: boolean;
  loading?: boolean;
  style?: React.CSSProperties;
}

/** 组织架构树：受控组件，业务页面用它驱动筛选（左侧树 + 右侧表格模式） */
export function OrgTree({
  value,
  onChange,
  showMeta = true,
  showSearch = true,
  loading,
  style,
}: OrgTreeProps): ReactElement {
  const { rows, loading: rowsLoading } = useOrgRows();
  const [keyword, setKeyword] = useState("");
  const [expanded, setExpanded] = useState< number[]>([]);

  const { roots, nodes } = useMemo(() => buildOrgNodes(rows), [rows]);

  const decorate = useMemo(() => {
    if (!showMeta) return undefined;
    return (org: OrgRow): ReactElement => {
      const childCount = nodes.get(Number(org.org_id))?.children.length ?? 0;
      return (
        <span>
          <span style={{ marginInlineEnd: 6 }}>{org.org_name}</span>
          <OrgTag type={org.org_type} />
          {childCount > 0 ? (
            <span style={{ marginInlineStart: 6, fontSize: 12, color: "#999" }}>{childCount}</span>
          ) : null}
        </span>
      );
    };
  }, [showMeta, nodes]);

  const allKeys = useMemo(() => {
    const walk = (list: OrgNode[]): number[] => list.flatMap((n) => [n.key, ...walk(n.children)]);
    return walk(roots);
  }, [roots]);

  const searched = useMemo(() => {
    const text = keyword.trim().toLowerCase();
    if (!text) return { tree: toTreeData(roots, decorate), keys: allKeys };
    const keep = new Set<number>();
    for (const row of rows) {
      const hit =
        String(row.org_name ?? "").toLowerCase().includes(text) ||
        String(row.org_id) === text ||
        (row.ancestors ?? "").split(",").map((s) => s.trim()).includes(text);
      if (!hit) continue;
      keep.add(Number(row.org_id));
      for (const ancestor of (row.ancestors ?? "").split(",")) {
        const id = Number(ancestor.trim());
        if (Number.isFinite(id) && id !== 0) keep.add(id);
      }
    }
    const filterNodes = (list: TreeDatum[]): TreeDatum[] =>
      list
        .filter((node) => keep.has(node.key))
        .map((node) => ({ ...node, children: filterNodes(node.children) }));
    return { tree: filterNodes(toTreeData(roots, decorate)), keys: [...keep] };
  }, [keyword, roots, nodes, rows, decorate, allKeys]);

  return (
    <Spin spinning={loading ?? rowsLoading}>
      <div style={style}>
        {showSearch ? (
          <Input
            allowClear
            size="small"
            prefix={<SearchOutlined />}
            placeholder="搜索组织名称 / org_id"
            style={{ marginBottom: 8 }}
            value={keyword}
            onChange={(event) => {
              setKeyword(event.target.value);
              setExpanded([...searched.keys]);
            }}
          />
        ) : null}
        {searched.tree.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无组织数据" />
        ) : (
          <Tree<TreeDatum>
            blockNode
            showLine
            icon={<ApartmentOutlined />}
            treeData={searched.tree}
            selectedKeys={value !== undefined && value !== null ? [Number(value)] : []}
            expandedKeys={expanded.length > 0 ? expanded : searched.keys}
            onExpand={(keys) => setExpanded(keys as number[])}
            onSelect={(keys) => {
              const key = keys[0];
              // 再次点击已选节点 = 取消选择（返回 undefined 供业务清掉筛选）
              onChange?.(key === undefined ? undefined : Number(key));
            }}
          />
        )}
      </div>
    </Spin>
  );
}

export interface OrgTreeSelectProps {
  value?: number | string | null;
  onChange?: (orgId: number | undefined) => void;
  disabled?: boolean;
  allowClear?: boolean;
  placeholder?: string;
  style?: React.CSSProperties;
}

/** 组织树选择器：受控组件，Form.Item 直接可用（表单字段 / 筛选条件通用） */
export function OrgTreeSelect({
  value,
  onChange,
  disabled,
  allowClear = true,
  placeholder = "选择组织（支持搜索）",
  style,
}: OrgTreeSelectProps): ReactElement {
  const { rows, loading } = useOrgRows();
  const { roots } = useMemo(() => buildOrgNodes(rows), [rows]);

  const treeData = useMemo(
    () =>
      toTreeData(roots, (org) => (
        <span>
          <span style={{ marginInlineEnd: 6 }}>{org.org_name}</span>
          <OrgTag type={org.org_type} />
        </span>
      )),
    [roots],
  );

  return (
    <TreeSelect<number>
      value={value === null || value === undefined ? undefined : Number(value)}
      onChange={(next) => onChange?.(next)}
      treeData={treeData}
      loading={loading}
      disabled={disabled}
      allowClear={allowClear}
      showSearch
      treeNodeFilterProp="title"
      treeDefaultExpandAll={rows.length <= 50}
      placeholder={placeholder}
      maxTagCount="responsive"
      style={{ minWidth: 180, ...style }}
      notFoundContent={loading ? <Spin size="small" /> : "暂无组织数据"}
    />
  );
}
