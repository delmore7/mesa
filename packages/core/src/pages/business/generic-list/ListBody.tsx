/**
 * 列表主体：RecordTable + 行操作（详情/编辑/删除）。
 */
import type { ReactElement } from "react";
import { applyHref } from "../../../router/hashRouter.tsx";
import { RecordTable } from "../../../components/RecordTable.tsx";
import { encodeRecordId } from "../../../lowcode/recordId.ts";

import { useRowActions } from "./RowActions.tsx";
import type { ListState } from "./useListState.ts";

export function ListBody({
  state,
  readOnly,
  canUpdate,
  canDelete,
}: {
  state: ListState;
  readOnly: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}): ReactElement | null {
  const { table, viewTable, config, basePath, page, size, sorters, query, result } = state;
  if (!table) return null;

  const actionColumn = useRowActions({
    table,
    resource: table.name,
    basePath,
    readOnly,
    canUpdate,
    canDelete,
    onChanged: () => void query.refetch(),
  });

  return (
    <RecordTable
      table={viewTable ?? table}
      columns={state.visibleColumns}
      data={result.data ?? []}
      loading={query.isLoading || query.isFetching}
      total={result.total ?? null}
      current={page}
      pageSize={size}
      sorters={sorters}
      labels={config?.columnLabels}
      onPageChange={(nextPage, nextSize) => {
        state.setPage(nextPage);
        state.setSize(nextSize);
      }}
      onSortChange={(next) => {
        state.setSorters(next);
        state.setPage(1);
      }}
      onRowClick={(record) => {
        const id = encodeRecordId(table.primaryKey, record);
        if (id) applyHref(`#${basePath}/show/${encodeURIComponent(id)}`);
      }}
      actionColumn={actionColumn}
    />
  );
}
