/**
 * 入向 webhook（L3 第三类集成通道：事件入向；server-runtime.md §7）。
 *
 * 出向已经齐了：outbox 投递器（至少一次）、ctx.call、kind:app 联邦命令。
 * 入向此前是零：外部系统（或联邦对端）推过来的事件没有任何合法入口——
 * 案例矩阵里「事件入向集成」这一行是空的。本模块补上唯一入口：
 *
 *   POST /api/hooks/<hookId>          （单应用）
 *   POST /api/app/<appId>/hooks/<hookId>（多应用）
 *
 * 配置：`.modu/hooks.json`（modu 自有存储，随项目走、可 diff）：
 *   [{ id, tokenRef?, into, fields?, dedupeBy?, signature? }]
 *
 * 认证三选一/组合（M2①/L17，workflow-binding.md §10.1-B）：
 *  - `tokenRef`：Bearer token，值从 **env** 解析（入站在请求的同步匹配路径上，异步凭据
 *    后端不适用——AGENTS.md S.secrets 的既有口径）；env 没配 → fail closed；
 *  - `signature`：HMAC 验签，**格式与外部工作流引擎同一信封**（webhookSignature.ts：
 *    `x-workflow-timestamp` + `x-workflow-signature: sha256=<hex(HMAC(secret,"<ts>.<body>"))>`，
 *    原始请求体参与签名，时钟窗缺省 300s，timing-safe 比对）；secretRef 同样从 env 解析；
 *  - 两者都配 = 都要求（先验签，后查幂等；验签失败不触碰数据库）。
 *
 * 纪律（违反任一条即拒绝）：
 *  - 落点必须是 models.json 声明过的真表（`modu_app.<table>`）——不是骨架表，更不是任意表；
 *  - payload 字段经 `fields` 白名单映射，未声明的键**丢弃**（防任意列写入）；
 *    `event`（= outbox 信封的 name）与 `received_at` 由端点固定写入，不归调用方指定；
 *  - `dedupeBy` 幂等：目标列已有同值行 → 200 duplicate，零新写（重复推送是对端的常态）；
 *  - 每次调用（含 401/404）落审计——「谁在什么时候推过什么、被拒了几次」是联邦对账的证据；
 *  - 只收不发：入向端点零出网。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MAX_AGE_SECONDS,
  DEFAULT_SIGNATURE_HEADER,
  DEFAULT_TIMESTAMP_HEADER,
  verifyWorkflowPayload,
} from "./webhookSignature.ts";

/** HMAC 验签配置（引擎信封格式；头名可覆盖以便对接非引擎发送方） */
export interface HookSignature {
  /** 共享密钥的 env 引用名（入站从 env 解析） */
  secretRef: string;
  /** 时间戳头（缺省 x-workflow-timestamp，Unix 秒） */
  timestampHeader?: string;
  /** 签名头（缺省 x-workflow-signature，`sha256=<hex>`） */
  signatureHeader?: string;
  /** 防重放时钟窗（秒，缺省 300）：|now − ts| 超过即 401 */
  maxAgeSeconds?: number;
}

interface HookBase {
  /** 端点段名（URL 白名单字符：小写字母/数字/连字符） */
  id: string;
  /** env 引用名（Bearer token 的值来源；入站从 env 解析）。与 signature 至少配一个 */
  tokenRef?: string;
  /** HMAC 验签（M2①/L17）：配置后该 hook 必须携带有效签名才放行 */
  signature?: HookSignature;
  note?: string;
}

