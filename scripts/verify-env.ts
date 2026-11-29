#!/usr/bin/env node
/**
 * 派生环境（UAT）的契约测试（N 卡 R1.6）。
 *
 *   node --no-warnings scripts/verify-env.ts
 *
 * 为什么值得单独一道门禁：`modu env create` 的失败模式全是**看起来成功**：
 *   ① 把 `.modu/.data/` 一起复制 → 两个环境共用一份库，UAT 的试验数据进了生产，
 *      而且因为「目录是分开的」，人会更放心地以为隔离了；
 *   ② 不改 appId → `MODU_PG_DSN_TEMPLATE` 展开出同一个库名，隔离只剩目录；
 *   ③ 目标目录非空也照写 → 半成品环境出现在 `env list` 里，看起来能用；
 *   ④ 把 `.backup` / `audit` / `proposals` 带过去 → UAT 的审计里混进生产的记录。
 * 这四条没有一条会报错。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const { createEnv, listEnvs, readEnvRegistry } = await import(`${root}modu-server/src/envs.ts`);

// 本门禁在进程内验证插件宿主（Pro 等价授权）：基础版发行不含插件机制
process.env.MODU_ENTITLEMENT_TIER = "pro";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-env-"));
let seq = 0;

/** 造一个像真项目的目录：配置文件齐全 + 运行时状态齐全 */
function makeProject(id: string): string {
  const dir = path.join(tmp, `proj-${id}-${seq++}`);
  const modu = path.join(dir, ".modu");
  mkdirSync(path.join(modu, "specs"), { recursive: true });
  mkdirSync(path.join(modu, "logic"), { recursive: true });
  mkdirSync(path.join(modu, "seeds"), { recursive: true });
  mkdirSync(path.join(modu, "tests", "external"), { recursive: true });
  mkdirSync(path.join(modu, "scripts"), { recursive: true });
  mkdirSync(path.join(modu, "extensions", "generic"), { recursive: true });
  // 旧布局：故意建一个，用来钉住「不复制，且要说清是因为迁移」而不是静默跳过
  mkdirSync(path.join(modu, "pages"), { recursive: true });
  mkdirSync(path.join(modu, ".data", "system"), { recursive: true });
  mkdirSync(path.join(modu, ".data", "app"), { recursive: true });
  mkdirSync(path.join(modu, ".backup"), { recursive: true });
  mkdirSync(path.join(modu, "audit"), { recursive: true });
  mkdirSync(path.join(modu, "proposals"), { recursive: true });
  mkdirSync(path.join(modu, ".snapshots"), { recursive: true });
  mkdirSync(path.join(modu, "other-tool"), { recursive: true });

  writeFileSync(path.join(modu, "project.json"), `${JSON.stringify({ id, name: id, auth: "org" }, null, 2)}\n`);
  writeFileSync(path.join(modu, "menus.json"), "[]\n");
  writeFileSync(path.join(modu, "system.json"), '{"version":1}\n');
  writeFileSync(path.join(modu, "models.json"), "[]\n");
  writeFileSync(path.join(modu, "specs", "home.json"), '{"id":"home"}\n');
  writeFileSync(path.join(modu, "logic", "functions.json"), '{"a":"b"}\n');
  writeFileSync(path.join(modu, "seeds", "instrument.json"), '[{"symbol":"600000"}]\n');
  writeFileSync(path.join(modu, "scripts", "probe.js"), 'export const surface = "server";\nexport default async () => ({});\n');
  writeFileSync(path.join(modu, "extensions", "generic", "demo.json"), '{"version":1,"id":"generic.demo","enabled":true,"plugins":["probe"]}\n');
  writeFileSync(
    path.join(modu, "tests", "external", "orders.rule.r1.0.test.json"),
    '{"target":{"kind":"rule","id":"r1"},"cases":[]}\n',
  );
  writeFileSync(path.join(modu, "pages", "legacy.json"), '{"id":"legacy"}\n');
  // 运行时状态：这些"存在过的事实"绝不能跟着环境走
  writeFileSync(path.join(modu, ".data", "system", "PG_VERSION"), "17\n");
  writeFileSync(path.join(modu, ".data", "app", "PG_VERSION"), "17\n");
  writeFileSync(path.join(modu, ".backup", "old.modubak"), "x");
  writeFileSync(path.join(modu, "audit", "mcp.jsonl"), "{}\n");
  writeFileSync(path.join(modu, "proposals", "cs-1.json"), "{}\n");
  writeFileSync(path.join(modu, "scheduler.lock"), "pid");
  writeFileSync(path.join(modu, ".serve.log"), "log");
  writeFileSync(path.join(modu, "other-tool", "keep.txt"), "keep");
  return dir;
}

