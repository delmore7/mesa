/**
 * 应用间通讯的对端清单（`.modu/apps.json`）与解析结果。
 *
 * 用途（req-20261101-distributed-app-binding S3）：
 *  - **出站**：集成 `kind:"app"` 调另一个应用的命令 → 需要对方的 baseUrl 与服务令牌引用；
 *  - **入站**：对方拿服务令牌调我们的命令 → 需要「哪个令牌 = 哪个应用」以及它被允许调哪些命令。
 *
 * 纪律：
 *  - 凭据只存**引用名**（tokenRef），值从该应用自己的 env 解析（铁律 1/7）；解析不到就报错，不发空 token。
 *  - 只读、启动期加载一次；形状不对直接失败（不半启动、不猜）。
 *  - 入站不引入「内网信任」分支：令牌必须命中声明，且命令必须在 allowCommands 里。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { SecretStore } from "./secretStore.ts";

export interface PeerOutbound {
  baseUrl: string;
  /**
   * 令牌引用名（`.modu/apps.json` 的 `outbound.tokenRef`）。**出站调用时**经凭据后端解析
   * （S.secrets P2：env 默认 / file / http KMS 兼容），解析不到明确报错、绝不发空 token。
   */
  tokenRef?: string;
  /**
   * 启动期从本应用 env 解析到的令牌（兼容旧行为；仅在没有传 SecretStore 的调用路径使用）。
   * 配了 http/file 凭据后端时这里为空——真正的值在 `callPeerCommand` 里异步取。
   */
  token?: string;
}

export interface PeerInbound {
  peer: string;
  /** 对方发来的令牌（从本应用 env 解析） */
  token: string;
  /** 允许对方调用的命令 id（`*` = 全部，仅限本地演示；生产应逐一列） */
  allowCommands: string[];
}

export interface ResolvedPeers {
  outbound: Map<string, PeerOutbound>;
  inbound: PeerInbound[];
}

interface PeerFileEntry {
  id?: unknown;
  baseUrl?: unknown;
  outbound?: { tokenRef?: unknown };
  inbound?: { tokenRef?: unknown; allowCommands?: unknown };
}

/**
 * 读 `.modu/apps.json`。文件不存在 → 无对端（空清单，不报错）。
 * 形状错误 → 抛错（启动失败优于「悄悄不生效」）。
 */
