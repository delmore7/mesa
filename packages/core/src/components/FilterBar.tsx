/**
 * 元数据驱动的筛选栏：按列类型生成输入控件，输出 refine 的 CrudFilters。
 * 具体的 PostgREST 语法由 dataProvider/query.ts 负责翻译。
 */
import { useEffect, type ReactElement } from "react";
import { Button, Card, DatePicker, Form, Input, InputNumber, Select, Space } from "antd";
import type { Dayjs } from "dayjs";
import dayjs from "dayjs";
import type { CrudFilter } from "@refinedev/core";

import type { ColumnMeta, TableMeta } from "../postgrest/types.ts";
import { isOrgReference } from "./domain/relations.tsx";
import { OrgTreeSelect } from "./domain/orgTree.tsx";
import { ForeignKeySelect } from "./AutoFormFields.tsx";

export interface FilterBarProps {
  table: TableMeta;
  columns: string[];
  filters: CrudFilter[];
  loading?: boolean;
  /** 字段显示名覆盖：列名 -> 显示名 */
  labels?: Record<string, string>;
  onSearch: (filters: CrudFilter[]) => void;
}

/** 把已有 filters 回填到表单，保证 URL 分享/刷新后筛选状态一致 */
export function filtersToFormValues(
  table: TableMeta,
  filters: CrudFilter[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const filter of filters) {
    if (!("field" in filter) || !filter.field) continue;
    const column = table.columns.find((item) => item.name === filter.field);
    if (!column) continue;
    const { field, operator, value } = filter;

    if (operator === "in" && Array.isArray(value)) {
      values[field] = value;
      continue;
    }
    if (operator === "between" && Array.isArray(value) && value.length === 2) {
      if (column.kind === "date" || column.kind === "datetime") {
        values[`${field}__range`] = [dayjs(value[0] as string), dayjs(value[1] as string)];
      } else {
        values[`${field}__min`] = Number(value[0]);
        values[`${field}__max`] = Number(value[1]);
      }
      continue;
    }
    if (operator === "gte" || operator === "lte") {
      values[`${field}__${operator === "gte" ? "min" : "max"}`] = Number(value);
      continue;
    }
    if (operator === "eq" && column.kind === "boolean") {
      values[field] = String(value);
      continue;
    }
    values[field] = value;
  }
  return values;
}

function buildFilters(
  table: TableMeta,
  columns: string[],
  values: Record<string, unknown>,
): CrudFilter[] {
  const filters: CrudFilter[] = [];

  for (const name of columns) {
    const column = table.columns.find((item) => item.name === name);
    if (!column) continue;

    // 外键列：组件产出单值 -> eq（避免落进数字区间的默认分支）
    if (column.foreignKey) {
      const value = values[name];
      if (value !== undefined && value !== null && value !== "") {
        filters.push({ field: name, operator: "eq", value });
      }
      continue;
    }

    if (column.kind === "integer" || column.kind === "number") {
      const min = values[`${name}__min`];
      const max = values[`${name}__max`];
      if (min !== undefined && min !== null && min !== "") {
        filters.push({ field: name, operator: "gte", value: min });
      }
      if (max !== undefined && max !== null && max !== "") {
        filters.push({ field: name, operator: "lte", value: max });
      }
      continue;
    }

    if (column.kind === "date" || column.kind === "datetime") {
      const range = values[`${name}__range`] as [Dayjs, Dayjs] | undefined;
      if (range && range[0] && range[1]) {
        const start = column.kind === "date" ? range[0].startOf("day") : range[0];
        const end = column.kind === "date" ? range[1].endOf("day") : range[1];
        filters.push({
          field: name,
          operator: "between",
          value: [start.toISOString(), end.toISOString()],
        });
      }
      continue;
    }

    if (column.kind === "boolean") {
      const value = values[name];
      if (value === "true" || value === "false") {
        filters.push({ field: name, operator: "eq", value: value === "true" });
      }
      continue;
    }

    if ((column.enumValues?.length ?? 0) > 0) {
      const value = values[name];
      if (Array.isArray(value) && value.length > 0) {
        filters.push({ field: name, operator: "in", value });
      }
      continue;
    }

    const value = values[name];
    if (typeof value === "string" && value.trim() !== "") {
      filters.push({ field: name, operator: "contains", value: value.trim() });
    }
  }

  return filters;
}

