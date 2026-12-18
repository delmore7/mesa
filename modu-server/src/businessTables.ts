/**
 * 业务表写入（`modu_app.*`）——命令持久化落真表，而不是全塞进 `modu_cmd_entity`。
 *
 * 为什么必须有这一层：页面读的是 `modu_app.<table>` 真表（模型 DSL 建的），而命令原先
 * 写的是通用 `modu_cmd_entity(resource, id, data jsonb)`。两者不通，于是「取数成功、
 * 台账有行、页面一个数字都不变」。这一层把 `resource = "modu_app.snapshot"` 解析成
 * 真表 + 真列，写进去就与页面同源。
 *
 * 三条硬约束：
 *  ① **只写已知列**：`values` 里出现模型没声明的字段 → 报错（不静默丢字段，那会变成
 *     「写进去了但少了一列」的幽灵 bug）。调用方确实想丢弃的，应当在命令里就不产生它。
 *  ② **标识符必须安全**：schema/表/列全部来自项目模型（经 sanitizeIdentifier），
 *     任何解析不出的名字直接拒绝，绝不拼进 SQL。
 *  ③ **事务由调用方给**：这里只提供「在给定 tx 上执行」的纯函数，不自己开事务。
 */
import { LINK_FROM_COLUMN, LINK_TO_COLUMN, MODEL_APP_SCHEMA, manyToManyTargets, sanitizeIdentifier, type ModelSpec } from "@modu/core/models/types.ts";

export interface TableTarget {
  schema: string;
  table: string;
  /** 该表允许写入的列（不含隐式 id/version） */
  columns: Set<string>;
  /** 模型里声明为 json 的列（写入前要 JSON.stringify） */
  jsonColumns: Set<string>;
  /** 模型里声明为 boolean 的列 */
  booleanColumns: Set<string>;
  /**
   * 模型里声明为 date 的列：落库前把 `Date` 归成 `YYYY-MM-DD`。
   *
   * 为什么需要：SQL 绑定层按 UTC 序列化 Date，本地零点的 2026-12-03 会变成
   * `2026-12-02T16:00:00Z`，被 date 列截成 12-02（Asia/Shanghai 的经典差一天）。
   * 读侧已由驱动层返回字符串（sqlTypes.ts），这里只兜「命令里把日期当 Date 传」的口子。
   */
  dateColumns: Set<string>;
  /**
   * 模型是否声明 optimisticLock（v2.11 ⑤）：为 true 时表上有引擎管理的 version 列，
   * 命令通道更新要在同一语句里 bump +1——否则「页面级 CAS」形同虚设：
   * 命令写完版本不动，页面拿旧版本照样覆盖命令的结果。
   */
  versioned: boolean;
}

export class ResourceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "ResourceError";
  }
}

/** 建立 resource → 表结构 的索引（启动时一次） */
export function buildTableIndex(models: ModelSpec[]): Map<string, TableTarget> {
  const index = new Map<string, TableTarget>();
  for (const model of models) {
    const table = sanitizeIdentifier(model.table);
    if (!table) continue;
    const columns = new Set<string>();
    const jsonColumns = new Set<string>();
    const booleanColumns = new Set<string>();
    const dateColumns = new Set<string>();
    for (const column of model.columns) {
      const name = sanitizeIdentifier(column.name);
      if (!name) continue;
      columns.add(name);
      if (column.type === "json") jsonColumns.add(name);
      if (column.type === "boolean") booleanColumns.add(name);
      if (column.type === "date") dateColumns.add(name);
    }
    const target: TableTarget = {
      schema: MODEL_APP_SCHEMA,
      table,
      columns,
      jsonColumns,
      booleanColumns,
      dateColumns,
      versioned: model.optimisticLock === true,
    };
    index.set(`${MODEL_APP_SCHEMA}.${table}`, target);
    // 模型 id 也是 persist.resource 的合法写法：校验期接受 ids，执行期必须解析到同一张表，
    // 不能静默落进骨架表（pending-persist-resource.md）
    if (model.id && !index.has(model.id)) index.set(model.id, target);
  }
  // N:M 连接表也是可写业务表（命令用 persist.insert/delete 维护关系），
  // 列固定为 from_key/to_key；类型只影响 json/boolean 的写前归一。
  for (const link of manyToManyTargets(models)) {
    const table = sanitizeIdentifier(link.relation.through);
    if (!table || index.has(`${MODEL_APP_SCHEMA}.${table}`)) continue;
    const jsonColumns = new Set<string>();
    const booleanColumns = new Set<string>();
    if (link.fromType === "json") jsonColumns.add(LINK_FROM_COLUMN);
    if (link.toType === "json") jsonColumns.add(LINK_TO_COLUMN);
    if (link.fromType === "boolean") booleanColumns.add(LINK_FROM_COLUMN);
    if (link.toType === "boolean") booleanColumns.add(LINK_TO_COLUMN);
    index.set(`${MODEL_APP_SCHEMA}.${table}`, {
      schema: MODEL_APP_SCHEMA,
      table,
      columns: new Set([LINK_FROM_COLUMN, LINK_TO_COLUMN]),
      jsonColumns,
      booleanColumns,
      dateColumns: new Set<string>(),
      versioned: false,
    });
  }
  return index;
}

/**
 * 解析 resource（`modu_app.snapshot`）→ 表目标。
 *
 * 不在索引里 = 模型没声明这张表。**直接报错**，不做「回落通用表」的兼容——
 * 静默回落正是「写进去了但页面看不见」的来源。
 */
