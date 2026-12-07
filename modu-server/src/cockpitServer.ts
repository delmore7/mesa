/**
 * 驾驶舱的本机 sidecar（N 卡 R2-B B1/B3）。
 *
 * 一个绑 `127.0.0.1` 的小 HTTP 服务，同时提供两件事：
 *   - **只读六面**：`GET /api/cockpit/project`（项目目录 → 快照，见 `cockpitData.ts`）；
 *   - **提案两端点**：`POST /api/changes`、`POST /api/changes/:id/decision`（文档 §6.1）。
 *
 * 为什么不做成 Fastify 端点挂在 `modu serve` 上：
 *   ① 应用服务器已经有 `/api/cmd/*` 与 `/api/admin/*` 两组写入口，再加一组「写提案」的
 *      只会扩大攻击面——而提案的价值全在「本机评审」，它不需要对局域网开放；
 *   ② 提案端点只写 `.modu/proposals/` 与 `.modu/audit/`，与业务库、配置、应用器都无关，
 *      放进业务服务等于给它一个它不该有的部署形态；
 *   ③ §6.1 原文就把它放在「只绑 127.0.0.1 的 MCP sidecar」上。
 *
 * 四道门（都不是可选项）：
 *   1. **只听 127.0.0.1**：`listen(port, "127.0.0.1")`，不提供改 host 的参数；
 *   2. **Origin 白名单**：只接受同源/回环来源，且不允许 `*`。没 Origin 的请求（curl、
 *      契约测试）放行——浏览器一定会带 Origin，这一条防的是「别的网页替我提交提案」；
 *   3. **POST 必须 `application/json`**：跨站表单只能发 `text/plain`/`form-urlencoded`，
 *      强制 JSON 让 CSRF 连简单请求都构造不出来；
 *   4. **请求体上限**：读之前先看 `content-length`，读的过程中也累计，超了立刻断。
 *
 * 身份的诚实说明：sidecar **不做身份验证**。本机单用户工具的边界就是回环 + Origin + 审计，
 * 所以 `actor` 默认 `cockpit-local`，可用 `x-modu-actor` 头覆盖（写进审计）。
 * 不要在这里假装有鉴权——那会让「谁批的」看起来比实际更可信。
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";

import type { CockpitSection, CockpitSnapshot } from "@modu/core/cockpit/types.ts";

import { buildSnapshot, loadCockpitIam, readPageDetail } from "./cockpitData.ts";
import { handleChangeCreate, handleChangeDecision, handleChangeGet, handleChangeList } from "./proposalApi.ts";
import { attentionItems } from "./attention.ts";
import { readProposalLedger } from "./proposalLedger.ts";
import { MAX_CHANGESET_BYTES } from "./proposalStore.ts";

/** 请求体上限：提案上限 + 1 KB 余量（够解析外层包装，不够塞第二个提案） */
const BODY_LIMIT = MAX_CHANGESET_BYTES + 1024;

const ACTOR_HEADER = "x-modu-actor";
const DEFAULT_ACTOR = "cockpit-local";

export interface CockpitHandlerOptions {
  projectDir: string;
  /** 迁移期可选前端目录；缺省只提供 API（Pro UI 消费） */
  distDir?: string;
  /** 业务端地址（`--workbench` 显式给出）；只用于「打开业务端」链接，不做任何请求 */
  workbenchUrl?: string;
  now?: () => Date;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;

function actorOf(request: IncomingMessage): string {
  const raw = request.headers[ACTOR_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return DEFAULT_ACTOR;
  // 头里可能带换行/控制字符：审计是 JSONL，一行必须还是一行
  const cleaned = value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 64);
  return cleaned || DEFAULT_ACTOR;
}

/** Origin 必须是本机来源（或缺失）。返回问题而不是布尔，方便直接回给调用方 */
export function originProblem(origin: string | undefined): string | undefined {
  if (!origin) return undefined; // curl / 测试 / 同源导航
  if (origin === "*") return "Origin 不允许 *";
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return `Origin 不是合法 URL：${origin}`;
  }
  const host = parsed.hostname;
  if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") return undefined;
  return `拒绝来自 ${origin} 的请求：sidecar 只服务本机（127.0.0.1 / localhost）`;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    // 不给跨源读：即使 Origin 校验被绕过，浏览器也拿不到响应体
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<{ ok: true; text: string; bytes: number } | { ok: false; code: number; message: string }> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > BODY_LIMIT) {
    return { ok: false, code: 413, message: `请求体过大（${declared} > ${BODY_LIMIT} 字节）` };
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > BODY_LIMIT) return { ok: false, code: 413, message: `请求体过大（>${BODY_LIMIT} 字节）` };
    chunks.push(buffer);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8"), bytes };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function serveStatic(response: ServerResponse, file: string): void {
  const stat = statSync(file);
  response.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    "content-length": stat.size,
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(response);
}

