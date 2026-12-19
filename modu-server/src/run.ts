/**
 * modu 可执行文件入口（deployment.md：server + hub 合一）。
 *
 *   modu            | modu serve   服务端命令管道（POST /api/cmd/:name，铁律 2/7）；
 *                                  --project <目录> 单应用（等价 MODU_PROJECT_DIR，L54）；
 *                                  --dist <workbench dist> 开形态 A（自托管页面，单端口一体化）
 *   modu hub        本地运行 hub（静态 serve workbench 产物 + 只读配置端点，窄例外 4）
 *   modu new        造项目工程（骨架与 studio「创建工程」同一份；--dry/--json；不写 iam.json）
 *   modu admin      管理通道（headless：iam 校验/写入，带备份与审计；studio 页面下线的替代入口）
 *   modu check      交付态项目自检（project/system/theme/datasources/逻辑四键；不启动服务；
 *                   --fix 把 system.json 里与 base 全等的陈旧全量拷贝剥离为纯差异）
 *   modu backup     备份项目库/骨架库（PGlite dumpDataDir → 单文件 + 清单），只读不动库
 *   modu restore    从备份恢复（破坏性：默认拒绝覆盖，--force 时先自动备份现有库）
 *   modu env        派生环境（UAT/预发）：create 复制配置到独立目录、list 列出已登记环境
 *   modu cockpit    驾驶舱 sidecar（只绑 127.0.0.1）：只读六面 + 提案端点（只写 proposals/ 与 audit/）
 *   modu change     ChangeSet 的清单/查看/验证/应用/回滚（应用与回滚走这里，驾驶舱不写配置）
 *   modu work       工作项：建/列/看/注意力（状态与「需要我」均为派生，不落盘）
 *   modu version    构建版本（安装态/二进制态可核对）
 *   modu release    版本记录与备注（未过发布检查时默认拒绝记录，--force 才能压过去）
 *   modu api        对外接口的离线工具面（check/openapi/clients/client create/call；不启动服务）
 *   modu model      业务模型设计面：get / apply（写 models.json）/ migrate（迁移成真表）
 *   modu license    离线校验 Ed25519 license（verify/show；--json；不启动服务）
 *   modu contract   契约版本握手（--json；Pro 判断兼容性）
 *   modu menu       replace：校验后整体替换 menus.json（备份+原子写）
 *   modu datasource upsert：校验后新增/更新数据源（备份+原子写）
 *   modu spec       apply：PageSpec 校验后落盘 `.modu/specs/<id>.json`（备份+原子写）
 *   modu requirement submit：需求提案落 `.modu/proposals/requirements/` + 审计（不改配置）
 *   modu catalog    物料契约目录（--json；安装态可用）
 *   modu gap        list|report|add：项目缺口台账（写 .modu/proposals/gaps，add 为应用侧写入通道）
 *   modu gap        init|submit|status|export|verify|flush：提案签名与上游（relay → GitHub 私有仓）
 *   modu logic      apply：替换一个逻辑键（rules/machines/commands/integrations）
 *   modu extension  插件机制在 MESA Pro（edition-split S11）：基础包只指路（mesa-extension）
 *   modu proposal   submit：变化提案落 .modu/proposals/（不应用配置）
 *   modu build      把项目配置内联进 workbench 壳，产出 dist/ + release.json
 *   modu package    把项目打成纯净部署包（缺省 <项目>/target/）：只带运行期配置，排除开发期/运行态文件
 *   modu validate   PageSpec v2 校验（与浏览器同一 validateSpec；L53 起实现住这，dispatcher 转发）
 *   modu test       DSL 测试工件（跑生产执行器；装配与 scripts/dsl-test 同源）
 *
 * 开发态：npm run dev:server（node src/main.ts 直跑，等价 modu serve）/ node src/cli.ts hub …
 * 产物态：node dist/modu.mjs [serve|hub] …；二进制态：./modu-<platform> [serve|hub] …
 */
// 必须先于 edition.ts / registry 加载：MESA_* 环境变量统一桥接到历史 MODU_* 读取点
import "./mesaEnv.ts";

