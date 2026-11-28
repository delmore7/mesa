/**
 * 通用详情页（workbench）：按列元数据渲染 Descriptions，附带外键跳转与原始 JSON。
 *
 * 主键策略：单列主键走 provider 的 getOne（meta.idColumnName）；
 * 联合主键由 provider 适配层降级为带条件的单行查询，因此这里无需特殊处理。
 *
 * 一功能一目录（docs/requirements/page-layout.md）：
 *   ShowHeader.tsx  头部（返回/刷新/编辑）
 *   ShowFields.tsx  字段表
 */
import { type ReactElement } from "react";
import { Alert, Button, Card, Result, Space } from "antd";
import { useOne, type BaseRecord } from "@refinedev/core";

import { catalogStore } from "../../../catalog/catalogStore.ts";
import { appConfig } from "../../../config.ts";
import { useResourceConfig } from "../../../lowcode/resourceStore.ts";
import { applyHref, useResourceBasePath } from "../../../router/hashRouter.tsx";
import { useEmbedState } from "../../../micro/embed.ts";
import { useCan } from "../../../permission/usePermission.ts";
import { errorMessage, prettyJson } from "../../../components/format.ts";

import { ShowFields } from "./ShowFields.tsx";
import { ShowHeader } from "./ShowHeader.tsx";

export function GenericShow({ resource, id }: { resource: string; id: string }): ReactElement {
  const table = catalogStore.getTable(resource);
  const config = useResourceConfig(resource);
  const basePath = useResourceBasePath(resource);
  const embed = useEmbedState();
  const canUpdate = useCan(config?.id ?? resource, "update");
  const readOnly = appConfig.readOnly || embed.forceReadOnly || (config?.readOnly ?? true);

  const { result, query } = useOne<BaseRecord>({
    resource,
    id,
    queryOptions: { enabled: Boolean(table) && Boolean(id), refetchOnWindowFocus: false },
  });

  if (!table) {
    return <Result status="404" title="未知资源" subTitle={resource} />;
  }

  if (table.primaryKey.length === 0) {
    return (
      <Result
        status="warning"
        title="该对象没有主键，无法定位单条记录"
        subTitle={`${resource} 是视图/无主键表，请使用列表页浏览数据。`}
        extra={
          <Button type="primary" onClick={() => applyHref(`#${basePath}`)}>
            返回列表
          </Button>
        }
      />
    );
  }

  const record = result as Record<string, unknown> | undefined;
  const loaded = !query.isLoading && !query.isFetching;
  const notFound = loaded && !record && !query.isError;

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <ShowHeader
        table={table}
        resource={resource}
        id={id}
        label={config?.label ?? table.description ?? table.name}
        basePath={basePath}
        readOnly={readOnly}
        canUpdate={canUpdate}
        refreshing={query.isFetching}
        onRefresh={() => void query.refetch()}
      />

      {query.isError ? (
        <Alert type="error" showIcon message="加载失败" description={errorMessage(query.error)} />
      ) : null}

      {notFound ? (
        <Result
          status="404"
          title="未找到记录"
          subTitle={`${resource} 中不存在 ${table.primaryKey.join("+")} = ${id}`}
          extra={
            <Button type="primary" onClick={() => applyHref(`#${basePath}`)}>
              返回列表
            </Button>
          }
        />
      ) : (
        <ShowFields
          table={table}
          record={record}
          loading={query.isLoading}
          labels={config?.columnLabels}
        />
      )}

      <Card size="small" title="原始 JSON（PostgREST 返回值）">
        <pre style={{ maxHeight: 360, overflow: "auto", margin: 0, fontSize: 12 }}>
          {record ? prettyJson(record) : "—"}
        </pre>
      </Card>
    </Space>
  );
}
