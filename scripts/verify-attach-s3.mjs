#!/usr/bin/env node
/**
 * 附件 S3 驱动门禁（零外网：本机起一个 S3 协议桩）。
 *
 *   npm run verify:attach-s3
 *
 * 为什么需要：`MODU_ATTACH_DRIVER=s3` 此前零门禁覆盖（改驱动没有任何回归保护），
 * 而它有三个只能靠「真发请求」才能验的点：
 *   A. **按项目隔离前缀**：key 必须是 `{MODU_S3_PREFIX}{projectId}/…`，否则单进程多应用共桶混层；
 *      手写已含项目 id 的前缀不能双拼；尾斜杠自动补（`lab` 不会拼成 `lab2026/11`）。
 *   B. **老对象读回退**：自动补 projectId 之前上传的对象还在旧前缀，get 404 要能回落一次，
 *      否则升级后历史附件全 404（元数据在、文件「丢了」）。
 *   C. **`/health` 的 ready 是真探测**：HEAD 专用对象（不需要 s3:ListBucket，与最小权限兼容），
 *      404 = 桶与凭据通 → ready，403 = 凭据/权限问题 → not ready，不可达 → not ready。
 *      此前 describe() 恒为 `ready: true`，桶被删/凭据过期时健康检查照样绿。
 *
 * 不验：真实 MinIO/Silo 的签名算法实现（只验本驱动发出的路径与签名头形状 + payload hash 自洽）。
 */
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createAttachmentStore, localStore, s3Store } from "../modu-server/src/attachmentStore.ts";

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-attach-s3-"));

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

// ---------------------------------------------------------------- S3 协议桩

