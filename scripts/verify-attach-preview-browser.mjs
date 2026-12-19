#!/usr/bin/env node
/**
 * 附件在线预览 · 浏览器端门禁（真实 serve + 真实 workbench 产物 + Chromium）。
 *
 *   npm run build:workbench && npm run verify:attach-preview-browser
 *
 * 覆盖：PDF（pdf.js canvas + Range + 票据请求头不在 URL）、Markdown/文本（清洗 + 无脚本 iframe）、
 * 图片、DOCX（docx-preview 渲染进无脚本 iframe）、XLSX（Web Worker 解析 + 多工作表 + 截断提示）、
 * 不支持类型 415 回退下载。不验证完整 Office 版式还原度（本来就不承诺 1:1）。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import JSZip from "jszip";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "modu-workbench", "dist");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-attach-preview-browser-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(projectDir, { recursive: true });

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 500)}`}`);
  }
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    child.on("close", (code) => resolve({ code, output }));
  });
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function waitHttp(url, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

// ---------------------------------------------------------------- 测试文档生成

function makePdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 240] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length 48 >>\nstream\nBT /F1 24 Tf 40 120 Td (Preview PDF OK) Tj ET\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  // 填充到 > 64KB，强制 pdf.js 走 Range 分块读取（小文件本来就会整取）
  body += `%${"A".repeat(140_000)}\n`;
  const xrefAt = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

async function makeXlsx() {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/><sheet name="Data" sheetId="2" r:id="rId2"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`);
  zip.file("xl/sharedStrings.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4"><si><t>Name</t></si><si><t>Value</t></si><si><t>Alpha</t></si><si><t>Second sheet</t></si></sst>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42</v></c></row>
</sheetData></worksheet>`);
  zip.file("xl/worksheets/sheet2.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="s"><v>3</v></c></row>
</sheetData></worksheet>`);
  return await zip.generateAsync({ type: "nodebuffer" });
}

async function makeDocx() {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>Preview DOCX OK</w:t></w:r></w:p>
<w:p><w:r><w:t>第二段：在线预览</w:t></w:r></w:p>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>
</w:body></w:document>`);
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`);
  zip.file("word/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>`);
  return await zip.generateAsync({ type: "nodebuffer" });
}

async function makeZipBombDocx() {
  const zip = new JSZip();
  zip.file("word/document.xml", "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body/></w:document>");
  // 1MB 同字节数据压成几百字节：总解压量不大，但压缩比远超 200 倍阈值
  zip.file("word/big.bin", Buffer.alloc(1024 * 1024, 65));
  return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 9 } });
}

// 1x1 红色 PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let serve;
let browser;

try {
  console.log("attach-preview browser");
  if (!existsSync(path.join(dist, "index.html"))) throw new Error("缺少 modu-workbench/dist：先 npm run build:workbench");

  const made = await run(["scripts/modu.mjs", "new", "--dir", projectDir, "--id", "preview-browser", "--title", "Preview"]);
  if (made.code !== 0) throw new Error(`modu new 失败：${made.output.slice(-400)}`);
  const modu = path.join(projectDir, ".modu");
  writeFileSync(
    path.join(modu, "iam.json"),
    JSON.stringify({
      version: 1,
      users: [{ id: "u-admin", username: "admin", nickname: "管理员", status: "active" }],
      roles: [{ id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true }],
      userRoles: [{ userId: "u-admin", roleId: "r-super" }],
      rolePermissions: [],
      orgs: [],
    }),
  );
  const cred = await run(["scripts/modu.mjs", "admin", "credential", "set", "--project", projectDir, "--username", "admin", "--password", "Passw0rd!"]);
  if (cred.code !== 0) throw new Error(`设置登录口令失败：${cred.output.slice(-400)}`);

  const port = await freePort();
  serve = spawn(process.execPath, ["--no-warnings", "modu-server/src/cli.ts", "serve", "--project", projectDir], {
    cwd: root,
    env: {
      ...process.env,
      VITE_PORT_SERVER: String(port),
      MODU_SERVE_DIST: dist,
      MODU_JWT_SECRET: "preview-browser",
      MODU_SCHEDULER_LOCK: "off",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serveLog = "";
  serve.stdout.on("data", (chunk) => { serveLog += chunk.toString(); });
  serve.stderr.on("data", (chunk) => { serveLog += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  check("真实 serve 就绪", await waitHttp(`${base}/health`), serveLog.slice(-400));

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const contentRequests = [];
  const externalRequests = [];
  const externalResponses = [];
  let previewTicket = "";
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("/api/preview/content")) contentRequests.push({ url, headers: request.headers() });
    if (url.includes("example.com")) externalRequests.push(url);
  });
  page.on("response", (response) => {
    if (response.url().includes("example.com")) externalResponses.push(response.url());
  });
  page.on("response", (response) => {
    if (response.url().endsWith("/preview") && response.request().method() === "POST") {
      void response.json().then((body) => { if (body?.preview?.ticket) previewTicket = body.preview.ticket; }).catch(() => undefined);
    }
  });

  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.locator("#username").fill("admin");
  await page.locator("#password").fill("Passw0rd!");
  await page.locator("button[type=submit]").click();
  await page.waitForFunction(() => Boolean(sessionStorage.getItem("modu_server_jwt")));
  await page.waitForFunction(() => !window.location.href.includes("/login"));
  await page.waitForTimeout(800);
  const jwt = await page.evaluate(() => sessionStorage.getItem("modu_server_jwt"));
  const authHeaders = { "content-type": "application/json", authorization: `Bearer ${jwt}` };

  const upload = async (filename, mime, content) => {
    const response = await fetch(`${base}/api/attachments`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ filename, mime, contentBase64: content.toString("base64") }),
    });
    const body = await response.json();
    if (response.status !== 200 || body.ok !== true) throw new Error(`上传 ${filename} 失败：${JSON.stringify(body).slice(0, 300)}`);
  };
  await upload("report.pdf", "application/pdf", makePdf());
  await upload("image.png", "image/png", PNG);
  await upload(
    "guide.md",
    "text/markdown",
    Buffer.from(
      "# 预览标题\n\n这是 **Markdown** 预览。\n\n<script>window.__markdownXss = 1</script>\n\n[bad](javascript:alert(1))\n\n![remote](https://example.com/tracker.png)\n",
    ),
  );
  await upload("notes.txt", "text/plain", Buffer.from("Plain text preview OK\n第二行"));
  await upload("spec.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", await makeDocx());
  await upload("bomb.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", await makeZipBombDocx());
  await upload("data.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", await makeXlsx());
  await upload("legacy.html", "text/html", Buffer.from("<html><body>raw html</body></html>"));

  await page.goto(`${base}/#/attachments`, { waitUntil: "domcontentloaded" });
  const rows = page.locator("tbody tr");
  await rows.first().waitFor({ state: "visible" });
  check("附件列表包含全部测试文件", (await rows.count()) >= 7, await rows.count());
  consoleErrors.length = 0;
  pageErrors.length = 0;

  const openPreview = async (filename) => {
    const row = page.locator("tbody tr").filter({ hasText: filename }).first();
    await row.getByRole("button", { name: /预\s*览/ }).click();
    await page.locator(".ant-modal").waitFor({ state: "visible" });
  };
  const closePreview = async () => {
    await page.locator(".ant-modal-close").click();
    await page.locator(".ant-modal").waitFor({ state: "hidden" });
  };
  const modal = page.locator(".ant-modal");
  const frameOf = async () => {
    await modal.locator("iframe").first().waitFor({ state: "visible" });
    // iframe 元素出现与 srcdoc 子 frame 挂载不是同一时刻：轮询等待，避免偶发取到 undefined
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const frame = page.frames().find((candidate) => candidate.url() === "about:srcdoc");
      if (frame) return frame;
      await page.waitForTimeout(100);
    }
    throw new Error("预览 iframe 未在预期时间内挂载");
  };

  console.log("PDF");
  contentRequests.length = 0;
  await openPreview("report.pdf");
  const canvas = modal.locator("canvas");
  await canvas.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const element = document.querySelector(".ant-modal canvas");
    return element && element.width > 50 && element.height > 50;
  });
  check("PDF 通过 pdf.js 渲染出 canvas", await canvas.evaluate((element) => element.width > 50 && element.height > 50));
  check("PDF 工具栏显示页码", /1\s*\/\s*1/.test(await modal.innerText()));
  await page.waitForTimeout(300);
  const rangeRequests = contentRequests.filter((request) => Boolean(request.headers.range));
  check("PDF 走 Range 请求并带票据请求头", rangeRequests.length > 0 && rangeRequests.every((request) => request.headers["x-modu-preview-ticket"] === previewTicket), JSON.stringify(contentRequests.map((request) => ({ url: request.url, range: request.headers.range, ticket: Boolean(request.headers["x-modu-preview-ticket"]) })).slice(0, 4)));
  check("票据不出现在任何请求 URL 中", contentRequests.every((request) => !request.url.includes(previewTicket)) && !previewTicket.includes("report.pdf"));
  check("预览弹窗保留下载原文件出口", await modal.getByRole("button", { name: /下载原文件/ }).isVisible());
  await closePreview();

  console.log("Markdown");
  externalRequests.length = 0;
  await openPreview("guide.md");
  const mdFrame = await frameOf();
  await mdFrame.locator("h1").waitFor({ state: "visible" });
  await page.waitForTimeout(300);
  const mdHtml = await mdFrame.locator("body").innerText();
  check("Markdown 正常渲染标题与正文", mdHtml.includes("预览标题") && mdHtml.includes("Markdown"), mdHtml.slice(0, 200));
  check("Markdown 原始脚本未执行", (await mdFrame.evaluate(() => window.__markdownXss)) === undefined);
  check("Markdown javascript: 链接被清除", (await mdFrame.locator('a[href^="javascript"]').count()) === 0);
  check(
    "Markdown 外部图片被 CSP 拦截（无成功响应 + 有 CSP 报告）",
    externalResponses.length === 0 && consoleErrors.some((message) => message.includes("Content Security Policy") && message.includes("example.com")),
    JSON.stringify({ externalRequests, externalResponses, errors: consoleErrors.slice(0, 3) }),
  );
  const mdSandbox = await modal.locator("iframe").getAttribute("sandbox");
  check("Markdown iframe 为无脚本沙箱", mdSandbox === "", mdSandbox);
  const mdCsp = await mdFrame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  check("Markdown 文档带 default-src 'none' CSP", Boolean(mdCsp?.includes("default-src 'none'")) && mdCsp.includes("img-src data: blob:"), mdCsp);
  await closePreview();

  console.log("纯文本 / 图片");
  await openPreview("notes.txt");
  const textFrame = await frameOf();
  await textFrame.locator("pre").waitFor({ state: "visible" });
  check("纯文本按纯文本渲染（不执行标签）", (await textFrame.locator("pre").innerText()).includes("Plain text preview OK"));
  await closePreview();
  await openPreview("image.png");
  const img = modal.locator("img");
  await img.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const element = document.querySelector(".ant-modal img");
    return element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0;
  });
  check("光栅图片正常显示", (await img.evaluate((element) => element.naturalWidth)) === 1);
  await closePreview();

  console.log("DOCX");
  await openPreview("spec.docx");
  const docxFrame = await frameOf();
  await docxFrame.locator("text=Preview DOCX OK").waitFor({ state: "visible", timeout: 15_000 });
  const docxText = await docxFrame.locator("body").innerText();
  check("DOCX 渲染正文与中文", docxText.includes("Preview DOCX OK") && docxText.includes("第二段：在线预览"), docxText.slice(0, 200));
  check("DOCX iframe 不含 allow-scripts", ((await modal.locator("iframe").getAttribute("sandbox")) ?? "").indexOf("allow-scripts") < 0);
  await closePreview();
  await openPreview("bomb.docx");
  await modal.locator(".ant-alert-error").waitFor({ state: "visible", timeout: 10_000 });
  check("DOCX 压缩比异常被 ZIP 预检拒绝", (await modal.innerText()).includes("压缩比异常"));
  await closePreview();

  console.log("XLSX");
  await openPreview("data.xlsx");
  await modal.locator("table").waitFor({ state: "visible", timeout: 15_000 });
  const sheetText = await modal.locator("table").innerText();
  check("XLSX 渲染单元格文本与数值", sheetText.includes("Alpha") && sheetText.includes("42") && sheetText.includes("Name"), sheetText.slice(0, 200));
  check("XLSX 显示解析边界说明", (await modal.innerText()).includes("不计算公式"));
  await modal.getByRole("button", { name: "Data" }).click();
  await page.waitForFunction(() => document.querySelector(".ant-modal table")?.textContent?.includes("Second sheet"));
  check("XLSX 可切换第二个工作表", (await modal.locator("table").innerText()).includes("Second sheet"));
  await closePreview();

  console.log("不支持类型兜底");
  await openPreview("legacy.html");
  await modal.locator(".ant-result-title").waitFor({ state: "visible" });
  check("HTML 不渲染，提示暂不支持并保留下载", (await modal.innerText()).includes("暂不支持在线预览") && (await modal.getByRole("button", { name: /下载原文件/ }).isVisible()));
  await closePreview();

  // 两个预期内的浏览器日志：CSP 拦截外部图片、415 不支持预览的 HTTP 状态
  const unexpectedConsoleErrors = consoleErrors.filter(
    (message) => !message.includes("Content Security Policy") && !message.includes("415 (Unsupported Media Type)"),
  );
  check("预览期间无非预期控制台 error", unexpectedConsoleErrors.length === 0, JSON.stringify(unexpectedConsoleErrors.slice(0, 3)));
  check("预览期间无未捕获页面异常", pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 3)));
} finally {
  if (browser) await browser.close().catch(() => undefined);
  if (serve) serve.kill("SIGTERM");
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} attach-preview-browser: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