/** 落表目标：入向事件直接投影成业务行（既有形态，不跑命令） */
export interface HookTableTarget extends HookBase {
  /** 落点真表（必须是 models.json 声明过的 modu_app.<table>） */
  into: string;
  /** payload 键 → 列名（白名单映射；缺省 = 同名直传）。键先查 payload，缺省回退信封根（如引擎的 aggregateId） */
  fields?: Record<string, string>;
  /** 幂等列名：该列已有同值行 → 200 duplicate 零新写（值经 fields 映射后取得） */
  dedupeBy?: string;
  /**
   * 投影更新模式（联合验收 J2 逼出的扩展，L17 注记）：dedupeBy 命中时**更新该行的映射列**
   * 而不是跳过——「同一业务实例的后续事件覆盖投影状态」（工作流审批回传的正形）。
   * 需要 dedupeBy；未命中仍走插入。
   */
  upsert?: boolean;
}

/**
 * 落命令目标（integration → slot，2026-11-25）：
 * 外部事件不再只能投影成表行，也可以直接进入命令的六个插槽——payload 成为命令 input，
 * 由插槽做校验/决策/写库/调其他集成。`actor` 是命令权限与数据范围的身份；
 * 缺省 `hook:<id>` 只对 `permission: null` 的命令有效（不凭空获得任何 IAM 权限）。
 */
export interface HookCommandTarget extends HookBase {
  /** 已注册命令 id；payload 全部作为 input，另加固定 `event` 键（事件名） */
  command: string;
  /** 命令执行身份（IAM user id）；缺省 hook:<id>，只够跑显式公开命令 */
  actor?: string;
}

export type HookSpec = HookTableTarget | HookCommandTarget;

const HOOK_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const COLUMN_RE = /^[a-z_][a-z0-9_]*$/;
const TABLE_RE = /^modu_app\.[a-z_][a-z0-9_]*$/;
const HEADER_NAME_RE = /^[a-zA-Z0-9-]+$/;

