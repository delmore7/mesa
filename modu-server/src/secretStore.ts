/**
 * 凭据后端抽象（S.secrets，P2 收口）：把「引用名 → 值」收敛成**一个可插拔后端**。
 *
 * 为什么需要：平台一直只支持 env 引用（`MODU_PG_TOKEN` 这类），而企业部署的凭据在
 * Vault / KMS / 云密钥服务里。矩阵 §4 的 S.secrets 边界原话是「无 Vault/KMS 集成，轮换靠运维」——
 * 本文件把「轮换」之外的那一半补上：**取值的适配层**（轮换仍归外部系统）。
 *
 * 三种后端（由 `MODU_SECRET_BACKEND` 选择，缺省 env = 现有行为零变化）：
 *
 *   | 配置 | 语义 |
 *   |---|---|
 *   | 未设置 / `env` | `env[ref]`；解析不到报 `凭据引用 <ref> 未在服务端环境解析`（与旧行为逐字一致） |
 *   | `file` | 文件后端：优先 `env[<ref>_FILE]` 指向的文件（平台既有 `<REF>_FILE` 约定，如 `MODU_LICENSE_PUBLIC_KEY_FILE`），否则读 `MODU_SECRET_FILE_DIR/<ref>`（缺省 `.secrets/`） |
 *   | `http:<baseUrl>` | Vault/KMS 兼容 HTTP：`GET <baseUrl>/v1/secret?name=<ref>`，`authorization: Bearer <MODU_SECRET_HTTP_TOKEN>`；200 JSON `{value}` |
 *
 * 安全纪律（每条都有门禁断言）：
 *   - 凭据**值绝不出现**在任何错误信息里（错误只含 ref 名/HTTP 状态/错误码）；
 *   - HTTP 后端 token 只从 env 读，不落配置、不进日志、不回显；
 *   - 错误信息不含后端的实际地址（不把内网端点写进返回给上层的 message）；
 *   - 空值不算凭据（否则会发出 `Authorization: Bearer ` 空头，得到一个难查的 401）。
 *
 * 缓存：`MODU_SECRET_CACHE_TTL_MS`（缺省 60s，0 = 不缓存）。**失败不缓存**——
 * 否则一次网络抖动会让「修好之后仍然取不到」持续一整个 TTL。
 *
 * 边界：这是**进程内**缓存（多实例各自持有）；轮换/撤销靠外部系统 + TTL 到期。
 * 不做加密落盘、不做长轮询、不引 SDK——Vault/KMS 的差异用 HTTP 适配层吃掉。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

export type SecretBackendKind = "env" | "file" | "http" | "invalid";

/** 结构化错误码（沿用平台风格：大写下划线；上层据此决定 401/500 还是「换个后端」） */
export type SecretErrorCode =
  | "SECRET_UNAVAILABLE"
  | "SECRET_UNAUTHORIZED"
  | "SECRET_TIMEOUT"
  | "SECRET_BACKEND_ERROR"
  | "SECRET_RESPONSE_INVALID"
  | "SECRET_BACKEND_INVALID";

export interface SecretError {
  code: SecretErrorCode;
  /** 可直接展示给调用方的说明：只含 ref 名、错误码、HTTP 状态，**绝不含凭据值/token/后端地址** */
  message: string;
  /** 出错的后端（env/file/http/invalid），排障用；不含地址 */
  backend: string;
}

export type SecretSource = "env" | "file" | "http" | "cache";

export type SecretResolution =
  | { ok: true; value: string; source: SecretSource }
  | { ok: false; error: SecretError };

export interface SecretStoreStats {
  backend: SecretBackendKind;
  /** 缓存命中次数（没有发生后端解析） */
  hits: number;
  /** 缓存未命中次数（尝试后端解析） */
  misses: number;
  /** 实际发生后端解析的次数（env 查表 / 读文件 / HTTP 请求） */
  fetches: number;
  /** 当前缓存条目数 */
  cached: number;
}

export interface SecretStore {
  /** 生效后端（`invalid` = `MODU_SECRET_BACKEND` 写错了，每次 resolve 都返回结构化错误） */
  readonly backend: SecretBackendKind;
  resolve(ref: string): Promise<SecretResolution>;
  /** 清空进程内缓存（轮换/测试用） */
  clearCache(): void;
  stats(): SecretStoreStats;
}

export interface SecretStoreOptions {
  /** 注入 fetch（测试用；缺省全局 fetch） */
  fetchImpl?: typeof fetch;
  /** 注入时钟（测试缓存 TTL 用；缺省 Date.now） */
  now?: () => number;
  /** 注入文件读取（测试用；缺省 readFileSync） */
  readFile?: (file: string) => string;
}

