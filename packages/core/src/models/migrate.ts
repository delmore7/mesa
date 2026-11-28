/**
 * 项目模型的迁移规划器（纯函数，Node 可加载 —— verify:model 直接测它）。
 *
 * 原则（project-model-and-programmability.md §2.2，铁律 4）：
 *  - 只增不减：create schema / create table / add column（带默认值）/ add index 自动执行；
 *  - drop / rename / 改类型 / 给无默认值的已有表补 NOT NULL 列 = **破坏性**，只报告不执行；
 *  - 外键只在建表时生成；已有表补外键 = 报告（存量数据需要人工校验）；
 *  - 所有 SQL 的标识符经 sanitizeIdentifier 白名单，值字面量带引号转义。
 */
import {
  IMPLICIT_ID_COLUMN,
  LINK_FROM_COLUMN,
  LINK_TO_COLUMN,
  MODEL_APP_SCHEMA,
  MODEL_VERSION_COLUMN,
  MODEL_SOFT_DELETE_COLUMN,
  columnDdl,
  columnSqlType,
  modelColumnDescription,
  modelTableDescription,
  sanitizeIdentifier,
  sqlCommentLiteral,
  sqlLiteral,
  modelColumnTypeOf,
  manyToManyTargets,
  type ModelColumn,
  type ModelSpec,
} from "./types.ts";

export type MigrationSafety = "safe" | "breaking";

/**
 * safe 步骤执行前的存量数据预检。
 *
 * 为什么需要：枚举约束与唯一索引在「存量脏数据」上会直接失败（外值 / 重复值），
 * 而启动期迁移没有 per-step try/catch——一条失败就等于停服。预检让这类步骤
 * 降级为人工处理（不执行、不阻塞启动），先由人清洗数据再重跑。
 */
export type MigrationPreflight =
  | { kind: "enum"; table: string; column: string; values: string[] }
  | { kind: "unique-index"; table: string; columns: string[] };

export interface MigrationStep {
  kind:
    | "create-schema"
    | "create-table"
    | "create-link-table"
    | "add-column"
    | "add-index"
    | "add-enum-check"
    | "report-only";
  sql: string;
  safety: MigrationSafety;
  model: string;
  /** 人读说明（diff 面板展示） */
  detail: string;
  /** 执行前要过的数据预检（不满足时由应用端降级为 manual） */
  preflight?: MigrationPreflight;
  /**
   * 真 PG（DSN）专用的低锁替代语句（逐条在**独立事务**里执行）：
   *  - 索引：`create index concurrently`；
   *  - 枚举约束：`add constraint ... not valid` + `validate constraint`。
   * PGlite 单写者没有锁竞争，继续用 `sql` 的单条原子语句；缺省时应用端总是用 `sql`。
   */
  pgSql?: string[];
}

export interface MigrationPlan {
  steps: MigrationStep[];
  /** 破坏性/需人工确认项（不在 steps 里执行，只展示） */
  manual: MigrationStep[];
  warnings: string[];
}

/** 从 information_schema 读出的活表结构（列名 → { pg 类型, 可空, 默认值, 注释 }） */
export interface LiveColumn {
  pgType: string;
  nullable: boolean;
  hasDefault: boolean;
  enumValues?: string[];
  /** 数据库注释（pg_description）；读不到 = undefined（旧读取器/fixture 不提供） */
  comment?: string;
}

export interface LiveTable {
  columns: Map<string, LiveColumn>;
  /** 已存在的索引名集合（幂等判定用） */
  indexes: Set<string>;
  /** 表注释（pg_description）；读不到 = undefined */
  comment?: string;
}

/** 活库里的一个枚举约束：值集 + 是否已校验存量（NOT VALID 时为 false） */
export interface LiveEnumCheck {
  values: string[];
  validated: boolean;
}

export interface LiveSchema {
  /** modu_app schema 是否已存在 */
  schemaExists: boolean;
  tables: Map<string, LiveTable>;
  /** 已存在的 check 约束（表名 → 约束名集合）：枚举约束幂等判定用 */
  enumChecks: Map<string, Set<string>>;
  /**
   * 枚举约束的已存值集（表名 → 约束名 → {values, validated}）。
   * 可选：旧读取器/测试 fixture 不提供时退化为「按约束名幂等」，
   * 不阻碍迁移；提供时才能发现「models.json 改了 enumValues」的值集漂移。
   */
  enumCheckValues?: Map<string, Map<string, LiveEnumCheck>>;
}

