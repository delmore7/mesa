/**
 * 项目模型 DSL 的类型与校验（docs/requirements/project-model-and-programmability.md §2）。
 *
 * 业务数据建模 spec 化（参照 Yao 的 *.mod.yao，借「模型即 spec」）：
 * 声明模型 → 引擎在项目自有库（PGlite）的 `modu_app` schema 建表（铁律 2 v2.5：自有库可写）。
 *
 * 纯数据 + 纯函数：Node 可加载（CLI / verify:model / MCP 都能读），无 React、无 IO。
 */

/**
 * 模型列类型（最小集；映射表单一常量，见 sqlTypeOf）。
 *
 * `decimal` 是给「钱」用的：它落 `numeric`，**读写一律是字符串**。
 * 一旦在某一路上 `Number()` 它，就退回 double 的十进制误差（0.1 累加不等于 1），
 * 而这类误差在金额汇总上是要对不上账的。见 docs/requirements §5.3。
 */
export const MODEL_COLUMN_TYPES = [
  "string",
  "text",
  "integer",
  "number",
  "decimal",
  "boolean",
  "date",
  "datetime",
  "json",
  "uuid",
  "file",
] as const;

export type ModelColumnType = (typeof MODEL_COLUMN_TYPES)[number];

/** PG numeric 的取值域（越界一律拒绝，不静默钳制——钳制出来的精度没人核对过） */
export const DECIMAL_MAX_PRECISION = 1000;
export const DECIMAL_MAX_SCALE = 1000;

export interface ModelColumn {
  name: string;
  type: ModelColumnType;
  /** 必填（NOT NULL）。已有表补必填列时必须带 default，否则判破坏性 */
  required?: boolean;
  unique?: boolean;
  /** 建表 DDL 里的字面默认值（字符串会带引号） */
  default?: string | number | boolean | null;
  /** 枚举列（check 约束在迁移里生成；改枚举值 = 需人工确认） */
  enumValues?: string[];
  /** 仅 decimal：总位数 1..1000；省略 = 不限制精度的 numeric */
  precision?: number;
  /** 仅 decimal：小数位数 0..precision */
  scale?: number;
  /** 人类可读字段标签（页面/AI 编排的默认文案；不改变列名） */
  label?: string;
  /**
   * 计算列（P1）：读时由 MBEL 表达式按行计算，**不建物理列**。
   * 表达式 env 固定为 `{ row }`；页面可 select/展示，但不能按它过滤/排序。
   */
  computed?: { expr: string };
  /** 字段 UI 提示（页面物料可消费；不参与 DDL） */
  ui?: {
    widget?: "text" | "textarea" | "number" | "select" | "date" | "datetime" | "switch" | "file";
    placeholder?: string;
    /** 展示格式（如 `YYYY-MM-DD`、`0.00`） */
    format?: string;
    /** 表格列宽（px） */
    width?: number;
  };
  note?: string;
}

export interface ModelIndex {
  name?: string;
  columns: string[];
  unique?: boolean;
}

/** 外键：只允许指向同 schema（modu_app）下其它模型的列 */
export interface ModelRelation {
  column: string;
  references: { model: string; column: string };
  /** 关系选择器展示的目标列（缺省 name）；不改变外键列 */
  labelField?: string;
}

/** N:M 关系的连接表列名（固定两列；连接表由迁移引擎创建） */
export const LINK_FROM_COLUMN = "from_key";
export const LINK_TO_COLUMN = "to_key";

/**
 * N:M 关系声明。
 *
 * 只声明「谁和谁、通过哪张连接表、用哪两列连接」，不声明业务语义；
 * 连接表由迁移引擎生成（两列 + 复合主键 + 两个外键 + 反向索引）。
 * 查询/页面的多选控件可以把它当普通表读，也可以等后续的 embed 支持。
 */
export interface ModelManyToMany {
  /** 关系名（页面/查询引用），如 assignees */
  name: string;
  /** 连接表物理名（modu_app 下） */
  through: string;
  /** 源表参与连接的列（通常是 id，也允许业务键） */
  fromColumn: string;
  /** 目标模型 id */
  toModel: string;
  /** 目标模型参与连接的列（通常是 id 或 code） */
  toColumn: string;
}

