/**
 * 服务端个人偏好适配器（保存视图 v1）：GET/PUT /api/prefs/:key。
 *
 * 失败不抛：调 `load` 拿不到就返回 undefined（runtime 会退回 localStorage），
 * `save` 失败由 runtime 兜底写本地——偏好不是业务写入，不该把页面卡死。
 */
import { getServerUrl, getToken } from "./config.ts";
import { appApiPrefix } from "../datasources/proxyProvider.ts";
import type { PrefsAdapter } from "../spec/prefs.ts";

export interface ServerPrefsOptions {
  baseUrl?: () => string;
  token?: () => string | undefined;
  fetchImpl?: typeof fetch;
}

export function createServerPrefs(options: ServerPrefsOptions = {}): PrefsAdapter {
  const baseUrl = options.baseUrl ?? getServerUrl;
  const token = options.token ?? getToken;
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  const request = async (key: string, init?: RequestInit): Promise<Response | undefined> => {
    const base = baseUrl().replace(/\/+$/, "");
    if (!base) return undefined;
    const headers: Record<string, string> = { accept: "application/json", ...(init?.headers as Record<string, string> | undefined) };
    const jwt = token();
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    try {
      return await doFetch(`${base}${appApiPrefix()}/prefs/${encodeURIComponent(key)}`, { ...init, headers });
    } catch {
      return undefined;
    }
  };

  return {
    async load(key) {
      const response = await request(key);
      if (!response?.ok) return undefined;
      const body = (await response.json().catch(() => ({}))) as { ok?: unknown; value?: unknown };
      return body.ok === true ? body.value : undefined;
    },
    async save(key, value) {
      const response = await request(key, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value }),
      });
      if (!response?.ok) throw new Error(`偏好保存失败：HTTP ${response?.status ?? "unreachable"}`);
    },
  };
}
