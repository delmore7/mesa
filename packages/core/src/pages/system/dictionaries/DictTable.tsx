/**
 * 字典列表（左栏）：选中 + 新建 + 编辑 + 删除。只渲染。
 */
import type { ReactElement } from "react";
import { Button, Card, List, Popconfirm, Space, Tag, Typography } from "antd";
import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";

import { type SystemDict } from "../../../system/types.ts";
import { SectionEmpty } from "../../../components/system-kit/feedback.tsx";

export function DictTable({
  dicts,
  selectedCode,
  canWrite,
  onSelect,
  onCreate,
  onRefresh,
  onEdit,
  onDelete,
}: {
  dicts: SystemDict[];
  selectedCode?: string;
  canWrite: boolean;
  onSelect: (code: string) => void;
  onCreate: () => void;
  onRefresh: () => void;
  onEdit: (dict: SystemDict) => void;
  onDelete: (dict: SystemDict) => void;
}): ReactElement {
  return (
    <Card
      size="small"
      title={
        <Space>
          字典
          <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
            {dicts.length} 个
          </Typography.Text>
        </Space>
      }
      extra={
        <Space>
          <Button size="small" icon={<ReloadOutlined />} onClick={onRefresh} />
          {canWrite ? (
            <Button size="small" type="primary" icon={<PlusOutlined />} onClick={onCreate}>
              新建
            </Button>
          ) : null}
        </Space>
      }
    >
      {dicts.length === 0 ? (
        <SectionEmpty
          description="还没有字典"
          action={
            canWrite ? (
              <Button type="primary" onClick={onCreate}>
                新建第一个字典
              </Button>
            ) : undefined
          }
        />
      ) : (
    <List
      size="small"
      dataSource={dicts}
      renderItem={(dict) => {
        const active = dict.code === selectedCode;
        return (
          <List.Item
            style={{
              cursor: "pointer",
              paddingInline: 8,
              borderRadius: 6,
              background: active ? "rgba(22,119,255,0.08)" : undefined,
            }}
            onClick={() => onSelect(dict.code)}
            actions={[
              <Button
                key="edit"
                size="small"
                type="link"
                disabled={!canWrite}
                onClick={(event) => {
                  event.stopPropagation();
                  onEdit(dict);
                }}
              >
                编辑
              </Button>,
              <Popconfirm
                key="delete"
                title={`删除字典 ${dict.name}？`}
                description={`其 ${dict.items.length} 个字典项会一并删除，且不可恢复。`}
                okText="删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
                disabled={!canWrite}
                onConfirm={() => onDelete(dict)}
              >
                <Button
                  size="small"
                  type="link"
                  danger
                  disabled={!canWrite}
                  onClick={(event) => event.stopPropagation()}
                >
                  删除
                </Button>
              </Popconfirm>,
            ]}
          >
            <List.Item.Meta
              title={
                <Space size={6}>
                  <Typography.Text strong={active}>{dict.name}</Typography.Text>
                  {dict.status === "disabled" ? <Tag>停用</Tag> : null}
                </Space>
              }
              description={
                <Space direction="vertical" size={0}>
                  <Typography.Text code style={{ fontSize: 12 }}>
                    {dict.code}
                  </Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {dict.items.length} 项
                    {dict.description ? ` · ${dict.description}` : ""}
                  </Typography.Text>
                </Space>
              }
            />
          </List.Item>
        );
      }}
        />
      )}
    </Card>
  );
}
