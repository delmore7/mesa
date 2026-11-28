#!/usr/bin/env node
/**
 * verify:edition-build —— 版次构建门禁（docs/requirements/editions.md §5）。
 *
 * 社区版产物**物理不含企业码实现**（strings 断言级），三层裁剪里的第一层是构建期：
 * 前端 BUILD_EDITION 三元 DCE（Rollup 丢企业 chunk）+ server enterpriseSurface seam
 * stub 替换（esbuild resolve plugin）。本门禁自包含构建两版并对拍：
 *
 *   E1  两版构建成立（community → modu-workbench/dist-community + modu-server/dist-community；
 *       enterprise → 标准 dist，正向对照的基准）
 *   E2  社区 workbench 产物不含企业实现标记；企业版产物含全部标记（防门禁自我证伪）
 *   E3  社区 server bundle 不含 seam 内串（DDL/路由注册/铺底日志）；企业版含
 *   E4  社区 serve 冒烟：/health.edition=community · features 无 system ·
 *       /api/system/skeleton 404（stub 不注册）· 登录成功（鉴权链在社区版完整保留）
 *   E5  企业 serve 冒烟：/health.edition=enterprise · features 含 system ·
 *       /api/system/skeleton 非 404（路由注册在）· 登录成功
 *   E6  社区 check：features 含 system 的 manifest 被干净拒绝（FEATURE_NOT_BUILT，
 *       语义 = 「换成含该模块的构建」）
 *
 * 不跑 bun compile：三平台二进制由同一份 modu.mjs 编出，bundle 级断言已覆盖物理形态；
 * binary 内嵌壳（wb-dist）的版次一致性由 build.binary.mjs --edition 的取材路径保证。
 *
 * 前置：packages/native/<platform>-<arch>/index.node（build.mjs 硬依赖；缺则先 `npm run build:native`）。
 * 版次口径：企业码 = editions.json enterprise 清单 11 个 feature 的实现；
 * 权限码字符串不算企业码（标记按实现选：组件导出名 / DDL / 路由注册串 / 铺底日志）。
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
let passed = 0;
let failed = 0;
const children = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 400)}`}`); }
}

/** 实现标记：社区版必须物理缺席、企业版必须在场（E2/E3/E5 正向对照共用一份清单） */
const FRONTEND_MARKERS = [
  "SystemManagement",   // routes.tsx lazy 属性访问（minify 不吃属性名）+ pages/system 导出
  "OrgManagement",      // 同上（pages/business/org）
  "ai-chat",            // core/ai 会话 id 前缀（ai/store.ts）——bootstrap 是 core/ai 唯一挂载点
  "演练场",              // builtin-enterprise 的 playground 菜单标题（唯一出现在企业声明文件）
];
const SERVER_MARKERS = [
  "modu_sys_meta",            // systemSchema/core system schema DDL
  "/api/system/skeleton",     // systemRoutes 路由注册串
  "系统骨架表已升级",           // migrateEnterpriseSchema 日志（seam 真实现）
  "系统骨架铺底",              // seedOnStart 日志（seam 真实现）
];

function bundleOf(workbenchDist) {
  const assets = path.join(root, workbenchDist, "assets");
  if (!existsSync(assets)) return "";
  return readdirSync(assets)
    .filter((name) => /\.js$/.test(name))
    .sort()
    .map((name) => readFileSync(path.join(assets, name), "utf8"))
    .join("\n");
}
function markerCount(haystack, marker) {
  return haystack.split(marker).length - 1;
}

/** 找一个空闲回环端口（探测后立刻释放；serve 绑定前有窄窗口，实践上足够） */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function run(cmd, args, env, label) {
  try {
    execFileSync(cmd, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    return true;
  } catch (error) {
    console.error(`[verify:edition-build] ${label} 失败：\n${String(error.stdout ?? "")}${String(error.stderr ?? error.message)}`.slice(0, 1500));
    return false;
  }
}

async function waitHealthy(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        const body = await response.json();
        if (body?.ok === true) return body;
      }
    } catch { /* 未就绪继续轮询 */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return undefined;
}

/** fetch 的门禁安全包装：服务没起来/连接被拒时返回 undefined，让断言失败而不是抛异常 */
async function safeFetch(url, init) {
  try {
    const response = await fetch(url, init);
    const body = await response.json().catch(() => undefined);
    return { status: response.status, body };
  } catch {
    return undefined;
  }
}

