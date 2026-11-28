/**
 * 内置 mock 数据源：**不连网络**的样例数据。
 *
 * 用途：
 *  1. 让"多数据源可视化配置"在没有任何后端时也能完整体验与自动化验证（确定性）
 *  2. 让用户在真实接口就绪前先把页面搭出来
 */
import type { SchemaMeta } from "../../postgrest/types.ts";

export const MOCK_DATA_SOURCE_ID = "demo";

interface MockTable {
  schema: string;
  name: string;
  description?: string;
  primaryKey: string;
  columns: Array<{
    name: string;
    pgType: string;
    kind: SchemaMeta["tables"][number]["columns"][number]["kind"];
    description?: string;
    enumValues?: string[];
    required?: boolean;
    hasDefault?: boolean;
  }>;
  rows: Array<Record<string, unknown>>;
}

const ORDER_STATUS = ["待支付", "已支付", "已发货", "已完成", "已取消"];
const CUSTOMER_LEVEL = ["战略客户", "重点客户", "普通客户"];
const TICKET_PRIORITY = ["P0", "P1", "P2", "P3"];

export const MOCK_TABLES: MockTable[] = [
  {
    schema: "demo",
    name: "orders",
    description: "示例：订单（mock 数据源）",
    primaryKey: "id",
    columns: [
      { name: "id", pgType: "bigint", kind: "integer", required: true, hasDefault: true },
      { name: "order_no", pgType: "character varying", kind: "string", description: "订单号" },
      { name: "customer_name", pgType: "character varying", kind: "string", description: "客户名称" },
      { name: "amount", pgType: "numeric", kind: "number", description: "金额（元）" },
      { name: "status", pgType: "character varying", kind: "string", description: "状态", enumValues: ORDER_STATUS },
      { name: "created_at", pgType: "timestamp with time zone", kind: "datetime", description: "下单时间" },
    ],
    rows: Array.from({ length: 14 }, (_, index) => ({
      id: index + 1,
      order_no: `SO-2026-${String(1001 + index)}`,
      customer_name: ["海川纺织", "华南印染", "恒益水务", "启明化工", "远洋物流"][index % 5],
      amount: Number((12800 + index * 733.5).toFixed(2)),
      status: ORDER_STATUS[index % ORDER_STATUS.length],
      created_at: new Date(Date.UTC(2026, 2, 1 + index, 8, 30)).toISOString(),
    })),
  },
  {
    schema: "demo",
    name: "customers",
    description: "示例：客户（mock 数据源）",
    primaryKey: "id",
    columns: [
      { name: "id", pgType: "bigint", kind: "integer", required: true, hasDefault: true },
      { name: "name", pgType: "character varying", kind: "string", description: "客户名称" },
      { name: "level", pgType: "character varying", kind: "string", description: "客户等级", enumValues: CUSTOMER_LEVEL },
      { name: "region", pgType: "character varying", kind: "string", description: "所属区域" },
      { name: "contact", pgType: "character varying", kind: "string", description: "联系人" },
    ],
    rows: Array.from({ length: 9 }, (_, index) => ({
      id: index + 1,
      name: ["海川纺织", "华南印染", "恒益水务", "启明化工", "远洋物流", "新泰环保", "昌邑再生", "潍城水务", "莱西环境"][index],
      level: CUSTOMER_LEVEL[index % CUSTOMER_LEVEL.length],
      region: ["华东", "华南", "华北", "华中"][index % 4],
      contact: `联系人${index + 1}`,
    })),
  },
  {
    schema: "demo",
    name: "tickets",
    description: "示例：工单（mock 数据源）",
    primaryKey: "id",
    columns: [
      { name: "id", pgType: "bigint", kind: "integer", required: true, hasDefault: true },
      { name: "title", pgType: "character varying", kind: "string", description: "标题" },
      { name: "priority", pgType: "character varying", kind: "string", description: "优先级", enumValues: TICKET_PRIORITY },
      { name: "owner", pgType: "character varying", kind: "string", description: "负责人" },
      { name: "open", pgType: "boolean", kind: "boolean", description: "是否开启" },
      { name: "updated_at", pgType: "timestamp with time zone", kind: "datetime", description: "更新时间" },
    ],
    rows: Array.from({ length: 11 }, (_, index) => ({
      id: index + 1,
      title: `工单 ${index + 1}：${["进水 COD 异常", "设备离线", "阈值待确认", "数据缺失", "接口超时"][index % 5]}`,
      priority: TICKET_PRIORITY[index % TICKET_PRIORITY.length],
      owner: ["张工", "李工", "王工"][index % 3],
      open: index % 3 !== 0,
      updated_at: new Date(Date.UTC(2026, 2, 10 + index, 14, 5)).toISOString(),
    })),
  },
];

export function mockSchemas(dataSourceId: string): SchemaMeta[] {
  const tables = MOCK_TABLES.map<SchemaMeta["tables"][number]>((table) => ({
    schema: table.schema,
    name: table.name,
    kind: "table",
    writable: false,
    primaryKey: [table.primaryKey],
    description: table.description,
    dataSource: dataSourceId,
    columns: table.columns.map((column) => ({
      name: column.name,
      pgType: column.pgType,
      jsonType: column.kind === "integer" ? "integer" : column.kind === "number" ? "number" : column.kind === "boolean" ? "boolean" : "string",
      kind: column.kind,
      required: Boolean(column.required),
      hasDefault: Boolean(column.hasDefault),
      primaryKey: column.name === table.primaryKey,
      isArray: false,
      description: column.description,
      enumValues: column.enumValues,
    })),
  }));
  return [{ name: "demo", tables, loadedAt: Date.now() }];
}

export function mockRows(schema: string, table: string): Array<Record<string, unknown>> | undefined {
  return MOCK_TABLES.find((item) => item.schema === schema && item.name === table)?.rows;
}

/**
 * 是否「内置示例表」（离线样例数据，不是客户的业务表）。
 *
 * 用途：**不要**把示例表播种成业务资源页。它们是演示物，播进去会让一个刚创建的
 * 基础工程一打开就凭空多出 `demo` 分组 + 三个菜单（2026-10-29 按要求移除）。
 * 需要演示时仍可显式访问 `#/demo:demo.orders`，或在数据源页点「加示例 Mock」。
 *
 * 判定：schema 是 `demo`（本文件所有示例表的固定 schema），或 id 命中
 * `demo:` / `demo.` 前缀。宁可宽一点 —— 误判的代价只是少一个自动菜单项。
 */
export function isSystemExampleTable(table: { schema?: string; name?: string; dataSource?: string }): boolean {
  const schema = String(table.schema ?? "");
  if (schema === "demo") return true;
  if (table.dataSource === MOCK_DATA_SOURCE_ID) return true;
  return false;
}
