/**
 * 元数据驱动的数据表格：列、类型渲染、排序、分页全部来自 PostgREST introspection。
 * 外键单元格批量映射为目标记录的显示名（useMany 一次拉取），悬停可见原始值。
 */
import type { ReactElement, ReactNode } from "react";
import { Table, Tooltip, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import type { BaseRecord, CrudSort } from "@refinedev/core";

import type { TableMeta } from "../postgrest/types.ts";
import { useFkLabelMaps } from "./domain/relations.tsx";
import { foreignKeyHref } from "./ValueCell.tsx";
import { ValueCell } from "./ValueCell.tsx";

export interface RecordTableProps {
  table: TableMeta;
  /** 要展示的列名（已按配置过滤） */
  columns: string[];
  data: BaseRecord[];
  loading?: boolean;
  /**
   * 服务端给的总数；`null` = **不知道**（没问、或问了但估不出来）。
   * 不知道不等于 0：0 会说「一条都没有」，而这里真正能说的是「这一页有几条」。
   */
  total: number | null;
  current: number;
  pageSize: number;
  sorters: CrudSort[];
  onPageChange: (page: number, pageSize: number) => void;
  onSortChange: (sorters: CrudSort[]) => void;
  onRowClick?: (record: BaseRecord) => void;
  /** 行尾操作列 */
  actionColumn?: (record: BaseRecord) => ReactNode;
  /** 字段显示名覆盖：列名 -> 显示名 */
  labels?: Record<string, string>;
  emptyText?: ReactNode;
  scrollX?: number;
  rowKeyField?: string;
  /** 是否显示分页（如"下级组织"这种小列表可关掉） */
  paginationEnabled?: boolean;
}

function isSortable(table: TableMeta, columnName: string): boolean {
  const column = table.columns.find((item) => item.name === columnName);
  if (!column) return false;
  return column.kind !== "json" && column.kind !== "array";
}

export function RecordTable(props: RecordTableProps): ReactElement {
  const {
    table,
    columns,
    data,
    loading,
    total,
    current,
    pageSize,
    sorters,
    onPageChange,
    onSortChange,
    onRowClick,
    actionColumn,
    labels,
    emptyText,
  } = props;

  // 外键列 -> 显示名映射（关联业务表数据交互：单元格展示名称而非裸 ID）
  const fkLabels = useFkLabelMaps(table, columns, data);

  const antColumns: ColumnsType<BaseRecord> = [];

  for (const name of columns) {
    const column = table.columns.find((item) => item.name === name);
    if (!column) continue;
    const sorter = sorters.find((item) => item.field === name);
    const labelsForColumn = fkLabels.get(name);
    antColumns.push({
      title: (
        <Tooltip title={column.description ? `${column.name} · ${column.description}` : column.pgType}>
          <span>
            {labels?.[name]?.trim() || column.name}
            {column.primaryKey ? <Typography.Text type="secondary"> ●</Typography.Text> : null}
          </span>
        </Tooltip>
      ),
      dataIndex: name,
      key: name,
      ellipsis: column.kind === "text" || column.kind === "json",
      align: column.kind === "integer" || column.kind === "number" ? "right" : undefined,
      width:
        column.kind === "boolean"
          ? 90
          : column.kind === "datetime"
            ? 180
            : column.kind === "integer" || column.kind === "number"
              ? 120
              : undefined,
      sortOrder: sorter ? (sorter.order === "desc" ? "descend" : "ascend") : null,
      sorter: isSortable(table, name),
      render: (value: unknown) => {
        // 外键且拿到映射：显示目标记录名称（点击跳目标筛选页，悬停看原始值）
        if (labelsForColumn && column.foreignKey && value !== null && value !== undefined) {
          const label = labelsForColumn.get(String(value));
          if (label) {
            const href = foreignKeyHref(table.schema, column.foreignKey, value);
            const content = href ? (
              <a href={href} onClick={(event) => event.stopPropagation()}>
                {label}
              </a>
            ) : (
              <span>{label}</span>
            );
            return (
              <Tooltip title={`${column.name} = ${String(value)}`}>{content}</Tooltip>
            );
          }
        }
        return <ValueCell value={value} column={column} schema={table.schema} />;
      },
    });
  }

  if (actionColumn) {
    antColumns.push({
      title: "操作",
      key: "__actions",
      fixed: "right",
      width: 140,
      render: (_: unknown, record: BaseRecord) => actionColumn(record),
    });
  }

  const rowKey = (record: BaseRecord): string => {
    const key = props.rowKeyField ? record[props.rowKeyField] : record.id;
    if (key !== undefined && key !== null) return String(key);
    return table.primaryKey.map((field) => String(record[field])).join("|");
  };

  /*
   * 总数未知（null）时页码条不能自己编一个总页数，也不能报出一个具体总数。
   * 推算只用于「还能不能点下一页」：短页 = 已经到底，此时推算值恰是真实总数；
   * 满页 = 至少还有一行没看见，于是多留一页可点，翻过去若为空会自动收敛。
   * 文案层永远说「共 ? 条」——把推算值当总数报出去就是谎报（F2）。
   */
  const totalKnown = typeof total === "number" && Number.isFinite(total);
  const pagerTotal = totalKnown
    ? total
    : data.length < pageSize
      ? (current - 1) * pageSize + data.length
      : current * pageSize + 1;

  return (
    <Table<BaseRecord>
      size="middle"
      rowKey={rowKey}
      loading={loading}
      columns={antColumns}
      dataSource={data}
      scroll={{ x: props.scrollX ?? "max-content" }}
      locale={{ emptyText: emptyText ?? "暂无数据" }}
      onChange={(_pagination, _filters, sorter) => {
        const list = Array.isArray(sorter) ? sorter : [sorter];
        const next: CrudSort[] = [];
        for (const item of list) {
          if (!item.order || !item.field) continue;
          next.push({
            field: String(item.field),
            order: item.order === "descend" ? "desc" : "asc",
          });
        }
        onSortChange(next);
      }}
      pagination={props.paginationEnabled === false ? false : {
        current,
        pageSize,
        total: pagerTotal,
        showSizeChanger: true,
        pageSizeOptions: ["10", "20", "50", "100"],
        showTotal: (_count, range) =>
          totalKnown ? `第 ${range[0]}-${range[1]} 条 / 共 ${total} 条` : `第 ${range[0]}-${range[1]} 条 / 共 ? 条`,
        onChange: onPageChange,
      }}
      onRow={(record) =>
        onRowClick
          ? {
              onClick: () => onRowClick(record),
              style: { cursor: "pointer" },
            }
          : {}
      }
    />
  );
}
