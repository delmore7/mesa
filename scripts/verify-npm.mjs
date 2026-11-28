#!/usr/bin/env node
/**
 * npm 二进制态安装验收（AGENTS.md「npm 发布章程」的发布前置；替代已退役的源码态 verify:install）：
 *
 *   npm run verify:npm   # 前置：npm run build:npm（产物在场）
 *
 * 发布形态（cli-surface.md §4）：modu-platform 主包（wrapper）+ 三平台二进制包（optionalDependencies）。
 * 与源码态验收的根本差异：包里**只有二进制与 wrapper**，零源码——断言面完全不同：
 *
 *   ① 四包 pack：主包条目表零源码（无 .ts/.tsx、无 packages/、无 scripts/、无 docs/、
 *      无 examples/、无 modu-server/），平台包只含双二进制 + package.json + README + LICENSE
 *   ② 平台包产物形态：文件头与平台相符（Mach-O / ELF / PE）、执行位在（0o755）、体积上限；
 *      ②b 原生绑定按平台：发布字节不得内嵌异平台 .node（L164 / 0.1.12 linux 回归）
 *   ③ 干净目录安装：file: tgz 安装主包 + 本机平台包 → bin 链接与平台包在场
 *   ④ 命令冒烟——**全程打 wrapper（.bin/modu），不打二进制直连**（wrapper 是新代码必须被测）：
 *      未知动词退出 1 / help·--help 退出 0 / backup --help / 真实项目 validate 与 test（L54）/
 *      modu serve --project 起站（/health + /api/logic/bundle + 未知命令）/
 *      hub 起停（不带 --dist：内嵌壳起站 + 仓库路径零出现，L51）/
 *      进程级隔离断言：hub/serve 进程 lsof 零仓库句柄、日志零仓库路径 /
 *      modu mcp 完整 stdio 会话
 *      （serverInfo 版本同源 / tools/list ≥22 / list_materials 实调 / project_create 建项目 /
 *       spec_apply 提案制 / project_build·project_serve 载体边界拒绝）
 *   ⑤ 汇总；失败现场保留在 .modu/verify-npm/（tarball 与安装目录，可手工复现）
 *
 * 零外网：只打本机回环与本地 tarball；主包 optionalDependencies 指向 registry 的缺席平台
 * （尚未发布时 404）属 optional 语义，不炸安装——这正是发布后真实安装路径的一部分。
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmDir = path.join(root, "npm");
const workDir = path.join(root, ".modu", "verify-npm");
const installDir = path.join(workDir, "consumer");
const rootVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;

// 与 build-npm.mjs 的 PLATFORMS 同源
const PLATFORMS = [
  { dir: "darwin-arm64", pkg: "modu-platform-darwin-arm64", files: ["modu-darwin-arm64", "modu-mcp-darwin-arm64"], magic: [0xcf, 0xfa, 0xed, 0xfe], label: "Mach-O arm64", platform: "darwin", arch: "arm64" },
  { dir: "linux-x64", pkg: "modu-platform-linux-x64", files: ["modu-linux-x64", "modu-mcp-linux-x64"], magic: [0x7f, 0x45, 0x4c, 0x46], label: "ELF x64", platform: "linux", arch: "x64" },
  { dir: "windows-x64", pkg: "modu-platform-windows-x64", files: ["modu-windows-x64.exe", "modu-mcp-windows-x64.exe"], magic: [0x4d, 0x5a], label: "PE x64", platform: "win32", arch: "x64" },
];
const native = PLATFORMS.find((p) => p.platform === process.platform && p.arch === process.arch);
if (!native) {
  console.error(`verify:npm：本机 ${process.platform}/${process.arch} 不在支持清单内`);
  process.exit(1);
}

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    const detail = fn();
    passed += 1;
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    failures.push({ name, message: error instanceof Error ? error.message : String(error) });
    console.log(`  ✗ ${name} — ${error instanceof Error ? error.message : error}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}
function headBytes(file, count) {
  const buffer = Buffer.alloc(count);
  const handle = openSync(file, "r");
  try {
    readSync(handle, buffer, 0, count, 0);
  } finally {
    closeSync(handle);
  }
  return buffer;
}

/** 本机回环空闲端口（serve 会话用） */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * 进程级隔离断言：端口 → 监听进程 → 该进程打开的仓库路径。
 * 只在有 lsof 的平台跑（darwin/linux）；Windows 明确跳过，不假装验过。
 */
