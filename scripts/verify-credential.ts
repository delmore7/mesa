/**
 * 凭据链路契约：`resolveCredential()` 的优先级与回退 + 凭据后端抽象（S.secrets P2）。
 *
 *   node --no-warnings scripts/verify-credential.ts
 *
 * 为什么单独一个脚本（不并入 verify:provider）：
 * verify:provider 需要真实数据源可达（会 401/超时），这个脚本零网络、纯函数，
 * 因此能进 CI 与本地快速门禁。
 *
 * 背景（真实事故）：`supabase/client.ts` 曾经只认 `appConfig.token`（构建期变量），
 * 于是「凭据只存引用」（VITE_PG_TOKEN_REF + window.__MODU_ENV__）在数据面失效 ——
 * 配置看起来生效了，实际请求仍匿名，PostgREST 返回 401 Anonymous access is disabled。
 * 这个脚本锁住那条链路。
 *
 * 第二段（P2）：`modu-server/src/secretStore.ts` 的三种后端（env 默认 / file / http KMS 兼容）。
 * 断言重点全是**静默失败**形态：结构化的错误码、凭据值不泄露、缓存命中不重复请求、
 * 失败不缓存（否则一次抖动要等一整个 TTL）、非法配置明确报错而不是静默退回匿名。
 * 零外网：假 KMS 是 127.0.0.1 上的临时 HTTP 服务。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveCredential } from "../packages/core/src/config.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`  ✗ ${name} -> ${detail}`);
  }
}

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`  ✗ ${name} -> ${detail}`);
  }
}

console.log("凭据链路契约（resolveCredential）");

check("构建期 token 优先", () => {
  const result = resolveCredential({
    token: "build-token",
    ref: "MODU_PG_TOKEN",
    runtime: { MODU_PG_TOKEN: "runtime-token" },
  });
  assert.equal(result.authorization, "Bearer build-token");
  assert.equal(result.source, "build");
});

check("只有引用名 + 运行时注入 → 生效（这是事故里失效的那条路）", () => {
  const result = resolveCredential({
    ref: "MODU_PG_TOKEN",
    runtime: { MODU_PG_TOKEN: "runtime-token" },
  });
  assert.equal(result.authorization, "Bearer runtime-token");
  assert.equal(result.source, "runtime");
});

check("运行时缺失时回退到同名构建期 env 键", () => {
  const result = resolveCredential({
    ref: "MODU_PG_TOKEN",
    env: { MODU_PG_TOKEN: "env-token" },
  });
  assert.equal(result.authorization, "Bearer env-token");
  assert.equal(result.source, "env");
});

check("有引用名但值缺失 → 空结果，不伪造 Authorization", () => {
  const result = resolveCredential({ ref: "MODU_PG_TOKEN" });
  assert.equal(result.authorization, undefined);
  assert.equal(result.source, undefined);
});

check("两者都未配置 → 空结果（匿名请求，交由服务端 401）", () => {
  assert.deepEqual(resolveCredential({}), {});
});

check("空字符串不被当成有效凭据（避免发出 `Bearer ` 空头）", () => {
  const result = resolveCredential({
    token: "",
    ref: "MODU_PG_TOKEN",
    runtime: { MODU_PG_TOKEN: "" },
    env: { MODU_PG_TOKEN: "" },
  });
  assert.equal(result.authorization, undefined);
});

// ---------------------------------------------------------------- 凭据后端抽象（S.secrets P2）
//
// 假 KMS：127.0.0.1 上的临时 HTTP 服务（Vault 兼容形状 `/v1/secret?name=<ref>` → `{value}`）。
// 断言纪律：**凭据值不许出现在任何错误信息/日志/stdout 里**——这是本段的第二条主线。

console.log("凭据后端抽象（secretStore：env / file / http KMS 兼容）");

const SECRET_VALUE = "kms-secret-value-do-not-leak";
const KMS_TOKEN = "kms-bearer-token-do-not-leak";
const kmsRequests: Array<{ path: string; name: string | null; authorization: string | undefined }> = [];
const kms = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const name = url.searchParams.get("name");
  kmsRequests.push({ path: url.pathname, name, authorization: request.headers.authorization });
  if (url.pathname === "/resource") {
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  // 数据代理转发目标（dataProxy.tokenRef 链路）：返回一行数组即算成功读取
  if (url.pathname.startsWith("/rest/")) {
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify([{ id: 1, name: "kms-row" }]));
    return;
  }
  // 应用间出站调用目标（kind:"app" → POST /api/cmd/<command>）
  if (url.pathname.startsWith("/api/cmd/")) {
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: { pong: true } }));
    return;
  }
  if (url.pathname !== "/v1/secret") {
    response.statusCode = 404;
    response.end("{}");
    return;
  }
  const json = () => response.setHeader("content-type", "application/json");
  switch (name) {
    case "auth-ok":
      json();
      response.end(JSON.stringify({ value: SECRET_VALUE }));
      return;
    case "missing":
      response.statusCode = 404;
      response.end("{}");
      return;
    case "forbidden":
      response.statusCode = 403;
      response.end("{}");
      return;
    case "boom":
      response.statusCode = 500;
      response.end("{}");
      return;
    case "bad-json":
      json();
      response.end("not-json");
      return;
    case "empty":
      json();
      response.end(JSON.stringify({ value: "" }));
      return;
    case "slow":
      // 不响应：等客户端 AbortController 超时（时间短，门禁不会真等 5s）
      return;
    default:
      response.statusCode = 404;
      response.end("{}");
  }
});
await new Promise<void>((resolve) => kms.listen(0, "127.0.0.1", () => resolve()));
const kmsPort = (kms.address() as { port: number }).port;
const kmsBase = `http://127.0.0.1:${kmsPort}`;

const secretStoreModule = pathToFileURL(path.resolve(import.meta.dirname, "..", "modu-server", "src", "secretStore.ts")).href;
const secretStore = (await import(secretStoreModule)) as {
  createSecretStore: (
    env: Record<string, string | undefined>,
    options?: Record<string, unknown>,
  ) => {
    backend: string;
    resolve: (ref: string) => Promise<
      | { ok: true; value: string; source: string }
      | { ok: false; error: { code: string; message: string; backend: string } }
    >;
    clearCache: () => void;
    stats: () => { backend: string; hits: number; misses: number; fetches: number; cached: number };
  };
};

/** 把 stdout 的写入抓一份（验证「值不进日志/stdout」用） */
const capturedStdout: string[] = [];
const originalWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
  capturedStdout.push(String(chunk));
  return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