/**
 * 造一个请求处理器（返回「是否已处理」，方便挂在 Vite 中间件里）：
 * 同一个实现既用于 `modu cockpit` 起的独立服务，也用于 `vite dev` 的中间件——
 * 两套实现一定会分叉，而分叉的症状是「dev 能提交、打包后 404」。
 */
export function createCockpitHandler(options: CockpitHandlerOptions): Handler {
  const projectDir = path.resolve(options.projectDir);
  const distDir = options.distDir ? path.resolve(options.distDir) : undefined;
  const ctx = () => ({ projectDir, actor: DEFAULT_ACTOR, allowed: true, now: options.now });

  return async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);

    if (!pathname.startsWith("/api/")) {
      // 静态资源（只读）。dist 不存在时明确回 404 文案而不是空白页
      if (request.method !== "GET" && request.method !== "HEAD") {
        sendJson(response, 405, { ok: false, error: "METHOD_NOT_ALLOWED", problems: ["只接受 GET/HEAD"] });
        return true;
      }
      if (!distDir || !existsSync(distDir)) {
        sendJson(response, 404, {
          ok: false,
          error: "NO_DIST",
          problems: ["base 只提供 cockpit API；UI 由 MESA Pro 的 mesa-cockpit 提供（--api-only 时不会读 dist）"],
        });
        return true;
      }
      const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const candidate = path.resolve(distDir, relative);
      // 路径穿越：`..` 解析后必须仍在 dist 里
      const target = candidate.startsWith(distDir) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : path.join(distDir, "index.html");
      if (!existsSync(target)) {
        sendJson(response, 404, { ok: false, error: "NOT_FOUND", problems: [`找不到 ${relative}`] });
        return true;
      }
      serveStatic(response, target);
      return true;
    }

    // ---- 从这往下都是 API：先过 Origin（写请求的前置条件，读也一样）
    const originIssue = originProblem(
      typeof request.headers.origin === "string" ? request.headers.origin : undefined,
    );
    if (originIssue) {
      sendJson(response, 403, { ok: false, error: "ORIGIN_REJECTED", problems: [originIssue] });
      return true;
    }

    const caller = { ...ctx(), actor: actorOf(request) };
    const method = request.method ?? "GET";

    if (pathname === "/api/cockpit/project") {
      if (method !== "GET") return methodNotAllowed(response, ["GET"]);
      const section = url.searchParams.get("section");
      // 权限矩阵的 IAM 取数按 source 路由（db 模式不读运行期未使用的 iam.json）
      const iam = await loadCockpitIam(projectDir);
      const snapshot: CockpitSnapshot = buildSnapshot(projectDir, { now: options.now, workbenchUrl: options.workbenchUrl, iam });
      if (section && isSection(section)) {
        sendJson(response, 200, { ok: true, generatedAt: snapshot.generatedAt, section, data: snapshot[section], problems: snapshot.problems });
        return true;
      }
      sendJson(response, 200, { ok: true, snapshot });
      return true;
    }

    const pageMatch = pathname.match(/^\/api\/cockpit\/page\/([^/]+)$/);
    if (pageMatch) {
      if (method !== "GET") return methodNotAllowed(response, ["GET"]);
      let pageId: string;
      try {
        pageId = decodeURIComponent(pageMatch[1]!);
      } catch {
        sendJson(response, 400, { ok: false, error: "PAGE_READ_FAILED", problems: ["页面 id 不是合法 URL 编码"] });
        return true;
      }
      const page = readPageDetail(projectDir, pageId);
      if (!page.ok) {
        sendJson(response, page.status, { ok: false, error: "PAGE_READ_FAILED", problems: page.problems });
        return true;
      }
      sendJson(response, 200, { ok: true, detail: page.detail });
      return true;
    }

    if (pathname === "/api/attention") {
      if (method !== "GET") return methodNotAllowed(response, ["GET"]);
      // 注意力是派生视图（提案状态 + 目标文件现状的投影），不落盘、无副作用
      sendJson(response, 200, { ok: true, ...attentionItems(projectDir) });
      return true;
    }

    if (pathname === "/api/proposals") {
      if (method !== "GET") return methodNotAllowed(response, ["GET"]);
      // 台账只读：gaps + requirements 一份表，叠上 outbox 的排队状态。
      // 提交动作不在这里——签名会用本机 ed25519 私钥，走 Pro 的写入口（带令牌 + 二次确认）。
      const ledger = readProposalLedger(projectDir);
      sendJson(response, 200, { ok: ledger.problems.length === 0, ...ledger });
      return true;
    }

    if (pathname === "/api/changes") {
      if (method === "GET") {
        const reply = handleChangeList(caller, Object.fromEntries(url.searchParams.entries()));
        sendJson(response, reply.status, reply.body);
        return true;
      }
      if (method === "POST") {
        if (!isJson(request)) return requireJson(response);
        const body = await readBody(request);
        if (!body.ok) {
          sendJson(response, body.code, { ok: false, error: "PAYLOAD_TOO_LARGE", problems: [body.message] });
          return true;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.text);
        } catch (error) {
          sendJson(response, 400, {
            ok: false,
            error: "BAD_JSON",
            problems: [`请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`],
          });
          return true;
        }
        const reply = handleChangeCreate({ ...caller, bytes: body.bytes }, parsed);
        sendJson(response, reply.status, reply.body);
        return true;
      }
      return methodNotAllowed(response, ["GET", "POST"]);
    }

    const changeMatch = pathname.match(/^\/api\/changes\/([^/]+)(\/decision)?$/);
    if (changeMatch) {
      const id = changeMatch[1];
      const isDecision = Boolean(changeMatch[2]);
      if (!isDecision) {
        if (method !== "GET") return methodNotAllowed(response, ["GET"]);
        const reply = handleChangeGet(caller, id);
        sendJson(response, reply.status, reply.body);
        return true;
      }
      if (method !== "POST") return methodNotAllowed(response, ["POST"]);
      if (!isJson(request)) return requireJson(response);
      const body = await readBody(request);
      if (!body.ok) {
        sendJson(response, body.code, { ok: false, error: "PAYLOAD_TOO_LARGE", problems: [body.message] });
        return true;
      }
      let parsed: unknown;
      try {
        parsed = body.text.trim() === "" ? {} : JSON.parse(body.text);
      } catch (error) {
        sendJson(response, 400, {
          ok: false,
          error: "BAD_JSON",
          problems: [`请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`],
        });
        return true;
      }
      const reply = handleChangeDecision({ ...caller, bytes: body.bytes }, id, parsed);
      sendJson(response, reply.status, reply.body);
      return true;
    }

    sendJson(response, 404, { ok: false, error: "NOT_FOUND", problems: [`没有这个端点：${method} ${pathname}`] });
    return true;
  };
}

