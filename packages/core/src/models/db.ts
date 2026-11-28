/**
 * 项目模型的数据库侧：读活结构 / 应用迁移 / 从 spec 合成 SchemaMeta。
 *
 * 项目库 = 服务端的应用库（`modu_app` schema），业务表隔离在 `modu_app` 里（铁律 2 v2.5）。
 * apply 每步一个事务，失败回滚该步。
 *
 * N 卡 R2-A 起浏览器**不再打开任何数据库**：`system/db.ts` 的 PGlite/IndexedDB 通道已删除。
 * 因此这里没有默认实现——宿主必须注入 opener（服务端注入 `openProjectDb`，契约测试注入
 * PGlite `memory://`）。缺省时抛出可读错误，而不是悄悄退化成某个本地库。
 */
import type { SchemaMeta, TableMeta, ColumnMeta } from "../postgrest/types.ts";
import type { SystemDatabase } from "../system/database.ts";
import {
  IMPLICIT_ID_COLUMN,
  LINK_FROM_COLUMN,
  LINK_TO_COLUMN,
  MODEL_APP_SCHEMA,
  columnSqlType,
  manyToManyTargets,
  modelTableDescription,
  pgTypeLabel,
  sanitizeIdentifier,
  type ModelSpec,
} from "./types.ts";
import {
  parseEnumCheckValues,
  planModelComments,
  type LiveEnumCheck,
  type LiveSchema,
  type LiveTable,
  type MigrationPlan,
} from "./migrate.ts";

export interface ProjectDatabaseOptions {
  /** 默认取当前应用（项目）id；契约测试显式传入 */
  appId?: string;
  /** 覆盖存储位置（仅测试注入的 opener 会用到） */
  dataDir?: string;
}

/**
 * 开库实现（宿主注入点）。
 *
 * 单应用宿主用 `setProjectDatabaseOpener` 设一个默认实现；
 * **多应用宿主不要用全局实现**——每个应用应持有自己的 `ProjectDatabase` 实例，
 * 否则两次 open 会指向同一个库（多应用隔离的反面）。
 */
export type ProjectDatabaseOpener = (options: ProjectDatabaseOptions) => Promise<{ db: SystemDatabase }>;

/**
 * 缺省实现：**拒绝**。
 *
 * 为什么不给一个「浏览器 PGlite」兜底：那条路径会让项目数据重新落回某个人的
 * IndexedDB——换台机器就看不到自己的数据，两个标签页同时写就是一次损坏。
 * 需要它的宿主（契约测试）自己注入 `memory://`，这样「谁在持有数据库」永远是显式的。
 */
const defaultOpener: ProjectDatabaseOpener = async () => {
  throw new Error(
    "没有注入项目库 opener：浏览器不再持有项目库（N 卡 R2-A 删除了 idb:// 通道）。" +
      "服务端请注入 openProjectDb 的结果，契约测试请注入 PGlite memory:// 实例。",
  );
};

let globalOpener: ProjectDatabaseOpener | null = null;

/** 契约测试/服务端注入自己的开库实现（单应用场景） */
export function setProjectDatabaseOpener(impl: ProjectDatabaseOpener | null): void {
  globalOpener = impl;
}

/** 当前 JS 上下文有没有被注入 opener（workbench 启动期用它决定要不要跑浏览器侧迁移） */
export function hasProjectDatabaseOpener(): boolean {
  return globalOpener !== null;
}

export async function openProjectDatabase(options: ProjectDatabaseOptions = {}): Promise<SystemDatabase> {
  const { db } = await (globalOpener ?? defaultOpener)(options);
  return db;
}

/**
 * 一个应用的项目库句柄（多应用宿主用）：把 opener 绑在实例上，不碰全局。
 *
 * 与 `openProjectDatabase()` 的区别只在“实现从哪来”：这里显式持有，所以两个应用
 * 各自 `createProjectDatabase(openerA)` / `createProjectDatabase(openerB)` 不会串库。
 */