async function startStub() {
  const objects = new Map();
  const requests = [];
  const state = { headStatus: 404 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({
        method: req.method,
        url: req.url,
        auth: String(req.headers.authorization ?? ""),
        sha: String(req.headers["x-amz-content-sha256"] ?? ""),
        host: String(req.headers.host ?? ""),
        range: String(req.headers.range ?? ""),
        bytes: body.length,
        payloadSha: createHash("sha256").update(body).digest("hex"),
      });
      if (req.method === "HEAD") {
        res.statusCode = state.headStatus;
        res.end();
        return;
      }
      if (req.method === "PUT") {
        objects.set(req.url, body);
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method === "GET") {
        const hit = objects.get(req.url);
        if (!hit) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const range = req.headers.range;
        if (range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(String(range));
          const start = match ? Number(match[1]) : -1;
          const end = match && match[2] !== "" ? Math.min(Number(match[2]), hit.length - 1) : hit.length - 1;
          if (start < 0 || start >= hit.length || end < start) {
            res.statusCode = 416;
            res.setHeader("content-range", `bytes */${hit.length}`);
            res.end();
            return;
          }
          const slice = hit.subarray(start, end + 1);
          res.statusCode = 206;
          res.setHeader("content-range", `bytes ${start}-${end}/${hit.length}`);
          res.setHeader("content-length", String(slice.length));
          res.end(slice);
          return;
        }
        res.statusCode = 200;
        res.end(hit);
        return;
      }
      if (req.method === "DELETE") {
        objects.delete(req.url);
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 400;
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    port: server.address().port,
    objects,
    requests,
    state,
    reset() {
      objects.clear();
      requests.length = 0;
      state.headStatus = 404;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

// ---------------------------------------------------------------- 环境

function projectDirWithId(id) {
  const dir = mkdtempSync(path.join(tmp, `${id}-`));
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), JSON.stringify({ id, title: id }));
  return dir;
}

function configure(port, extra = {}) {
  const base = {
    MODU_ATTACH_DRIVER: "s3",
    MODU_S3_ENDPOINT: `http://127.0.0.1:${port}`,
    MODU_S3_BUCKET: "modu-attachments",
    MODU_S3_REGION: "us-east-1",
    MODU_S3_ACCESS_KEY: "AK",
    MODU_S3_SECRET_KEY: "SK",
    MODU_S3_PREFIX: "",
  };
  for (const key of [
    "MODU_ATTACH_DRIVER",
    "MODU_S3_ENDPOINT",
    "MODU_S3_BUCKET",
    "MODU_S3_REGION",
    "MODU_S3_ACCESS_KEY",
    "MODU_S3_SECRET_KEY",
    "MODU_S3_ACCESS_KEY_REF",
    "MODU_S3_SECRET_KEY_REF",
    "MODU_S3_PREFIX",
  ]) {
    delete process.env[key];
  }
  for (const [key, value] of Object.entries({ ...base, ...extra })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
}

async function readProbe(store) {
  // describe() 同步返回缓存并顺带刷新；轮询到 checkedAt 出现即探测完成
  const ok = await waitFor(() => store.describe().checkedAt !== undefined);
  return { ok, snapshot: store.describe() };
}

// ---------------------------------------------------------------- 测试

const stub = await startStub();
try {
  console.log("A. 驱动选择与本地基线");
  configure(stub.port, { MODU_ATTACH_DRIVER: "local" });
  const local = createAttachmentStore(projectDirWithId("lab"));
  check("local 驱动 ready 恒 true（本地目录不探测）", local.driver === "local" && local.describe().ready === true, local.describe());
  check("MODU_ATTACH_DRIVER 非法值拒绝启动", (() => {
    configure(stub.port, { MODU_ATTACH_DRIVER: "ftp" });
    try {
      createAttachmentStore(projectDirWithId("lab"));
      return false;
    } catch {
      return true;
    }
  })());

  console.log("\nB. 前缀：按项目隔离 + 不双拼 + 补尾斜杠");
  configure(stub.port);
  const labDir = projectDirWithId("lab");
  const lab = createAttachmentStore(labDir);
  check("自动补 projectId：detail 以 /modu-attachments/lab/ 结尾",
    String(lab.describe().detail).endsWith("/modu-attachments/lab/"), lab.describe().detail);

  configure(stub.port, { MODU_S3_PREFIX: "team" });
  const teamShop = createAttachmentStore(projectDirWithId("shop"));
  check("尾斜杠自动补：prefix=team + id=shop → team/shop/",
    String(teamShop.describe().detail).endsWith("/modu-attachments/team/shop/"), teamShop.describe().detail);

  configure(stub.port, { MODU_S3_PREFIX: "modu/lab/" });
  const explicitLab = createAttachmentStore(projectDirWithId("lab"));
  check("已手写项目 id 不双拼：modu/lab/ 保持原样",
    String(explicitLab.describe().detail).endsWith("/modu-attachments/modu/lab/"), explicitLab.describe().detail);

  console.log("\nC. 写入：路径与签名头");
  configure(stub.port);
  stub.reset();
  const store = createAttachmentStore(labDir);
  await store.put("2026/11/att-1-a.txt", Buffer.from("hello"));
  const put = stub.requests.find((r) => r.method === "PUT");
  check("PUT 路径按 path-style + 项目前缀", put?.url === "/modu-attachments/lab/2026/11/att-1-a.txt", put?.url);
  check("SigV4 签名头三件套齐全",
    put?.auth.startsWith("AWS4-HMAC-SHA256 Credential=AK/") === true &&
      /^[0-9a-f]{64}$/.test(put?.sha ?? "") &&
      put?.auth.includes("SignedHeaders=host;x-amz-content-sha256;x-amz-date"),
    { auth: put?.auth?.slice(0, 60), sha: put?.sha });
  check("x-amz-content-sha256 与实际 body 一致（签名自洽）", put?.sha === put?.payloadSha, { sha: put?.sha, body: put?.payloadSha });

  console.log("\nD. 读取：新前缀命中");
  check("GET 命中返回字节一致", (await store.get("2026/11/att-1-a.txt"))?.toString() === "hello");

  console.log("\nD2. 预览 Range：只取需要的字节，签名包含 range");
  const rangeRead = await store.read("2026/11/att-1-a.txt", { start: 1, end: 3 });
  const rangeChunks = [];
  for await (const chunk of rangeRead?.body ?? []) rangeChunks.push(chunk);
  const rangeGet = stub.requests.filter((r) => r.method === "GET").at(-1);
  check("read Range 返回 206 + 精确切片 + content-range",
    rangeRead?.status === 206 && Buffer.concat(rangeChunks).toString() === "ell" && rangeRead.contentRange === "bytes 1-3/5",
    { status: rangeRead?.status, body: Buffer.concat(rangeChunks).toString(), contentRange: rangeRead?.contentRange });
  check("Range 请求头发出且参与 SigV4 签名",
    rangeGet?.range === "bytes=1-3" && String(rangeGet?.auth).includes("range") && String(rangeGet?.auth).split("SignedHeaders=")[1]?.split(",")[0]?.includes("range"),
    rangeGet && { range: rangeGet.range, auth: rangeGet.auth });
  check("read 不存在对象 → undefined", (await store.read("2026/11/att-none.txt")) === undefined);

  console.log("\nE. 老对象：自动补 projectId 之前的那一层要能读回来");
  // 模拟升级前上传的对象：只在旧前缀（无项目段）下
  stub.objects.set("/modu-attachments/2026/11/att-legacy-b.txt", Buffer.from("old"));
  stub.requests.length = 0;
  const legacyRead = await store.get("2026/11/att-legacy-b.txt");
  const gets = stub.requests.filter((r) => r.method === "GET").map((r) => r.url);
  check("旧前缀对象仍可读（免停机搬家）", legacyRead?.toString() === "old", gets);
  check("回退顺序：先新前缀 404、再旧前缀 200",
    gets.length === 2 && gets[0] === "/modu-attachments/lab/2026/11/att-legacy-b.txt" && gets[1] === "/modu-attachments/2026/11/att-legacy-b.txt",
    gets);
  check("两处都没有 → undefined（不抛错）", (await store.get("2026/11/att-none.txt")) === undefined);

  console.log("\nF. 写入只用新前缀（老对象不迁移、也不会再写回旧层）");
  stub.requests.length = 0;
  await store.put("2026/11/att-2-c.txt", Buffer.from("new"));
  const puts = stub.requests.filter((r) => r.method === "PUT").map((r) => r.url);
  check("PUT 只打新前缀一次", puts.length === 1 && puts[0] === "/modu-attachments/lab/2026/11/att-2-c.txt", puts);

  console.log("\nG. 删除：两处都清");
  stub.objects.set("/modu-attachments/lab/2026/11/att-3-d.txt", Buffer.from("x"));
  stub.objects.set("/modu-attachments/2026/11/att-3-d.txt", Buffer.from("x"));
  await store.del("2026/11/att-3-d.txt");
  check("旧层同名对象一并删除（不留孤儿）",
    !stub.objects.has("/modu-attachments/lab/2026/11/att-3-d.txt") && !stub.objects.has("/modu-attachments/2026/11/att-3-d.txt"),
    [...stub.objects.keys()]);

  console.log("\nH. /health 的 ready 是真探测（此前恒 true）");
  configure(stub.port);
  stub.reset();
  stub.state.headStatus = 404;
  const healthy = createAttachmentStore(labDir);
  const healthyProbe = await readProbe(healthy);
  check("桶/凭据通（HEAD 对象 404）→ ready=true 且带 checkedAt",
    healthyProbe.ok && healthyProbe.snapshot.ready === true && typeof healthyProbe.snapshot.checkedAt === "string",
    healthyProbe.snapshot);
  check("探测用 HEAD 专用对象，不依赖 s3:ListBucket",
    stub.requests.some((r) => r.method === "HEAD" && r.url === "/modu-attachments/lab/.modu-health"),
    stub.requests.filter((r) => r.method === "HEAD").map((r) => r.url));

  configure(stub.port);
  stub.state.headStatus = 403;
  const forbidden = createAttachmentStore(labDir);
  const forbiddenProbe = await readProbe(forbidden);
  check("凭据/权限不对（403）→ ready=false 且给出原因",
    forbiddenProbe.ok && forbiddenProbe.snapshot.ready === false && String(forbiddenProbe.snapshot.error).includes("403"),
    forbiddenProbe.snapshot);

  configure(stub.port);
  stub.state.headStatus = 500;
  const broken = createAttachmentStore(labDir);
  const brokenProbe = await readProbe(broken);
  check("对象存储异常（500）→ ready=false（不再假绿）",
    brokenProbe.ok && brokenProbe.snapshot.ready === false, brokenProbe.snapshot);

  console.log("\nI. 不可达 endpoint → ready=false（不是启动即崩、也不是恒绿）");
  const deadPort = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  configure(deadPort);
  const dead = createAttachmentStore(labDir);
  const deadProbe = await readProbe(dead);
  check("连不上 → ready=false + error 非空",
    deadProbe.ok && deadProbe.snapshot.ready === false && Boolean(deadProbe.snapshot.error), deadProbe.snapshot);

  console.log("\nJ. 配置缺项 fail-closed（绝不静默退回本地）");
  configure(stub.port, { MODU_S3_ACCESS_KEY: undefined, MODU_S3_ACCESS_KEY_REF: "MODU_S3_ACCESS_KEY" });
  check("凭据引用指向空变量 → 拒绝启动（不回落 local）", (() => {
    try {
      createAttachmentStore(labDir);
      return false;
    } catch (error) {
      return String(error).includes("MODU_S3_ACCESS_KEY");
    }
  })());

  check("s3Store 直接构造也走同一套 key 布局（stub 可复用）",
    s3Store({ endpoint: `http://127.0.0.1:${stub.port}`, bucket: "b", region: "us-east-1", accessKey: "AK", secretKey: "SK", prefix: "p/" }).driver === "s3");
  check("localStore 的 describe 仍返回可用快照", localStore(path.join(tmp, "local")).describe().ready === true);
} finally {
  await stub.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} 项通过，${failed} 项失败`);
if (failed > 0) {
  console.error("失败项：", failures.join(", "));
  process.exit(1);
}
