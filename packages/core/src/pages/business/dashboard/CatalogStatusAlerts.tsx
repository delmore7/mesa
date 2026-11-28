/**
 * 元数据加载状态提示：全失败 / 部分失败。
 */
import type { ReactElement } from "react";
import { Alert, Space, Typography } from "antd";

import { useCatalog } from "../../../catalog/catalogStore.ts";

export function CatalogStatusAlerts(): ReactElement {
  const catalog = useCatalog();

  return (
    <>
      {catalog.status === "error" ? (
        <Alert
          type="error"
          showIcon
          message="元数据加载失败"
          description={
            <Space direction="vertical" size={2}>
              {Object.entries(catalog.errors).map(([schema, error]) => (
                <span key={schema}>
                  <Typography.Text code>{schema}</Typography.Text>：{error}
                </span>
              ))}
            </Space>
          }
        />
      ) : null}

      {catalog.status === "partial" ? (
        <Alert
          type="warning"
          showIcon
          message="部分 schema 加载失败"
          description={Object.entries(catalog.errors).map(([schema, error]) => (
            <div key={schema}>
              <Typography.Text code>{schema}</Typography.Text>：{error}
            </div>
          ))}
        />
      ) : null}
    </>
  );
}
