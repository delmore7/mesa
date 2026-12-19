#!/usr/bin/env node
/**
 * 平台自省门禁：定位能力矩阵 ↔ 代码/门禁/工具 证据。
 *
 *   node scripts/verify-positioning.mjs [--json]
 *
 * 为什么需要：门禁覆盖 ≠ 定位覆盖。`verify:*` 只证明「已写的契约没退化」，
 * 不回答「全局定位还缺什么」。本脚本把 `platform/capabilities.json` 当作**主张清单**，
 * 逐条核对证据是否真实存在，并反向列出「有门禁但没有能力主张」的盲区。
 *
 * **符号锚点**（2026-11-05 升级）：`evidence.files` 支持 `路径#锚点` 写法，锚点是该文件里
 * 必须真实存在的一个标识符或字面量子串（含 `/` 或空格按子串查，否则按整词查）。
 * 为什么必须有：此前只 `existsSync`，而**文件存在不等于主张为真**——
 * 「DSN 模式 outbox 用 for update skip locked 认领」可以指向一个真实文件，同时整个仓库里
 * 找不到那句 SQL；文档与 JSON 双源一致也拦不住（两边一起旧）。锚点把主张钉回代码，
 * 改名/删除实现会在门禁里红，而不是等到用户在生产上撞见。
 *
 * 纪律：每条 `status: implemented | partial` 且列了文件证据的主张，**至少一条证据带锚点**
 * （缺锚点即失败）。没锚点的证据条目仍然校验文件存在性。
 *
 * 失败语义：主张=已实现/部分实现，但证据缺失、指向不存在的文件/门禁/工具，
 * 或锚点在文件里找不到 → 退出码 1（漂移）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const matrixPath = path.join(root, "platform", "capabilities.json");
const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
// MCP 工具的单一事实源 = 服务实现文件的 TOOLS 表（cli-surface.md §14 拆分后，
// 启动壳 modu-mcp.mjs 只剩 loadCore 注入，工具表在 modu-mcp-service.mjs）
// MCP 实现已迁 mesa-pro；base 没有工具表时跳过 tools 证据（文件/门禁证据仍校验）。
const mcpSource = []
  .map((file) => path.join(root, file))
  .filter((file) => existsSync(file))
  .map((file) => readFileSync(file, "utf8"))
  .join("");

/**
 * 铁律编号上界与标题：**从 AGENTS.md 现读**，不硬编码。
 * 硬编码会让「新增第 11 条铁律」变成一次静默的漏检——正是本门禁要防的那种事。
 */
const agentsSource = readFileSync(path.join(root, "AGENTS.md"), "utf8");
const IRON_RULES = [...agentsSource.matchAll(/^### 铁律 (\d+) · (.+)$/gm)].map((match) => ({
  n: Number(match[1]),
  title: match[2].trim(),
}));
const MAX_RULE = Math.max(0, ...IRON_RULES.map((rule) => rule.n));

/**
 * 拆一条文件证据：`packages/core/src/iam/model.ts#DATA_SCOPES` → {file, anchor}。
 * 锚点缺省时 anchor 为 null（只查存在性）。
 */
function splitEvidence(entry) {
  const hash = entry.indexOf("#");
  if (hash < 0) return { file: entry, anchor: null };
  return { file: entry.slice(0, hash), anchor: entry.slice(hash + 1) || null };
}