function isSection(value: string): value is CockpitSection {
  return ["overview", "pages", "logic", "data", "permissions", "release"].includes(value);
}

function isJson(request: IncomingMessage): boolean {
  const type = request.headers["content-type"];
  return typeof type === "string" && type.toLowerCase().includes("application/json");
}

function requireJson(response: ServerResponse): true {
  sendJson(response, 415, {
    ok: false,
    error: "UNSUPPORTED_MEDIA_TYPE",
    problems: ["POST 必须带 content-type: application/json（跨站表单构造不出这个类型）"],
  });
  return true;
}

function methodNotAllowed(response: ServerResponse, allowed: string[]): true {
  response.setHeader("allow", allowed.join(", "));
  sendJson(response, 405, { ok: false, error: "METHOD_NOT_ALLOWED", problems: [`只接受 ${allowed.join(" / ")}`] });
  return true;
}

export interface CockpitServerOptions extends CockpitHandlerOptions {
  /** 0 = 随机端口（契约测试用） */
  port?: number;
}

export interface CockpitServerHandle {
  server: Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

/** 起一个只听 127.0.0.1 的 sidecar */
export function startCockpitServer(options: CockpitServerOptions): Promise<CockpitServerHandle> {
  const handler = createCockpitHandler(options);
  const server = createServer((request, response) => {
    void handler(request, response).catch((error: unknown) => {
      // 不把堆栈回给调用方：可能含项目绝对路径；日志留一份
      console.error(`[cockpit] 处理 ${request.method} ${request.url} 失败：`, error);
      if (!response.headersSent) {
        sendJson(response, 500, {
          ok: false,
          error: "INTERNAL",
          problems: [error instanceof Error ? error.message : String(error)],
        });
      } else {
        response.end();
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // host 写死：不提供参数，也就不存在「配错了绑到 0.0.0.0」的可能
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : (options.port ?? 0);
      resolve({
        server,
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
