#!/usr/bin/env node
/**
 * modu docker 发布（**应用侧自动发布**）：把一个项目打成「能直接跑起来」的容器组合。
 *
 *   node scripts/modu-docker.mjs build   --project examples/shop [--tag modu-app-shop:latest]
 *   node scripts/modu-docker.mjs compose --project examples/shop [--hub-port 3300] [--serve-port 5190]
 *   node scripts/modu-docker.mjs up      --project examples/shop        # = compose + docker compose up -d
 *   node scripts/modu-docker.mjs ps|logs|down --project examples/shop
 *   node scripts/modu-docker.mjs lint    [--file <compose.yml>]
 *
 * 也可以：`npm run docker -- build --project examples/shop`
 *         `npm run project:build -- --project examples/shop --docker`（发布产物 + 容器镜像一起出）
 *
 * 设计要点（为什么不是「一个 Dockerfile 复制过去」就完事）：
 *  ① **配置进镜像、数据进卷**：`.modu/` 是明文 JSON（铁律 4），随镜像走才可 diff、可回滚；
 *     `.modu/.data`（PGlite）/ `.modu/attachments`（附件）/ `.modu/audit`（审计）是有状态目录，
 *     必须挂卷——否则滚动升级一次数据就没了。
 *  ② **凭据不进镜像**：`.secrets/`、`*.key` 一律排除在构建上下文之外，运行期由 env 注入
 *     （与 `npm run apps` 的 `*_FILE` 约定同源：清单只写引用名）。
 *  ③ **宿主端口只发回环**：容器内绑 `0.0.0.0`（否则宿主连不上），但 ports 一律写
 *     `127.0.0.1:<宿主端口>:<容器端口>`——「容器里 0.0.0.0」不等于「对外可达」。
 *  ④ **构建上下文自己组装**：直接把项目目录当上下文会把本机 `.data`（可能几百 MB 且是别人的数据）
 *     和密钥一起塞进镜像层，所以先 stage 到 `.modu/.release/docker/<id>/` 再 build。
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const command = argv[0] ?? "help";

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function flag(name, fallback = undefined) {
  const inline = argv.find((item) => item.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const next = argv[index + 1];
  return next && !next.startsWith("--") ? next : true;
}

function fail(message) {
  console.error(`${C.red("✗")} ${message}`);
  process.exit(1);
}

function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, { stdio: options.capture ? "pipe" : "inherit", encoding: "utf8", cwd: options.cwd ?? root });
  if (result.error) fail(`${bin} 无法执行：${result.error.message}`);
  if (options.capture) return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
  if (result.status !== 0) fail(`${bin} ${args.join(" ")} 失败（退出码 ${result.status}）`);
  return { status: 0, out: "" };
}

// ---------------------------------------------------------------- 项目与镜像名

const projectFlag = flag("project");
const projectDir = projectFlag ? path.resolve(String(projectFlag)) : "";
if (command !== "help" && command !== "lint" && command !== "examples" && !projectDir) {
  fail("需要 --project <项目目录>（例：--project examples/shop）");
}
if (projectDir && !existsSync(path.join(projectDir, ".modu", "project.json"))) {
  fail(`目录里没有 .modu/project.json：${projectDir}`);
}

const project = projectDir ? JSON.parse(readFileSync(path.join(projectDir, ".modu", "project.json"), "utf8")) : {};
const appId = project.id ?? (projectDir ? path.basename(projectDir) : "app");
const repoVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version ?? "0.1.0";
const BASE_IMAGE = String(flag("base", process.env.MODU_BASE_IMAGE ?? `modu:${repoVersion}`));
const APP_IMAGE = String(flag("tag", `modu-app-${appId}:latest`));
const HUB_PORT = Number(flag("hub-port", 3300));
const SERVE_PORT = Number(flag("serve-port", 5190));

if (projectDir) {
  for (const [name, port] of [["--hub-port", HUB_PORT], ["--serve-port", SERVE_PORT]]) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) fail(`${name} 不是合法端口：${port}`);
  }
}

/** 产物目录：compose 落 `<项目>/.modu/.release/docker/`（已 gitignore） */
const releaseDir = projectDir ? path.join(projectDir, ".modu", ".release") : "";
const dockerDir = path.join(releaseDir, "docker");
const composePath = path.resolve(String(flag("out", path.join(dockerDir, "compose.yml"))));

/**
 * 构建上下文放**系统临时目录**，不放 `.modu/.release/` 里。
 *
 * 踩过的坑：把上下文放进 `.modu/.release/docker/context` 再 `cpSync(.modu → context/.modu)`
 * 就是「把目录拷进自己的子目录」，Node 直接 `ERR_FS_CP_EINVAL` 拒绝（filter 救不了，
 * 自引用在进 filter 之前就被判了）。临时目录既避开自引用，也不会把上下文留在项目里。
 */