export interface ModelSpec {
  version: 1;
  /** 模型 id（= 资源语义名，如 "order"）；资源 id 为 modu_app.<table> */
  id: string;
  /** 物理表名（kebab/snake 均可，落库前经 sanitize 校验） */
  table: string;
  title: string;
  note?: string;
  columns: ModelColumn[];
  indexes?: ModelIndex[];
  relations?: ModelRelation[];
  /** N:M 关系（连接表由迁移引擎创建；不能与普通模型表撞名） */
  manyToMany?: ModelManyToMany[];
  /**
   * 页面级乐观锁（AGENTS.md v2.11 ⑤）。声明为 true 时：
   *  - 迁移引擎自动为表补上 `version` 列（integer not null default 1，见 MODEL_VERSION_COLUMN）；
   *  - spec 写动作把行自带的 version 作为 expectedVersion 携带上行；
   *  - 服务端写网关不符 → 409 VERSION_CONFLICT，相符 → 更新并把 version bump +1。
   * 按模型 opt-in：未声明（或 false）的模型行为与从前逐字一致——不加列、不做 CAS。
   */
  optimisticLock?: boolean;
  /** 软删除（P3）：引擎加 deleted_at，读默认排除、DELETE 改为打标 */
  softDelete?: boolean;
}

/** 业务表统一落在项目库的独立 schema（与系统骨架的 public.modu_sys_* 分离） */
export const MODEL_APP_SCHEMA = "modu_app";

/** 隐式主键：所有模型自动带 id（spec 不声明，迁移统一生成） */
export const IMPLICIT_ID_COLUMN: ModelColumn = {
  name: "id",
  type: "uuid",
  required: true,
  note: "主键（模型引擎自动生成）",
};

/**
 * 乐观锁版本列（v2.11 ⑤）：与 id 同族——**引擎生成、spec 不声明、页面不写**。
 * 模型声明 optimisticLock: true 时迁移自动加这一列；所有受控写通道（代理写网关、
 * 命令落业务表）在成功写入的同一语句里 bump +1，读取行时随行返回。
 * 把它做成常量而不是散落字符串：DDL、diff、写体剥离、门禁断言必须指同一列名。
 */
/**
 * 软删除列（P3）：声明 softDelete: true 时迁移自动加；页面不声明/不写。
 * 读路径默认 `deleted_at is null`，写路径 DELETE 改为打标；恢复走专用端点。
 */
export const MODEL_SOFT_DELETE_COLUMN: ModelColumn = {
  name: "deleted_at",
  type: "datetime",
  required: false,
  note: "软删除时间（模型声明 softDelete 后由引擎自动生成，页面不写）",
};

export const MODEL_VERSION_COLUMN: ModelColumn = {
  name: "version",
  type: "integer",
  required: true,
  default: 1,
  note: "乐观锁版本号（模型声明 optimisticLock 后由引擎自动生成，引擎管理、页面不写）",
};

/**
 * 模型列类型 → PG 类型（映射表单一常量，铁律 4：可校验可 diff）。
 * decimal 的**精度形态**只在 `columnSqlType` 里生成；这里给的是不带 typmod 的形态，
 * 供只知道类型名的场合（SchemaMeta、类型说明）使用。
 */
export function sqlTypeOf(type: ModelColumnType): string {
  switch (type) {
    case "string":
      return "character varying(255)";
    case "text":
      return "text";
    case "integer":
      return "integer";
    case "number":
      return "double precision";
    case "decimal":
      return "numeric";
    case "boolean":
      return "boolean";
    case "date":
      return "date";
    case "datetime":
      return "timestamptz";
    case "json":
      return "jsonb";
    case "uuid":
      return "uuid";
    case "file":
      // 附件字段存 attachment id（文本）；内容在 modu_attachment + 自有存储
      return "text";
  }
}

/**
 * 列 → PG 类型（含 decimal 的 `numeric(p,s)`）。
 * 迁移 diff 两侧必须都走这里：DDL 用一类、比对用另一类的话，
 * `numeric(18,2)` 与 `numeric` 会被判成「类型漂移」，每次启动都冒出一条假报告。
 */
export function columnSqlType(column: Pick<ModelColumn, "type" | "precision" | "scale">): string {
  if (column.type !== "decimal") return sqlTypeOf(column.type);
  if (column.precision === undefined) return "numeric";
  const scale = column.scale ?? 0;
  return `numeric(${column.precision},${scale})`;
}

