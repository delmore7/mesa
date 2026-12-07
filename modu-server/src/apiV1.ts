/**
 * `/v1`：对外 REST 门面（纯后端模式的唯一业务接口面）。
 *
 * 设计（docs/requirements/public-rest-api.md）：
 *   - **不重造数据层**：读走 `service.proxy.read`（权限码/资源 ACL/字段策略/数据范围/审计全在它里面），
 *     写只暴露命令（走执行器：事务/幂等/审计/状态机）。
 *   - **不重造权限**：API Key 映射到 IAM 用户（`api.json#clients[].userId`），
 *     于是 `/v1` 与界面用的是同一套授权事实——不会出现「IAM 给了权限、API 不给」。
 *   - **默认全关**：`api.json` 没声明的资源/命令不可达；字段要显式白名单。
 *   - 本文件只做三件事：认证（key→user）、参数翻译（外部好用的 query ↔ proxy 内部 query）、
 *     响应整形（稳定信封 + 字段投影 + 限流头）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import type { ModelSpec } from "@modu/core/models/types.ts";
import type { ApiBundleSpec, ApiClientSpec, ApiFilterSpec, ApiResourceSpec, ApiSpec } from "@modu/core/api/spec.ts";
import { normalizeFilters, validateApiSpec } from "@modu/core/api/spec.ts";
import { API_DEFAULT_LIMIT, API_MAX_LIMIT, buildOpenApi as buildOpenApiDocument } from "@modu/core/api/openapi.ts";
import { loadProjectModels } from "./logicService.ts";
import { cliVersion } from "./version.ts";
import type { CommandService } from "./logicService.ts";

export interface ApiRuntime {
  spec: ApiSpec;
  models: ModelSpec[];
  /** 真实对外资源（name → 声明） */
  resources: Map<string, ApiResourceSpec>;
  /** 对外命令（对外名 → 命令 id） */
  commands: Map<string, string>;
  /** 聚合发布（订单 + 明细 + 物流） */
  bundles: Map<string, ApiBundleSpec>;
  /** 生效的 key（值来自 env；缺失的 client 不进表并在启动日志提示） */
  keys: Array<{ client: ApiClientSpec; token: string }>;
  errors: string[];
}

/** 项目默认数据源 id（datasources.json 的 isDefault，其次第一个 enabled） */
function defaultDataSource(projectDir: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(path.join(projectDir, ".modu", "datasources.json"), "utf8")) as Array<{
      id?: string;
      enabled?: boolean;
      isDefault?: boolean;
    }>;
    if (!Array.isArray(raw)) return undefined;
    const enabled = raw.filter((item) => item && typeof item.id === "string" && item.enabled !== false);
    return (enabled.find((item) => item.isDefault) ?? enabled[0])?.id;
  } catch {
    return undefined;
  }
}

// 分页常量与 OpenAPI 文档同一份来源
const DEFAULT_BASE = "/v1";
const MAX_LIMIT = API_MAX_LIMIT;
const DEFAULT_LIMIT = API_DEFAULT_LIMIT;

/** 常量时间比较（长度不同直接 false：长度本身不是秘密） */
function sameSecret(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return diff === 0;
}

/** 读 `.modu/api.json`；按 mtime 缓存（改文件即生效，不必重启） */
let cache: { file: string; mtimeMs: number; runtime: ApiRuntime } | undefined;

