/**
 * 附件存储驱动（docs/requirements/attachment-storage.md）。
 *
 *   MODU_ATTACH_DRIVER=local（默认）→ <项目>/.modu/attachments/，零依赖起站不变
 *   MODU_ATTACH_DRIVER=s3          → S3 协议（Silo / MinIO / OSS / COS / AWS S3）
 *
 * 为什么默认 local：modu 的卖点是「单文件二进制 + PGlite，零依赖起站」。把 S3 设成唯一实现，
 * 等于给所有本地开发和小客户强加一个对象存储服务——与 MODU_PG_DSN 的处理方式同构（有就用，没有退回）。
 *
 * 为什么手写 SigV4：只用 PUT/GET/DELETE/HEAD 四个签名请求，`@aws-sdk/client-s3` 会让单文件
 * 分发多背一截依赖；要做分片上传/预签名直传时再引 SDK。
 *
 * key 布局（两种驱动一致）：`YYYY/MM/<id>-<filename>`；S3 模式再加
 * `<MODU_S3_PREFIX><projectId>/` 前缀，便于按项目做生命周期与配额。
 * projectId 由 `.modu/project.json` 的 `id` 自动补（MODU_S3_PREFIX 是进程级 env，
 * 单进程多应用时人肉设前缀必然混层）；已手写到项目 id 的前缀不重复拼。
 */
import { createHash, createHmac } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

import { readProjectId } from "./projectConfig.ts";

export type AttachmentDriver = "local" | "s3";

/** 闭区间字节范围（含 start/end），与 HTTP Range 一致 */
export interface AttachmentByteRange {
  start: number;
  end: number;
}

/** 流式读取结果：避免 PDF 预览一次性把整个对象读进内存 */
export interface AttachmentReadResult {
  status: 200 | 206 | 416;
  /** 416 时无正文；否则为 Node 可读流 */
  body?: Readable;
  /** 本次正文的字节数 */
  length?: number;
  /** 对象真实总字节数（已知时） */
  totalBytes?: number;
  contentRange?: string;
}

export interface AttachmentStore {
  readonly driver: AttachmentDriver;
  /** 存对象（覆盖写）。失败必须抛——调用方按 fail-closed 处理，绝不回落本地 */
  put(key: string, content: Buffer): Promise<void>;
  /** 取对象；不存在返回 undefined（区别于「读取失败」） */
  get(key: string): Promise<Buffer | undefined>;
  /**
   * 流式取对象，支持闭区间 Range（S3 侧发送标准 `Range: bytes=start-end`，不会整对象读入内存）。
   * 对象不存在返回 undefined；范围越界返回 416。
   */
  read(key: string, range?: AttachmentByteRange): Promise<AttachmentReadResult | undefined>;
  del(key: string): Promise<void>;
  /**
   * 健康快照（不抛错；运维用）。
   *
   * `ready` 是**真的探测结果**（不是常量）：s3 驱动 HEAD 一个专用对象判断桶/凭据，
   * 结果缓存 60s，由 `/health` 轮询驱动刷新（不挂定时器）。本函数是同步的，
   * 缓存过期时顺带触发一次后台刷新——所以首次调用可能返回「探测中」，下一次就准。
   */
  describe(): {
    driver: AttachmentDriver;
    ready: boolean;
    detail?: string;
    error?: string;
    checkedAt?: string;
  };
}

