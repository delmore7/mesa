#!/usr/bin/env node
/**
 * modu CLI —— 命令面唯一入口（cli-surface.md）：应用侧接入 / 研发 / 编排 / 运维 / 诊断全在这里。
 *
 *   应用侧  modu mcp · modu new
 *   研发    modu validate · catalog · prompt · test · migrate · grow · drift · compile-workflow
 *   编排    modu apps · docker · platform · skill
 *   运维    modu serve · hub · admin · check · backup · restore · env · cockpit · change · release
 *           · model（业务模型 get/apply/migrate）· api（对外接口 check/openapi/clients/call）
 *           （转发 modu-server 入口，见 SERVER_COMMANDS / resolveServerEntry）
 *   诊断    modu doctor
 *
 * 为什么能脱离浏览器：契约是纯数据（src/spec/contracts/*.ts），与 JSX 实现分离。
 * 注意：feature 提供的物料（如 refine 白名单的 ResourceList）不在内核契约里，
 * 遇到未知物料可用 --ignore-unknown-materials 降级为提示。
 *
 * 分工（刻意不合并成一个大文件）：
 *   本文件 = 命令面 dispatcher，只依赖 packages/core 与子进程，起得快；
 *   modu-server = 运行时与运维（fastify / PGlite / casbin 整栈）。
 * `check` 两义已于 2026-11-12 消解（cli-surface.md §9 决策 1）：
 *   modu validate = PageSpec 单件校验（本文件实现）
 *   modu check    = 交付态自检（转发 cli.ts runCheck，必须带 --project）
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// core 模块解析的唯一入口：开发态 .ts、发布态 .js（见 core-loader.mjs 头注）
import { loadCore } from "./core-loader.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const rawCommand = argv[0] ?? "help";
const command = rawCommand === "--version" || rawCommand === "-v" ? "version" : rawCommand;
const flags = new Set(argv.filter((item) => item.startsWith("--")));
const positionals = argv.slice(1).filter((item) => !item.startsWith("--"));

/**
 * 载体契约（cli-surface.md §2.4）：`载体` 声明只含 R 的动词在非仓库态**显式拒绝**。
 *
 * 为什么要有这一步：这些动词靠 repo 内的 `.ts` 源码（loadCore / repoScriptEntry）跑，
 * npm 安装态里没有 core 源码。没有这道检查时，用户看到的是 `MODULE_NOT_FOUND`，
 * 会被当成「安装坏了」排查——而实际是设计好的载体边界。
 * 集合必须与 §2.2 表里 `载体=R` 的行**双向一致**，差一个 `verify:cli` 就红。
 */
const REPO_ONLY = new Set(["build", "catalog", "compile-workflow", "drift", "eval", "generate", "grow", "migrate", "prompt", "recipe", "scaffold"]);

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

/**
 * 仓库内 `.ts` 入口（`test` / `grow` / `drift` / `migrate` 这几个研发期动词的实现）。
 *
 * 发布包里**没有** `scripts` 下的 `.ts` 入口：`.ts` 在 `node_modules` 下跑不起来（同一个类型剥离禁令），
 * 带上只是死重量。所以安装态调这几个动词时，这里必须给出可读的边界说明 ——
 * 否则它以 `MODULE_NOT_FOUND` 冒出来，会被当成「安装坏了」去排查，而实际是设计边界。
 */
function repoScriptEntry(relPath) {
  const entry = path.join(root, relPath);
  if (existsSync(entry)) return entry;
  console.error(C.red(`该动词需要仓库内源码态：发布包里不含 ${relPath}`));
  console.error(C.dim("  `.ts` 在 node_modules 下无法运行，所以它不随 npm 包分发。"));
  console.error(C.dim("  要在安装态做同类事，用 MCP 工具面：modu mcp（见 docs/requirements/cli-surface.md §2.3）"));
  process.exitCode = 1;
  return null;
}

async function loadCatalog() {
  const catalog = await loadCore("spec/catalog.ts");
  await loadCore("spec/contracts/index.ts");
  // refine 三件套的契约（纯数据，Node 可加载；JSX 实现仍在浏览器侧注册）
  await loadCore("pages/materials/refineContracts.ts");
  return catalog;
}

const repoStateNow = existsSync(path.join(root, "packages/core/src/spec/catalog.ts"));
if (!repoStateNow && REPO_ONLY.has(command)) {
  console.error(C.red(`"${command}" 只在仓库态可用（它是 repo-only 动词，载体声明 R 不含安装态）`));
  console.error(C.dim("  原因：它依赖仓库里的 core 源码（.ts），npm 安装包与单文件二进制都不携带。"));
  console.error(C.dim("  安装态的替代：MCP 工具面（modu mcp）或并排的 modu 主二进制命令（modu validate/test/check/pack/new …）。"));
  console.error(C.dim("  载体矩阵见 docs/requirements/cli-surface.md §2.2/§2.4。"));
  process.exit(1);
}

