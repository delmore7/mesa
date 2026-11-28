#!/usr/bin/env node
/**
 * 前端 ↔ server 绑定的契约测试（零网络）。
 *
 * 对应 req-20261101-distributed-app-binding 的 P0-1 / P0-2：
 *   ① server 地址四路优先序（?server= > window 注入 > 构建期 env > 同源）
 *   ② initServerConnection() 真的接线（不再是死代码）
 *   ③ 命令执行器把 command.invoke 转发到 POST /api/cmd/<name>，且错误语义可区分
 *      （未配置 / 401 / 业务拒绝 / 响应不是约定形状 / 网络不可达）
 *
 * 不启动服务、不发真实请求：fetch 全部注入。
 *
 * 9~10 段（AGENTS.md v2.11 ⑤ 页面级乐观锁）：
 *   9  上行通道（meta.expectedVersion → ?expected_version=）+ 错误码人话单源映射
 *   10 端到端真闭环：proxyProvider → 注入的 fetch（复刻 main.ts 的 { error } 序列化）
 *      → DataProxy 写网关 → memory PGlite。断言不符 409 / 相符 bump / 并发双写只有一方赢
 *      且**读回最终值等于胜者**（「后写者不静默覆盖」的真实语义）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const config = await import(path.join(root, "packages/core/src/server/config.ts"));
const command = await import(path.join(root, "packages/core/src/server/command.ts"));
const hubSource = await import(path.join(root, "packages/core/src/config/hubSource.ts"));
const authState = await import(path.join(root, "packages/core/src/server/authState.ts"));
const proxyProvider = await import(path.join(root, "packages/core/src/datasources/proxyProvider.ts"));

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

/** 记录调用并返回预设响应的 fetch 替身 */
function stubFetch(response) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (response instanceof Error) throw response;
    return response;
  };
  return { impl, calls };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

section("1. server 地址优先序（纯函数，不读全局）");
check(
  "?server= 最高，覆盖注入与 env",
  config.resolveServerUrl({ search: "?server=http://q:3300&app=trend", injected: "http://w:3300", env: "http://e:3300" })
    .url === "http://q:3300",
  config.resolveServerUrl({ search: "?server=http://q:3300", injected: "http://w:3300", env: "http://e:3300" }),
);
check(
  "无 ?server= 时用 window 注入",
  config.resolveServerUrl({ search: "?project=trend", injected: "http://w:3300", env: "http://e:3300" }).source === "window",
);
check(
  "再退到构建期 env",
  config.resolveServerUrl({ search: "", injected: undefined, env: "http://e:3300" }).source === "env",
);
check(
  "都没有 = 未连接（同源/纯浏览器）",
  config.resolveServerUrl({}).source === "none" && config.resolveServerUrl({}).url === "",
);
check(
  "去掉末尾斜杠",
  config.resolveServerUrl({ search: "?server=http://q:3300///" }).url === "http://q:3300",
);
check("解析 ?app= 作为应用标识", config.resolveServerUrl({ search: "?server=http://q:3300&app=trend" }).appId === "trend");
check("无 ?app= 时为 null（单应用兼容）", config.resolveServerUrl({ search: "?server=http://q:3300" }).appId === null);
check(
  "相对路径注入（hub /__srv__ 反代）原样保留为同域地址",
  config.resolveServerUrl({ injected: "/__srv__" }).url === "/__srv__" &&
    config.resolveServerUrl({ injected: "/__srv__" }).source === "window",
  config.resolveServerUrl({ injected: "/__srv__" }),
);

section("2. 启动接线：initServerConnection 不再空转");
const connected = config.initServerConnection();
check("Node 环境（无 window）→ 未连接，且不抛异常", connected === false, connected);
check("未连接时绑定信息为空但来源明确", config.getServerBinding().url === "" && config.getServerBinding().source === "none", config.getServerBinding());

section("3. 命令执行器：未配置时不发请求");
{
  const stub = stubFetch(jsonResponse({ ok: true }));
  const run = command.createServerCommandRunner({ fetchImpl: stub.impl, baseUrl: () => "", token: () => undefined });
  const result = await run("trend.sync", {});
  check("返回 SERVER_NOT_CONFIGURED", result.ok === false && result.error?.code === "SERVER_NOT_CONFIGURED", result);
  check("零请求（不产生任何外联）", stub.calls.length === 0, stub.calls.length);
}

