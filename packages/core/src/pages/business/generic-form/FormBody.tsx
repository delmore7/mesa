/**
 * 表单主体：字段渲染 + 提交按钮。
 */
import type { ReactElement } from "react";
import { Button, Card, Form, Space, Spin } from "antd";
import type { FormInstance } from "antd";
import { SaveOutlined } from "@ant-design/icons";

import { AutoFormItems } from "../../../components/AutoFormFields.tsx";
import { applyHref } from "../../../router/hashRouter.tsx";
import type { TableMeta } from "../../../postgrest/types.ts";

import { FormHeader } from "./FormHeader.tsx";
import { useFormSubmit } from "./useFormSubmit.ts";

export function FormBody({
  resource,
  mode,
  id,
  basePath,
  table,
  columns,
  labels,
  title,
  form,
  editLoading,
}: {
  resource: string;
  mode: "create" | "edit";
  id?: string;
  basePath: string;
  table: TableMeta;
  columns: string[];
  labels: Record<string, string> | undefined;
  title: string;
  form: FormInstance;
  editLoading: boolean;
}): ReactElement {
  const { onSubmit, pending } = useFormSubmit({ resource, mode, id, basePath, table, columns });

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <FormHeader basePath={basePath} resource={resource} title={title} />

      <Card>
        <Spin spinning={editLoading}>
          <Form form={form} layout="vertical" style={{ maxWidth: 880 }} onFinish={onSubmit}>
            <AutoFormItems table={table} columns={columns} mode={mode} labels={labels} />
            <Space>
              <Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={pending}>
                保存
              </Button>
              <Button onClick={() => applyHref(`#${basePath}`)}>取消</Button>
            </Space>
          </Form>
        </Spin>
      </Card>
    </Space>
  );
}