function help() {
  console.log(`${C.bold("modu")} · 低码平台 CLI（命令面唯一入口，见 docs/requirements/cli-surface.md）

应用侧接入：
  modu mcp [--allow-apply]            启动 MESA Pro MCP（需 mesa-pro；基础版不含 MCP 本体）
  modu new <dir> [--id] [--title]     建项目工程（与 MCP project_create 同一份骨架）
研发：
  modu validate <file|dir|--presets>  校验 PageSpec v2（与浏览器里同一个 validateSpec）
        --kind spec|menu|datasource|model  校验菜单/数据源/模型 JSON（契约实现）
        --project=<dir>               附带校验该项目的 .modu/project.json 与 theme.json
        --force-theme                 theme.json 的低对比度主色降为 warning（仅 --project 时有效）
        --json                        机器可读输出（单文档，顶层含 ok；供 agent/CI 消费）
        --ignore-unknown-materials    未知物料降级为提示（用于含 feature 物料的 spec）
  modu catalog [--json]               列出物料契约（props schema / 事件 / 插槽）
  modu bindings list [--json]         列出可被数据包声明的绑定槽位（material/action/datasource-kind）
  modu bindings describe <slot> <id>  查一个绑定槽位的来源
  modu prompt                         输出给 LLM 的物料目录提示词（文本交付物，无 --json）
  modu test|migrate <args>            DSL 测试 / PageSpec 迁移（仓库态限定，安装态给出边界说明）
  modu pack validate|plan|apply|upgrade|rollback   数据包生命周期（仓库态）
  modu grow [--schemas a,b]           接上数据源生长一次（真实只读 introspection）
  modu drift                          合成 schema 变更，验证漂移识别
  modu compile-workflow <def.json>    外部工作流表单 → PageSpec（提案原料，不落库）
编排（随 npm 包分发，安装态可用）：
  modu apps     start|stop|status|add|check     多应用启动器（.modu/apps.json）
  modu docker   build|compose|up|ps|logs|down   应用容器发布
  modu platform up|down|restart|status|logs     平台一键起停（./start.sh 的实现）
运维（转发 modu-server）：
  modu serve|hub|admin|backup|restore|env|cockpit|change|release
  modu license verify|show <file>     离线校验 Ed25519 license（--json；不启动服务）
  modu contract [--json]              契约版本握手（Pro 判断兼容性）
  modu menu replace --project <dir> --file <json|-> [--dry] [--json]      整体替换 menus.json（校验+备份+原子写）
  modu datasource upsert --project <dir> --file <json|-> [--dry] [--json] 新增/更新数据源（校验+备份+原子写）
  modu spec apply --project <dir> --file <json|-> [--dry] [--json]       PageSpec 校验后落盘（备份+原子写）
  modu requirement submit --project <dir> --file <json|-> [--force] [--json] 需求提案落盘 + 审计
  modu check --project <dir>          交付态自检（project/system/theme/datasources/逻辑四键）
                                      不带 --project 显式报错 —— PageSpec 校验已改名 modu validate
研发：
  modu metrics [--json]               指标快照（能力/缺口/claims）
  modu deprecations [--json]          弃用登记（platform/deprecations.json）
  modu scaffold --project <dir> --model <id> [--id <page>] [--out <file>] [--dry] [--json]
                                      模型 → 页面（消费 label/ui）

诊断：
  modu gap list|report --project <dir> [--json]   项目缺口台账（读 .modu/proposals/gaps/）
  modu generate --project <dir> --prompt <需求>  领域循环：生成→校验→修复→提案（--dry-run 零网络）
  modu work <start|list|show> --project <dir>   工作项：交付闭环的 join key（状态派生自提案）
  modu eval [--model <id>] [--dry-run]          离线基准评估（真模型；不进 CI）
  modu version [--json]               版本面（CLI 构建版本）
  modu doctor [--json]                环境自检（node 版本 / core 产物新鲜度 / bundle / 脚本齐全）

示例：
  node scripts/modu.mjs validate --presets
  node scripts/modu.mjs validate ./exported-pages.json --json
  node scripts/modu.mjs check --project ./examples/shop
  node scripts/modu.mjs prompt > catalog.md
`);
}

/**
 * MCP 服务（stdio JSON-RPC 2.0）—— `modu mcp`。
 *
 * **stdout 纯净是硬约束**：MCP 客户端把本进程的 stdout 当协议流按行解析，
 * 任何装饰性输出（欢迎语、颜色码、进度）都会插进帧里让客户端解析失败。
 * 所以本分支：
 *   ① 不打印任何启动信息（stderr 也尽量安静）；
 *   ② 用 stdio:"inherit" 让子进程直接写调用方的 fd 1，协议帧不经过本进程的任何缓冲；
 *   ③ 不调 help()，不碰 C.* 彩色函数。
 *
 * 为什么 spawn 而不是 import：modu-mcp.mjs 是顶层即刻执行的长驻服务，同进程加载会让
 * 它的 process.exit 与 dispatcher 的退出路径互相干扰；分进程还能让它的崩溃不带崩 dispatcher。
 * 代价是必须**显式转发信号** —— 否则调用方 SIGTERM 后子进程变孤儿，stdio 与提案端口都不释放。
 *
 * `--http-port` 只在这里转成 `MODU_MCP_HTTP_PORT`（modu-mcp.mjs 读环境变量，不解析该参数），
 * 不传给子进程，避免它看到自己不认识的参数。
 */
async function cmdMcp() {
  const { spawn } = await import("node:child_process");
  const bin = process.env.MODU_MCP_BIN || "modu-mcp";
  const child = spawn(bin, argv.slice(1), { stdio: "inherit", env: process.env });

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      try {
        child.kill(signal);
      } catch {
        /* 子进程已退出：忽略 */
      }
    });
  }

  child.on("error", () => {
    console.error("modu mcp 需要 MESA Pro：安装 mesa-pro 后把 modu-mcp 放到 PATH，或设置 MODU_MCP_BIN。");
    console.error("基础版（MESA）不包含 MCP 本体；见 docs/requirements/open-core-split.md。");
    process.exitCode = 1;
  });

  await new Promise((resolve) => {
    child.on("close", (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });
  });
}

/**
 * 建项目工程 —— `modu new <dir>`。
 *
 * 骨架模板只有一份：`packages/core/src/workspace/scaffold.ts`（纯函数）。
 * 三个入口共用它 —— 本命令、MCP 的 project_create、`npm run project:new`，
 * 所以这里转发到 scripts/project-new.mjs 而不是复制一份落盘逻辑。
 *
 * 位置参数 <dir> 是主用法；`--dir` 仍兼容（老脚本与文档里是 flag 形态）。
 * 「目录非空拒绝覆盖」是 project-new.mjs 的纪律，转发不改变它。
 */