/** 本地目录驱动：根为 `<项目>/.modu/attachments/`（restore 不动它，gitignore 掉） */
export function localStore(rootDir: string): AttachmentStore {
  const fileOf = (key: string): string => path.join(rootDir, key);
  return {
    driver: "local",
    async put(key, content) {
      const file = fileOf(key);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    },
    async get(key) {
      const file = fileOf(key);
      return existsSync(file) ? readFileSync(file) : undefined;
    },
    async read(key, range) {
      const file = fileOf(key);
      let size: number;
      try {
        const stat = statSync(file);
        if (!stat.isFile()) return undefined;
        size = stat.size;
      } catch {
        return undefined;
      }
      const start = range?.start ?? 0;
      if (size === 0) {
        if (start !== 0 || range) return { status: 416, totalBytes: 0 };
        return { status: 200, body: Readable.from([]), length: 0, totalBytes: 0 };
      }
      if (start < 0 || start >= size) return { status: 416, totalBytes: size };
      const end = Math.min(range?.end ?? size - 1, size - 1);
      if (end < start) return { status: 416, totalBytes: size };
      const partial = range !== undefined;
      return {
        status: partial ? 206 : 200,
        body: createReadStream(file, { start, end }),
        length: end - start + 1,
        totalBytes: size,
        ...(partial ? { contentRange: `bytes ${start}-${end}/${size}` } : {}),
      };
    },
    async del(key) {
      rmSync(fileOf(key), { force: true });
    },
    describe() {
      return { driver: "local", ready: true, detail: rootDir };
    },
  };
}

export interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  /** Silo/MinIO 需要 path-style；AWS 可关 */
  forcePathStyle?: boolean;
  prefix?: string;
  /**
   * 旧前缀（自动补 projectId 之前的历史层）。给了才在 get 404 时回退一次、
   * del 时多删一次——老对象不需要停机搬；两个前缀相同则该字段不传。
   */
  legacyPrefix?: string;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/**
 * SigV4 的最小实现：单次 PUT/GET/DELETE/HEAD（不处理分片、不处理预签名 URL）。
 * extraHeaders 参与签名（预览 Range 的 `range` 必须签进去，某些 S3 实现会拒绝未签名的 Range）。
 */
