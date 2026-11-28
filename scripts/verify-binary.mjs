#!/usr/bin/env node
/**
 * 服务端单文件二进制冒烟（AGENTS.md §7 verify:binary；deployment.md P2 闸门）。
 *
 *   npm run verify:binary   # = build:binary（bun compile 三平台）+ node scripts/verify-binary.mjs
 *
 * 断言：
 *  1. 产物形态：三平台二进制在场（modu + modu-mcp 双产物，cli-surface.md §14 方案 D）、
 *     体积合理（bun 运行时 ~60MB + bundle + wasm 资产）、文件头与目标平台相符（Mach-O / ELF / PE）
 *  2. 可启动（仅原生 darwin-arm64 可在本机实测）：单文件启动即证明 PGlite 迁移、
 *     MBEL wasm（import attribute 内嵌）、逻辑 spec 校验全部在二进制内完成
 *  3. 行为抽查：/health 与 /api/logic/bundle 响应与 dist 产物一致（完整行为等价由
 *     verify:server 守护；二进制与 dist 是同一份 bundle，此处抽查资产内嵌通道）
 *  4. hub 子命令：同一二进制 `modu hub` 启动本地 hub（/healthz + /__modu/config）
 *     —— server+hub 合一的冒烟（deployment.md 路线 ②）
 *  5. modu-mcp 二进制协议冒烟 + 载体边界（§14.1，L25）：initialize / tools/list / tools/call 全走 stdio，
 *     stdout 纯净（每行合法 JSON-RPC）+ 22 工具齐全 + list_materials 实调 + 版本同源；
 *     子进程工具（project_build/serve）二进制态明确拒绝不假成功、project_create 护栏 no-op、
 *     spec_apply 默认提案制 / --allow-apply 开启、只读 sidecar healthz 200 + 跨源 Origin 403
 *
 * 零网络：只打本机回环；不触发带真实外联的命令。
 * 边界（诚实声明）：linux/windows 产物只做文件头校验，运行时行为需在目标平台补测。
 */
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binDir = path.join(root, "modu-server", "dist", "bin");
const distDir = path.join(root, "modu-server", "dist");
const projectDir = path.join(root, "examples", "water-quality");

const TARGETS = [
  { file: "modu-darwin-arm64", magic: [0xcf, 0xfa, 0xed, 0xfe], label: "Mach-O arm64", platform: "darwin", arch: "arm64", native: process.platform === "darwin" && process.arch === "arm64" },
  { file: "modu-linux-x64", magic: [0x7f, 0x45, 0x4c, 0x46], label: "ELF x64", platform: "linux", arch: "x64", native: false },
  { file: "modu-windows-x64.exe", magic: [0x4d, 0x5a], label: "PE x64", platform: "win32", arch: "x64", native: false },
];

// 仓库里各平台的原生绑定字节（latin1 = 二进制安全的单字节映射，可直接对产物内容做子串判定）。
// 用途见下方「未内嵌异平台绑定」断言：只比文件头的话，外壳是 PE 而里面揣着 Mach-O 也会判绿。
const bindingBytes = new Map(
  readdirSync(path.join(root, "packages", "native"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^(darwin|linux|win32)-/.test(entry.name))
    .map((entry) => {
      const file = path.join(root, "packages", "native", entry.name, "index.node");
      return [entry.name, existsSync(file) ? readFileSync(file, "latin1") : ""];
    })
    .filter(([, bytes]) => bytes.length > 0),
);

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 200)}`}`);
  }
}

function headBytes(file, count) {
  const buffer = Buffer.alloc(count);
  const handle = openSync(file, "r"); // 存在性由调用方保证
  try {
    readSync(handle, buffer, 0, count, 0);
  } finally {
    closeSync(handle);
  }
  return buffer;
}