const contextDir = path.join(os.tmpdir(), `modu-docker-${appId}-${process.pid}`);

// ---------------------------------------------------------------- 构建上下文

/** 构建上下文里**不能有**的东西：运行期数据、发布产物、凭据、锁文件 */
const CONTEXT_DENY = new Set([".data", ".release", ".secrets", "apps.state.json", "verify-logs"]);

function stageContext() {
  rmSync(contextDir, { recursive: true, force: true });
  mkdirSync(contextDir, { recursive: true });
  const moduSrc = path.join(projectDir, ".modu");
  cpSync(moduSrc, path.join(contextDir, ".modu"), {
    recursive: true,
    filter: (from) => {
      const rel = path.relative(moduSrc, from);
      if (rel === "") return true;
      const head = rel.split(path.sep)[0];
      if (CONTEXT_DENY.has(head)) return false;
      return !from.endsWith(".data.lock");
    },
  });

  // jsondir 数据文件可能在项目任意子目录（datasources.json 的 files 清单）：按相对路径补进上下文
  const datasources = readJson(path.join(moduSrc, "datasources.json"), []);
  let copied = 0;
  for (const descriptor of Array.isArray(datasources) ? datasources : []) {
    if (!descriptor || descriptor.kind !== "jsondir" || !Array.isArray(descriptor.files)) continue;
    for (const rel of descriptor.files) {
      if (typeof rel !== "string" || !/^[\w./-]+\.json$/.test(rel) || rel.includes("..")) continue;
      const source = path.resolve(projectDir, rel);
      if (!source.startsWith(projectDir) || !existsSync(source)) continue;
      const target = path.join(contextDir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(source, target);
      copied += 1;
    }
  }

  // 上下文自带的 .dockerignore：即使有人直接 `docker build context`，密钥与数据也不会进镜像
  writeFileSync(
    path.join(contextDir, ".dockerignore"),
    [".modu/.data", ".modu/.release", ".modu/.secrets", ".secrets", "**/*.key", "**/*.pem", "**/*.node"].join("\n") + "\n",
    "utf8",
  );

  // 兜底检查：绝不允许把本机数据目录或密钥带进镜像
  for (const forbidden of [".modu/.data", ".secrets"]) {
    if (existsSync(path.join(contextDir, forbidden))) fail(`构建上下文里混进了 ${forbidden}——拒绝打包（数据/凭据不进镜像）`);
  }
  return { copied };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------- docker 能力

function dockerReady() {
  const probe = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
  if (probe.status !== 0) {
    fail("docker 守护进程不可用（`docker version` 失败）——本命令需要本机 docker；只是看配置请用 `lint`");
  }
}

function ensureBase() {
  const inspect = spawnSync("docker", ["image", "inspect", BASE_IMAGE], { encoding: "utf8" });
  if (inspect.status === 0) {
    console.log(`${C.dim("基础镜像已存在：")}${BASE_IMAGE}`);
    return;
  }
  console.log(`${C.bold("构建基础镜像")} ${BASE_IMAGE}（首次较慢：npm ci + cargo 编原生绑定）`);
  run("docker", ["build", "-f", path.join(root, "Dockerfile"), "-t", BASE_IMAGE, root]);
}

// ---------------------------------------------------------------- compose 生成

function composeYaml() {
  const volumePrefix = `modu-${appId}`;
  // 缩进刻意写死（2 空格）：这份 YAML 要能被人读、被 diff、被 compose 解析，不引 yaml 库
  return `# 由 scripts/modu-docker.mjs 生成（勿手改：改脚本后重跑 compose）
# 应用：${project.title ?? appId}（${appId}）
#   hub   http://127.0.0.1:${HUB_PORT}   静态壳 + 只读配置端点
#   serve http://127.0.0.1:${SERVE_PORT} 命令管道 / 认证 / 数据代理
# 两条纪律：① 宿主端口只发 127.0.0.1（容器内绑 0.0.0.0 是为了让 docker 转发进来）；
#          ② 配置在镜像里、数据在卷里——升级换镜像不丢数据。
name: ${volumePrefix}

services:
  serve:
    image: ${APP_IMAGE}
    command: ["serve"]
    environment:
      MODU_PROJECT_DIR: /opt/modu/app
      MODU_BIND_HOST: 0.0.0.0
      VITE_PORT_SERVER: "5190"
      # 浏览器在 hub 源（:${HUB_PORT}）上，命令/数据打到 serve（:${SERVE_PORT}）——跨源，必须显式白名单
      MODU_CORS_ORIGINS: http://127.0.0.1:${HUB_PORT}
      # 生产必须给（宿主 env 传入）：不给则每次重启换随机密钥，令牌全部失效、多副本之间也不互通
      MODU_JWT_SECRET: \${MODU_JWT_SECRET:-}
    ports:
      - "127.0.0.1:${SERVE_PORT}:5190"
    volumes:
      - ${volumePrefix}-data:/opt/modu/app/.modu/.data
      - ${volumePrefix}-attachments:/opt/modu/app/.modu/attachments
      - ${volumePrefix}-audit:/opt/modu/app/.modu/audit
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:5190/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 30s
    restart: unless-stopped

  hub:
    image: ${APP_IMAGE}
    command: ["hub"]
    environment:
      MODU_PROJECT_DIR: /opt/modu/app
      MODU_BIND_HOST: 0.0.0.0
      MODU_HUB_PORT: "3300"
      # 注入浏览器的是**宿主**地址（端口映射后的），不是容器地址——写容器地址等于让浏览器连 127.0.0.1:5190 落空
      MODU_HUB_SERVER: http://127.0.0.1:${SERVE_PORT}
    ports:
      - "127.0.0.1:${HUB_PORT}:3300"
    depends_on:
      serve:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3300/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 15s
    restart: unless-stopped

volumes:
  ${volumePrefix}-data:
  ${volumePrefix}-attachments:
  ${volumePrefix}-audit:
`;
}

function writeCompose() {
  mkdirSync(path.dirname(composePath), { recursive: true });
  writeFileSync(composePath, composeYaml(), "utf8");
  console.log(`${C.green("✓")} compose → ${composePath}`);
  console.log(`  hub   http://127.0.0.1:${HUB_PORT}`);
  console.log(`  serve http://127.0.0.1:${SERVE_PORT}`);
  return composePath;
}

function composeRun(args) {
  if (!existsSync(composePath)) writeCompose();
  run("docker", ["compose", "-f", composePath, ...args], { cwd: path.dirname(composePath) });
}

// ---------------------------------------------------------------- 子命令

function cmdBuild() {
  dockerReady();
  ensureBase();
  const staged = stageContext();
  console.log(`${C.bold("构建应用镜像")} ${APP_IMAGE}（临时上下文 ${contextDir}）`);
  try {
    run("docker", [
      "build",
      "-f", path.join(root, "docker", "app.Dockerfile"),
      "--build-arg", `MODU_BASE_IMAGE=${BASE_IMAGE}`,
      "--build-arg", `APP_ID=${appId}`,
      "-t", APP_IMAGE,
      contextDir,
    ]);
  } finally {
    if (flag("keep-context", false) === true) {
      console.log(`${C.dim("构建上下文保留在：")}${contextDir}（--keep-context）`);
    } else {
      rmSync(contextDir, { recursive: true, force: true });
    }
  }
  const size = spawnSync("docker", ["image", "inspect", APP_IMAGE, "--format", "{{.Size}}"], { encoding: "utf8" }).stdout?.trim();
  console.log(`${C.green("✓")} ${APP_IMAGE}${size ? `（${(Number(size) / 1024 / 1024).toFixed(0)} MB）` : ""}`);
  console.log(`  jsondir 随附 ${staged.copied} 个文件；配置已内联进镜像，数据在卷（首次 up 时创建）`);
  console.log(`  下一步：npm run docker -- compose --project ${path.relative(root, projectDir)} && npm run docker -- up --project ${path.relative(root, projectDir)}`);
}

function cmdCompose() {
  writeCompose();
}

function cmdUp() {
  dockerReady();
  if (!imageExists(APP_IMAGE)) {
    console.log(`${C.yellow("!")} 镜像 ${APP_IMAGE} 不存在，先构建`);
    cmdBuild();
  }
  writeCompose();
  composeRun(["up", "-d"]);
  console.log(`${C.green("✓")} 已启动 → http://127.0.0.1:${HUB_PORT}（后端 http://127.0.0.1:${SERVE_PORT}）`);
  console.log(`  日志：npm run docker -- logs --project ${path.relative(root, projectDir)}`);
}

function imageExists(tag) {
  return spawnSync("docker", ["image", "inspect", tag], { encoding: "utf8" }).status === 0;
}

function cmdDown() {
  composeRun(["down"]);
  console.log(`${C.dim("数据卷保留（要连数据一起删：docker compose -f " + composePath + " down -v）")}`);
}

function cmdPs() {
  composeRun(["ps"]);
}

function cmdLogs() {
  composeRun(["logs", "--tail", "120", ...(flag("follow", false) ? ["-f"] : [])]);
}

/**
 * 逐个构建 examples 下的示例镜像（`npm run docker:examples -- build`）。
 *
 * 用子进程逐个跑 `build`，而不是在进程内循环：一个示例失败不该污染其余示例的状态
 * （模块级常量已经按项目算过一次了），而且失败点会精确落在某个子命令上。
 */
function cmdExamples() {
  const dir = path.join(root, "examples");
  const only = flag("only");
  const dirs = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(dir, entry.name, ".modu", "project.json")))
    .map((entry) => entry.name)
    .filter((name) => (typeof only === "string" ? only.split(",").includes(name) : true))
    .sort();
  if (dirs.length === 0) fail(`examples 下没有可构建的项目（--only ${String(only)}）`);
  dockerReady();
  ensureBase();
  const failed = [];
  for (const name of dirs) {
    console.log(`\n${C.bold(`=== ${name}`)}`);
    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "modu-docker.mjs"), "build", "--project", path.join(dir, name), "--base", BASE_IMAGE],
      { stdio: "inherit" },
    );
    if (result.status !== 0) failed.push(name);
  }
  if (failed.length > 0) fail(`以下示例构建失败：${failed.join("、")}`);
  console.log(`\n${C.green("✓")} ${dirs.length} 个示例镜像就绪：${dirs.map((n) => `modu-app-${n}:latest`).join("、")}`);
  console.log(`  起某个示例：docker compose -f examples/docker-compose.yml --profile <示例> up -d`);
}

