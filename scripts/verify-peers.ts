#!/usr/bin/env node
/**
 * 应用间通讯契约（req-20261101-distributed-app-binding S3，零外网：只碰本机回环）。
 *
 * 断言：
 *  1. `.modu/apps.json` 读取与校验（缺文件=无对端；重复 id / 非 http(s) baseUrl 直接失败）
 *  2. 对端解析：出站令牌从本应用 env 解析（缺失保留 peer、调用时明确报错）；入站令牌与 allowCommands
 *  3. `kind:"app"` 调用：POST 对端 /api/cmd/<command>、Bearer、x-modu-trace、body{input,source}
 *  4. 失败语义可区分：对端未声明 / 令牌未解析 / 业务拒绝 / 超时
 */
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const peersMod = await import(path.join(root, "modu-server/src/peerApps.ts"));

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const tmp = mkdtempSync(path.join(tmpdir(), "modu-peers-"));
const project = path.join(tmp, "proj");
mkdirSync(path.join(project, ".modu"), { recursive: true });

section("1. 清单读取与校验");
check("没有 .modu/apps.json → 空清单（不是错误）", peersMod.loadPeerApps(project).length === 0);
check("没有项目目录 → 空清单", peersMod.loadPeerApps(undefined).length === 0);

writeFileSync(
  path.join(project, ".modu", "apps.json"),
  JSON.stringify({ apps: [{ id: "shop", baseUrl: "http://127.0.0.1:5191", outbound: { tokenRef: "TOKEN_SHOP" }, inbound: { tokenRef: "TOKEN_FROM_SHOP", allowCommands: ["trend.sync"] } }] }),
);
const entries = peersMod.loadPeerApps(project);
check("信封形态 { apps: [...] } 可读", entries.length === 1 && entries[0].id === "shop", entries);

check("重复 id → 抛错", throws(() => peersMod.resolvePeers([{ id: "a", baseUrl: "http://x" }, { id: "a", baseUrl: "http://y" }], {})));
check("非 http(s) baseUrl → 抛错", throws(() => peersMod.resolvePeers([{ id: "a", baseUrl: "ftp://x" }], {})));
check(
  "入站声明了令牌但 allowCommands 缺失 → 抛错",
  throws(() => peersMod.resolvePeers([{ id: "a", inbound: { tokenRef: "T" } }], { T: "secret" })),
);

section("2. 令牌解析（引用名 → 本应用 env）");
{
  const resolved = peersMod.resolvePeers(entries, { TOKEN_SHOP: "out-token", TOKEN_FROM_SHOP: "in-token" });
  check("出站 peer 建表并解析令牌", resolved.outbound.get("shop")?.token === "out-token", resolved.outbound.get("shop"));
  check("入站令牌可匹配并带 allowCommands", resolved.inbound.length === 1 && resolved.inbound[0].peer === "shop" && resolved.inbound[0].allowCommands[0] === "trend.sync", resolved.inbound);
}
{
  const resolved = peersMod.resolvePeers(entries, {});
  check("令牌缺失时 peer 保留但 token 为空（调用时再报错）", resolved.outbound.get("shop")?.token === undefined);
  check("入站令牌缺失 → 不产生入站规则（不会误放行）", resolved.inbound.length === 0);
}

section("3. kind:app 调用（本机回环假对端）");
const seen = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url.includes("shop.slow")) {
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, data: {} }));
      }, 800);
      return;
    }
    res.setHeader("content-type", "application/json");
    if (req.url.includes("shop.reject")) {
      res.statusCode = 422;
      res.end(JSON.stringify({ ok: false, error: { code: "DECISION_REJECTED", message: "拒绝" } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: { pong: true } }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const peers = new Map([["shop", { baseUrl: `http://127.0.0.1:${port}`, token: "out-token" }]]);

{
  const result = await peersMod.callPeerCommand(peers, { id: "call-shop", app: "shop", command: "shop.ping" }, { qty: 3 }, 2000);
  const call = seen.at(-1);
  check("调用成功", result.ok === true && result.status === "ok", result);
  check("路径是 /api/cmd/<command>", call.url === "/api/cmd/shop.ping", call.url);
  check("方法 POST（写只走命令管道）", call.method === "POST", call.method);
  check("带服务令牌", call.headers.authorization === "Bearer out-token", call.headers.authorization);
  check("带 x-modu-trace", typeof call.headers["x-modu-trace"] === "string" && call.headers["x-modu-trace"].length > 0, call.headers["x-modu-trace"]);
  check("body = {input, source:'api'}", JSON.parse(call.body).source === "api" && JSON.parse(call.body).input.qty === 3, call.body);
  check("返回里带同一 traceId（两端可对账）", result.response?.traceId === call.headers["x-modu-trace"], { result: result.response, trace: call.headers["x-modu-trace"] });
}
{
  const before = seen.length;
  const result = await peersMod.callPeerCommand(peers, { id: "call-ghost", app: "ghost", command: "x.y" }, {}, 2000);
  check("对端未声明 → error（零请求）", result.ok === false && result.status === "error" && seen.length === before, result);
}
{
  const noToken = new Map([["shop", { baseUrl: `http://127.0.0.1:${port}` }]]);
  const before = seen.length;
  const result = await peersMod.callPeerCommand(noToken, { id: "call-notoken", app: "shop", command: "shop.ping" }, {}, 2000);
  check("令牌未解析 → error（绝不发空 token，零请求）", result.ok === false && seen.length === before, result);
}
{
  const result = await peersMod.callPeerCommand(peers, { id: "call-reject", app: "shop", command: "shop.reject" }, {}, 2000);
  check("对端业务拒绝 → ok:false + http_error（不折成成功）", result.ok === false && result.status === "http_error", result);
}
{
  const result = await peersMod.callPeerCommand(peers, { id: "call-slow", app: "shop", command: "shop.slow" }, {}, 150);
  check("超时 → status timeout", result.ok === false && result.status === "timeout", result);
}

server.close();
rmSync(tmp, { recursive: true, force: true });

console.log(`\n${failed === 0 ? "✓" : "✗"} verify:peers —— ${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