function startServe(bundlePath, projectDir, port, label) {
  const child = spawn(process.execPath, [bundlePath, "serve", "--project", projectDir], {
    cwd: projectDir,
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_JWT_SECRET: "edition-gate-secret-not-for-prod" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stderr?.on("data", (chunk) => { if (String(chunk).includes("Error")) console.error(`[${label}] ${String(chunk).slice(0, 300)}`); });
  return child;
}

async function stopAll() {
  for (const child of children.splice(0)) {
    try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
  }
  // 给 fastify 一点优雅退出时间；PGlite 数据目录不残留锁
  await new Promise((resolve) => setTimeout(resolve, 800));
}

/** 造最小项目：社区/企业冒烟各一份（scaffold 的 datasources 形状 + 显式 manifest） */
function writeProject(dir, features, tier) {
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), `${JSON.stringify({
    version: 1,
    id: "edition-gate",
    title: "版次门禁项目",
    defaultRoute: "/",
    features,
    schemas: [],
    resources: { include: ["^.*$"] },
    readOnly: false,
    auth: tier,
  }, null, 2)}\n`);
  writeFileSync(path.join(dir, ".modu", "menus.json"), "[]\n");
  writeFileSync(path.join(dir, ".modu", "models.json"), "[]\n");
  writeFileSync(path.join(dir, ".modu", "datasources.json"), `${JSON.stringify([{
    id: "pglite", kind: "pglite", label: "项目数据源（PGlite）", readOnly: false, enabled: true, isDefault: true,
    description: "verify:edition-build 临时项目",
  }], null, 2)}\n`);
  writeFileSync(path.join(dir, ".modu", "iam.json"), `${JSON.stringify({
    version: 1,
    // orgs 必须在场（iamFile 加载器严格校验：坏文件拒绝，绝不静默降级）；password 档组织为空
    orgs: [],
    users: [{ id: "u-admin", username: "admin", nickname: "门禁管理员", status: "active", createdAt: 1730000000000, updatedAt: 1730000000000 }],
    roles: [{ id: "r-super", code: "super_admin", name: "超级管理员" }],
    userRoles: [{ userId: "u-admin", roleId: "r-super" }],
    rolePermissions: [{ roleId: "r-super", permission: "*" }],
  }, null, 2)}\n`);
}

const PASSWORD = "EditionGate2026!";