console.log("派生环境（R1.6）");

// ---- 1. 正常派生 ----
const source = makeProject("trend");
{
  const result = createEnv({ projectDir: source, name: "uat" });
  check("创建成功", result.ok, result.problems);
  check("目标目录是源目录的兄弟目录", result.envDir === `${source}-uat`, result.envDir);
  check("appId = <id>-<env>", result.appId === "trend-uat", result.appId);

  // ① 最要命的一条：库不能跟着走
  check("不复制 .data（库独立）", !existsSync(path.join(result.envDir!, ".modu", ".data")));
  check("不复制 .backup", !existsSync(path.join(result.envDir!, ".modu", ".backup")));
  check("不复制 audit", !existsSync(path.join(result.envDir!, ".modu", "audit")));
  check("不复制 proposals", !existsSync(path.join(result.envDir!, ".modu", "proposals")));
  check("不复制 .snapshots", !existsSync(path.join(result.envDir!, ".modu", ".snapshots")));
  check("不复制 scheduler.lock（否则两个实例争同一把锁）", !existsSync(path.join(result.envDir!, ".modu", "scheduler.lock")));
  check("不复制未登记的目录（other-tool）", !existsSync(path.join(result.envDir!, ".modu", "other-tool")));

  // ② 配置必须齐全，否则 UAT 跑起来是另一个应用
  check("复制 project.json", existsSync(path.join(result.envDir!, ".modu", "project.json")));
  check("复制 menus.json", existsSync(path.join(result.envDir!, ".modu", "menus.json")));
  check("复制 specs/", existsSync(path.join(result.envDir!, ".modu", "specs", "home.json")));
  check("复制 logic/", existsSync(path.join(result.envDir!, ".modu", "logic", "functions.json")));
  check("复制 seeds/", existsSync(path.join(result.envDir!, ".modu", "seeds", "instrument.json")));
  // 插件脚本与启用清单一同进环境：漏拷的失败模式是「UAT 里插件全没了」——
  // 命令跑起来 PLUGIN_NOT_FOUND（或 legacy 下少加载），比报错更难查。
  check("复制 scripts/（项目插件随环境走）", existsSync(path.join(result.envDir!, ".modu", "scripts", "probe.js")));
  check("复制 extensions/（启用清单随环境走）", existsSync(path.join(result.envDir!, ".modu", "extensions", "generic", "demo.json")));
  /*
   * 测试工件跟着环境走：发布检查的「规则用例」与驾驶舱的「规则与测试结果」都读它。
   * 漏复制的后果不是报错，而是 UAT 上用例数恒为 0、发布检查恒红——那 UAT 就白建了。
   */
  check(
    "复制 tests/（测试工件是声明，UAT 上发布检查要能读到用例）",
    existsSync(path.join(result.envDir!, ".modu", "tests", "external", "orders.rule.r1.0.test.json")),
  );
  check("不复制旧布局 pages/（页面现在读 specs/）", !existsSync(path.join(result.envDir!, ".modu", "pages")));
  check(
    "旧布局的跳过原因说清是「迁移」而不是「不是配置」",
    result.skipped.some((item) => item.startsWith("pages/") && item.includes(".modu/specs")),
    result.skipped,
  );
  check("specs 内容逐字节一致", readFileSync(path.join(result.envDir!, ".modu", "specs", "home.json"), "utf8") === '{"id":"home"}\n');

  // ③ appId 必须改（否则模板 DSN 展开出同一个库）
  const envManifest = JSON.parse(readFileSync(path.join(result.envDir!, ".modu", "project.json"), "utf8"));
  check("环境里 project.json 的 id 已改为 <id>-<env>", envManifest.id === "trend-uat", envManifest.id);
  check("源项目的 project.json 未被改动", JSON.parse(readFileSync(path.join(source, ".modu", "project.json"), "utf8")).id === "trend");
  check("环境名写进 name 便于人认（不是必须，但不该还原成源名）", typeof envManifest.name === "string" && envManifest.name !== "trend", envManifest.name);

  // ④ 登记表
  const { registry, problems } = readEnvRegistry(source);
  check("登记表无解析问题", problems.length === 0, problems);
  check("登记表有一条", registry.envs.length === 1 && registry.envs[0]?.name === "uat", registry.envs);
  check("登记表不复制进环境（避免派生环境里有一份指向自己的清单）", !existsSync(path.join(result.envDir!, ".modu", "envs.json")));
}