export interface ProjectDatabase {
  open(options?: ProjectDatabaseOptions): Promise<SystemDatabase>;
  /** 一站式：迁移 + 回读（多应用启动期铺结构用） */
  migrate(
    models: ModelSpec[],
    options?: ProjectDatabaseOptions & { reuseDb?: SystemDatabase },
  ): Promise<{ applied: number; comments: number; manual: number; warnings: string[]; db: SystemDatabase }>;
}

export function createProjectDatabase(opener: ProjectDatabaseOpener): ProjectDatabase {
  return {
    async open(options = {}) {
      const { db } = await opener(options);
      return db;
    },
    async migrate(models, options = {}) {
      const db = options.reuseDb ?? (await opener(options)).db;
      const live = await readLiveSchema(db);
      const { planMigrations } = await import("./migrate.ts");
      const plan = planMigrations(models, live);
      const applied = await applyMigrationPlan(db, plan);
      const comments = await safeSyncModelComments(db, models, plan.warnings);
      return { applied, comments, manual: plan.manual.length, warnings: plan.warnings, db };
    },
  };
}

/**
 * readLiveSchema 需要的最小接口：只要 `query`。
 *
 * 为什么不直接收 `SystemDatabase`：服务端的项目库句柄（modu-server ProjectDb）有同样的
 * query 形状但不是 SystemDatabase 的子类型——收最小结构让「浏览器侧契约测试的内存库」
 * 与「服务端 PGlite/真 PG 句柄」共用同一份 information_schema 读取实现，
 * 不必各自维护一份逐行相同的 SQL（那份拷贝已在 projectDb.ts 分叉警示过）。
 */
export interface SchemaQueryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** 读 modu_app schema 的活结构（information_schema + pg_constraint），用于迁移 diff */
export async function readLiveSchema(db: SchemaQueryable): Promise<LiveSchema> {
  const schemaResult = await db.query<{ exists: boolean }>(
    `select exists (select 1 from information_schema.schemata where schema_name = $1) as exists`,
    [MODEL_APP_SCHEMA],
  );
  const schemaExists = schemaResult.rows[0]?.exists === true;
  const tables = new Map<string, LiveTable>();
  const enumChecks = new Map<string, Set<string>>();
  const enumCheckValues = new Map<string, Map<string, LiveEnumCheck>>();
  if (!schemaExists) return { schemaExists, tables, enumChecks, enumCheckValues };

  const columns = await db.query<{
    table_name: string;
    column_name: string;
    udt_name: string;
    character_maximum_length: number | null;
    numeric_precision: number | null;
    numeric_scale: number | null;
    is_nullable: string;
    column_default: string | null;
  }>(
    `select table_name, column_name, udt_name, character_maximum_length, numeric_precision, numeric_scale, is_nullable, column_default
       from information_schema.columns
      where table_schema = $1
      order by table_name, ordinal_position`,
    [MODEL_APP_SCHEMA],
  );
  for (const row of columns.rows) {
    let table = tables.get(row.table_name);
    if (!table) {
      table = { columns: new Map(), indexes: new Set() };
      tables.set(row.table_name, table);
    }
    table.columns.set(row.column_name, {
      pgType: pgTypeLabel(row.udt_name, row.character_maximum_length, {
        precision: row.numeric_precision,
        scale: row.numeric_scale,
      }),
      nullable: row.is_nullable === "YES",
      hasDefault: row.column_default !== null,
    });
  }
  const indexRows = await db.query<{ tablename: string; indexname: string }>(
    `select tablename, indexname from pg_indexes where schemaname = $1`,
    [MODEL_APP_SCHEMA],
  );
  for (const row of indexRows.rows) {
    const table = tables.get(row.tablename);
    if (table) table.indexes.add(row.indexname);
  }
  /*
   * 注释（pg_description）：迁移 diff 与「说明同步」共用。
   * PGlite 是真 PG，obj_description/col_description 可用；读不到时留 undefined（幂等判定会重发一次）。
   */
  const tableComments = await db.query<{ table_name: string; comment: string | null }>(
    `select c.relname as table_name, obj_description(c.oid, 'pg_class') as comment
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind = 'r'`,
    [MODEL_APP_SCHEMA],
  );
  for (const row of tableComments.rows) {
    const table = tables.get(row.table_name);
    if (table && row.comment !== null) table.comment = row.comment;
  }
  const columnComments = await db.query<{ table_name: string; column_name: string; comment: string | null }>(
    `select c.relname as table_name, a.attname as column_name, col_description(c.oid, a.attnum) as comment
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      where n.nspname = $1`,
    [MODEL_APP_SCHEMA],
  );
  for (const row of columnComments.rows) {
    if (row.comment === null) continue;
    const column = tables.get(row.table_name)?.columns.get(row.column_name);
    if (column) column.comment = row.comment;
  }
  const checks = await db.query<{
    table_name: string;
    conname: string;
    definition: string;
    validated: boolean;
  }>(
    `select c.conrelid::regclass::text as table_name, c.conname,
            pg_get_constraintdef(c.oid) as definition, c.convalidated as validated
       from pg_constraint c
       join pg_namespace n on n.oid = c.connamespace
      where c.contype = 'c' and n.nspname = $1`,
    [MODEL_APP_SCHEMA],
  );
  for (const row of checks.rows) {
    const tableName = row.table_name.replace(/^"?(?:[^".]+\.)?"?/, "").replace(/"$/, "");
    let set = enumChecks.get(tableName);
    if (!set) {
      set = new Set();
      enumChecks.set(tableName, set);
    }
    set.add(row.conname);
    let values = enumCheckValues.get(tableName);
    if (!values) {
      values = new Map();
      enumCheckValues.set(tableName, values);
    }
    values.set(row.conname, {
      values: parseEnumCheckValues(row.definition),
      validated: row.validated === true,
    });
  }
  return { schemaExists, tables, enumChecks, enumCheckValues };
}

