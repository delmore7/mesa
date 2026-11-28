/**
 * `.modu/api.json`：对外 REST 接口的**形状声明**（不是权限声明）。
 *
 * 为什么单独一个文件而不是塞进 project.json：
 *   - `project.json` 管「我是谁、长什么样」（含壳与 UI），`api.json` 管「对外长什么样」；
 *     纯后端项目可以只有后者没有前者里的 UI 语义。
 *   - 接口形状要能独立评审/独立 diff：加一个对外资源是契约变更，不该混在主题/菜单改动里。
 *
 * 三条纪律（与正式方案 docs/requirements/public-rest-api.md 一致）：
 *   1. **默认全关**：没写进 expose 的资源/命令一律不可达。
 *   2. **字段白名单必填**：`fields: ["*"]` 是显式选择，不许省略——省略等于「不小心把成本价暴露出去」。
 *   3. **写默认关**：`read` 缺省 true、`write` 缺省 false；业务写只能走命令（事务/幂等/审计都在命令里）。
 *
 * 本文件零第三方依赖（server 的 modu check 直接 import）。
 */
import type { ModelSpec } from "../models/types.ts";

/** 主键列名（与 models/types.ts 的 IMPLICIT_ID_COLUMN 同源；这里取名字而不引值，避免把模型模块拉进 server 白名单闭包） */
const IMPLICIT_ID_COLUMN_NAME = "id";

/**
 * 对外过滤算子：**由 api.json 绑定**，调用方只传值。
 *
 * 与内部数据引擎（pgliteQuery / PostgREST）支持的算子对齐；`in` 的值用逗号分隔。
 */
export const API_FILTER_OPERATORS = ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "in"] as const;
export type ApiFilterOperator = (typeof API_FILTER_OPERATORS)[number];

/**
 * 一个对外过滤参数：`"status"`（等于）或 `{ "field": "sample_date", "operator": "gte" }`。
 *
 * 为什么算子放配置而不是让调用方写 `gte.x`：接口面收窄但明确——第三方只需要知道
 * 「可以按哪些字段查」。值里自带算子的旧写法仍保留为兼容路径。
 *
 * `description` 只进文档（OpenAPI 参数说明），用业务语言写；不参与过滤行为。
 */
export type ApiFilterSpec = string | { field: string; operator?: ApiFilterOperator; description?: string };

/** 归一化后的过滤绑定（运行期门面与 OpenAPI 生成共用） */
export interface ApiFilterBinding {
  field: string;
  operator: ApiFilterOperator;
  /** 文档补充说明（可空）；运行期不消费 */
  description?: string;
}

/** 字符串 = 等于；对象 = 显式算子（缺省等于）。形状非法的条目跳过（配置已由校验拒绝，这里只保证门面不崩） */
export function normalizeFilters(filters: readonly ApiFilterSpec[] | undefined): ApiFilterBinding[] {
  return (filters ?? []).flatMap((filter) => {
    if (typeof filter === "string") return [{ field: filter, operator: "eq" as const }];
    if (!filter || typeof filter !== "object" || typeof filter.field !== "string") return [];
    return [{
      field: filter.field,
      operator: filter.operator ?? "eq",
      ...(typeof filter.description === "string" && filter.description.trim() !== "" ? { description: filter.description } : {}),
    }];
  });
}

/**
 * 过滤声明校验：形状 / 算子合法 / 同列不重复；传了 models 时再校验列存在。
 * `columns` 缺省 = 纯形状校验（`modu check` 没拿到模型时也要能拦住非法算子）。
 */
