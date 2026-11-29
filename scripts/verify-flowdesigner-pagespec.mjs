#!/usr/bin/env node
/**
 * 里程碑验证（手动，不进 verify:all）：FlowDesigner 物料在**真实 PageSpec 运行时的预览入口**里渲染。
 * 依赖 modu-workbench 已构建（`npm run build -w modu-workbench`），否则跳过并提示。
 * 断言：preview.html 页面加载、iframe 指向设计器、iframe 内画布节点 ≥5、无父页面 JS 报错。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "modu-workbench", "dist");
if (!existsSync(path.join(distDir, "preview.html"))) {
  console.error("✗ 缺少 modu-workbench/dist/preview.html：先跑 npm run build -w modu-workbench");
  process.exit(2);
}

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.error("✗ 缺少 playwright（本脚本为手动里程碑验证）");
  process.exit(2);
}

let passed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "flowdesigner-pagespec-"));
const projectDir = path.join(tmp, "proj");
const modu = path.join(projectDir, ".modu");
const port = 38800 + (process.pid % 120);
mkdirSync(path.join(modu, "specs"), { recursive: true });
writeFileSync(path.join(modu, "project.json"), JSON.stringify({ version: 1, id: "wf-native", title: "FlowDesigner PageSpec", defaultRoute: "/" }));
writeFileSync(path.join(modu, "commands.json"), "[]\n");
for (const file of ["rules.json", "integrations.json", "machines.json", "schedules.json", "menus.json"]) writeFileSync(path.join(modu, file), "[]\n");
writeFileSync(path.join(modu, "iam.json"), JSON.stringify({
  version: 1,
  users: [
    { id: "u-fin", username: "fin", status: "active", orgId: "o-a" },
    { id: "u-mgr", username: "mgr", status: "active", orgId: "o-a" },
  ],
  roles: [{ id: "r-fin", code: "finance", name: "财务" }, { id: "r-mgr", code: "manager", name: "主管" }],
  userRoles: [{ userId: "u-fin", roleId: "r-fin" }, { userId: "u-mgr", roleId: "r-mgr" }],
  orgs: [{ id: "o-a", parentId: null, code: "a", name: "A", orgType: "site", path: "/a/", status: "active", sort: 1 }],
  rolePermissions: [
    { roleId: "r-fin", permissionCode: "modu.workflow.define", dataScope: "tenant" },
    { roleId: "r-fin", permissionCode: "modu.workflow.read", dataScope: "tenant" },
    { roleId: "r-fin", permissionCode: "modu.workflow.start", dataScope: "tenant" },
    { roleId: "r-fin", permissionCode: "modu.workflow.decide", dataScope: "tenant" },
    { roleId: "r-mgr", permissionCode: "modu.workflow.read", dataScope: "tenant" },
    { roleId: "r-mgr", permissionCode: "modu.workflow.decide", dataScope: "tenant" },
  ],
}));
const origin = `http://127.0.0.1:${port}`;
writeFileSync(path.join(modu, "specs", "flow-demo.json"), JSON.stringify({
  version: 2,
  id: "flow-demo",
  title: "流程设计器（PageSpec 内嵌）",
  app: "wf-native",
  group: "业务页面",
  root: "root",
  elements: {
    root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["designer"] },
    designer: {
      type: "FlowDesigner",
      props: {
        title: "费用审批流程",
        src: `${origin}/api/app/wf-native/workflow/designers/process?app=wf-native`,
        height: 620,
        allowDomains: [origin],
        auth: "none",
      },
    },
  },
}, null, 2));
writeFileSync(path.join(tmp, "apps.json"), JSON.stringify({ apps: [{ app: "wf-native", dir: projectDir }] }));

console.log("=== FlowDesigner × PageSpec 预览验证 ===");
const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
  cwd: root,
  env: {
    ...process.env,
    MODU_APPS_FILE: path.join(tmp, "apps.json"),
    VITE_PORT_SERVER: String(port),
    MODU_AUTH_DISABLED: "1",
    MODU_WORKFLOW_NATIVE: "1",
    MODU_SERVE_DIST: distDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (chunk) => { serverLog += String(chunk); });
child.stderr.on("data", (chunk) => { serverLog += String(chunk); });

let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${origin}/api/apps`);
      if (response.ok) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  check("modu serve（形态 A：托管 workbench dist）就绪", ready, serverLog.slice(-400));
  if (!ready) throw new Error("serve 未就绪");

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem("modu-actor", "u-fin"));
  // preview.html 只接受父页面 postMessage 的草稿（驾驶舱协议）——用同源 harness 扮演驾驶舱
  const spec = JSON.parse(readFileSync(path.join(modu, "specs", "flow-demo.json"), "utf8"));
  const harness = `<!doctype html><html><body style="margin:0">
<iframe id="preview" src="/preview.html?page=flow-demo&previewOrigin=${encodeURIComponent(origin)}" style="width:1240px;height:860px;border:0"></iframe>
<script>
  const SPEC = ${JSON.stringify(spec)};
  const ORIGIN = ${JSON.stringify(origin)};
  window.addEventListener("message", (event) => {
    if (event.origin !== ORIGIN) return;
    if (event.data && event.data.type === "modu:preview-ready") {
      document.getElementById("preview").contentWindow.postMessage({ type: "modu:preview-spec", spec: SPEC }, ORIGIN);
    }
  });
</script></body></html>`;
  await page.route(`${origin}/harness.html`, (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: harness }));
  await page.goto(`${origin}/harness.html`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  const previewFrame = page.frames().find((candidate) => candidate.url().includes("/preview.html"));
  const previewText = previewFrame ? await previewFrame.locator("body").innerText() : "";
  check("预览页加载 FlowDesigner 页面（驾驶舱握手 + 草稿注入）", previewText.includes("预览草稿") && previewText.includes("流程设计器"), previewText.slice(0, 200));

  const frame = page.frames().find((candidate) => candidate.url().includes("/workflow/designers/process"));
  check("iframe 内设计器页面已加载", frame !== undefined, page.frames().map((candidate) => candidate.url()));
  if (frame) {
    await frame.waitForTimeout(1200);
    const nodeCount = await frame.locator("[data-node]").count();
    const edgeCount = await frame.locator("path.edge").count();
    check("iframe 内画布渲染节点/连线（默认费用审批图）", nodeCount >= 5 && edgeCount >= 4, { nodeCount, edgeCount });
  }
  check("父页面无未捕获 JS 报错", errors.length === 0, errors);

  mkdirSync(path.join(root, "design", "designer-screenshots"), { recursive: true });
  await page.screenshot({ path: path.join(root, "design", "designer-screenshots", "flowdesigner-pagespec.png"), fullPage: false });
  console.log("  截图：design/designer-screenshots/flowdesigner-pagespec.png");
} catch (error) {
  failures.push(String(error));
  console.error(`✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await browser?.close();
  child.kill("SIGTERM");
}

console.log(failures.length === 0 ? `\n✓ FlowDesigner × PageSpec：${passed} 通过 / 0 失败` : `\n✗ FlowDesigner × PageSpec：${passed} 通过 / ${failures.length} 失败`);
process.exit(failures.length === 0 ? 0 : 1);