export function resolveTarget(index: Map<string, TableTarget>, resource: string): TableTarget {
  const target = index.get(resource);
  if (!target) {
    throw new ResourceError(
      "RESOURCE_NOT_MODELED",
      `资源 ${resource} 不在项目模型里（.modu/models.json）——命令写业务数据前必须先声明模型`,
    );
  }
  return target;
}

/** 把命令的 values 规范成「可写入真表」的记录；未知列直接拒绝 */
export function normalizeValues(target: TableTarget, values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const unknown = Object.keys(values).filter((key) => key !== "id" && key !== "version" && !target.columns.has(key));
  if (unknown.length > 0) {
    throw new ResourceError(
      "COLUMN_NOT_MODELED",
      `${target.schema}.${target.table} 没有列：${unknown.join("、")}（模型声明里不存在，拒绝写入以免静默丢字段）`,
    );
  }
  for (const [key, value] of Object.entries(values)) {
    if (key === "id" || key === "version") continue;
    if (target.jsonColumns.has(key)) {
      out[key] = value === undefined || value === null ? null : JSON.stringify(value);
    } else if (target.booleanColumns.has(key)) {
      out[key] = typeof value === "boolean" ? value : value === "true" ? true : value === "false" ? false : null;
    } else if (target.dateColumns.has(key) && value instanceof Date) {
      out[key] = localDateOf(value);
    } else {
      out[key] = value === undefined ? null : value;
    }
  }
  return out;
}

/**
 * Date → `YYYY-MM-DD`（本地日历日）。
 *
 * 只在这里用本地分量：能走到写侧的 Date 都是应用层按业务日构造的（本地零点），
 * 数据库读出的 date 已是字符串。用 UTC 分量会把本地零点截到前一天，正是这条 bug。
 */
function localDateOf(value: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/** 生成 insert SQL（占位符有序，列名已校验） */
export function insertSql(target: TableTarget, record: Record<string, unknown>, id: string): { sql: string; params: unknown[] } {
  const keys = Object.keys(record);
  const columns = ["id", ...keys].map((key) => `"${key}"`).join(", ");
  const placeholders = ["$1", ...keys.map((_, index) => `$${index + 2}`)].join(", ");
  const sql = `insert into "${target.schema}"."${target.table}" (${columns}) values (${placeholders})`;
  return { sql, params: [id, ...keys.map((key) => record[key])] };
}

/** 生成 update SQL（按 id 定位；列名已校验；乐观锁表同句 bump version，v2.11 ⑤） */
export function updateSql(target: TableTarget, id: string, record: Record<string, unknown>): { sql: string; params: unknown[] } {
  const keys = Object.keys(record);
  if (keys.length === 0) throw new ResourceError("EMPTY_UPDATE", `${target.table} 的 update 没有任何列`);
  const sets = keys.map((key, index) => `"${key}" = $${index + 2}`).join(", ");
  // normalizeValues 已把 version 挡在写列之外；这里只负责 bump，不提供 where 版本判定——
  // 命令管道的 ifVersion CAS 作用在 modu_cmd_entity，业务表的请求级 CAS 属页面级写网关（遗留边界已记录）。
  const bump = target.versioned ? `, "version" = "version" + 1` : "";
  const sql = `update "${target.schema}"."${target.table}" set ${sets}${bump} where id = $1`;
  return { sql, params: [id, ...keys.map((key) => record[key])] };
}

/** 生成 delete SQL */
export function deleteSql(target: TableTarget, id: string): { sql: string; params: unknown[] } {
  return { sql: `delete from "${target.schema}"."${target.table}" where id = $1`, params: [id] };
}

/** 按等值条件批量删除（batch.reset）；列名走白名单校验，空条件拒绝 */
export function deleteWhereSql(target: TableTarget, filter: Record<string, unknown>): { sql: string; params: unknown[] } {
  const keys = Object.keys(filter);
  if (keys.length === 0) throw new Error(`deleteWhere 需要至少一个过滤条件（${target.table}）`);
  const record = normalizeValues(target, filter);
  const conds = keys.map((key, index) => `"${key}" = $${index + 1}`).join(" and ");
  return {
    sql: `delete from "${target.schema}"."${target.table}" where ${conds}`,
    params: keys.map((key) => record[key]),
  };
}

/**
 * 按等值条件批量更新（persist.update 的业务键形态）。
 *
 * 与 `deleteWhereSql` 对称：列名同样走 `normalizeValues` 的白名单（json/boolean 列要转形），
 * 空条件直接拒绝——空 where 的 update 是「全表改一遍」，那不是命令该有的能力。
 * 乐观锁表的 version bump 与 `updateSql` 保持一致（同一条 SQL 里 +1）。
 */
export function updateWhereSql(
  target: TableTarget,
  filter: Record<string, unknown>,
  record: Record<string, unknown>,
): { sql: string; params: unknown[] } {
  const filterKeys = Object.keys(filter);
  if (filterKeys.length === 0) throw new Error(`updateWhere 需要至少一个过滤条件（${target.table}）`);
  const keys = Object.keys(record);
  if (keys.length === 0) throw new ResourceError("EMPTY_UPDATE", `${target.table} 的 update 没有任何列`);
  const normalized = normalizeValues(target, record);
  const normalizedFilter = normalizeValues(target, filter);
  const sets = keys.map((key, index) => `"${key}" = $${index + 1}`).join(", ");
  const conds = filterKeys.map((key, index) => `"${key}" = $${keys.length + index + 1}`).join(" and ");
  const bump = target.versioned ? `, "version" = "version" + 1` : "";
  return {
    sql: `update "${target.schema}"."${target.table}" set ${sets}${bump} where ${conds}`,
    params: [...keys.map((key) => normalized[key]), ...filterKeys.map((key) => normalizedFilter[key])],
  };
}