function validateFilters(at: string, filters: unknown, columns: Set<string> | undefined, errors: string[]): void {
  if (filters === undefined) return;
  if (!Array.isArray(filters)) {
    errors.push(`${at}.filters 必须是数组（列名字符串或 { field, operator }）`);
    return;
  }
  const seen = new Set<string>();
  for (const [index, entry] of filters.entries()) {
    const spec = typeof entry === "string" ? { field: entry } : entry;
    if (!spec || typeof spec !== "object" || typeof (spec as { field?: unknown }).field !== "string") {
      errors.push(`${at}.filters[${index}] 必须是列名字符串或 { field, operator }`);
      continue;
    }
    const { field, operator, description } = spec as { field: string; operator?: unknown; description?: unknown };
    if (columns && !columns.has(field)) errors.push(`${at}.filters 引用了不存在的列：${field}`);
    if (operator !== undefined && !API_FILTER_OPERATORS.includes(operator as ApiFilterOperator)) {
      errors.push(`${at}.filters[${index}].operator 非法：${String(operator)}（支持 ${API_FILTER_OPERATORS.join("/")}）`);
    }
    if (description !== undefined && (typeof description !== "string" || description.trim() === "" || description.length > 200)) {
      errors.push(`${at}.filters[${index}].description 必须是 1–200 字符的字符串`);
    }
    if (seen.has(field)) errors.push(`${at}.filters 字段重复：${field}（同一参数不能绑两个算子）`);
    seen.add(field);
  }
}

const GROUP_MAX = 40;

/** 文档分组名：可空；给了就必须是非空字符串、≤40 字符（tag 会进 OpenAPI，不给脏值） */
function validateGroup(at: string, group: unknown, errors: string[]): void {
  if (group === undefined) return;
  if (typeof group !== "string" || group.trim() === "") {
    errors.push(`${at}.group 必须是非空字符串`);
    return;
  }
  if (group.length > GROUP_MAX) errors.push(`${at}.group 最长 ${GROUP_MAX} 个字符（现在是 ${group.length}）`);
}