export function loadApiRuntime(projectDir: string, env: NodeJS.ProcessEnv = process.env): ApiRuntime {
  const file = path.join(projectDir, ".modu", "api.json");
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return {
      spec: { version: 1, resources: [] },
      models: [],
      resources: new Map(),
      commands: new Map(),
      bundles: new Map(),
      keys: [],
      errors: [],
    };
  }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs) return cache.runtime;

  const models = loadProjectModels(projectDir);
  const errors: string[] = [];
  let spec: ApiSpec = { version: 1, resources: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const verdict = validateApiSpec(raw, models);
    errors.push(...verdict.errors);
    if (verdict.errors.length === 0) spec = raw as ApiSpec;
  } catch (error) {
    errors.push(`api.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const resources = new Map<string, ApiResourceSpec>();
  const commands = new Map<string, string>();
  const bundles = new Map<string, ApiBundleSpec>();
  for (const resource of spec.resources ?? []) resources.set(resource.name, resource);
  for (const manifest of spec.bundles ?? []) bundles.set(manifest.name, manifest);
  for (const command of spec.commands ?? []) {
    commands.set(command.name ?? command.id.replace(/\./g, "-"), command.id);
  }
  const keys: ApiRuntime["keys"] = [];
  for (const client of spec.clients ?? []) {
    if (client.enabled === false) continue;
    const token = env[client.keyRef];
    if (!token) {
      errors.push(`client ${client.id} 的 ${client.keyRef} 未设置：该 client 不可用`);
      continue;
    }
    keys.push({ client, token });
  }
  const runtime: ApiRuntime = { spec, models, resources, commands, bundles, keys, errors };
  cache = { file, mtimeMs, runtime };
  return runtime;
}

export interface V1Outcome {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** 已经是原样响应（HTML 文档 / OpenAPI 规范），不套业务信封 */
  raw?: boolean;
}

const fail = (status: number, code: string, message: string): V1Outcome => ({
  status,
  body: { error: { code, message } },
});

/**
 * 对外统一错误信封（main.ts 的早期拒绝也复用同一形状）。
 * `message` 以业务码开头，便于对接方在日志里按码检索；HTTP 状态仍是权威。
 */
export function v1Failure(status: number, code: string, message: string): { status: number; body: unknown } {
  return { status, body: { code: status, message: `${code}：${message}`, data: null } };
}

/**
 * 统一响应信封：`{ code, message, data }`。
 *
 * - 成功：`code` = HTTP 状态（目前只有 200），`message` = "Success"，`data` = 业务结果；
 * - 失败：`code` = HTTP 状态，`message` = `<业务码>：<说明>`，`data` = null；
 * - `/docs`（HTML）与 `/openapi.json`（规范文档）保持原样——它们是给浏览器与工具直接消费的，
 *   套信封会让 Swagger UI 解析失败。
 */
function envelopeOf(outcome: V1Outcome): V1Outcome {
  if (outcome.raw) return outcome;
  const status = outcome.status;
  if (status < 400) return { ...outcome, body: { code: status, message: "Success", data: outcome.body } };
  const payload = outcome.body as { error?: { code?: unknown; message?: unknown } } | undefined;
  const error = payload?.error;
  const code = typeof error?.code === "string" ? error.code : undefined;
  const text = typeof error?.message === "string" ? error.message : `HTTP ${status}`;
  return { ...outcome, body: { code: status, message: code ? `${code}：${text}` : text, data: null } };
}

/** 限流：进程内令牌桶（`ponytail:` 多实例各算各的；要全局配额放反代或 Redis） */
const buckets = new Map<string, { tokens: number; updated: number }>();

function takeToken(clientId: string, rpm: number): { ok: boolean; remaining: number; retryAfter: number } {
  const now = Date.now();
  const perMs = rpm / 60000;
  const bucket = buckets.get(clientId) ?? { tokens: rpm, updated: now };
  const refill = (now - bucket.updated) * perMs;
  bucket.tokens = Math.min(rpm, bucket.tokens + refill);
  bucket.updated = now;
  buckets.set(clientId, bucket);
  if (bucket.tokens < 1) {
    return { ok: false, remaining: 0, retryAfter: Math.max(1, Math.ceil((1 - bucket.tokens) / perMs / 1000)) };
  }
  bucket.tokens -= 1;
  return { ok: true, remaining: Math.floor(bucket.tokens), retryAfter: 0 };
}

/**
 * 外部 sort 语法：`no:asc,amount:desc` → 内部 `order=no:asc,amount:desc`。
 *
 * 注意用 `order` 而不是 `sort`：内部数据引擎（pgliteQuery）的契约就是 PostgREST 的
 * `?order=col:dir`；早先写 `sort` 时引擎**静默忽略**，返回的行序与声明不符（实测踩到）。
 */
function mapSort(raw: string | undefined, allowed: readonly string[]): { value?: string; error?: string } {
  if (!raw) return {};
  const parts = raw.split(",").map((item) => item.trim()).filter(Boolean);
  const parsed: string[] = [];
  for (const part of parts) {
    const [field, order] = part.split(":");
    if (!field) return { error: `sort 片段非法：${part}` };
    if (!allowed.includes(field)) return { error: `sort 字段未开放：${field}（允许：${allowed.join("、") || "无"}）` };
    parsed.push(`${field}:${order === "desc" ? "desc" : "asc"}`);
  }
  return { value: parsed.join(",") };
}

/** 值已经是 PostgREST 形态（`eq.x` / `in.(...)`）时原样交给内部引擎——兼容路径 */
const RAW_TERM = /^(eq|neq|gt|gte|lt|lte|like|ilike|in|is)\./;

/** `/v1` 自己的控制参数，不是过滤列 */
const FILTER_CONTROLS = new Set(["limit", "offset", "page", "sort", "count"]);

/**
 * 分页参数：`limit` + `offset`（老口径）与 `page`（1 起始页码）两套写法。
 *
 * - `page` 从 1 开始：`page=1` 对应 `offset=0`，换算为 `offset = (page - 1) * limit`。
 * - `page` 存在时**优先**：同传的 `offset` 被忽略。不报 400 的原因是调用方常常两套都发
 *   （老代码算偏移、新前端给页码），拦下来只是把兼容成本推给对方。
 * - `page` 只接受正整数。`page=abc` / `page=0` / `page=-1` / `page=` 一律 400 `PAGE_INVALID`：
 *   静默当首页会让人以为翻到了指定页，实际拿到第一页（与「未声明的过滤键不静默忽略」同一条纪律）。
 * - `offset` 保持既有行为（非数字回落 0、负数夹到 0）：新增 page 不改老调用方的语义。
 */
function resolvePaging(query: URLSearchParams): { limit: number; offset: number; page?: number; error?: string } {
  const limitRaw = Number(query.get("limit") ?? DEFAULT_LIMIT);
  const limit = Number.isFinite(limitRaw) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(limitRaw))) : DEFAULT_LIMIT;

  const rawPage = query.get("page");
  if (rawPage !== null) {
    const text = rawPage.trim();
    if (!/^\d+$/.test(text) || Number(text) < 1) {
      return { limit, offset: 0, error: `page 必须是正整数（1 起始页码，page=1 对应 offset=0；收到 ${JSON.stringify(rawPage)}）` };
    }
    const page = Number(text);
    const offset = (page - 1) * limit;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(offset)) {
      return { limit, offset: 0, error: `page 过大：page×limit 超出安全整数范围（page=${text}, limit=${limit}）` };
    }
    return { limit, offset, page };
  }

  const offsetRaw = Number(query.get("offset") ?? 0);
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
  return { limit, offset };
}

/**
 * 列表响应体。`page` 只在调用方真的用了 page 时回显：走 offset 的老调用方看到的形状
 * 一个字段都不多（不用 page 的人不该为这个能力付兼容成本）。
 */
function paged(
  paging: { limit: number; offset: number; page?: number },
  total: number,
  items: unknown[],
): Record<string, unknown> {
  return {
    items,
    total,
    limit: paging.limit,
    offset: paging.offset,
    ...(paging.page !== undefined ? { page: paging.page } : {}),
  };
}

/**
 * 外部过滤 → proxy 的列键查询（内部 PostgREST 语法）。两条路径：
 *
 *  ① **配置绑定算子（主路径）**：api.json 的 `filters` 声明 `{ field, operator }`，
 *     调用方只传 `?status=已拒收`；门面按绑定翻成 `status=eq.已拒收`。接口面窄而明确，
 *     调用方不需要知道 PostgREST 值语法。
 *  ② **PostgREST 值形式（兼容/逃生口）**：值自带算子（`?status=eq.已拒收`、
 *     `?filter[status]=gte.2026-01-01`）时原样透传，存量对接方零改动。
 *
 * 未声明的查询键**一律 400**，不静默忽略：忽略一个过滤条件 = 以为过滤了却拿回全表。
 */
function mapFilters(
  query: URLSearchParams,
  declared: readonly ApiFilterSpec[] | undefined,
): { entries: Array<[string, string]>; error?: string } {
  const entries: Array<[string, string]> = [];
  const bindings = normalizeFilters(declared);
  const operators = new Map(bindings.map((binding) => [binding.field, binding.operator]));
  const allowText = `允许：${bindings.map((binding) => `${binding.field}(${binding.operator})`).join("、") || "无"}`;

  const take = (field: string, value: string): string | undefined => {
    const operator = operators.get(field);
    if (!operator) return `过滤字段未开放：${field}（${allowText}）`;
    // 兼容路径：调用方自己给了 PostgREST 算子，原样交给内部引擎
    if (RAW_TERM.test(value)) {
      entries.push([field, value]);
      return undefined;
    }
    if (operator === "in") {
      const list = value.split(",").map((item) => item.trim()).filter(Boolean);
      if (list.length === 0) return `过滤字段 ${field} 绑定的算子是 in：值需要用逗号分隔`;
      entries.push([field, inList(list)]);
      return undefined;
    }
    entries.push([field, `${operator}.${value}`]);
    return undefined;
  };

  for (const [key, value] of query.entries()) {
    if (FILTER_CONTROLS.has(key)) continue;
    const bracket = /^filter\[([a-z_][a-z0-9_]*)\]$/.exec(key);
    if (bracket) {
      const error = take(bracket[1]!, value);
      if (error) return { entries, error };
      continue;
    }
    if (/[\[\]]/.test(key)) return { entries, error: `查询参数非法：${key}（过滤写 ?列=值 或 ?filter[列]=值）` };
    const error = take(key, value);
    if (error) return { entries, error };
  }
  return { entries };
}

function projectFields(row: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  if (fields.includes("*")) return row;
  const out: Record<string, unknown> = {};
  for (const field of fields) if (field in row) out[field] = row[field];
  return out;
}

/** 匹配调用方：Bearer key → client（未命中返回 undefined，不区分「key 错」与「key 不存在」） */
export function matchClient(runtime: ApiRuntime, headers: Record<string, unknown>): ApiClientSpec | undefined {
  const authorization = headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return undefined;
  const presented = authorization.slice("Bearer ".length).trim();
  if (presented === "") return undefined;
  let matched: ApiClientSpec | undefined;
  for (const entry of runtime.keys) {
    if (sameSecret(presented, entry.token)) matched = entry.client;
  }
  return matched;
}

/** 生成的 OpenAPI 3.1（实现住 core：CLI/MCP/serve 共用一份） */
export function buildOpenApi(runtime: ApiRuntime, project: { id?: string; title?: string }): unknown {
  return buildOpenApiDocument({ spec: runtime.spec, models: runtime.models, project });
}

/** 项目是否声明了对外接口（用于 docs 页的存在性判断） */
function existsSyncApiSpec(projectDir: string): boolean {
  return existsSync(path.join(projectDir, ".modu", "api.json"));
}

/**
 * 可视化文档页（自包含 HTML）。
 *
 * 三条经验写在这里：
 *  1. 属性里的 URL **不要**再套 JSON.stringify——会生成 `src=""https://…""`，浏览器当相对路径，
 *     脚本根本不加载（0.1.7 的实际故障）；
 *  2. 单源 CDN 不可靠（国内 unpkg 时快时慢），按顺序回退：MODU_API_DOCS_CDN（默认 npmmirror）→ unpkg → jsdelivr；
 *  3. CDN **全部不可达时不能只丢一句提示**：内网/离线是常态，页面自带一个零依赖的内置渲染器
 *     （端点列表 + 参数 + 试调），Swagger UI 只是更好的那档体验。
 */
export function buildDocsHtml(input: { title: string; specUrl: string; cdnBase: string }): string {
  const escapeHtml = (value: string): string =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const safeTitle = escapeHtml(input.title);
  const primary = input.cdnBase.replace(/\/+$/, "");
  const sources = [...new Set([primary, "https://unpkg.com/swagger-ui-dist@5", "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5"])];
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle} · API 文档</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans CJK SC", sans-serif; color: #1f2328; }
  .modu-loading { padding: 24px; color: #666; font-size: 13px; }
  .modu-note { display: none; margin: 16px 0 0; padding: 10px 14px; background: #fff8e6; border: 1px solid #f0d8a8; border-radius: 8px; font-size: 13px; line-height: 1.7; }
  .modu-note code { background: #f5f5f5; padding: 1px 5px; border-radius: 4px; }
  #modu-mini { display: none; max-width: 1080px; padding: 24px 28px 60px; }
  .modu-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
  .modu-head h1 { margin: 0; font-size: 22px; }
  .modu-head .modu-spec { color: #57606a; font-size: 12px; }
  .modu-auth { display: flex; gap: 8px; align-items: center; margin: 14px 0 22px; font-size: 13px; flex-wrap: wrap; }
  .modu-auth input { width: 300px; padding: 6px 8px; border: 1px solid #d0d7de; border-radius: 6px; font-size: 13px; }
  .modu-group { margin-top: 22px; }
  .modu-group h2 { font-size: 15px; margin: 0 0 8px; color: #57606a; font-weight: 600; letter-spacing: .02em; }
  .modu-op { border: 1px solid #d0d7de; border-radius: 8px; margin-bottom: 10px; overflow: hidden; background: #fff; }
  .modu-op > summary { display: flex; align-items: center; gap: 10px; padding: 10px 12px; cursor: pointer; list-style: none; font-size: 13px; }
  .modu-op > summary::-webkit-details-marker { display: none; }
  .modu-m { font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 4px 7px; border-radius: 4px; color: #fff; }
  .modu-m.get { background: #1f6feb; } .modu-m.post { background: #1a7f37; } .modu-m.patch { background: #9a6700; } .modu-m.delete { background: #cf222e; }
  .modu-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .modu-sum { color: #57606a; }
  .modu-body { border-top: 1px solid #eaeef2; padding: 12px; font-size: 13px; }
  .modu-body table { border-collapse: collapse; margin: 6px 0 10px; }
  .modu-body th, .modu-body td { border: 1px solid #eaeef2; padding: 4px 8px; text-align: left; font-size: 12px; }
  .modu-body th { background: #f6f8fa; font-weight: 600; }
  .modu-try { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
  .modu-try textarea { min-height: 84px; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 8px; border: 1px solid #d0d7de; border-radius: 6px; }
  .modu-try button { align-self: flex-start; padding: 6px 14px; border: 1px solid #1f883d; background: #1f883d; color: #fff; border-radius: 6px; cursor: pointer; font-size: 13px; }
  .modu-try button:disabled { opacity: .6; cursor: wait; }
  .modu-res { margin-top: 8px; }
  .modu-res pre { margin: 6px 0 0; padding: 10px; background: #f6f8fa; border-radius: 6px; overflow: auto; max-height: 320px; font-size: 12px; }
  .modu-status { font: 600 12px/1 ui-monospace, monospace; }
  .modu-status.ok { color: #1a7f37; } .modu-status.bad { color: #cf222e; }
</style>
</head>
<body>
<div class="modu-loading" id="modu-loading">正在加载文档渲染器…</div>
<div id="swagger-ui"></div>
<div id="modu-mini">
  <div class="modu-note" id="modu-note">
    <strong>离线模式</strong>：未能从 CDN 取到 Swagger UI（<span id="modu-sources"></span>），已切换到内置渲染器。
    内网/离线部署可用 <code>MODU_API_DOCS_CDN=&lt;镜像基址&gt;</code> 指向自建 Swagger UI。
  </div>
  <div class="modu-head">
    <h1 id="mini-title"></h1>
    <span class="modu-spec" id="mini-spec"></span>
  </div>
  <div class="modu-auth">
    <label for="mini-key">API Key</label>
    <input id="mini-key" type="password" placeholder="只保存在本机 localStorage，不会发给 modu" />
    <span class="modu-spec" id="mini-count"></span>
  </div>
  <div id="mini-body"></div>
</div>
<script>
(function () {
  var SPEC = ${JSON.stringify(input.specUrl)};
  var SOURCES = ${JSON.stringify(sources)};
  var $ = function (id) { return document.getElementById(id); };

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) for (var key in attrs) node.setAttribute(key, attrs[key]);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function json(value) { try { return JSON.stringify(value, null, 2); } catch (e) { return String(value); } }

  /* ---------- 内置渲染器：不依赖任何外部资源 ---------- */
  function renderMini(spec) {
    var base = spec.servers && spec.servers[0] ? spec.servers[0].url : '';
    $('mini-title').textContent = (spec.info && spec.info.title) || 'API 文档';
    $('mini-spec').textContent = (spec.info && spec.info.version ? 'v' + spec.info.version + ' · ' : '') + SPEC;
    var paths = spec.paths || {};
    var names = Object.keys(paths).sort();
    $('mini-count').textContent = names.length + ' 个操作';
    var body = $('mini-body');
    body.textContent = '';
    /* 分组优先用 OpenAPI 的 tags（api.json 的 group），没有才退回 URL 第一段 */
    var groups = {};
    var groupOrder = [];
    names.forEach(function (path) {
      var ops = paths[path];
      Object.keys(ops).forEach(function (method) {
        var op = ops[method];
        var key = (op.tags && op.tags[0]) || path.split('/')[1] || 'default';
        if (!groups[key]) { groups[key] = []; groupOrder.push(key); }
        groups[key].push({ path: path, method: method, op: op });
      });
    });
    groupOrder.forEach(function (group) {
      var section = el('div', { 'class': 'modu-group' });
      section.appendChild(el('h2', null, group));
      groups[group].forEach(function (item) {
        var path = item.path;
        var method = item.method;
        var op = item.op;
        var details = el('details', { 'class': 'modu-op' });
        var summary = el('summary');
        summary.appendChild(el('span', { 'class': 'modu-m ' + method }, method.toUpperCase()));
        summary.appendChild(el('span', { 'class': 'modu-path' }, path));
        summary.appendChild(el('span', { 'class': 'modu-sum' }, op.summary || op.operationId || ''));
        details.appendChild(summary);

        var box = el('div', { 'class': 'modu-body' });
        var params = op.parameters || [];
        if (params.length) {
          var table = el('table');
          var head = el('tr');
          ['参数', '位置', '类型', '说明'].forEach(function (title) { head.appendChild(el('th', null, title)); });
          table.appendChild(head);
          params.forEach(function (param) {
            var row = el('tr');
            row.appendChild(el('td', null, param.name));
            row.appendChild(el('td', null, param.in));
            row.appendChild(el('td', null, (param.schema && param.schema.type) || '-'));
            row.appendChild(el('td', null, param.description || ''));
            table.appendChild(row);
          });
          box.appendChild(table);
        }
        var schema = op.requestBody && op.requestBody.content && op.requestBody.content['application/json']
          ? op.requestBody.content['application/json'].schema : null;
        var tryBox = el('div', { 'class': 'modu-try' });
        var input = el('textarea');
        input.placeholder = schema ? '请求体（JSON）：' + json(schema).slice(0, 200) : '请求体（JSON，可空）';
        if (method === 'post' || method === 'patch') tryBox.appendChild(input);
        var button = el('button', null, '发送请求');
        var result = el('div', { 'class': 'modu-res' });
        button.onclick = function () {
          var headers = { 'content-type': 'application/json' };
          var key = $('mini-key').value.trim();
          if (key) headers.authorization = 'Bearer ' + key;
          var init = { method: method.toUpperCase(), headers: headers };
          if (method === 'post' || method === 'patch') init.body = input.value.trim() || '{}';
          var url = path;
          if (method === 'get' && path.indexOf('{') >= 0) {
            var id = window.prompt('路径参数 ' + path + ' 的值');
            if (id === null) return;
            url = path.replace(/\\{[^}]+\\}/g, encodeURIComponent(id));
          }
          button.disabled = true;
          fetch(url, init).then(function (response) {
            return response.text().then(function (text) {
              var pretty = text;
              try { pretty = json(JSON.parse(text)); } catch (e) { /* 非 JSON 原样显示 */ }
              var status = el('span', { 'class': 'modu-status ' + (response.ok ? 'ok' : 'bad') }, response.status + ' ' + response.statusText);
              result.textContent = '';
              result.appendChild(status);
              result.appendChild(el('pre', null, pretty));
            });
          }).catch(function (error) {
            result.textContent = '';
            result.appendChild(el('span', { 'class': 'modu-status bad' }, '请求失败：' + error));
          }).then(function () { button.disabled = false; });
        };
        tryBox.appendChild(button);
        if (schema && (method === 'post' || method === 'patch')) input.value = '';
        box.appendChild(tryBox);
        box.appendChild(result);
        details.appendChild(box);
        section.appendChild(details);
      });
      body.appendChild(section);
    });
    $('modu-loading').style.display = 'none';
    $('swagger-ui').style.display = 'none';
    $('modu-note').style.display = 'block';
    $('modu-mini').style.display = 'block';
  }

  var keyInput = $('mini-key');
  try { keyInput.value = localStorage.getItem('modu.apiKey') || ''; } catch (e) {}
  keyInput.addEventListener('change', function () {
    try { localStorage.setItem('modu.apiKey', keyInput.value.trim()); } catch (e) {}
  });
  $('modu-sources').textContent = SOURCES.join('、');

  /* ---------- 先试 CDN，全挂就落到内置渲染器 ---------- */
  var index = 0;
  function loadMini() {
    $('modu-loading').style.display = 'block';
    fetch(SPEC).then(function (response) { return response.json(); }).then(renderMini).catch(function (error) {
      $('modu-loading').textContent = '连接口契约都取不到：' + error + '（' + SPEC + '）';
    });
  }
  function tryNext() {
    if (index >= SOURCES.length) { loadMini(); return; }
    var base = SOURCES[index++];
    var css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = base + '/swagger-ui.css';
    document.head.appendChild(css);
    var script = document.createElement('script');
    script.src = base + '/swagger-ui-bundle.js';
    script.onerror = function () { script.remove(); tryNext(); };
    script.onload = function () {
      if (!window.SwaggerUIBundle) { tryNext(); return; }
      $('modu-loading').style.display = 'none';
      window.SwaggerUIBundle({
        url: SPEC,
        dom_id: '#swagger-ui',
        deepLinking: true,
        docExpansion: 'list',
        defaultModelsExpandDepth: 1,
        tryItOutEnabled: true,
        persistAuthorization: true,
        displayRequestDuration: true,
      });
    };
    document.head.appendChild(script);
  }
  tryNext();
})();
</script>
</body>
</html>`;
}

/** 从行里挑白名单字段（`"*"` = 全字段） */
function pickFields(row: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  if (fields.includes("*")) return row;
  const out: Record<string, unknown> = {};
  for (const field of fields) if (field in row) out[field] = row[field];
  return out;
}

/** 把 `in.()` 的值做 PostgREST 引号（内部会再加一层引号，得到 `in.("a","b")`） */
function inList(values: readonly string[]): string {
  // proxy 的解析端按逗号切分后去引号；这里统一加双引号，避免值里带逗号时被切碎
  return `in.(${values.map((value) => `"${value.replace(/"/g, '\\"')}"`).join(",")})`;
}

type ReadResult = { rows: Array<Record<string, unknown>>; total: number };

/** 读一次资源（复用 proxy.read：权限码/ACL/字段策略/数据范围全都在里面判） */
async function readOnce(input: {
  service: CommandService;
  projectDir: string;
  actor: string;
  ds: string;
  table: string;
  params: URLSearchParams;
}): Promise<ReadResult> {
  const result = await input.service.proxy.read(input.actor, input.ds, input.table, input.params);
  const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
  const total = result.contentRange ? Number(result.contentRange.split("/")[1]) : rows.length;
  return { rows, total: Number.isFinite(total) ? total : rows.length };
}

/**
 * 读聚合：先读主行（分页/过滤/排序沿用资源的同一套），再按声明把从实体拼进来。
 *
 * 边界（与平台 embed 同一把尺，超限即错、不静默截断）：
 *  - 每个关系最多带 `limitPerParent`（缺省 100）× 主行数的从行，超过 → 400 BUNDLE_TOO_MUCH；
 *  - 从表读同样走 proxy.read：权限/ACL/字段策略对从实体独立生效，缺权直接 403（不悄悄变空）。
 */
async function readBundle(input: {
  service: CommandService;
  projectDir: string;
  actor: string;
  bundle: ApiBundleSpec;
  method: "GET" | "POST";
  clientId: string;
  id?: string;
  query: URLSearchParams;
}): Promise<V1Outcome> {
  const { bundle, query, actor } = input;
  const ds = bundle.dataSource ?? defaultDataSource(input.projectDir);
  if (!ds) return fail(500, "DATA_SOURCE_MISSING", "项目没有可用的数据源");

  const paging = resolvePaging(query);
  if (paging.error) return fail(400, "PAGE_INVALID", paging.error);
  const { limit, offset } = paging;

  const sort = mapSort(query.get("sort") ?? undefined, bundle.sorts ?? []);
  if (sort.error) return fail(400, "SORT_INVALID", sort.error);
  const filters = mapFilters(query, bundle.filters ?? []);
  if (filters.error) return fail(400, "FILTER_INVALID", filters.error);

  const mainParams = new URLSearchParams();
  mainParams.set("range", JSON.stringify(input.id ? [0, 0] : [offset, offset + limit - 1]));
  mainParams.set("count", "exact");
  const selectMain = bundle.fields.includes("*") ? undefined : [...new Set([...(bundle.idField ? [bundle.idField] : []), "id", ...bundle.fields])].join(",");
  if (selectMain) mainParams.set("select", selectMain);
  if (sort.value) mainParams.set("order", sort.value);
  for (const [column, value] of filters.entries) mainParams.append(column, value);
  if (input.id) mainParams.set(bundle.idField ?? "id", `eq.${input.id}`);

  let main: ReadResult;
  try {
    main = await readOnce({ service: input.service, projectDir: input.projectDir, actor, ds, table: bundle.table, params: mainParams });
  } catch (error) {
    return fail(500, "READ_FAILED", error instanceof Error ? error.message : String(error));
  }

  const rows = main.rows;
  if (input.id && rows.length === 0) return fail(404, "NOT_FOUND", `${bundle.name}/${input.id} 不存在或无权访问`);
  if (rows.length === 0) return { status: 200, body: paged(paging, 0, []) };

  // 逐个关系：一次 in(...) 拿齐，再按连接列分组挂回主行
  for (const relation of bundle.include) {
    const [childColumn, parentColumn] = Object.entries(relation.on)[0] ?? [undefined, undefined];
    if (!childColumn || !parentColumn) return fail(503, "BUNDLE_INVALID", `关系 ${relation.name} 的 on 声明缺失`);
    const parentValues = [...new Set(rows.map((row) => row[parentColumn]).filter((value) => value !== null && value !== undefined).map((value) => String(value)))];
    const perParent = relation.limitPerParent ?? 100;
    const empty: unknown = relation.many === true ? [] : null;
    if (parentValues.length === 0) {
      for (const row of rows) row[relation.name] = empty;
      continue;
    }

    const childParams = new URLSearchParams();
    childParams.set("range", JSON.stringify([0, parentValues.length * perParent - 1]));
    if (!relation.fields.includes("*")) childParams.set("select", [...new Set(["id", childColumn, ...relation.fields])].join(","));
    if (relation.orderBy?.length) childParams.set("order", relation.orderBy.map((item) => `${item.field}:${item.order}`).join(","));
    childParams.set(childColumn, inList(parentValues));

    let children: Array<Record<string, unknown>>;
    try {
      children = (await readOnce({ service: input.service, projectDir: input.projectDir, actor, ds, table: relation.table, params: childParams })).rows;
    } catch (error) {
      // 从实体读失败（多见于未授权）：直接报错，不把「看不到」伪装成「没有」
      return fail(403, "BUNDLE_RELATION_FORBIDDEN", `聚合关系 ${relation.name} 读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (children.length >= parentValues.length * perParent) {
      return fail(
        400,
        "BUNDLE_TOO_MUCH",
        `关系 ${relation.name} 的从行超过上限（${parentValues.length} 个主行 × ${perParent}）：请缩小 limit、加过滤，或调低 limitPerParent`,
      );
    }
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    for (const child of children) {
      const key = String(child[childColumn] ?? "");
      const list = grouped.get(key) ?? [];
      list.push(pickFields(child, relation.fields));
      grouped.set(key, list);
    }
    for (const row of rows) {
      const list = grouped.get(String(row[parentColumn] ?? "")) ?? [];
      row[relation.name] = relation.many === true ? list : (list[0] ?? null);
    }
  }

  const data = rows.map((row) => pickFields(row, [...bundle.fields, ...bundle.include.map((relation) => relation.name)]));
  if (input.id) return { status: 200, body: data[0], headers: { "x-modu-client": input.clientId } };
  return { status: 200, body: paged(paging, main.total, data), headers: { "x-modu-client": input.clientId } };
}

/**
 * `/v1` 的主处理：由 main.ts 按路径分发进来。
 *
 * 返回 `undefined` = 不是 /v1 的请求（交给后续路由/静态回退）。
 */
export async function handleV1(input: V1Request): Promise<V1Outcome | undefined> {
  const outcome = await routeV1(input);
  return outcome ? envelopeOf(outcome) : undefined;
}

interface V1Request {
  service: CommandService;
  projectDir: string;
  project: { id?: string; title?: string };
  method: "GET" | "POST";
  url: string;
  headers: Record<string, unknown>;
  body?: unknown;
}

/** 路径分派本体：返回未套信封的结果（handleV1 统一套） */
async function routeV1(input: V1Request): Promise<V1Outcome | undefined> {
  const url = new URL(input.url, "http://local");
  const pathname = url.pathname;
  const runtime = loadApiRuntime(input.projectDir);
  const base = runtime.spec.basePath ?? DEFAULT_BASE;

  // enabled=false：整块关闭（含 health/openapi），不半开
  const underBase = pathname === base || pathname.startsWith(`${base}/`);
  if (
    runtime.spec.enabled === false &&
    (underBase ||
      pathname === "/openapi.json" ||
      pathname === `${base}/openapi.json` ||
      pathname === "/docs" ||
      pathname === `${base}/docs`)
  ) {
    return fail(503, "API_DISABLED", "对外接口已关闭（api.json 的 enabled=false）");
  }

  // 探活：不鉴权（第三方用来确认地址与版本）
  if (pathname === `${base}/health` || pathname === "/v1/health") {
    return {
      status: 200,
      body: {
        ok: true,
        project: input.project.id ?? null,
        title: input.project.title ?? null,
        basePath: base,
        resources: [...runtime.resources.keys()],
        commands: [...runtime.commands.keys()],
        version: cliVersion(),
      },
    };
  }

  /*
   * 可视化文档页（免鉴权，与 /openapi.json 同一份 spec）。
   *
   * 用 Swagger UI 的 CDN 版本而不是把渲染器打进二进制：
   *   - 单文件二进制不该为「看文档」多背 ~1MB 前端依赖；
   *   - CDN 基址可换（MODU_API_DOCS_CDN），内网部署可以指向自己的镜像；
   *   - CDN 不可达时页面会提示，并给出直接看 JSON 的链接（不让它白屏）。
   */
  if (pathname === "/docs" || pathname === `${base}/docs`) {
    if (existsSyncApiSpec(input.projectDir) === false) {
      return fail(404, "API_NOT_CONFIGURED", "项目没有 .modu/api.json：没有可渲染的接口文档");
    }
    return {
      status: 200,
      raw: true,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      body: buildDocsHtml({
        title: input.project.title ?? input.project.id ?? "modu API",
        specUrl: `${base}/openapi.json`,
        cdnBase: (process.env.MODU_API_DOCS_CDN ?? "https://registry.npmmirror.com/swagger-ui-dist/latest/files").replace(/\/+$/, ""),
      }),
    };
  }

  // OpenAPI：公开（对接方要能先拿文档再谈凭据）
  if (pathname === "/openapi.json" || pathname === `${base}/openapi.json`) {
    return { status: 200, raw: true, body: buildOpenApi(runtime, input.project) };
  }

  if (!underBase) return undefined;

  if (runtime.errors.length > 0) {
    // 配置有错就整体拒绝：不半开（否则「一部分能调、一部分 404」排查成本极高）
    return fail(503, "API_CONFIG_INVALID", runtime.errors.join("；"));
  }
  const client = matchClient(runtime, input.headers);
  if (!client) {
    return fail(401, "UNAUTHENTICATED", "缺少或无效的 API Key（Authorization: Bearer <key>）");
  }
  if (client.rateLimit) {
    const limit = takeToken(client.id, client.rateLimit.rpm);
    if (!limit.ok) {
      return {
        status: 429,
        body: { error: { code: "RATE_LIMITED", message: `超过配额 ${client.rateLimit.rpm}/min` } },
        headers: { "retry-after": String(limit.retryAfter) },
      };
    }
  }
  const actor = client.userId;

  // 资源清单（发现用）
  if (pathname === `${base}/resources`) {
    const allowed = [...runtime.resources.values()].filter(
      (resource) => !client.allowResources || client.allowResources.includes(resource.name),
    );
    return {
      status: 200,
      body: {
        items: [
          ...allowed.map((resource) => ({
            name: resource.name,
            kind: "resource" as const,
            read: resource.read !== false,
            idField: resource.idField ?? "id",
            fields: resource.fields,
            filters: normalizeFilters(resource.filters),
            sorts: resource.sorts ?? [],
          })),
          ...[...runtime.bundles.values()].map((bundle) => ({
            name: bundle.name,
            kind: "bundle" as const,
            read: true,
            idField: bundle.idField ?? "id",
            fields: bundle.fields,
            filters: normalizeFilters(bundle.filters),
            sorts: bundle.sorts ?? [],
            include: bundle.include.map((relation) => ({ name: relation.name, many: relation.many === true })),
          })),
        ],
      },
    };
  }

  // 命令
  const commandMatch = new RegExp(`^${base}/commands/([a-z0-9-]+)$`).exec(pathname);
  if (commandMatch) {
    if (input.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "命令只接受 POST");
    const publicName = commandMatch[1]!;
    const commandId = runtime.commands.get(publicName);
    if (!commandId) return fail(404, "COMMAND_NOT_EXPOSED", `未暴露的命令：${publicName}`);
    if (client.allowCommands && !client.allowCommands.includes(commandId)) {
      return fail(403, "FORBIDDEN", `该 client 无权调用命令 ${commandId}`);
    }
    const body = (input.body ?? {}) as { input?: Record<string, unknown> };
    const payload = body.input ?? (input.body as Record<string, unknown> | undefined) ?? {};
    const idempotencyKey = typeof input.headers["idempotency-key"] === "string" ? (input.headers["idempotency-key"] as string) : undefined;
    const result = await input.service.executor.invoke(commandId, payload, {
      actor,
      source: "api",
      traceId: typeof input.headers["x-modu-trace"] === "string" ? (input.headers["x-modu-trace"] as string) : undefined,
      // 外部键只在命令声明了 idempotentBy 时生效（见 CommandInvokeOptions 的注释）
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    const headers: Record<string, string> = { "x-modu-client": client.id };
    if (result.runId) headers["x-modu-run"] = result.runId;
    return { status: result.ok ? 200 : 409, body: result, headers };
  }

  // 资源：/v1/<name> 与 /v1/<name>/<id>
  const resourceMatch = new RegExp(`^${base}/([a-z][a-z0-9-]*)(?:/([^/]+))?$`).exec(pathname);
  if (!resourceMatch) return fail(404, "NOT_FOUND", `没有这个接口：${pathname}`);
  const resourceName = resourceMatch[1]!;
  const resourceId = resourceMatch[2];
  /*
   * 聚合发布（bundle）：订单头 + 明细 + 物流一次取回。
   * 实现是「主查 1 次 + 每个关系 1 次 in(...)」，请求数固定 1+K，不是 N+1。
   */
  const bundle = runtime.bundles.get(resourceName);
  if (bundle) {
    if (input.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "聚合资源只读");
    return readBundle({ ...input, actor, clientId: client.id, bundle, id: resourceId, query: url.searchParams });
  }

  const resource = runtime.resources.get(resourceName);
  if (!resource) return fail(404, "RESOURCE_NOT_EXPOSED", `未暴露的资源：${resourceName}`);
  if (client.allowResources && !client.allowResources.includes(resourceName)) {
    return fail(403, "FORBIDDEN", `该 client 无权访问资源 ${resourceName}`);
  }
  if (input.method !== "GET") {
    return fail(405, "METHOD_NOT_ALLOWED", "对外接口只读；写入请走命令（事务/幂等/审计都在命令里）");
  }
  if (resource.read === false) return fail(403, "READ_DISABLED", `资源 ${resourceName} 已声明为不可读`);

  const paging = resolvePaging(url.searchParams);
  if (paging.error) return fail(400, "PAGE_INVALID", paging.error);
  const limit = paging.limit;
  const offset = paging.offset;

  const sort = mapSort(url.searchParams.get("sort") ?? undefined, resource.sorts ?? []);
  if (sort.error) return fail(400, "SORT_INVALID", sort.error);
  const filters = mapFilters(url.searchParams, resource.filters ?? []);
  if (filters.error) return fail(400, "FILTER_INVALID", filters.error);

  /*
   * 数据源：api.json 没写就取项目数据源里的默认项（纯后端模板只有 pglite）。
   * 不写死 "project"：那个 id 只是 trend 这类项目的习惯命名，不是平台约定。
   */
  const ds = resource.dataSource ?? defaultDataSource(input.projectDir);
  if (!ds) return fail(500, "DATA_SOURCE_MISSING", "项目没有可用的数据源（datasources.json 为空或全部禁用）");
  const table = resource.table;
  const proxyQuery = new URLSearchParams();
  proxyQuery.set("range", JSON.stringify([offset, offset + limit - 1]));
  proxyQuery.set("count", "exact");
  if (sort.value) proxyQuery.set("order", sort.value);
  for (const [column, value] of filters.entries) proxyQuery.append(column, value);
  if (resourceId) {
    proxyQuery.set(resource.idField ?? "id", `eq.${resourceId}`);
  }

  try {
    const result = await input.service.proxy.read(actor, ds, table, proxyQuery);
    const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
    const data = rows.map((row) => projectFields(row, resource.fields));
    if (resourceId) {
      if (data.length === 0) return fail(404, "NOT_FOUND", `${resourceName}/${resourceId} 不存在或无权访问`);
      return { status: 200, body: data[0] };
    }
    const total = result.contentRange ? Number(result.contentRange.split("/")[1]) : data.length;
    return {
      status: 200,
      body: paged(paging, Number.isFinite(total) ? total : data.length, data),
      headers: { "x-modu-client": client.id },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = /缺少权限码|ACL 拒绝/.test(message) ? 403 : /范围|range|filter|sort/i.test(message) ? 400 : 500;
    return fail(status, status === 403 ? "FORBIDDEN" : status === 400 ? "BAD_REQUEST" : "UPSTREAM_FAILED", message);
  }
}