section("4. 命令执行器：请求形状与结果映射");
{
  const stub = stubFetch(jsonResponse({ ok: true, data: { rows: 2 } }));
  const run = command.createServerCommandRunner({
    fetchImpl: stub.impl,
    baseUrl: () => "http://s:3300/",
    token: () => "jwt-1",
  });
  const result = await run("trend.sync", { scope: "macro" });
  const call = stub.calls[0];
  check("成功结果原样透传", result.ok === true && result.data?.rows === 2, result);
  check("POST /api/cmd/<name>（名字 encode）", call.url === "http://s:3300/api/cmd/trend.sync", call.url);
  check("带 Bearer token", call.init.headers.authorization === "Bearer jwt-1", call.init.headers);
  check(
    "body = {input, source:'ui'}",
    JSON.parse(call.init.body).source === "ui" && JSON.parse(call.init.body).input.scope === "macro",
    call.init.body,
  );
  check("方法必须是 POST（写只走命令管道）", call.init.method === "POST", call.init.method);
}

section("5. 命令执行器：错误语义可区分");
{
  const stub = stubFetch(jsonResponse({ ok: false, error: { code: "DECISION_REJECTED", message: "金额闸门拒绝" } }, 422));
  const run = command.createServerCommandRunner({ fetchImpl: stub.impl, baseUrl: () => "http://s:3300", token: () => "t" });
  const result = await run("trend.sync", {});
  check(
    "业务拒绝保留服务端 code/message",
    result.ok === false && result.error?.code === "DECISION_REJECTED" && result.error?.message === "金额闸门拒绝",
    result,
  );
}
{
  let cleared = 0;
  const stub = stubFetch(jsonResponse({ error: "未认证" }, 401));
  const run = command.createServerCommandRunner({
    fetchImpl: stub.impl,
    baseUrl: () => "http://s:3300",
    token: () => "expired",
    onUnauthorized: () => { cleared += 1; },
  });
  const result = await run("trend.sync", {});
  check("401 → UNAUTHORIZED（不折成业务失败）", result.error?.code === "UNAUTHORIZED", result);
  check("401 触发清 token（回登录）", cleared === 1, cleared);
}
{
  const stub = stubFetch(new Response("<html>502</html>", { status: 502 }));
  const run = command.createServerCommandRunner({ fetchImpl: stub.impl, baseUrl: () => "http://s:3300", token: () => "t" });
  const result = await run("trend.sync", {});
  check("非约定形状 → HTTP_<status>（不静默成功）", result.ok === false && result.error?.code === "HTTP_502", result);
}
{
  const stub = stubFetch(new TypeError("fetch failed"));
  const run = command.createServerCommandRunner({ fetchImpl: stub.impl, baseUrl: () => "http://s:3300", token: () => "t" });
  const result = await run("trend.sync", {});
  check("网络失败 → SERVER_UNREACHABLE（可定位）", result.error?.code === "SERVER_UNREACHABLE", result);
}

section("6. 配置端点：?server= 一个参数即可同时取配置");
{
  const origin = "http://127.0.0.1:3305";
  check(
    "?hub= 最高（显式配置源）",
    hubSource.resolveConfigEndpoint({ search: "?project=x&hub=http://h:1&server=http://s:2", origin }) === "http://h:1/__modu/config",
    hubSource.resolveConfigEndpoint({ search: "?project=x&hub=http://h:1&server=http://s:2", origin }),
  );
  check(
    "?server= 可当配置源（单参数模式）",
    hubSource.resolveConfigEndpoint({ search: "?project=x&server=http://s:2", origin }) === "http://s:2/__modu/config",
  );
  check(
    "只给 ?project= → 同源 hub（旧行为不变）",
    hubSource.resolveConfigEndpoint({ search: "?project=x", origin }) === `${origin}/__modu/config`,
  );
  check(
    "都没有 → 不是项目模式",
    hubSource.resolveConfigEndpoint({ search: "", origin }) === undefined,
  );
  check(
    "server 末尾斜杠被规整",
    hubSource.resolveConfigEndpoint({ search: "?server=http://s:2///", origin }) === "http://s:2/__modu/config",
  );
}