const leakTexts: string[] = [];
const collectLeak = (text: string): void => {
  leakTexts.push(text);
};

try {
  const httpEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
    MODU_SECRET_BACKEND: `http:${kmsBase}`,
    MODU_SECRET_HTTP_TOKEN: KMS_TOKEN,
    MODU_SECRET_CACHE_TTL_MS: "0",
    ...overrides,
  });

  await checkAsync("http 后端能取到值（GET /v1/secret?name=<ref>）", async () => {
    const before = kmsRequests.length;
    const store = secretStore.createSecretStore(httpEnv());
    const result = await store.resolve("auth-ok");
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.value, SECRET_VALUE);
    assert.equal(result.ok && result.source, "http");
    const request = kmsRequests[before];
    assert.equal(request?.path, "/v1/secret");
    assert.equal(request?.name, "auth-ok");
  });

  await checkAsync("http 后端带 Bearer token（token 只从 env 读）", async () => {
    const store = secretStore.createSecretStore(httpEnv());
    await store.resolve("auth-ok");
    assert.equal(kmsRequests.at(-1)?.authorization, `Bearer ${KMS_TOKEN}`);
  });

  await checkAsync("404 → SECRET_UNAVAILABLE（结构化错误码）", async () => {
    const store = secretStore.createSecretStore(httpEnv());
    const result = await store.resolve("missing");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "SECRET_UNAVAILABLE");
      collectLeak(result.error.message);
    }
  });

  await checkAsync("401/403 → SECRET_UNAUTHORIZED", async () => {
    const result = await secretStore.createSecretStore(httpEnv()).resolve("forbidden");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "SECRET_UNAUTHORIZED");
      collectLeak(result.error.message);
    }
  });

  await checkAsync("5xx → SECRET_BACKEND_ERROR", async () => {
    const result = await secretStore.createSecretStore(httpEnv()).resolve("boom");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "SECRET_BACKEND_ERROR");
      collectLeak(result.error.message);
    }
  });

  await checkAsync("超时 → SECRET_TIMEOUT（非 throw）", async () => {
    const store = secretStore.createSecretStore(httpEnv({ MODU_SECRET_HTTP_TIMEOUT_MS: "120" }));
    const startedAt = Date.now();
    const result = await store.resolve("slow");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "SECRET_TIMEOUT");
      collectLeak(result.error.message);
    }
    assert.ok(Date.now() - startedAt < 3000, "超时没有按 MODU_SECRET_HTTP_TIMEOUT_MS 生效");
  });

  await checkAsync("200 非 JSON / 空 value → SECRET_RESPONSE_INVALID（不把空凭据当有效）", async () => {
    const store = secretStore.createSecretStore(httpEnv());
    const bad = await store.resolve("bad-json");
    const empty = await store.resolve("empty");
    assert.equal(bad.ok, false);
    assert.equal(empty.ok, false);
    if (!bad.ok) {
      assert.equal(bad.error.code, "SECRET_RESPONSE_INVALID");
      collectLeak(bad.error.message);
    }
    if (!empty.ok) assert.equal(empty.error.code, "SECRET_RESPONSE_INVALID");
  });

  await checkAsync("错误信息只含 ref 名、不含凭据值/token/后端地址", async () => {
    const joined = leakTexts.join("\n");
    assert.ok(joined.includes("missing") || joined.includes("boom"), "错误信息应包含 ref 名，便于排障");
    assert.ok(!joined.includes(SECRET_VALUE), "错误信息里出现了凭据值");
    assert.ok(!joined.includes(KMS_TOKEN), "错误信息里出现了后端 token");
    assert.ok(!joined.includes(kmsBase), "错误信息里出现了后端地址");
  });

  await checkAsync("缓存命中不再请求后端（count 不变 + stats.hits）", async () => {
    let clock = 1_700_000_000_000;
    const store = secretStore.createSecretStore(httpEnv({ MODU_SECRET_CACHE_TTL_MS: "60000" }), { now: () => clock });
    const before = kmsRequests.length;
    const first = await store.resolve("auth-ok");
    const middle = kmsRequests.length;
    const second = await store.resolve("auth-ok");
    assert.equal(first.ok && first.source, "http");
    assert.equal(second.ok && second.source, "cache");
    assert.equal(middle - before, 1, "首次应发一次请求");
    assert.equal(kmsRequests.length - before, 1, "缓存命中不应再发请求");
    assert.equal(store.stats().hits, 1);
    clock += 60_001;
    const third = await store.resolve("auth-ok");
    assert.equal(third.ok && third.source, "http");
    assert.equal(kmsRequests.length - before, 2, "TTL 过期后应重新请求");
  });

  await checkAsync("TTL=0 不缓存（每次请求后端）", async () => {
    const store = secretStore.createSecretStore(httpEnv({ MODU_SECRET_CACHE_TTL_MS: "0" }));
    const before = kmsRequests.length;
    await store.resolve("auth-ok");
    await store.resolve("auth-ok");
    assert.equal(kmsRequests.length - before, 2);
  });

  await checkAsync("失败不缓存（404 连续两次 = 两次请求）", async () => {
    const store = secretStore.createSecretStore(httpEnv({ MODU_SECRET_CACHE_TTL_MS: "60000" }));
    const before = kmsRequests.length;
    await store.resolve("missing");
    await store.resolve("missing");
    assert.equal(kmsRequests.length - before, 2);
  });

  await checkAsync("MODU_SECRET_BACKEND 非法 → SECRET_BACKEND_INVALID（明确报错，不静默退回匿名）", async () => {
    const store = secretStore.createSecretStore({ MODU_SECRET_BACKEND: "ftp://kms.internal" });
    const result = await store.resolve("anything");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "SECRET_BACKEND_INVALID");
      collectLeak(result.error.message);
    }
    assert.equal(store.backend, "invalid");
  });

  await checkAsync("http 后端缺 MODU_SECRET_HTTP_TOKEN → 拒绝匿名访问（且不发请求）", async () => {
    const before = kmsRequests.length;
    const store = secretStore.createSecretStore({ MODU_SECRET_BACKEND: `http:${kmsBase}`, MODU_SECRET_HTTP_TOKEN: "" });
    const result = await store.resolve("auth-ok");
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "SECRET_BACKEND_INVALID");
    assert.equal(kmsRequests.length, before, "缺 token 时不应把请求发出去");
  });

  await checkAsync("默认 env 后端行为不变（值与错误信息逐字一致）", async () => {
    const store = secretStore.createSecretStore({ MODU_SECRET_TEST_VALUE: "plain-env-value" }, { fetchImpl: (() => Promise.reject(new Error("不应出网"))) as typeof fetch });
    const hit = await store.resolve("MODU_SECRET_TEST_VALUE");
    assert.equal(hit.ok && hit.value, "plain-env-value");
    assert.equal(hit.ok && hit.source, "env");
    const missing = await store.resolve("MODU_SECRET_NOT_SET");
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.error.code, "SECRET_UNAVAILABLE");
      assert.equal(missing.error.message, "凭据引用 MODU_SECRET_NOT_SET 未在服务端环境解析");
    }
  });

  await checkAsync("file 后端：目录内 <ref> 文件 + <REF>_FILE 约定 + 尾部换行 + 空文件", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "modu-secret-"));
    try {
      writeFileSync(path.join(dir, "FILE_REF"), "file-secret-value\n");
      const env = secretStore.createSecretStore({ MODU_SECRET_BACKEND: "file", MODU_SECRET_FILE_DIR: dir, MODU_SECRET_CACHE_TTL_MS: "0" });
      const fromDir = await env.resolve("FILE_REF");
      assert.equal(fromDir.ok && fromDir.value, "file-secret-value");
      assert.equal(fromDir.ok && fromDir.source, "file");

      const byFileEnv = path.join(dir, "custom.key");
      writeFileSync(byFileEnv, "custom-file-value\n");
      const envFile = secretStore.createSecretStore({ MODU_SECRET_BACKEND: "file", FILE_REF_FILE: byFileEnv });
      const fromFileEnv = await envFile.resolve("FILE_REF");
      assert.equal(fromFileEnv.ok && fromFileEnv.value, "custom-file-value");

      writeFileSync(path.join(dir, "EMPTY_REF"), "\n");
      const empty = await secretStore.createSecretStore({ MODU_SECRET_BACKEND: "file", MODU_SECRET_FILE_DIR: dir }).resolve("EMPTY_REF");
      assert.equal(empty.ok, false);
      if (!empty.ok) assert.equal(empty.error.code, "SECRET_UNAVAILABLE");

      const traversal = await secretStore.createSecretStore({ MODU_SECRET_BACKEND: "file", MODU_SECRET_FILE_DIR: dir }).resolve("../../etc/passwd");
      assert.equal(traversal.ok, false);
      if (!traversal.ok) assert.equal(traversal.error.code, "SECRET_BACKEND_INVALID");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await checkAsync("runner 接线：集成调用的 Bearer 来自 http 凭据后端（值不落在错误里）", async () => {
    const logicModule = (await import(pathToFileURL(path.resolve(import.meta.dirname, "..", "modu-server", "src", "logicService.ts")).href)) as {
      createHttpRunner: (env: Record<string, string | undefined>) => (
        spec: unknown,
        args: Record<string, unknown>,
        timeoutMs: number,
      ) => Promise<{ ok: boolean; response: { message?: string } | null }>;
    };
    const runner = logicModule.createHttpRunner(httpEnv());
    const before = kmsRequests.length;
    const ok = await runner(
      { id: "kms.test", kind: "http", effect: "read", method: "GET", endpoint: `${kmsBase}/resource`, auth: { type: "bearer", tokenRef: "auth-ok" } },
      {},
      30_000, // 30s 而非 5s：本断言验接线契约不验时延；I/O 劣化窗口 5s 会被误杀（full run 负载下实测复现）
    );
    assert.equal(ok.ok, true, `runner 失败：${JSON.stringify(ok)}`);
    const calls = kmsRequests.slice(before).filter((item) => item.path === "/resource");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.authorization, `Bearer ${SECRET_VALUE}`);

    const forbidden = await runner(
      { id: "kms.denied", kind: "http", effect: "read", method: "GET", endpoint: `${kmsBase}/resource`, auth: { type: "bearer", tokenRef: "forbidden" } },
      {},
      5000,
    );
    assert.equal(forbidden.ok, false);
    const message = String(forbidden.response?.message ?? "");
    assert.ok(message.includes("forbidden"), `错误信息应含 ref 名：${message}`);
    assert.ok(!message.includes(SECRET_VALUE) && !message.includes(KMS_TOKEN), "错误信息里出现了凭据值/token");
  });

  await checkAsync("数据代理 tokenRef 走 http 凭据后端（Bearer 来自 KMS；失败只含 ref、不含值）", async () => {
    const dataProxyModule = (await import(pathToFileURL(path.resolve(import.meta.dirname, "..", "modu-server", "src", "dataProxy.ts")).href)) as {
      DataProxy: new (deps: Record<string, unknown>) => {
        read: (actor: string, dsId: string, resource: string, query: URLSearchParams) => Promise<{ statusCode: number; rows?: unknown[] }>;
      };
    };
    const dir = mkdtempSync(path.join(tmpdir(), "modu-secret-ds-"));
    try {
      mkdirSync(path.join(dir, ".modu"), { recursive: true });
      writeFileSync(
        path.join(dir, ".modu", "datasources.json"),
        JSON.stringify([
          { id: "ds-kms", kind: "postgrest", label: "KMS 源", baseUrl: `${kmsBase}/rest`, readOnly: true, tokenRef: "auth-ok" },
          { id: "ds-denied", kind: "postgrest", label: "被拒源", baseUrl: `${kmsBase}/rest`, readOnly: true, tokenRef: "forbidden" },
          { id: "ds-missing", kind: "postgrest", label: "缺值源", baseUrl: `${kmsBase}/rest`, readOnly: true, tokenRef: "missing" },
        ]),
      );
      const authorizer = {
        allow: async () => true,
        resourceAllowed: () => true,
        scopeConditions: () => [],
        fieldPolicyFor: () => undefined,
        hiddenFieldsOf: () => new Set<string>(),
        pruneFields: (_resource: string, _actor: string, row: unknown) => row,
      };
      const store = { writeDataAccessLog: async () => undefined };
      const proxy = new dataProxyModule.DataProxy({ projectDir: dir, authorizer, store, env: httpEnv() });

      const before = kmsRequests.length;
      const read = await proxy.read("u-op", "ds-kms", "rows", new URLSearchParams());
      assert.equal(read.statusCode, 200);
      assert.ok(Array.isArray(read.rows));
      const forwarded = kmsRequests.slice(before).find((item) => item.path === "/rest/rows");
      assert.ok(forwarded, "数据代理应把请求转发到 /rest/rows");
      assert.equal(forwarded?.authorization, `Bearer ${SECRET_VALUE}`);

      const failures: Array<{ statusCode?: number; message?: string }> = [];
      for (const dsId of ["ds-denied", "ds-missing"]) {
        try {
          await proxy.read("u-op", dsId, "rows", new URLSearchParams());
        } catch (error) {
          failures.push(error as { statusCode?: number; message?: string });
        }
      }
      assert.equal(failures.length, 2);
      assert.ok(failures.every((item) => item.statusCode === 500));
      assert.ok(String(failures[0]?.message).includes("forbidden"), `错误信息应含 ref 名：${failures[0]?.message}`);
      assert.ok(String(failures[1]?.message).includes("missing"), `错误信息应含 ref 名：${failures[1]?.message}`);
      for (const item of failures) {
        assert.ok(!String(item.message).includes(SECRET_VALUE) && !String(item.message).includes(KMS_TOKEN), "数据代理错误信息泄露凭据/token");
        assert.ok(!String(item.message).includes(kmsBase), "数据代理错误信息泄露后端地址");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await checkAsync("应用间出站 tokenRef 走 http 凭据后端（authorization 来自 KMS；env 缺值信息逐字不变）", async () => {
    const peersModule = (await import(pathToFileURL(path.resolve(import.meta.dirname, "..", "modu-server", "src", "peerApps.ts")).href)) as {
      resolvePeers: (entries: unknown[], env: Record<string, string | undefined>) => {
        outbound: Map<string, { baseUrl: string; token?: string; tokenRef?: string }>;
      };
      callPeerCommand: (
        peers: Map<string, unknown>,
        spec: { id: string; app?: string; command?: string },
        args: Record<string, unknown>,
        timeoutMs: number,
        secrets?: unknown,
      ) => Promise<{ ok: boolean; status: string; response: { message?: string } | null }>;
    };
    const outbound = peersModule.resolvePeers(
      [
        { id: "shop", baseUrl: kmsBase, outbound: { tokenRef: "auth-ok" } },
        { id: "shop-bad", baseUrl: kmsBase, outbound: { tokenRef: "forbidden" } },
        { id: "shop-env", baseUrl: kmsBase, outbound: { tokenRef: "MODU_SECRET_PEER_TOKEN_MISSING" } },
      ],
      {},
    ).outbound;

    const store = secretStore.createSecretStore(httpEnv());
    const before = kmsRequests.length;
    const ok = await peersModule.callPeerCommand(outbound, { id: "call-shop", app: "shop", command: "shop.ping" }, { qty: 3 }, 5000, store);
    assert.equal(ok.ok, true);
    const sent = kmsRequests.slice(before).find((item) => item.path === "/api/cmd/shop.ping");
    assert.ok(sent, "出站调用应打到 /api/cmd/shop.ping");
    assert.equal(sent?.authorization, `Bearer ${SECRET_VALUE}`);

    const denied = await peersModule.callPeerCommand(outbound, { id: "call-bad", app: "shop-bad", command: "shop.ping" }, {}, 5000, store);
    assert.equal(denied.ok, false);
    const deniedMessage = String(denied.response?.message ?? "");
    assert.ok(deniedMessage.includes("forbidden"), `出站错误信息应含 ref 名：${deniedMessage}`);
    assert.ok(!deniedMessage.includes(SECRET_VALUE) && !deniedMessage.includes(KMS_TOKEN), "出站错误信息泄露凭据/token");

    // env 后端缺值：错误信息必须与旧版逐字一致（运维脚本/门禁按原文匹配）
    const envStore = secretStore.createSecretStore({});
    const envOutbound = peersModule.resolvePeers(
      [{ id: "shop-env", baseUrl: kmsBase, outbound: { tokenRef: "MODU_SECRET_PEER_TOKEN_MISSING" } }],
      {},
    ).outbound;
    const missing = await peersModule.callPeerCommand(envOutbound, { id: "call-env", app: "shop-env", command: "shop.ping" }, {}, 5000, envStore);
    assert.equal(missing.ok, false);
    assert.equal(
      String(missing.response?.message ?? ""),
      "对端 shop-env 的出站令牌未解析（检查 outbound.tokenRef 与环境变量；绝不发空 token）",
    );
  });
} finally {
  process.stdout.write = originalWrite;
  kms.closeAllConnections?.();
  kms.close();
}

check("凭据值不出现在 stdout/日志输出里（本段所有 resolve 与 runner 调用期间）", () => {
  const joined = capturedStdout.join("\n");
  assert.ok(!joined.includes(SECRET_VALUE), "stdout 里出现了凭据值");
  assert.ok(!joined.includes(KMS_TOKEN), "stdout 里出现了后端 token");
});

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 凭据链路：${passed} 项全部通过`);
} else {
  console.log(`✗ 凭据链路：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