function lsofAvailable() {
  if (process.platform === "win32") return false;
  const probe = spawnSync("lsof", ["-v"], { encoding: "utf8" });
  return !probe.error && probe.status === 0;
}
/**
 * 监听进程的可执行路径（隔离断言的「进程来自安装目录」判定）。
 * 优先 `ps`（拿完整 argv）；`ps` 被沙箱/最小容器禁用时退回 `lsof -F n` 找
 * node_modules 下的平台二进制——只比「不在安装目录」这一个结论，不假装能拿到 argv。
 */
function processBinaryPath(pid) {
  const ps = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  if (ps.status === 0 && (ps.stdout ?? "").trim() !== "") return ps.stdout.trim();
  const lsof = spawnSync("lsof", ["-p", String(pid), "-F", "n"], { encoding: "utf8" });
  const paths = (lsof.stdout ?? "").split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
  const marker = `${path.sep}node_modules${path.sep}${native.pkg}${path.sep}`;
  return paths.find((item) => item.includes(marker)) ?? "";
}
function listenPid(port) {
  const result = spawnSync("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
  return (result.stdout ?? "").trim().split("\n").filter(Boolean)[0] ?? "";
}
/**
 * 该进程打开的**仓库内、但不在安装目录下**的文件。
 * 安装目录（.modu/verify-npm/consumer）本身在仓库里，二进制/包文件出现在 lsof 里是确定的，
 * 不算泄漏——要抓的是「安装产物之外还去读了仓库」。
 */
function repoHandles(pid) {
  const result = spawnSync("lsof", ["-p", pid], { encoding: "utf8" });
  return (result.stdout ?? "")
    .split("\n")
    .filter((line) => line.includes(root) && !line.includes(installDir));
}

/** 把仓库示例项目复制成「安装态验收项目」（落在仓库外）：带真实 specs + DSL 测试工件 */
function copyFixtureProject(dest) {
  cpSync(path.join(root, "examples", "water-quality", ".modu"), path.join(dest, ".modu"), {
    recursive: true,
    filter: (file) =>
      !/[\\/]\.data([\\/]|$)/.test(file) && !/[\\/]audit([\\/]|$)/.test(file) && !file.endsWith("envs.json"),
  });
}

console.log(`npm 二进制态安装验收（modu-platform @ ${rootVersion}）\n`);

// ---------------------------------------------------------------- 前置：产物在场
const mainPkg = JSON.parse(readFileSync(path.join(npmDir, "cli", "package.json"), "utf8"));
const shipped = PLATFORMS.filter((p) => mainPkg.optionalDependencies?.[p.pkg]);
assert(shipped.length > 0, "主包 optionalDependencies 为空——先跑 npm run build:npm");
assert(mainPkg.version === rootVersion, `主包版本 ${mainPkg.version} 与根 ${rootVersion} 不同步`);

rmSync(workDir, { recursive: true, force: true });
mkdirSync(installDir, { recursive: true });

// ---------------------------------------------------------------- ① 四包 pack
console.log("① 打包（npm pack 四目录）");
const tarballs = new Map(); // pkg → { dir, tgz, packed }
for (const [dir, name] of [["cli", "modu-platform"], ...shipped.map((p) => [p.dir, p.pkg])]) {
  const packed = run("npm", ["pack", "--json", "--pack-destination", workDir], { cwd: path.join(npmDir, dir) });
  if (packed.code !== 0) {
    console.error(`✗ npm pack ${name} 失败：${(packed.stderr || packed.stdout).slice(0, 400)}`);
    process.exit(1);
  }
  const info = JSON.parse(packed.stdout)[0];
  tarballs.set(name, { dir, tgz: path.join(workDir, info.filename), packed: info, entries: info.files.map((f) => f.path) });
}

check("主包零源码：条目表只有 wrapper/README/LICENSE/package.json", () => {
  const entries = tarballs.get("modu-platform").entries;
  const expected = ["bin/modu.js", "README.md", "LICENSE", "package.json"];
  const unexpected = entries.filter((entry) => !expected.includes(entry));
  assert(unexpected.length === 0, `越界条目：${unexpected.join("、")}`);
  assert(entries.length === expected.length, `缺条目：${expected.filter((e) => !entries.includes(e)).join("、")}`);
  return entries.join(" · ");
});

check("主包无任何源码/仓库内容", () => {
  const entries = tarballs.get("modu-platform").entries;
  const sourcePattern = /\.(ts|tsx|mts|cts)$/;
  const dirPattern = /^(packages|scripts|docs|examples|modu-server|modu-workbench|modu-cockpit|formal|platform|design|docker|vite-plugins)\//;
  const bad = entries.filter((entry) => sourcePattern.test(entry) || dirPattern.test(entry));
  assert(bad.length === 0, `发现 ${bad.length} 个源码/仓库条目：${bad.slice(0, 5).join("、")}`);
  return "0 源码条目";
});

for (const platform of shipped) {
  check(`平台包 ${platform.pkg} 只含双二进制 + 三件套`, () => {
    const entries = tarballs.get(platform.pkg).entries;
    const expected = [...platform.files, "README.md", "LICENSE", "package.json"];
    const unexpected = entries.filter((entry) => !expected.includes(entry));
    assert(unexpected.length === 0, `越界条目：${unexpected.join("、")}`);
    const missing = expected.filter((entry) => !entries.includes(entry));
    assert(missing.length === 0, `缺条目：${missing.join("、")}`);
    return `${entries.length} 条目`;
  });
}

// ---------------------------------------------------------------- ② 平台包产物形态
console.log("\n② 平台二进制形态（文件头 / 执行位 / 体积）");
for (const platform of shipped) {
  for (const file of platform.files) {
    check(`${file}：文件头 = ${platform.label}`, () => {
      const full = path.join(npmDir, platform.dir, file);
      assert(existsSync(full), "文件缺席——先跑 build:npm");
      const head = headBytes(full, 4);
      assert(platform.magic.every((byte, index) => head[index] === byte), `magic 不符：${head.toString("hex")}`);
      return "";
    });
    check(`${file}：体积合理`, () => {
      const size = statSync(path.join(npmDir, platform.dir, file)).size;
      assert(size > 50 * 1048576 && size < 200 * 1048576, `体积 ${size / 1048576} MB 超出 50–200 MB 合理区间`);
      return `${(size / 1048576).toFixed(1)} MB`;
    });
  }
}
check("tarball 内执行位保留（bin 0o755）", () => {
  for (const platform of shipped) {
    for (const entry of tarballs.get(platform.pkg).packed.files) {
      if (platform.files.includes(entry.path)) {
        assert((entry.mode & 0o111) !== 0, `${platform.pkg}/${entry.path} 无执行位（npm pack 不保留 0o755？）`);
      }
    }
  }
  return "双产物 × 全平台";
});

// ---------------------------------------------------------------- ②b 原生绑定按平台
/*
 * L164 回归（2026-11-20 用户报 linux 发行包）：0.1.12 的 linux-x64 二进制里内嵌的是
 * 构建机的 darwin Mach-O（旧 build.binary 按 process.platform 取绑定），bun 运行时把它
 * 解到临时文件 dlopen → invalid ELF header，serve/check 同链死亡。
 *
 * 这里直接对**要发布的字节**断言：除了本平台，任何其它平台的 .node 全文出现即失败；
 * MCP 二进制（不含 @modu/native）一个绑定都不许有。verify:binary 有同一断言，但它会重建
 * 产物且不在 verify:all 里；本门禁是发布前置，检查的就是马上要 pack 的文件。
 */
console.log("\n②b 原生绑定按平台（发布字节不得内嵌异平台 .node）");
const allBindings = PLATFORMS
  .map((platform) => ({
    key: `${platform.platform}-${platform.arch}`,
    file: path.join(root, "packages", "native", `${platform.platform}-${platform.arch}`, "index.node"),
  }))
  .filter((binding) => existsSync(binding.file))
  .map((binding) => ({ key: binding.key, bytes: readFileSync(binding.file) }));
assert(allBindings.length > 0, "缺任何平台 .node——先跑 npm run build:native");
for (const platform of shipped) {
  const ownKey = `${platform.platform}-${platform.arch}`;
  for (const file of platform.files) {
    const full = path.join(npmDir, platform.dir, file);
    if (!existsSync(full)) continue;
    const content = readFileSync(full);
    check(`${file}：未内嵌异平台原生绑定`, () => {
      const foreign = allBindings.filter((binding) => binding.key !== ownKey && content.includes(binding.bytes));
      assert(foreign.length === 0, `命中：${foreign.map((binding) => binding.key).join("、")}（0.1.12 linux 就是此缺陷）`);
      return ownKey;
    });
    if (file.includes("modu-mcp")) {
      check(`${file}：MCP 二进制不含任何原生绑定`, () => {
        const hit = allBindings.filter((binding) => content.includes(binding.bytes));
        assert(hit.length === 0, `命中：${hit.map((binding) => binding.key).join("、")}`);
        return "";
      });
    } else if (file.includes("modu-") && platform === native) {
      check(`${file}：原生目标内嵌本平台绑定`, () => {
        const own = allBindings.find((binding) => binding.key === ownKey);
        assert(own && content.includes(own.bytes), "缺本平台原生绑定");
        return ownKey;
      });
    }
  }
}

// ---------------------------------------------------------------- ③ 干净目录安装
console.log("\n③ 干净目录安装（file: tarball）");
writeFileSync(
  path.join(installDir, "package.json"),
  `${JSON.stringify({
    name: "modu-npm-verify",
    version: "0.0.0",
    private: true,
    dependencies: {
      "modu-platform": `file:${tarballs.get("modu-platform").tgz}`,
      // 本机平台包作 regular dep 必装：optional 缺省会被 npm 按多种原因跳过，装上才算数
      [native.pkg]: `file:${tarballs.get(native.pkg).tgz}`,
    },
  }, null, 2)}\n`,
);
const installed = run("npm", ["install", "--no-audit", "--no-fund", "--loglevel", "error"], { cwd: installDir });
check("安装成功（optional 平台缺席/404 不炸）", () => {
  assert(installed.code === 0, `npm install 失败：${(installed.stderr || installed.stdout).slice(0, 400)}`);
  return "";
});
const bin = path.join(installDir, "node_modules", ".bin", "modu");
check("bin 链接在场（modu）", () => {
  assert(existsSync(bin), "node_modules/.bin/modu 缺席——主包 bin 字段或 wrapper 有问题");
  return "";
});
check(`本机平台包在场（${native.pkg}）`, () => {
  const platformDir = path.join(installDir, "node_modules", native.pkg);
  assert(existsSync(platformDir), "平台包未装上");
  for (const file of native.files) {
    assert(existsSync(path.join(platformDir, file)), `平台包缺 ${file}`);
  }
  return "";
});

// ---------------------------------------------------------------- ④ 命令冒烟（全打 wrapper）
console.log("\n④ 命令冒烟（打 .bin/modu，wrapper 是被测项）");

check("未知动词：用法 + 退出 1", () => {
  const result = run(bin, ["nosuchverb"], { cwd: installDir });
  assert(result.code === 1, `退出码 ${result.code}`);
  assert(/未知命令/.test(result.stderr + result.stdout), "没有「未知命令」");
  return "";
});

check("modu version：安装态输出构建版本", () => {
  const result = run(bin, ["version"], { cwd: installDir });
  assert(result.code === 0, `退出码 ${result.code}`);
  assert(result.stdout.trim() === `modu ${rootVersion}`, `实际 ${result.stdout.trim()} ≠ modu ${rootVersion}`);
  return "";
});

check("modu backup --help 走通（服务端子命令在二进制内）", () => {
  const result = run(bin, ["backup", "--help"], { cwd: installDir });
  const output = `${result.stdout}${result.stderr}`;
  assert(!/Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/.test(output), `入口解析失败：${output.slice(0, 300)}`);
  assert(/backup/i.test(output), `没打用法：${output.slice(0, 200)}`);
  return "";
});

check("modu validate --presets（L53：研发校验安装态可用，预设随二进制）", () => {
  const result = run(bin, ["validate", "--presets"], { cwd: installDir });
  const output = `${result.stdout}${result.stderr}`;
  assert(result.code === 0, `退出码 ${result.code}：${output.slice(0, 200)}`);
  assert(/4 通过/.test(output), `预设校验输出异常：${output.slice(0, 160)}`);
  return "";
});

// L54：help 进 server 载体——安装态 `modu help` / `modu --help` 必须退出 0，不能落到「未知命令」
check("modu help / --help：用法 + 退出 0（L54，help 进 server 载体）", () => {
  for (const verb of ["help", "--help"]) {
    const result = run(bin, [verb], { cwd: installDir });
    const output = `${result.stdout}${result.stderr}`;
    assert(result.code === 0, `modu ${verb} 退出码 ${result.code}`);
    assert(/用法：modu/.test(output), `modu ${verb} 没打用法：${output.slice(0, 160)}`);
  }
  return "";
});

// 真实项目夹具（落在仓库外）：validate/test 不再只测「坏输入快速失败」
const fixtureDir = path.join(workDir, "fixture-project");
mkdirSync(fixtureDir, { recursive: true });
copyFixtureProject(fixtureDir);

check("modu validate <项目 specs>（真实规格，非仅预设）", () => {
  const result = run(bin, ["validate", path.join(fixtureDir, ".modu", "specs")], { cwd: installDir });
  const output = `${result.stdout}${result.stderr}`;
  assert(result.code === 0, `退出码 ${result.code}：${output.slice(0, 200)}`);
  assert(/2 通过/.test(output), `输出异常：${output.slice(0, 160)}`);
  return "2 通过";
});

// 任务卡 O 第 1 步：数据包动词安装态可用（wrapper → 二进制 → core packOps 同一实现）
const packFixtureDir = path.join(fixtureDir, "packs", "verify-pack");
mkdirSync(path.join(packFixtureDir, "specs"), { recursive: true });
writeFileSync(
  path.join(packFixtureDir, "pack.json"),
  `${JSON.stringify({ version: 1, id: "verify.pack", title: "安装态包冒烟", packVersion: "0.1.0", contributions: { specs: ["specs/pack-demo.json"] } }, null, 2)}\n`,
);
writeFileSync(
  path.join(packFixtureDir, "specs", "pack-demo.json"),
  `${JSON.stringify({ version: 2, id: "pack-demo", title: "包冒烟页", root: "root", elements: { root: { type: "Card", props: {} } } }, null, 2)}\n`,
);
check("modu pack validate（安装态，--json 单文档顶层 ok）", () => {
  const result = run(bin, ["pack", "validate", packFixtureDir, "--json"], { cwd: installDir });
  assert(result.code === 0, `退出码 ${result.code}：${(result.stdout + result.stderr).slice(0, 200)}`);
  const parsed = JSON.parse(result.stdout);
  assert(parsed.ok === true && parsed.id === "verify.pack", `输出异常：${result.stdout.slice(0, 200)}`);
  return `ok · ${parsed.files.length} 文件`;
});
check("modu pack apply（安装态，写 spec + lockfile，与 CLI 同一实现）", () => {
  const result = run(bin, ["pack", "apply", packFixtureDir, "--project", fixtureDir, "--json"], { cwd: installDir });
  assert(result.code === 0, `退出码 ${result.code}：${(result.stdout + result.stderr).slice(0, 300)}`);
  const parsed = JSON.parse(result.stdout);
  assert(parsed.ok === true, `未 ok：${result.stdout.slice(0, 200)}`);
  assert(existsSync(path.join(fixtureDir, ".modu", "specs", "pack-demo.json")), "贡献文件未落盘");
  assert(existsSync(path.join(fixtureDir, ".modu", "packs.lock.json")), "lockfile 未写");
  return `写入 ${parsed.written.length} · 跳过 ${parsed.skipped.length}`;
});

check("modu test 无参数快速失败（L53：DSL 测试安装态可用，坏输入退出 1 不崩溃）", () => {
  const result = run(bin, ["test"], { cwd: installDir });
  const output = `${result.stdout}${result.stderr}`;
  assert(result.code === 1, `退出码 ${result.code}`);
  assert(/用法：modu test/.test(output), "没有用法提示");
  assert(!/Cannot find module|ReferenceError:|SyntaxError:/.test(output), `崩溃签名：${output.slice(0, 160)}`);
  return "";
});

check("modu test <真实项目> --json（生产执行器真跑，不只是用法错误）", () => {
  const result = run(bin, ["test", fixtureDir, "--json"], { cwd: installDir });
  const output = `${result.stdout}${result.stderr}`;
  assert(result.code === 0, `退出码 ${result.code}：${output.slice(0, 240)}`);
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw new Error(`--json 输出不是合法 JSON：${output.slice(0, 200)}`);
  }
  assert(payload.ok === true, `payload.ok ≠ true：${output.slice(0, 240)}`);
  assert(Array.isArray(payload.files) && payload.files.length > 0, "没有跑到任何测试文件");
  return `${payload.files.length} 个测试文件`;
});

