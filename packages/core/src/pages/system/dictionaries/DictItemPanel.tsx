/**
 * 字典项面板（右栏）：标题 + 新增入口 + 表格。只做编排。
 *
 * 单独成组件而不是塞进 dictionaries/index.tsx：那一页已经有「左字典 / 右字典项」
 * 两个关注点，再叠一层表格与空态就超出行数阈值（一页一目录约定）。
 */
import type { ReactElement } from "react";
import { Button, Card, Space, Typography } from "antd";
import { PlusOutlined } from "@ant-design/icons";

import type { SystemDict, SystemDictItem } from "../../../system/types.ts";

import { SectionEmpty } from "../../../components/system-kit/feedback.tsx";
import { DictItemTable } from "./DictItemTable.tsx";

export function DictItemPanel({
  dict,
  canWrite,
  onCreate,
  onEdit,
  onDelete,
}: {
  dict?: SystemDict;
  canWrite: boolean;
  onCreate: () => void;
  onEdit: (item: SystemDictItem) => void;
  onDelete: (item: SystemDictItem) => void;
}): ReactElement {
  return (
    <Card
      size="small"
      title={
        <Space>
          字典项
          {dict ? (
            <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
              {dict.name}（{dict.code}）
            </Typography.Text>
          ) : null}
        </Space>
      }
      extra={
        dict && canWrite ? (
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={onCreate}>
            新增项
          </Button>
        ) : null
      }
    >
      {!dict ? (
        <SectionEmpty description="先在左侧选择一个字典" />
      ) : dict.items.length === 0 ? (
        <SectionEmpty
          description="该字典还没有项"
          action={
            canWrite ? (
              <Button type="primary" onClick={onCreate}>
                新增第一项
              </Button>
            ) : undefined
          }
        />
      ) : (
        <DictItemTable items={dict.items} canWrite={canWrite} onEdit={onEdit} onDelete={onDelete} />
      )}
    </Card>
  );
}