/** 校验并归一 hooks.json 的一个条目；返回错误信息数组（空 = 合法） */
export function validateHookSpec(raw: unknown, seen: Set<string>): { spec?: HookSpec; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: ["hooks 条目必须是对象"] };
  }
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === "string" ? entry.id : "";
  if (!HOOK_ID_RE.test(id)) errors.push(`hooks[].id 必须是小写字母/数字/连字符：${String(entry.id)}`);
  if (seen.has(id)) errors.push(`hooks[].id 重复：${id}`);
  seen.add(id);
  const tokenRef = typeof entry.tokenRef === "string" ? entry.tokenRef.trim() : "";
  if (entry.into !== undefined && typeof entry.into !== "string") errors.push(`hooks[${id}].into 必须是字符串`);
  if (entry.command !== undefined && typeof entry.command !== "string") errors.push(`hooks[${id}].command 必须是字符串`);
  const into = typeof entry.into === "string" ? entry.into : "";
  const command = typeof entry.command === "string" ? entry.command.trim() : "";
  if ((into !== "") === (command !== "")) {
    errors.push(`hooks[${id}] 必须且只能声明 into（落表）或 command（落命令）之一`);
  }
  if (into !== "" && !TABLE_RE.test(into)) {
    errors.push(`hooks[${id}].into 必须是 modu_app.<table>（真表落点），实际：${into}`);
  }
  if (command !== "" && !/^[a-z0-9][a-z0-9_.-]*$/.test(command)) {
    errors.push(`hooks[${id}].command 非法：${command}`);
  }
  if (command === "" && entry.actor !== undefined) {
    errors.push(`hooks[${id}].actor 只用于 command 目标（into 目标不执行命令）`);
  }
  const actor = typeof entry.actor === "string" ? entry.actor.trim() : "";
  if (entry.actor !== undefined && !actor) errors.push(`hooks[${id}].actor 必须是非空身份`);
  // 认证：Bearer（tokenRef）与 HMAC（signature）至少配一个；都配 = 都要求
  let signature: HookSignature | undefined;
  if (entry.signature !== undefined) {
    if (!entry.signature || typeof entry.signature !== "object" || Array.isArray(entry.signature)) {
      errors.push(`hooks[${id}].signature 必须是对象（{ secretRef, timestampHeader?, signatureHeader?, maxAgeSeconds? }）`);
    } else {
      const sig = entry.signature as Record<string, unknown>;
      const secretRef = typeof sig.secretRef === "string" ? sig.secretRef.trim() : "";
      if (!secretRef) errors.push(`hooks[${id}].signature.secretRef 必须是非空 env 引用名`);
      const timestampHeader = typeof sig.timestampHeader === "string" ? sig.timestampHeader.trim() : undefined;
      if (timestampHeader !== undefined && !HEADER_NAME_RE.test(timestampHeader)) {
        errors.push(`hooks[${id}].signature.timestampHeader 非法 HTTP 头名：${timestampHeader}`);
      }
      const signatureHeader = typeof sig.signatureHeader === "string" ? sig.signatureHeader.trim() : undefined;
      if (signatureHeader !== undefined && !HEADER_NAME_RE.test(signatureHeader)) {
        errors.push(`hooks[${id}].signature.signatureHeader 非法 HTTP 头名：${signatureHeader}`);
      }
      const maxAgeSeconds = typeof sig.maxAgeSeconds === "number" ? Math.floor(sig.maxAgeSeconds) : undefined;
      if (maxAgeSeconds !== undefined && (maxAgeSeconds <= 0 || maxAgeSeconds > 86_400)) {
        errors.push(`hooks[${id}].signature.maxAgeSeconds 必须是 1..86400 的整数（秒），实际：${String(sig.maxAgeSeconds)}`);
      }
      if (secretRef) {
        signature = {
          secretRef,
          ...(timestampHeader ? { timestampHeader } : {}),
          ...(signatureHeader ? { signatureHeader } : {}),
          ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
        };
      }
    }
  }
  if (!tokenRef && !signature) {
    errors.push(`hooks[${id}].tokenRef 与 signature 至少配一个（Bearer / HMAC，否则端点没有认证可言）`);
  }
  if (command !== "" && (entry.fields !== undefined || entry.dedupeBy !== undefined || entry.upsert !== undefined)) {
    errors.push(`hooks[${id}] 的 fields/dedupeBy/upsert 只属于 into 目标（command 目标由插槽处理幂等与映射）`);
  }
  const fields: Record<string, string> = {};
  if (entry.fields !== undefined) {
    if (!entry.fields || typeof entry.fields !== "object" || Array.isArray(entry.fields)) {
      errors.push(`hooks[${id}].fields 必须是对象（payload 键 → 列名）`);
    } else {
      for (const [key, value] of Object.entries(entry.fields as Record<string, unknown>)) {
        if (typeof value !== "string" || !COLUMN_RE.test(value)) {
          errors.push(`hooks[${id}].fields.${key} 的列名非法：${String(value)}`);
          continue;
        }
        fields[key] = value;
      }
    }
  }
  const dedupeBy = typeof entry.dedupeBy === "string" ? entry.dedupeBy : undefined;
  if (dedupeBy !== undefined && !COLUMN_RE.test(dedupeBy)) {
    errors.push(`hooks[${id}].dedupeBy 必须是列名：${String(entry.dedupeBy)}`);
  }
  const upsert = entry.upsert === true;
  if (entry.upsert !== undefined && typeof entry.upsert !== "boolean") {
    errors.push(`hooks[${id}].upsert 必须是布尔`);
  }
  if (upsert && dedupeBy === undefined) {
    errors.push(`hooks[${id}].upsert=true 需要 dedupeBy（更新键）`);
  }
  if (errors.length > 0) return { errors };
  const base = {
    id,
    ...(tokenRef ? { tokenRef } : {}),
    ...(signature ? { signature } : {}),
    ...(typeof entry.note === "string" ? { note: entry.note } : {}),
  };
  if (command !== "") {
    return {
      spec: { ...base, command, ...(actor ? { actor } : {}) },
      errors: [],
    };
  }
  return {
    spec: {
      ...base,
      into,
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      ...(dedupeBy !== undefined ? { dedupeBy } : {}),
      ...(upsert ? { upsert } : {}),
    },
    errors: [],
  };
}