/** 静态校验：不碰 docker 守护进程也能跑（Dockerfile 关键约束 + compose 可解析） */
function cmdLint() {
  const problems = [];
  const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
  for (const [label, pattern] of [
    ["基础镜像必须切到非 root 用户（USER node）", /^USER node$/m],
    ["运行期必须留 EXPOSE 3300/5190", /^EXPOSE 3300 5190$/m],
    ["入口必须是 entrypoint 脚本（角色分发）", /^ENTRYPOINT \["\/usr\/local\/bin\/modu"\]$/m],
  ]) {
    if (!pattern.test(dockerfile)) problems.push(`Dockerfile：${label}`);
  }

  const ignore = existsSync(path.join(root, ".dockerignore")) ? readFileSync(path.join(root, ".dockerignore"), "utf8") : "";
  for (const must of ["**/node_modules", "**/.data", "**/.secrets"]) {
    if (!ignore.split("\n").some((line) => line.trim() === must)) problems.push(`.dockerignore：缺少 ${must}`);
  }

  const files = [];
  const explicit = flag("file");
  if (typeof explicit === "string") files.push(path.resolve(explicit));
  else {
    const examplesCompose = path.join(root, "examples", "docker-compose.yml");
    if (existsSync(examplesCompose)) files.push(examplesCompose);
  }
  for (const file of files) {
    const probe = spawnSync("docker", ["compose", "-f", file, "config", "-q"], { encoding: "utf8" });
    if (probe.status !== 0) problems.push(`${path.relative(root, file)}：compose 解析失败\n${probe.stderr?.trim() ?? ""}`);
  }

  if (problems.length > 0) {
    console.error(`${C.red("✗")} docker 配置不合规：`);
    for (const line of problems) console.error(`   - ${line}`);
    process.exit(1);
  }
  console.log(`${C.green("✓")} docker 配置通过（Dockerfile 非 root / 忽略清单 / compose 可解析）`);
}