/**
 * information_schema 的 udt_name → PG 类型文本（迁移 diff 时比对用，与 sqlTypeOf 同域）。
 * numeric 的精度/标度在 `numeric_precision` / `numeric_scale` 里（不限制时两者为 null），
 * 不读回来 `numeric(18,2)` 就会和 `numeric` 混成同一个标签——双射断言就是钉这个的。
 */
export function pgTypeLabel(
  udtName: string,
  maxLength: number | null,
  numeric?: { precision?: number | null; scale?: number | null },
): string {
  switch (udtName) {
    case "varchar":
      return maxLength == null ? "text" : "character varying(255)";
    case "int4":
      return "integer";
    case "float8":
      return "double precision";
    case "numeric":
      // float8 也带 numeric_precision=53，所以只在 udt_name 是 numeric 时用这两个数
      return numeric?.precision == null ? "numeric" : `numeric(${numeric.precision},${numeric.scale ?? 0})`;
    case "bool":
      return "boolean";
    case "date":
      return "date";
    case "timestamptz":
      return "timestamptz";
    case "jsonb":
      return "jsonb";
    case "uuid":
      return "uuid";
    case "text":
      return "text";
    default:
      return udtName;
  }
}

/** 标识符白名单：表名/列名/索引名一律过这里，SQL 注入在词法层就被挡住 */
export function sanitizeIdentifier(name: string): string | null {
  if (!/^[a-z][a-z0-9_]{0,57}$/.test(name)) return null;
  return name;
}

/** 列的 DDL 片段（含隐式 id 在内的完整列定义；校验通过的 spec 才允许进这里） */
export function columnDdl(column: ModelColumn): string {
  const parts = [`"${column.name}"`, columnSqlType(column)];
  if (column.required) parts.push("not null");
  if (column.unique) parts.push("unique");
  if (column.default !== undefined && column.default !== null) {
    parts.push(`default ${sqlLiteral(column)}`);
  }
  return parts.join(" ");
}

/** COMMENT 用的文本字面量：单引号双写（注释进 SQL 的唯一通道） */
export function sqlCommentLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * 表说明：数据库 COMMENT 与 SchemaMeta.description 共用同一份文本。
 * 取值 = title（+ note）；title 是必填的，所以每个模型表都有可读说明。
 */
export function modelTableDescription(model: Pick<ModelSpec, "title" | "note">): string {
  const note = model.note?.trim();
  return note ? `${model.title} · ${note}` : model.title;
}

/**
 * 字段说明：优先 note（业务口径/约束），其次 label（简短标签）；都没有 = undefined。
 * 返回 undefined 时**不写注释、也不清空**库里既有注释—— spec 没说的列不归引擎管。
 */
export function modelColumnDescription(column: Pick<ModelColumn, "note" | "label">): string | undefined {
  const note = column.note?.trim();
  if (note) return note;
  const label = column.label?.trim();
  return label ? label : undefined;
}

/** 字面默认值：字符串/枚举带引号，布尔/数字原样 */
export function sqlLiteral(column: ModelColumn): string {
  const value = column.default;
  if (typeof value === "string") return `'${value.replace(/'/g, "''")}'`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "null";
}

export interface ModelValidation {
  ok: boolean;
  errors: string[];
}