/**
 * 从 `pg_get_constraintdef()` 的输出里取枚举值。
 *
 * 引擎生成的约束形如：
 *   CHECK (((status IS NULL) OR (status = ANY (ARRAY['draft'::text, 'paid'::text]))))
 * 只提取单引号字符串字面量；`''` 还原成一个 `'`。约束定义由引擎自己生成，
 * 不含其它字符串字面量，所以不需要完整的 SQL 解析器。
 */
export function parseEnumCheckValues(definition: string): string[] {
  const values: string[] = [];
  for (const match of definition.matchAll(/'((?:[^']|'')*)'/g)) {
    values.push(match[1]!.replace(/''/g, "'"));
  }
  return values;
}

/** 值集比较：顺序无关（调整 enumValues 顺序不算迁移） */
function sameEnumValues(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

function expectedPgTypeOf(column: ModelColumn): string {
  return columnSqlType(column);
}

/** 破坏性/需人工确认的报告条目 */
function report(kind: MigrationStep["kind"], model: string, sql: string, detail: string): MigrationStep {
  return { kind, sql, safety: "breaking", model, detail };
}

/** 规划：把 models 带到与 spec 一致的结构（safe 部分可直接执行） */
export function planMigrations(models: ModelSpec[], live: LiveSchema): MigrationPlan {
  const steps: MigrationStep[] = [];
  const manual: MigrationStep[] = [];
  const warnings: string[] = [];

  if (!live.schemaExists) {
    steps.push({
      kind: "create-schema",
      sql: `create schema if not exists "${MODEL_APP_SCHEMA}";`,
      safety: "safe",
      model: "*",
      detail: `创建业务 schema ${MODEL_APP_SCHEMA}`,
    });
  }

  // 建表需要按外键依赖排序（Postgres 建 FK 时校验目标表必须已存在）
  const pendingCreates = models.filter((model) => !live.tables.get(model.table));
  const modelById = new Map(models.map((model) => [model.id, model]));
  const createdNow = new Set<string>();
  const queue = [...pendingCreates];

  while (queue.length > 0) {
    const index = queue.findIndex((model) =>
      (model.relations ?? []).every(
        (relation) =>
          !pendingCreates.some((candidate) => candidate.id === relation.references.model) ||
          createdNow.has(relation.references.model),
      ),
    );
    // 环或悬空引用：取队首，丢弃其外键并报告（不阻塞其它表）
    const model = queue.splice(index >= 0 ? index : 0, 1)[0]!;
    const hasUnresolvable =
      index < 0 &&
      (model.relations ?? []).some(
        (relation) => pendingCreates.some((candidate) => candidate.id === relation.references.model),
      );

    // ---- 建表：隐式 id（uuid 默认 gen_random_uuid）+ 声明列 + 乐观锁列 + 外键一次成型 ----
      const columnDefs = [
        `"${IMPLICIT_ID_COLUMN.name}" uuid primary key default gen_random_uuid()`,
        ...model.columns.filter((column) => column.computed === undefined).map(columnDdl),
        // v2.11 ⑤：声明 optimisticLock 的表自带 version（integer not null default 1）
        ...(model.optimisticLock === true ? [columnDdl(MODEL_VERSION_COLUMN)] : []),
        ...(model.softDelete === true ? [columnDdl(MODEL_SOFT_DELETE_COLUMN)] : []),
      ];
    const fkDefs = (model.relations ?? [])
      .filter((relation) => {
        const targetPending = pendingCreates.some((candidate) => candidate.id === relation.references.model);
        const resolvable = createdNow.has(relation.references.model) || !targetPending;
        return resolvable && modelById.has(relation.references.model);
      })
      .map((relation) => {
        // 外键指向目标模型的**物理表名**（model id ≠ table name）
        const target = modelById.get(relation.references.model);
        return `foreign key ("${relation.column}") references "${MODEL_APP_SCHEMA}"."${target!.table}" ("${relation.references.column}")`;
      });
    if (hasUnresolvable) {
      warnings.push(
        `模型 ${model.id}：外键目标表尚未创建且存在循环依赖 —— 本轮建表不带外键，请调整模型声明顺序后人工补齐`,
      );
    }
    const ddl = [
      `create table if not exists "${MODEL_APP_SCHEMA}"."${model.table}" (`,
      [...columnDefs, ...fkDefs].map((def) => `  ${def}`).join(",\n"),
      `\n);`,
    ].join("\n");
    steps.push({
      kind: "create-table",
      sql: ddl,
      safety: "safe",
      model: model.id,
      detail: `建表 ${MODEL_APP_SCHEMA}.${model.table}（含 ${model.columns.filter((column) => column.computed === undefined).length} 列 + 隐式主键 id${model.optimisticLock === true ? ' + 乐观锁列 version' : ""}）`,
    });
    createdNow.add(model.id);
    for (const index2 of model.indexes ?? []) addIndexStep(steps, model, index2, "add-index", live);
    addEnumChecks(steps, model, live);
  }

  // ---- N:M 连接表：所有模型表建完之后再建（两端 FK 必须都有目标表）----
  const linkTables = new Set<string>();
  const modelTables = new Set(models.map((model) => model.table));
  for (const link of manyToManyTargets(models)) {
    const through = sanitizeIdentifier(link.relation.through);
    if (!through) continue;
    if (modelTables.has(through)) {
      warnings.push(`模型 ${link.model.id}：manyToMany.through "${through}" 与已声明的模型表同名 —— 跳过建连接表`);
      continue;
    }
    if (linkTables.has(through)) {
      warnings.push(`manyToMany.through "${through}" 被多个关系声明 —— 只建一次，请检查模型声明`);
      continue;
    }
    linkTables.add(through);
    if (live.tables.has(through)) {
      const existing = live.tables.get(through)!;
      const missing = [LINK_FROM_COLUMN, LINK_TO_COLUMN].filter((column) => !existing.columns.has(column));
      if (missing.length > 0) {
        warnings.push(
          `模型 ${link.model.id}：连接表 ${through} 已存在但缺少列 ${missing.join("、")} —— 引擎不自动改连接表，请人工迁移`,
        );
      }
      continue;
    }
    const ddl = [
      `create table if not exists "${MODEL_APP_SCHEMA}"."${through}" (`,
      `  "${LINK_FROM_COLUMN}" ${columnSqlType({ type: link.fromType })} not null,`,
      `  "${LINK_TO_COLUMN}" ${columnSqlType({ type: link.toType })} not null,`,
      `  primary key ("${LINK_FROM_COLUMN}", "${LINK_TO_COLUMN}"),`,
      `  foreign key ("${LINK_FROM_COLUMN}") references "${MODEL_APP_SCHEMA}"."${link.model.table}" ("${link.relation.fromColumn}") on delete cascade,`,
      `  foreign key ("${LINK_TO_COLUMN}") references "${MODEL_APP_SCHEMA}"."${link.target.table}" ("${link.relation.toColumn}") on delete cascade`,
      `\n);`,
    ].join("\n");
    steps.push({
      kind: "create-link-table",
      sql: ddl,
      safety: "safe",
      model: link.model.id,
      detail: `建连接表 ${MODEL_APP_SCHEMA}.${through}（${link.model.id}.${link.relation.fromColumn} ↔ ${link.target.id}.${link.relation.toColumn}）`,
    });
    const indexName = sanitizeIdentifier(`idx_${through}_to`);
    if (indexName) {
      steps.push({
        kind: "add-index",
        sql: `create index if not exists "${indexName}" on "${MODEL_APP_SCHEMA}"."${through}" ("${LINK_TO_COLUMN}");`,
        safety: "safe",
        model: link.model.id,
        detail: `连接表反向索引 ${indexName}`,
      });
    }
  }
  // 未解析的 N:M 目标：明确告警，不静默丢关系
  for (const model of models) {
    for (const relation of model.manyToMany ?? []) {
      const target = models.find((candidate) => candidate.id === relation.toModel);
      if (!target) {
        warnings.push(`模型 ${model.id}：manyToMany.toModel "${relation.toModel}" 不存在 —— 跳过关系 "${relation.name}"`);
        continue;
      }
      if (!modelColumnTypeOf(model, relation.fromColumn)) {
        warnings.push(`模型 ${model.id}：manyToMany.fromColumn "${relation.fromColumn}" 不存在 —— 跳过关系 "${relation.name}"`);
      }
      if (!modelColumnTypeOf(target, relation.toColumn)) {
        warnings.push(`模型 ${model.id}：manyToMany.toColumn "${relation.toColumn}" 在 ${target.id} 上不存在 —— 跳过关系 "${relation.name}"`);
      }
    }
  }

  for (const model of models) {
    const existing = live.tables.get(model.table);
    if (!existing) continue;

    /*
     * 隐式主键是引擎 CRUD 的定位列（页面 update/delete 都带 id）。
     * 指向外部既有表时通常没有它：不自动补（uuid 默认值/回填有数据风险），
     * 但必须报告——否则表现成「列表能读、点编辑 404」。
     */
    if (!existing.columns.has(IMPLICIT_ID_COLUMN.name)) {
      warnings.push(
        `模型 ${model.id}：表 ${model.table} 没有隐式主键列 "${IMPLICIT_ID_COLUMN.name}"（可能指向外部既有表）——` +
          `按 id 的更新/删除会失败，引擎不自动补列，请人工确认主键策略`,
      );
    }

    // ---- 已有表：逐列 diff ----
    for (const column of model.columns) {
      if (column.computed !== undefined) continue;
      const found = existing.columns.get(column.name);
      if (!found) {
        if (column.required && column.default === undefined) {
          manual.push(
            report(
              "add-column",
              model.id,
              `alter table "${MODEL_APP_SCHEMA}"."${model.table}" add column "${column.name}" ${expectedPgTypeOf(column)} not null;`,
              `已有表补必填列 "${column.name}" 且无默认值 —— 需人工确认（存量行无法满足 NOT NULL）`,
            ),
          );
          continue;
        }
        const parts = [`alter table "${MODEL_APP_SCHEMA}"."${model.table}"`, `add column "${column.name}"`, columnSqlType(column)];
        if (column.required) parts.push("not null");
        if (column.default !== undefined) parts.push(`default ${sqlLiteral(column)}`);
        steps.push({
          kind: "add-column",
          sql: `${parts.join(" ")};`,
          safety: "safe",
          model: model.id,
          detail: `加列 "${column.name}"（${column.type}${column.required ? "，必填" : ""}）`,
        });
        continue;
      }
      // 类型/可空性漂移：只报告
      if (found.pgType !== expectedPgTypeOf(column)) {
        manual.push(
          report(
            "report-only",
            model.id,
            `-- alter table "${MODEL_APP_SCHEMA}"."${model.table}" alter column "${column.name}" type ${expectedPgTypeOf(column)};`,
            `列 "${column.name}" 类型不一致：库=${found.pgType}，spec=${expectedPgTypeOf(column)} —— 改类型有数据风险，引擎不自动执行；` +
              `请先 modu backup，再人工确认后写 SQL 执行上面的语句（modu model migrate 只跑 safe 步骤，不会执行它；double precision → numeric 会把已存的二进制误差固化成十进制值，不是无损转换）`,
          ),
        );
      }
      if (column.required && found.nullable && column.default === undefined) {
        warnings.push(`模型 ${model.id} 列 "${column.name}"：spec 要求必填，库中当前可空且无默认值 —— 先补默认值或人工迁移`);
      }
    }

    /*
     * 乐观锁列补挂（v2.11 ⑤）：已有表声明 optimisticLock 时补 version 列。
     * `not null default 1` 是 safe 步骤——存量行统一回填 1、新行有默认值，
     * 不违反「必填无默认才算破坏性」的纪律；同时它是幂等的（库里已有就不发）。
     */
    if (model.optimisticLock === true && !existing.columns.has(MODEL_VERSION_COLUMN.name)) {
      steps.push({
        kind: "add-column",
        sql:
          `alter table "${MODEL_APP_SCHEMA}"."${model.table}" add column "${MODEL_VERSION_COLUMN.name}" ` +
          `${columnSqlType(MODEL_VERSION_COLUMN)} not null default ${sqlLiteral(MODEL_VERSION_COLUMN)};`,
        safety: "safe",
        model: model.id,
        detail: `加乐观锁列 "${MODEL_VERSION_COLUMN.name}"（integer not null default 1，引擎管理）`,
      });
    }

    if (model.softDelete === true && !existing.columns.has(MODEL_SOFT_DELETE_COLUMN.name)) {
      steps.push({
        kind: "add-column",
        sql:
          `alter table "${MODEL_APP_SCHEMA}"."${model.table}" add column "${MODEL_SOFT_DELETE_COLUMN.name}" ` +
          `${columnSqlType(MODEL_SOFT_DELETE_COLUMN)};`,
        safety: "safe",
        model: model.id,
        detail: `加软删除列 "${MODEL_SOFT_DELETE_COLUMN.name}"（timestamptz，引擎管理）`,
      });
    }

    // spec 里消失的列：只警告（绝不 drop）
    for (const [name] of existing.columns) {
      if (name === IMPLICIT_ID_COLUMN.name) continue;
      // 乐观锁开启时 version 是引擎列，不是「spec 已移除的列」（v2.11 ⑤）
      if (name === MODEL_VERSION_COLUMN.name && model.optimisticLock === true) continue;
      if (name === MODEL_SOFT_DELETE_COLUMN.name && model.softDelete === true) continue;
      if (!model.columns.some((column) => column.name === name)) {
        warnings.push(`模型 ${model.id}：库中存在列 "${name}" 但 spec 已移除 —— 引擎永不自动删列，请人工确认后写迁移`);
      }
    }

    for (const index of model.indexes ?? []) addIndexStep(steps, model, index, "add-index", live);
    addEnumChecks(steps, model, live);
    for (const relation of model.relations ?? []) {
      warnings.push(
        `模型 ${model.id}：已有表补外键（${relation.column} → ${relation.references.model}.${relation.references.column}）需人工校验存量数据，引擎不自动执行`,
      );
    }
  }

  return { steps, manual, warnings };
}

/** 说明同步的一条 COMMENT 语句（与结构迁移分开：注释是文档元数据，不算 schema 变更） */
export interface CommentStatement {
  kind: "comment-table" | "comment-column";
  sql: string;
  model: string;
  detail: string;
}

/**
 * 表/字段说明 → `COMMENT ON`（纯函数，幂等）。
 *
 * 口径：
 *  - 表说明 = `title`（+ `note`），每个模型表都有；与活库注释一致则不发；
 *  - 字段说明优先 `note`、其次 `label`；两者都没有的列**不发也不清空**（手工注释不归 spec 管）；
 *  - 注释是引擎管理的：`models.json` 改了说明，下次迁移会覆盖库里的旧注释（与结构 diff 同一纪律）。
 *
 * 为什么与 planMigrations 分开：注释不影响结构/写入，不该被「破坏性变更只报告」的规则拦住，
 * 也不该进 `steps`（否则所有既有迁移幂等断言都要读注释）。
 */
export function planModelComments(models: ModelSpec[], live: LiveSchema): CommentStatement[] {
  const out: CommentStatement[] = [];
  for (const model of models) {
    const table = live.tables.get(model.table);
    if (!table) continue; // 新表：本轮迁移建完后由调用方重新读一次活库再规划
    const target = `"${MODEL_APP_SCHEMA}"."${model.table}"`;
    const description = modelTableDescription(model);
    if (table.comment !== description) {
      out.push({
        kind: "comment-table",
        sql: `comment on table ${target} is ${sqlCommentLiteral(description)};`,
        model: model.id,
        detail: `表说明 ${model.table}：${description}`,
      });
    }
    const columns = [
      IMPLICIT_ID_COLUMN,
      ...model.columns,
      ...(model.optimisticLock === true ? [MODEL_VERSION_COLUMN] : []),
      ...(model.softDelete === true ? [MODEL_SOFT_DELETE_COLUMN] : []),
    ];
    for (const column of columns) {
      if (column.computed !== undefined) continue;
      const desired = modelColumnDescription(column);
      if (!desired) continue;
      const found = table.columns.get(column.name);
      if (!found || found.comment === desired) continue;
      out.push({
        kind: "comment-column",
        sql: `comment on column ${target}."${column.name}" is ${sqlCommentLiteral(desired)};`,
        model: model.id,
        detail: `字段说明 ${model.table}.${column.name}：${desired}`,
      });
    }
  }
  return out;
}

function addIndexStep(
  out: MigrationStep[],
  model: ModelSpec,
  index: { name?: string; columns: string[]; unique?: boolean },
  kind: MigrationStep["kind"],
  live: LiveSchema,
): void {
  const name = sanitizeIdentifier(index.name ?? `idx_${model.table}_${index.columns.join("_")}`);
  if (!name) return; // 非法索引名：validateModelSpec 已在 spec 层拦截，这里兜底跳过
  if (live.tables.get(model.table)?.indexes.has(name)) return; // 已存在：不重发（幂等）

  const cols = index.columns.map((column) => `"${column}"`).join(", ");
  const unique = index.unique ? "unique " : "";
  out.push({
    kind,
    sql: `create ${unique}index if not exists "${name}" on "${MODEL_APP_SCHEMA}"."${model.table}" (${cols});`,
    // DSN（真 PG）上并发建索引：不阻塞写入；PGlite 单写者用上面的普通语句
    pgSql: [
      `create ${unique}index concurrently if not exists "${name}" on "${MODEL_APP_SCHEMA}"."${model.table}" (${cols});`,
    ],
    safety: "safe",
    model: model.id,
    detail: `索引 ${name}（${index.columns.join(", ")}${index.unique ? "，唯一" : ""}）`,
    // 唯一索引在存量重复值上会失败：应用端先查重复，命中则降级为人工处理
    preflight: index.unique ? { kind: "unique-index", table: model.table, columns: index.columns } : undefined,
  });
}

/**
 * 枚举列：check 约束。
 *
 * 三种情况：
 *  - 约束不存在 → 新建；
 *  - 存在且值集相同 → 幂等；若上次只做到 NOT VALID（validate 失败/未跑），补一条 VALIDATE；
 *  - 存在但值集变了（models.json 改了 enumValues）→ drop+add 新约束。
 *    旧实现只比约束名，改了枚举值不会生效——写入新值会被旧约束拒绝（会变成工单）。
 *
 * 值集变化同样是「先预检后执行」：存量行不在新值集里 → 该步骤降级为人工处理。
 */
function addEnumChecks(out: MigrationStep[], model: ModelSpec, live: LiveSchema): void {
  const existingChecks = live.enumChecks.get(model.table) ?? new Set<string>();
  const liveChecks = live.enumCheckValues?.get(model.table);
  for (const column of model.columns) {
    if (!column.enumValues?.length) continue;
    const constraint = `ck_${model.table}_${column.name}_enum`;
    const predicate = `"${column.name}" is null or "${column.name}" in (${column.enumValues
      .map((value) => `'${value.replace(/'/g, "''")}'`)
      .join(", ")})`;
    const table = `"${MODEL_APP_SCHEMA}"."${model.table}"`;
    const replaceSql =
      `alter table ${table} drop constraint if exists "${constraint}", ` +
      `add constraint "${constraint}" check (${predicate});`;
    // DSN：NOT VALID 先拿锁最短，再 VALIDATE 用 SHARE UPDATE EXCLUSIVE 扫存量
    const replacePgSql = [
      `alter table ${table} drop constraint if exists "${constraint}", ` +
        `add constraint "${constraint}" check (${predicate}) not valid;`,
      `alter table ${table} validate constraint "${constraint}";`,
    ];
    const validateSql = `alter table ${table} validate constraint "${constraint}";`;
    const preflight: MigrationPreflight = {
      kind: "enum",
      table: model.table,
      column: column.name,
      values: column.enumValues,
    };

    if (existingChecks.has(constraint)) {
      const liveCheck = liveChecks?.get(constraint);
      // 读取器只给了约束名（旧 fixture / 未升级的读取器）：保持「按名幂等」
      if (!liveCheck) continue;
      if (sameEnumValues(liveCheck.values, column.enumValues)) {
        if (liveCheck.validated) continue; // 已校验：幂等
        out.push({
          kind: "add-enum-check",
          sql: validateSql,
          safety: "safe",
          model: model.id,
          detail: `校验存量枚举约束 ${constraint}（上次只做到 NOT VALID）`,
          preflight,
        });
        continue;
      }
      out.push({
        kind: "add-enum-check",
        sql: replaceSql,
        pgSql: replacePgSql,
        safety: "safe",
        model: model.id,
        detail:
          `枚举约束 ${constraint} 值集变化：${liveCheck.values.join(" / ") || "（空）"} → ` +
          `${column.enumValues.join(" / ")}（drop+add，预检存量）`,
        preflight,
      });
      continue;
    }

    out.push({
      kind: "add-enum-check",
      // drop 的是**引擎自有约束名**，且与 add 在同一条 alter table 里原子执行；
      // 不是「删业务列/表」，与「破坏性变更永不自动执行」不冲突。
      sql: replaceSql,
      pgSql: replacePgSql,
      safety: "safe",
      model: model.id,
      detail: `枚举约束 ${constraint}（${column.enumValues.join(" / ")}）`,
      // 存量行有枚举外值时 add constraint 会整条失败：先查，命中则降级为人工处理
      preflight,
    });
  }
}
