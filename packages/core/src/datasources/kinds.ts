/**
 * 数据源 **kind 注册表**：一种 kind = 一个 refine DataProvider 集成方式 + 一份配置表单描述。
 *
 * 这是"配置界面可以添加这些数据源"的扩展点：
 *  - `fields` 描述该 kind 需要哪些配置项 → 界面**按描述动态渲染表单**（加 kind 不改界面代码）
 *  - `provider` 说明它用哪个 refine provider（及是否可直接换成官方包）
 *  - `introspectable` / `manualResources` 决定能否自动读结构、还是手工声明资源
 *
 * 纯数据、可在 Node 里加载（CLI/文档生成同样能读）。
 */
import type { DataSourceKind } from "./types.ts";

export type KindFieldType = "text" | "tags" | "switch" | "list" | "select";

export interface KindField {
  /** 对应 DataSourceDescriptor 的字段名 */
  name:
    | "baseUrl"
    | "schemas"
    | "resources"
    | "useAppProxy"
    | "probeResource"
    | "apiKeyRef"
    | "responseShape"
    | "paginationStyle"
    | "pathPrefix"
    | "authFlow"
    | "tokenEndpoint"
    | "authHeaderName"
    | "authScheme"
    | "files";
  label: string;
  type: KindFieldType;
  required?: boolean;
  placeholder?: string;
  help?: string;
  /** type=select 时的选项 */
  options?: Array<{ label: string; value: string }>;
}

export interface ProviderKindMeta {
  kind: DataSourceKind;
  label: string;
  /** refine provider 来源（展示 + 文档用） */
  provider: string;
  description: string;
  fields: KindField[];
  /** 能否自动 introspection（HTTP 层读到表/列） */
  introspectable: boolean;
  /** 需要手工声明资源名（REST 这类没有 OpenAPI 的接口） */
  manualResources: boolean;
}

