/** 页面结构树（只读结构 + 选中；增删排序在属性面板/物料面板）。 */
import type { ReactElement } from "react";
import { Empty, Space, Tag, Tree, Typography } from "antd";
import type { DataNode } from "antd/es/tree";

import type { ElementSpec, PageSpecV2 } from "../../../spec/types.ts";

function labelOf(element: ElementSpec): string {
  const props = (element.props ?? {}) as Record<string, unknown>;
  const value = props.title ?? props.text ?? props.label;
  return typeof value === "string" && value ? value : "";
}

export function StructureTree({
  spec,
  selectedId,
  onSelect,
}: {
  spec: PageSpecV2;
  selectedId: string | null;
  onSelect: (id: string) => void;
}): ReactElement {
  const build = (id: string, seen: Set<string>): DataNode | null => {
    if (seen.has(id)) return null;
    const element = spec.elements[id];
    if (!element) return null;
    const nextSeen = new Set(seen).add(id);
    const label = labelOf(element);
    return {
      key: id,
      title: (
        <Space size={6}>
          <Tag style={{ marginInlineEnd: 0 }}>{element.type}</Tag>
          {label ? <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text> : null}
          {element.children && element.children.length > 0 ? (
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>{element.children.length}</Typography.Text>
          ) : null}
        </Space>
      ),
      children: (element.children ?? [])
        .map((child) => build(child, nextSeen))
        .filter((node): node is DataNode => Boolean(node)),
    };
  };

  const root = build(spec.root, new Set());
  if (!root) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="根元素不存在" />;
  return (
    <Tree
      treeData={[root]}
      defaultExpandAll
      selectedKeys={selectedId ? [selectedId] : []}
      onSelect={(keys) => {
        const key = keys[0];
        if (typeof key === "string") onSelect(key);
      }}
    />
  );
}
