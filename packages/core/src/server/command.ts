/**
 * 业务命令的浏览器执行器（workbench 端）。
 *
 * 契约来源：business-logic.md §3.4 —— 命令的**权威执行位置在服务端**，
 * 前端只负责把 `command.invoke` 转发到 `POST /api/cmd/<name>`，不解释业务、不本地兜底。
 *
 * 与 studio 的 mock 执行器是同一接口（{ok,data,error}），所以页面 spec 不需要分叉。
 *
 * 关键行为：
 * - 未配置 server（纯浏览器模式）→ 明确 `SERVER_NOT_CONFIGURED`，不静默 no-op；
 * - 401 → `UNAUTHORIZED` 并清 token（触发重新登录），不把「没登录」当成业务失败；
 * - 不自动重试：命令可能扣费/写库，重试必须由人再点一次（outbox 才是自动重试通道）。
 */
import { clearToken, getServerUrl, getToken } from "./config.ts";
import { commandApiPrefix } from "../datasources/proxyProvider.ts";
import { clearServerUnauthorized, markServerUnauthorized } from "./authState.ts";

export interface ServerCommandResult {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

export interface CommandRunnerOptions {
  /** 测试注入；缺省走全局 fetch */
  fetchImpl?: typeof fetch;
  /** 取当前绑定地址（缺省读启动期解析结果） */
  baseUrl?: () => string;
  token?: () => string | undefined;
  onUnauthorized?: () => void;
}

type CommandRunner = (command: string, input: Record<string, unknown>) => Promise<ServerCommandResult>;

export function createServerCommandRunner(options: CommandRunnerOptions = {}): CommandRunner {
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const baseUrl = options.baseUrl ?? getServerUrl;
  const token = options.token ?? getToken;
  const onUnauthorized = options.onUnauthorized ?? clearToken;

  return async (command, input) => {
    const base = baseUrl().replace(/\/+$/, "");
    if (!base) {
      return {
        ok: false,
        error: {
          code: "SERVER_NOT_CONFIGURED",
          message: "未连接 modu server（纯浏览器模式）：命令不执行。用 ?server=<地址> 指向 serve 实例。",
        },
      };
    }
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    const jwt = token();
    if (jwt) headers.authorization = `Bearer ${jwt}`;

    let response: Response;
    try {
      response = await doFetch(`${base}${commandApiPrefix()}/${encodeURIComponent(command)}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input, source: "ui" }),
      });
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "SERVER_UNREACHABLE",
          message: `server 不可达：${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }

    if (response.status === 401) {
      onUnauthorized();
      markServerUnauthorized();
      return { ok: false, error: { code: "UNAUTHORIZED", message: "未登录或登录已过期，请重新登录后再执行。" } };
    }
    clearServerUnauthorized();

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (parsed !== null && typeof parsed === "object") {
      const body = parsed as { ok?: unknown; data?: unknown; error?: { code?: string; message?: string } };
      if (typeof body.ok === "boolean") {
        return body.ok
          ? { ok: true, data: body.data }
          : {
              ok: false,
              error: {
                code: typeof body.error?.code === "string" ? body.error.code : `HTTP_${response.status}`,
                message: typeof body.error?.message === "string" ? body.error.message : "命令被拒绝",
              },
            };
      }
    }
    return {
      ok: false,
      error: {
        code: `HTTP_${response.status}`,
        message: `命令响应不是约定形状（HTTP ${response.status}）：${text.slice(0, 200)}`,
      },
    };
  };
}

/**
 * 声明式审批发起（approval G5）：把 spec 的 approval.submit 转发到
 * POST /api/approvals/:definitionId/submit。权威执行位置在服务端引擎
 * （resourceStateWhen/去重/when-读行都在引擎）；失败不本地兜底。
 */
export function createServerApprovalSubmitter(options: CommandRunnerOptions = {}) {
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const baseUrl = options.baseUrl ?? getServerUrl;
  const token = options.token ?? getToken;
  const onUnauthorized = options.onUnauthorized ?? clearToken;
  return async (definition: string, resourceId: string, payload: Record<string, unknown>): Promise<ServerCommandResult> => {
    const base = baseUrl().replace(/\/+$/, "");
    if (!base) return { ok: false, error: { code: "SERVER_NOT_CONFIGURED", message: "未连接 modu server：审批不发起" } };
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    const jwt = token();
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    try {
      const response = await doFetch(`${base}${commandApiPrefix()}/approvals/${encodeURIComponent(definition)}/submit`, {
        method: "POST",
        headers,
        body: JSON.stringify({ resourceId, payload }),
      });
      if (response.status === 401) {
        onUnauthorized();
        markServerUnauthorized();
        return { ok: false, error: { code: "UNAUTHORIZED", message: "登录已过期" } };
      }
      const body = (await response.json().catch(() => undefined)) as { ok?: boolean; id?: string; error?: { code?: string; message?: string } } | undefined;
      if (!response.ok || body?.ok !== true) {
        return {
          ok: false,
          error: {
            code: typeof body?.error?.code === "string" && body.error.code !== "" ? body.error.code : `HTTP_${response.status}`,
            message: typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : "审批发起失败",
          },
        };
      }
      return { ok: true, data: { id: body.id } };
    } catch (error) {
      return { ok: false, error: { code: "SERVER_UNREACHABLE", message: `server 不可达：${error instanceof Error ? error.message : String(error)}` } };
    }
  };
}

/**
 * 页面 notify 指定收件人时的站内信投递器（workbench 端）。
 * 与命令执行器同一个 server 绑定/令牌；失败不回退成本地 toast，避免「以为发了」。
 */
export function createServerNotificationSender(options: CommandRunnerOptions = {}) {
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const baseUrl = options.baseUrl ?? getServerUrl;
  const token = options.token ?? getToken;
  const onUnauthorized = options.onUnauthorized ?? clearToken;
  return async (input: { to: string; title: string; kind?: string }): Promise<{ ok: boolean; error?: { code?: string; message?: string } }> => {
    const base = baseUrl().replace(/\/+$/, "");
    if (!base) return { ok: false, error: { code: "SERVER_NOT_CONFIGURED", message: "未连接 modu server：站内信不投递" } };
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    const jwt = token();
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    try {
      const response = await doFetch(`${base}${commandApiPrefix()}/notifications/send`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      });
      if (response.status === 401) {
        onUnauthorized();
        markServerUnauthorized();
        return { ok: false, error: { code: "UNAUTHORIZED", message: "登录已过期" } };
      }
      const body = (await response.json().catch(() => undefined)) as { ok?: boolean; error?: { code?: string; message?: string } } | undefined;
      if (!response.ok || body?.ok === false) return { ok: false, error: body?.error ?? { code: `HTTP_${response.status}`, message: "站内信投递失败" } };
      return { ok: true };
    } catch (error) {
      return { ok: false, error: { code: "SERVER_UNREACHABLE", message: `server 不可达：${error instanceof Error ? error.message : String(error)}` } };
    }
  };
}

/** 记录分享：workbench 注入的 POST /api/share 调用；失败明确返回，不本地伪造链接。 */
export function createServerShareSender(options: CommandRunnerOptions = {}) {
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const baseUrl = options.baseUrl ?? getServerUrl;
  const token = options.token ?? getToken;
  const onUnauthorized = options.onUnauthorized ?? clearToken;
  return async (input: { dataSource?: string; resource: string; recordId: string; expiresAt?: string }): Promise<{ ok: boolean; token?: string; pageUrl?: string; error?: { code?: string; message?: string } }> => {
    const base = baseUrl().replace(/\/+$/, "");
    if (!base) return { ok: false, error: { code: "SERVER_NOT_CONFIGURED", message: "未连接 modu server：无法创建分享" } };
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    const jwt = token();
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    try {
      const response = await doFetch(`${base}${commandApiPrefix()}/share`, { method: "POST", headers, body: JSON.stringify(input) });
      if (response.status === 401) {
        onUnauthorized();
        markServerUnauthorized();
        return { ok: false, error: { code: "UNAUTHORIZED", message: "登录已过期" } };
      }
      const body = (await response.json().catch(() => undefined)) as { ok?: boolean; token?: string; pageUrl?: string; error?: { code?: string; message?: string } } | undefined;
      if (!response.ok || body?.ok !== true) return { ok: false, error: body?.error ?? { code: `HTTP_${response.status}`, message: "创建分享失败" } };
      return { ok: true, ...(body.token ? { token: body.token } : {}), ...(body.pageUrl ? { pageUrl: body.pageUrl } : {}) };
    } catch (error) {
      return { ok: false, error: { code: "SERVER_UNREACHABLE", message: `server 不可达：${error instanceof Error ? error.message : String(error)}` } };
    }
  };
}