/** 读 .modu/hooks.json（裸数组与 { version, hooks: [...] } 信封两种形态都收） */
export function loadHooks(projectDir: string | undefined): { hooks: HookSpec[]; errors: string[] } {
  if (!projectDir) return { hooks: [], errors: [] };
  const full = path.join(projectDir, ".modu", "hooks.json");
  if (!existsSync(full)) return { hooks: [], errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (error) {
    return { hooks: [], errors: [`hooks.json 解析失败：${error instanceof Error ? error.message : String(error)}`] };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown>)?.hooks)
      ? ((parsed as Record<string, unknown>).hooks as unknown[])
      : undefined;
  if (!list) return { hooks: [], errors: ["hooks.json 必须是数组或 { hooks: [...] } 信封"] };
  const seen = new Set<string>();
  const hooks: HookSpec[] = [];
  const errors: string[] = [];
  for (const [index, item] of list.entries()) {
    const verdict = validateHookSpec(item, seen);
    if (verdict.spec) hooks.push(verdict.spec);
    errors.push(...verdict.errors.map((message) => `hooks[${index}]: ${message}`));
  }
  return { hooks, errors };
}

/** 入向投递信封：modu 出向形态 { name, payload, createdAt? }；外部引擎形态 { eventType, aggregateId, payload, occurredAt } 也收（workflow-envelope.md v1，联合验收 J2 对拍） */
export interface HookEnvelope {
  name?: unknown;
  /** 引擎信封的事件类型（与 name 二选一；name 优先） */
  eventType?: unknown;
  /** 引擎信封的聚合根 id（实例 id；可被 fields 映射到列——根回退） */
  aggregateId?: unknown;
  payload?: unknown;
  createdAt?: unknown;
  occurredAt?: unknown;
}

export interface HookOutcome {
  status: number;
  body: {
    ok: boolean;
    error?: { code: string; message: string };
    id?: string;
    duplicate?: boolean;
    updated?: boolean;
    /** command 目标：命令执行结果（runId 用于跨 hook/command 审计对账） */
    runId?: string;
    data?: unknown;
  };
  /** 审计状态（ok / failed / rejected）；null = 不落审计（理论不可达，兜底） */
  auditStatus: "ok" | "failed" | "rejected" | null;
}

/** 命令目标的最小返回面（CommandService.invoke 的子集） */
export interface HookCommandResult {
  ok: boolean;
  runId?: string;
  data?: unknown;
  error?: { code: string; message: string };
}

/** 验签结论（M2①/L17）：ok 之外的三类 401/503 都在触碰数据库之前返回 */
export type HookAuthVerdict =
  | { ok: true }
  | { ok: false; status: number; code: string; message: string; auditStatus: "failed" | "rejected" };

/**
 * HMAC 验签（引擎信封格式，webhookSignature.ts）：
 * secretRef 未解析 → 503 fail closed；缺头/格式坏/篡改 → 401 INVALID；
 * 时间戳出窗（|now − ts| > maxAge）→ 401 EXPIRED。签名以**原始请求体**参与——
 * 重新序列化过的 body 一个字节都不能差，这是「先验签后碰库」的前提。
 */