/** 锚点查找：含 `/` 或空格的按字面子串，其余按整词（标识符）匹配。 */
function anchorFound(text, anchor) {
  if (/[/\s]/.test(anchor)) return text.includes(anchor);
  const escaped = anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`).test(text);
}

const fileCache = new Map();
function readEvidenceFile(relative) {
  if (!fileCache.has(relative)) {
    const absolute = path.join(root, relative);
    // 证据允许写目录（如 scripts/mcp-admin/）：目录只查存在性，不查锚点。
    const isFile = existsSync(absolute) && statSync(absolute).isFile();
    fileCache.set(relative, isFile ? readFileSync(absolute, "utf8") : null);
  }
  return fileCache.get(relative);
}

const STATUS = new Set(["implemented", "partial", "missing"]);
const PHASE = new Set(["done", "P0", "P1", "P2"]);
const problems = [];
const warnings = [];
const seen = new Set();

for (const cap of matrix.capabilities) {
  if (!cap.id || seen.has(cap.id)) problems.push(`id 缺失或重复：${cap.id}`);
  seen.add(cap.id);
  if (!STATUS.has(cap.status)) problems.push(`${cap.id}: status 非法 ${cap.status}`);
  if (!PHASE.has(cap.phase)) problems.push(`${cap.id}: phase 非法 ${cap.phase}`);
  if (cap.status === "missing" && (!cap.gap || cap.gap === "无")) problems.push(`${cap.id}: missing 必须写 gap`);
  // 铁律映射（第三侧）：每条主张可声明它兜着哪几条铁律（AGENTS.md §三）。
  // 缺失不报错（不是每条主张都对应铁律），但写了就必须是合法编号数组——
  // 一个拼错的编号会让「这条铁律有人兜着」变成假象。
  const ruleList = cap.rules ?? [];
  if (!Array.isArray(ruleList)) problems.push(`${cap.id}: rules 必须是数组`);
  for (const rule of ruleList) {
    if (!Number.isInteger(rule) || rule < 1 || rule > MAX_RULE) problems.push(`${cap.id}: rules 含非法铁律编号 ${rule}`);
  }
  const evidence = cap.evidence ?? {};
  const fileList = evidence.files ?? [];
  const gateList = evidence.gates ?? [];
  const toolList = evidence.tools ?? [];
  if (cap.status !== "missing" && fileList.length + gateList.length + toolList.length === 0) {
    problems.push(`${cap.id}: 已实现/部分实现但没有证据`);
  }
  const entries = fileList.map(splitEvidence);
  for (const { file, anchor } of entries) {
    if (!existsSync(path.join(root, file))) {
      problems.push(`${cap.id}: 证据文件不存在 ${file}`);
      continue;
    }
    if (!anchor) continue;
    const text = readEvidenceFile(file);
    if (text === null || !anchorFound(text, anchor)) {
      problems.push(`${cap.id}: 证据锚点在文件里找不到 ${file}#${anchor}（主张说的是这份实现，但代码里没有这个标识符——要么改名了，要么主张是假的）`);
    }
  }
  // 带文件证据的「已实现/部分实现」主张必须有锚点，否则等于回到「只看文件存在」。
  if (cap.status !== "missing" && entries.length > 0 && !entries.some((entry) => entry.anchor)) {
    problems.push(`${cap.id}: 文件证据没有符号锚点（写成「路径#标识符」，钉住主张对应的实现）`);
  }
  for (const gate of gateList) {
    if (!(gate in pkg.scripts)) problems.push(`${cap.id}: 门禁不存在 ${gate}`);
  }
  for (const tool of toolList) {
    if (mcpSource && !mcpSource.includes(`name: "${tool}"`)) problems.push(`${cap.id}: MCP 工具不存在 ${tool}`);
  }
}

// 反向：有 verify:* 门禁但没有任何能力主张引用 → 可能是「测了很多、说不清定位」
const claimedGates = new Set(matrix.capabilities.flatMap((cap) => cap.evidence?.gates ?? []));
const META_GATES = new Set(["verify:all"]);
const unclaimed = Object.keys(pkg.scripts).filter((name) => name.startsWith("verify:") && !META_GATES.has(name) && !claimedGates.has(name));

/*
 * 第三项反向检查：**门禁没进 verify:all 就等于平时不跑**。
 *
 * `verify:all` 是「改完必须跑」的入口（AGENTS.md §七）。一条门禁不在里面，
 * 它只会在有人手动想起来时跑一次——那和没有差不多。
 * 但把「需要 Java / 浏览器产物 / Rust 工具链 / 跨平台构建」的门禁塞进去，
 * 会让 verify:all 在普通机器上常年红着——那更糟（红灯久了就没人看了）。
 *
 * 因此这里只要求：**每条不在 verify:all 里的门禁，必须在 EXEMPT 里写明原因**。
 * 新增一条门禁忘了并进去 → 这里报出来；豁免原因过时（门禁其实已零依赖）→ 人会被提示去合并。
 */
