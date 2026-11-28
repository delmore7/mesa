/**
 * 数据源定义的操作校验（studio-scope.md §8.2：studio 数据源页与 MCP `datasource_upsert` 共用）。
 *
 * 纯函数：不读 store、不碰网络。两条铁律在这里落成机器检查：
 *  - 铁律 1：数据源定义属于 modu 配置 → 只落自有存储（调用方负责写到 `.modu/datasources.json`）；
 *  - 凭据纪律（AGENTS.md §8）：凭据只存**引用名**（环境变量 / vault 引用），明文一律拒收。
 *
 * 运行时写动作白名单（铁律 2 v2.5，v2.11 ① 追认 proxy，`WRITABLE_DATA_SOURCE_KINDS`）：
 *  - mock：内存样例，零网络；
 *  - pglite：项目自有库（modu 自有存储，不出网，业务表只在 modu_app schema、经模型 DSL 迁移生成）；
 *  - proxy：经 serve 数据代理读写服务端项目库（写全部过服务端写网关，见下条注释）；
 * 其余（接入数据源）kind 一律强制 `readOnly: true`
 * —— 与 studio 数据源页的行为一致（只读只能收紧，不能放开）。
 */
import type { DataSourceDescriptor, DataSourceKind } from "./types.ts";

/**
 * 运行时写动作的 kind 白名单（铁律 2 v2.3/v2.5）。单一事实源：两端宿主共用 datasources/writeGate.ts
 *
 * `proxy` 为何在内：它**不直连任何外部库**，请求只打到本平台的 `/api/data/:ds/:resource`。
 * 服务端侧还有第二道门（`DataProxy.write`：数据源 writable 白名单 → 权限码 → ACL →
 * 字段策略 → 审计），浏览器这层的门禁只负责「别把写请求发给外网」。把业务数据放在服务端
 * 项目库（页面经 proxy 读写）是 v2.5 之后的目标形态，因此 proxy 与 pglite 同属「自有存储通道」。
 */
export const WRITABLE_DATA_SOURCE_KINDS: ReadonlySet<DataSourceKind> = new Set<DataSourceKind>(["mock", "pglite", "proxy"]);

const KNOWN_KINDS: ReadonlySet<string> = new Set(["postgrest", "rest", "mock", "proxy", "pglite", "jsondir"]);

/** 内置默认源：不可被外部工具改写或删除（store.remove 对默认源同样拒绝） */
export const PROTECTED_DATA_SOURCE_IDS: ReadonlySet<string> = new Set(["pglite"]);

/** 凭据引用名：环境变量名或 `vault:` 风格引用；含空格/冒号后缀/疑似明文的一律拒收 */
const REF_PATTERN = /^(?:vault:)?[A-Za-z][A-Za-z0-9_-]*$/;

/** 允许进入描述符的字段（白名单外 = 拒收：既防 typo，也防夹带明文凭据字段） */
const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "id",
  "kind",
  "label",
  "baseUrl",
  "schemas",
  "resources",
  "probeResource",
  "responseShape",
  "paginationStyle",
  "pathPrefix",
  "apiKeyRef",
  "authFlow",
  "tokenEndpoint",
  "tokenMethod",
  "tokenBody",
  "tokenHeaders",
  "tokenField",
  "tokenTtlSeconds",
  "allowCrossOriginAuth",
  "authHeaderName",
  "authScheme",
  "readOnly",
  "enabled",
  "description",
  "authRef",
  "exposeToApps",
  "useAppProxy",
  // jsondir：项目内 JSON 文件清单（datasources.md §3.5；读取端只碰清单内文件）
  "files",
]);

const RESPONSE_SHAPES = new Set(["simple-rest", "drf", "fastapi", "array"]);
const PAGINATION_STYLES = new Set(["page-pageSize", "page-size", "skip-limit"]);
const AUTH_FLOWS = new Set(["none", "env", "tokenEndpoint"]);

export interface DescriptorValidation {
  ok: boolean;
  errors: string[];
  /** 校验通过后的规范化安全子集（直接可写回 datasources.json） */
  value?: Partial<DataSourceDescriptor> & Pick<DataSourceDescriptor, "id" | "kind" | "label" | "readOnly" | "enabled">;
  /** 收紧/规范化动作的说明（如「非 mock kind 已强制 readOnly」） */
  notices: string[];
}

function checkRef(value: unknown, field: string, errors: string[]): void {
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string" || !REF_PATTERN.test(value.trim())) {
    errors.push(`${field} 必须是凭据引用名（环境变量名或 vault: 前缀引用），禁止明文凭据`);
  }
}

