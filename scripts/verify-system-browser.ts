#!/usr/bin/env node
/**
 * 系统管理骨架 · 浏览器端验证（P0，2026-11-04 重写）。
 *
 *   npm run verify:system:browser     # 先 build:workbench（脚本里会做）
 *
 * 为什么重写：旧门禁断言「数据落 IndexedDB、刷新后仍在、零非 GET」，
 * 而 N 卡 R2-A 已经把五页切到服务端、删掉浏览器库 —— 旧门禁既跑不通，
 * 也测不到这次真正的事故：**单应用模式客户端把请求发到 `/system/*` 而不是 `/api/system/*`**。
 *
 * 现在的形态（"契约服务端"，不是手写 JSON 的假服务端）：
 *   - 起一个轻量 node:http，挂**真实的纯函数 handler**
 *     （systemApi / systemSkeleton / systemAudit），用真实 PGlite 内存库 + 真实 schema 迁移；
 *   - 起**真实的 hub**（node:http，不含 wasm）serve workbench 产物，`--server` 指向上面这个进程；
 *   - 浏览器跑真实 workbench，URL **不带 `?app=`**，因此走单应用路径 —— 这正是要守的回归；
 *   - 只替换 Fastify / JWT / serve 启动引导（分别由 verify:iam-api / verify:system-skeleton /
 *     verify:runtime 覆盖），不替换被测的客户端接线与 handler 逻辑。
 *
 * 断言：
 *   A. 五页渲染（用户/角色/菜单/字典/审计）
 *   B. 所有系统请求都带 `/api` 前缀（不再出现 `/system/iam` 404）
 *   C. 一次真实写入（按 spec 重新同步菜单）走通
 *   D. 无控制台错误
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type Page } from "playwright";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKBENCH_DIST = path.join(ROOT, "modu-workbench", "dist");

const { startHub } = await import(path.join(ROOT, "modu-server/src/hub.ts"));
const { handleIamGet, handleIamPut } = await import(path.join(ROOT, "modu-server/src/systemApi.ts"));
const skeleton = await import(path.join(ROOT, "modu-server/src/systemSkeleton.ts"));
const { handleAuditGet } = await import(path.join(ROOT, "modu-server/src/systemAudit.ts"));
const { migrateSystemSchema } = await import(path.join(ROOT, "modu-server/src/systemSchema.ts"));
const { PGlite } = await import("@electric-sql/pglite");

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 500)}`}`);
  }
}

// ---------------------------------------------------------------- 夹具

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-system-browser-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });

const IAM = {
  version: 1,
  users: [{ id: "user_admin", username: "admin", nickname: "系统管理员", status: "active", orgId: "org_hq" }],
  roles: [
    { id: "role_super", code: "super_admin", name: "超级管理员", isBuiltin: true, isProtected: true, sort: 0 },
    { id: "role_op", code: "sys_operator", name: "业务操作员", isBuiltin: true, isProtected: false, sort: 2 },
  ],
  userRoles: [{ userId: "user_admin", roleId: "role_super" }],
  orgs: [{ id: "org_hq", name: "总部", code: "HQ", parentId: null, path: "/org_hq" }],
  rolePermissions: [],
};

writeFileSync(
  path.join(projectDir, ".modu", "project.json"),
  `${JSON.stringify(
    {
      version: 1,
      id: "system-gate",
      title: "系统管理门禁",
      logo: "🧪",
      accentColor: "#1677ff",
      defaultRoute: "/",
      features: ["dashboard", "pages", "datasources", "system"],
      schemas: [],
      resources: { include: ["^.*$"] },
      readOnly: false,
      auth: "org",
      description: "verify:system:browser 临时项目",
    },
    null,
    2,
  )}\n`,
);
writeFileSync(path.join(projectDir, ".modu", "iam.json"), `${JSON.stringify(IAM, null, 2)}\n`);
writeFileSync(path.join(projectDir, ".modu", "system.json"), `{"version":1}\n`);

// ---------------------------------------------------------------- 真实 handler + 内存库

const pg = await PGlite.create({ dataDir: "memory://" });
const db = {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    pg.query<T>(sql, params) as Promise<{ rows: T[] }>,
  transaction: <T>(fn: (tx: unknown) => Promise<T>) => pg.transaction((tx) => fn(tx)),
};
await migrateSystemSchema(db as never);
await skeleton.ensureSkeletonSeeded(db as never, projectDir, "system-gate");

const ctx = () => ({
  db: db as never,
  projectDir,
  actor: "admin",
  isSuperAdmin: () => true,
  allow: async () => true,
  setPassword: async () => undefined,
});

const auditContext = {
  projectDir,
  actor: "admin",
  allowed: true,
  loadSkeleton: async (limit: number) =>
    (await db.query("select * from modu_sys_audit order by created_at desc limit $1", [limit])).rows,
  loadCommand: async () => [],
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function cors(res: ServerResponse): void {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("access-control-allow-headers", "authorization,content-type,x-modu-actor");
  res.setHeader("access-control-max-age", "600");
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return undefined;
  return JSON.parse(text);
}

function queryOf(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

const stub: Server = createServer(async (req, res) => {
  try {
    cors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (pathname === "/health") {
      json(res, 200, { ok: true, authDisabled: true, appCount: 1, appId: "system-gate" });
      return;
    }
    if (pathname === "/api/system/iam" && method === "GET") {
      const out = handleIamGet({ projectDir, actor: "admin" });
      json(res, out.status, out.body);
      return;
    }
    if (pathname === "/api/system/iam" && method === "PUT") {
      const out = handleIamPut({ projectDir, actor: "admin" }, await readBody(req));
      json(res, out.status, out.body);
      return;
    }
    if (pathname === "/api/system/skeleton" && method === "GET") {
      const out = await skeleton.handleSkeletonGet(ctx());
      json(res, out.status, out.body);
      return;
    }
    if (pathname === "/api/system/menus/sync" && method === "POST") {
      const out = await skeleton.handleMenuSync(ctx());
      json(res, out.status, out.body);
      return;
    }
    const menuMatch = pathname.match(/^\/api\/system\/menus\/([^/]+)$/);
    if (menuMatch && method === "PATCH") {
      const out = await skeleton.handleMenuPatch(
        ctx(),
        decodeURIComponent(menuMatch[1]!),
        (await readBody(req)) as never,
      );
      json(res, out.status, out.body);
      return;
    }
    if (pathname === "/api/system/dicts" && method === "POST") {
      const out = await skeleton.handleDictSave(ctx(), (await readBody(req)) as never);
      json(res, out.status, out.body);
      return;
    }
    const dictMatch = pathname.match(/^\/api\/system\/dicts\/([^/]+)$/);
    if (dictMatch && (method === "PUT" || method === "DELETE")) {
      const code = decodeURIComponent(dictMatch[1]!);
      const out =
        method === "PUT"
          ? await skeleton.handleDictSave(ctx(), (await readBody(req)) as never, code)
          : await skeleton.handleDictDelete(ctx(), code);
      json(res, out.status, out.body);
      return;
    }
    const itemMatch = pathname.match(/^\/api\/system\/dicts\/([^/]+)\/items(?:\/([^/]+))?$/);
    if (itemMatch) {
      const code = decodeURIComponent(itemMatch[1]!);
      const value = itemMatch[2] ? decodeURIComponent(itemMatch[2]) : undefined;
      const out =
        method === "POST" && !value
          ? await skeleton.handleDictItemSave(ctx(), code, (await readBody(req)) as never)
          : method === "PUT" && value
            ? await skeleton.handleDictItemSave(ctx(), code, (await readBody(req)) as never, value)
            : method === "DELETE" && value
              ? await skeleton.handleDictItemDelete(ctx(), code, value)
              : null;
      if (!out) {
        json(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
        return;
      }
      json(res, out.status, out.body);
      return;
    }
    if (pathname === "/api/system/audit" && method === "GET") {
      const out = await handleAuditGet(auditContext as never, queryOf(url));
      json(res, out.status, out.body);
      return;
    }
    json(res, 404, { error: "NOT_FOUND", path: pathname, method });
  } catch (error) {
    json(res, 500, { error: "STUB_FAILURE", message: error instanceof Error ? error.message : String(error) });
  }
});

const stubPort = await new Promise<number>((resolve, reject) => {
  stub.once("error", reject);
  stub.listen(0, "127.0.0.1", () => {
    const address = stub.address();
    if (address && typeof address === "object") resolve(address.port);
    else reject(new Error("stub 没有拿到端口"));
  });
});
const stubUrl = `http://127.0.0.1:${stubPort}`;
console.log(`契约服务端：${stubUrl}（真实 handler + 内存 PGlite）`);

// ---------------------------------------------------------------- 真实 hub + 浏览器

const hub = startHub(["--project", projectDir, "--port", "0", "--dist", WORKBENCH_DIST, "--server", stubUrl]);
await new Promise<void>((resolve) => {
  if (hub.listening) resolve();
  else hub.once("listening", () => resolve());
});
const hubAddress = hub.address();
const hubPort = hubAddress && typeof hubAddress === "object" ? hubAddress.port : 0;
const base = `http://127.0.0.1:${hubPort}/?project=system-gate`;
console.log(`hub：${base}`);

function findChromium(): string | undefined {
  if (process.env.PW_CHROMIUM_PATH) return process.env.PW_CHROMIUM_PATH;
  const cache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (!existsSync(cache)) return undefined;
  const candidates = readdirSync(cache)
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const name of candidates) {
    const exe = path.join(cache, name, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

let browser: Browser | undefined;
const consoleErrors: string[] = [];
const systemRequests: string[] = [];
const badRequests: string[] = [];

try {
  const executablePath = findChromium();
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page: Page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    /*
     * 两种部署形态的浏览器可见地址（hub 现注入相对 /__srv__，见 hub.ts）：
     *  - hub 反代（当前缺省）：同源 /__srv__/api/...，hub 剥前缀转发 serve；
     *  - 直连 serve（旧形态/纯 API 模式）：请求直接打 serve 端口 /api/...。
     * 剥掉代理前缀后再断言 /api/ 前缀——「系统请求打到 /api/*」的接线语义两种形态一致。
     */
    const proxied = url.pathname === "/__srv__" || url.pathname.startsWith("/__srv__/");
    if (url.port !== String(stubPort) && !proxied) return;
    const apiPath = proxied ? url.pathname.slice("/__srv__".length) || "/" : url.pathname;
    systemRequests.push(request.url());
    if (!apiPath.startsWith("/api/") && apiPath !== "/health") badRequests.push(request.url());
  });

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  // 三种合法入口：直登（project 模式无口令）、服务端登录（hub 注入 server URL）、
  // 或服务端 authDisabled（开发逃生口）直接进应用。测试只要求进入应用，不强绑某一种。
  const direct = page.getByRole("button", { name: /直\s*登/ }).first();
  if (await direct.isVisible().catch(() => false)) {
    await direct.click();
    await page.waitForTimeout(1200);
  } else {
    const loginInput = page.getByPlaceholder("admin").first();
    if (await loginInput.isVisible().catch(() => false)) {
      await loginInput.fill("admin");
      await page.getByPlaceholder("至少 6 位").fill("Passw0rd!");
      await page.getByRole("button", { name: /^登\s*录$/ }).click();
      await page.waitForTimeout(1800);
    }
  }

  // A. 用户页
  await page.goto(`${base}#/system`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("text=用户管理", { timeout: 30_000 });
  const adminVisible = await page
    .getByRole("cell", { name: "admin", exact: true })
    .first()
    .waitFor({ timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  check("用户页渲染出 IAM 里的 admin", adminVisible);
  check(
    "系统概览渲染（最近配置变更卡）",
    await page.getByText("最近配置变更").first().isVisible().catch(() => false),
  );

  // B. 五页切换
  const tabs: Array<[string, string]> = [
    ["角色管理", "权限码"],
    ["菜单管理", "骨架导航"],
    ["数据字典", "数据范围"],
    ["配置审计", "配置写入"],
  ];
  for (const [tab, expected] of tabs) {
    await page.getByRole("tab", { name: tab }).click();
    const ok = await page
      .getByText(expected, { exact: false })
      .first()
      .waitFor({ timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
    check(`「${tab}」渲染（看到「${expected}」）`, ok);
  }

  // C. 一次真实写入：按 spec 重新同步菜单（POST → handler → 审计）
  await page.getByRole("tab", { name: "菜单管理" }).click();
  const syncButton = page.getByRole("button", { name: /按 spec 重新同步/ }).first();
  await syncButton.waitFor({ state: "visible", timeout: 20_000 });
  await syncButton.click();
  const synced = await page
    .getByText(/已按 spec 重新同步/)
    .first()
    .waitFor({ timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  check("菜单同步写入走通（POST /api/system/menus/sync）", synced);

  // D. 端点前缀
  check("系统请求确实发生", systemRequests.length > 0, systemRequests.slice(0, 3));
  check(
    "所有系统请求带 /api 前缀（不再出现 /system/iam 404）",
    badRequests.length === 0,
    badRequests.slice(0, 5),
  );
  check(
    "单应用路径命中 /api/system/iam",
    systemRequests.some((url) => url.endsWith("/api/system/iam")),
    systemRequests.slice(0, 8),
  );

  // E. 控制台
  const realErrors = consoleErrors.filter(
    (text) => !/favicon|ResizeObserver|Download the React DevTools/i.test(text),
  );
  check("无控制台错误", realErrors.length === 0, realErrors.slice(0, 5));
} finally {
  if (browser) await browser.close().catch(() => undefined);
  await new Promise<void>((resolve) => hub.close(() => resolve()));
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  await pg.close().catch(() => undefined);
  rmSync(tmp, { recursive: true, force: true });
}

console.log("");
if (failed === 0) {
  console.log(`✓ 系统管理骨架（浏览器）：${passed} 项全部通过`);
} else {
  console.log(`✗ 系统管理骨架（浏览器）：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