// ---- 2. 拒绝的四种情形 ----
{
  const dup = createEnv({ projectDir: source, name: "uat" });
  check("同名环境已登记 → 拒绝（静默覆盖会让 promote 认错目录）", !dup.ok && dup.problems.join(" ").includes("已登记"), dup.problems);

  const sameDir = createEnv({ projectDir: source, name: "uat2", targetDir: source });
  check("目标目录 = 源目录 → 拒绝（共享配置与 scheduler.lock）", !sameDir.ok && sameDir.problems.join(" ").includes("另一个目录"), sameDir.problems);

  const badName = createEnv({ projectDir: source, name: "UAT" });
  check("大写环境名 → 拒绝（会进 appId 与库名）", !badName.ok, badName.problems);
  const badName2 = createEnv({ projectDir: source, name: "uat env" });
  check("环境名带空格 → 拒绝", !badName2.ok, badName2.problems);

  const notProject = createEnv({ projectDir: path.join(tmp, "nope"), name: "uat" });
  check("不是项目目录 → 拒绝", !notProject.ok, notProject.problems);

  const occupied = path.join(tmp, "occupied");
  mkdirSync(occupied, { recursive: true });
  writeFileSync(path.join(occupied, "something.txt"), "x");
  const collision = createEnv({ projectDir: source, name: "prod", targetDir: occupied });
  check("目标目录非空且无 --force → 拒绝（不留半成品环境）", !collision.ok && collision.problems.join(" ").includes("已存在且非空"), collision.problems);
  check("拒绝时没有写入任何文件", !existsSync(path.join(occupied, ".modu")));

  const forced = createEnv({ projectDir: source, name: "prod", targetDir: occupied, force: true });
  check("--force 时覆盖同名配置文件", forced.ok, forced.problems);
  check("--force 不删目标目录里的其他内容", existsSync(path.join(occupied, "something.txt")));
}

// ---- 3. dry-run 不落盘 ----
{
  const drySource = makeProject("shop");
  const dry = createEnv({ projectDir: drySource, name: "uat", dryRun: true });
  check("dry-run 报告将被复制的项", dry.ok && dry.copied.includes("project.json") && dry.copied.includes("specs/"), dry.copied);
  check("dry-run 报告被跳过的运行时状态", dry.skipped.includes(".data") && dry.skipped.includes("audit"), dry.skipped);
  check("dry-run 没有真的建目录", !existsSync(`${drySource}-uat`));
  const { registry } = readEnvRegistry(drySource);
  check("dry-run 没有写登记表", registry.envs.length === 0);
}