/** 平台占用的路径名：资源/聚合不能叫这些名字，否则会被前面的固定路由吃掉（文档与运行期都错） */
const RESERVED_PATH_NAMES = ["health", "resources", "commands", "docs", "openapi"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 文档文本校验：title 短、note 长；两者都是给对接方看的业务语言 */
function validateDocText(at: string, value: unknown, field: "title" | "note", errors: string[], key: string = field): void {
  if (value === undefined) return;
  const max = field === "title" ? 60 : 2000;
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${at}.${key} 必须是非空字符串`);
    return;
  }
  if (value.length > max) errors.push(`${at}.${key} 最长 ${max} 个字符（现在是 ${value.length}）`);
}

/**
 * 命令请求体模型校验：只收 JSON Schema 的**对象**形态。
 *
 * 只校验会被生成器直接消费的骨架（type/properties/required），不重造一个 JSON Schema
 * 校验器——文档 schema 写错不会让运行期拒绝请求，运行期校验仍在命令/规则里。
 */
function validateCommandInput(at: string, input: unknown, errors: string[]): void {
  if (input === undefined) return;
  if (!isPlainObject(input)) {
    errors.push(`${at}.input 必须是 JSON Schema 对象（如 { type: "object", properties: {…} }）`);
    return;
  }
  if (input.type !== undefined && input.type !== "object") {
    errors.push(`${at}.input.type 只能是 object（请求体固定是对象）`);
  }
  if (input.properties !== undefined && !isPlainObject(input.properties)) {
    errors.push(`${at}.input.properties 必须是对象（字段名 → JSON Schema）`);
    return;
  }
  if (input.required !== undefined) {
    if (!Array.isArray(input.required) || input.required.some((name) => typeof name !== "string" || name.trim() === "")) {
      errors.push(`${at}.input.required 必须是字段名数组`);
    } else if (isPlainObject(input.properties)) {
      for (const name of input.required) {
        if (!(name in input.properties)) errors.push(`${at}.input.required 引用了不存在的字段：${name}`);
      }
    }
  }
}

/** 对外资源声明：逻辑名 → 真表 + 白名单字段 */
export interface ApiResourceSpec {
  /** 对外路径名（`/v1/<name>`），小写字母/数字/连字符 */
  name: string;
  /** 业务名称（进文档 summary，如「人员」；缺省用模型 title，再缺省用 name） */
  title?: string;
  /** 文档分组（`/docs` 的 tag）；缺省 "resources" */
  group?: string;
  /** 内部真表，`modu_app.<table>`（必须是 models.json 声明过的表） */
  table: string;
  /** 数据源 id（缺省 = 项目数据源里 isDefault 的那个；纯后端项目通常只有 pglite） */
  dataSource?: string;
  /** 主键列（缺省 id） */
  idField?: string;
  /** 允许读（缺省 true） */
  read?: boolean;
  /** 允许直接写（缺省 false；业务写请走命令） */
  write?: boolean;
  /** 对外字段白名单（必填；`["*"]` = 全字段，显式写出来才算同意） */
  fields: string[];
  /** 允许过滤的列（缺省 = 空：不许过滤，避免全表扫）；字符串 = 等于，对象可绑定算子 */
  filters?: ApiFilterSpec[];
  /** 允许排序的列（缺省 = 空） */
  sorts?: string[];
  note?: string;
}

/**
 * 聚合发布（bundle）：一个主实体 + 若干从实体打包成一个对外资源。
 *
 * 典型：`orders` = 订单头 + 明细（一对多）+ 物流（一对一/取最新）。
 *
 * 为什么不复用平台 embed：现有 embed 只支持「主表有外键」（多对一）与多对多，
 * **不支持一对多**（明细表里有 order_id，订单头没有指向明细的列）。与其为对外接口
 * 去改数据层，不如在 API 层用「主查一次 + 每个关系用 `in(...)` 查一次」组合——
 * 请求数固定为 1+K，不是 N+1，也不需要新的 SQL 语义。
 */
export interface ApiBundleRelation {
  /** 对外字段名（嵌进主行里）：如 items / logistics */
  name: string;
  /** 从表（`modu_app.<table>`） */
  table: string;
  /** 连接条件：**从表列 → 主表列**，如 `{ "order_id": "id" }`（暂只支持单列） */
  on: Record<string, string>;
  /** 对外字段白名单（必填；`"*"` = 全字段） */
  fields: string[];
  /** true = 一对多（数组）；false/缺省 = 一对一（取第一条，无则 null） */
  many?: boolean;
  /** 从表排序（一对一取第一条时必填；多对多用于稳定输出） */
  orderBy?: Array<{ field: string; order: "asc" | "desc" }>;
  /** 每个主行最多带回多少从行（缺省 100；超了报错而不是截断） */
  limitPerParent?: number;
  /** 文档说明（进 OpenAPI 嵌套字段描述） */
  note?: string;
}

export interface ApiBundleSpec {
  /** 对外路径名（`{base}/<name>`） */
  name: string;
  /** 业务名称（进文档 summary；缺省用模型 title，再缺省用 name） */
  title?: string;
  /** 文档分组（`/docs` 的 tag）；缺省 "resources" */
  group?: string;
  /** 主表（`modu_app.<table>`） */
  table: string;
  idField?: string;
  dataSource?: string;
  /** 主表字段白名单（必填） */
  fields: string[];
  /** 允许过滤的列与算子绑定（同 resources） */
  filters?: ApiFilterSpec[];
  sorts?: string[];
  /** 打包进来的从实体（上限 4，与平台 embed 的资源上限同一把尺） */
  include: ApiBundleRelation[];
  note?: string;
}

/** 对外命令声明 */
export interface ApiCommandSpec {
  /** 命令 id（必须是 commands.json 里的） */
  id: string;
  /** 对外路径名（`/v1/commands/<name>`），缺省 = 命令 id 把点换成连字符 */
  name?: string;
  /** 业务动作名（进文档 summary，如「建采样单」；缺省用命令 id） */
  title?: string;
  /** 文档分组（`/docs` 的 tag）；缺省 "commands"。写业务名可与资源共组 */
  group?: string;
  /**
   * 请求体模型（OpenAPI/JSON Schema 对象，可选）。
   *
   * 为什么让应用侧写：命令入参的类型只有业务知道（平台只能从 `$input.*` 猜字段名），
   * 不写时文档只能给出 `{ "type": "object" }`，对接方与 SDK 生成器都拿不到可用样例。
   * 这里声明的 schema**只进文档**，不参与运行期校验（运行期校验仍在命令/规则里）。
   */
  input?: Record<string, unknown>;
  note?: string;
}

/** 调用方（机器凭据） */
export interface ApiClientSpec {
  id: string;
  name?: string;
  /** 凭据值所在环境变量名（**只写引用名**，明文不许进文件） */
  keyRef: string;
  /** 绑定的 IAM 用户（角色/ACL/字段策略/数据范围都由它决定） */
  userId: string;
  enabled?: boolean;
  /** 每分钟请求上限；缺省不限（建议生产必填） */
  rateLimit?: { rpm: number };
  /** 额外收窄：只给这些资源与命令（缺省 = 项目暴露面的全部） */
  allowResources?: string[];
  allowCommands?: string[];
  note?: string;
}

/** 接口级文档信息（进 OpenAPI `info`；全部可选，缺省用项目标题/1.0.0） */
export interface ApiInfoSpec {
  title?: string;
  version?: string;
  description?: string;
}

export interface ApiSpec {
  version: 1;
  /** API 级文档：标题 / 版本 / 说明（对接方可见；配置文件自身的 note 不在此列） */
  info?: ApiInfoSpec;
  /** 分组说明：group 名 → 一句话业务说明（进 OpenAPI tags[].description） */
  groups?: Record<string, string>;
  /**
   * 对外 API 总开关（缺省 true）。
   * 关掉时保留声明（便于灰度/临时下线），但所有 /v1/* 返回 503 API_DISABLED。
   */
  enabled?: boolean;
  /**
   * 对外挂载点（缺省 /v1）。**与页面托管无关**：配了 `MODU_SERVE_DIST` 照样出页面，
   * 只是接口在另一个前缀上。
   */
  basePath?: string;
  resources: ApiResourceSpec[];
  /** 聚合发布：主实体 + 从实体打包成一个对外资源（订单+明细+物流） */
  bundles?: ApiBundleSpec[];
  commands?: ApiCommandSpec[];
  clients?: ApiClientSpec[];
}

export interface ApiValidation {
  errors: string[];
  warnings: string[];
}

const ID_RE = /^[a-z][a-z0-9-]*$/;
const TABLE_RE = /^modu_app\.[a-z_][a-z0-9_]*$/;
const ENV_REF_RE = /^[A-Z][A-Z0-9_]*$/;

/**
 * 校验 api.json。
 *
 * `models` 传项目模型（交叉校验表与列是否存在）；不传则跳过交叉校验（纯形状校验）。
 * 交叉校验是必须的：字段改名后 api.json 引用悬空，服务端会在第一次请求时 500——
 * 我们要求 `modu check` 就报出来（启动期拒绝比运行时 500 便宜得多）。
 */
export function validateApiSpec(raw: unknown, models: readonly ModelSpec[] = []): ApiValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: ["api.json 必须是对象"], warnings };
  }
  const spec = raw as Partial<ApiSpec>;
  if (spec.version !== 1) errors.push(`api.json.version 必须是 1（实际：${String(spec.version)}）`);

  if (spec.enabled !== undefined && typeof spec.enabled !== "boolean") {
    errors.push(`api.json.enabled 必须是布尔值（实际：${String(spec.enabled)}）`);
  }
  const basePath = spec.basePath ?? "/v1";
  if (typeof basePath !== "string" || !basePath.startsWith("/")) {
    errors.push(`basePath 必须是以 / 开头的路径（实际：${String(basePath)}）`);
  } else {
    // 内部协议前缀不可占用：/api 是壳与运维用的数据/命令/hook 面，占了会把壳打断
    const RESERVED = ["/api", "/__modu", "/.well-known", "/metrics", "/health", "/v1/health", "/openapi.json"];
    if (RESERVED.includes(basePath)) {
      errors.push(`basePath 不能占用内部前缀 ${basePath}（对外接口建议 /v1 或 /api/v1）`);
    }
    if (basePath.endsWith("/")) errors.push(`basePath 不能以 / 结尾：${basePath}`);
  }

  const tableIndex = new Map<string, ModelSpec>();
  for (const model of models) tableIndex.set(`modu_app.${model.table}`, model);

  // 文档级字段（可选）：进 OpenAPI 的 info / tags，都是给对接方看的业务语言。
  // 顶层 note 是配置说明（不导出），要写进文档请用 info.description。
  if (spec.info !== undefined) {
    if (!isPlainObject(spec.info)) {
      errors.push("api.json.info 必须是对象（title / version / description）");
    } else {
      validateDocText("api.json.info", spec.info.title, "title", errors);
      if (spec.info.version !== undefined && (typeof spec.info.version !== "string" || spec.info.version.trim() === "" || spec.info.version.length > 40)) {
        errors.push("api.json.info.version 必须是 1–40 字符的字符串（如 1.0.0）");
      }
      validateDocText("api.json.info", spec.info.description, "note", errors, "description");
    }
  }
  if (spec.groups !== undefined) {
    if (!isPlainObject(spec.groups)) {
      errors.push("api.json.groups 必须是对象（分组名 → 一句话业务说明）");
    } else {
      for (const [name, description] of Object.entries(spec.groups)) {
        if (name.trim() === "" || name.length > GROUP_MAX) errors.push(`api.json.groups 的分组名必须非空且 ≤${GROUP_MAX} 字符：${name}`);
        if (typeof description !== "string" || description.trim() === "" || description.length > 200) {
          errors.push(`api.json.groups["${name}"] 必须是 1–200 字符的字符串`);
        }
      }
    }
  }

  const resources = Array.isArray(spec.resources) ? spec.resources : [];
  if (resources.length === 0) warnings.push("resources 为空：这个项目对外不暴露任何数据（纯事件/命令项目可忽略）");
  const seenNames = new Set<string>();
  for (const [index, item] of resources.entries()) {
    const at = `resources[${index}]`;
    if (!item || typeof item !== "object") {
      errors.push(`${at} 必须是对象`);
      continue;
    }
    const name = typeof item.name === "string" ? item.name : "";
    if (!ID_RE.test(name)) errors.push(`${at}.name 必须是小写字母开头、字母/数字/连字符：${String(item.name)}`);
    if (RESERVED_PATH_NAMES.includes(name)) errors.push(`${at}.name 不能占用平台保留路径：${name}`);
    if (seenNames.has(name)) errors.push(`${at}.name 重复：${name}`);
    seenNames.add(name);

    const table = typeof item.table === "string" ? item.table : "";
    const model = models.length > 0 ? tableIndex.get(table) : undefined;
    // 主键 id 由模型引擎隐式加列（models.json 里不写），对外字段白名单也要能引用它
    const columns = model ? new Set([IMPLICIT_ID_COLUMN_NAME, ...model.columns.map((column) => column.name)]) : undefined;
    if (!TABLE_RE.test(table)) {
      errors.push(`${at}.table 必须是 modu_app.<table>（真表落点）：${String(item.table)}`);
    } else if (models.length > 0 && !model) {
      errors.push(`${at}.table 指向未声明的表：${table}（先在 models.json 声明）`);
    } else if (columns) {
      const fields = Array.isArray(item.fields) ? item.fields : [];
      if (fields.length === 0) {
        errors.push(`${at}.fields 必填：显式列白名单，或写 ["*"] 明确表示全字段`);
      }
      for (const field of fields.filter((value) => value !== "*")) {
        if (!columns.has(field)) errors.push(`${at}.fields 引用了不存在的列：${field}（表 ${table}）`);
      }
      if (fields.includes("*") && fields.length > 1) {
        warnings.push(`${at}.fields 同时写了 "*" 与具体列：以 "*" 为准`);
      }
      for (const sort of (item.sorts ?? [])) {
        if (!columns.has(sort)) errors.push(`${at}.sorts 引用了不存在的列：${sort}`);
      }
      const idField = item.idField ?? "id";
      if (!columns.has(idField)) errors.push(`${at}.idField 不在表里：${idField}`);
    }
    validateFilters(at, item.filters, columns, errors);
    validateGroup(at, item.group, errors);
    validateDocText(at, item.title, "title", errors);
    validateDocText(at, item.note, "note", errors);
    if (item.write === true) {
      warnings.push(`${at}.write=true：直接写表会绕过命令的事务/幂等/审计，除导入类场景外应走命令`);
    }
  }

  const BUNDLE_MAX_RELATIONS = 4;
  const bundles = Array.isArray(spec.bundles) ? spec.bundles : [];
  const seenBundles = new Set<string>();
  for (const [index, item] of bundles.entries()) {
    const at = `bundles[${index}]`;
    if (!item || typeof item !== "object") {
      errors.push(`${at} 必须是对象`);
      continue;
    }
    const name = typeof item.name === "string" ? item.name : "";
    if (!ID_RE.test(name)) errors.push(`${at}.name 必须是小写字母开头、字母/数字/连字符：${String(item.name)}`);
    if (RESERVED_PATH_NAMES.includes(name)) errors.push(`${at}.name 不能占用平台保留路径：${name}`);
    if (seenNames.has(name)) errors.push(`${at}.name 与 resources 重名：${name}（同一个路径只能有一种形态）`);
    if (seenBundles.has(name)) errors.push(`${at}.name 重复：${name}`);
    seenBundles.add(name);

    const table = typeof item.table === "string" ? item.table : "";
    const model = models.length > 0 ? tableIndex.get(table) : undefined;
    const columns = model ? new Set([IMPLICIT_ID_COLUMN_NAME, ...model.columns.map((column) => column.name)]) : undefined;
    if (!TABLE_RE.test(table)) {
      errors.push(`${at}.table 必须是 modu_app.<table>：${String(item.table)}`);
    } else if (models.length > 0 && !model) {
      errors.push(`${at}.table 指向未声明的表：${table}`);
    } else if (columns) {
      const fields = Array.isArray(item.fields) ? item.fields : [];
      if (fields.length === 0) errors.push(`${at}.fields 必填：显式列白名单，或 ["*"]`);
      for (const field of fields.filter((value) => value !== "*")) {
        if (!columns.has(field)) errors.push(`${at}.fields 引用了不存在的列：${field}`);
      }
      for (const sort of item.sorts ?? []) if (!columns.has(sort)) errors.push(`${at}.sorts 引用了不存在的列：${sort}`);
      const idField = item.idField ?? "id";
      if (!columns.has(idField)) errors.push(`${at}.idField 不在表里：${idField}`);

      const include = Array.isArray(item.include) ? item.include : [];
      if (include.length === 0) errors.push(`${at}.include 为空：聚合发布至少要带一个从实体`);
      if (include.length > BUNDLE_MAX_RELATIONS) errors.push(`${at}.include 最多 ${BUNDLE_MAX_RELATIONS} 个从实体（现在是 ${include.length}）`);
      const seenRelations = new Set<string>();
      for (const [relIndex, relation] of include.entries()) {
        const rat = `${at}.include[${relIndex}]`;
        if (!relation || typeof relation !== "object") {
          errors.push(`${rat} 必须是对象`);
          continue;
        }
        if (!ID_RE.test(relation.name ?? "")) errors.push(`${rat}.name 非法：${String(relation.name)}`);
        if (seenRelations.has(relation.name)) errors.push(`${rat}.name 重复：${relation.name}`);
        seenRelations.add(relation.name);
        if (relation.name === "id" || relation.name === (item.idField ?? "id")) errors.push(`${rat}.name 不能与主键同名`);
        const relTable = typeof relation.table === "string" ? relation.table : "";
        if (!TABLE_RE.test(relTable)) {
          errors.push(`${rat}.table 必须是 modu_app.<table>：${String(relation.table)}`);
          continue;
        }
        const relModel = tableIndex.get(relTable);
        if (!relModel) {
          errors.push(`${rat}.table 指向未声明的表：${relTable}`);
          continue;
        }
        const relColumns = new Set([IMPLICIT_ID_COLUMN_NAME, ...relModel.columns.map((column) => column.name)]);
        const onEntries = relation.on && typeof relation.on === "object" ? Object.entries(relation.on) : [];
        if (onEntries.length !== 1) {
          errors.push(`${rat}.on 目前只支持单列连接（形如 { "order_id": "id" }），实际：${onEntries.length} 列`);
        }
        for (const [childColumn, parentColumn] of onEntries) {
          if (!relColumns.has(childColumn)) errors.push(`${rat}.on 的从表列不存在：${childColumn}（表 ${relTable}）`);
          if (!columns.has(String(parentColumn))) errors.push(`${rat}.on 的主表列不存在：${String(parentColumn)}（表 ${table}）`);
        }
        const relFields = Array.isArray(relation.fields) ? relation.fields : [];
        if (relFields.length === 0) errors.push(`${rat}.fields 必填：显式列白名单，或 ["*"]`);
        for (const field of relFields.filter((value) => value !== "*")) {
          if (!relColumns.has(field)) errors.push(`${rat}.fields 引用了不存在的列：${field}（表 ${relTable}）`);
        }
        if (relation.many === false && !relation.orderBy?.length) {
          // 一对一取第一条：没有排序就是「随便哪条」，等于把不确定性交给数据库
          errors.push(`${rat}.orderBy 必填：一对一关系（many:false）必须约定取哪一条`);
        }
        for (const order of relation.orderBy ?? []) {
          if (!relColumns.has(order.field)) errors.push(`${rat}.orderBy 引用了不存在的列：${order.field}`);
        }
        if (relation.limitPerParent !== undefined) {
          const limit = relation.limitPerParent;
          if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0 || limit > 500) {
            errors.push(`${rat}.limitPerParent 必须是 1–500 的整数`);
          }
        }
        validateDocText(rat, relation.note, "note", errors);
      }
    }
    validateFilters(at, item.filters, columns, errors);
    validateGroup(at, item.group, errors);
    validateDocText(at, item.title, "title", errors);
    validateDocText(at, item.note, "note", errors);
  }

  const commands = Array.isArray(spec.commands) ? spec.commands : [];
  const seenCommands = new Set<string>();
  /** 命令对外名（allowCommands 允许写 id 或对外名，两种都认） */
  const commandNames = new Set<string>();
  for (const [index, item] of commands.entries()) {
    const at = `commands[${index}]`;
    if (!item || typeof item !== "object") {
      errors.push(`${at} 必须是对象`);
      continue;
    }
    if (typeof item.id !== "string" || item.id.trim() === "") {
      errors.push(`${at}.id 必填（commands.json 里的命令 id）`);
    } else if (seenCommands.has(item.id)) {
      errors.push(`${at}.id 重复：${item.id}`);
    } else {
      seenCommands.add(item.id);
      commandNames.add(item.name ?? item.id.replace(/\./g, "-"));
    }
    if (item.name !== undefined && !ID_RE.test(item.name)) {
      errors.push(`${at}.name 非法（小写字母/数字/连字符）：${item.name}`);
    }
    validateGroup(at, item.group, errors);
    validateDocText(at, item.title, "title", errors);
    validateDocText(at, item.note, "note", errors);
    validateCommandInput(at, item.input, errors);
  }

  const clients = Array.isArray(spec.clients) ? spec.clients : [];
  const seenClients = new Set<string>();
  for (const [index, item] of clients.entries()) {
    const at = `clients[${index}]`;
    if (!item || typeof item !== "object") {
      errors.push(`${at} 必须是对象`);
      continue;
    }
    if (!ID_RE.test(item.id ?? "")) errors.push(`${at}.id 非法：${String(item.id)}`);
    if (seenClients.has(item.id)) errors.push(`${at}.id 重复：${item.id}`);
    seenClients.add(item.id);
    if (!ENV_REF_RE.test(item.keyRef ?? "")) {
      errors.push(`${at}.keyRef 必须是环境变量名（大写字母/数字/下划线），实际：${String(item.keyRef)}`);
    }
    if (typeof item.userId === "string" && item.userId.trim() === "") errors.push(`${at}.userId 不能为空`);
    // 明文密钥的常见误写：直接给了 key/secret/token 字段
    for (const key of ["key", "secret", "token", "password"] as const) {
      if ((item as unknown as Record<string, unknown>)[key] !== undefined) {
        errors.push(`${at}.${key} 不许写在这里：只写 keyRef 引用名，值放环境变量`);
      }
    }
    for (const resource of item.allowResources ?? []) {
      if (!seenNames.has(resource)) errors.push(`${at}.allowResources 指向未暴露的资源：${resource}`);
    }
    for (const command of item.allowCommands ?? []) {
      if (!seenCommands.has(command) && !commandNames.has(command)) {
        errors.push(`${at}.allowCommands 指向未暴露的命令：${command}（写命令 id 或对外名）`);
      }
    }
    if (item.rateLimit !== undefined) {
      const rpm = item.rateLimit.rpm;
      if (typeof rpm !== "number" || !Number.isFinite(rpm) || rpm <= 0) {
        errors.push(`${at}.rateLimit.rpm 必须是正数`);
      }
    }
  }

  return { errors, warnings };
}