export function verifyHookSignature(
  signature: HookSignature,
  headers: Record<string, unknown> | undefined,
  rawBody: string | undefined,
  envResolver: (ref: string) => string | undefined,
  nowSeconds: number,
): HookAuthVerdict {
  const secret = envResolver(signature.secretRef);
  if (!secret) {
    return { ok: false, status: 503, code: "HOOK_SECRET_UNRESOLVED", message: `签名密钥引用 ${signature.secretRef} 未在服务端环境解析（先配 env 再启用该 hook）`, auditStatus: "failed" };
  }
  if (typeof rawBody !== "string") {
    return { ok: false, status: 500, code: "HOOK_RAW_BODY_MISSING", message: "服务端未取得原始请求体，无法验签（fail closed）", auditStatus: "failed" };
  }
  const timestampHeader = signature.timestampHeader ?? DEFAULT_TIMESTAMP_HEADER;
  const signatureHeader = signature.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
  const timestamp = typeof headers?.[timestampHeader] === "string" ? (headers[timestampHeader] as string).trim() : "";
  const signatureValue = typeof headers?.[signatureHeader] === "string" ? (headers[signatureHeader] as string).trim() : "";
  const ts = Number(timestamp);
  if (timestamp === "" || !Number.isInteger(ts)) {
    return { ok: false, status: 401, code: "HOOK_SIGNATURE_INVALID", message: `缺少或非法的 ${timestampHeader} 头（Unix 秒）`, auditStatus: "rejected" };
  }
  const maxAge = signature.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  if (Math.abs(nowSeconds - ts) > maxAge) {
    return { ok: false, status: 401, code: "HOOK_SIGNATURE_EXPIRED", message: `签名时间戳超出时钟窗（±${maxAge}s）——重放防护拒绝`, auditStatus: "rejected" };
  }
  if (!verifyWorkflowPayload(secret, timestamp, rawBody, signatureValue)) {
    return { ok: false, status: 401, code: "HOOK_SIGNATURE_INVALID", message: "签名校验失败（密钥不一致或请求体被篡改）", auditStatus: "rejected" };
  }
  return { ok: true };
}

/**
 * 项目库的行操作适配器：`insertRow / findRowBy / updateRowBy` 的**唯一实现**。
 *
 * 此前这三段参数化 SQL 内联在 main.ts 的路由闭包里——装配层直接知道了
 * `modu_app` 表的形状（列白名单、占位符拼法）。它们是「hook 落库」这一职责的
 * 实现，不是 HTTP 适配：收进 hooks.ts，与 handleHookInbound 的行操作注入面配对。
 *
 * `meta` 来自 buildTableIndex（schema/table/columns = 模型声明列）；
 * 列白名单纪律在这里执行：映射结果 ∩ 模型声明列，零声明列即失败闭合（fail-safe）。
 */
export function projectHookRowOps(
  projectSql: { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> },
  meta: { schema: string; table: string; columns: ReadonlySet<string> },
): {
  insertRow: (table: string, values: Record<string, unknown>) => Promise<void>;
  findRowBy: (table: string, column: string, value: unknown) => Promise<boolean>;
  updateRowBy: (table: string, column: string, value: unknown, values: Record<string, unknown>) => Promise<void>;
} {
  const qualified = `"${meta.schema}"."${meta.table}"`;
  return {
    async insertRow(_table, values) {
      const columns = Object.keys(values).filter((column) => meta.columns.has(column));
      if (columns.length === 0) {
        throw new Error("映射结果没有一列是模型声明的列（检查 hooks[].fields 与模型列名）");
      }
      const colSql = columns.map((column) => `"${column}"`).join(", ");
      const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
      await projectSql.query(`insert into ${qualified} (${colSql}) values (${placeholders})`, columns.map((column) => values[column] ?? null));
    },
    async findRowBy(_table, column, value) {
      if (!meta.columns.has(column)) return false;
      const hit = await projectSql.query(`select 1 from ${qualified} where "${column}" = $1 limit 1`, [value ?? null]);
      return hit.rows.length > 0;
    },
    async updateRowBy(_table, column, value, mapped) {
      const columns = Object.keys(mapped).filter((c) => meta.columns.has(c));
      if (columns.length === 0) return;
      const sets = columns.map((c, i) => `"${c}" = $${i + 2}`).join(", ");
      await projectSql.query(`update ${qualified} set ${sets} where "${column}" = $1`, [value ?? null, ...columns.map((c) => mapped[c] ?? null)]);
    },
  };
}