section("7. 401 是可观察状态（外壳横幅 / 自动去登录的依据）");
{
  authState.clearServerUnauthorized();
  check("初始未标记", authState.getServerAuthState().unauthorized === false);
  const stub401 = stubFetch(jsonResponse({ error: "未认证" }, 401));
  const run = command.createServerCommandRunner({
    fetchImpl: stub401.impl,
    baseUrl: () => "http://s:3300",
    token: () => "expired",
    onUnauthorized: () => {},
  });
  await run("trend.sync", {});
  check("命令 401 → 标记为需要登录", authState.getServerAuthState().unauthorized === true);
  check("标记带可读原因", authState.getServerAuthState().message.includes("登录"), authState.getServerAuthState().message);

  const stubOk = stubFetch(jsonResponse({ ok: true, data: {} }));
  const runOk = command.createServerCommandRunner({ fetchImpl: stubOk.impl, baseUrl: () => "http://s:3300", token: () => "ok" });
  await runOk("trend.sync", {});
  check("成功请求清除标记", authState.getServerAuthState().unauthorized === false);

  authState.markServerUnauthorized("自定义原因");
  check("mark 幂等且可带原因", authState.getServerAuthState().message === "自定义原因");
  authState.clearServerUnauthorized();
}

section("8. 多应用：appId 决定数据/命令/配置的路由前缀");
{
  proxyProvider.configureProxyServer({ serverUrl: "http://s:3300", appId: null });
  check("无 appId → /api/data（单应用兼容）", proxyProvider.dataApiPrefix() === "/api/data", proxyProvider.dataApiPrefix());
  check("无 appId → /api/cmd", proxyProvider.commandApiPrefix() === "/api/cmd", proxyProvider.commandApiPrefix());

  proxyProvider.configureProxyServer({ serverUrl: "http://s:3300", appId: "trend" });
  check("有 appId → /api/app/trend/data", proxyProvider.dataApiPrefix() === "/api/app/trend/data", proxyProvider.dataApiPrefix());
  check("有 appId → /api/app/trend/cmd", proxyProvider.commandApiPrefix() === "/api/app/trend/cmd", proxyProvider.commandApiPrefix());

  // 相对 serverUrl（hub 把 /__srv__ 反代到 serve 后注入的值）：走同一拼接逻辑，
  // 产出同域相对请求——局域网/隧道访问者拿到页面的同时 API 自然可达。
  {
    const captured = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      captured.push(String(url));
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    };
    proxyProvider.configureProxyServer({ serverUrl: "/__srv__", appId: null, getToken: () => undefined });
    const provider = proxyProvider.createProxyDataProvider("project");
    try {
      await provider.getList({ resource: "modu_app.trade", pagination: { pageSize: 10 } });
    } catch {
      // 只关心发出去的 URL，响应形状由段 10 的真闭环覆盖
    } finally {
      globalThis.fetch = realFetch;
    }
    check(
      "相对 serverUrl：getList 拼出 /__srv__/api/data/...（同域反代路径）",
      captured[0]?.startsWith("/__srv__/api/data/project/modu_app.trade"),
      captured[0],
    );
    // 还原进入本块时的模块状态（appId: trend），后续用例依赖它
    proxyProvider.configureProxyServer({ serverUrl: "http://s:3300", appId: "trend", getToken: () => undefined });
  }

  const stub = stubFetch(jsonResponse({ ok: true, data: {} }));
  const run = command.createServerCommandRunner({ fetchImpl: stub.impl, baseUrl: () => "http://s:3300", token: () => "t" });
  await run("trend.sync", {});
  check("命令走应用前缀", stub.calls[0].url === "http://s:3300/api/app/trend/cmd/trend.sync", stub.calls[0].url);

  check(
    "配置端点同样带应用前缀",
    hubSource.resolveConfigEndpoint({ search: "?server=http://s:3300&app=trend", origin: "http://h" }) ===
      "http://s:3300/api/app/trend/__modu/config",
    hubSource.resolveConfigEndpoint({ search: "?server=http://s:3300&app=trend", origin: "http://h" }),
  );
  check(
    "hub 显式指定时不套应用前缀（hub 是静态壳）",
    hubSource.resolveConfigEndpoint({ search: "?hub=http://h:3305&app=trend", origin: "http://h" }) === "http://h:3305/__modu/config",
    hubSource.resolveConfigEndpoint({ search: "?hub=http://h:3305&app=trend", origin: "http://h" }),
  );

  proxyProvider.configureProxyServer({ serverUrl: "", appId: null });
}