import path from "node:path";

import { applyEditionFeatureCeiling } from "./edition.ts";

// 版次 feature 上限（docs/requirements/editions.md §4）：必须在**任何 registry 加载之前**执行——
// registry 的 MODU_FEATURES 白名单是模块加载期求值的。本文件刻意只静态 import node:path
// 与 edition.ts（后者不引 registry），其余全部走下面的动态 import，保证 ceiling 先行。
applyEditionFeatureCeiling();
// feature 声明注册（editions.md §3.1/§4）走 seam：enterprise 构建注册 community 3 条 +
// 企业 11 条（幂等）；community 构建这里被 resolve plugin 换成 stub，no-op——社区产物
// 连 builtin-enterprise 的声明串都不该有。`modu check` 的 FEATURE_DISABLED/NOT_BUILT
// 语义与 `/health.features` 都依赖注册。
const { registerServerFeatureDeclarations } = await import("./enterpriseSurface.ts");
await registerServerFeatureDeclarations();

/** 用法总表：help 与「未知命令」共用一份，避免两处漂移（L54） */
const USAGE =
  "用法：mesa version [--json] | mesa new --dir <目录> [--id <appId>] [--title <标题>] [--dry] [--json] | mesa [serve] [--project <项目目录>] [--dist <workbench dist>] | mesa hub --project <项目目录> [--port 3300] [--dist <workbench dist>] | mesa admin iam <get|validate|set|migrate> --project <目录> [--file <json|->] | mesa admin credential set --project <目录> --password <口令> [--username <用户名>] [--dsn <连接串>] | mesa check --project <目录> [--fix] | mesa validate <file|dir|--presets> [--kind spec|page|menu|datasource|model|logic|metric|chart|api] [--json] | mesa test <projectDir> [--json] [--report] | mesa backup --project <目录> [--out <路径>] [--dsn <连接串>] | mesa restore --project <目录> --from <文件> [--force] [--dsn <连接串>] | mesa env create <name> --project <目录> | mesa env list --project <目录> | mesa env promote <env> --project <目录> | mesa work <start|list|show|attention> --project <目录> [--json] | mesa cockpit --project <目录> [--port 5190] [--dist <目录>] [--api-only] | mesa change <list|show|verify|apply|rollback> --project <目录> --id <cs-...> [--target uat|prod] | mesa release <show|note> --project <目录> [--version <v>] | mesa pack <validate|verify|recipes> … [--json] | mesa api <check|openapi|apply|clients|call> … [--project <目录>] | mesa resource <list|describe <id>> --project <目录> [--json] | mesa model <get|apply|migrate> --project <目录> [--file <json>] [--json] | mesa metric apply --project <目录> --file <metrics.json|-> [--dry] [--json] | mesa chart apply --project <目录> --file <charts.json|-> [--dry] [--json] | mesa license <install <包>|verify [文件]|show [文件]|status|uninstall> [--public-key <base64>] [--public-key-file <文件>] [--now <RFC3339>] [--force] [--json] | mesa contract [--json] | mesa menu replace --project <目录> --file <json|-> [--dry] [--json] | mesa connector <list|show|validate> --project <目录> [--json] | mesa datasource upsert --project <目录> --file <json|-> [--dry] [--json] | mesa spec <apply --file <json|-> [--dry] | list | get <id>> --project <目录> [--json] | mesa requirement submit --project <目录> --file <json|-> [--force] [--json] | mesa catalog [--json] | mesa gap <list|report> --project <目录> [--out <file>] [--json] | mesa gap add [--file <json|->] [--title ..] [--problem ..] [--proposal ..] [--priority P0..P3] [--frequency 1..5] [--source <路径>] [--impact a,b] [--json] | mesa gap init [--app <id>] [--rotate] [--json] | mesa gap submit <id|--file <信封>> [--dry-run] [--yes] [--relay <url>] [--json] | mesa gap status <id> [--sync] [--json] | mesa gap export <id> [--out <file>] [--markdown] | mesa gap verify <file> [--json] | mesa gap flush [--yes] [--relay <url>] [--json] | mesa logic apply --project <目录> --kind rules|machines|commands|integrations --file <json|-> [--dry] [--json] | mesa memory <list [--query <text>] [--semantic] | search --query <自然语言> | reindex | append --scope project|user|task --key <k> --value <json|-> | export --out <file>> --project <目录> [--json] | mesa extension（指路 MESA Pro 的 mesa-extension；基础版不含插件机制） | mesa proposal submit --project <目录> --file <changeset.json|-> [--json] | mesa build --project <目录> --dist <workbench dist> [--out <目录>] [--server <url>] [--json] | mesa package [--project <目录>] [--out <目录>] [--json] | mesa mcp（指路 MESA Pro 的 mesa-mcp；基础包不含 MCP 本体） | mesa help";

