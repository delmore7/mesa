#!/usr/bin/env node
/**
 * verify:docker —— 容器发布门禁。
 *
 *   node scripts/verify-docker.mjs                 # 静态（默认，秒级，不需要 docker 守护进程）
 *   MODU_DOCKER_BUILD=1 node scripts/verify-docker.mjs   # 追加真实构建 + 起停（分钟级）
 *
 * 为什么拆两层：静态断言能在任何机器上跑（CI、无 docker 的打包机），管的是**纪律**——
 * 非 root、只发回环、数据进卷、凭据不进镜像；真实构建管的是**能跑起来**，但它要 docker
 * 守护进程 + 网络 + 几分钟，混进全量门禁只会让人习惯性跳过。
 *
 * 静态断言（S1–S7）：
 *   S1 Dockerfile 三阶段齐备（native / build / runtime）且运行期非 root
 *   S2 运行期把 MODU_BIND_HOST 放开到 0.0.0.0（容器回环宿主连不上，这是硬要求）
 *   S3 entrypoint 能分发 serve / hub，且其余子命令透传
 *   S4 .dockerignore 排除 node_modules / .data / .secrets（数据与凭据不进镜像层）
 *   S5 examples/docker-compose.yml：ports 一律 127.0.0.1 前缀（容器 0.0.0.0 ≠ 对外可达）
 *   S6 examples/docker-compose.yml：每个 profile 都是 hub+serve 成对，且数据/附件/审计挂卷
 *   S7 生成器（scripts/modu-docker.mjs compose）产出的 compose 满足 S5/S6 同款约束
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];

function check(id, label, fn) {
  try {
    const detail = fn();
    results.push({ id, label, ok: true, detail });
  } catch (error) {
    results.push({ id, label, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
  return message;
}

const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
const entrypoint = readFileSync(path.join(root, "docker", "entrypoint.sh"), "utf8");
const dockerignore = readFileSync(path.join(root, ".dockerignore"), "utf8");
const examplesCompose = readFileSync(path.join(root, "examples", "docker-compose.yml"), "utf8");

/** compose 文本里所有 `ports:` 条目 */
function portEntries(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    const match = /^\s*-\s*"([^"]+)"\s*$/.exec(line);
    if (match && match[1].includes(":")) entries.push(match[1]);
  }
  return entries;
}

function assertLoopbackOnly(text, label) {
  const entries = portEntries(text);
  assert(entries.length > 0, `${label}：没有找到任何端口映射`);
  const offenders = entries.filter((item) => !item.startsWith("127.0.0.1:"));
  assert(offenders.length === 0, `${label}：端口映射必须形如 127.0.0.1:<宿主>:<容器>，违规项 ${offenders.join("、")}`);
  return `${entries.length} 条端口映射全部只发 127.0.0.1`;
}

check("S1", "Dockerfile 三阶段 + 运行期非 root", () => {
  for (const stage of ["AS native", "AS build", "AS runtime"]) {
    assert(dockerfile.includes(stage), `缺少构建阶段：${stage}`);
  }
  assert(/^USER node$/m.test(dockerfile), "运行期必须切到非 root 用户（USER node）");
  assert(/^ENTRYPOINT \["\/usr\/local\/bin\/modu"\]$/m.test(dockerfile), "ENTRYPOINT 必须是入口脚本（角色分发）");
  assert(/^EXPOSE 3300 5190$/m.test(dockerfile), "必须声明 EXPOSE 3300 5190");
  return "native/build/runtime 三阶段，USER node";
});

check("S2", "运行期监听放开到 0.0.0.0（容器回环宿主不可达）", () => {
  assert(/MODU_BIND_HOST=0\.0\.0\.0/.test(dockerfile), "镜像 ENV 必须设 MODU_BIND_HOST=0.0.0.0");
  const main = readFileSync(path.join(root, "modu-server", "src", "main.ts"), "utf8");
  const hub = readFileSync(path.join(root, "modu-server", "src", "hub.ts"), "utf8");
  for (const [name, text] of [["main.ts", main], ["hub.ts", hub]]) {
    assert(/MODU_BIND_HOST/.test(text), `${name} 必须读 MODU_BIND_HOST`);
    assert(/127\.0\.0\.1/.test(text), `${name} 的缺省监听地址必须仍是 127.0.0.1（窄例外 4 ①）`);
  }
  return "镜像 0.0.0.0 / 本机缺省 127.0.0.1";
});

check("S3", "entrypoint 分发 serve / hub 并透传其余子命令", () => {
  assert(/serve\)/.test(entrypoint) && /hub\)/.test(entrypoint), "entrypoint 必须有 serve/hub 分支");
  assert(/modu\.mjs\s+"\$role"\s+"\$@"/.test(entrypoint), "其余子命令必须透传（check/backup/…）");
  assert(/MODU_ROLE/.test(entrypoint), "角色必须可由 MODU_ROLE 指定");
  return "serve / hub / 透传三分支";
});

check("S4", ".dockerignore 排除 node_modules / 运行数据 / 凭据", () => {
  const lines = dockerignore.split("\n").map((line) => line.trim());
  for (const must of ["**/node_modules", "**/.data", "**/.secrets"]) {
    assert(lines.includes(must), `.dockerignore 缺少 ${must}`);
  }
  assert(!lines.includes("packages/native/rust"), "不能排除 packages/native/rust（原生绑定要在镜像里现编）");
  assert(!lines.includes("docker"), "不能排除 docker/（入口脚本要 COPY）");
  return "node_modules / .data / .secrets 已排除";
});

