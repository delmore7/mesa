/**
 * OpenAPI 3.1 文档生成（纯函数：api.json + models → 文档）。
 *
 * 为什么放 core 而不是 server：`modu api openapi`（离线出文档）与 MCP 的 `api_openapi`
 * 要在**不启动服务**的情况下产出同一份文档；留在 server 里就只能再抄一份或拉起服务。
 *
 * 两条边界（2026-11-23，L172）：
 *  1. 文档读者是**对接方**：参数/字段说明只写业务语义（这个字段是什么、取什么值、
 *     这个动作做什么）。平台内部实现（查询语法、配置文件名、内部表名）不进文档。
 *  2. 平台写死的是**协议**（路径规则、分页参数、信封、鉴权头）；业务语义
 *     （标题 / 说明 / 字段含义 / 入参模型 / 分组）全部可由 api.json 声明；
 *     未声明时尽量从 models 的 label/note/enum/required 取。
 */
import type { ModelColumnType, ModelSpec } from "../models/types.ts";
import { normalizeFilters, type ApiFilterBinding, type ApiFilterOperator, type ApiSpec } from "./spec.ts";

/** 对外分页的硬边界（serve 与文档共用） */
export const API_MAX_LIMIT = 200;
export const API_DEFAULT_LIMIT = 50;
export const API_DEFAULT_BASE = "/v1";

/** 生成 OpenAPI 需要的输入（runtime 的 Map 形态不进来，保持纯数据） */
export interface OpenApiInput {
  spec: ApiSpec;
  models: readonly ModelSpec[];
  project?: { id?: string; title?: string };
}

type JsonSchema = Record<string, unknown>;

/** 算子 → 对接方看得懂的业务说法（文档不出现内部查询语法） */
const OPERATOR_TEXT: Record<ApiFilterOperator, string> = {
  eq: "等于",
  neq: "不等于",
  gt: "大于",
  gte: "大于等于",
  lt: "小于",
  lte: "小于等于",
  like: "包含",
  ilike: "包含（不区分大小写）",
  in: "属于（多个值用逗号分隔）",
};

const SYSTEM_TAG = "系统";