/**
 * 程序化入口：Pro 发行版在**同一进程**里组合 base 运行时（不再 spawn）。
 *
 * 把 argv 装回 `process.argv` 后再分派——serve/hub 的实现按仓库既有约定直接读
 * `process.argv`（--project/--dist），不改它们；`slice(2)` 语义与 bin 入口一致。
 * 返回退出码；版本/帮助等分支仍按 CLI 语义直接 `process.exit`（单次进程，不吞状态）。
 */
export async function runCli(argv: string[]): Promise<number> {
  process.argv = [process.argv[0] ?? "node", process.argv[1] ?? "modu", ...argv];
  process.exitCode = undefined;
  const command = argv[0] ?? "serve";


// help 进 server 载体（L54）：安装态 `modu help` / `modu --help` 此前落到「未知命令」，
// 与 cli-surface.md §2.2 的 ✅ 不符。退出 0，用法与未知命令共用 USAGE。
if (command === "version" || command === "--version" || command === "-v") {
  const { cliVersion } = await import("./version.ts");
  const version = cliVersion();
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: true, name: "mesa", version }, null, 2));
  else console.log(`mesa ${version}`);
  process.exit(0);
}

if (command === "help" || command === "--help" || command === "-h") {
  console.log(USAGE);
  process.exit(0);
}