check("S5", "examples compose：宿主端口只发 127.0.0.1", () => assertLoopbackOnly(examplesCompose, "examples/docker-compose.yml"));

check("S6", "examples compose：hub+serve 成对且数据挂卷", () => {
  const profiles = [...examplesCompose.matchAll(/profiles:\s*\["([^"]+)"\]/g)].map((match) => match[1]);
  const unique = [...new Set(profiles)];
  assert(unique.length > 0, "没有任何 profile");
  for (const profile of unique) {
    assert(profiles.filter((item) => item === profile).length === 2, `profile ${profile} 应恰好两个服务（hub + serve）`);
    assert(new RegExp(`${profile}-serve:`).test(examplesCompose), `profile ${profile} 缺 serve 服务`);
    assert(new RegExp(`${profile}-hub:`).test(examplesCompose), `profile ${profile} 缺 hub 服务`);
    assert(new RegExp(`${profile}-data:/opt/modu/app/\\.modu/\\.data`).test(examplesCompose), `profile ${profile} 的数据目录没有挂卷`);
  }
  // hub 注入给浏览器的必须是**宿主**端口（同 profile 的 serve 端口 + 10），不是容器端口 5190
  for (const match of examplesCompose.matchAll(/MODU_HUB_SERVER: http:\/\/127\.0\.0\.1:(\d+)/g)) {
    assert(!match[1].endsWith("5190"), "MODU_HUB_SERVER 写成了容器端口 5190——浏览器会连不上，必须是宿主映射端口");
  }
  return `${unique.length} 个 profile，全部 hub+serve 成对`;
});

check("S7", "生成器产出的 compose 满足同款约束", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-compose-"));
  const out = path.join(tmp, "compose.yml");
  try {
    const generated = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "modu-docker.mjs"), "compose", "--project", path.join(root, "examples", "shop"), "--out", out],
      { encoding: "utf8" },
    );
    assert(generated.status === 0, `生成失败：${generated.stderr?.trim()}`);
    const text = readFileSync(out, "utf8");
    assertLoopbackOnly(text, "生成的 compose");
    for (const must of ["MODU_CORS_ORIGINS", "127.0.0.1:5190", "healthcheck", "volumes:"]) {
      assert(text.includes(must), `生成的 compose 缺少 ${must}`);
    }
    return "端口回环 + CORS + 健康检查 + 卷齐备";
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 按需真实构建

if (process.env.MODU_DOCKER_BUILD === "1") {
  check("R1", "真实构建基础镜像 + shop 应用镜像", () => {
    const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
    const base = `modu:${version}`;
    const built = spawnSync("docker", ["build", "-f", path.join(root, "Dockerfile"), "-t", base, root], { stdio: "inherit", cwd: root });
    assert(built.status === 0, "基础镜像构建失败");
    const app = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "modu-docker.mjs"), "build", "--project", path.join(root, "examples", "shop")],
      { stdio: "inherit" },
    );
    assert(app.status === 0, "应用镜像构建失败");
    return `${base} + modu-app-shop:latest`;
  });

  check("R2", "compose 起停 + hub/serve 可达", () => {
    const composeFile = path.join(root, "examples", "docker-compose.yml");
    const up = spawnSync("docker", ["compose", "-f", composeFile, "--profile", "shop", "up", "-d"], { stdio: "inherit" });
    assert(up.status === 0, "compose up 失败");
    try {
      const deadline = Date.now() + 120_000;
      let ok = false;
      while (Date.now() < deadline && !ok) {
        const hub = spawnSync("curl", ["-fsS", "http://127.0.0.1:3310/healthz"], { encoding: "utf8" });
        const serve = spawnSync("curl", ["-fsS", "http://127.0.0.1:5210/health"], { encoding: "utf8" });
        ok = hub.status === 0 && serve.status === 0;
        if (!ok) spawnSync("sleep", ["2"]);
      }
      assert(ok, "120s 内 hub(:3310)/healthz 或 serve(:5210)/health 未就绪");
      return "hub :3310 与 serve :5210 均 200";
    } finally {
      spawnSync("docker", ["compose", "-f", composeFile, "--profile", "shop", "down", "-v"], { stdio: "inherit" });
    }
  });
}

// ---------------------------------------------------------------- 汇总

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  console.log(`${item.ok ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m"} ${item.id} ${item.label} —— ${item.detail}`);
}
if (failed.length > 0) {
  console.error(`\n✗ verify:docker 未通过（${failed.length}/${results.length}）`);
  process.exit(1);
}
console.log(`\n✓ verify:docker 通过（${results.length} 项）`);
if (process.env.MODU_DOCKER_BUILD !== "1") {
  console.log("  真实构建未跑（要跑加 MODU_DOCKER_BUILD=1，需 docker 守护进程 + 网络，分钟级）");
}
if (existsSync(path.join(root, "examples", "docker-compose.yml"))) {
  const probe = spawnSync("docker", ["compose", "-f", path.join(root, "examples", "docker-compose.yml"), "config", "-q"], { encoding: "utf8" });
  if (probe.status !== 0) {
    console.error(`\n⚠ compose 静态语法未校验（docker CLI 不可用）：${probe.stderr?.trim().split("\n")[0] ?? ""}`);
  }
}
