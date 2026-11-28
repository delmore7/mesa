/**
 * 打印渲染服务 fixture（本机演示/联调用；零新依赖——playwright 是仓库 devDep）。
 *
 *   node scripts/fixtures/print-render.mjs [--port 3290]
 *
 * 实现 docs/requirements/print-templates.md §4.3 的渲染服务契约（printService.ts
 * 调用的那个）：
 *
 *   POST /render   { html, page?: { size, margin } }  →  200 application/pdf
 *   GET  /healthz  →  { ok: true }
 *
 * 为什么需要它：`MODU_PRINT_URL` 是**外部**渲染服务（print-templates.md 决策——
 * PDF 引擎与中文字体不进 modu 二进制），生产用 Gotenberg 容器；本机演示不该为
 * 起一个案例拉几百 MB 的镜像，playwright 的 chromium 就够（`npm run fixture:print`）。
 *
 * 边界：
 *  - 只绑 127.0.0.1（本机 fixture，与 readonly-postgrest.mjs 同纪律）；
 *  - 只实现 `/render` 与 `/healthz`，其它一律 404；
 *  - HTML 由调用方（printService）渲染好占位符，这里只管排版出 PDF——不解析、不缓存；
 *  - 渲染失败（页崩/超时）→ 500 + 错误文本，绝不返回空 PDF 假装成功。
 */
import { createServer } from "node:http";

const PORT = Number(
  (() => {
    const index = process.argv.indexOf("--port");
    return index >= 0 ? Number(process.argv[index + 1]) : process.env.FIXTURE_PRINT_PORT;
  })() ?? 3290,
);
const HOST = "127.0.0.1";
const RENDER_TIMEOUT_MS = Number(process.env.FIXTURE_PRINT_TIMEOUT_MS) || 30_000;

/** chromium 单例：首个请求惰性拉起，进程退出随主进程 */
let browser;

async function getBrowser() {
  if (!browser) {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ headless: true });
  }
  return browser;
}

/** 纸张参数：{ size, margin } → playwright page.pdf 选项（printService 只透传清单里的 page） */
function pdfOptions(page = {}) {
  const options = { printBackground: true };
  if (typeof page.size === "string" && page.size.trim() !== "") options.format = page.size.trim();
  const margin = page.margin;
  if (typeof margin === "string" && margin.trim() !== "") {
    const value = margin.trim();
    options.margin = { top: value, right: value, bottom: value, left: value };
  } else if (margin && typeof margin === "object") {
    const { top = "16mm", right = "16mm", bottom = "16mm", left = "16mm" } = margin;
    options.margin = { top: String(top), right: String(right), bottom: String(bottom), left: String(left) };
  }
  return options;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${HOST}:${PORT}`);
  if (request.method === "GET" && url.pathname === "/healthz") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, engine: "playwright-chromium" }));
    return;
  }
  if (request.method !== "POST" || url.pathname !== "/render") {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "只实现 POST /render（见 print-templates.md §4.3）" } }));
    return;
  }

  let body = "";
  for await (const chunk of request) body += chunk;
  let payload;
  try {
    payload = JSON.parse(body || "{}");
  } catch {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: { code: "BAD_JSON", message: "请求体不是合法 JSON" } }));
    return;
  }
  const html = typeof payload.html === "string" ? payload.html : "";
  if (html.trim() === "") {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: { code: "EMPTY_HTML", message: "html 必填" } }));
    return;
  }

  try {
    const instance = await getBrowser();
    const page = await instance.newPage();
    try {
      await page.setContent(html, { waitUntil: "load", timeout: RENDER_TIMEOUT_MS });
      const pdf = await page.pdf({ ...pdfOptions(payload.page), timeout: RENDER_TIMEOUT_MS });
      response.writeHead(200, { "content-type": "application/pdf", "content-length": pdf.length });
      response.end(pdf);
    } finally {
      await page.close().catch(() => {});
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[print-render] 渲染失败：${message}`);
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: { code: "RENDER_FAILED", message } }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[print-render] 监听 http://${HOST}:${PORT}（POST /render；打印 fixture，生产用 Gotenberg，见 print-templates.md）`);
});

/** 进程退出时收掉浏览器（fixture 不留孤儿 chromium） */
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    browser?.close().finally(() => process.exit(0));
  });
}