const EXEMPT = new Map([
  ["verify:formal", "需要 Java（TLC 模型检查）；可用 MODU_TLC_OPTIONAL=1 显式降级"],
  // 工作流引擎内化（L184）：双进程回路（PGlite socket + engine api + modu serve）+ 需先 workflow:install；
  // 慢且占端口 → 按需跑（改 vendored 引擎/绑定链时必跑）；零网络层由 workflow:test 常跑。
  ["verify:workflow", "双进程回路（PGlite socket + engine api + modu serve）且需先 workflow:install；慢、占端口；按需跑"],
  // 版次机制冻结（2026-11-18，L145/L146）：缺省 enterprise、永不构建社区版；两版自包含构建
  // 成本高且日常不产 dist-community。改 seam/常量/版次机制时手动跑（AGENTS §七 版次构建纪律）。
  ["verify:edition-build", "版次机制冻结（2026-11-18）：缺省 enterprise、永不构建社区版；改 seam/常量时手动跑"],
  ["verify:datastat:browser", "需要 workbench 构建产物 + 真实 chromium（夹具自备临时项目与 loopback 假上游，不依赖外部服务）"],
  ["verify:chart-browser", "需要 workbench 构建产物 + chromium；起 serve+hub 验证指标图/浏览器联动；慢；按需跑"],
  ["verify:drill-browser", "需要 workbench 构建产物 + chromium；验证下钻 DSL 的点击/路径/URL/历史恢复；慢；按需跑"],
  ["verify:api", "起真 serve 进程（纯后端 mode:api + /docs + API Key 鉴权 + 外部幂等键），占端口；改 apiV1/apiCli/api.json 时必跑"],
  ["verify:native", "需要 Rust 工具链（cargo/napi-rs）先 build:native"],
  ["verify:binary", "需要 bun 先 build:binary（跨平台产物在对应平台构建）"],
  // DSN 模式（真 PG）事务与备份门禁：断言要连真 PG 实例（业务表回滚 / outbox 触发器回滚 /
  // 池预算），PGlite 模拟不了；有 MODU_PG_DSN 的环境手动跑 `npm run verify:pg`
  ["verify:pg", "需要 MODU_PG_DSN 真 PG 实例（事务回滚/池预算断言，PGlite 模拟不了）"],
  // B4.1 记忆检索 / L296 一库多应用：pg_trgm GIN 计划与 v13/v14 投影断言只能在真 PG 上验
  ["verify:memory-pg", "需要 MODU_PG_DSN 真 PG 实例（pg_trgm/GIN 与 v13/v14 索引/投影断言，PGlite 模拟不了）"],
  // 下面几条是**项目级**门禁（trend 项目专属），不是平台能力主张的证据：
  // 它们的前置是「外部 trend 项目 serve 跑在 :5190」——并进 verify:all 会让普通机器常年红。
  ["verify:gate-params", "需要外部 trend 项目 serve 在跑（地址 TREND_SERVER_URL 指认，缺省 :5190——5190 也可能被 cockpit 占用；只发 HTTP，闸门参数从项目库读）"],
  ["verify:fetch-auth", "需要外部 trend 项目 serve 在跑（TREND_SERVER_URL 指认，缺省 :5190；取数授权链路按项目配置判定）"],
  ["verify:fetch-loop", "需要外部 trend 项目 serve 在跑（TREND_SERVER_URL 指认，缺省 :5190；取数闭环：授权单→付费快照→台账）"],
  ["verify:trend-browser", "需要 trend 项目 serve + hub + 真实 chromium（TREND_SERVER_URL / TREND_HUB_URL 指认，缺省 :5190 / :3305；页面渲染断言）"],
  ["verify:trend-discipline", "需要外部 trend 项目 serve 在跑（TREND_SERVER_URL 指认，缺省 :5190；以 纪律.md 为 oracle 对拍库内 macro_day/verdict/holding_detail）"],
  ["verify:trend-tooltips", "需要 trend 项目目录 .modu/specs（静态检查；--browser 模式另需 chromium）"],
  ["verify:trade-flow", "需要外部 trend 项目 serve 在跑（TREND_SERVER_URL 指认，缺省 :5190；交易流水→持仓结转走 HTTP 命令+数据读）"],
  // L171 迁移后算法住 trend 项目 .modu/scripts/holdings-rebuild.js（铁律 5/10）：
  // 本机无 ~/workspace/trend 会假红 → 与其余 trend 门禁同一豁免口径，MODU_TREND_DIR 按需跑
  ["verify:position-derive", "算法住 trend 项目（MODU_TREND_DIR 指认，缺省 ~/workspace/trend；加载插件导出的 carry 对拍，零网络）"],
  ["verify:clean-room:server", "起真 serve 进程（登录/项目库），慢且占端口；按需跑"],
  ["verify:upgrade-drill", "三轮 serve 重启（升级/回滚/数据保留），慢；按需跑"],
  ["verify:license-strict", "起真 serve 验 Ed25519 license/严格拒启；慢；按需跑"],
  ["verify:offline", "依赖 dist/bin 与 tar，起真二进制服务；按需跑"],
  ["verify:binary-swap", "同平台二进制替换三轮重启；慢；按需跑"],
  ["verify:binding-runtime", "起真 serve 验已安装 binding 与二进制匹配；慢；按需跑"],
  ["verify:page-browser", "起 serve+hub+Playwright 浏览器登录/页面；慢；按需跑"],
  ["verify:release-manifest", "依赖 dist/npm 产物与生成清单；按需跑"],
  ["verify:release-signature", "依赖 dist 清单 + 临时 Ed25519 密钥；按需跑"],
  ["verify:npm", "要三平台 bun compile（外网 CDN）+ 四包 npm pack + 干净目录 npm install（分钟级）；发布前与改发布字段后必跑"],
]);
/*
 * 「哪些门禁进了 verify:all」的判定要认两种形态：
 *   ① 旧的 `npm run a && npm run b` 长串（在 package.json 里就能读完）；
 *   ② 现在的收集式脚本 `node scripts/verify-all.mjs`（清单在脚本的 SEQ 数组里）。
 * 只从 SEQ 里抽字面量、不扫全文件：脚本里还有一份 EXCLUDED（刻意不进全量的门禁），
 * 把它一起收进来会让「豁免原因已过时」这条断言失去意义（豁免的门禁自证在 verify:all 里）。
 */