// ---- 4. list：能看出目录丢了、库名从模板派生、口令不外泄 ----
{
  const listSource = makeProject("alpha");
  createEnv({ projectDir: listSource, name: "uat" });
  createEnv({ projectDir: listSource, name: "staging" });

  const template = { MODU_PG_DSN_TEMPLATE: "postgres://u:s3cret@db:5432/modu_{app}" };
  const { entries } = listEnvs(listSource, template);
  check("列出两个环境", entries.length === 2, entries.map((entry) => entry.name));
  check("存在性为 true", entries.every((entry) => entry.exists));
  check("库名按 appId 派生", entries.find((entry) => entry.name === "uat")?.database === "modu_alpha-uat", entries.map((entry) => entry.database));
  check("list 输出不含口令", JSON.stringify(entries).includes("s3cret") === false);

  // 目录被手工删掉 → 标 missing，而不是从列表里消失（消失会让人以为没建过）
  const gone = entries.find((entry) => entry.name === "staging")!;
  rmSync(gone.dir, { recursive: true, force: true });
  const after = listEnvs(listSource, template).entries;
  check("目录丢失 → exists=false（条目仍在）", after.length === 2 && after.find((entry) => entry.name === "staging")?.exists === false);

  const noTemplate = listEnvs(listSource, {}).entries;
  check("没配 DSN 模板 → database 为 undefined（走 PGlite 自有 dataDir）", noTemplate.every((entry) => entry.database === undefined));
}

// ---- 5. 两个环境不能展开到同一个库（这条回退了 R1 就白做） ----
{
  const twoSource = makeProject("beta");
  const a = createEnv({ projectDir: twoSource, name: "uat" });
  const b = createEnv({ projectDir: twoSource, name: "staging" });
  check("两个环境的 appId 不同", a.appId !== b.appId, [a.appId, b.appId]);
  const template = "postgres://h/modu_{app}";
  const dbA = template.split("{app}").join(a.appId!);
  const dbB = template.split("{app}").join(b.appId!);
  check("两个环境展开出不同库名", dbA !== dbB, [dbA, dbB]);
}

// ---- 6. modu check 的 envs.json 分节：跨目录引用要查 ----
{
  const { envsSection } = await import(`${root}modu-server/src/checkSystem.ts`);

  check("没有 envs.json → 该分节不出现", envsSection(makeProject("nocfg")) === undefined);

  const checkSource = makeProject("gamma");
  createEnv({ projectDir: checkSource, name: "uat" });
  const clean = envsSection(checkSource);
  check("刚建好的环境：零 error 零 warning", clean !== undefined && clean.errors.length === 0 && clean.warnings.length === 0, clean);

  // ① 目录被删
  const goneSource = makeProject("delta");
  const goneEnv = createEnv({ projectDir: goneSource, name: "uat" });
  rmSync(goneEnv.envDir!, { recursive: true, force: true });
  const goneSection = envsSection(goneSource);
  check("环境目录被删 → warning 指出目录不存在", goneSection!.warnings.some((w) => w.includes("目录不存在")), goneSection?.warnings);
  check("目录被删不是 error（可以通过重建修复）", goneSection!.errors.length === 0);

  // ② 环境里 id 被改回父项目 → 致命：模板 DSN 展开同一个库
  const cloneSource = makeProject("epsilon");
  const cloneEnv = createEnv({ projectDir: cloneSource, name: "uat" });
  writeFileSync(
    path.join(cloneEnv.envDir!, ".modu", "project.json"),
    `${JSON.stringify({ id: "epsilon", name: "epsilon" })}\n`,
  );
  const cloneSection = envsSection(cloneSource);
  check(
    "环境 id 与父项目相同 → error（会展开出同一个库，数据串）",
    cloneSection!.errors.some((e) => e.includes("同一个库")),
    cloneSection?.errors,
  );

  // ③ 登记的 appId 与目录里不一致 → warning
  const mismatchSource = makeProject("zeta");
  const mismatchEnv = createEnv({ projectDir: mismatchSource, name: "uat" });
  writeFileSync(
    path.join(mismatchEnv.envDir!, ".modu", "project.json"),
    `${JSON.stringify({ id: "zeta-renamed", name: "zeta-renamed" })}\n`,
  );
  const mismatchSection = envsSection(mismatchSource);
  check("appId 不一致 → warning（env list 的库名会是假的）", mismatchSection!.warnings.some((w) => w.includes("appId")), mismatchSection?.warnings);
}

rmSync(tmp, { recursive: true, force: true });

console.log(`\n派生环境：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
assert.ok(true);
