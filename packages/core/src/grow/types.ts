/**
 * 「种子 → 大树」的数据模型。
 *
 * 定位：modu 是种子，接上数据源就长出业务应用。
 * 因此应用本身必须是**数据源的纯函数产物**（可重复、可 diff、可重新生长），
 * 而不是一堆手工搭出来的页面。
 *
 * 三层模型（关键）：
 *   grown      = growApp(catalog)          纯函数生成，永不落库，随时可重算
 *   overrides  = 人工/agent 的修剪增量      只存"与生成物的差异"
 *   effective  = merge(grown, overrides)   渲染用的最终结果
 *
 * 只有这样，数据源新增表/列时才能安全地"再长一轮"而不冲掉人的改动。
 */
import type { ColumnKind } from "../postgrest/types.ts";

export interface ColumnSpec {
  field: string;
  pgType: string;
  kind: ColumnKind;
  primaryKey?: boolean;
  foreignKey?: { table: string; column: string };
  enum?: string[];
  required?: boolean;
  comment?: string;
}

export interface FilterSpec {
  field: string;
  /** 生成期使用的默认操作符（与 provider 语义一致） */
  operator: "contains" | "eq" | "in" | "between" | "gte" | "lte" | "null";
}

/** 页面 DSL v1：低码配置的正式形态（可序列化、可校验、可 diff） */
export interface PageSpec {
  version: 1;
  id: string;
  kind: "resource";
  title: string;
  group: string;
  dataSource: string;
  schema: string;
  resource: string;
  /** list = 只读列表（视图/无主键）；crud = 列表 + 详情 + 表单 */
  layout: "list" | "crud";
  primaryKey: string[];
  readOnly: boolean;
  pageSize: number;
  columns: string[];
  filters: FilterSpec[];
  form: string[];
  hidden: string[];
  /** 生成期留痕：为什么长成这样 */
  notes: string[];
  /** 该页面的结构指纹（漂移检测用） */
  fingerprint: string;
}

export interface MenuSpec {
  group: string;
  pages: string[];
}

export interface AppSpec {
  version: 1;
  source: {
    dataSource: string;
    schemas: string[];
    /** 整个目录的结构指纹 */
    fingerprint: string;
    grownAt: string;
  };
  menus: MenuSpec[];
  pages: PageSpec[];
  /** 生长过程中的全局提示（如"14 个视图不可写"） */
  notes: string[];
}
