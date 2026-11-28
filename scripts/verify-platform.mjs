#!/usr/bin/env node
/**
 * verify:platform —— 非容器一键启动（`./start.sh` / `npm start`）门禁。
 *
 *   node scripts/verify-platform.mjs          # 静态 + dry-run，秒级
 *   node scripts/verify-platform.mjs --up     # 追加一次真实起停（建 PGlite 集群，十几秒）
 *
 * 为什么要有这道门禁：这条路径的全部价值是「一条命令就能跑」，而它的失败模式恰好都很安静——
 * 端口被占却顺延（打开的是别人的系统）、JWT 每次重启换随机值（重启后全体掉线）、
 * hub 注入不到后端（页面能开、命令全挂）、密钥写进清单（凭据进版本库）。
 * 这些都不会报错，只会「看起来能用」。所以这里盯的是纪律，不是「脚本存在」。
 *
 * 断言（P1–P10）：
 *   P1 四个入口齐备（start.sh / start.command / start.cmd / scripts/modu-platform.mjs），sh 系可执行
 *   P2 平台脚本 `node --check` 通过
 *   P3 只绑回环：入口与脚本里不出现 0.0.0.0，也不设 MODU_BIND_HOST
 *   P4 进程管理不另起炉灶：平台脚本委托 scripts/modu-apps.mjs（启停/健康/端口回收只有一份实现）
 *   P5 示例端口与 examples/docker-compose.yml 对齐（同址两种形态，文档可以互相指）
 *   P6 端口纪律：--hub-port 覆盖生效且计划里如实反映；hub/serve URL 一律 127.0.0.1
 *   P7 密钥纪律：JWT 走 randomBytes + 文件（0600）+ *_FILE 引用，计划输出里没有明文密钥
 *   P8 运行态落点：清单/状态/日志都在 .modu/platform/（仓库根 .modu 已整体 gitignore）
 *   P9 入口登记：package.json 的 start → platform up，且 platform 子命令存在
 *   P10 文档点名：docs/deploy.md 与 README 都写了这条路径（否则等于没有）
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];

function check(id, label, fn) {
  try {
    results.push({ id, label, ok: true, detail: fn() });
  } catch (error) {
    results.push({ id, label, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
  return message;
}

const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const platformScript = read("scripts/modu-platform.mjs");
const startSh = read("start.sh");
const startCmd = read("start.cmd");
const startCommand = read("start.command");
const pkg = JSON.parse(read("package.json"));
const deployDoc = read("docs/deploy.md");
const readme = read("README.md");
const compose = read("examples/docker-compose.yml");

/** 跑平台脚本的 dry-run，拿机器可读的计划（不构建、不起进程） */
function plan(args) {
  const result = spawnSync(process.execPath, [path.join(root, "scripts", "modu-platform.mjs"), "plan", ...args, "--json"], {
    cwd: root,
    encoding: "utf8",
  });
  assert(result.status === 0, `plan 退出码 ${result.status}：${(result.stderr ?? "").trim().slice(0, 200)}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`plan 输出不是 JSON：${(result.stdout ?? "").slice(0, 160)}`);
  }
}

// ---------------------------------------------------------------- P1 入口

check("P1", "入口齐备", () => {
  const files = ["start.sh", "start.command", "start.cmd", "scripts/modu-platform.mjs"];
  for (const file of files) assert(existsSync(path.join(root, file)), `缺 ${file}`);
  for (const file of ["start.sh", "start.command"]) {
    const mode = statSync(path.join(root, file)).mode;
    assert((mode & 0o111) !== 0, `${file} 没有可执行位（chmod +x）`);
  }
  return `${files.length} 个入口，sh 系可执行`;
});

// ---------------------------------------------------------------- P2 语法

check("P2", "平台脚本语法", () => {
  const result = spawnSync(process.execPath, ["--check", path.join(root, "scripts", "modu-platform.mjs")], { encoding: "utf8" });
  assert(result.status === 0, (result.stderr ?? "").trim().slice(0, 200));
  return "node --check 通过";
});

// ---------------------------------------------------------------- P3 只绑回环

/** 剥掉注释再查：头注释里写着「不许出现 0.0.0.0」，按原文匹配会自己判自己违规 */
function codeOnly(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*") && !trimmed.startsWith("rem ") && !trimmed.startsWith("rem\t");
    })
    .join("\n");
}

check("P3", "只绑回环", () => {
  for (const [name, raw] of [
    ["scripts/modu-platform.mjs", platformScript],
    ["start.sh", startSh],
    ["start.cmd", startCmd],
    ["start.command", startCommand],
  ]) {
    const text = codeOnly(raw);
    assert(!text.includes("0.0.0.0"), `${name} 出现 0.0.0.0（容器形态才需要，本机脚本不许）`);
    assert(!/MODU_BIND_HOST\s*[:=]/.test(text), `${name} 设置了 MODU_BIND_HOST（缺省回环就该原样保持）`);
  }
  assert(!/--network[= ]host/.test(platformScript), "不许借 host 网络绕过绑定纪律");
  return "四个入口都不放开绑定地址";
});

// ---------------------------------------------------------------- P4 单一实现

check("P4", "委托 apps.mjs", () => {
  assert(/scripts["',\s]+modu-apps\.mjs|"modu-apps\.mjs"/.test(platformScript), "没有引用 modu-apps.mjs");
  assert(/"start",\s*"--config"/.test(platformScript) || /start.*--config/.test(platformScript), "没有以 --config 调用 apps start");
  assert(!/spawn\(\s*process\.execPath,\s*\[[^\]]*cli\.ts/.test(platformScript), "不该自己 spawn serve/hub（端口顺延与回收会分叉）");
  return "启停委托 scripts/modu-apps.mjs";
});

// ---------------------------------------------------------------- P5 端口对齐

check("P5", "示例端口对齐 compose", () => {
  const table = {
    shop: [3310, 5210],
    leave: [3311, 5211],
    notify: [3312, 5212],
    "water-quality": [3313, 5213],
    "water-quality-uat": [3314, 5214],
    "bi-readonly": [3315, 5215],
    "lab-compliance": [3316, 5216],
  };
  for (const [id, [hubPort, servePort]] of Object.entries(table)) {
    assert(
      compose.includes(`127.0.0.1:${hubPort}:3300`) && compose.includes(`127.0.0.1:${servePort}:5190`),
      `examples/docker-compose.yml 里找不到 ${id} 的 ${hubPort}/${servePort}`,
    );
  }
  // 表里的端口要真的被用上：挑一个**不在** .modu/apps.json 里的示例（否则会被本机清单覆盖）
  const unlisted = plan(["water-quality-uat"]).apps[0];
  assert(unlisted.hubPort === 3314 && unlisted.servePort === 5214, `端口表没生效：${unlisted.hubPort}/${unlisted.servePort}`);
  return `${Object.keys(table).length} 个示例与 compose 同址（water-quality-uat 实测 3314/5214）`;
});

// ---------------------------------------------------------------- P6 端口纪律

check("P6", "端口覆盖生效且只回环", () => {
  const override = plan(["shop", "--hub-port", "3399", "--serve-port", "5299"]).apps[0];
  assert(override.hubPort === 3399 && override.servePort === 5299, `覆盖没生效：${override.hubPort}/${override.servePort}`);
  assert(override.hubUrl.startsWith("http://127.0.0.1:3399/"), `hub URL 不是回环：${override.hubUrl}`);
  assert(override.serveUrl === "http://127.0.0.1:5299", `serve URL 不是回环：${override.serveUrl}`);
  const text = JSON.stringify(override);
  assert(!/"0\.0\.0\.0"/.test(text), "计划里绑定了 0.0.0.0");
  assert(/显式端口不顺延|已被占用/.test(platformScript), "源码里没有「显式端口占用即失败」的分支");
  return "覆盖 3399/5299 生效，URL 均为 127.0.0.1";
});

// ---------------------------------------------------------------- P7 密钥纪律

check("P7", "JWT 只走文件引用", () => {
  assert(/randomBytes\(32\)/.test(platformScript), "没看到 randomBytes(32) 生成密钥");
  assert(/mode:\s*0o600/.test(platformScript) && /chmodSync\([^)]*0o600\)/.test(platformScript), "密钥文件没设 0600");
  assert(/MODU_JWT_SECRET_FILE/.test(platformScript), "没有用 *_FILE 引用注入密钥");
  const planned = plan(["shop"]);
  const text = JSON.stringify(planned);
  assert(!/[0-9a-f]{32,}/i.test(text), "计划输出里出现疑似明文密钥");
  assert(!/MODU_JWT_SECRET"/.test(text), "计划输出里出现明文 MODU_JWT_SECRET");
  return "randomBytes + 0600 + *_FILE，计划无明文";
});

// ---------------------------------------------------------------- P8 运行态落点

check("P8", "运行态在 .modu/platform", () => {
  assert(/\.modu["',\s]+platform/.test(platformScript) || /"\.modu",\s*"platform"/.test(platformScript), "运行态目录不是 .modu/platform");
  const gitignore = read(".gitignore");
  assert(/^\/\.modu\/$/m.test(gitignore), ".gitignore 没有整体忽略仓库根 .modu/");
  assert(/apps\.state\.json/.test(gitignore), ".gitignore 没有忽略 apps.state.json");
  return "清单/状态/日志落在 .modu/platform（已忽略）";
});

// ---------------------------------------------------------------- P9 npm 入口

check("P9", "npm 入口登记", () => {
  assert(/modu-platform\.mjs up$/.test(pkg.scripts?.start ?? ""), `start 脚本不对：${pkg.scripts?.start}`);
  assert(/modu-platform\.mjs$/.test(pkg.scripts?.platform ?? ""), `platform 脚本不对：${pkg.scripts?.platform}`);
  const help = spawnSync(process.execPath, [path.join(root, "scripts", "modu-platform.mjs"), "help"], { encoding: "utf8" });
  assert(help.status === 0, "help 退出码非 0");
  assert(/down/.test(help.stdout) && /doctor/.test(help.stdout), "help 没列全子命令");
  return "npm start / npm run platform 均指向平台脚本";
});

// ---------------------------------------------------------------- P10 文档点名

check("P10", "文档点名", () => {
  assert(deployDoc.includes("start.sh"), "docs/deploy.md 没写 start.sh");
  assert(/npm start/.test(deployDoc), "docs/deploy.md 没写 npm start");
  assert(readme.includes("start.sh"), "README 没写 start.sh");
  return "deploy.md 与 README 都已登记";
});

// ---------------------------------------------------------------- 可选：真起一次

if (process.argv.includes("--up")) {
  check("P11", "真实起停（--up）", () => {
    const up = spawnSync(process.execPath, [path.join(root, "scripts", "modu-platform.mjs"), "up", "shop", "--no-open", "--hub-port", "3398", "--serve-port", "5298"], {
      cwd: root,
      encoding: "utf8",
    });
    try {
      assert(up.status === 0, `up 失败：${(up.stderr ?? up.stdout ?? "").slice(-400)}`);
      const health = spawnSync(
        process.execPath,
        ["-e", "fetch('http://127.0.0.1:3398/healthz').then(r=>{console.log(r.status);process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"],
        { encoding: "utf8" },
      );
      assert(health.status === 0, "hub /healthz 未就绪");
      return "hub :3398 健康";
    } finally {
      spawnSync(process.execPath, [path.join(root, "scripts", "modu-platform.mjs"), "down", "shop"], { cwd: root, stdio: "inherit" });
    }
  });
}

// ---------------------------------------------------------------- 汇总

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  console.log(`${item.ok ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m"} ${item.id} ${item.label} —— ${item.detail}`);
}
if (failed.length > 0) {
  console.error(`\n✗ verify:platform 未通过（${failed.length}/${results.length}）`);
  process.exit(1);
}
console.log(`\n✓ verify:platform 通过（${results.length} 项）`);
if (!process.argv.includes("--up")) console.log("  真实起停未跑（要跑加 --up，会建 PGlite 集群，十几秒）");