function controlFor(column: ColumnMeta, table?: TableMeta): ReactElement {
  // 外键列：组织树 / 通用外键下拉（组件产出单值，buildFilters 走 eq）
  if (column.foreignKey && table) {
    return isOrgReference(table.schema, column.foreignKey) ? (
      <Form.Item name={column.name} noStyle>
        <OrgTreeSelect placeholder="全部组织" style={{ width: 220 }} />
      </Form.Item>
    ) : (
      <Form.Item name={column.name} noStyle>
        <ForeignKeySelect reference={column.foreignKey} schema={table.schema} />
      </Form.Item>
    );
  }

  if (column.kind === "integer" || column.kind === "number") {
    return (
      <Space.Compact>
        <Form.Item name={`${column.name}__min`} noStyle>
          <InputNumber placeholder="最小" style={{ width: 100 }} />
        </Form.Item>
        <Form.Item name={`${column.name}__max`} noStyle>
          <InputNumber placeholder="最大" style={{ width: 100 }} />
        </Form.Item>
      </Space.Compact>
    );
  }

  if (column.kind === "date" || column.kind === "datetime") {
    return (
      <Form.Item name={`${column.name}__range`} noStyle>
        <DatePicker.RangePicker
          showTime={column.kind === "datetime"}
          style={{ width: 320 }}
          allowEmpty={[true, true]}
        />
      </Form.Item>
    );
  }

  if (column.kind === "boolean") {
    return (
      <Form.Item name={column.name} noStyle>
        <Select
          allowClear
          style={{ width: 110 }}
          placeholder="全部"
          options={[
            { label: "是", value: "true" },
            { label: "否", value: "false" },
          ]}
        />
      </Form.Item>
    );
  }

  if ((column.enumValues?.length ?? 0) > 0) {
    return (
      <Form.Item name={column.name} noStyle>
        <Select
          allowClear
          mode="multiple"
          maxTagCount="responsive"
          style={{ minWidth: 180, maxWidth: 280 }}
          placeholder="全部"
          options={column.enumValues!.map((item) => ({ label: item, value: item }))}
        />
      </Form.Item>
    );
  }

  return (
    <Form.Item name={column.name} noStyle>
      <Input allowClear style={{ width: 180 }} placeholder="包含…" />
    </Form.Item>
  );
}

export function FilterBar({ table, columns, filters, loading, labels, onSearch }: FilterBarProps): ReactElement {
  const [form] = Form.useForm();

  useEffect(() => {
    form.setFieldsValue(filtersToFormValues(table, filters));
  }, [form, table, filters]);

  return (
    <Card size="small" style={{ marginBottom: 16 }}>
      <Form
        form={form}
        layout="inline"
        onFinish={(values: Record<string, unknown>) => {
          onSearch(buildFilters(table, columns, values));
        }}
        style={{ rowGap: 12 }}
      >
        {columns
          .map((name) => table.columns.find((column) => column.name === name))
          .filter((column): column is ColumnMeta => column !== undefined)
          .map((column) => (
            <Form.Item
              key={column.name}
              label={labels?.[column.name]?.trim() || (column.description ? `${column.name}` : column.name)}
              style={{ marginBottom: 0 }}
            >
              {controlFor(column, table)}
            </Form.Item>
          ))}

        <Form.Item style={{ marginBottom: 0 }}>
          <Space>
            <Button type="primary" htmlType="submit" loading={loading}>
              查询
            </Button>
            <Button
              onClick={() => {
                form.resetFields();
                onSearch([]);
              }}
            >
              重置
            </Button>
          </Space>
        </Form.Item>
      </Form>
    </Card>
  );
}