/** 在项目库上应用一个迁移计划（只执行 safe 步骤；每步一个事务）。返回实际执行的 SQL 条数 */
export async function applyMigrationPlan(db: SystemDatabase, plan: MigrationPlan): Promise<number> {
  let applied = 0;
  for (const step of plan.steps) {
    if (step.safety !== "safe") continue;
    await db.transaction(async (tx) => {
      // 迁移 SQL 是单条 DDL：走 query 即可（执行器接口只承诺 query/transaction）
      await tx.query(step.sql);
    });
    applied += 1;
  }
  return applied;
}

/**
 * 把模型里的表/字段说明同步到数据库 COMMENT（幂等；每次迁移后调用）。
 *
 * 必须**迁移后重新读活库**：新表/新列在迁移前的快照里不存在，用旧快照会漏注释。
 * 注释失败不吞：让它冒出来（调用方决定是否阻塞），但绝不静默丢说明。
 */
export async function syncModelComments(db: SystemDatabase, models: ModelSpec[]): Promise<number> {
  const live = await readLiveSchema(db);
  const statements = planModelComments(models, live);
  for (const statement of statements) await db.query(statement.sql);
  return statements.length;
}

/** 迁移入口的说明同步：失败只降级为 warning —— 注释是文档元数据，不该把服务拉不起来 */
async function safeSyncModelComments(db: SystemDatabase, models: ModelSpec[], warnings: string[]): Promise<number> {
  try {
    return await syncModelComments(db, models);
  } catch (error) {
    warnings.push(`表/字段说明同步失败（结构不受影响，注释暂未更新）：${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

/** 规划 + 应用 + 回读校验：模型迁移的一站式入口（studio「应用迁移」用）
 *
 * `reuseDb`：把已经打开的连接交回来复用。
 *
 * 为什么需要它：PGlite 在同一 dataDir 上**再开第二个连接会互相等锁**——
 * 迁移开一次、种子再开一次，第二个连接永远拿不到锁，`applySeed` 静默挂住
 * （实测：迁移 applied=21 之后卡在 before-seed 不再前进，页面因此永远是空表）。
 * 服务端换真 PG 之后这条锁竞争消失，但「一次启动只开一个连接」仍是更省的路径，
 * 契约测试也靠它保证迁移与种子看到同一份结构。
 */
export async function migrateProjectModels(
  models: ModelSpec[],
  options: ProjectDatabaseOptions & { reuseDb?: SystemDatabase } = {},
): Promise<{ applied: number; comments: number; manual: number; warnings: string[]; db: SystemDatabase }> {
  const { reuseDb } = options;
  const db = reuseDb ?? (await openProjectDatabase(options));
  const live = await readLiveSchema(db);
  const { planMigrations } = await import("./migrate.ts");
  const plan = planMigrations(models, live);
  const applied = await applyMigrationPlan(db, plan);
  const comments = await safeSyncModelComments(db, models, plan.warnings);
  return { applied, comments, manual: plan.manual.length, warnings: plan.warnings, db };
}

/**
 * 从模型 spec 合成 SchemaMeta（零查询）——introspect 的实现：
 * 数据源预览 / SchemaGraph / AI catalog / 资源路由因此零改造即用项目模型。
 */
export function modelSchemas(models: ModelSpec[], dataSourceId: string): SchemaMeta[] {
  const tableOfModel = new Map(models.map((model) => [model.id, model.table]));
  const tables: TableMeta[] = models.map((model) => {
    const columns: ColumnMeta[] = [IMPLICIT_ID_COLUMN, ...model.columns].map((column) => ({
      name: column.name,
      pgType: columnSqlType(column),
      jsonType: jsonTypeOf(column.type),
      kind: kindOf(column.type),
      required: column.type === "uuid" ? true : (column.required ?? false),
      hasDefault: column.default !== undefined || column.type === "uuid",
      defaultValue: column.default === undefined ? undefined : String(column.default),
      primaryKey: column.name === IMPLICIT_ID_COLUMN.name,
      foreignKey: undefined,
      isArray: false,
      enumValues: column.enumValues,
      description: column.note,
      label: column.label,
      ui: column.ui as Record<string, unknown> | undefined,
      computed: column.computed !== undefined ? true : undefined,
    }));
    // 外键映射到 ColumnMeta.foreignKey（SchemaGraph 连线与数据源预览共用）；指向目标模型的物理表名
    for (const relation of model.relations ?? []) {
      const target = columns.find((column) => column.name === relation.column);
      const targetTable = tableOfModel.get(relation.references.model) ?? relation.references.model;
      if (target) {
        target.foreignKey = { schema: MODEL_APP_SCHEMA, table: targetTable, column: relation.references.column };
      }
    }
    return {
      schema: MODEL_APP_SCHEMA,
      name: model.table,
      kind: "table" as const,
      writable: true,
      primaryKey: [IMPLICIT_ID_COLUMN.name],
      columns,
      description: modelTableDescription(model),
      dataSource: dataSourceId,
      resourceId: `${dataSourceId}:${MODEL_APP_SCHEMA}.${model.table}`,
    };
  });
  // N:M 连接表作为可写资源出现在内省目录里（命令/persist 与页面多选可用它；
  // 关系语义仍以 models.json 的 manyToMany 为准，这里只暴露物理两列）。
  for (const link of manyToManyTargets(models)) {
    const through = sanitizeIdentifier(link.relation.through);
    if (!through || tables.some((table) => table.name === through)) continue;
    const columns: ColumnMeta[] = [
      {
        name: LINK_FROM_COLUMN,
        pgType: columnSqlType({ type: link.fromType }),
        jsonType: jsonTypeOf(link.fromType),
        kind: kindOf(link.fromType),
        required: true,
        hasDefault: false,
        primaryKey: true,
        foreignKey: { schema: MODEL_APP_SCHEMA, table: link.model.table, column: link.relation.fromColumn },
        isArray: false,
      },
      {
        name: LINK_TO_COLUMN,
        pgType: columnSqlType({ type: link.toType }),
        jsonType: jsonTypeOf(link.toType),
        kind: kindOf(link.toType),
        required: true,
        hasDefault: false,
        primaryKey: true,
        foreignKey: { schema: MODEL_APP_SCHEMA, table: link.target.table, column: link.relation.toColumn },
        isArray: false,
      },
    ];
    tables.push({
      schema: MODEL_APP_SCHEMA,
      name: through,
      kind: "table" as const,
      // 连接表没有隐式 id，不作为通用 CRUD 资源（页面编辑/删除会按 id 定位而失败）；
      // 命令仍可通过 buildTableIndex 写它（persist.insert/delete + where）。
      writable: false,
      primaryKey: [LINK_FROM_COLUMN, LINK_TO_COLUMN],
      columns,
      description: `N:M 连接表：${link.model.id}.${link.relation.fromColumn} ↔ ${link.target.id}.${link.relation.toColumn}`,
      dataSource: dataSourceId,
      resourceId: `${dataSourceId}:${MODEL_APP_SCHEMA}.${through}`,
    });
  }
  return tables.length > 0
    ? [{ name: MODEL_APP_SCHEMA, tables, loadedAt: Date.now() }]
    : [];
}

/** provider 用：模型 spec 的列清单（找不到模型 → undefined，provider 拒绝该资源） */
export function modelTableOf(models: ModelSpec[], resource: string): { table: string; columns: ModelSpec["columns"] } | undefined {
  const body = resource.includes(":") ? resource.slice(resource.indexOf(":") + 1) : resource;
  const dot = body.indexOf(".");
  const table = dot >= 0 ? body.slice(dot + 1) : body;
  if (!sanitizeIdentifier(table)) return undefined;
  const model = models.find((item) => item.table === table);
  if (model) return { table: model.table, columns: model.columns };
  // N:M 连接表不是 ModelSpec，但命令/persist 要能写它：列固定为 from_key/to_key。
  const link = manyToManyTargets(models).find((item) => sanitizeIdentifier(item.relation.through) === table);
  if (!link) return undefined;
  return {
    table,
    columns: [
      { name: LINK_FROM_COLUMN, type: link.fromType },
      { name: LINK_TO_COLUMN, type: link.toType },
    ],
  };
}

/**
 * 资源名 → 模型是否声明乐观锁（v2.11 ⑤）。
 *
 * 解析与 modelTableOf 同一口径（`proj:modu_app.orders` / `modu_app.orders` / `orders`）：
 * 判定「要不要携带 expectedVersion」的读法必须和「列清单怎么找」一致，否则两套解析
 * 迟早分叉出「provider 认识这个资源、乐观锁不认识」的半开状态。
 * 找不到模型 = false（没声明就没有保护，不发明保护）。
 */
export function modelOptimisticLockOf(models: ModelSpec[], resource: string): boolean {
  const found = modelTableOf(models, resource);
  if (!found) return false;
  return models.some((model) => model.table === found.table && model.optimisticLock === true);
}

function jsonTypeOf(type: ModelSpec["columns"][number]["type"]): string {
  switch (type) {
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    // decimal 故意不是 number：numeric 的 JSON 形态是字符串，标成 number 会诱导下游在渲染前
    // `Number()` 一次，钱就在那一步丢掉十进制精度（走的是下面的 string 分支，这里写明不是漏项）。
    case "decimal":
    case "json":
    case "text":
    case "string":
    case "uuid":
      return "string";
    default:
      return "string";
  }
}

function kindOf(type: ModelSpec["columns"][number]["type"]): ColumnMeta["kind"] {
  switch (type) {
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    case "json":
      return "json";
    case "uuid":
      return "uuid";
    case "text":
      return "text";
    default:
      return "string";
  }
}