if (command === "new" || command === "create") {
  // 安装态也要能「从零起一个应用」：此前只有仓库脚本 scripts/project-new.mjs。
  const { runNew } = await import("./newCli.ts");
  process.exitCode = await runNew(process.argv.slice(3));
} else if (command === "serve") {
  // --project（L54）：单应用运行，等价 MODU_PROJECT_DIR。此前只认 env，文档/习惯里的
  // `modu serve --project <目录>` 会被静默忽略，服务照样起、/health 却报「没有任何应用」，
  // 是个「看起来起来了其实是空壳」的陷阱。显式解析；给了旗标却没值就快速失败。
  const projectIndex = process.argv.indexOf("--project");
  if (projectIndex >= 0) {
    const projectDir = process.argv[projectIndex + 1];
    if (!projectDir || projectDir.startsWith("--")) {
      console.error("✗ --project 需要一个项目目录（目录内需有 .modu/project.json）");
      process.exit(1);
    }
    process.env.MODU_PROJECT_DIR = path.resolve(projectDir);
  }
  // --dist：形态 A（serve 自托管 workbench dist，页面 + API 单端口）。
  // main.ts 顶层读 env，动态 import 前设置即生效；未设置 = 纯 API 模式（向后兼容）。
  const distIndex = process.argv.indexOf("--dist");
  const dist = distIndex >= 0 && process.argv[distIndex + 1] ? process.argv[distIndex + 1] : "";
  if (dist) process.env.MODU_SERVE_DIST = path.resolve(dist);
  // 告诉 main.ts「由入口调用，别自启动」：esbuild 单文件 bundle 里所有模块共享入口的
  // import.meta.main（=true），光靠它会把 serve 起两次。
  process.env.MODU_SERVE_IN_PROCESS = "1";
  const { startServer } = await import("./main.ts");
  try {
    await startServer();
  } catch (error) {
    console.error("[modu-server] 启动失败：", error instanceof Error ? error.message : error);
    process.exit(1);
  }
} else if (command === "hub") {
  // 零配置兜底：没有显式 --server / MODU_HUB_SERVER 时，探测本机 serve 并**校验项目身份**
  // （/health 的 projectId 必须等于本案 project.json 的 id），匹配才当 --server 用。
  // 只探测、不猜端口——猜错会代理到另一个项目（详见 hubProbe.ts 的头注释）。
  const { autoDetectHubServer } = await import("./hubProbe.ts");
  await autoDetectHubServer(process.argv);
  const { startHub } = await import("./hub.ts");
  startHub();
} else if (command === "check") {
  const { runCheck } = await import("./check.ts");
  process.exitCode = await runCheck(process.argv.slice(3));
} else if (command === "validate") {
  // L53：PageSpec 校验收敛到 server 载体（仓库态 cli.ts 与安装态二进制同一份实现），
  // dispatcher（scripts/modu.mjs）只转发。目标按 cwd 解析（安装态没有仓库根）。
  const { runSpecValidate } = await import("./specValidateCli.ts");
  process.exitCode = await runSpecValidate(process.argv.slice(3));
} else if (command === "test") {
  // L53：DSL 测试进 server 载体——应用侧研发闭环在安装态成立（跑测试不再回仓库）。
  const { runDslTestCli } = await import("./dslTestCli.ts");
  process.exitCode = await runDslTestCli(process.argv.slice(3));
} else if (command === "license") {
  const { runLicense } = await import("./licenseCli.ts");
  process.exitCode = await runLicense(process.argv.slice(3));
} else if (command === "contract") {
  const { runContract } = await import("./contractCli.ts");
  process.exitCode = await runContract(process.argv.slice(3));
} else if (command === "menu") {
  const { runMenu } = await import("./projectConfigCli.ts");
  process.exitCode = await runMenu(process.argv.slice(3));
} else if (command === "connector") {
  const { runConnector } = await import("./connectorCli.ts");
  process.exitCode = await runConnector(process.argv.slice(3));
} else if (command === "datasource") {
  const { runDatasource } = await import("./projectConfigCli.ts");
  process.exitCode = await runDatasource(process.argv.slice(3));
} else if (command === "spec") {
  const { runSpec } = await import("./specApplyCli.ts");
  process.exitCode = await runSpec(process.argv.slice(3));
} else if (command === "requirement") {
  const { runRequirement } = await import("./requirementCli.ts");
  process.exitCode = await runRequirement(process.argv.slice(3));
} else if (command === "catalog") {
  const { runCatalog } = await import("./catalogCli.ts");
  process.exitCode = await runCatalog(process.argv.slice(3));
} else if (command === "gap") {
  const { runGap } = await import("./gapCli.ts");
  process.exitCode = await runGap(process.argv.slice(3));
} else if (command === "logic") {
  const { runLogic } = await import("./logicCli.ts");
  process.exitCode = await runLogic(process.argv.slice(3));
} else if (command === "proposal") {
  const { runProposal } = await import("./proposalCli.ts");
  process.exitCode = await runProposal(process.argv.slice(3));
} else if (command === "build") {
  const { runBuild } = await import("./buildCli.ts");
  process.exitCode = await runBuild(process.argv.slice(3));
} else if (command === "package") {
  const { runPackage } = await import("./packageCli.ts");
  process.exitCode = await runPackage(process.argv.slice(3));
} else if (command === "generate" || command === "eval") {
  // 研发动词只走仓库态 dispatcher（scripts/modu.mjs）：它们要完整 catalog + zod，
  // R6a 纪律不允许服务端二进制背前端物料表（verify:logic 的 CORE_SERVER_SAFE）。
  console.error(`\`modu ${command}\` 是仓库态研发动词：用 \`npm run modu -- ${command} ...\`（或 node scripts/modu.mjs ${command} ...）`);
  process.exitCode = 2;
} else if (command === "work") {
  const { runWorkCli } = await import("./workCli.ts");
  process.exitCode = await runWorkCli(process.argv.slice(3));
} else if (command === "admin") {
  const { runAdmin } = await import("./admin.ts");
  process.exitCode = await runAdmin(process.argv.slice(3));
} else if (command === "backup") {
  const { runBackup } = await import("./backupCli.ts");
  process.exitCode = await runBackup(process.argv.slice(3));
} else if (command === "restore") {
  const { runRestore } = await import("./backupCli.ts");
  process.exitCode = await runRestore(process.argv.slice(3));
} else if (command === "env") {
  const { runEnv } = await import("./envCli.ts");
  process.exitCode = await runEnv(process.argv.slice(3));
} else if (command === "cockpit") {
  const { runCockpit } = await import("./cockpitCli.ts");
  process.exitCode = await runCockpit(process.argv.slice(3));
} else if (command === "release") {
  const { runRelease } = await import("./releaseCli.ts");
  process.exitCode = await runRelease(process.argv.slice(3));
} else if (command === "pack") {
  // 数据包动词进安装态（任务卡 O 第 1 步）：与仓库态 scripts/modu-pack.mjs 同一实现
  const { runPack } = await import("./packCli.ts");
  process.exitCode = await runPack(process.argv.slice(3));
} else if (command === "change") {
  const { runChange } = await import("./changeCli.ts");
  process.exitCode = await runChange(process.argv.slice(3));
} else if (command === "api") {
  // 对外接口的离线工具面：check / openapi / clients / client create / call
  const { runApi } = await import("./apiCli.ts");
  process.exitCode = await runApi(process.argv.slice(3));
} else if (command === "metric") {
  // 指标语义层单一写者：apply（校验/跨文件对账 → 备份 → 原子写）
  const { runMetric } = await import("./analyticsCli.ts");
  process.exitCode = await runMetric(process.argv.slice(3));
} else if (command === "chart") {
  // 图表 IR 单一写者：apply（引用当前指标对账 → 备份 → 原子写）
  const { runChart } = await import("./analyticsCli.ts");
  process.exitCode = await runChart(process.argv.slice(3));
} else if (command === "resource") {
  const { runResource } = await import("./resourceCli.ts");
  process.exitCode = await runResource(process.argv.slice(3));
} else if (command === "model") {
    // 业务模型的设计面与建表面：get / apply（写 models.json）/ migrate（迁移成真表）
    const { runModel } = await import("./modelCli.ts");
    process.exitCode = await runModel(process.argv.slice(3));
  } else if (command === "memory") {
    // Harness 记忆载体（B4）：rt 段追加式日志——list/append/export（审计 + 单一写者）
    const { runMemory } = await import("./memoryCli.ts");
    process.exitCode = await runMemory(process.argv.slice(3));
  } else if (command === "extension") {
    // 插件机制全量在 MESA Pro（edition-split.md S11）：基础包只指路，不回死胡同
    const json = process.argv.includes("--json");
    const message = "本发行版不含插件机制（Pro 发行版提供）：mesa extension 在 MESA Pro（mesa-extension）";
    if (json) console.log(JSON.stringify({ ok: false, error: { code: "PLUGIN_UNSUPPORTED_IN_EDITION", message } }, null, 2));
    else {
      console.error(`✗ ${message}`);
      console.error("安装 MESA Pro 后使用其扩展生命周期命令，或设置 MODU_EXTENSION_HOST 指向 Pro 宿主模块。");
    }
    process.exitCode = 3;
  } else if (command === "mcp") {
  // MCP 已迁 MESA Pro（open-core-split.md）：基础包只指路；
  // 这里特判指路，不回死胡同「未知命令」（L25）。
  console.error("mesa 基础包不含 MCP 本体：MCP 在 MESA Pro（mesa-mcp，stdio JSON-RPC）。");
  console.error('安装 MESA Pro 后把 mesa-mcp 放进 PATH，或设置 MESA_MCP_BIN / MESA_MODU_BIN / MODU_BIN 指向 mesa-mcp。');
  process.exit(1);
} else {
  console.error(`未知命令：${command}`);
  console.error(USAGE);
  process.exit(1);
}
  return process.exitCode ?? 0;
}