// ---- 1. 产物形态（modu 与 modu-mcp 双产物同标准）----
console.log("产物形态（modu + modu-mcp）");
// sourcemap 不进二进制（L146 阶段 2c）：断言对象是**内嵌的 JS 源**（bundle + workbench 壳），
// 不是整份二进制。为什么改了实现（L164 实测）：bun 自己的 linux/windows 运行时里就带着
// `.js.map` 与 `sourceMappingURL=` 字面量（sourcemap 处理机器码），对 125MB 二进制做 needle
// 扫描会在跨平台产物上假红（darwin 运行时恰好没有这个串，所以以前只测原生产物时看不出来）。
const embeddedJs = [path.join(distDir, "modu.mjs"), path.join(distDir, "modu-mcp.mjs")];
(function walkEmbeddedJs(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkEmbeddedJs(full);
    else if (/\.(js|mjs|html|css)$/.test(entry.name)) embeddedJs.push(full);
  }
})(path.join(distDir, "wb-dist"));
const mapRefs = embeddedJs.filter((file) => readFileSync(file, "latin1").includes(".js.map"));
check(`内嵌 JS 零 .js.map 引用（${embeddedJs.length} 个文件；抓旧产物悬空注释）`, mapRefs.length === 0, mapRefs.map((file) => path.relative(root, file)));

let skipped = 0;
for (const target of TARGETS) {
  const mcpFile = target.file.replace(/^modu-/, "modu-mcp-");
  for (const file of [target.file, mcpFile]) {
    const full = path.join(binDir, file);
    if (!existsSync(full)) {
      if (target.native) {
        check(`${file} 存在`, false);
      } else {
        // 跨平台运行时需从 bun CDN 下载（受限网络/打包机差异都可能缺席）——缺席如实声明，不算失败，
        // 但也不静默：发布出三平台包是打包机的事，见 deployment.md 差距与路线
        skipped += 1;
        console.log(`  ○ ${file} 未构建（跨平台运行时需 bun CDN 下载；如需三平台包，在具备外网的打包机跑 build:binary all）`);
      }
      continue;
    }
    const size = statSync(full).size;
    check(`${file} 体积合理（${(size / 1024 / 1024).toFixed(1)} MB）`, size > 50 * 1024 * 1024 && size < 200 * 1024 * 1024);
    const head = headBytes(full, 4);
    check(`${file} 文件头 = ${target.label}`, target.magic.every((byte, index) => head[index] === byte));
    // 原生绑定内嵌（L164）：只允许内嵌**本平台**的 .node。异平台字节序列出现在产物里 = 运行期
    // require 必然失败的旧病（跨平台构建把构建机的 Mach-O/ELF 塞进 win32 exe，外壳仍是 PE，
    // 只查文件头的门禁判不出）。缺本平台绑定不算失败——nativeKernel.ts 走 TS 兜底。
    const content = readFileSync(full, "latin1");
    const own = bindingBytes.get(`${target.platform}-${target.arch}`);
    if (file === target.file && own) {
      check(`${file} 内嵌本平台原生绑定（${target.platform}-${target.arch}）`, content.includes(own));
    }
    for (const [dir, bytes] of bindingBytes) {
      if (dir === `${target.platform}-${target.arch}`) continue;
      check(`${file} 未内嵌异平台原生绑定（${dir}）`, !content.includes(bytes), { 命中: dir });
    }
  }
}