export const PROVIDER_KINDS: ProviderKindMeta[] = [
  {
    kind: "postgrest",
    label: "PostgREST",
    provider: "@refinedev/supabase（supabase-js → PostgREST）",
    description:
      "通过 supabase provider 接 PostgREST。支持自动读结构（OpenAPI introspection），因此能生成低码页面。",
    introspectable: true,
    manualResources: false,
    fields: [
      {
        name: "baseUrl",
        label: "PostgREST 根地址",
        type: "text",
        required: true,
        placeholder: "https://host/pgrest",
        help: "填 PostgREST 的根路径（不是 /rest/v1）",
      },
      {
        name: "schemas",
        label: "db-schemas（数据面）",
        type: "tags",
        placeholder: "public, ia_csc",
        help: "每个 schema 会成为一组资源；留空用默认 schema",
      },
      {
        name: "useAppProxy",
        label: "走应用内置反代（推荐）",
        type: "switch",
        help: "同源请求，规避浏览器直连需要的 CORS（Range/Range-Unit）",
      },
      {
        name: "apiKeyRef",
        label: "JWT token 引用（环境变量名）",
        type: "text",
        placeholder: "MODU_PG_TOKEN",
        help: "只存引用：运行时读 window.__MODU_ENV__[名]，构建期读 import.meta.env[名]；留空 = 匿名访问。token 应为只读、最小权限、可轮换",
      },
    ],
  },
  {
    kind: "rest",
    label: "REST API",
    provider: "@refinedev/simple-rest 约定（内置只读实现，可一行换成官方包）",
    description:
      "接入普通 REST 接口：GET {baseUrl}/{resource}、GET {baseUrl}/{resource}/{id}。没有 OpenAPI，因此**手工声明资源名**。",
    introspectable: false,
    manualResources: true,
    fields: [
      {
        name: "baseUrl",
        label: "接口根地址",
        type: "text",
        required: true,
        placeholder: "https://api.example.com/v1",
        help: "资源会拼在其后：{baseUrl}/{resource}",
      },
      {
        name: "resources",
        label: "资源列表",
        type: "list",
        placeholder: "posts, users, comments",
        help: "手工声明的资源名（每行/逗号分隔）；会出现在侧边栏与结构浏览器里",
      },
      {
        name: "probeResource",
        label: "连接测试用资源",
        type: "text",
        placeholder: "posts",
        help: "测试连接时会 GET 这个资源（pageSize=1）",
      },
      {
        name: "responseShape",
        label: "响应形态",
        type: "select",
        options: [
          { label: "simple-rest：{ data, total } 或裸数组", value: "simple-rest" },
          { label: "DRF：{ count, next, previous, results }", value: "drf" },
          { label: "FastAPI：{ items, total }", value: "fastapi" },
          { label: "裸数组：[ ... ]（total 取 x-total-count）", value: "array" },
        ],
        help: "决定怎么从响应里取数据行与总数",
      },
      {
        name: "paginationStyle",
        label: "分页参数风格",
        type: "select",
        options: [
          { label: "current / pageSize（simple-rest 默认）", value: "page-pageSize" },
          { label: "page / page_size（DRF 默认）", value: "page-size" },
          { label: "skip / limit（FastAPI/常见）", value: "skip-limit" },
        ],
        help: "发查询时使用的分页参数名",
      },
      {
        name: "pathPrefix",
        label: "路径前缀",
        type: "text",
        placeholder: "v1",
        help: "拼在资源前：{baseUrl}/{前缀}/{资源}；留空则直接 {baseUrl}/{资源}",
      },
      {
        name: "authFlow",
        label: "认证方式",
        type: "select",
        options: [
          { label: "匿名（不带凭据）", value: "none" },
          { label: "环境变量里的静态 token", value: "env" },
          { label: "向授权端点申请/刷新 token", value: "tokenEndpoint" },
        ],
        help: "tokenEndpoint 是唯一允许的非 GET 请求，且只用于认证（见 AGENTS.md）",
      },
      {
        name: "apiKeyRef",
        label: "凭据引用（环境变量名）",
        type: "text",
        placeholder: "MODU_CRM_TOKEN",
        help: "认证方式=静态 token 时用；只存引用名，值由 window.__MODU_ENV__[名] 运行时注入。禁止写明文",
      },
      {
        name: "tokenEndpoint",
        label: "授权端点（同源，推荐代理）",
        type: "text",
        placeholder: "/modu/token",
        help: "认证方式=授权端点时用；默认要求同源（appid/secret 由后端代理持有，前端不碰）",
      },
      {
        name: "authHeaderName",
        label: "凭据请求头名",
        type: "text",
        placeholder: "Authorization",
        help: "默认 Authorization；OA 这类网关常用 token",
      },
      {
        name: "authScheme",
        label: "凭据前缀",
        type: "text",
        placeholder: "Bearer ",
        help: '默认 "Bearer "（含尾空格）；留空表示直接放 token 值',
      },
    ],
  },
  {
    kind: "pglite",
    label: "项目自有库（PGlite）",
    provider: "内核 PGlite 适配（浏览器内执行，不出网）",
    description:
      "项目自带的关系库（铁律 2 v2.5：modu 自有存储，可写）。表结构由「项目模型」声明并迁移生成（modu_app schema），业务数据随项目走。",
    introspectable: true,
    manualResources: false,
    fields: [],
  },
  {
    kind: "jsondir",
    label: "本地 JSON 文件（只读）",
    provider: "内核内存实现（文件读取按端解析：studio FSA / hub 数据端点 / 发布静态）",
    description:
      "直连项目目录里的 JSON 数据文件（如 reports/dashboard_trend.json，由外部脚本生成）。一个文件 = 一个资源；恒只读（铁律 2）；文件清单是显式白名单。",
    introspectable: true,
    manualResources: false,
    fields: [
      {
        name: "files",
        label: "JSON 文件清单（项目内相对路径）",
        type: "list",
        required: true,
        placeholder: "reports/dashboard_trend.json, reports/dashboard_summary.json",
        help: "每行一个文件（相对项目根）；一个文件一个资源，资源 id = <数据源id>:<文件名去扩展>。hub/发布模式下这些文件经只读白名单端点分发",
      },
    ],
  },
  {
    kind: "mock",
    label: "内置 Mock",
    provider: "内核内存实现（不联网）",
    description: "离线样例数据（demo.orders / demo.customers / demo.tickets），用于无后端时搭页面与自动化验证。",
    introspectable: true,
    manualResources: false,
    fields: [],
  },
];

export function getProviderKind(kind: string): ProviderKindMeta | undefined {
  return PROVIDER_KINDS.find((item) => item.kind === kind);
}