function gatesInVerifyAll() {
  const names = new Set([...(pkg.scripts["verify:all"] ?? "").matchAll(/npm run (verify:[a-z0-9:-]+)/g)].map((m) => m[1]));
  const collector = path.join(root, "scripts", "verify-all.mjs");
  if (existsSync(collector)) {
    const source = readFileSync(collector, "utf8");
    const start = source.indexOf("const SEQ = [");
    const end = start >= 0 ? source.indexOf("];", start) : -1;
    if (end > start) {
      for (const match of source.slice(start, end).matchAll(/"(verify:[a-z0-9:-]+)"/g)) names.add(match[1]);
    }
  }
  return names;
}
const verifyAllBody = pkg.scripts["verify:all"] ?? "";
const inVerifyAll = gatesInVerifyAll();
const notInAll = Object.keys(pkg.scripts).filter(
  (name) => name.startsWith("verify:") && name !== "verify:all" && !inVerifyAll.has(name),
);
const unaccountedGates = notInAll.filter((name) => !EXEMPT.has(name));
const staleExemptions = [...EXEMPT.keys()].filter((name) => inVerifyAll.has(name) || !(name in pkg.scripts));

/*
 * 反向 C（第三侧）：**每条铁律都必须有能力主张兜着**。
 *
 * 为什么需要：`verify:positioning` 前两项回答「主张说的话有没有证据」「门禁有没有被主张认领」。
 * 但 AGENTS.md §三 的十条铁律是**仓库的最高约束**——若某条铁律没有任何主张/门禁对应，
 * 它只是一句口号：违反了也没人发现。这正是原始缺口（「门禁很多，没人回答定位还缺什么」）
 * 的上一层形态：**不是「门禁没被主张覆盖」，而是「纲领没被门禁覆盖」**。
 *
 * 判定：铁律出现在至少一条主张的 `rules` 里即算有人兜着；
 * 兜着它的主张还必须是 implemented/partial（missing 的主张不构成兜底——那正是缺口本身）。
 */
