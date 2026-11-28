/**
 * 下级组织卡：复用通用 RecordTable 渲染。
 */
import type { ReactElement } from "react";
import { Card, Empty, Space, Tag } from "antd";
import { ApartmentOutlined } from "@ant-design/icons";

import { RecordTable } from "../../../components/RecordTable.tsx";
import type { ResourceConfig } from "../../../lowcode/resourceStore.ts";
import type { TableMeta } from "../../../postgrest/types.ts";
import type { OrgRow } from "./model.ts";

export function OrgChildrenCard({
  orgMeta,
  orgConfig,
  children,
  onSelect,
}: {
  orgMeta: TableMeta | undefined;
  orgConfig: ResourceConfig | undefined;
  children: OrgRow[];
  onSelect: (id: number) => void;
}): ReactElement {
  return (
    <Card
      size="small"
      title={
        <Space>
          <ApartmentOutlined />
          下级组织
          <Tag>{children.length}</Tag>
        </Space>
      }
    >
      {orgMeta && children.length > 0 ? (
        <RecordTable
          table={orgMeta}
          columns={["org_id", "org_name", "org_type", "outfall_count", "status"]}
          labels={orgConfig?.columnLabels}
          data={children as unknown as Array<Record<string, unknown>>}
          total={children.length}
          current={1}
          pageSize={children.length}
          sorters={[]}
          paginationEnabled={false}
          onPageChange={() => undefined}
          onSortChange={() => undefined}
          onRowClick={(record) => onSelect(Number(record.org_id))}
        />
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有下级组织" />
      )}
    </Card>
  );
}