async function cmdNew() {
  const { spawnSync } = await import("node:child_process");
  const args = argv.slice(1);
  if (args.length > 0 && !args[0].startsWith("--")) args.unshift("--dir");
  const result = spawnSync(process.execPath, [path.join(root, "scripts/project-new.mjs"), ...args], {
    stdio: "inherit",
  });
  if (result.error) {
    console.error(C.red(`modu new 启动失败：${result.error.message}`));
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}

/**
 * PageSpec 单件校验 —— `modu validate <file|dir|--presets>`。
 *
 * 2026-11-12 消歧前的 `modu check`：check 当时同时指这里的 PageSpec 校验与 cli.ts 的
 * 交付态自检，两边同名不同义。消解后本实现改名 validate（与 MCP validate_spec 对齐），
 * check 只保留交付态语义（见 cmdCheck）。
 */
async function cmdValidate() {
  // L53：实现收敛到 server 载体（modu-server/src/specValidateCli.ts，与安装态二进制同一份），
  // dispatcher 只转发。目标按调用者 cwd 解析（安装态没有仓库根概念）。
  await forwardToServer(["validate", ...positionals, ...argv.slice(1).filter((item) => item.startsWith("--"))]);
}

async function cmdCatalog() {
  const catalog = await loadCatalog();
  if (flags.has("--json")) {
    // --json 契约（cli-surface.md §2.4）：单个 JSON 文档，顶层含 ok。这里把既有 catalogSchema()
    // 包一层，避免顶层裸数组/裸对象导致消费方无法区分成败。
    console.log(JSON.stringify({ ok: true, catalog: catalog.catalogSchema() }, null, 2));
    return;
  }
  const materials = catalog.listMaterials();
  console.log(`${C.bold("modu catalog")} · ${materials.length} 个物料契约\n`);
  for (const [category, list] of catalog.materialsByCategory()) {
    console.log(`${C.bold(category)}（${list.length}）`);
    for (const material of list) {
      const props = material.props?.shape ? Object.keys(material.props.shape).join(", ") : "（自由）";
      console.log(`  ${material.name.padEnd(14)} ${C.dim(material.title)}`);
      console.log(`      props: ${props}`);
      if (material.events?.length) console.log(`      events: ${material.events.map((event) => event.name).join(", ")}`);
      if (material.slots?.length) console.log(`      slots: ${material.slots.map((slot) => slot.name).join(", ")}`);
    }
    console.log("");
  }
  console.log(C.dim("提示：feature 提供的物料（ResourceList 等）由浏览器侧注册，不在此列表内"));
}

async function cmdPrompt() {
  const catalog = await loadCatalog();
  console.log(catalog.catalogPrompt());
}

async function cmdMigrate() {
  const entry = repoScriptEntry("scripts/spec-migrate.ts");
  if (!entry) return;
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    process.execPath,
    ["--no-warnings", entry, ...positionals, ...argv.slice(1).filter((item) => item.startsWith("--"))],
    { stdio: "inherit", cwd: root },
  );
  process.exitCode = result.status ?? 1;
}

async function cmdTest() {
  // L53：DSL 测试收敛到 server 载体（modu-server/src/dslTestCli.ts）——应用侧研发闭环
  // 在安装态成立（跑 .modu/tests 不再回仓库）。scripts/dsl-test/cli.ts 仍是仓库直跑入口
  // （verify:dsl 以子进程打它），--json payload 逐字段一致。
  await forwardToServer(["test", ...positionals, ...argv.slice(1).filter((item) => item.startsWith("--"))]);
}

async function cmdGrow() {
  const schemasFlag = argv.find((item) => item.startsWith("--schemas="));
  const extra = schemasFlag ? [schemasFlag] : [];
  const entry = repoScriptEntry("scripts/grow-preview.ts");
  if (!entry) return;
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    process.execPath,
    ["--no-warnings", entry, ...extra],
    { stdio: "inherit", cwd: root },
  );
  process.exitCode = result.status ?? 1;
}

async function cmdDrift() {
  const entry = repoScriptEntry("scripts/grow-preview.ts");
  if (!entry) return;
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    process.execPath,
    ["--no-warnings", entry, "--demo-drift"],
    { stdio: "inherit", cwd: root },
  );
  process.exitCode = result.status ?? 1;
}

/**
 * 交付态自检 —— `modu check --project <dir> [--fix]`（转发 modu-server 的 runCheck）。
 *
 * `check` 曾一词两义：这里指 PageSpec 校验，cli.ts 里指交付态自检，AGENTS.md 曾原文自承。
 * 消解后本动词只保留交付态语义；**不带 --project 时显式报错**，不做静默兑底 ——
 * 歧义期最坏的结果是「跑错了检查但都返回 0」，宁可红也不猜调用方想干什么。
 */
async function cmdCheck() {
  const hasProject = argv.slice(1).some((item) => item === "--project" || item.startsWith("--project="));
  if (!hasProject) {
    console.error(C.red("modu check 现在只有交付态自检一个语义，必须带 --project <项目目录>。"));
    console.error(C.dim("  PageSpec 校验 → modu validate <file|dir|--presets>"));
    console.error(C.dim("  交付态自检   → modu check --project <dir> [--fix]"));
    process.exitCode = 1;
    return;
  }
  // runCheck 用 argv.indexOf("--project") 取下一个参数，不认 --project=<dir> 连写形态；
  // dispatcher 在边界上归一化，而不是让 runCheck 的报错把人引到「目录不存在」。
  const normalized = [command];
  for (let index = 1; index < argv.length; index += 1) {
    const item = argv[index];
    if (item.startsWith("--project=")) {
      normalized.push("--project", item.slice("--project=".length));
      continue;
    }
    normalized.push(item);
  }
  await forwardToServer(normalized);
}

/**
 * 运维转发：spawn 而不是 import —— cli.ts 是 TS（仓库态依赖 Node 类型剥离）且顶层即刻执行，
 * 用子进程拿退出码最直白，也让 `--json` 之类的 stdout 不被本进程污染。
 */