const ruleCoverage = IRON_RULES.map((rule) => {
  const owners = matrix.capabilities.filter((cap) => (cap.rules ?? []).includes(rule.n));
  const effective = owners.filter((cap) => cap.status !== "missing");
  return { rule: rule.n, title: rule.title, owners: owners.map((cap) => cap.id), effective: effective.length };
});
for (const entry of ruleCoverage) {
  if (entry.owners.length === 0) problems.push(`铁律 ${entry.rule}「${entry.title}」没有任何能力主张兜着（违反了也不会被发现）`);
  else if (entry.effective === 0) problems.push(`铁律 ${entry.rule}「${entry.title}」只被 missing 主张引用，等于无人兜底`);
}
const unknownRuleOwners = matrix.capabilities.filter((cap) => (cap.rules ?? []).some((rule) => !IRON_RULES.some((item) => item.n === rule)));
for (const cap of unknownRuleOwners) problems.push(`${cap.id}: rules 引用了不存在的铁律编号（AGENTS.md 里没有）`);

const byStatus = { implemented: 0, partial: 0, missing: 0 };
const byArea = new Map();
for (const cap of matrix.capabilities) {
  byStatus[cap.status] += 1;
  const area = cap.area ?? "未分类";
  const entry = byArea.get(area) ?? { implemented: 0, partial: 0, missing: 0, total: 0 };
  entry[cap.status] += 1;
  entry.total += 1;
  byArea.set(area, entry);
}

for (const name of unaccountedGates) problems.push(`门禁不在 verify:all 里，也没有豁免原因：${name}（要么并进去，要么登记原因）`);
for (const name of staleExemptions) problems.push(`豁免原因已过时：${name}（已在 verify:all 或已不存在）`);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({
    summary: { total: matrix.capabilities.length, byStatus },
    areas: [...byArea],
    problems,
    warnings: {
      unclaimedGates: unclaimed,
      gatesNotInVerifyAll: notInAll.map((name) => ({ name, why: EXEMPT.get(name) })),
    },
    ironRules: ruleCoverage,
  }, null, 2));
  process.exit(problems.length === 0 ? 0 : 1);
}

console.log(`platform/capabilities.json（${matrix.updatedAt}）：${matrix.capabilities.length} 条能力主张`);
for (const [area, entry] of byArea) {
  const bar = `✅${entry.implemented} 🟡${entry.partial} ❌${entry.missing}`;
  console.log(`  ${area.padEnd(18)} ${bar}`);
}
console.log(`合计：✅ ${byStatus.implemented} · 🟡 ${byStatus.partial} · ❌ ${byStatus.missing}`);
console.log(`铁律覆盖：${ruleCoverage.filter((entry) => entry.effective > 0).length}/${IRON_RULES.length} 条有主张兜底`);
if (unclaimed.length > 0) console.log(`\n⚠ 有门禁但没有能力主张（${unclaimed.length}）：${unclaimed.join("、")}`);
if (notInAll.length > 0) {
  console.log(`\n豁免出 verify:all 的门禁（${notInAll.length}，均有外部依赖）：`);
  for (const name of notInAll) console.log(`  - ${name}：${EXEMPT.get(name) ?? "（缺豁免原因）"}`);
}
if (problems.length > 0) {
  console.log(`\n✗ 漂移 ${problems.length} 处：`);
  for (const problem of problems) console.log(`  - ${problem}`);
  process.exit(1);
}
console.log("\n✓ 定位矩阵与证据一致（无漂移）");
