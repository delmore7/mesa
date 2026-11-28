/**
 * 字段详情表：按列元数据渲染 Descriptions（PK/FK 标记、json/text 占整行）。
 */
import type { ReactElement } from "react";
import { Card, Descriptions, Space, Spin, Tag } from "antd";

import { ValueCell } from "../../../components/ValueCell.tsx";
import type { TableMeta } from "../../../postgrest/types.ts";

export function ShowFields({
  table,
  record,
  loading,
  labels,
}: {
  table: TableMeta;
  record: Record<string, unknown> | undefined;
  loading: boolean;
  labels: Record<string, string> | undefined;
}): ReactElement {
  return (
    <Card>
      <Spin spinning={loading}>
        {record ? (
          <Descriptions
            bordered
            size="small"
            column={{ xs: 1, sm: 1, md: 2, lg: 2, xl: 3 }}
            items={table.columns.map((column) => {
              const label = labels?.[column.name]?.trim() || column.name;
              return {
                key: column.name,
                label: (
                  <Space size={4}>
                    <span>{label}</span>
                    {column.primaryKey ? <Tag color="gold">PK</Tag> : null}
                    {column.foreignKey ? <Tag color="cyan">FK</Tag> : null}
                  </Space>
                ),
                span:
                  column.kind === "json" || column.kind === "text"
                    ? { xs: 1, sm: 1, md: 2, lg: 2, xl: 3 }
                    : 1,
                children: (
                  <ValueCell value={record[column.name]} column={column} schema={table.schema} />
                ),
              };
            })}
          />
        ) : null}
      </Spin>
    </Card>
  );
}
