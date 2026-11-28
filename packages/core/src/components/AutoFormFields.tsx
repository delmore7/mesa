/**
 * 元数据驱动的表单字段：按列类型自动选控件（文本/数字/开关/日期/JSON/数组/enum/外键）。
 */
import type { ReactElement } from "react";
import { DatePicker, Form, Input, InputNumber, Select, Switch, Tooltip, Typography } from "antd";
import dayjs from "dayjs";
import { useList } from "@refinedev/core";

import { catalogStore, guessLabelColumn } from "../catalog/catalogStore.ts";
import { isOrgReference } from "./domain/relations.tsx";
import { OrgTreeSelect } from "./domain/orgTree.tsx";
import type { ColumnMeta, ColumnRef, TableMeta } from "../postgrest/types.ts";

function labelNode(column: ColumnMeta, labels?: Record<string, string>): ReactElement {
  const required = column.required && !column.hasDefault;
  const display = labels?.[column.name]?.trim() || column.name;
  return (
    <Tooltip
      title={
        <div style={{ fontSize: 12 }}>
          <div>字段：{column.name}</div>
          <div>类型：{column.pgType}</div>
          {column.description ? <div>注释：{column.description}</div> : null}
          {column.hasDefault ? <div>默认值：{column.defaultValue}</div> : null}
          {column.foreignKey ? (
            <div>
              外键：{column.foreignKey.table}.{column.foreignKey.column}
            </div>
          ) : null}
          {column.maxLength ? <div>最大长度：{column.maxLength}</div> : null}
        </div>
      }
    >
      <span>
        {display}
        {required ? <Typography.Text type="danger"> *</Typography.Text> : null}
      </span>
    </Tooltip>
  );
}

function requiredRule(
  column: ColumnMeta,
  labels?: Record<string, string>,
): { required: boolean; message: string } | undefined {
  if (!column.required || column.hasDefault) return undefined;
  const display = labels?.[column.name]?.trim() || column.name;
  return { required: true, message: `${display} 不能为空` };
}

// ---------------------------------------------------------------- 外键下拉

export function ForeignKeySelect({
  reference,
  schema,
  value,
  onChange,
  disabled,
}: {
  reference: ColumnRef;
  schema: string;
  value?: unknown;
  /** Form.Item 注入的受控回调；不透传会导致选中值写不进表单 */
  onChange?: (value: unknown) => void;
  disabled?: boolean;
}): ReactElement {
  const table =
    catalogStore.getTable(`${schema}.${reference.table}`) ??
    catalogStore.getTable(reference.table);
  const resource = table ? `${table.schema}.${table.name}` : `${schema}.${reference.table}`;
  const primaryKey = table?.primaryKey[0] ?? reference.column;
  const labelColumn = table ? guessLabelColumn(table) : undefined;
  const select = [primaryKey, labelColumn?.name].filter(Boolean).join(",");

  const { result, query } = useList({
    resource,
    pagination: { currentPage: 1, pageSize: 50, mode: "server" },
    meta: { select },
    queryOptions: { enabled: true, staleTime: 60_000 },
  });

  const rows = result.data ?? [];
  const options = rows.map((row) => ({
    label: `${labelColumn ? String(row[labelColumn.name] ?? "") : ""}${
      labelColumn ? " · " : ""
    }${String(row[primaryKey])}`,
    value: row[primaryKey] as string | number,
  }));

  if (value !== undefined && value !== null && !options.some((option) => option.value === value)) {
    options.unshift({ label: String(value), value: value as string | number });
  }

  return (
    <Select
      allowClear
      showSearch
      disabled={disabled}
      loading={query.isLoading}
      optionFilterProp="label"
      placeholder={table ? `从 ${resource} 选择（前 50 条）` : "外键引用"}
      options={options}
      notFoundContent={query.isLoading ? "加载中…" : "无可选项"}
      onChange={(next) => onChange?.(next)}
    />
  );
}

// ---------------------------------------------------------------- 单个字段