/** 校验一个待写入的数据源描述符输入（MCP 工具与未来 UI 服务化入口共用） */
export function validateDescriptorInput(input: unknown): DescriptorValidation {
  const errors: string[] = [];
  const notices: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["descriptor 必须是对象"], notices };
  }
  const raw = input as Record<string, unknown>;

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      errors.push(`未知字段 "${key}"（描述符只接受白名单字段；凭据一律走 apiKeyRef/authRef 引用名）`);
    }
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) {
    errors.push("id 必须是小写字母开头的 kebab-case（≤40 字符）");
  } else if (PROTECTED_DATA_SOURCE_IDS.has(id)) {
    errors.push(`数据源 "${id}" 是内置默认源，不可通过工具改写（studio 数据源页同理）`);
  }

  const kind = typeof raw.kind === "string" ? raw.kind : "";
  if (!KNOWN_KINDS.has(kind)) {
    errors.push(`kind 必须是 ${[...KNOWN_KINDS].join(" / ")}（新增 kind 走 factories 注册，见铁律 9）`);
  }

  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label || label.length > 80) errors.push("label 必填（≤80 字符）");

  if ((kind === "postgrest" || kind === "rest") && typeof raw.baseUrl !== "string") {
    errors.push(`kind=${kind} 需要 baseUrl`);
  } else if (typeof raw.baseUrl === "string" && raw.baseUrl !== "") {
    try {
      const url = new URL(raw.baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") errors.push("baseUrl 必须是 http(s) 地址");
    } catch {
      errors.push("baseUrl 不是合法 URL");
    }
  }

  checkRef(raw.apiKeyRef, "apiKeyRef", errors);
  checkRef(raw.authRef, "authRef", errors);
  if (raw.authFlow !== undefined && !AUTH_FLOWS.has(String(raw.authFlow))) {
    errors.push("authFlow 必须是 none / env / tokenEndpoint");
  }
  if (raw.tokenMethod !== undefined && raw.tokenMethod !== "GET" && raw.tokenMethod !== "POST") {
    errors.push("tokenMethod 只允许 GET / POST");
  }

  for (const field of ["schemas", "resources", "exposeToApps"] as const) {
    if (raw[field] !== undefined && (!Array.isArray(raw[field]) || raw[field].some((item) => typeof item !== "string"))) {
      errors.push(`${field} 必须是字符串数组`);
    }
  }
  if (raw.responseShape !== undefined && !RESPONSE_SHAPES.has(String(raw.responseShape))) {
    errors.push(`responseShape 必须是 ${[...RESPONSE_SHAPES].join(" / ")}`);
  }
  if (raw.paginationStyle !== undefined && !PAGINATION_STYLES.has(String(raw.paginationStyle))) {
    errors.push(`paginationStyle 必须是 ${[...PAGINATION_STYLES].join(" / ")}`);
  }
  if (raw.description !== undefined && (typeof raw.description !== "string" || raw.description.length > 200)) {
    errors.push("description 必须是 ≤200 字符的字符串");
  }

  // jsondir：files 必须是「项目内相对 .json 路径」数组（白名单字符，拒绝穿越）
  if (kind === "jsondir") {
    const files = raw.files;
    if (!Array.isArray(files) || files.length === 0) {
      errors.push("kind=jsondir 需要非空 files 数组（项目内相对 .json 路径，一个文件一个资源）");
    } else {
      for (const file of files) {
        if (typeof file !== "string" || !/^[\w./-]+\.json$/.test(file) || file.includes("..")) {
          errors.push(`files 里的 "${String(file)}" 不是合法的项目内相对 .json 路径（禁 .. 与特殊字符）`);
        }
      }
    }
  }

  // 只读纪律：非 mock kind 强制 readOnly（与 studio 数据源页一致，只读只能收紧）
  const readOnlyInput = raw.readOnly;
  if (readOnlyInput !== undefined && typeof readOnlyInput !== "boolean") {
    errors.push("readOnly 必须是布尔值");
  }
  let readOnly = readOnlyInput !== false;
  if (kind && !WRITABLE_DATA_SOURCE_KINDS.has(kind as DataSourceKind)) {
    if (readOnlyInput === false) {
      notices.push(`kind=${kind} 不在运行时可写白名单（铁律 2），readOnly 已强制为 true`);
    }
    readOnly = true;
  }

  if (errors.length > 0) return { ok: false, errors, notices };

  const value = {
    id,
    kind: kind as DataSourceKind,
    label,
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : "",
    schemas: Array.isArray(raw.schemas) ? raw.schemas.map(String) : [],
    resources: Array.isArray(raw.resources) ? (raw.resources as string[]).map(String) : undefined,
    probeResource: typeof raw.probeResource === "string" ? raw.probeResource : undefined,
    responseShape: typeof raw.responseShape === "string" ? raw.responseShape : undefined,
    paginationStyle: typeof raw.paginationStyle === "string" ? raw.paginationStyle : undefined,
    pathPrefix: typeof raw.pathPrefix === "string" ? raw.pathPrefix.replace(/^\/+|\/+$/g, "") : undefined,
    files: kind === "jsondir" && Array.isArray(raw.files) ? (raw.files as string[]).map(String) : undefined,
    apiKeyRef: typeof raw.apiKeyRef === "string" ? raw.apiKeyRef.trim() : undefined,
    authFlow: typeof raw.authFlow === "string" ? raw.authFlow : undefined,
    tokenEndpoint: typeof raw.tokenEndpoint === "string" ? raw.tokenEndpoint : undefined,
    tokenMethod: raw.tokenMethod === "GET" || raw.tokenMethod === "POST" ? raw.tokenMethod : undefined,
    tokenField: typeof raw.tokenField === "string" ? raw.tokenField : undefined,
    authHeaderName: typeof raw.authHeaderName === "string" ? raw.authHeaderName : undefined,
    authScheme: typeof raw.authScheme === "string" ? raw.authScheme : undefined,
    description: typeof raw.description === "string" ? raw.description : undefined,
    authRef: typeof raw.authRef === "string" ? raw.authRef.trim() : undefined,
    useAppProxy: raw.useAppProxy !== false,
    readOnly,
    enabled: raw.enabled !== false,
  } as DescriptorValidation["value"];
  return { ok: true, errors: [], notices, value };
}