/** 校验一份模型 spec（结构 / 标识符 / 列重复 / 外键指向 / 保留名） */
export function validateModelSpec(input: unknown): ModelValidation {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["模型 spec 必须是对象"] };
  }
  const raw = input as Record<string, unknown>;
  if (raw.version !== 1) errors.push("version 必须是 1");
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!sanitizeIdentifier(id) || id.startsWith("modu_")) {
    errors.push(`id 必须是小写字母开头的 snake_case（≤58 字符），且不以 modu_ 开头（系统保留）`);
  }
  const table = typeof raw.table === "string" ? raw.table : "";
  if (!sanitizeIdentifier(table)) errors.push("table 必须是小写字母开头的 snake_case 标识符（≤58 字符）");
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || title.length > 80) errors.push("title 必填（≤80 字符）");
  if (raw.note !== undefined && typeof raw.note !== "string") errors.push("note 必须是字符串（表说明）");
  if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
    errors.push("columns 必须是非空数组");
  }
  /*
   * optimisticLock 只认真布尔：truthy 的字符串（"true"）、数字（1）一律拒收。
   * 「写了个 1 以为开了乐观锁、实际没开」是把并发保护静默换成假象，
   * 和 decimal 越界同罪——校验层不做猜测式宽容。
   */
  const lockEnabled = raw.optimisticLock === true;
  if (raw.optimisticLock !== undefined && typeof raw.optimisticLock !== "boolean") {
    errors.push(`optimisticLock 必须是布尔值 true/false（收到 ${String(raw.optimisticLock)}）`);
  }
  const softDeleteEnabled = raw.softDelete === true;
  if (raw.softDelete !== undefined && typeof raw.softDelete !== "boolean") {
    errors.push(`softDelete 必须是布尔值 true/false（收到 ${String(raw.softDelete)}）`);
  }

  const seenColumns = new Set<string>([IMPLICIT_ID_COLUMN.name]);
  const computedNames = new Set<string>();
  // 声明了乐观锁：version 成为引擎管理列，与 id 一样不允许 spec 自行声明（防撞名）
  if (lockEnabled) seenColumns.add(MODEL_VERSION_COLUMN.name);
  if (softDeleteEnabled) seenColumns.add(MODEL_SOFT_DELETE_COLUMN.name);
  for (const column of (raw.columns ?? []) as unknown[]) {
    if (!column || typeof column !== "object") {
      errors.push("columns 里混入了非对象项");
      continue;
    }
    const c = column as Record<string, unknown>;
    const name = typeof c.name === "string" ? c.name : "";
    if (!sanitizeIdentifier(name)) {
      errors.push(`列名 "${name}" 必须是小写字母开头的 snake_case 标识符`);
      continue;
    }
    if (name === IMPLICIT_ID_COLUMN.name) {
      errors.push(`列名 "${name}" 由引擎自动生成，spec 里不要再声明`);
      continue;
    }
    if (lockEnabled && name === MODEL_VERSION_COLUMN.name) {
      errors.push(`列名 "${name}" 在 optimisticLock 声明下由引擎自动生成（integer not null default 1），spec 里不要再声明`);
      continue;
    }
    if (softDeleteEnabled && name === MODEL_SOFT_DELETE_COLUMN.name) {
      errors.push(`列名 "${name}" 在 softDelete 声明下由引擎自动生成，spec 里不要再声明`);
      continue;
    }
    if (seenColumns.has(name)) errors.push(`列 "${name}" 重复`);
    seenColumns.add(name);
    if ((c as { computed?: unknown }).computed !== undefined) computedNames.add(name);
    if (!MODEL_COLUMN_TYPES.includes(c.type as ModelColumnType)) {
      errors.push(`列 "${name}" 的 type 必须是 ${MODEL_COLUMN_TYPES.join(" / ")}`);
    }
    if (c.computed !== undefined) {
      if (typeof c.computed !== "object" || c.computed === null || Array.isArray(c.computed)) {
        errors.push(`列 "${name}" 的 computed 必须是对象 { expr }`);
      } else {
        const spec = c.computed as { expr?: unknown };
        if (typeof spec.expr !== "string" || spec.expr.trim() === "") {
          errors.push(`列 "${name}" 的 computed.expr 必须是非空 MBEL 表达式`);
        }
        for (const key of ["required", "unique", "default", "enumValues"] as const) {
          if (c[key] !== undefined) errors.push(`列 "${name}" 是计算列，不能声明 ${key}`);
        }
      }
    }
    if (c.enumValues !== undefined && (!Array.isArray(c.enumValues) || c.enumValues.some((v) => typeof v !== "string"))) {
      errors.push(`列 "${name}" 的 enumValues 必须是字符串数组`);
    }
    if (c.label !== undefined && (typeof c.label !== "string" || c.label.trim() === "")) {
      errors.push(`列 "${name}" 的 label 必须是非空字符串`);
    }
    if (c.note !== undefined && typeof c.note !== "string") {
      errors.push(`列 "${name}" 的 note 必须是字符串（字段说明）`);
    }
    if (c.ui !== undefined) {
      if (typeof c.ui !== "object" || c.ui === null || Array.isArray(c.ui)) {
        errors.push(`列 "${name}" 的 ui 必须是对象`);
      } else {
        const ui = c.ui as Record<string, unknown>;
        const allowed = new Set(["widget", "placeholder", "format", "width"]);
        for (const key of Object.keys(ui)) {
          if (!allowed.has(key)) errors.push(`列 "${name}" 的 ui 出现未知键：${key}`);
        }
        if (ui.widget !== undefined && typeof ui.widget !== "string") errors.push(`列 "${name}" 的 ui.widget 必须是字符串`);
        if (ui.placeholder !== undefined && typeof ui.placeholder !== "string") errors.push(`列 "${name}" 的 ui.placeholder 必须是字符串`);
        if (ui.format !== undefined && typeof ui.format !== "string") errors.push(`列 "${name}" 的 ui.format 必须是字符串`);
        if (ui.width !== undefined && (!Number.isInteger(ui.width) || (ui.width as number) <= 0)) errors.push(`列 "${name}" 的 ui.width 必须是正整数`);
      }
    }
    // precision / scale：只服务 decimal，且越界直接拒（静默钳制出来的精度没人核对过）
    const hasPrecision = c.precision !== undefined && c.precision !== null;
    const hasScale = c.scale !== undefined && c.scale !== null;
    if (c.type !== "decimal" && (hasPrecision || hasScale)) {
      errors.push(`列 "${name}" 的 precision/scale 只对 decimal 有效（type=${String(c.type)} 上它不会进 DDL，写了等于没写）`);
      continue;
    }
    if (hasPrecision || hasScale) {
      const precision = c.precision;
      const scale = c.scale;
      if (hasPrecision && (typeof precision !== "number" || !Number.isInteger(precision))) {
        errors.push(`列 "${name}" 的 precision 必须是整数`);
        continue;
      }
      if (hasScale && (typeof scale !== "number" || !Number.isInteger(scale))) {
        errors.push(`列 "${name}" 的 scale 必须是整数`);
        continue;
      }
      const p = (precision ?? undefined) as number | undefined;
      const s = (scale ?? undefined) as number | undefined;
      if (p !== undefined && (p < 1 || p > DECIMAL_MAX_PRECISION)) {
        errors.push(`列 "${name}" 的 precision ${p} 越界（1..${DECIMAL_MAX_PRECISION}）`);
        continue;
      }
      if (s !== undefined && (s < 0 || s > DECIMAL_MAX_SCALE)) {
        errors.push(`列 "${name}" 的 scale ${s} 越界（0..${DECIMAL_MAX_SCALE}）`);
        continue;
      }
      if (p !== undefined && s !== undefined && s > p) {
        errors.push(`列 "${name}" 的 scale ${s} 大于 precision ${p}（numeric 存不下任何这样的值，PG 会直接拒绝建表）`);
      }
    }
  }

  for (const index of (raw.indexes ?? []) as unknown[]) {
    if (!index || typeof index !== "object") {
      errors.push("indexes 里混入了非对象项");
      continue;
    }
    const i = index as Record<string, unknown>;
    if (!Array.isArray(i.columns) || i.columns.length === 0) {
      errors.push(`索引 ${String(i.name ?? "")} 的 columns 必须是非空字符串数组`);
      continue;
    }
    for (const col of i.columns as unknown[]) {
      if (typeof col !== "string" || (col !== IMPLICIT_ID_COLUMN.name && !seenColumns.has(col))) {
        errors.push(`索引 ${String(i.name ?? "")} 引用了不存在的列 "${String(col)}"`);
      } else if (computedNames.has(col)) {
        errors.push(`索引 ${String(i.name ?? "")} 不能引用计算列 "${col}"（库里没有这一列）`);
      }
    }
  }

  for (const relation of (raw.relations ?? []) as unknown[]) {
    if (!relation || typeof relation !== "object") {
      errors.push("relations 里混入了非对象项");
      continue;
    }
    const r = relation as Record<string, unknown>;
    const column = typeof r.column === "string" ? r.column : "";
    if (!seenColumns.has(column)) {
      errors.push(`外键引用了不存在的列 "${column}"`);
      continue;
    }
    if (computedNames.has(column)) {
      errors.push(`外键不能引用计算列 "${column}"（库里没有这一列）`);
      continue;
    }
    const refs = (r.references ?? {}) as Record<string, unknown>;
    const targetModel = typeof refs.model === "string" ? refs.model : "";
    if (!sanitizeIdentifier(targetModel) || targetModel.startsWith("modu_")) {
      errors.push(`外键目标模型 "${targetModel}" 必须是本文件的模型 id（同 schema 内引用）`);
    }
    if (typeof refs.column !== "string") errors.push(`外键 "${column}" 缺少 references.column`);
    if ((r as { labelField?: unknown }).labelField !== undefined && (typeof (r as { labelField?: unknown }).labelField !== "string" || !sanitizeIdentifier((r as { labelField: string }).labelField))) {
      errors.push(`外键 "${column}" 的 labelField 必须是标识符`);
    }
  }

  const manyToManyNames = new Set<string>();
  const manyToManyTables = new Set<string>();
  for (const relation of (raw.manyToMany ?? []) as unknown[]) {
    if (!relation || typeof relation !== "object") {
      errors.push("manyToMany 里混入了非对象项");
      continue;
    }
    const r = relation as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name : "";
    if (!/^[a-z][a-z0-9_]*$/.test(name)) errors.push(`manyToMany.name 非法：${name}（小写字母开头，允许数字/下划线）`);
    if (manyToManyNames.has(name)) errors.push(`manyToMany.name 重复：${name}`);
    manyToManyNames.add(name);
    const through = typeof r.through === "string" ? r.through : "";
    if (!sanitizeIdentifier(through)) errors.push(`manyToMany.through 必须是 snake_case 标识符：${through}`);
    if (through === table) errors.push(`manyToMany.through 不能与模型自己的表同名：${through}`);
    if (manyToManyTables.has(through)) errors.push(`manyToMany.through 在本模型内重复：${through}`);
    manyToManyTables.add(through);
    const fromColumn = typeof r.fromColumn === "string" ? r.fromColumn : "";
    if (!seenColumns.has(fromColumn)) errors.push(`manyToMany.fromColumn 引用了不存在的列：${fromColumn}`);
    const toModel = typeof r.toModel === "string" ? r.toModel : "";
    if (!sanitizeIdentifier(toModel) || toModel.startsWith("modu_")) errors.push(`manyToMany.toModel 非法：${toModel}`);
    const toColumn = typeof r.toColumn === "string" ? r.toColumn : "";
    if (!sanitizeIdentifier(toColumn)) errors.push(`manyToMany.toColumn 非法：${toColumn}`);
  }

  return { ok: errors.length === 0, errors };
}