/**
 * 入向 webhook 的唯一处理器（纯逻辑，HTTP 形状由 main.ts 适配）。
 *
 * `declaredTables` 是 models.json 已声明的真表集合（`modu_app.<table>` 全名）；
 * envResolver 注入而不是直读 process.env——测试可注入桩（零网络、可复现）。
 * `headers` / `rawBody` 供 HMAC 验签（signature 配置时必传；M2①/L17）。
 */
export async function handleHookInbound(
  hook: HookSpec | undefined,
  bearerToken: string | undefined,
  body: HookEnvelope | undefined,
  deps: {
    envResolver: (ref: string) => string | undefined;
    /** 表目标：models.json 声明的真表集合 */
    declaredTables?: ReadonlySet<string>;
    insertRow?: (table: string, values: Record<string, unknown>) => Promise<void>;
    findRowBy?: (table: string, column: string, value: unknown) => Promise<boolean>;
    /** upsert 模式：按 dedupeBy 命中行更新映射列（列白名单收敛由实现侧做，与 insertRow 同纪律） */
    updateRowBy?: (table: string, column: string, value: unknown, values: Record<string, unknown>) => Promise<void>;
    /** 命令目标：把事件 payload 注入命令插槽 */
    invokeCommand?: (command: string, input: Record<string, unknown>, actor: string) => Promise<HookCommandResult>;
    /** HTTP 请求头（HMAC 验签读时间戳/签名头） */
    headers?: Record<string, unknown>;
    /** 原始请求体文本（签名以它参与；缺了就 fail closed） */
    rawBody?: string;
    /** 注入时钟（测试防重放窗用；缺省系统时间） */
    nowSeconds?: () => number;
  },
): Promise<HookOutcome> {
  const deny = (status: number, code: string, message: string, auditStatus: "failed" | "rejected"): HookOutcome => ({
    status,
    body: { ok: false, error: { code, message } },
    auditStatus,
  });
  if (!hook) {
    return deny(404, "HOOK_NOT_FOUND", "webhook 不存在（检查 hooks.json 的 id 与 URL）", "rejected");
  }
  // 认证次序：先验签（HMAC，§10.1-B 校验次序），后查 Bearer；都配则都要求
  if (hook.signature) {
    const verdict = verifyHookSignature(
      hook.signature,
      deps.headers,
      deps.rawBody,
      deps.envResolver,
      deps.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000),
    );
    if (!verdict.ok) return deny(verdict.status, verdict.code, verdict.message, verdict.auditStatus);
  }
  if (hook.tokenRef) {
    const expected = deps.envResolver(hook.tokenRef);
    if (!expected) {
      // fail closed：tokenRef 没配 env，端点宁可不可用也不开放无凭据写入
      return deny(503, "HOOK_TOKEN_UNRESOLVED", `凭据引用 ${hook.tokenRef} 未在服务端环境解析（先配 env 再启用该 hook）`, "failed");
    }
    if (!bearerToken || bearerToken !== expected) {
      return deny(401, "HOOK_UNAUTHORIZED", "webhook 需要 Bearer token（与 tokenRef 解析值一致）", "rejected");
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return deny(400, "HOOK_BODY_INVALID", "请求体必须是 { name, payload } 信封（与 outbox 投递同形）", "rejected");
  }
  const payload = (body.payload ?? {}) as Record<string, unknown>;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return deny(400, "HOOK_PAYLOAD_INVALID", "信封的 payload 必须是对象", "rejected");
  }
  // 事件名兼容两种信封：modu 出向的 name / 引擎的 eventType（name 优先）。
  const eventName = typeof body.name === "string" ? body.name : typeof body.eventType === "string" ? body.eventType : null;

  // integration → slot：payload 原样进命令 input，事件名固定为 input.event。
  // 映射/校验/幂等全部交给命令插槽（idempotentBy 仍是唯一幂等机制，hook 不再叠一套）。
  if ("command" in hook) {
    if (!deps.invokeCommand) {
      return deny(500, "HOOK_COMMAND_UNAVAILABLE", "命令执行器未接入（command 目标不可用）", "failed");
    }
    const result = await deps.invokeCommand(
      hook.command,
      { ...payload, event: eventName },
      hook.actor ?? `hook:${hook.id}`,
    );
    if (!result.ok) {
      const code = result.error?.code;
      const status = code === "COMMAND_NOT_FOUND" ? 404 : code === "PERMISSION_DENIED" || code === "COMMAND_PERMISSION_REQUIRED" ? 403 : 422;
      return {
        status,
        body: {
          ok: false,
          runId: result.runId,
          error: result.error ?? { code: "HOOK_COMMAND_FAILED", message: `命令 ${hook.command} 执行失败` },
        },
        auditStatus: "rejected",
      };
    }
    return { status: 200, body: { ok: true, runId: result.runId, data: result.data }, auditStatus: "ok" };
  }

  if (!deps.declaredTables?.has(hook.into)) {
    return deny(500, "HOOK_TARGET_MISSING", `落点 ${hook.into} 不是 models.json 声明的真表（先建模型再启用 hook）`, "failed");
  }
  // 白名单映射：未声明的键丢弃（防任意列写入）；event / received_at 由端点固定写。
  // 字段取值兼容两级：payload[key] 优先，缺省回退信封根（引擎的 aggregateId 在根上）。
  const bodyRoot = body as Record<string, unknown>;
  const values: Record<string, unknown> = {
    event: eventName,
    received_at: typeof body.createdAt === "string" ? body.createdAt : typeof body.occurredAt === "string" ? body.occurredAt : new Date().toISOString(),
  };
  for (const [key, column] of Object.entries(hook.fields ?? {})) {
    const value = payload[key] !== undefined ? payload[key] : bodyRoot[key];
    if (value === undefined) continue; // 缺字段不造值（null 会写进去，缺就是缺）
    values[column] = value;
  }
  // 幂等/投影：dedupeBy 列已有同值行 → upsert 模式更新映射列（同一实例的后续事件覆盖投影状态），
  // 否则 duplicate 零新写（重复推送是对端常态，不是错误）
  if (hook.dedupeBy) {
    if (!deps.findRowBy) return deny(500, "HOOK_ROW_OPS_UNAVAILABLE", "dedupeBy 需要行查询，但行操作未接入", "failed");
    const dedupeValue = values[hook.dedupeBy] ?? null;
    if (dedupeValue !== null && deps.findRowBy && (await deps.findRowBy(hook.into, hook.dedupeBy, dedupeValue))) {
      if (hook.upsert) {
        if (!deps.updateRowBy) return deny(500, "HOOK_ROW_OPS_UNAVAILABLE", "upsert 行操作未接入", "failed");
        await deps.updateRowBy(hook.into, hook.dedupeBy, dedupeValue, values);
        return { status: 200, body: { ok: true, updated: true }, auditStatus: "ok" };
      }
      return { status: 200, body: { ok: true, duplicate: true }, auditStatus: "ok" };
    }
  }
  if (!deps.insertRow) return deny(500, "HOOK_ROW_OPS_UNAVAILABLE", "落表行操作未接入", "failed");
  await deps.insertRow(hook.into, values);
  return { status: 201, body: { ok: true }, auditStatus: "ok" };
}

/** Fastify 请求/回复的最小形状（避免在这里引入 fastify 类型依赖） */
export type HookRequest = {
  params: { hook: string };
  headers: Record<string, unknown>;
  body?: HookEnvelope;
};
export type HookReply = {
  code: (status: number) => { send: (body: unknown) => unknown };
  send: (body: unknown) => unknown;
  request?: IncomingMessage;
  raw?: ServerResponse;
};