function signV4(
  config: S3Config,
  method: string,
  objectPath: string,
  payload: Buffer,
  extraHeaders: Record<string, string> = {},
): Record<string, string> {
  const url = new URL(config.endpoint);
  const host = url.host;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(payload);
  const canonicalUri = objectPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const signed: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  for (const [name, value] of Object.entries(extraHeaders)) signed[name.toLowerCase()] = value;
  const signedHeaders = Object.keys(signed).sort().join(";");
  const canonicalHeaders = Object.keys(signed)
    .sort()
    .map((name) => `${name}:${signed[name]}\n`)
    .join("");
  const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${config.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, config.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
}

/** 探测缓存 TTL：健康检查本身就是心跳（容器 healthcheck 10s 一次），不另挂定时器 */
const PROBE_TTL_MS = 60_000;
/** 探测对象：以 `.` 开头，与 `YYYY/MM/…` 的对象 key 不可能碰撞 */
const PROBE_KEY = ".modu-health";
const PROBE_TIMEOUT_MS = 2_000;

/** S3 协议驱动（Silo / MinIO / OSS / COS）。只认协议，不认品牌。 */
export function s3Store(config: S3Config): AttachmentStore {
  const base = config.endpoint.replace(/\/+$/, "");
  const prefix = config.prefix ?? "";
  const legacyPrefix = config.legacyPrefix;
  /** path-style：/{bucket}/{prefix}{key} */
  const objectPath = (key: string, atPrefix = prefix): string => {
    const full = `${atPrefix}${key}`.replace(/^\/+/, "");
    return `/${config.bucket}/${full}`;
  };
  const request = async (
    method: string,
    key: string,
    payload: Buffer,
    options: { atPrefix?: string; timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: Buffer }> => {
    const response = await requestRaw(method, key, payload, options);
    const body = response.status === 204 ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
    return { status: response.status, body };
  };
  const requestRaw = async (
    method: string,
    key: string,
    payload: Buffer,
    options: { atPrefix?: string; timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<Response> => {
    const path = objectPath(key, options.atPrefix);
    const extra = options.headers ?? {};
    const headers = signV4(config, method, path, payload, extra);
    return fetch(`${base}${path}`, {
      method,
      headers: {
        ...headers,
        ...extra,
        ...(method === "PUT" ? { "content-type": "application/octet-stream" } : {}),
      },
      ...(method === "PUT" ? { body: payload } : {}),
      ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
    });
  };

  /*
   * 健康探测：HEAD 一个专用对象。**不用 HEAD bucket**——那需要 s3:ListBucket，
   * 而最小权限 policy 只给 GetObject/PutObject/DeleteObject，用 bucket 探测会把
   * 「权限正确的最小账号」误报成不可用。HEAD 对象：404 = 桶在且凭据通（对象不存在是正常），
   * 200/204 = 恰好存在，401/403 = 凭据/权限问题。
   */
  let probe: { ready: boolean; error?: string; at: number } = { ready: false, error: "尚未探测", at: 0 };
  let probing = false;
  const refreshProbe = async (): Promise<void> => {
    if (probing) return;
    probing = true;
    const at = Date.now();
    try {
      const { status } = await request("HEAD", PROBE_KEY, Buffer.alloc(0), { timeoutMs: PROBE_TIMEOUT_MS });
      probe =
        status === 200 || status === 204 || status === 404
          ? { ready: true, at }
          : { ready: false, error: `HEAD ${PROBE_KEY} 返回 HTTP ${status}（凭据/权限？最小权限需 s3:GetObject）`, at };
    } catch (error) {
      probe = { ready: false, error: error instanceof Error ? error.message : String(error), at };
    } finally {
      probing = false;
    }
  };
  // 构造即探一次：启动日志与首个 /health 不至于读到「尚未探测」
  void refreshProbe();

  return {
    driver: "s3",
    async put(key, content) {
      const { status } = await request("PUT", key, content);
      if (status !== 200) throw new Error(`S3 PUT 失败：HTTP ${status}（bucket=${config.bucket} key=${key}）`);
    },
    async get(key) {
      const { status, body } = await request("GET", key, Buffer.alloc(0));
      if (status === 200) return body;
      if (status !== 404) throw new Error(`S3 GET 失败：HTTP ${status}（bucket=${config.bucket} key=${key}）`);
      // 自动补 projectId 之前的老对象还在旧前缀下：回退一次，免停机搬家
      if (legacyPrefix === undefined) return undefined;
      const legacy = await request("GET", key, Buffer.alloc(0), { atPrefix: legacyPrefix });
      if (legacy.status === 200) return legacy.body;
      if (legacy.status === 404) return undefined;
      throw new Error(`S3 GET 失败：HTTP ${legacy.status}（bucket=${config.bucket} key=${key} 旧前缀）`);
    },
    async read(key, range) {
      const headers: Record<string, string> = range ? { range: `bytes=${range.start}-${range.end}` } : {};
      const attempt = (atPrefix: string) =>
        requestRaw("GET", key, Buffer.alloc(0), { atPrefix, headers });
      let response = await attempt(prefix);
      if (response.status === 404 && legacyPrefix !== undefined) {
        response = await attempt(legacyPrefix);
      }
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      if (response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        const total = totalFromContentRange(response.headers.get("content-range"));
        return { status: 416, ...(total !== undefined ? { totalBytes: total } : {}) };
      }
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`S3 GET 失败：HTTP ${response.status}（bucket=${config.bucket} key=${key}）`);
      }
      if (!response.body) return { status: 200, body: Readable.from([]), length: 0 };
      const rawLength = Number(response.headers.get("content-length") ?? "");
      const contentRange = response.headers.get("content-range") ?? undefined;
      const total = totalFromContentRange(contentRange);
      return {
        status: response.status === 206 ? 206 : 200,
        body: Readable.fromWeb(response.body as never),
        ...(Number.isFinite(rawLength) && rawLength >= 0 ? { length: rawLength } : {}),
        ...(total !== undefined ? { totalBytes: total } : {}),
        ...(contentRange ? { contentRange } : {}),
      };
    },
    async del(key) {
      const { status } = await request("DELETE", key, Buffer.alloc(0));
      // S3 的 DELETE 幂等：不存在也返回 204
      if (status !== 204 && status !== 200) throw new Error(`S3 DELETE 失败：HTTP ${status}（key=${key}）`);
      // 旧前缀可能还留着同名对象；删除是尽力而为，失败不阻塞业务（与 attachments.ts 同口径）
      if (legacyPrefix !== undefined) {
        await request("DELETE", key, Buffer.alloc(0), { atPrefix: legacyPrefix }).catch(() => undefined);
      }
    },
    describe() {
      // 懒刷新：缓存过期才触发，本次返回上一次结果（同步签名不变）
      if (!probing && Date.now() - probe.at > PROBE_TTL_MS) void refreshProbe();
      return {
        driver: "s3",
        ready: probe.ready,
        detail: `${config.endpoint}/${config.bucket}/${prefix}`,
        ...(probe.error ? { error: probe.error } : {}),
        ...(probe.at ? { checkedAt: new Date(probe.at).toISOString() } : {}),
      };
    },
  };
}

/** `bytes start-end/total` 或 `bytes * /total` → total；解析失败 undefined */
function totalFromContentRange(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const match = /\/(\d+)\s*$/.exec(value);
  return match ? Number(match[1]) : undefined;
}

/** `_REF` 后缀的凭据引用：只存引用名，值从环境进（与 apiKeyRef 同一纪律） */
function envByRef(valueName: string, refName: string): string {
  const ref = process.env[refName];
  if (ref) {
    const value = process.env[ref];
    if (value) return value;
    throw new Error(`环境变量 ${refName} 指向 ${ref}，但 ${ref} 为空`);
  }
  const direct = process.env[valueName];
  if (!direct) throw new Error(`缺少凭据：设置 ${refName}（推荐，值为环境变量名）或 ${valueName}`);
  return direct;
}

/** 前缀归一：去前导 `/`，补尾斜杠（否则 `lab` + `2026/11/…` 拼成 `lab2026/11/…`） */
function normalizePrefix(raw: string | undefined): string {
  const value = (raw ?? "").trim().replace(/^\/+/, "");
  return value === "" || value.endsWith("/") ? value : `${value}/`;
}

/**
 * 按环境选驱动。抛错即启动失败（fail-closed）：**不允许** s3 配置不全时静默退回本地，
 * 否则「以为存了对象存储，其实写在本机磁盘」，备份策略全错。
 */
export function createAttachmentStore(projectDir: string): AttachmentStore {
  const driver = (process.env.MODU_ATTACH_DRIVER ?? "local").trim() || "local";
  if (driver === "local") return localStore(path.join(projectDir, ".modu", "attachments"));
  if (driver !== "s3") throw new Error(`MODU_ATTACH_DRIVER 只支持 local / s3，收到：${driver}`);

  const endpoint = process.env.MODU_S3_ENDPOINT;
  const bucket = process.env.MODU_S3_BUCKET;
  if (!endpoint) throw new Error("MODU_ATTACH_DRIVER=s3 需要 MODU_S3_ENDPOINT");
  if (!bucket) throw new Error("MODU_ATTACH_DRIVER=s3 需要 MODU_S3_BUCKET");
  /*
   * 按项目隔离前缀（attachment-storage.md §3.3）：`{MODU_S3_PREFIX}{projectId}/…`。
   * 为什么自动补：MODU_S3_PREFIX 是**进程级** env，单进程多应用（MODU_APPS_FILE）共享同一份，
   * 只靠人肉设前缀必然「两个应用对象混在一层」。项目 id 来自 `.modu/project.json`，
   * 已手写到项目 id 的前缀不再重复拼（`lab/` 不会变成 `lab/lab/`）。
   */
  const explicit = normalizePrefix(process.env.MODU_S3_PREFIX);
  const projectId = readProjectId(path.join(projectDir, ".modu"));
  const segment = projectId ? `${projectId}/` : "";
  const prefix = segment && !explicit.endsWith(segment) ? `${explicit}${segment}` : explicit;
  return s3Store({
    endpoint,
    bucket,
    region: process.env.MODU_S3_REGION ?? "us-east-1",
    accessKey: envByRef("MODU_S3_ACCESS_KEY", "MODU_S3_ACCESS_KEY_REF"),
    secretKey: envByRef("MODU_S3_SECRET_KEY", "MODU_S3_SECRET_KEY_REF"),
    forcePathStyle: process.env.MODU_S3_FORCE_PATH_STYLE !== "false",
    prefix,
    // 自动补 id 之前上传的对象还在 explicit 这一层（老部署不断服）
    ...(prefix === explicit ? {} : { legacyPrefix: explicit }),
  });
}