/** 生成的 OpenAPI 3.1（只描述暴露面；字段类型取自 models） */
export function buildOpenApi(input: OpenApiInput): unknown {
  const { spec, models } = input;
  const project = input.project ?? {};
  const base = spec.basePath ?? API_DEFAULT_BASE;

  const modelOf = (table: string): ModelSpec | undefined =>
    models.find((model) => `modu_app.${model.table}` === table);
  const columnOf = (model: ModelSpec | undefined, name: string) =>
    model?.columns.find((column) => column.name === name);
  const jsonTypeOf = (type: ModelColumnType): string => {
    switch (type) {
      case "integer":
        return "integer";
      case "number":
        return "number";
      // 金额/精确小数在接口里一律是字符串（与平台内部一致，避免双重精度误差）
      case "decimal":
      case "date":
      case "datetime":
      case "uuid":
      case "file":
      case "string":
      case "text":
        return "string";
      case "boolean":
        return "boolean";
      case "json":
        return "object";
      default:
        return "string";
    }
  };
  const columnSchema = (model: ModelSpec | undefined, name: string): JsonSchema => {
    const column = columnOf(model, name);
    if (!column) {
      // 隐式主键（models.json 不声明，引擎自动加列）
      return name === "id" ? { type: "string", format: "uuid", title: "主键" } : { type: "string" };
    }
    const schema: JsonSchema = { type: jsonTypeOf(column.type) };
    if (column.type === "date") schema.format = "date";
    if (column.type === "datetime") schema.format = "date-time";
    if (column.type === "uuid") schema.format = "uuid";
    if (column.type === "decimal" && !column.note) schema.description = "十进制字符串（不丢精度）";
    if (column.enumValues?.length) schema.enum = column.enumValues;
    if (column.label) schema.title = column.label;
    if (column.note) schema.description = column.note;
    return schema;
  };
  /** 一行数据（响应）的 schema：字段白名单 + 模型里的 label/note/enum/required */
  const rowSchema = (model: ModelSpec | undefined, fields: readonly string[]): JsonSchema => {
    const names = fields.includes("*")
      ? ["id", ...(model?.columns ?? []).map((column) => column.name).filter((name) => name !== "id")]
      : [...fields];
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const name of new Set(names)) {
      properties[name] = columnSchema(model, name);
      if (columnOf(model, name)?.required === true || (name === "id" && !columnOf(model, name))) required.push(name);
    }
    const schema: JsonSchema = { type: "object", properties };
    if (required.length > 0) schema.required = required;
    return schema;
  };
  const filterParameter = (binding: ApiFilterBinding, model: ModelSpec | undefined): JsonSchema => {
    const label = columnOf(model, binding.field)?.label ?? binding.field;
    const parts = [`按「${label}」筛选：${OPERATOR_TEXT[binding.operator]}`];
    if (binding.description) parts.push(binding.description);
    // 兼容写法只提示形态，不解释内部查询语法
    if (binding.operator === "eq") parts.push("值也可写成 eq.值");
    return { name: binding.field, in: "query", schema: { type: "string" }, description: parts.join("；") };
  };
  const listParameters = (
    model: ModelSpec | undefined,
    filters: ApiSpec["resources"][number]["filters"],
    sorts: readonly string[] | undefined,
  ): JsonSchema[] => {
    const parameters: JsonSchema[] = [
      { name: "limit", in: "query", schema: { type: "integer", maximum: API_MAX_LIMIT, default: API_DEFAULT_LIMIT }, description: `每页条数（1–${API_MAX_LIMIT}，缺省 ${API_DEFAULT_LIMIT}）` },
      { name: "offset", in: "query", schema: { type: "integer", default: 0 }, description: "跳过条数（缺省 0）；与 page 同传时 page 优先，offset 被忽略" },
      { name: "page", in: "query", schema: { type: "integer", minimum: 1 }, description: `页码，从 1 开始（page=1 首页、page=2 第二页），按 offset = (page - 1) × limit 换算；与 offset 同传时以 page 为准` },
    ];
    if (sorts?.length) {
      parameters.push({ name: "sort", in: "query", schema: { type: "string" }, description: `排序：字段:asc|desc（可排序列：${sorts.join("、")}）` });
    }
    for (const binding of normalizeFilters(filters)) parameters.push(filterParameter(binding, model));
    return parameters;
  };

  /*
   * 统一响应信封：所有 JSON 接口都是 { code, message, data }（与 apiV1 门面同一份定义）。
   * /docs 与 /openapi.json 不套信封（HTML/规范文档直接消费），这里只描述 JSON 接口。
   */
  const envelope = (data: unknown): JsonSchema => ({
    type: "object",
    properties: {
      code: { type: "integer", example: 200 },
      message: { type: "string", example: "Success" },
      data,
    },
    required: ["code", "message", "data"],
  });
  /** 列表接口（信封内的 data）：items + 分页信息 */
  const page = (item: JsonSchema): JsonSchema => ({
    type: "object",
    properties: {
      items: { type: "array", items: item },
      total: { type: "integer" },
      limit: { type: "integer" },
      offset: { type: "integer", description: "本次实际生效的偏移（用 page 请求时是换算后的值）" },
      page: { type: "integer", description: "请求用了 page 时回显页码；用 offset 的请求不含此字段" },
    },
    required: ["items"],
  });
  const okResponse = (data: unknown): JsonSchema => ({
    description: "成功：data 为业务结果（统一信封 { code, message, data }）",
    content: { "application/json": { schema: envelope(data) } },
  });
  const errorResponse = (message: string): JsonSchema => ({
    description: `失败：data=null，message 以业务码开头（${message}）`,
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: { code: { type: "integer" }, message: { type: "string" }, data: { type: "null" } },
          required: ["code", "message", "data"],
        },
      },
    },
  });
  /** 所有需要 API Key 的接口共有的失败响应 */
  const commonErrors: Record<string, JsonSchema> = {
    401: errorResponse("UNAUTHENTICATED：缺少或无效的 API Key"),
    403: errorResponse("FORBIDDEN：当前调用方无权访问该资源/命令"),
    429: errorResponse("RATE_LIMITED：超出每分钟配额"),
  };
  const commandResult: JsonSchema = {
    type: "object",
    properties: {
      ok: { type: "boolean", description: "命令是否执行成功" },
      runId: { type: "string", description: "本次执行 id（可用于对账）" },
      durationMs: { type: "number", description: "执行耗时（毫秒）" },
      replay: { type: "boolean", description: "命中相同幂等键时为 true（返回首次结果）" },
      data: { type: "object", description: "命令产出（patches / events / derived）" },
      error: {
        type: "object",
        properties: { code: { type: "string" }, message: { type: "string" }, at: { type: "string" } },
        required: ["code", "message"],
      },
    },
    required: ["ok", "runId", "durationMs"],
  };
  /** operationId 只留字母/数字/下划线——生成 SDK 时短横线在很多语言里不是合法标识符 */
  const opId = (name: string): string => name.replace(/[^a-zA-Z0-9]+/g, "_");

  const paths: Record<string, unknown> = {};
  for (const resource of (spec.resources ?? [])) {
    const model = modelOf(resource.table);
    const row = rowSchema(model, resource.fields);
    const title = resource.title ?? model?.title ?? resource.name;
    const description = resource.note ?? model?.note;
    const resourceTag = resource.group ?? "resources";
    const idField = resource.idField ?? "id";
    const idLabel = columnOf(model, idField)?.label ?? (idField === "id" ? "主键" : idField);
    paths[`${base}/${resource.name}`] = {
      get: {
        operationId: `list_${opId(resource.name)}`,
        tags: [resourceTag],
        summary: `查询${title}列表`,
        ...(description ? { description } : {}),
        parameters: listParameters(model, resource.filters, resource.sorts),
        responses: {
          200: okResponse(page(row)),
          400: errorResponse("FILTER_INVALID / SORT_INVALID / PAGE_INVALID：过滤、排序或分页参数不合法"),
          ...commonErrors,
        },
      },
    };
    paths[`${base}/${resource.name}/{${idField}}`] = {
      get: {
        operationId: `get_${opId(resource.name)}`,
        tags: [resourceTag],
        summary: `查询单条${title}`,
        ...(description ? { description } : {}),
        parameters: [{ name: idField, in: "path", required: true, schema: columnSchema(model, idField), description: `${idLabel}（唯一标识）` }],
        responses: {
          200: okResponse(row),
          404: errorResponse("NOT_FOUND：记录不存在"),
          ...commonErrors,
        },
      },
    };
  }
  for (const bundle of (spec.bundles ?? [])) {
    const model = modelOf(bundle.table);
    const main = rowSchema(model, bundle.fields);
    const properties = { ...(main.properties as Record<string, JsonSchema>) };
    const required = [...((main.required as string[] | undefined) ?? [])];
    for (const relation of bundle.include) {
      const relRow = rowSchema(modelOf(relation.table), relation.fields);
      const relationDoc = relation.note ? { description: relation.note } : {};
      properties[relation.name] = relation.many === true
        ? { type: "array", items: relRow, ...relationDoc }
        : { type: ["object", "null"], properties: relRow.properties, ...(relRow.required ? { required: relRow.required } : {}), ...relationDoc };
    }
    const row: JsonSchema = { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
    const title = bundle.title ?? model?.title ?? bundle.name;
    const description = bundle.note ?? model?.note;
    const bundleTag = bundle.group ?? "resources";
    const idField = bundle.idField ?? "id";
    const idLabel = columnOf(model, idField)?.label ?? (idField === "id" ? "主键" : idField);
    const relations = bundle.include.map((relation) => relation.name).join("、");
    paths[`${base}/${bundle.name}`] = {
      get: {
        operationId: `list_${opId(bundle.name)}`,
        tags: [bundleTag],
        summary: `查询${title}（含 ${relations}）`,
        ...(description ? { description } : {}),
        parameters: listParameters(model, bundle.filters, bundle.sorts),
        responses: {
          200: okResponse(page(row)),
          400: errorResponse("BUNDLE_TOO_MUCH / FILTER_INVALID / SORT_INVALID / PAGE_INVALID：聚合或查询参数不合法"),
          403: errorResponse("BUNDLE_RELATION_FORBIDDEN / FORBIDDEN：关联实体无权限"),
          ...commonErrors,
        },
      },
    };
    paths[`${base}/${bundle.name}/{${idField}}`] = {
      get: {
        operationId: `get_${opId(bundle.name)}`,
        tags: [bundleTag],
        summary: `查询单条${title}（含 ${relations}）`,
        ...(description ? { description } : {}),
        parameters: [{ name: idField, in: "path", required: true, schema: columnSchema(model, idField), description: `${idLabel}（唯一标识）` }],
        responses: {
          200: okResponse(row),
          404: errorResponse("NOT_FOUND：记录不存在"),
          ...commonErrors,
        },
      },
    };
  }
  const commandOps = new Map<string, (NonNullable<ApiSpec["commands"]>)[number]>();
  for (const command of spec.commands ?? []) commandOps.set(command.name ?? command.id.replace(/\./g, "-"), command);
  for (const [name, command] of commandOps) {
    paths[`${base}/commands/${name}`] = {
      post: {
        operationId: `cmd_${opId(name)}`,
        tags: [command.group ?? "commands"],
        summary: command.title ? `执行${command.title}` : `执行命令 ${command.id}`,
        ...(command.note ? { description: command.note } : {}),
        requestBody: {
          required: true,
          description: "业务入参（JSON 对象；也接受 {\"input\": {…}} 包装）。需要重试去重时带 Idempotency-Key 请求头。",
          content: { "application/json": { schema: command.input ?? { type: "object" } } },
        },
        responses: {
          200: okResponse(commandResult),
          404: errorResponse("COMMAND_NOT_EXPOSED：命令未对外暴露"),
          409: errorResponse("业务拒绝（规则/状态机/权限）"),
          ...commonErrors,
        },
      },
    };
  }

  /*
   * 平台固定接口也进文档：对接方先探活拿版本、再拉资源清单做发现，
   * 这两个端点以前只能靠口头约定。探活不需要 API Key。
   */
  paths[`${base}/health`] = {
    get: {
      operationId: "health",
      tags: [SYSTEM_TAG],
      summary: "探活",
      description: "确认服务地址、版本与本项目暴露面；不需要 API Key。",
      security: [],
      responses: {
        200: okResponse({
          type: "object",
          properties: {
            ok: { type: "boolean" },
            project: { type: ["string", "null"] },
            title: { type: ["string", "null"] },
            basePath: { type: "string" },
            resources: { type: "array", items: { type: "string" } },
            commands: { type: "array", items: { type: "string" } },
            version: { type: "string" },
          },
          required: ["ok", "basePath", "version"],
        }),
      },
    },
  };
  paths[`${base}/resources`] = {
    get: {
      operationId: "list_exposed_resources",
      tags: [SYSTEM_TAG],
      summary: "列出当前调用方可访问的资源与字段",
      description: "发现用：返回资源/聚合/命令的可访问面与过滤绑定，对接方可据此决定查询参数。",
      responses: {
        200: okResponse({
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  kind: { type: "string", enum: ["resource", "bundle"] },
                  read: { type: "boolean" },
                  fields: { type: "array", items: { type: "string" } },
                  filters: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { field: { type: "string" }, operator: { type: "string" }, description: { type: "string" } },
                      required: ["field", "operator"],
                    },
                  },
                  sorts: { type: "array", items: { type: "string" } },
                  include: { type: "array", items: { type: "object" } },
                },
                required: ["name", "kind"],
              },
            },
          },
          required: ["items"],
        }),
        ...commonErrors,
      },
    },
  };

  /*
   * 根 tags 决定 Swagger UI 的分组标题与顺序：按声明顺序收集
   * （resources → bundles → commands），同名合并；系统固定接口放最后。
   */
  const tagNames = [...new Set([
    ...(spec.resources ?? []).map((item) => item.group ?? "resources"),
    ...(spec.bundles ?? []).map((item) => item.group ?? "resources"),
    ...(spec.commands ?? []).map((item) => item.group ?? "commands"),
    SYSTEM_TAG,
  ])];
  const info: JsonSchema = {
    title: spec.info?.title ?? `${project.title ?? project.id ?? "modu"} API`,
    version: spec.info?.version ?? "1.0.0",
  };
  const infoDescription = spec.info?.description;
  if (infoDescription) info.description = infoDescription;

  return {
    openapi: "3.1.0",
    info,
    tags: tagNames.map((name) => ({ name, ...(spec.groups?.[name] ? { description: spec.groups[name] } : {}) })),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "项目签发的 API Key，放在 Authorization: Bearer <key>" },
      },
    },
    security: [{ bearer: [] }],
  };
}
