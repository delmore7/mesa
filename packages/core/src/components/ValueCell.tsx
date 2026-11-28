/**
 * 按列元数据渲染单元格：布尔、日期、JSON、数组、enum、外键都会自动适配。
 * 关系展开（embed，`select=department(name)`）回的是对象，也在这里落地。
 */
import type { ReactElement } from "react";
import { Tag, Tooltip, Typography, Space } from "antd";

import { catalogStore } from "../catalog/catalogStore.ts";
import { EMBED_CELL_TEXT, readEmbedCell, relatedLabel } from "../datasources/proxyProvider.ts";
import { buildHref } from "../router/hashRouter.tsx";
import type { ColumnMeta, ColumnRef } from "../postgrest/types.ts";
import { formatDate, formatDateTime, looksLikeDate, prettyJson, truncate } from "./format.ts";

const EMPTY = <Typography.Text type="secondary">—</Typography.Text>;

/**
 * 关系单元格（embed）。四种状态四种写法，**不共用「—」**：
 * 「没权限看」「关联记录不存在」「本来没关联」是三个不同的事实，折叠成一个空单元格
 * 就是把审计信息从界面上抹掉（roadmap §4.4 的口径硬要求）。
 */
function RelationCell({ row }: { row: Record<string, unknown> }): ReactElement {
  const cell = readEmbedCell(row);
  switch (cell.kind) {
    case "denied":
      return (
        <Tooltip
          title={
            cell.reason === "scope"
              ? "关联记录在当前的数据范围之外：数据存在，但你看到的范围不含它"
              : "没有关联资源的读取权限（或连接键被字段策略裁剪）"
          }
        >
          <Tag color="volcano">{EMBED_CELL_TEXT.denied}</Tag>
        </Tooltip>
      );
    case "missing":
      return <Tag color="warning">{EMBED_CELL_TEXT.missing}</Tag>;
    case "unlinked":
      return EMPTY;
    case "linked":
      break;
  }
  const label = relatedLabel(row);
  if (label === null) return <Typography.Text type="secondary">{EMBED_CELL_TEXT.unlabeled}</Typography.Text>;
  if (Object.keys(row).length < 2) return <span>{label}</span>;
  return (
    <Tooltip
      title={
        <pre style={{ margin: 0, maxHeight: 320, overflow: "auto", fontSize: 12 }}>{prettyJson(row)}</pre>
      }
    >
      <span>{label}</span>
    </Tooltip>
  );
}

/** 外键值 -> 目标资源筛选页链接（目标表在目录中时才有值） */
export function foreignKeyHref(
  schema: string,
  reference: ColumnRef,
  value: unknown,
): string | undefined {
  if (value === null || value === undefined) return undefined;
  const candidates = [`${schema}.${reference.table}`, `${reference.table}`];
  for (const candidate of candidates) {
    const table = catalogStore.getTable(candidate);
    if (table) {
      const href = buildHref(`/${table.schema}.${table.name}`, {
        f: `${reference.column}:eq:${String(value)}`,
      });
      return href;
    }
  }
  return undefined;
}

export function renderValue(
  value: unknown,
  column: ColumnMeta | undefined,
  schema: string,
): ReactElement {
  if (value === null || value === undefined || value === "") return EMPTY;

  const kind = column?.kind ?? "unknown";

  /*
   * 关系展开的列在目录里没有元数据（`department` 不是 employee 的列），所以不能走
   * kind 分派。json / array 列同样回对象，但那是显式声明过的列，仍走原分派。
   * 上面那句空值短路只拦真 null：被拒绝的关系已在 provider 里换成哨兵对象，
   * 不会在这里塌成「—」。
   */
  if (typeof value === "object" && !Array.isArray(value) && kind !== "json" && kind !== "array") {
    return <RelationCell row={value as Record<string, unknown>} />;
  }

  switch (kind) {
    case "boolean":
      return <Tag color={value ? "green" : "default"}>{value ? "是" : "否"}</Tag>;
    case "datetime":
      return <span>{formatDateTime(value)}</span>;
    case "date":
      return <span>{formatDate(value)}</span>;
    case "json":
      return (
        <Tooltip
          title={
            <pre style={{ margin: 0, maxHeight: 320, overflow: "auto", fontSize: 12 }}>
              {prettyJson(value)}
            </pre>
          }
        >
          <Typography.Text code>{truncate(JSON.stringify(value) ?? "", 40)}</Typography.Text>
        </Tooltip>
      );
    case "array": {
      const items = Array.isArray(value) ? value : [value];
      return (
        <Space size={4} wrap>
          {items.slice(0, 6).map((item, index) => (
            <Tag key={index}>{typeof item === "object" ? truncate(JSON.stringify(item), 24) : String(item)}</Tag>
          ))}
          {items.length > 6 ? <Typography.Text type="secondary">+{items.length - 6}</Typography.Text> : null}
        </Space>
      );
    }
    case "number":
    case "integer":
      return <Typography.Text>{String(value)}</Typography.Text>;
    default:
      break;
  }

  if ((column?.enumValues?.length ?? 0) > 0 || (column?.samples?.length ?? 0) > 0) {
    const color = column?.enumValues ? "blue" : "purple";
    return <Tag color={color}>{String(value)}</Tag>;
  }

  if (column?.foreignKey) {
    const href = foreignKeyHref(schema, column.foreignKey, value);
    if (href) {
      return (
        <Tooltip title={`跳转到 ${column.foreignKey.table}.${column.foreignKey.column}`}>
          <a href={href}>
            {String(value)} <Typography.Text type="secondary">↗</Typography.Text>
          </a>
        </Tooltip>
      );
    }
  }

  if (kind === "string" || kind === "text" || kind === "unknown") {
    // 纯日期（YYYY-MM-DD）不该显示成 "2026-10-30 00:00:00"——那个 " 00:00:00"
    // 是凭空补出来的精度，读的人会误以为这是带时刻的时间戳。
    if (looksLikeDate(value)) {
      const text = String(value);
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
      return <span>{dateOnly ? formatDate(value) : formatDateTime(value)}</span>;
    }
  }

  return <span>{String(value)}</span>;
}

export function ValueCell({
  value,
  column,
  schema,
}: {
  value: unknown;
  column?: ColumnMeta;
  schema: string;
}): ReactElement {
  return renderValue(value, column, schema);
}
