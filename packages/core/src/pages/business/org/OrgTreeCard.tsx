/**
 * 组织树卡片：搜索、类别标签、展开/收起、树本体。
 */
import type { ReactElement } from "react";
import { Button, Card, Empty, Input, Space, Spin, Tag, Tree } from "antd";
import { ApartmentOutlined, SearchOutlined } from "@ant-design/icons";

import type { AntTreeNode } from "./model.ts";

export function OrgTreeCard({
  tree,
  loading,
  keyword,
  onKeywordChange,
  byType,
  typeColorOf,
  expandedKeys,
  autoExpand,
  selectedId,
  onExpandChange,
  onSelect,
  onExpandAll,
  onCollapseAll,
}: {
  tree: AntTreeNode[];
  loading: boolean;
  keyword: string;
  onKeywordChange: (value: string) => void;
  byType: Array<[string, number]>;
  typeColorOf: (type: string) => string;
  expandedKeys: number[];
  autoExpand: boolean;
  selectedId: number | undefined;
  onExpandChange: (keys: number[]) => void;
  onSelect: (key: number) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
}): ReactElement {
  return (
    <Card
      size="small"
      title={
        <Space>
          <ApartmentOutlined />
          组织树
        </Space>
      }
      extra={
        <Space size={4}>
          <Button size="small" onClick={onExpandAll}>
            全展开
          </Button>
          <Button size="small" onClick={onCollapseAll}>
            收起
          </Button>
        </Space>
      }
    >
      <Space direction="vertical" size={8} style={{ width: "100%" }}>
        <Input
          allowClear
          prefix={<SearchOutlined />}
          placeholder="搜索组织名称 / 别名 / org_id"
          value={keyword}
          onChange={(event) => onKeywordChange(event.target.value)}
        />
        <Space wrap size={4}>
          {byType.map(([type, count]) => (
            <Tag key={type} color={typeColorOf(type)}>
              {type} {count}
            </Tag>
          ))}
        </Space>
        <Spin spinning={loading}>
          <div style={{ maxHeight: "58vh", overflow: "auto", paddingRight: 4 }}>
            {tree.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的组织" />
            ) : (
              <Tree
                blockNode
                showLine
                treeData={tree}
                expandedKeys={expandedKeys}
                autoExpandParent={autoExpand}
                selectedKeys={selectedId !== undefined ? [selectedId] : []}
                onExpand={(keys) => onExpandChange(keys as number[])}
                onSelect={(keys) => {
                  const key = keys[0];
                  if (typeof key === "number") onSelect(key);
                }}
              />
            )}
          </div>
        </Spin>
      </Space>
    </Card>
  );
}