export function loadPeerApps(projectDir: string | undefined): PeerFileEntry[] {
  if (!projectDir) return [];
  const file = path.join(projectDir, ".modu", "apps.json");
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`.modu/apps.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { apps?: unknown })?.apps;
  if (!Array.isArray(list)) throw new Error(".modu/apps.json 必须是数组或 { apps: [...] }");
  return list as PeerFileEntry[];
}

/**
 * 解析成运行时结构：出站按 id 建表；入站把「令牌 → 应用」展开成可匹配列表。
 * 同 id 重复、baseUrl 非 http(s)、allowCommands 非数组 → 抛错。
 */
export function resolvePeers(entries: PeerFileEntry[], env: NodeJS.ProcessEnv): ResolvedPeers {
  const outbound = new Map<string, PeerOutbound>();
  const inbound: PeerInbound[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) throw new Error(".modu/apps.json 有条目缺 id");
    if (seen.has(id)) throw new Error(`.modu/apps.json 的 peer id 重复：${id}`);
    seen.add(id);

    const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl.trim().replace(/\/+$/, "") : "";
    if (baseUrl && !/^https?:\/\//.test(baseUrl)) {
      throw new Error(`.modu/apps.json 的 ${id}.baseUrl 必须是 http(s) URL`);
    }
    if (baseUrl) {
      const tokenRef = typeof entry.outbound?.tokenRef === "string" ? entry.outbound.tokenRef : undefined;
      const token = tokenRef ? env[tokenRef] : undefined;
      // tokenRef 声明了但解析不到：保留 peer 但 token 缺失，出站调用时经凭据后端再解析一次；
      // 仍拿不到就明确报错（不静默发空 token）。启动期 env 值保留，兼容不传 SecretStore 的旧调用。
      outbound.set(id, tokenRef ? { baseUrl, tokenRef, ...(token !== undefined ? { token } : {}) } : { baseUrl, token });
    }

    const inboundRef = typeof entry.inbound?.tokenRef === "string" ? entry.inbound.tokenRef : undefined;
    const inboundToken = inboundRef ? env[inboundRef] : undefined;
    if (inboundToken) {
      const allow = entry.inbound?.allowCommands;
      if (!Array.isArray(allow) || !allow.every((item) => typeof item === "string")) {
        throw new Error(`.modu/apps.json 的 ${id}.inbound.allowCommands 必须是字符串数组`);
      }
      inbound.push({ peer: id, token: inboundToken, allowCommands: allow as string[] });
    }
  }

  return { outbound, inbound };
}

/**
 * kind:"app" 的集成执行器：把 args 当业务输入，调对端命令。
 * 失败态沿用 IntegrationRunner 的三档（error / timeout / http_error），并带上 traceId 便于两端对账。
 */
export async function callPeerCommand(
  peers: Map<string, PeerOutbound> | undefined,
  spec: { id: string; app?: string; command?: string },
  args: Record<string, unknown>,
  timeoutMs: number,
  /**
   * 凭据后端（S.secrets P2）：出站令牌解析走 env/file/http 同一套语义。
   * 不传 → 沿用启动期 env 解析的 `peer.token`（旧行为，门禁/独立调用方用）。
   */
  secrets?: SecretStore,
): Promise<{ ok: boolean; status: "ok" | "timeout" | "http_error" | "error"; response: unknown }> {
  const peerId = spec.app ?? "";
  const command = spec.command ?? "";
  if (!peerId || !command) {
    return { ok: false, status: "error", response: { message: `集成 ${spec.id} 是 kind:"app"，缺 app/command` } };
  }
  const peer = peers?.get(peerId);
  if (!peer) {
    return { ok: false, status: "error", response: { message: `对端应用 ${peerId} 未在 .modu/apps.json 声明` } };
  }
  let token = peer.token;
  if (secrets && peer.tokenRef) {
    const resolved = await secrets.resolve(peer.tokenRef);
    if (!resolved.ok) {
      /*
       * env 后端「值缺失」的错误信息与旧版逐字一致（运维脚本/门禁按原文匹配）；
       * file/http 后端失败时带上结构化错误码与 ref 名——绝不把凭据值/后端地址写进错误。
       */
      const envMissing = resolved.error.code === "SECRET_UNAVAILABLE" && resolved.error.backend === "env";
      return {
        ok: false,
        status: "error",
        response: {
          message: envMissing
            ? `对端 ${peerId} 的出站令牌未解析（检查 outbound.tokenRef 与环境变量；绝不发空 token）`
            : `对端 ${peerId} 的出站令牌解析失败：${resolved.error.message}（绝不发空 token）`,
        },
      };
    }
    token = resolved.value;
  }
  if (!token) {
    return {
      ok: false,
      status: "error",
      response: { message: `对端 ${peerId} 的出站令牌未解析（检查 outbound.tokenRef 与环境变量；绝不发空 token）` },
    };
  }
  const traceId = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `trace-${Date.now()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${peer.baseUrl}/api/cmd/${encodeURIComponent(command)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "x-modu-trace": traceId,
      },
      body: JSON.stringify({ input: args, source: "api" }),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      /* 非 JSON 原样返回 */
    }
    const body = payload as { ok?: unknown } | undefined;
    const businessOk = body === null || typeof body !== "object" ? true : body.ok !== false;
    return {
      ok: response.ok && businessOk,
      status: response.ok && businessOk ? "ok" : "http_error",
      response: { traceId, status: response.status, body: payload },
    };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: aborted ? "timeout" : "error",
      response: { traceId, message: error instanceof Error ? error.message : String(error) },
    };
  } finally {
    clearTimeout(timer);
  }
}