export function isModelSpec(value: unknown): value is ModelSpec {
  return validateModelSpec(value).ok;
}

/** 解析后的 N:M 目标（迁移/索引/内省共用；找不到目标/列时 target/type 缺省，由调用方报告） */
export interface ManyToManyTarget {
  model: ModelSpec;
  relation: ModelManyToMany;
  target: ModelSpec;
  fromType: ModelColumnType;
  toType: ModelColumnType;
}

/** 取模型列的 PG 族类型（含隐式 id；找不到返回 undefined） */
export function modelColumnTypeOf(model: ModelSpec, name: string): ModelColumnType | undefined {
  if (name === IMPLICIT_ID_COLUMN.name) return IMPLICIT_ID_COLUMN.type;
  return model.columns.find((column) => column.name === name)?.type;
}

/**
 * 把 N:M 声明解析成可执行目标。目标模型/列缺失的条目**不返回**——
 * 迁移/内省各自把它变成 warning，而不是静默生成一张错表。
 */
export function manyToManyTargets(models: ModelSpec[]): ManyToManyTarget[] {
  const byId = new Map(models.map((model) => [model.id, model]));
  const out: ManyToManyTarget[] = [];
  for (const model of models) {
    for (const relation of model.manyToMany ?? []) {
      const target = byId.get(relation.toModel);
      if (!target) continue;
      const fromType = modelColumnTypeOf(model, relation.fromColumn);
      const toType = modelColumnTypeOf(target, relation.toColumn);
      if (!fromType || !toType) continue;
      out.push({ model, relation, target, fromType, toType });
    }
  }
  return out;
}