// ---- 2+3. 原生二进制启动 + 行为抽查 ----
const native = TARGETS.find((target) => target.native);
if (native) {
  const port = 36900 + Math.floor(Math.random() * 100);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(path.join(binDir, native.file), [], {
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_PROJECT_DIR: projectDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));

  console.log(`可启动（${native.file}，本机原生实测）`);
  try {
    let health = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) {
          health = await response.json();
          break;
        }
      } catch {
        /* 尚未就绪 */
      }
      if (logs.join("").includes("启动失败")) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    check("二进制单文件启动（PGlite 迁移 + MBEL wasm 内嵌 + spec 校验）", Boolean(health?.ok));

    if (health?.ok) {
      check("/health 命令清单与预期一致（measurement.create）", Array.isArray(health.commands) && health.commands.includes("measurement.create"));
      const bundleResponse = await fetch(`${base}/api/logic/bundle`);
      const bundleBody = await bundleResponse.json();
      check("/api/logic/bundle 资产内嵌通道可用（rules/machines/commands/integrations 齐全）",
        bundleResponse.status === 200 &&
        Array.isArray(bundleBody.rules) && Array.isArray(bundleBody.machines) &&
        Array.isArray(bundleBody.commands) && Array.isArray(bundleBody.integrations));
      const missing = await fetch(`${base}/api/cmd/__verify_missing__`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {}, actor: "verify" }),
      });
      check("未知命令 POST 短路 422（零外联）", missing.status === 422);
    }
  } catch (error) {
    failed += 1;
    failures.push(String(error instanceof Error ? error.message : error));
    console.log(`  ✗ 执行中断：${error instanceof Error ? error.message : error}`);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.on("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }

  console.log("hub 子命令（同一二进制，server+hub 合一）");
  const tmpParent = await mkdtemp(path.join(tmpdir(), "modu-hub-bin-"));
  try {
    const projDir = path.join(tmpParent, "proj");
    const hubDist = path.join(tmpParent, "dist");
    await mkdir(path.join(projDir, ".modu"), { recursive: true });
    await writeFile(
      path.join(projDir, ".modu", "project.json"),
      JSON.stringify({ version: 1, id: "bin-hub", title: "二进制 hub 冒烟" }),
    );
    await mkdir(hubDist, { recursive: true });
    await writeFile(path.join(hubDist, "index.html"), "<!doctype html><title>bin-hub</title>");
    const hubPort = 37000 + Math.floor(Math.random() * 400);
    const hubChild = spawn(path.join(binDir, native.file), ["hub", "--project", projDir, "--dist", hubDist, "--port", String(hubPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const hubLogs = [];
    hubChild.stdout.on("data", (chunk) => hubLogs.push(String(chunk)));
    hubChild.stderr.on("data", (chunk) => hubLogs.push(String(chunk)));
    try {
      let healthz = null;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          const response = await fetch(`http://127.0.0.1:${hubPort}/healthz`);
          if (response.ok) {
            healthz = await response.json();
            break;
          }
        } catch {
          /* 尚未就绪 */
        }
        if (hubLogs.join("").includes("启动失败")) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      check("modu hub 单文件启动（/healthz，项目识别正确）", Boolean(healthz?.ok) && healthz?.project === "proj");
      const configResponse = await fetch(`http://127.0.0.1:${hubPort}/__modu/config`);
      const config = await configResponse.json();
      check("/__modu/config 只读配置端点可用（project.id 一致）", configResponse.status === 200 && config?.project?.id === "bin-hub");
    } finally {
      hubChild.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => hubChild.on("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
  } finally {
    await rm(tmpParent, { recursive: true, force: true });
  }

  // 内嵌壳（L51，cli-surface.md §14.1）：不带 --dist 起第二会话——静态必须来自二进制内嵌
  // （wb-dist 拍平到 $bunfs 虚拟根）。上一会话（stub + --dist）守显式覆盖路径，本会话守
  // 安装态缺省：壳 HTML 可达 + 日志标「内嵌壳」。两会话互补，共同钉死解析链①③的顺序。
  console.log("hub 内嵌壳（不带 --dist，安装态缺省静态来源）");
  const wbParent = await mkdtemp(path.join(tmpdir(), "modu-hub-embed-"));
  try {
    const projDir = path.join(wbParent, "proj");
    await mkdir(path.join(projDir, ".modu"), { recursive: true });
    await writeFile(
      path.join(projDir, ".modu", "project.json"),
      JSON.stringify({ version: 1, id: "bin-hub", title: "二进制 hub 内嵌壳" }),
    );
    const wbPort = 37200 + Math.floor(Math.random() * 400);
    const wbChild = spawn(path.join(binDir, native.file), ["hub", "--project", projDir, "--port", String(wbPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const wbLogs = [];
    wbChild.stdout.on("data", (chunk) => wbLogs.push(String(chunk)));
    wbChild.stderr.on("data", (chunk) => wbLogs.push(String(chunk)));
    try {
      let homeStatus = 0;
      let homeHtml = "";
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          const response = await fetch(`http://127.0.0.1:${wbPort}/?project=bin-hub`);
          homeStatus = response.status;
          if (response.ok) homeHtml = await response.text();
          break;
        } catch {
          /* 尚未就绪 */
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
      check(
        "内嵌壳缺省：/ 出 workbench 壳 HTML（非 stub、非 404 JSON）",
        homeStatus === 200 && homeHtml.includes('id="root"') && /src="\/assets\/[^"]+\.js"/.test(homeHtml),
        `status=${homeStatus}`,
      );
      check("静态来源标注内嵌壳", wbLogs.join("").includes("内嵌壳"));
    } finally {
      wbChild.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => wbChild.on("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
  } finally {
    await rm(wbParent, { recursive: true, force: true });
  }

  // ---- 4. 动词面覆盖（P2：verify:binary 从 2 个动词扩到 cli.ts 全表，cli-surface.md §5-P2）----
  // 单一事实源：被测动词集直接从 modu-server/src/cli.ts 提取，不在本文件抄一份会腐烂的清单。
  // 每个动词给一个**必然快速失败**的参数（空临时目录当 --project），断言：
  //   ① 进程在超时内退出（挂住 = 它把坏项目当好的开始监听了，红）；
  //   ② 输出无崩溃签名（MODULE_NOT_FOUND / ReferenceError 等 = bun 打包漏了模块，红）。
  // 再加负向断言：dispatcher 独有动词（new/doctor/catalog/…）在 modu 二进制里必须「未知命令」退出 1——
  // modu 二进制覆盖服务端子命令 + validate/test/help（L53/L54，研发闭环与用法进安装态）；MCP 由并排的
  // modu-mcp 二进制承载（§14 方案 D），而不是混进 modu 的动词表。静默吞掉反而危险。
  // mcp 动词本身是个指路分支（L25），单独断言。
  console.log("动词面覆盖（cli.ts 全表，单一事实源 = cli.ts 源码）");
  const cliSrc = readFileSync(path.join(root, "modu-server/src/cli.ts"), "utf8");
  // mcp 是指路分支（指向并排 modu-mcp 二进制），help 是「成功退出」的用法分支（L54）——
  // 两者都不是「坏项目快速失败」语义，单独断言、不进覆盖循环。
  const serverVerbs = [...cliSrc.matchAll(/command === "([a-z][a-z-]*)"/g)]
    .map((m) => m[1])
    .filter((v) => v !== "mcp" && v !== "help" && v !== "version" && v !== "new" && v !== "create"); // version/help 是成功退出分支；new/create 是工程脚手架，不是「坏项目快速失败」
  check("从 cli.ts 提取到服务端动词集", serverVerbs.length >= 11, serverVerbs.join(", "));
  const dispatcherOnlyVerbs = ["pack", "doctor", "catalog", "prompt", "apps", "docker", "platform", "skill", "migrate", "grow", "drift", "compile-workflow"];
  const binPath = path.join(binDir, native.file);
  const crashSignatures = ["Cannot find module", "MODULE_NOT_FOUND", "ReferenceError:", "SyntaxError:", "Segmentation fault"];

  async function runBinary(args, timeoutMs = 10_000, cwd) {
    const child = spawn(binPath, args, { stdio: ["ignore", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    const code = await Promise.race([
      new Promise((resolve) => child.on("exit", (c, signal) => resolve(signal ? `signal:${signal}` : c))),
      new Promise((resolve) => setTimeout(() => {
        child.kill("SIGKILL");
        resolve("timeout");
      }, timeoutMs)),
    ]);
    return { code, output };
  }

  for (const verb of serverVerbs) {
    const emptyDir = await mkdtemp(path.join(tmpdir(), "modu-bin-verb-"));
    try {
      const { code, output } = await runBinary([verb, "--project", emptyDir]);
      const crashed = crashSignatures.some((signature) => output.includes(signature));
      check(
        `modu ${verb}：快速失败退出（退出码 ${code}，无崩溃签名）`,
        code !== "timeout" && code !== 0 && !crashed,
        crashed ? output.slice(0, 160) : code === "timeout" ? "挂住（把坏项目当好的起服务了？）" : "",
      );
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  }
  {
    // 负向样本用仍在 dispatcher 的 doctor（new 早已在 server 载体，pack 自任务卡 O 第 1 步起
    // 进 server 载体——都不能再当「未知命令」）。
    const { code, output } = await runBinary(["doctor"]);
    check(
      "负向：dispatcher 独有动词在 modu 二进制 = 未知命令退出 1",
      code === 1 && output.includes("未知命令"),
      `退出码 ${code}`,
    );
  }
  {
    const pkgVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
    const { code, output } = await runBinary(["version"]);
    check("modu version：输出构建版本", code === 0 && output.trim() === `modu ${pkgVersion}`, { code, output: output.trim(), expected: pkgVersion });
  }
  {
    // new 是有效的工程脚手架：在临时 cwd 里建到显式 --dir，退出 0 且骨架在场。
    const dir = await mkdtemp(path.join(tmpdir(), "modu-bin-new-"));
    try {
      const target = path.join(dir, "demo");
      const { code, output } = await runBinary(["new", "--dir", target, "--id", "demo", "--title", "Demo"], 20_000, dir);
      check("modu new：二进制态可建项目", code === 0 && existsSync(path.join(target, ".modu", "project.json")), { code, output: output.slice(0, 160) });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  {
    // L54：help 进 server 载体——安装态 `modu help` / `modu --help` 必须是退出 0 + 用法，
    // 而不是「未知命令」。这两个不是覆盖循环里的「坏输入快速失败」语义。
    const plain = await runBinary(["help"]);
    check(
      "modu help：退出 0 + 用法（L54，安装态可用）",
      plain.code === 0 && plain.output.includes("用法：modu"),
      `退出码 ${plain.code}，输出：${plain.output.slice(0, 120)}`,
    );
    const dashed = await runBinary(["--help"]);
    check(
      "modu --help：退出 0 + 用法",
      dashed.code === 0 && dashed.output.includes("用法：modu"),
      `退出码 ${dashed.code}，输出：${dashed.output.slice(0, 120)}`,
    );
  }
  {
    // mcp 指路分支（L25）：退出 1 且指向并排 modu-mcp 二进制，不死胡同「未知命令」
    const { code, output } = await runBinary(["mcp"]);
    check(
      "modu mcp 指路并排 modu-mcp 二进制（退出 1，含 modu-mcp）",
      code === 1 && output.includes("modu-mcp") && !output.includes("未知命令"),
      `退出码 ${code}`,
    );
  }

  // ---- 5. modu-mcp 二进制：协议冒烟 + 载体边界（§14 方案 D / §14.1，L25）----
  console.log("modu-mcp 二进制（MCP stdio 协议 + 载体边界冒烟）");
  {
    const mcpPath = path.join(binDir, native.file.replace(/^modu-/, "modu-mcp-"));
    if (!existsSync(mcpPath)) {
      check("modu-mcp 二进制在场", false);
    } else {
      const pkgVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
      // 空闲回环端口给只读 sidecar（缺省 3218 可能被占）
      const sidecarPort = await new Promise((resolve) => {
        const srv = net.createServer();
        srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
      });
      // 临时绑定项目（让 requireProject 通过，载体护栏才是被测项）+ 非仓库 cwd（project_create 护栏 no-op）
      const probeProj = await mkdtemp(path.join(tmpdir(), "modu-mcp-proj-"));
      await mkdir(path.join(probeProj, ".modu"), { recursive: true });
      await writeFile(path.join(probeProj, ".modu", "project.json"), JSON.stringify({ id: "probe", title: "probe" }));
      const probeCwd = await mkdtemp(path.join(tmpdir(), "modu-mcp-cwd-"));

      // 跑一场 MCP 会话：发请求 → 等齐响应 →（可选）sidecar 实测 → 杀进程
      async function mcpSession(requests, { args = [], sidecar = false } = {}) {
        const child = spawn(mcpPath, args, {
          stdio: ["pipe", "pipe", "pipe"],
          cwd: probeCwd,
          env: { ...process.env, MODU_PROJECT_DIR: probeProj, MODU_MCP_HTTP_PORT: String(sidecarPort) },
        });
        let stdoutBuf = "";
        let stderrTail = "";
        child.stdout.on("data", (chunk) => (stdoutBuf += String(chunk)));
        child.stderr.on("data", (chunk) => (stderrTail += String(chunk)));
        for (const r of requests) child.stdin.write(JSON.stringify(r) + "\n");
        const wantIds = requests.map((r) => r.id);
        let parsed = [];
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          parsed = stdoutBuf.split("\n").filter(Boolean).flatMap((line) => {
            try { return [JSON.parse(line)]; } catch { return []; }
          });
          if (wantIds.every((id) => parsed.some((m) => m.id === id))) break;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        let sidecarResult;
        if (sidecar) {
          try {
            const hz = await fetch(`http://127.0.0.1:${sidecarPort}/healthz`, { signal: AbortSignal.timeout(2000) });
            const evil = await fetch(`http://127.0.0.1:${sidecarPort}/specs`, { headers: { Origin: "https://evil.example" }, signal: AbortSignal.timeout(2000) });
            sidecarResult = { health: hz.status, evil: evil.status };
          } catch (error) { sidecarResult = { error: String(error?.message ?? error) }; }
        }
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((resolve) => child.on("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
        const lines = stdoutBuf.split("\n").filter(Boolean);
        const allJson = lines.length > 0 && lines.every((line) => {
          try { JSON.parse(line); return true; } catch { return false; }
        });
        const byId = (id) => parsed.find((m) => m.id === id);
        const toolText = (id) => byId(id)?.result?.content?.[0]?.text ?? "";
        return { allJson, byId, toolText, sidecarResult, stderrTail };
      }

      const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify-binary", version: "0" } } };
      const tc = (id, name, args = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

      try {
        // 会话 A：协议 + 只读 + 载体拒绝 + project_create 护栏 no-op + spec_apply 默认提案制 + sidecar
        const A = await mcpSession([
          init,
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
          tc(3, "list_materials"),
          tc(4, "project_build"),
          tc(5, "project_serve"),
          tc(6, "project_create", { path: path.join(probeCwd, "created"), id: "created" }),
          tc(7, "spec_apply"),
        ], { sidecar: true });
        check("modu-mcp stdout 纯净（每行合法 JSON-RPC，无 banner 污染）", A.allJson);
        check("initialize 握手（serverInfo = modu-studio-mcp）", A.byId(1)?.result?.serverInfo?.name === "modu-studio-mcp");
        check("serverInfo.version 与包版本同源（L25，不再硬编码）", A.byId(1)?.result?.serverInfo?.version === pkgVersion, A.byId(1)?.result?.serverInfo?.version);
        const tools = A.byId(2)?.result?.tools;
        check("tools/list 齐全（≥22 工具）", Array.isArray(tools) && tools.length >= 22, tools?.length);
        const mat = A.toolText(3);
        check("tools/call list_materials 实调（物料目录在二进制内可用，资产内嵌通道命中）", mat.includes("materials") && mat.length > 200);
        check("project_build 二进制态明确拒绝（不假成功，L25）", A.byId(4)?.result?.isError === true && A.toolText(4).includes("需要仓库态"));
        check("project_serve 二进制态明确拒绝（指路 modu hub，L25）", A.byId(5)?.result?.isError === true && A.toolText(5).includes("需要仓库态"));
        check("project_create 非仓库 cwd 可建（护栏 no-op，L25）", A.byId(6)?.result?.isError !== true && A.toolText(6).includes('"ok": true'));
        check("spec_apply 默认提案制（无 --allow-apply 拒绝，铁律 4）", A.byId(7)?.result?.isError === true && A.toolText(7).includes("未启用"));
        check("只读 sidecar healthz 200（二进制内提案端口可用）", A.sidecarResult?.health === 200, A.sidecarResult);
        check("sidecar 跨源 Origin 拒绝 403（窄例外 3）", A.sidecarResult?.evil === 403, A.sidecarResult);

        // 会话 B：--allow-apply 显式开启 → spec_apply 越过提案制门禁
        const B = await mcpSession([init, tc(2, "spec_apply")], { args: ["--allow-apply"] });
        check("--allow-apply 开启 spec_apply（不再「未启用」，L25）", B.byId(2)?.result?.isError === true && !B.toolText(2).includes("未启用"), B.toolText(2).slice(0, 80));
      } catch (error) {
        failed += 1;
        failures.push(String(error instanceof Error ? error.message : error));
        console.log(`  ✗ modu-mcp 执行中断：${error instanceof Error ? error.message : error}`);
      } finally {
        await rm(probeProj, { recursive: true, force: true });
        await rm(probeCwd, { recursive: true, force: true });
      }
    }
  }
} else {
  console.log("可启动：本机不是 darwin-arm64，跳过原生实测（跨平台产物仅文件头校验）");
}

console.log(`\nverify:binary：${passed} 项通过，${failed} 项失败${skipped > 0 ? `，${skipped} 个跨平台产物缺席（未构建）` : ""}`);
if (failed > 0) {
  for (const name of failures) console.log(`  ✗ ${name}`);
  process.exit(1);
}
console.log("✓ 服务端二进制纪律全部通过");