/*
 * ---------------------------------------------------------------------------
 * 9. 页面级乐观锁（v2.11 ⑤）：上行通道 + 错误码人话单源
 *
 * 这一段只测「线格式」：版本怎么上去、409 下来之后变成哪句话。
 * 判定本身在 10 段（真库 + 真写网关）。
 * ------------------------------------------------------------------------- */
section("9. 乐观锁上行与错误人话（provider ↔ 映射单源）");
const messages = await import(path.join(root, "packages/core/src/errors/messages.ts"));
{
  proxyProvider.configureProxyServer({ serverUrl: "http://s:3300", appId: null, getToken: () => "jwt" });
  const seen = [];
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      seen.push(String(url));
      return jsonResponse([{ id: "r1", title: "已保存", version: 4 }]);
    };
    const provider = proxyProvider.createProxyDataProvider("project");
    await provider.update({ resource: "modu_app.lock_docs", id: "r1", variables: { title: "x" }, meta: { expectedVersion: 3 } });
    check("meta.expectedVersion → ?expected_version=3 上行（PATCH 按 id 定位）",
      seen[0].endsWith("/api/data/project/modu_app.lock_docs?id=eq.r1&expected_version=3"), seen[0]);
    await provider.update({ resource: "modu_app.lock_docs", id: "r1", variables: { title: "x" } });
    check("未带版本时不发明参数（缺省语义由服务端写网关裁决，客户端不另立一套）",
      !seen[1].includes("expected_version"), seen[1]);

    globalThis.fetch = async () =>
      jsonResponse({ error: "VERSION_CONFLICT：modu_app.lock_docs#r1 期望版本 1，当前版本 2——本次写入未生效（后写者不静默覆盖）" }, 409);
    let conflict;
    try {
      await provider.update({ resource: "modu_app.lock_docs", id: "r1", variables: { title: "y" }, meta: { expectedVersion: 1 } });
    } catch (error) {
      conflict = error;
    }
    check("409 → ProxyError(409)（状态码在场，界面可区分冲突与其它失败）",
      conflict?.statusCode === 409, conflict?.message ?? String(conflict));
    check("VERSION_CONFLICT → 单源人话「数据已被他人修改，请刷新后重试」",
      messages.readableErrorMessage(conflict) === "数据已被他人修改，请刷新后重试"
        && messages.readableErrorMessage(conflict) === messages.VERSION_CONFLICT_MESSAGE,
      messages.readableErrorMessage(conflict));
    check("errorCodeOf 从 message 里取码（线格式无独立 code 字段）",
      messages.errorCodeOf(conflict) === "VERSION_CONFLICT", messages.errorCodeOf(conflict));

    globalThis.fetch = async () => jsonResponse({ error: "VERSION_REQUIRED：模型声明了 optimisticLock，PATCH 必须携带 expected_version" }, 422);
    let missing;
    try {
      await provider.update({ resource: "modu_app.lock_docs", id: "r1", variables: { title: "z" } });
    } catch (error) {
      missing = error;
    }
    check("422 VERSION_REQUIRED 也有映射（未接线的页面被点名，不是静默盲写）",
      missing?.statusCode === 422 && messages.readableErrorMessage(missing).includes("乐观锁"),
      messages.readableErrorMessage(missing));

    globalThis.fetch = async () => jsonResponse({ error: "SOME_FUTURE_CODE：没见过的错误" }, 422);
    let unknown;
    try {
      await provider.update({ resource: "modu_app.lock_docs", id: "r1", variables: { title: "w" } });
    } catch (error) {
      unknown = error;
    }
    check("未知错误码原样透出（映射层不吞新错误，宁可不修饰）",
      messages.readableErrorMessage(unknown) === "SOME_FUTURE_CODE：没见过的错误", messages.readableErrorMessage(unknown));
  } finally {
    globalThis.fetch = realFetch;
    proxyProvider.configureProxyServer({ serverUrl: "", appId: null });
  }
}