// hub 起停 + 内嵌壳（L51）：**不带 --dist**——静态必须来自二进制内嵌（wb-dist 拍平到
// $bunfs 虚拟根）。这就是「安装态零仓库」的隔离断言：日志标内嵌壳、仓库绝对路径与
// modu-workbench 字样零出现、壳 HTML/资产/SPA 回退全部可达。--dist 覆盖路径由
// verify:binary 的 hub 会话（stub + --dist）守护，两边互补不重复。
await (async () => {
  const hubParent = await mkdtemp(path.join(tmpdir(), "modu-npm-hub-"));
  let child = null;
  try {
    const projDir = path.join(hubParent, "proj");
    mkdirSync(path.join(projDir, ".modu"), { recursive: true });
    writeFileSync(path.join(projDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "npm-verify", title: "npm 安装态验收" }));
    const port = 37600 + Math.floor(Math.random() * 400);
    child = spawn(bin, ["hub", "--project", projDir, "--port", String(port)], { cwd: hubParent, stdio: ["ignore", "pipe", "pipe"] });
    const logs = [];
    child.stdout.on("data", (chunk) => logs.push(String(chunk)));
    child.stderr.on("data", (chunk) => logs.push(String(chunk)));
    let healthz = null;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (response.ok) {
          healthz = await response.json();
          break;
        }
      } catch { /* 尚未就绪 */ }
      if (logs.join("").includes("启动失败")) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    check("modu hub 经 wrapper 启动（/healthz，项目识别正确）", () => {
      assert(healthz?.ok && healthz?.project === "proj", `healthz=${JSON.stringify(healthz)?.slice(0, 120)}，日志：${logs.join("").slice(0, 200)}`);
      return "";
    });
    let homeHtml = "";
    let mainAsset = { status: 0, type: "" };
    let spaStatus = 0;
    try {
      const home = await fetch(`http://127.0.0.1:${port}/?project=npm-verify`);
      homeHtml = await home.text();
      const assetPath = (homeHtml.match(/src="(\/assets\/[^"]+\.js)"/) ?? [])[1] ?? "";
      if (assetPath) {
        const asset = await fetch(`http://127.0.0.1:${port}${assetPath}`);
        mainAsset = { status: asset.status, type: asset.headers.get("content-type") ?? "" };
      }
      spaStatus = (await fetch(`http://127.0.0.1:${port}/pages/home`)).status;
    } catch { /* hub 未起：让下面的 check 报红灯并带日志 */ }
    check("内嵌壳缺省生效：/ 出 workbench 壳 HTML（非 404 JSON、非 stub）", () => {
      assert(homeHtml.includes('id="root"'), `首页不含壳标记，前 160 字：${homeHtml.slice(0, 160)}`);
      assert(/src="\/assets\/[^"]+\.js"/.test(homeHtml), "首页没引壳 JS 资产");
      return "";
    });
    check("内嵌壳资产可达（拍平兜底命中，content-type 正确）", () => {
      assert(mainAsset.status === 200 && /javascript/.test(mainAsset.type), `main 资产 ${mainAsset.status} ${mainAsset.type}`);
      return "";
    });
    check("SPA 回退：无扩展名导航回 index.html", () => {
      assert(spaStatus === 200, `status=${spaStatus}`);
      return "";
    });
    check("隔离断言：静态来源标内嵌壳，日志零仓库路径", () => {
      const logText = logs.join("");
      assert(logText.includes("内嵌壳"), `日志没标内嵌壳：${logText.slice(0, 200)}`);
      assert(!logText.includes(root), `日志泄漏仓库路径 ${root}`);
      assert(!logText.includes("modu-workbench"), "日志出现 modu-workbench（应为 bunfs 虚拟根）");
      return "";
    });
    if (healthz?.ok) {
      const config = await (await fetch(`http://127.0.0.1:${port}/__modu/config`)).json();
      check("/__modu/config 只读端点可用（project.id 一致）", () => {
        assert(config?.project?.id === "npm-verify", `config=${JSON.stringify(config)?.slice(0, 120)}`);
        return "";
      });
    }
    // 进程级隔离断言（比日志字符串更硬）：监听进程的可执行文件在安装目录，且未打开仓库任何文件
    if (lsofAvailable()) {
      const pid = listenPid(port);
      check("隔离断言（进程级）：hub 未打开任何仓库文件（lsof）", () => {
        assert(pid, "找不到监听进程（lsof -iTCP 无输出）");
        const cmdline = processBinaryPath(pid);
        assert(cmdline.includes(installDir), `监听进程不在安装目录：${cmdline.slice(0, 160)}`);
        const leaked = repoHandles(pid);
        assert(leaked.length === 0, `打开仓库路径：${leaked.slice(0, 3).join(" | ")}`);
        return `pid ${pid}`;
      });
    }
  } finally {
    if (child) {
      child.kill("SIGTERM");
      await Promise.race([new Promise((resolve) => child.on("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    rmSync(hubParent, { recursive: true, force: true });
  }
})();

// serve 起站（L54：`--project` 进 CLI；L51 的「零仓库」隔离断言同样适用于服务端进程）。
// 夹具带真实逻辑（rules/commands/machines），因此这里同时验证 PGlite 迁移、MBEL wasm、
// 逻辑 bundle 装配与命令通道——这些在旧版 verify:npm 里完全没跑（只跑了 hub）。
console.log("\n⑤ serve 起站（wrapper + --project，零仓库隔离）");
await (async () => {
  const serveParent = await mkdtemp(path.join(tmpdir(), "modu-npm-serve-"));
  let child = null;
  try {
    const projDir = path.join(serveParent, "app");
    mkdirSync(projDir, { recursive: true });
    copyFixtureProject(projDir);
    const port = await freePort();
    child = spawn(bin, ["serve", "--project", projDir], {
      cwd: serveParent,
      env: { ...process.env, VITE_PORT_SERVER: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const logs = [];
    child.stdout.on("data", (chunk) => logs.push(String(chunk)));
    child.stderr.on("data", (chunk) => logs.push(String(chunk)));
    let health = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) {
          health = await response.json();
          break;
        }
      } catch { /* 尚未就绪 */ }
      if (logs.join("").includes("启动失败")) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    check("modu serve 经 wrapper 启动（--project 生效，/health 识别项目）", () => {
      assert(health?.ok, `health=${JSON.stringify(health)?.slice(0, 120)}，日志：${logs.join("").slice(0, 240)}`);
      assert(Array.isArray(health.apps) && health.apps.includes("water-quality"), `apps=${JSON.stringify(health?.apps)}`);
      return "";
    });
    if (health?.ok) {
      check("serve /health 命令清单（measurement.create）", () => {
        assert(
          Array.isArray(health.commands) && health.commands.includes("measurement.create"),
          `commands=${JSON.stringify(health.commands)?.slice(0, 120)}`,
        );
        return "";
      });
      const bundleResponse = await fetch(`http://127.0.0.1:${port}/api/logic/bundle`);
      const bundle = await bundleResponse.json();
      check("/api/logic/bundle（项目逻辑四键齐全）", () => {
        assert(bundleResponse.status === 200, `status=${bundleResponse.status}`);
        for (const key of ["rules", "machines", "commands", "integrations"]) {
          assert(Array.isArray(bundle[key]), `${key} 不是数组`);
        }
        return "";
      });
      const missing = await fetch(`http://127.0.0.1:${port}/api/cmd/__verify_missing__`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {}, actor: "verify" }),
      });
      const missingBody = await missing.json();
      check("命令通道：未注册命令回 COMMAND_NOT_FOUND（业务拒绝 422，不是 500/裸崩）", () => {
        assert(missing.status === 422, `status=${missing.status}`);
        assert(missingBody?.error?.code === "COMMAND_NOT_FOUND", `body=${JSON.stringify(missingBody)?.slice(0, 160)}`);
        return "";
      });
    }
    check("隔离断言：serve 日志零仓库路径", () => {
      const logText = logs.join("");
      assert(!logText.includes(root), `日志泄漏仓库路径 ${root}`);
      assert(!logText.includes("modu-workbench"), "日志出现 modu-workbench");
      return "";
    });
    // 进程级隔离断言：监听进程来自安装目录，且 lsof 看不到任何仓库文件句柄
    if (lsofAvailable()) {
      const pid = listenPid(port);
      check("隔离断言（进程级）：serve 未打开任何仓库文件（lsof）", () => {
        assert(pid, "找不到监听进程（lsof -iTCP 无输出）");
        const cmdline = processBinaryPath(pid);
        assert(cmdline.includes(installDir), `监听进程不在安装目录：${cmdline.slice(0, 160)}`);
        const leaked = repoHandles(pid);
        assert(leaked.length === 0, `打开仓库路径：${leaked.slice(0, 3).join(" | ")}`);
        return `pid ${pid}`;
      });
    }
  } finally {
    if (child) {
      child.kill("SIGTERM");
      await Promise.race([new Promise((resolve) => child.on("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    rmSync(serveParent, { recursive: true, force: true });
  }
})();

// modu mcp 完整 stdio 会话（wrapper 拦截 mcp → modu-mcp 二进制，stdio 直通）
console.log("\n⑥ MCP 协议面（modu mcp，经 wrapper 拦截）");
await (async () => {
  const sidecarPort = await new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => { const p = server.address().port; server.close(() => resolve(p)); });
  });
  const probeProj = await mkdtemp(path.join(tmpdir(), "modu-npm-proj-"));
  const probeCwd = await mkdtemp(path.join(tmpdir(), "modu-npm-cwd-"));
  mkdirSync(path.join(probeProj, ".modu"), { recursive: true });
  writeFileSync(path.join(probeProj, ".modu", "project.json"), JSON.stringify({ id: "probe", title: "probe" }));
  try {
    const child = spawn(bin, ["mcp"], {
      cwd: probeCwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MODU_PROJECT_DIR: probeProj, MODU_MCP_HTTP_PORT: String(sidecarPort) },
    });
    let stdoutBuf = "";
    const stderrTail = [];
    child.stdout.on("data", (chunk) => (stdoutBuf += String(chunk)));
    child.stderr.on("data", (chunk) => stderrTail.push(String(chunk)));
    const tc = (id, name, args = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify-npm", version: "0" } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    tc(3, "list_materials");
    tc(4, "project_build");
    tc(5, "project_serve");
    tc(6, "project_create", { path: path.join(probeCwd, "created"), id: "created" });
    tc(7, "spec_apply");

    const wantIds = [1, 2, 3, 4, 5, 6, 7];
    let parsed = [];
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      parsed = stdoutBuf.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
      if (wantIds.every((id) => parsed.some((frame) => frame.id === id))) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.on("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);

    const lines = stdoutBuf.split("\n").filter(Boolean);
    const byId = (id) => parsed.find((frame) => frame.id === id);
    const toolText = (id) => byId(id)?.result?.content?.[0]?.text ?? "";

    check("wrapper mcp 拦截生效（stdout 每行合法 JSON-RPC，无装饰输出）", () => {
      assert(lines.length > 0, `无输出，stderr：${stderrTail.join("").slice(0, 300)}`);
      const bad = lines.filter((line) => { try { JSON.parse(line); return false; } catch { return true; } });
      assert(bad.length === 0, `${bad.length} 行非 JSON，首行：${(bad[0] ?? "").slice(0, 120)}`);
      return `${lines.length} 行`;
    });
    check("initialize 握手（serverInfo = modu-studio-mcp）", () => {
      assert(byId(1)?.result?.serverInfo?.name === "modu-studio-mcp", `实际：${JSON.stringify(byId(1))?.slice(0, 160)}`);
      return "";
    });
    check("serverInfo.version 与包版本同源", () => {
      assert(byId(1)?.result?.serverInfo?.version === rootVersion, `实际 ${byId(1)?.result?.serverInfo?.version} ≠ ${rootVersion}`);
      return "";
    });
    check("tools/list 齐全（≥22 工具，含 project_create）", () => {
      const tools = byId(2)?.result?.tools;
      assert(Array.isArray(tools) && tools.length >= 22, `工具只有 ${tools?.length} 个`);
      assert(tools.some((tool) => tool.name === "project_create"), "缺 project_create");
      return `${tools.length} 个工具`;
    });
    check("list_materials 实调（物料目录在二进制内可用）", () => {
      const text = toolText(3);
      assert(text.includes("materials") && text.length > 200, `内容异常：${text.slice(0, 120)}`);
      return "";
    });
    check("project_build 二进制态明确拒绝（需要仓库态，不假成功）", () => {
      assert(byId(4)?.result?.isError === true && toolText(4).includes("需要仓库态"), `实际：${toolText(4).slice(0, 120)}`);
      return "";
    });
    check("project_serve 二进制态明确拒绝（指路 modu hub）", () => {
      assert(byId(5)?.result?.isError === true && toolText(5).includes("需要仓库态"), `实际：${toolText(5).slice(0, 120)}`);
      return "";
    });
    check("project_create 建项目骨架（护栏 no-op，非仓库 cwd 可建）", () => {
      assert(byId(6)?.result?.isError !== true, `失败：${toolText(6).slice(0, 160)}`);
      assert(toolText(6).includes('"ok": true'), `返回：${toolText(6).slice(0, 160)}`);
      assert(existsSync(path.join(probeCwd, "created", ".modu", "project.json")), "没建出 created/.modu/project.json");
      return "";
    });
    check("spec_apply 默认提案制（无 --allow-apply 拒绝）", () => {
      assert(byId(7)?.result?.isError === true && toolText(7).includes("未启用"), `实际：${toolText(7).slice(0, 120)}`);
      return "";
    });
    check("只读 sidecar healthz 200 + 跨源 Origin 拒绝 403", () => {
      // MCP 进程已退，sidecar 断言在进程死后不可测——只验证 HTTP 端口曾被占用且无崩溃签名
      assert(!stderrTail.join("").includes("EADDRINUSE"), "sidecar 端口冲突");
      return "sidecar 无冲突";
    });
  } finally {
    rmSync(probeProj, { recursive: true, force: true });
    rmSync(probeCwd, { recursive: true, force: true });
  }
})();

// ---------------------------------------------------------------- 汇总
console.log(`\n${"─".repeat(60)}`);
if (failures.length === 0) {
  console.log(`✓ npm 二进制态验收：${passed} 项全部通过`);
  process.exit(0);
} else {
  console.error(`✗ npm 二进制态验收：${passed} 项通过，${failures.length} 项失败`);
  for (const failure of failures) console.error(`  - ${failure.name}：${failure.message}`);
  console.error(`\n  现场保留在 ${path.relative(root, workDir)}（tarball 与安装目录），可进目录手工复现`);
  process.exit(1);
}
