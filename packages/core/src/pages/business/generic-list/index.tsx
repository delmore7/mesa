/**
 * 通用列表页（workbench）：列、筛选项、排序、主键全部由 PostgREST introspection 推导。
 *
 * 一功能一目录（docs/requirements/page-layout.md）：
 *   useListState.ts   状态与派生（分页/筛选/排序/URL 同步/列推导/取数）
 *   ListHeader.tsx    标题与操作
 *   ListNotFound.tsx  未知资源提示
 *   RowActions.tsx    行操作（详情/编辑/删除）
 */
import type { ReactElement } from "react";
import { Alert, Empty, Space, Typography } from "antd";

import { useCatalog } from "../../../catalog/catalogStore.ts";
import { appConfig } from "../../../config.ts";
import { useHashLocation } from "../../../router/hashRouter.tsx";
import { useEmbedState } from "../../../micro/embed.ts";
import { useCan } from "../../../permission/usePermission.ts";
import { FilterBar } from "../../../components/FilterBar.tsx";
import { errorMessage } from "../../../components/format.ts";

import { ListBody } from "./ListBody.tsx";
import { ListHeader } from "./ListHeader.tsx";
import { ListNotFound } from "./ListNotFound.tsx";
import { useListState } from "./useListState.ts";

export function GenericList({ resource }: { resource: string }): ReactElement {
  const catalog = useCatalog();
  const location = useHashLocation();
  const embed = useEmbedState();
  const state = useListState(resource);
  const { table, viewTable, config, query, result } = state;

  // 按钮级权限（UX 级，未启用 RBAC 时恒为 true）
  const permissionObj = config?.id ?? resource;
  const canCreate = useCan(permissionObj, "create");
  const canUpdate = useCan(permissionObj, "update");
  const canDelete = useCan(permissionObj, "delete");

  if (catalog.status === "loading" && !table) {
    return <Empty description="正在加载元数据…" />;
  }
  if (!table) return <ListNotFound resource={resource} />;

  const readOnly = appConfig.readOnly || embed.forceReadOnly || (config?.readOnly ?? true);

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <ListHeader
        table={table}
        resource={resource}
        label={config?.label ?? table.description ?? table.name}
        basePath={state.basePath}
        readOnly={readOnly}
        canCreate={canCreate}
        total={result.total ?? 0}
        refreshing={query.isFetching}
        onRefresh={() => void query.refetch()}
      />

      {query.isError ? (
        <Alert type="error" showIcon message="查询失败" description={errorMessage(query.error)} />
      ) : null}

      <FilterBar
        table={viewTable ?? table}
        columns={state.filterColumns}
        filters={state.filters}
        loading={query.isFetching}
        labels={config?.columnLabels}
        onSearch={(next) => {
          state.setFilters(next);
          state.setPage(1);
        }}
      />

      <ListBody state={state} readOnly={readOnly} canUpdate={canUpdate} canDelete={canDelete} />

      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        共 {state.visibleColumns.length} 列 · 可筛选 {state.filterColumns.length} 个字段 · 当前 URL：
        <Typography.Text code>{`#${location.raw}`}</Typography.Text>
      </Typography.Text>
    </Space>
  );
}