interface BackendConfig {
  kind: SecretBackendKind;
  /** file 后端：目录（`MODU_SECRET_FILE_DIR` 或 `file:<dir>` 或 `.secrets`） */
  fileDir: string;
  /** http 后端：baseUrl（已去掉结尾斜杠） */
  baseUrl: string;
  /** http 后端 bearer token（只来自 env） */
  token: string;
  timeoutMs: number;
  cacheTtlMs: number;
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_FILE_DIR = ".secrets";

/** 非负整数 env（空/非法 → 缺省；0 是合法值：http TTL 0 = 不缓存，timeout 0 不可用 → 缺省） */
function intEnv(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

/**
 * 解析 `MODU_SECRET_BACKEND`。
 *
 * 形如 `http:<baseUrl>`（任务口径）与直接写 `http://host:8200`（运维更常写的形态）都接受：
 *  - `http://…` / `https://…` → 整串当 baseUrl；
 *  - `http:` 后面跟一个完整 URL（如 `http:https://vault…`）→ 取冒号后的 URL。
 * 其余（`ftp:`、拼错、空段）→ `invalid`（**不抛错**：启动不该因为一个可选后端配置写错而失败，
 * 但每次取值都会明确报 `SECRET_BACKEND_INVALID`，日志/门禁都能看见）。
 */
function parseSecretBackend(env: NodeJS.ProcessEnv): BackendConfig {
  const raw = (env.MODU_SECRET_BACKEND ?? "").trim();
  const cacheTtlMs = intEnv(env.MODU_SECRET_CACHE_TTL_MS, DEFAULT_CACHE_TTL_MS, 0);
  const timeoutMs = intEnv(env.MODU_SECRET_HTTP_TIMEOUT_MS, DEFAULT_HTTP_TIMEOUT_MS, 1);
  const fileDir = (env.MODU_SECRET_FILE_DIR ?? "").trim() || DEFAULT_FILE_DIR;
  const base = { kind: "invalid" as SecretBackendKind, fileDir, baseUrl: "", token: "", timeoutMs, cacheTtlMs };

  if (raw === "" || raw.toLowerCase() === "env") return { ...base, kind: "env" };

  const lower = raw.toLowerCase();
  if (lower === "file" || lower.startsWith("file:")) {
    const explicit = raw.slice("file".length).replace(/^:/, "").trim();
    return { ...base, kind: "file", fileDir: explicit || fileDir };
  }
  const httpBase = parseHttpBase(raw);
  if (httpBase) {
    return {
      ...base,
      kind: "http",
      baseUrl: httpBase.replace(/\/+$/, ""),
      token: (env.MODU_SECRET_HTTP_TOKEN ?? "").trim(),
    };
  }
  return base;
}

/** `http:<baseUrl>` 与裸 URL 两种写法 → baseUrl；都不是就 null */
function parseHttpBase(raw: string): string | null {
  const lower = raw.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) return raw;
  if (lower.startsWith("http:")) {
    const rest = raw.slice("http:".length).trim();
    if (/^https?:\/\//i.test(rest)) return rest;
  }
  return null;
}

function fail(code: SecretErrorCode, message: string, backend: string): SecretResolution {
  return { ok: false, error: { code, message, backend } };
}

/** 文件后端的安全引用名：只允许 env 风格的标识符（**禁止路径穿越**） */
const FILE_REF_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;

/**
 * 建一个凭据存储。
 *
 * 每个调用方（每个应用 / 每个 runner）持有自己的实例：缓存按实例隔离，
 * 多应用进程里 A 应用的凭据不会被 B 应用命中（与「凭据从该应用自己的 env 解析」同一纪律）。
 */
export function createSecretStore(env: NodeJS.ProcessEnv = process.env, options: SecretStoreOptions = {}): SecretStore {
  const config = parseSecretBackend(env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const readFile = options.readFile ?? ((file: string) => readFileSync(file, "utf8"));

  const cache = new Map<string, { value: string; expiresAt: number }>();
  const counters = { hits: 0, misses: 0, fetches: 0 };

  const remember = (key: string, value: string): void => {
    if (config.cacheTtlMs <= 0) return;
    cache.set(key, { value, expiresAt: now() + config.cacheTtlMs });
  };

  const resolveEnv = async (ref: string): Promise<SecretResolution> => {
    const value = env[ref];
    if (typeof value !== "string" || value === "") {
      // 与旧行为逐字一致：集成 runner 的历史错误信息不因本次抽象而变
      return fail("SECRET_UNAVAILABLE", `凭据引用 ${ref} 未在服务端环境解析`, "env");
    }
    return { ok: true, value, source: "env" };
  };

  const resolveFile = async (ref: string): Promise<SecretResolution> => {
    if (!FILE_REF_PATTERN.test(ref)) {
      return fail("SECRET_BACKEND_INVALID", `凭据引用 ${ref} 不是合法的文件后端引用名`, "file");
    }
    const fromEnvFile = (env[`${ref}_FILE`] ?? "").trim();
    const file = fromEnvFile !== "" ? fromEnvFile : path.join(config.fileDir, ref);
    let raw: string;
    try {
      raw = readFile(file);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") return fail("SECRET_UNAVAILABLE", `凭据 ${ref} 的文件不存在（${ref}_FILE 或 MODU_SECRET_FILE_DIR）`, "file");
      return fail("SECRET_BACKEND_ERROR", `凭据 ${ref} 的文件读取失败`, "file");
    }
    // 文件约定：允许结尾换行（密钥文件最常见形态）；trim 后为空 = 没有可用值
    const value = raw.replace(/^\uFEFF/, "").trim();
    if (value === "") return fail("SECRET_UNAVAILABLE", `凭据 ${ref} 的文件为空`, "file");
    return { ok: true, value, source: "file" };
  };

  const resolveHttp = async (ref: string): Promise<SecretResolution> => {
    if (config.token === "") {
      // 不匿名访问凭据后端：宁可明确报「缺 token」，也不把请求发给一个可能不需要鉴权的端点
      return fail("SECRET_BACKEND_INVALID", `凭据后端 http 未配置 MODU_SECRET_HTTP_TOKEN（拒绝匿名访问，ref=${ref}）`, "http");
    }
    const url = `${config.baseUrl}/v1/secret?name=${encodeURIComponent(ref)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${config.token}` },
        signal: controller.signal,
      });
      // 先把 body 读掉（不然 keep-alive 连接会一直挂着）；内容只用 JSON 通道
      const text = await response.text().catch(() => "");
      if (response.status === 200) {
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          return fail("SECRET_RESPONSE_INVALID", `凭据后端返回非 JSON（ref=${ref}）`, "http");
        }
        const value = (payload as { value?: unknown } | null)?.value;
        if (typeof value !== "string" || value.trim() === "") {
          return fail("SECRET_RESPONSE_INVALID", `凭据后端返回的 value 不是非空字符串（ref=${ref}）`, "http");
        }
        return { ok: true, value, source: "http" };
      }
      if (response.status === 404) return fail("SECRET_UNAVAILABLE", `凭据 ${ref} 在凭据后端不存在（HTTP 404）`, "http");
      if (response.status === 401 || response.status === 403) {
        return fail("SECRET_UNAUTHORIZED", `凭据后端拒绝访问（ref=${ref}，HTTP ${response.status}；检查 MODU_SECRET_HTTP_TOKEN）`, "http");
      }
      return fail("SECRET_BACKEND_ERROR", `凭据后端返回 HTTP ${response.status}（ref=${ref}）`, "http");
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      if (aborted) return fail("SECRET_TIMEOUT", `凭据后端超时（>${config.timeoutMs}ms，ref=${ref}）`, "http");
      return fail("SECRET_BACKEND_ERROR", `凭据后端不可达（ref=${ref}）`, "http");
    } finally {
      clearTimeout(timer);
    }
  };

  const store: SecretStore = {
    backend: config.kind,
    async resolve(ref: string): Promise<SecretResolution> {
      const key = ref.trim();
      if (key === "") return fail("SECRET_UNAVAILABLE", "凭据引用名为空", config.kind);
      if (config.kind === "invalid") {
        return fail(
          "SECRET_BACKEND_INVALID",
          "MODU_SECRET_BACKEND 无法解析（只支持 env / file[:<dir>] / http:<baseUrl>）",
          "invalid",
        );
      }
      if (config.cacheTtlMs > 0) {
        const hit = cache.get(key);
        if (hit && hit.expiresAt > now()) {
          counters.hits += 1;
          return { ok: true, value: hit.value, source: "cache" };
        }
        if (hit) cache.delete(key); // 过期即删：TTL 语义是「最多用这么久」，不是「永不淘汰」
      }
      counters.misses += 1;
      counters.fetches += 1;
      const resolution =
        config.kind === "env" ? await resolveEnv(key) : config.kind === "file" ? await resolveFile(key) : await resolveHttp(key);
      // 失败不缓存：一次网络抖动不该让修好之后仍然取不到（持续一整个 TTL）
      if (resolution.ok) remember(key, resolution.value);
      return resolution;
    },
    clearCache(): void {
      cache.clear();
    },
    stats(): SecretStoreStats {
      return { backend: config.kind, hits: counters.hits, misses: counters.misses, fetches: counters.fetches, cached: cache.size };
    },
  };
  return store;
}
