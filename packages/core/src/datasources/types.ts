/**
 * 数据源描述符（多数据源的**配置模型**）。
 *
 * 铁律 1：数据源定义属于 modu 配置 → 存本地数据库；凭据只存**引用**（authRef），不存明文、更不写进数据源。
 *
 * 资源命名（`parseResourceId`）：
 *   默认数据源：`schema.table`          （向后兼容：历史配置/链接不用改）
 *   非默认数据源：`<dsId>:schema.table`
 */
/** pglite = 项目自有库（铁律 2 v2.5：modu 自有存储，可写；见 project-model-and-programmability.md） */
export type DataSourceKind = "postgrest" | "rest" | "mock" | "proxy" | "pglite" | "jsondir";

/**
 * REST 接口的响应形态：
 *  - simple-rest：`{ data: [...], total: n }` 或裸数组（total 取 x-total-count）
 *  - drf：Django REST Framework 默认分页 `{ count, next, previous, results }`
 *  - fastapi：常见 `{ items: [...], total|count: n }`
 *  - array：直接是数组（total = 本页行数）
 */
export type RestResponseShape = "simple-rest" | "drf" | "fastapi" | "array";

/** REST 分页参数风格 */
export type RestPaginationStyle = "page-pageSize" | "page-size" | "skip-limit";

export interface DataSourceDescriptor {
  /** 稳定 id，同时作为 refine 的 dataProviderName 与资源命名前缀 */
  id: string;
  kind: DataSourceKind;
  label: string;
  /** postgrest: PostgREST 根地址；mock: 忽略 */
  baseUrl: string;
  /** postgrest: 需要 introspection 的 db-schemas */
  schemas: string[];
  /** rest: 手工声明的资源名（没有 OpenAPI 可读） */
  resources?: string[];
  /** rest: 连接测试时 GET 的资源名 */
  probeResource?: string;
  /** rest: 响应形态（决定怎么取 data 与 total） */
  responseShape?: RestResponseShape;
  /** rest: 分页参数风格 */
  paginationStyle?: RestPaginationStyle;
  /** rest: 资源路径前缀（如 "v1" → /v1/posts） */
  pathPrefix?: string;
  /** jsondir: 项目内 JSON 文件清单（相对路径白名单；一个文件 = 一个资源，datasources.md §3.5） */
  files?: string[];
  /** rest: 凭据引用（环境变量名），运行时读取为 Authorization: Bearer */
  apiKeyRef?: string;
  /**
   * 认证方式：
   *  - none（默认）：匿名
   *  - env：从凭据引用读取静态 token
   *  - tokenEndpoint：向**显式配置的授权端点**申请/刷新 token（唯一允许的非 GET 例外，见 AGENTS.md）
   */
  authFlow?: "none" | "env" | "tokenEndpoint";
  /** 授权端点（默认要求同源；同源后端代理持有 appid/secret，前端不碰） */
  tokenEndpoint?: string;
  tokenMethod?: "GET" | "POST";
  /** POST 时的请求体（JSON 字符串） */
  tokenBody?: string;
  /** 授权端点的额外请求头；值支持 ${ENV_NAME} 引用（不落明文） */
  tokenHeaders?: Record<string, string>;
  /** 响应里 token 的字段名（默认 token） */
  tokenField?: string;
  /** 兜底时效（秒，响应里没有 expires_in 时用） */
  tokenTtlSeconds?: number;
  /** 显式允许跨域授权端点（默认禁止，避免凭据外泄） */
  allowCrossOriginAuth?: boolean;
  /** 业务请求头名（默认 Authorization） */
  authHeaderName?: string;
  /** 业务请求头前缀（默认 "Bearer "；传空串表示直接用 token） */
  authScheme?: string;
  /**
   * 数据源级只读。注意：**只读是铁律**，这里的开关只能收紧不能放开 ——
   * 非只读值也会被平台统一的只读拦截兜住（见 AGENTS.md）。
   */
  readOnly: boolean;
  enabled: boolean;
  isDefault?: boolean;
  description?: string;
  /** 凭据引用（如 "vault:crm-token"），禁止写明文 */
  authRef?: string;
  /**
   * 对哪些应用开放（省略 = 所有应用）。
   * 范围判断规则：带数据源前缀的资源，先看这里；有 schema 的还要再过应用 manifest 的 schema 正则。
   */
  exposeToApps?: string[];
  /**
   * 是否走应用内置的 `/rest/v1` 反代（默认 true）。
   * 推荐开启：同源请求，规避浏览器直连需要的 CORS（Range/Range-Unit 放行）。
   */
  useAppProxy?: boolean;
}

export interface RegistryFactories {
  /** 由 adapter 层提供：为某个数据源构造 refine DataProvider */
  buildProvider: (descriptor: DataSourceDescriptor) => import("@refinedev/core").DataProvider;
  /** 由 adapter 层提供：读取该数据源的表结构 */
  introspect: (descriptor: DataSourceDescriptor) => Promise<import("../postgrest/types.ts").SchemaMeta[]>;
}

export interface ParsedResourceId {
  dataSourceId: string;
  schema: string;
  table: string;
}

/** 资源 id 是否带数据源前缀 */
export function hasDataSourcePrefix(resourceId: string): boolean {
  const index = resourceId.indexOf(":");
  return index > 0;
}