async function forwardToServer(args = argv) {
  let cli;
  try {
    cli = resolveServerEntry();
  } catch (error) {
    console.error(C.red(error.message));
    process.exit(1);
  }
  const result = spawnSync(process.execPath, [cli, ...args], { stdio: "inherit" });
  if (result.error) {
    console.error(C.red(`转发到 ${path.relative(root, cli)} 失败：${result.error.message}`));
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
}

/**
 * 环境自检 —— `modu doctor`。
 *
 * 回答三个装前装后都会问的问题：这个环境跑得动 modu 吗？发布产物准备好了吗？
 * 当前是仓库态还是安装态？只读诊断，不改任何东西；有失败项退出码 1，
 * 可直接当 CI/发布前检查用。二进制未构建不算失败（可选形态，如实声明即可）。
 */
/** `--name value` 取值（`--name=value` 由 flags 层兜底为开关，不在这里猜） */
function valueAfter(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function cmdDoctor() {
  const json = flags.has("--json");
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail: detail ?? "" });

  // 0) AI 燃料与连通（仅 --ai）。查燃料不发请求——缺配置必须当场说清，而不是等 generate 时才炸
  if (flags.has("--ai")) {
    const projectDir = path.resolve(valueAfter("--project") ?? process.env.MODU_PROJECT_DIR ?? process.cwd());
    const fuelFile = path.join(projectDir, ".modu", "ai.json");
    let projectFuel;
    if (existsSync(fuelFile)) {
      try {
        projectFuel = JSON.parse(readFileSync(fuelFile, "utf8"));
      } catch (error) {
        add("AI 燃料", false, `.modu/ai.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!checks.some((item) => item.name === "AI 燃料" && !item.ok)) {
      const { resolveAiFuel, resolveKeyRefValue } = await loadCore("ai/fuel.ts");
      const resolution = resolveAiFuel({
        flags: { baseURL: valueAfter("--base-url"), model: valueAfter("--model") },
        env: process.env,
        project: projectFuel,
      });
      if (!resolution.ok) {
        add("AI 燃料", false, `${resolution.problems.join("；")}（--ai 需要可解析的 baseURL/model，见 ai-harness.md §4.3）`);
      } else {
        const { fuel } = resolution;
        add("AI 燃料", true, `${fuel.baseURL} · ${fuel.model}（baseURL=${fuel.sources.baseURL} model=${fuel.sources.model}）`);
        const key = resolveKeyRefValue(fuel.keyRef, {
          env: process.env,
          readFile: (file) => {
            if (!existsSync(file)) throw new Error("missing");
            return readFileSync(file, "utf8");
          },
        });
        if (key.problem) {
          add("AI 凭据", false, key.problem);
        } else {
          const { testProvider } = await loadCore("ai/providers.ts");
          const result = await testProvider(
            { id: "doctor", label: "doctor", baseURL: fuel.baseURL, model: fuel.model, apiKeyRef: fuel.keyRef, temperature: fuel.temperature },
            key.key,
          );
          add("AI 连通", result.ok, result.ok ? `${result.latencyMs}ms · ${result.note ?? ""}` : result.error);
        }
      }
    }
  }

  // 1) node 版本：仓库态直跑 .ts 需要 >=22.6（类型剥离）；安装态产物是 .js 不受限，但低版本仍不保证
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 6);
  add(
    `node ${process.versions.node}`,
    nodeOk,
    nodeOk ? "" : "仓库态直跑 .ts 需要 >=22.6（类型剥离）；安装态产物不受限，但整个平台未在更低版本验证",
  );

  // 2) 运行形态：仓库态（core 源码在场）vs 安装态（node_modules 下只有 .js）
  const repoState = existsSync(path.join(root, "packages/core/src/spec/catalog.ts"));
  const installedState = root.includes(`${path.sep}node_modules${path.sep}`);
  add("运行形态", true, repoState ? "仓库态（core 源码 .ts）" : installedState ? "安装态（npm 包）" : "未知目录（core 源码与产物都不在场？）");

  // 3) core .js 产物：只服务 MODU_CORE_JS=1 调试路径（npm 发布载体已改纯二进制，npm/cli 不随带 core .js）
  const corePairs = [
    ["spec/catalog.ts", "spec/catalog.js"],
    ["spec/contracts/index.ts", "spec/contracts/index.js"],
    ["spec/presets.ts", "spec/presets.js"],
    ["theme/spec.ts", "theme/spec.js"],
    ["workspace/scaffold.ts", "workspace/scaffold.js"],
  ];
  if (repoState) {
    const built = corePairs.filter(([, jsFile]) => existsSync(path.join(root, "packages/core/src", jsFile)));
    const stale = built.filter(([tsFile, jsFile]) => {
      const tsPath = path.join(root, "packages/core/src", tsFile);
      const jsPath = path.join(root, "packages/core/src", jsFile);
      return statSync(jsPath).mtimeMs < statSync(tsPath).mtimeMs;
    });
    const detail =
      built.length === 0
        ? "未构建（MODU_CORE_JS=1 调试才需要 npm run build:core；仓库态运行不阻断）"
        : stale.length === 0
          ? `${built.length} 个抽样与源码同步`
          : `${stale.map((m) => m[1]).join("、")} 比 .ts 旧 —— MODU_CORE_JS=1 调试前先 npm run build:core`;
    add("core .js 产物新鲜", stale.length === 0, detail);
  } else {
    const missing = corePairs.filter(([, jsFile]) => !existsSync(path.join(root, "packages/core/src", jsFile)));
    add("core .js 产物齐全", missing.length === 0, missing.length ? `缺 ${missing.map((m) => m[1]).join("、")}（npm 包应随带，属于打包缺陷，请报修）` : "");
  }

  // 4) modu-server 入口：仓库态 src/cli.ts，发布态 dist/modu.mjs
  try {
    const entry = resolveServerEntry();
    add("modu-server 入口", true, path.relative(root, entry));
  } catch (error) {
    add("modu-server 入口", false, error.message);
  }

  // 5) 命令面脚本齐全（应用侧两动词 + 编排四族 + 解析层）
  const requiredScripts = [
    "scripts/project-new.mjs",
    "scripts/core-loader.mjs",
    "scripts/modu-apps.mjs",
    "scripts/modu-docker.mjs",
    "scripts/modu-platform.mjs",
  ];
  const missingScripts = requiredScripts.filter((item) => !existsSync(path.join(root, item)));
  add("命令面脚本齐全", missingScripts.length === 0, missingScripts.length ? `缺 ${missingScripts.join("、")}` : "");

  // 6) 单文件二进制（可选形态，不阻断）
  const binDir = path.join(root, "modu-server", "dist", "bin");
  if (existsSync(binDir)) {
    const bins = readdirSync(binDir);
    add("单文件二进制", bins.length > 0, bins.join("、") || "bin 目录为空");
  } else {
    add("单文件二进制", true, "未构建（可选形态：npm run build:binary）");
  }

  // 7) 环境开关生效提示（有人设了开关忘了关，行为会和默认不一样，必须当场说出来）
  const envNotes = [];
  if (process.env.MODU_CORE_JS === "1") envNotes.push("MODU_CORE_JS=1（core 走 .js 产物）");
  if (process.env.MODU_SERVER_BUNDLE === "1") envNotes.push("MODU_SERVER_BUNDLE=1（运维命令走 dist bundle）");
  if (envNotes.length) add("环境开关", true, envNotes.join("；"));

  const failed = checks.filter((item) => !item.ok);
  if (json) {
    console.log(JSON.stringify({ ok: failed.length === 0, checks }, null, 2));
    process.exitCode = failed.length > 0 ? 1 : 0;
    return;
  }
  console.log(`${C.bold("modu doctor")} · 环境自检\n`);
  for (const item of checks) {
    console.log(`  ${item.ok ? C.green("✓") : C.red("✗")} ${item.name}${item.detail ? C.dim(`  ${item.detail}`) : ""}`);
  }
  console.log(`\n${failed.length === 0 ? C.green("全部通过") : C.red(`${failed.length} 项失败`)}`);
  process.exitCode = failed.length > 0 ? 1 : 0;
}

/**
 * 编排四族（apps / docker / platform / skill）→ scripts/modu-*.mjs。
 *
 * spawn 而不是 import：这四个都是顶层即刻执行的重逻辑脚本（apps 起停进程、docker 调
 * compose、platform 起停平台、skill 再 spawn MCP），同进程加载会让它们的 process.exit
 * 与 dispatcher 的退出路径互相干扰；分进程让崩溃不带崩 dispatcher，退出码也最直白。
 * 它们都是 .mjs，随 npm 包分发（files 白名单含 scripts 目录的全部 .mjs），安装态可用。
 */
async function spawnOrchestrator(relPath) {
  const entry = path.join(root, relPath);
  if (!existsSync(entry)) {
    console.error(C.red(`找不到 ${path.relative(root, entry)}（npm 包应随带，属于打包缺陷，请报修）`));
    process.exitCode = 1;
    return;
  }
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, [entry, ...argv.slice(1)], { stdio: "inherit" });
  if (result.error) {
    console.error(C.red(`启动 ${relPath} 失败：${result.error.message}`));
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}
const cmdApps = () => spawnOrchestrator("scripts/modu-apps.mjs");
const cmdDocker = () => spawnOrchestrator("scripts/modu-docker.mjs");
const cmdPlatform = () => spawnOrchestrator("scripts/modu-platform.mjs");

async function cmdCompileWorkflow() {
  // M3/L18（workflow-binding.md §10.2-M3）：外部工作流 definition.form → modu PageSpec。
  // 用法：node scripts/modu.mjs compile-workflow <definition.json> [--id <specId>] [--title <标题>] [--out <spec.json>] [--meta <meta.json>]
  // 产出物是**提案原料**：spec 仍走既有通道（MCP submit_spec / 手改 + modu check），本命令不落 .modu/specs。
  const file = argv.slice(1).find((item) => !item.startsWith("--"));
  const jsonOut = flags.has("--json");
  if (!file) {
    console.error("用法：compile-workflow <definition.json> [--id <specId>] [--title <标题>] [--out <spec.json>] [--meta <meta.json>]");
    process.exitCode = 1;
    return;
  }
  const flagOf = (name) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const { readFileSync, writeFileSync } = await import("node:fs");
  let definition;
  try {
    definition = JSON.parse(readFileSync(path.resolve(file), "utf8"));
  } catch (error) {
    if (jsonOut) console.log(JSON.stringify({ ok: false, stage: "read", error: error.message }, null, 2));
    else console.error(C.red(`读 definition 失败：${error.message}`));
    process.exitCode = 1;
    return;
  }
  const { compileWorkflowForm } = await loadCore("spec/workflowCompiler.ts");
  const catalog = await loadCore("spec/catalog.ts");
  await loadCore("spec/contracts/index.ts");
  const result = compileWorkflowForm(definition, {
    id: flagOf("--id") ?? "wf-form",
    title: flagOf("--title") ?? "外部表单",
  });
  if (!result.ok) {
    if (jsonOut) console.log(JSON.stringify({ ok: false, stage: "compile", errors: result.errors }, null, 2));
    else {
      console.error(C.red(`编译失败（${result.errors.length} 处，超出子集的构造必须显式失败）：`));
      for (const error of result.errors) console.error(`  - [${error.at}] ${error.message}`);
    }
    process.exitCode = 1;
    return;
  }
  // 编译产物过 modu 自己的 validateSpec（铁律 4：产出物必须可校验；校验不过 = 编译器 bug，拒收）
  const verdict = catalog.validateSpec(result.spec);
  if (verdict.errors.length > 0) {
    if (jsonOut) console.log(JSON.stringify({ ok: false, stage: "validate", errors: verdict.errors }, null, 2));
    else {
      console.error(C.red(`编译产物未通过 validateSpec（编译器缺陷，请报修）：`));
      for (const error of verdict.errors) console.error(`  - ${error}`);
    }
    process.exitCode = 1;
    return;
  }
  const out = flagOf("--out");
  const metaOut = flagOf("--meta");
  if (out) writeFileSync(path.resolve(out), `${JSON.stringify(result.spec, null, 2)}\n`);
  if (metaOut) writeFileSync(path.resolve(metaOut), `${JSON.stringify(result.meta, null, 2)}\n`);
  if (jsonOut) {
    console.log(JSON.stringify({ ok: true, spec: result.spec, meta: result.meta, out: out ?? null, metaOut: metaOut ?? null }, null, 2));
    return;
  }
  for (const warning of result.warnings) console.warn(C.yellow(`⚠ ${warning}`));
  console.log(C.green(`✓ 编译成功：${result.meta.formKey}@${result.meta.formVersion}（指纹 ${result.meta.formFingerprint}）`));
  if (!out) console.log(JSON.stringify(result.spec, null, 2));
  else console.log(`spec → ${out}${metaOut ? `，meta → ${metaOut}` : ""}；落库仍走提案通道（MCP submit_spec / 手改 + modu check）`);
}

/**
 * 数据包（solution pack）v1：validate / apply。
 * 独立脚本承载，dispatcher 只做转发；二进制态若没有该脚本，会明确报未知命令。
 */
function cmdPack() {
  const result = spawnSync(process.execPath, [path.join(root, "scripts/modu-pack.mjs"), ...process.argv.slice(3)], {
    stdio: "inherit",
  });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}

/**
 * 页面配方 v1：`modu recipe <file> [--out <spec.json>] [--json]`。
 * 配方是编译期模板，产出物仍是 PageSpec v2，仍需过 validateSpec。
 */
async function cmdRecipe() {
  const args = process.argv.slice(3);
  const file = args.find((arg) => !arg.startsWith("--") && arg !== (args[args.indexOf("--out") + 1] ?? ""));
  const outIndex = args.indexOf("--out");
  const out = outIndex >= 0 ? args[outIndex + 1] : undefined;
  const json = args.includes("--json");
  if (!file) {
    console.error("用法：modu recipe <file> [--out <spec.json>] [--json]");
    process.exitCode = 2;
    return;
  }
  // 物料契约必须先注册，validateSpec 才知道 Button/DataTable 这些 type
  await loadCore("spec/contracts/index.ts");
  await loadCore("pages/materials/refineContracts.ts");
  const { compileRecipe, validateRecipe } = await loadCore("spec/recipes.ts");
  const catalog = await loadCore("spec/catalog.ts");
  let input;
  try {
    input = JSON.parse(readFileSync(path.resolve(file), "utf8"));
  } catch (error) {
    const message = `配方读取/解析失败：${error instanceof Error ? error.message : String(error)}`;
    if (json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else console.error(`✗ ${message}`);
    process.exitCode = 1;
    return;
  }
  const recipeErrors = validateRecipe(input);
  if (recipeErrors.length > 0) {
    if (json) console.log(JSON.stringify({ ok: false, errors: recipeErrors }, null, 2));
    else console.error(`✗ 配方不合法：\n- ${recipeErrors.join("\n- ")}`);
    process.exitCode = 1;
    return;
  }
  const spec = compileRecipe(input);
  const verdict = catalog.validateSpec(spec);
  if (verdict.errors.length > 0) {
    if (json) console.log(JSON.stringify({ ok: false, errors: verdict.errors, spec }, null, 2));
    else console.error(`✗ 编译出的 spec 不合法：\n- ${verdict.errors.join("\n- ")}`);
    process.exitCode = 1;
    return;
  }
  if (out) writeFileSync(path.resolve(out), `${JSON.stringify(spec, null, 2)}\n`);
  if (json) {
    console.log(JSON.stringify({ ok: true, spec, out: out ?? null }, null, 2));
  } else {
    for (const warning of verdict.warnings) console.warn(`⚠ ${warning}`);
    console.log(out ? `✓ 配方已编译 → ${out}` : JSON.stringify(spec, null, 2));
  }
}

/**
 * 绑定槽位（P4 v1）：从真实注册表列出可被 pack 声明的 material/action/datasource-kind。
 * `modu bindings list [--json]` / `modu bindings describe <slot> <id>`
 */
async function cmdBindings() {
  const args = process.argv.slice(3);
  const json = args.includes("--json");
  const clean = args.filter((arg) => arg !== "--json");
  const { listBindingDescriptors, describeBinding, exportBindings } = await loadCore("bindings/registry.ts");
  const descriptors = listBindingDescriptors();
  if (clean[0] === "list" || clean.length === 0) {
    if (json) console.log(JSON.stringify({ ok: true, descriptors }, null, 2));
    else {
      for (const item of descriptors) console.log(`${item.slot.padEnd(16)} ${item.id.padEnd(24)} ${item.title}`);
      console.log(`合计 ${descriptors.length} 个槽位`);
    }
    return;
  }
  if (clean[0] === "export") {
    const outIndex = clean.indexOf("--out");
    const out = outIndex >= 0 ? clean[outIndex + 1] : undefined;
    const payload = exportBindings();
    if (out) writeFileSync(path.resolve(out), `${JSON.stringify(payload, null, 2)}\n`);
    if (json) console.log(JSON.stringify({ ok: true, out: out ?? null, descriptors: payload.descriptors }, null, 2));
    else console.log(out ? `✓ 绑定槽位导出 → ${out}` : JSON.stringify(payload, null, 2));
    return;
  }
  if (clean[0] === "describe" && clean[1] && clean[2]) {
    const found = describeBinding(clean[1], clean[2], descriptors);
    if (!found) {
      console.error(`未知槽位：${clean[1]}:${clean[2]}`);
      process.exitCode = 1;
      return;
    }
    console.log(json ? JSON.stringify({ ok: true, descriptor: found }, null, 2) : `${found.slot}:${found.id} · ${found.title}（来源 ${found.source}）`);
    return;
  }
  console.error("用法：modu bindings list [--json] | modu bindings export [--out <file>] [--json] | modu bindings describe <slot> <id> [--json]");
  process.exitCode = 2;
}

/** 版本面（P5）：CLI/二进制的构建版本；不读项目、不发请求 */
function cmdVersion() {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const json = flags.has("--json");
  if (json) console.log(JSON.stringify({ ok: true, name: pkg.name, version: pkg.version }, null, 2));
  else console.log(`${pkg.name} ${pkg.version}`);
}

/**
 * 项目缺口台账 CLI（P6）：读 `.modu/proposals/gaps/*.json`，list/聚合 report。
 * 只读项目提案目录，不写平台台账。
 */
function cmdGap() {
  const args = positionals;
  const projectIndex = argv.indexOf("--project");
  const project = projectIndex >= 0 ? argv[projectIndex + 1] : process.cwd();
  const json = flags.has("--json");
  const outIndex = argv.indexOf("--out");
  const out = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  const dir = path.join(path.resolve(project), ".modu", "proposals", "gaps");
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  const items = [];
  const problems = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
      if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.title !== "string") {
        problems.push(`${file}: 缺 id/title`);
        continue;
      }
      items.push(raw);
    } catch (error) {
      problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  items.sort((a, b) => String(a.priority ?? "P2").localeCompare(String(b.priority ?? "P2")) || String(a.id).localeCompare(String(b.id)));
  const sub = args[0] ?? "list";
  if (sub !== "list" && sub !== "report") {
    console.error("用法：modu gap list --project <dir> [--json] | modu gap report --project <dir> [--out <file>] [--json]");
    process.exitCode = 2;
    return;
  }
  if (sub === "list") {
    if (json) { console.log(JSON.stringify({ ok: problems.length === 0, count: items.length, items, problems }, null, 2)); return; }
    for (const item of items) console.log(`${String(item.priority ?? "P2").padEnd(3)} ${String(item.layer ?? "?").padEnd(3)} ${item.id}  ${item.title}`);
    if (items.length === 0) console.log("项目里没有缺口记录（report_gap 写入 .modu/proposals/gaps/）");
    if (problems.length > 0) console.error(`! ${problems.length} 个文件未解析：${problems.join("；")}`);
    return;
  }
  const countBy = (key) => items.reduce((acc, item) => {
    const value = String(item[key] ?? "?");
    acc[value] = (acc[value] ?? 0) + 1;
    return acc;
  }, {});
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    project: path.resolve(project),
    total: items.length,
    byStatus: countBy("status"),
    byLayer: countBy("layer"),
    byPriority: countBy("priority"),
    byCapability: countBy("capability"),
    items,
    problems,
  };
  if (out) writeFileSync(path.resolve(out), `${JSON.stringify(report, null, 2)}\n`);
  if (json) { console.log(JSON.stringify({ ok: problems.length === 0, out: out ?? null, report }, null, 2)); return; }
  console.log(`缺口 ${report.total} 条 · layer ${JSON.stringify(report.byLayer)} · priority ${JSON.stringify(report.byPriority)}`);
  if (out) console.log(`✓ 聚合报告 → ${out}`);
}

/**
 * 模型 → 页面脚手架（P4/P6）：读 .modu/models.json，把列 label/ui 消费进 list-detail 配方。
 * 只生成 spec 文件，不写业务数据；生成物仍需 validate/check。
 */
async function cmdScaffold() {
  const projectIndex = argv.indexOf("--project");
  const project = projectIndex >= 0 ? argv[projectIndex + 1] : undefined;
  const modelIndex = argv.indexOf("--model");
  const modelName = modelIndex >= 0 ? argv[modelIndex + 1] : undefined;
  const idIndex = argv.indexOf("--id");
  const specId = idIndex >= 0 ? argv[idIndex + 1] : modelName;
  const titleIndex = argv.indexOf("--title");
  const title = titleIndex >= 0 ? argv[titleIndex + 1] : specId;
  const outIndex = argv.indexOf("--out");
  const out = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  const dry = flags.has("--dry");
  const json = flags.has("--json");
  if (!project || !modelName || !specId) {
    console.error("用法：modu scaffold --project <dir> --model <modelId> [--id <pageId>] [--title <标题>] [--out <file>] [--dry] [--json]");
    process.exitCode = 2;
    return;
  }
  const modelsFile = path.join(project, ".modu", "models.json");
  if (!existsSync(modelsFile)) {
    console.error(`✗ 不是项目或缺少 models.json：${modelsFile}`);
    process.exitCode = 1;
    return;
  }
  const models = JSON.parse(readFileSync(modelsFile, "utf8"));
  const model = (Array.isArray(models) ? models : []).find((item) => item?.id === modelName || item?.table === modelName);
  if (!model) {
    console.error(`✗ 找不到模型：${modelName}`);
    process.exitCode = 1;
    return;
  }
  const typeOf = (column) => {
    const widget = column.ui?.widget;
    if (widget === "textarea" || widget === "select") return widget;
    if (widget === "number" || column.type === "integer" || column.type === "number" || column.type === "decimal") return "number";
    if (widget === "switch" || column.type === "boolean") return "switch";
    if (widget === "file" || column.type === "file") return "file";
    if (widget === "date" || column.type === "date") return "date";
    if (widget === "datetime" || column.type === "datetime") return "datetime";
    return "text";
  };
  const columns = (model.columns ?? []).filter((column) => !column.computed);
  const fields = columns.map((column) => column.name);
  const formFields = columns.map((column) => {
    const relation = (model.relations ?? []).find((item) => item?.column === column.name);
    const target = relation ? (Array.isArray(models) ? models : []).find((item) => item?.id === relation.references?.model || item?.table === relation.references?.model) : undefined;
    return {
      name: column.name,
      label: column.label ?? column.name,
      type: relation ? "relation" : typeOf(column),
      ...(column.required ? { required: true } : {}),
      ...(column.ui?.placeholder ? { placeholder: column.ui.placeholder } : {}),
      ...(column.ui?.width ? { width: column.ui.width } : {}),
      ...(relation && target ? { relation: { resource: target.table, labelField: relation.labelField ?? "name", valueField: relation.references.column } } : {}),
    };
  });
  const recipe = { version: 1, kind: "recipe", recipe: "list-detail", id: specId, title, model: model.table, fields, formFields };
  let spec;
  try {
    const recipes = await loadCore("spec/recipes.ts");
    spec = recipes.compileRecipe(recipe);
  } catch (error) {
    console.error(`✗ 生成失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const target = out ? path.resolve(out) : path.join(project, ".modu", "specs", `${specId}.json`);
  if (!dry) {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(spec, null, 2)}\n`);
  }
  const result = { ok: true, model: model.id, page: specId, fields: fields.length, out: dry ? null : target, spec };
  if (json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${dry ? "✓ 预览" : "✓ 生成"} ${specId}（模型 ${model.id}，${fields.length} 字段，label/ui 已消费）${dry ? "" : ` → ${target}`}`);
}

/** 弃用登记（P5）：读 platform/deprecations.json，按 capability/替代项列出 */
function cmdDeprecations() {
  const file = path.join(root, "platform", "deprecations.json");
  if (!existsSync(file)) {
    console.error("当前载体没有 platform/deprecations.json（安装态后续随能力目录分发）");
    process.exitCode = 1;
    return;
  }
  const registry = JSON.parse(readFileSync(file, "utf8"));
  if (flags.has("--json")) {
    console.log(JSON.stringify({ ok: true, ...registry }, null, 2));
    return;
  }
  for (const entry of registry.entries ?? []) {
    console.log(`${entry.id}  ${entry.capability}${entry.replacement ? ` → ${entry.replacement}` : ""}  ${entry.deprecatedAt ?? ""}${entry.removeAfter ? `（移除 ${entry.removeAfter}）` : ""}`);
  }
  if ((registry.entries ?? []).length === 0) console.log("暂无弃用条目");
}

/** P6 指标快照：读 platform/metrics.json（生成：node scripts/metrics.mjs） */
function cmdMetrics() {
  const file = path.join(root, "platform", "metrics.json");
  if (!existsSync(file)) { console.error("缺少 platform/metrics.json：先 node scripts/metrics.mjs"); process.exitCode = 1; return; }
  const metrics = JSON.parse(readFileSync(file, "utf8"));
  if (flags.has("--json")) console.log(JSON.stringify({ ok: true, ...metrics }, null, 2));
  else console.log(`能力 ${metrics.capabilities.total} · 可用率 ${metrics.proxy.availableRatio}% · open ${metrics.gaps.open} · claims ${metrics.claims.total}`);
}

async function cmdGenerate() {
  const { runGenerateCli } = await import("./ai-cli/generateCli.ts");
  process.exitCode = await runGenerateCli(process.argv.slice(3));
}

async function cmdEval() {
  const { runEvalCli } = await import("./ai-cli/evalCli.ts");
  process.exitCode = await runEvalCli(process.argv.slice(3));
}

const commands = {
  // 应用侧最常打的两个动词放最前（cli-surface.md §2.2）
  mcp: cmdMcp,
  new: cmdNew,
  validate: cmdValidate,
  generate: cmdGenerate,
  eval: cmdEval,
  doctor: cmdDoctor,
  check: cmdCheck,
  pack: cmdPack,
  bindings: cmdBindings,
  version: cmdVersion,
  gap: cmdGap,
  scaffold: cmdScaffold,
  deprecations: cmdDeprecations,
  metrics: cmdMetrics,
  recipe: cmdRecipe,
  catalog: cmdCatalog,
  prompt: cmdPrompt,
  test: cmdTest,
  migrate: cmdMigrate,
  grow: cmdGrow,
  drift: cmdDrift,
  "compile-workflow": cmdCompileWorkflow,
  apps: cmdApps,
  docker: cmdDocker,
  platform: cmdPlatform,
  help: help,
};

/**
 * 运维子命令 → modu-server 的入口（forwardToServer）。
 *
 * `check` 不在这里：它曾与 PageSpec 校验同名两义，消解后由 commands 表的 cmdCheck 接住
 * （强制 --project 后同样走 forwardToServer），语义与报错提示都更准。
 * spawn 而不是 import：见 forwardToServer 注释。
 */
const SERVER_COMMANDS = new Set(["serve", "hub", "admin", "backup", "restore", "env", "cockpit", "change", "release", "api", "model", "license", "contract", "menu", "datasource", "spec", "requirement", "generate", "work", "eval"]);

/**
 * 运维入口：仓库态跑 `src/cli.ts`（源码即时生效），发布态跑 `dist/modu.mjs`（自包含 bundle）。
 *
 * 发布包里没有 `modu-server/src/` —— 那里的 `.ts` 在 `node_modules` 下同样跑不起来
 * （与 core 同一个类型剥离禁令）。而 `dist/modu.mjs` 是 esbuild 产物，把 fastify / pglite /
 * casbin / core 子集全内联，资产（wasm、原生绑定）同目录摆放，所以装完即可用。
 *
 * `MODU_SERVER_BUNDLE=1` 用于**在仓库内验证发布态**（不装包也能走 bundle 分支）。
 */
function resolveServerEntry() {
  const srcEntry = path.join(root, "modu-server/src/cli.ts");
  const bundleEntry = path.join(root, "modu-server/dist/modu.mjs");
  if (process.env.MODU_SERVER_BUNDLE === "1") {
    if (!existsSync(bundleEntry)) {
      throw new Error(`MODU_SERVER_BUNDLE=1 但找不到 ${path.relative(root, bundleEntry)}，先跑 npm run build:server`);
    }
    return bundleEntry;
  }
  if (existsSync(srcEntry)) return srcEntry;
  if (existsSync(bundleEntry)) return bundleEntry;
  throw new Error(
    `运维命令需要 modu-server 入口，但两个都不存在：\n` +
      `  ${path.relative(root, srcEntry)}（仓库态）\n` +
      `  ${path.relative(root, bundleEntry)}（发布态，npm run build:server 产出）`,
  );
}

const run = commands[command];
if (run) {
  await run();
} else if (SERVER_COMMANDS.has(command)) {
  await forwardToServer();
} else {
  console.error(C.red(`未知命令：${command}`));
  // 最近似提示（cli-surface.md §6「未知动词」验收）：不猜语义，只给编辑距离最近的已知动词
  const known = [...Object.keys(commands), ...SERVER_COMMANDS];
  const levenshtein = (a, b) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i += 1) {
      let previous = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j += 1) {
        const temp = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
        previous = temp;
      }
    }
    return row[b.length];
  };
  const nearest = known
    .map((verb) => [verb, levenshtein(command, verb)])
    .sort((a, b) => a[1] - b[1])[0];
  if (nearest && nearest[1] <= Math.max(3, Math.ceil(command.length / 3))) {
    console.error(C.dim(`最接近的已知动词：modu ${nearest[0]}`));
  }
  help();
  process.exitCode = 1;
}
