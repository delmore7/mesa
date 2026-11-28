/**
 * 列表页行操作：详情 / 编辑 / 删除（删除带确认，只读态不渲染）。
 */
import type { ReactElement } from "react";
import { Button, Popconfirm, Space, message } from "antd";
import { DeleteOutlined, EditOutlined } from "@ant-design/icons";

import { useDelete } from "@refinedev/core";

import { applyHref } from "../../../router/hashRouter.tsx";
import { errorMessage } from "../../../components/format.ts";
import { encodeRecordId } from "../../../lowcode/recordId.ts";
import type { TableMeta } from "../../../postgrest/types.ts";

export function useRowActions({
  table,
  resource,
  basePath,
  readOnly,
  canUpdate,
  canDelete,
  onChanged,
}: {
  table: TableMeta;
  resource: string;
  basePath: string;
  readOnly: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  onChanged: () => void;
}): (record: Record<string, unknown>) => ReactElement {
  const deleteMutation = useDelete();

  return (record) => {
    const id = encodeRecordId(table.primaryKey, record);
    return (
      <Space size={4}>
        <Button
          size="small"
          type="link"
          disabled={!id}
          onClick={(event) => {
            event.stopPropagation();
            if (id) applyHref(`#${basePath}/show/${encodeURIComponent(id)}`);
          }}
        >
          详情
        </Button>
        {!readOnly && canUpdate ? (
          <Button
            size="small"
            type="link"
            icon={<EditOutlined />}
            disabled={!id}
            onClick={(event) => {
              event.stopPropagation();
              if (id) applyHref(`#${basePath}/edit/${encodeURIComponent(id)}`);
            }}
          />
        ) : null}
        {!readOnly && canDelete ? (
          <Popconfirm
            title="确认删除这条记录？"
            description="当前平台为只读模式时该操作会被拦截"
            onConfirm={() => {
              deleteMutation.mutate(
                { resource, id: id ?? "" },
                {
                  onSuccess: () => {
                    void message.success("已删除");
                    onChanged();
                  },
                  onError: (error: unknown) => {
                    void message.error(errorMessage(error));
                  },
                },
              );
            }}
          >
            <Button
              size="small"
              type="link"
              danger
              icon={<DeleteOutlined />}
              disabled={!id}
              onClick={(event) => event.stopPropagation()}
            />
          </Popconfirm>
        ) : null}
      </Space>
    );
  };
}