function controlFor(
  column: ColumnMeta,
  table: TableMeta,
  mode: "create" | "edit",
  disabled: boolean,
): ReactElement {
  const locked = disabled || (column.primaryKey && mode === "edit" && !column.hasDefault);

  if (column.foreignKey) {
    // 组织架构表升级为树选择器（领域组件），其余外键走通用下拉
    if (isOrgReference(table.schema, column.foreignKey)) {
      return <OrgTreeSelect disabled={locked} />;
    }
    return (
      <ForeignKeySelect
        reference={column.foreignKey}
        schema={table.schema}
        disabled={locked}
      />
    );
  }

  switch (column.kind) {
    case "boolean":
      return <Switch disabled={locked} />;
    case "integer":
      return <InputNumber disabled={locked} style={{ width: "100%" }} precision={0} />;
    case "number":
      return <InputNumber disabled={locked} style={{ width: "100%" }} />;
    case "date":
      return <DatePicker disabled={locked} style={{ width: "100%" }} />;
    case "datetime":
      return <DatePicker disabled={locked} showTime style={{ width: "100%" }} />;
    case "json":
      return (
        <Input.TextArea
          disabled={locked}
          autoSize={{ minRows: 2, maxRows: 8 }}
          placeholder='JSON，例如 {"a": 1}'
        />
      );
    case "array":
      return <Select disabled={locked} mode="tags" placeholder="输入后回车添加数组元素" />;
    case "text":
      return <Input.TextArea disabled={locked} autoSize={{ minRows: 2, maxRows: 6 }} />;
    default:
      break;
  }

  if ((column.enumValues?.length ?? 0) > 0) {
    return (
      <Select
        disabled={locked}
        allowClear
        options={column.enumValues!.map((item) => ({ label: item, value: item }))}
      />
    );
  }

  if ((column.samples?.length ?? 0) > 0) {
    return (
      <Select
        disabled={locked}
        allowClear
        showSearch
        options={column.samples!.map((item) => ({ label: item, value: item }))}
      />
    );
  }

  return (
    <Input
      disabled={locked}
      maxLength={column.maxLength}
      placeholder={column.hasDefault ? `留空使用默认值 ${column.defaultValue ?? ""}` : undefined}
    />
  );
}

export interface AutoFormItemsProps {
  table: TableMeta;
  columns: string[];
  mode: "create" | "edit";
  disabled?: boolean;
  /** 字段显示名覆盖：列名 -> 显示名 */
  labels?: Record<string, string>;
}

export function AutoFormItems({
  table,
  columns,
  mode,
  disabled = false,
  labels,
}: AutoFormItemsProps): ReactElement {
  const items = columns
    .map((name) => table.columns.find((column) => column.name === name))
    .filter((column): column is ColumnMeta => column !== undefined)
    // 新建时跳过数据库自动生成的主键
    .filter((column) => !(mode === "create" && column.primaryKey && column.hasDefault));

  return (
    <>
      {items.map((column) => {
        const rule = requiredRule(column, labels);
        return (
          <Form.Item
            key={column.name}
            name={column.name}
            label={labelNode(column, labels)}
            rules={rule ? [rule] : undefined}
            valuePropName={column.kind === "boolean" ? "checked" : "value"}
            extra={
              column.description && column.description !== column.name ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {column.description}
                </Typography.Text>
              ) : undefined
            }
          >
            {controlFor(column, table, mode, disabled)}
          </Form.Item>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------- 提交值转换

/** antd 表单值 -> PostgREST 请求体（dayjs -> ISO 字符串，空串 -> null） */
export function toPostgrestPayload(
  table: TableMeta,
  columns: string[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const name of columns) {
    if (!(name in values)) continue;
    const column = table.columns.find((item) => item.name === name);
    const value = values[name];

    if (value === undefined) continue;
    if (value === null || value === "") {
      if (column?.kind === "text" || column?.kind === "string") {
        payload[name] = null;
        continue;
      }
      if (column?.required && !column.hasDefault) {
        payload[name] = value;
        continue;
      }
      payload[name] = null;
      continue;
    }

    if (dayjs.isDayjs(value)) {
      payload[name] = value.toISOString();
      continue;
    }
    if (column?.kind === "json" && typeof value === "string") {
      try {
        payload[name] = JSON.parse(value) as unknown;
      } catch {
        payload[name] = value;
      }
      continue;
    }
    if (column?.kind === "array" && typeof value === "string") {
      payload[name] = value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      continue;
    }
    payload[name] = value;
  }
  return payload;
}
