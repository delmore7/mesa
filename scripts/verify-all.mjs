#!/usr/bin/env node
/**
 * verify:all —— **收集式**跑完整部门禁（替代原来那条 50 段 `&&` 的长串）。
 *
 *   npm run verify:all                跑全部（默认：一个失败不影响后面继续跑）
 *   npm run verify:all -- --only a,b  只跑指定的几个（逗号分隔，用短名即可，如 dsl,logic）
 *   npm run verify:all -- --fail-fast 第一个失败即停（排查时用，比全量快）
 *   npm run verify:all -- --quiet     不在终端刷每个门禁的输出，只在末尾汇总（失败段仍打印尾部）
 *   npm run verify:all -- --json      机器可读汇总
 *
 * 为什么改成收集式（原 L5 欠账）：
 *   旧的 `verify:iam && verify:logic && …` 第一条红灯就截断，后面 40+ 条根本不跑。
 *   于是「我跑过 verify:all」这句话的含金量取决于失败发生在第几条——越靠前的门禁越能掩盖
 *   后面的回归，一次修完 A 才发现 B 也红了，来回多轮。收集式把这件事变成一次跑完、
 *   一次拿到全部失败清单。
 *
 * 两个刻意的设计：
 *   1. 每个门禁的输出同时 tee 到 `.modu/verify-logs/<name>.log`。终端可以很长，
 *      但失败时要能回头翻那一段——只靠滚动缓冲是找不回来的。
 *   2. **清单自检**：package.json 里所有 `verify:*` 必须出现在 SEQ 或 EXCLUDED 里，
 *      否则本脚本判红。新增门禁默认会被要求进 verify:all，而不是悄悄只存在于 package.json 里。
 *      （这就是「门禁不进 verify:all 等于不存在」这条纪律的机器形态。）
 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const scripts = pkg.scripts ?? {};

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
/** 同时接受 `--only=dsl,logic` 与 `--only dsl,logic` 两种写法（后者是 `npm run` 传参的常见形态） */
const valueOf = (name) => {
  const inline = argv.find((item) => item.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const at = argv.indexOf(name);
  const next = at >= 0 ? argv[at + 1] : undefined;
  return next && !next.startsWith("--") ? next : undefined;
};

/*
 * 顺序不是随意的，来自旧 verify:all 的既有次序：快而纯静态的在前（几十秒内就能拿到
 * 大部分结论），起进程 / 起浏览器 / 建库的在后。改这个数组请保持这个性质。
 */
const SEQ = [
  "verify:iam",
  "verify:logic",
  "verify:scope",
  "verify:runtime",
  "verify:workflow-native",
  "verify:analytics",
  "verify:drill",
  "verify:harness",
  "verify:embed",
  "verify:agg",
  "verify:binding",
  "verify:authoring",
  "verify:admin",
  "verify:check",
  "verify:peers",
  "verify:dsl",
  "verify:layout",
  "verify:credential",
  "verify:attach-s3",
  "verify:attach-preview",
  "verify:attach-preview-browser",
  "verify:ai",
  "verify:workspace",
  "verify:system",
  "verify:system-diff",
  "verify:dsn",
  "verify:migrate-pg",
  "verify:backup-pg",
  "verify:env",
  "verify:iam-api",
  "verify:iam-db",
  "verify:iam-migrate",
  "verify:system-skeleton",
  "verify:changeset",
  "verify:model",
  "verify:seeds",
  "verify:programmability",
  "verify:shell",
  "verify:theme",
  "verify:hub",
  "verify:apps",
  "verify:docker",
  "verify:platform",
  "verify:server",
  "verify:surfaces",
  "verify:system:browser",
  "verify:provider",
  "verify:multi-app",
  "verify:storage-single",
  "verify:positioning",
  "verify:docs",
  "verify:secrets",
  "verify:contracts",
  "verify:contract-cli",
  "verify:gaps",
  "verify:zcr",
  "verify:pack",
  "verify:bindings",
  "verify:gap-cli",
  "verify:proposal-worker",
  "verify:scaffold",
  "verify:deprecations",
  "verify:edition",
  "verify:editions",
  "verify:metrics",
  "verify:clean-room",
  "verify:trace",
  "verify:backup",
  "verify:perf",
  "verify:apps-reload",
  "verify:logs",
  "verify:instance-lock",
  "verify:ratelimit",
  "verify:observability",
  "verify:release",
  "verify:package",
  "verify:audit-sink",
  "verify:runtime-host",
];

/*
 * 刻意不进 verify:all 的门禁，每条都要写清**为什么**。
 * 判据是「本机默认条件下跑它会不会给出假绿或假红」：会 → 不进。
 */
const EXCLUDED = {
  "verify:memory-pg": "需 MODU_PG_DSN（docker `npm run dev:pg`）起真 PG；无 DSN 时自跳过；按需跑（改 memoryCli / rtSchema / pg_trgm 时必跑）",
  "verify:api": "起真 serve 进程（纯后端 mode:api + /docs + API Key 鉴权），占端口；按需跑（改 apiV1/apiCli/api.json 时必跑）",
  "verify:clean-room:server": "起真 serve 进程（登录/项目库），慢且占端口；按需跑",
  "verify:upgrade-drill": "三轮 serve 重启（升级/回滚/数据保留），慢；按需跑",
  "verify:license-strict": "起真 serve 验 Ed25519 license/严格拒启；慢；按需跑",
  "verify:offline": "依赖 dist/bin 与 tar，起真二进制服务；按需跑",
  "verify:binary-swap": "同平台二进制替换三轮重启；慢；按需跑",
  "verify:binding-runtime": "起真 serve 验已安装 binding 与二进制匹配；慢；按需跑",
  "verify:page-browser": "起 serve+hub+Playwright 浏览器登录/页面；慢；按需跑",
  "verify:chart-browser": "需要 workbench 构建产物 + chromium；起 serve+hub 验证指标图/浏览器联动；慢；按需跑",
  "verify:drill-browser": "需要 workbench 构建产物 + chromium；验证下钻 DSL 的点击/路径/URL/历史恢复；慢；按需跑",
  "verify:release-manifest": "依赖 dist/npm 产物与生成清单；按需跑",
  "verify:release-signature": "依赖 dist 清单 + 临时 Ed25519 密钥；按需跑",
  "verify:position-derive": "算法住 trend 项目 .modu/scripts/holdings-rebuild.js（L171 迁移，铁律 5/10）；本机无 ~/workspace/trend 时会假红 → 按需跑（MODU_TREND_DIR 指认 trend 项目）",
  "verify:workflow": "双进程回路（PGlite socket + engine api + modu serve）且需先 workflow:install；慢、占端口；按需跑（改 vendored 引擎/绑定链时必跑；零网络层由 workflow:test 常跑）",
  "verify:formal": "TLC 需要 Java；缺 Java 时整段 SKIP，混进全量会让「全绿」含水分（要跑就 MODU_TLC_OPTIONAL=1 显式降级）",
  "verify:pg": "需要 MODU_PG_DSN 指向真 PG；本机未配时整组 SKIP，全 SKIP 的绿是假绿",
  "verify:native": "需要先 cargo 构建 packages/native 产物",
  "verify:binary": "需要三平台单文件二进制产物（bun 交叉编译 + 外网）",
  "verify:datastat:browser": "需要 build:server + 真 chromium，按需重跑（AGENTS §八 已声明）",
  "verify:gate-params": "需要 serve 在跑",
  "verify:fetch-auth": "需要 serve 在跑",
  "verify:fetch-loop": "需要 serve 在跑（--paid 才真付费）",
  "verify:trend-browser": "需要 trend 项目的 hub+serve",
  "verify:trend-discipline": "需要 trend 项目的 hub+serve",
  "verify:trend-tooltips": "需要 trend 项目的 hub+serve",
  "verify:trade-flow": "需要 trend 项目的 serve",
  "verify:npm": "要三平台 bun compile（外网 CDN）+ 四包 npm pack（百 MB 级 tarball）+ 干净目录 npm install，分钟级。发布前与改发布字段后必跑（AGENTS npm 发布章程 §2）",
  "verify:edition-build": "版次机制冻结（2026-11-18，L145）：缺省 enterprise，永不构建社区版——两版自包含构建成本高且日常不产 dist-community；改 seam/常量/版次机制时手动跑（AGENTS §七 版次构建纪律）",
};

// ---------------------------------------------------------------- 清单自检
const declared = new Set([...SEQ, ...Object.keys(EXCLUDED)]);
const allVerify = Object.keys(scripts).filter((name) => name.startsWith("verify:") && name !== "verify:all");
const ghosts = [...declared].filter((name) => !allVerify.includes(name));
const orphans = allVerify.filter((name) => !declared.has(name));
const duplicate = SEQ.filter((name, index) => SEQ.indexOf(name) !== index);

const MANIFEST_PROBLEMS = [
  ...ghosts.map((name) => `${name}：清单里有、package.json 里没有（登记腐烂）`),
  ...orphans.map((name) => `${name}：package.json 里有、既不在 SEQ 也不在 EXCLUDED（新增门禁必须二选一）`),
  ...duplicate.map((name) => `${name}：SEQ 里重复出现`),
];

// ---------------------------------------------------------------- 选要跑的
let queue = SEQ;
const only = valueOf("--only");
if (only) {
  const wanted = only.split(",").map((item) => item.trim()).filter(Boolean);
  const unknown = wanted.filter((short) => !SEQ.some((full) => full === short || full === `verify:${short}`));
  if (unknown.length > 0) {
    console.error(`--only 里有不认识的门禁：${unknown.join(", ")}（用短名如 dsl,logic，或全名 verify:dsl）`);
    process.exit(1);
  }
  queue = SEQ.filter((full) => wanted.some((short) => full === short || full === `verify:${short}`));
}

const LOG_DIR = path.join(root, ".modu", "verify-logs");
if (!flag("--quiet")) {
  // 只在非 quiet 时清理旧日志：quiet 模式要留着让用户回看
  if (existsSync(LOG_DIR)) rmSync(LOG_DIR, { recursive: true, force: true });
}
mkdirSync(LOG_DIR, { recursive: true });

const TAIL_LINES = 40;
function tailOf(file) {
  try {
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    return lines.slice(-TAIL_LINES);
  } catch {
    return [];
  }
}

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

const status = (name, text, color = C.green) => {
  if (flag("--quiet")) return;
  process.stdout.write(`${color("●")} ${C.bold(name)} ${C.dim(`· ${text}`)}\n`);
};

function runOne(name) {
  return new Promise((resolve) => {
    const slug = name.replace(/^verify:/, "").replace(/[:/]/g, "-");
    const logPath = path.join(LOG_DIR, `${slug}.log`);
    const log = createWriteStream(logPath);
    const started = Date.now();
    const child = spawn("npm", ["run", name], { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const relay = (chunk) => {
      log.write(chunk);
      // quiet 模式：失败段的尾部会单独打印，这里就不实时刷了
      if (!flag("--quiet")) process.stdout.write(chunk);
    };
    child.stdout.on("data", relay);
    child.stderr.on("data", relay);
    child.on("close", (code) => {
      log.end();
      resolve({ name, code: code ?? 1, ms: Date.now() - started, logPath });
    });
    child.on("error", (error) => {
      log.end();
      resolve({ name, code: 1, ms: Date.now() - started, logPath, error: String(error) });
    });
  });
}

// ---------------------------------------------------------------- 主流程
const results = [];
const startedAt = Date.now();
const manifestBad = MANIFEST_PROBLEMS.length > 0;

if (manifestBad && !flag("--json")) {
  console.log(C.red("✗ 门禁清单与 package.json 不一致（先修清单，再跑全量）："));
  for (const line of MANIFEST_PROBLEMS) console.log(`    - ${line}`);
  console.log("");
}

if (!flag("--json")) {
  console.log(C.bold(`verify:all（收集式）· ${queue.length} 道门禁${flag("--fail-fast") ? " · 遇错即停" : ""}`));
  console.log(C.dim(`日志：${path.relative(root, LOG_DIR)}/<门禁名>.log\n`));
}

for (const name of queue) {
  if (!flag("--json")) status(name, "开始");
  const result = await runOne(name);
  results.push(result);
  if (!flag("--json")) {
    if (result.code === 0) {
      status(name, `✓ ${(result.ms / 1000).toFixed(1)}s`);
    } else {
      status(name, `✗ 退出码 ${result.code} · ${(result.ms / 1000).toFixed(1)}s`, C.red);
    }
  }
  if (result.code !== 0 && flag("--fail-fast")) break;
}

const failed = results.filter((item) => item.code !== 0);
const skippedHead = queue.length < SEQ.length ? SEQ.filter((name) => !queue.includes(name)) : [];
const totalMs = Date.now() - startedAt;

if (flag("--json")) {
  console.log(
    JSON.stringify(
      {
        manifest: { ok: !manifestBad, problems: MANIFEST_PROBLEMS },
        total: results.length,
        passed: results.length - failed.length,
        failed: failed.map((item) => ({ name: item.name, code: item.code, log: path.relative(root, item.logPath) })),
        skipped: skippedHead,
        durationMs: totalMs,
        results: results.map((item) => ({ name: item.name, code: item.code, ms: item.ms })),
      },
      null,
      2,
    ),
  );
  process.exitCode = manifestBad || failed.length > 0 ? 1 : 0;
} else {
  console.log("");
  console.log(C.bold("── 汇总 ──"));
  for (const item of results) {
    const mark = item.code === 0 ? C.green("✓") : C.red("✗");
    console.log(`  ${mark} ${item.name.padEnd(26)} ${(item.ms / 1000).toFixed(1)}s`);
  }
  if (skippedHead.length > 0) {
    console.log(C.dim(`  · 本次未跑 ${skippedHead.length} 道（--only 过滤；完整清单见 --json 的 skipped）`));
  }
  console.log("");
  if (failed.length === 0 && !manifestBad) {
    console.log(C.green(`✓ ${results.length} 道门禁全部通过（${(totalMs / 1000).toFixed(1)}s）`));
  } else {
    if (failed.length > 0) {
      console.log(C.red(`✗ ${failed.length} / ${results.length} 道门禁失败（共 ${(totalMs / 1000).toFixed(1)}s）`));
      console.log("");
      for (const item of failed) {
        console.log(C.red(`  ── ${item.name}（退出码 ${item.code}）──────────────`));
        for (const line of tailOf(item.logPath)) console.log(`  ${line}`);
        console.log(C.dim(`  完整输出：${path.relative(root, item.logPath)}`));
        console.log("");
      }
      console.log(C.yellow("  注意：其余门禁都已跑完——上面的失败清单是完整的，不用逐个重跑。"));
    }
    if (manifestBad) console.log(C.red(`✗ 另有 ${MANIFEST_PROBLEMS.length} 处清单不一致`));
  }
  process.exitCode = manifestBad || failed.length > 0 ? 1 : 0;
}