function help() {
  console.log(`modu docker —— 应用侧容器发布

  node scripts/modu-docker.mjs build   --project <目录> [--tag <镜像>] [--base <基础镜像>]
  node scripts/modu-docker.mjs compose --project <目录> [--hub-port 3300] [--serve-port 5190] [--out <文件>]
  node scripts/modu-docker.mjs up      --project <目录>     # 构建（缺镜像时）+ 生成 compose + 起容器
  node scripts/modu-docker.mjs ps      --project <目录>
  node scripts/modu-docker.mjs logs    --project <目录> [--follow]
  node scripts/modu-docker.mjs down    --project <目录>
  node scripts/modu-docker.mjs examples [--only shop,leave]  # examples 下全部示例一次性出镜像
  node scripts/modu-docker.mjs lint    [--file <compose.yml>]

缺省：基础镜像 modu:<仓库版本>，应用镜像 modu-app-<项目 id>:latest，
      compose 落 <项目>/.modu/.release/docker/compose.yml。
      宿主端口只发 127.0.0.1；数据/附件/审计落具名卷。`);
}

switch (command) {
  case "build":
    cmdBuild();
    break;
  case "compose":
    cmdCompose();
    break;
  case "up":
    cmdUp();
    break;
  case "down":
    cmdDown();
    break;
  case "ps":
    cmdPs();
    break;
  case "logs":
    cmdLogs();
    break;
  case "examples":
    cmdExamples();
    break;
  case "lint":
    cmdLint();
    break;
  case "help":
  case "--help":
  case "-h":
    help();
    break;
  default:
    console.error(`未知子命令：${command}`);
    help();
    process.exit(1);
}
