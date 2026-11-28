/**
 * 业务物料：把领域逻辑封装成一个"可被编排复用"的组件。
 *
 * 这是需求 ③ 的样板：**组织结构树**把「parent_id 建树 + ancestors 层级路径 + 类型标签 + 搜索」
 * 这些领域逻辑封装在物料内部，对外只暴露一个 `select` 事件钩子；
 * 页面 spec 负责把它与详情、成员表**拼接**起来（见 presets 里的组织架构工作台）。
 *
 * 物料不取数：`rows` 由 spec 的 action 拉取后经 `$state` 传入 → 数据流可静态推理。
 */
import { useMemo, useState } from "react";
import { Empty, Input, Space, Spin, Tag, Tree, Typography } from "./ui.ts";
import { SearchOutlined } from "./ui.ts";
import { orgTreeContract } from "../contracts/business.ts";
import { defineMaterial } from "../catalog.ts";

interface OrgRow {
  [key: string]: unknown;
}

interface OrgNode {
  key: number;
  record: OrgRow;
  children: OrgNode[];
}

interface AntTreeNode {
  key: number;
  title: React.ReactNode;
  children: AntTreeNode[];
}

const TYPE_COLOR: Record<string, string> = {
  集团: "magenta",
  中心区域: "geekblue",
  项目公司: "cyan",
  项目: "green",
};

export const OrgTree = defineMaterial({
    ...orgTreeContract,
  impl: ({ props, emit }) => {
    const rows = (props.rows as OrgRow[]) ?? [];
    const idField = String(props.idField);
    const parentField = String(props.parentField);
    const labelField = String(props.labelField);
    const typeField = typeof props.typeField === "string" ? props.typeField : undefined;
    const aliasField = typeof props.aliasField === "string" ? props.aliasField : undefined;
    const [keyword, setKeyword] = useState("");

    const { treeData, byId, childrenOf, allKeys, depthKeys } = useMemo(() => {
      const nodes = new Map<number, OrgNode>();
      for (const row of rows) nodes.set(Number(row[idField]), { key: Number(row[idField]), record: row, children: [] });

      const roots: OrgNode[] = [];
      const kids = new Map<number, OrgRow[]>();
      for (const row of rows) {
        const node = nodes.get(Number(row[idField]))!;
        const rawParent = row[parentField];
        const parentId = rawParent === null || rawParent === undefined || Number(rawParent) === 0 ? undefined : Number(rawParent);
        const parent = parentId === undefined ? undefined : nodes.get(parentId);
        if (parentId !== undefined && parent) {
          parent.children.push(node);
          const list = kids.get(parentId) ?? [];
          list.push(row);
          kids.set(parentId, list);
        } else {
          roots.push(node);
        }
      }

      const toAnt = (node: OrgNode): AntTreeNode => ({
        key: node.key,
        title: (
          <Space size={6} style={{ maxWidth: "100%" }}>
            <Typography.Text ellipsis style={{ maxWidth: 170 }}>
              {String(node.record[labelField] ?? "")}
            </Typography.Text>
            {typeField && node.record[typeField] ? (
              <Tag color={TYPE_COLOR[String(node.record[typeField])] ?? "default"} style={{ marginInlineEnd: 0 }}>
                {String(node.record[typeField])}
              </Tag>
            ) : null}
            {aliasField && node.record[aliasField] ? (
              <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, maxWidth: 90 }}>
                {String(node.record[aliasField])}
              </Typography.Text>
            ) : null}
            {node.children.length > 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {node.children.length}
              </Typography.Text>
            ) : null}
          </Space>
        ),
        children: node.children.map(toAnt),
      });

      const collect = (list: OrgNode[]): number[] => list.flatMap((node) => [node.key, ...collect(node.children)]);
      const keys = collect(roots);

      // 默认展开前 N 层：按"从根出发的路径长度"筛选
      const expand: number[] = [];
      const walk = (node: OrgNode, depth: number): void => {
        if (depth < Number(props.defaultExpandDepth ?? 2)) expand.push(node.key);
        for (const child of node.children) walk(child, depth + 1);
      };
      for (const root of roots) walk(root, 0);

      return { treeData: roots.map(toAnt), byId: nodes, childrenOf: kids, allKeys: keys, depthKeys: expand };
    }, [rows, idField, parentField, labelField, typeField, aliasField, props.defaultExpandDepth]);

    const [expanded, setExpanded] = useState<number[] | undefined>(undefined);
    const effectiveExpanded = expanded ?? depthKeys;

    const searchResult = useMemo(() => {
      const text = keyword.trim().toLowerCase();
      if (!text) return { data: treeData, keys: [] as number[] };
      const keep = new Set<number>();
      for (const row of rows) {
        const hit =
          String(row[labelField] ?? "").toLowerCase().includes(text) ||
          (aliasField ? String(row[aliasField] ?? "").toLowerCase().includes(text) : false) ||
          String(row[idField]) === text;
        if (!hit) continue;
        keep.add(Number(row[idField]));
        for (const ancestor of String(row.ancestors ?? "").split(",")) {
          const id = Number(ancestor.trim());
          if (Number.isFinite(id) && id !== 0) keep.add(id);
        }
      }
      const filter = (list: AntTreeNode[]): AntTreeNode[] =>
        list.filter((node) => keep.has(node.key)).map((node) => ({ ...node, children: filter(node.children) }));
      return { data: filter(treeData), keys: [...keep] };
    }, [keyword, treeData, rows, labelField, aliasField, idField]);

    if (!props.loading && rows.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无组织数据（请检查取数 action）" />;
    }

    const chainOf = (id: number): OrgRow[] => {
      const record = byId.get(id)?.record;
      if (!record) return [];
      const ids = String(record.ancestors ?? "")
        .split(",")
        .map((item) => Number(item.trim()))
        .filter((value) => Number.isFinite(value) && value !== 0);
      return [...ids.map((value) => byId.get(value)?.record).filter((row): row is OrgRow => Boolean(row)), record];
    };

    return (
      <Space direction="vertical" size={8} style={{ width: "100%" }}>
        <Input
          allowClear
          prefix={<SearchOutlined />}
          placeholder={String(props.searchPlaceholder)}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Spin spinning={Boolean(props.loading)}>
          <div style={{ maxHeight: Number(props.height), overflow: "auto", paddingRight: 4 }}>
            <Tree
              blockNode
              showLine
              treeData={searchResult.data as never}
              expandedKeys={keyword.trim() ? searchResult.keys : effectiveExpanded}
              defaultExpandAll={false}
              selectedKeys={props.selectedId !== undefined ? [Number(props.selectedId)] : []}
              onExpand={(keys) => setExpanded(keys as number[])}
              onSelect={(keys) => {
                const key = keys[0];
                if (typeof key !== "number") return;
                const record = byId.get(key)?.record;
                if (!record) return;
                emit("select", {
                  org: key,
                  record,
                  children: childrenOf.get(key) ?? [],
                  chain: chainOf(key),
                });
              }}
            />
          </div>
        </Spin>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          共 {rows.length} 个节点 · 展开 {allKeys.length} 项
        </Typography.Text>
      </Space>
    );
  },
});