async function main() {
  console.log("verify:edition-build —— 版次构建（社区版物理不含企业码）\n");

  const nativeBinding = path.join(root, "packages", "native", `${process.platform}-${process.arch}`, "index.node");
  check("E0 前置：@modu/native 绑定在场（build.mjs 硬依赖）", existsSync(nativeBinding), "缺则先跑 npm run build:native");
  if (!existsSync(nativeBinding)) { console.log(`\n版次构建：${passed} 项通过、${failed} 项失败`); process.exit(1); }

  // ---- E1 两版自包含构建 ----
  console.log("  构建中：community workbench（MODU_EDITION=community vite build）…");
  const okCwb = run("npm", ["run", "build:workbench", "--silent"], { ...process.env, MODU_EDITION: "community" }, "community workbench");
  check("E1a community workbench 构建成立（dist-community/）", okCwb && existsSync(path.join(root, "modu-workbench", "dist-community", "index.html")));
  console.log("  构建中：enterprise workbench（标准 dist）…");
  const okEwb = run("npm", ["run", "build:workbench", "--silent"], process.env, "enterprise workbench");
  check("E1b enterprise workbench 构建成立（dist/）", okEwb && existsSync(path.join(root, "modu-workbench", "dist", "index.html")));
  console.log("  构建中：community server（esbuild + seam stub 替换）…");
  const okCsv = run("node", ["modu-server/build.mjs"], { ...process.env, MODU_EDITION: "community" }, "community server");
  check("E1c community server bundle 成立（dist-community/modu.mjs）", okCsv && existsSync(path.join(root, "modu-server", "dist-community", "modu.mjs")));
  console.log("  构建中：enterprise server …");
  const okEsv = run("node", ["modu-server/build.mjs"], process.env, "enterprise server");
  check("E1d enterprise server bundle 成立（dist/modu.mjs）", okEsv && existsSync(path.join(root, "modu-server", "dist", "modu.mjs")));

  if (failed > 0) { console.log(`\n版次构建：${passed} 项通过、${failed} 项失败（构建失败，跳过断言）`); await stopAll(); process.exit(1); }

  // ---- E2/E3 strings 断言 ----
  const communityBundle = bundleOf("modu-workbench/dist-community");
  const enterpriseBundle = bundleOf("modu-workbench/dist");
  for (const marker of FRONTEND_MARKERS) {
    const communityCount = markerCount(communityBundle, marker);
    const enterpriseCount = markerCount(enterpriseBundle, marker);
    check(`E2 社区 workbench 不含「${marker}」`, communityCount === 0, { 出现次数: communityCount });
    check(`E2 正向对照：企业 workbench 含「${marker}」`, enterpriseCount > 0, { 出现次数: enterpriseCount });
  }
  const communityServer = existsSync(path.join(root, "modu-server", "dist-community", "modu.mjs"))
    ? readFileSync(path.join(root, "modu-server", "dist-community", "modu.mjs"), "utf8") : "";
  const enterpriseServer = existsSync(path.join(root, "modu-server", "dist", "modu.mjs"))
    ? readFileSync(path.join(root, "modu-server", "dist", "modu.mjs"), "utf8") : "";
  for (const marker of SERVER_MARKERS) {
    const communityCount = markerCount(communityServer, marker);
    const enterpriseCount = markerCount(enterpriseServer, marker);
    check(`E3 社区 server 不含「${marker}」`, communityCount === 0, { 出现次数: communityCount });
    check(`E3 正向对照：企业 server 含「${marker}」`, enterpriseCount > 0, { 出现次数: enterpriseCount });
  }

  // ---- E4/E5 serve 冒烟 ----
  const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-edition-gate-"));
  try {
    const communityDir = path.join(tmp, "community");
    writeProject(communityDir, ["dashboard", "pages", "datasources"], "password");
    const communityPort = await freePort();
    const credentialSet = (dir, bundle) => run("node", [bundle, "admin", "credential", "set", "--project", dir, "--username", "admin", "--password", PASSWORD], process.env, "credential set");
    check("E4a 社区 admin credential set（IAM CLI 写通道保留，拍板 ②）",
      credentialSet(communityDir, path.join(root, "modu-server", "dist-community", "modu.mjs")));
    startServe(path.join(root, "modu-server", "dist-community", "modu.mjs"), communityDir, communityPort, "community serve");
    const communityHealth = await waitHealthy(`http://127.0.0.1:${communityPort}/health`, 120_000);
    check("E4b 社区 serve /health 可达", communityHealth !== undefined);
    check("E4c /health.edition = community", communityHealth?.edition === "community", communityHealth?.edition);
    check("E4d /health.features 含社区基线且无企业 feature",
      communityHealth !== undefined && Array.isArray(communityHealth.features)
        && communityHealth.features.includes("dashboard") && !communityHealth.features.includes("system"),
      JSON.stringify(communityHealth?.features));
    const skeletonResponse = await safeFetch(`http://127.0.0.1:${communityPort}/api/system/skeleton`);
    check("E4e /api/system/skeleton 404（stub 不注册管理面端点）", skeletonResponse?.status === 404, skeletonResponse?.status);
    const communityLogin = await safeFetch(`http://127.0.0.1:${communityPort}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: PASSWORD }),
    });
    check("E4f 社区版登录成功（casbin/凭据链完整保留）",
      communityLogin?.status === 200 && typeof communityLogin?.body?.token === "string",
      `${communityLogin?.status} ${JSON.stringify(communityLogin?.body).slice(0, 200)}`);

    const enterpriseDir = path.join(tmp, "enterprise");
    writeProject(enterpriseDir, ["dashboard", "pages", "datasources", "system"], "password");
    const enterprisePort = await freePort();
    check("E5a 企业 admin credential set", credentialSet(enterpriseDir, path.join(root, "modu-server", "dist", "modu.mjs")));
    startServe(path.join(root, "modu-server", "dist", "modu.mjs"), enterpriseDir, enterprisePort, "enterprise serve");
    const enterpriseHealth = await waitHealthy(`http://127.0.0.1:${enterprisePort}/health`, 120_000);
    check("E5b 企业 serve /health 可达", enterpriseHealth !== undefined);
    check("E5c /health.edition = enterprise", enterpriseHealth?.edition === "enterprise", enterpriseHealth?.edition);
    check("E5d /health.features 含 system", enterpriseHealth !== undefined && enterpriseHealth.features?.includes("system"), JSON.stringify(enterpriseHealth?.features));
    const enterpriseSkeleton = await safeFetch(`http://127.0.0.1:${enterprisePort}/api/system/skeleton`);
    check("E5e /api/system/skeleton 非 404（路由注册在）", enterpriseSkeleton !== undefined && enterpriseSkeleton.status !== 404, enterpriseSkeleton?.status);
    const enterpriseLogin = await safeFetch(`http://127.0.0.1:${enterprisePort}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: PASSWORD }),
    });
    check("E5f 企业版登录成功", enterpriseLogin?.status === 200, enterpriseLogin?.status);

    // ---- E6 社区 check 拒绝企业 feature ----
    const manifestPath = path.join(communityDir, ".modu", "project.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.features.push("system");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    let checkOutput = "";
    let checkStatus = 0;
    try {
      execFileSync(process.execPath, [path.join(root, "modu-server", "dist-community", "modu.mjs"), "check", "--project", communityDir],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      checkStatus = error.status ?? 1;
      checkOutput = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
    check("E6 社区 check 拒绝 system feature（非零退出）", checkStatus !== 0, `exit=${checkStatus}`);
    check("E6 拒绝语义 = FEATURE_NOT_BUILT（换含该模块的构建）", checkOutput.includes("FEATURE_NOT_BUILT") && checkOutput.includes("system"),
      checkOutput.slice(0, 300));
  } finally {
    await stopAll();
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\n版次构建：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
  process.exit(failed > 0 ? 1 : 0);
}

process.on("exit", () => { for (const child of children) { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } } });

main().catch(async (error) => {
  console.error("[verify:edition-build] 未捕获异常：", error);
  await stopAll();
  process.exit(1);
});