/*
 * ---------------------------------------------------------------------------
 * 10. 端到端真闭环：provider → 写网关 → memory PGlite（零网络，fetch 被注入成本地环回）
 *
 * 注入的 fetch 复刻 main.ts dataWrite 的两件事：把 URL query 交进 proxy.write，
 * 把 ProxyError 序列化成 `{ error: message }` + 原状态码。
 * 「同一裁决、不同数据源效果一致」（铁律 7）在这里的证据是：CAS 的 SQL 只走 ProjectDb
 * 接口（query + $n 占位符），真 PG（DSN）与 PGlite 跑同一份代码——本段跑 PGlite 一路。
 * ------------------------------------------------------------------------- */
section("10. 乐观锁端到端（不符 409 / 相符 bump / 并发双写只有一方赢）");
{
  const { openProjectDb, migrateProjectTables } = await import(path.join(root, "modu-server/src/projectDb.ts"));
  const { DataProxy, ProxyError } = await import(path.join(root, "modu-server/src/dataProxy.ts"));
  const models = [
    { version: 1, id: "lock_doc", table: "lock_docs", title: "乐观锁文档", columns: [{ name: "title", type: "string" }], optimisticLock: true },
    { version: 1, id: "plain_doc", table: "plain_docs", title: "普通文档", columns: [{ name: "title", type: "string" }] },
  ];
  const projectDir = mkdtempSync(path.join(tmpdir(), "modu-binding-lock-"));
  mkdirSync(path.join(projectDir, ".modu"), { recursive: true });
  writeFileSync(path.join(projectDir, ".modu", "datasources.json"), JSON.stringify([{ id: "project", kind: "pglite", label: "项目库", writable: true }]));
  writeFileSync(path.join(projectDir, ".modu", "models.json"), JSON.stringify(models));
  const dbKey = `verify-binding-lock-${Date.now()}`;
  const db = await openProjectDb(dbKey, `memory://${dbKey}`);
  const migrated = await migrateProjectTables(db, models);
  const proxy = new DataProxy({
    projectDir,
    // 门禁只测 CAS：权限/ACL/字段策略全开（判定层归 verify:scope / verify:runtime）
    authorizer: {
      allow: async () => true,
      resourceAllowed: () => true,
      fieldPolicyFor: () => undefined,
      hiddenFieldsOf: () => new Set<string>(),
      scopeConditions: () => [],
      scopeOf: () => undefined,
      pruneFields: (_r, _a, row) => row,
      describe: () => ({ strict: false, users: 0, roles: 0, orgs: 0, grants: 0, casbinPolicies: 0, aclEntries: 0, fieldPolicies: 0 }),
      iam: { load: async () => ({}) },
    },
    store: { writeDataAccessLog: async () => ({}) },
    env: {},
    projectDb: db,
  });
  const realFetch = globalThis.fetch;
  let dispatched = 0;
  globalThis.fetch = async (url, init) => {
    dispatched += 1;
    const u = new URL(String(url));
    const m = u.pathname.match(/^\/api\/data\/([^/]+)\/(.+)$/);
    if (!m) return jsonResponse({ error: `未注入的路由：${u.pathname}` }, 404);
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    try {
      const result = await proxy.write("u-bind", m[1], m[2], method, method === "DELETE" ? undefined : body, new URLSearchParams(u.searchParams));
      return jsonResponse(result.rows ?? [], result.statusCode ?? 200);
    } catch (error) {
      if (error instanceof ProxyError) return new Response(JSON.stringify({ error: error.message }), { status: error.statusCode });
      throw error;
    }
  };
  proxyProvider.configureProxyServer({ serverUrl: "http://s:3300", appId: null, getToken: () => "jwt" });
  const provider = proxyProvider.createProxyDataProvider("project");
  try {
    check("10 迁移：真库建出 lock_docs（含 version 列）", migrated.applied > 0, migrated);
    const created = await provider.create({ resource: "modu_app.lock_docs", variables: { title: "初稿" } });
    const rowId = String(created.data.id);
    check("10 创建：新行 version=1（引擎给的，调用方没写）", created.data.version === 1, created.data);

    const updated = await provider.update({ resource: "modu_app.lock_docs", id: rowId, variables: { title: "二稿" }, meta: { expectedVersion: 1 } });
    check("10 版本相符 → 写成功且 version bump 到 2", updated.data.title === "二稿" && updated.data.version === 2, updated.data);

    let stale;
    try {
      await provider.update({ resource: "modu_app.lock_docs", id: rowId, variables: { title: "抢写" }, meta: { expectedVersion: 1 } });
    } catch (error) {
      stale = error;
    }
    const afterStale = await db.query(`select title, "version" from "modu_app"."lock_docs" where "id" = $1`, [rowId]);
    check("10 陈旧版本 → 409 且行逐字未变（后写者不静默覆盖）",
      stale?.statusCode === 409 && String(stale?.message).includes("VERSION_CONFLICT")
        && afterStale.rows[0]?.title === "二稿" && afterStale.rows[0]?.version === 2,
      { status: stale?.statusCode, row: afterStale.rows[0] });

    let blind;
    try {
      await provider.update({ resource: "modu_app.lock_docs", id: rowId, variables: { title: "盲写" } });
    } catch (error) {
      blind = error;
    }
    check("10 缺版本写声明了乐观锁的行 → 422 VERSION_REQUIRED（fail-closed）",
      blind?.statusCode === 422 && String(blind?.message).includes("VERSION_REQUIRED"), blind?.message);

    /*
     * 并发双写：两个页面都从 version=2 出发。行锁 + `where version = $n` 保证只有一方命中，
     * 读回的最终值必须等于**赢家**的标题、版本只 +1（不是 +2）。
     */
    const raced = await Promise.allSettled([
      provider.update({ resource: "modu_app.lock_docs", id: rowId, variables: { title: "甲" }, meta: { expectedVersion: 2 } }),
      provider.update({ resource: "modu_app.lock_docs", id: rowId, variables: { title: "乙" }, meta: { expectedVersion: 2 } }),
    ]);
    const winners = raced.filter((item) => item.status === "fulfilled");
    const losers = raced.filter((item) => item.status === "rejected");
    const finalRow = await db.query(`select title, "version" from "modu_app"."lock_docs" where "id" = $1`, [rowId]);
    check("10 并发双写：恰好一方成功、另一方 409",
      winners.length === 1 && losers.length === 1 && losers[0].reason?.statusCode === 409,
      raced.map((item) => (item.status === "fulfilled" ? "ok" : `#${item.reason?.statusCode}`)));
    check("10 并发双写：读回的最终值 = 胜者写入（版本只 +1）",
      winners.length === 1 && finalRow.rows[0]?.title === winners[0].value.data.title && finalRow.rows[0]?.version === 3,
      { final: finalRow.rows[0], winner: winners[0]?.value?.data?.title });

    let plainBlind;
    let plainCas;
    const plainCreated = await provider.create({ resource: "modu_app.plain_docs", variables: { title: "p" } });
    const plainId = String(plainCreated.data.id);
    plainBlind = await provider.update({ resource: "modu_app.plain_docs", id: plainId, variables: { title: "q" } });
    try {
      await provider.update({ resource: "modu_app.plain_docs", id: plainId, variables: { title: "r" }, meta: { expectedVersion: 1 } });
    } catch (error) {
      plainCas = error;
    }
    check("10 未声明乐观锁的模型：盲写照旧成功（零回归），带版本 → 422 CAS_NOT_DECLARED",
      plainBlind?.data?.title === "q" && plainCas?.statusCode === 422 && String(plainCas?.message).includes("CAS_NOT_DECLARED"),
      plainCas?.message);

    /*
     * 每一次断言都必须真的穿过「provider → fetch → 写网关 → 库」这条线：
     * 计数器为 0 就说明有人在中间抄了近道（那这段测的就不是绑定关系了）。
     * create 2 + update 7 = 9 次，全部经注入的本地环回，没有一次真出网。
     */
    check("10 端到端逐次经本地写网关落地（无绕行：create 2 + 写 7 次都在环回里）",
      dispatched === 9, { dispatched });
  } finally {
    globalThis.fetch = realFetch;
    proxyProvider.configureProxyServer({ serverUrl: "", appId: null });
    await db.close();
    rmSync(projectDir, { recursive: true, force: true });
  }
}

console.log(`\n${failed === 0 ? "✓" : "✗"} verify:binding —— ${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
