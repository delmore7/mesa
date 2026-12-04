#!/usr/bin/env node
/**
 * 文档-代码一致性门禁（docs/README.md §4「状态标记与数字纪律」的自动化形态）。
 *
 *   node scripts/verify-docs.mjs            # 报告 + 非零退出码
 *   node scripts/verify-docs.mjs --json     # 机器可读（CI）
 *
 * 为什么需要：`verify:positioning` 只核对「主张 ↔ 代码证据」（JSON 自洽），
 * 完全不看**人读的那份矩阵**。于是 capabilities.json 改了、platform-capability-matrix.md
 * 没跟，两边说的缺口数不一样，而所有门禁照样全绿——自省机制自己失明。
 * 同理，退役门禁（verify:editor / verify:coverage / verify:browser…）在文档里被到处引用，
 * 抄命令的人必然撞墙；文档索引声称「新增文档必须先登记」，没有任何东西守着。
 *
 * 断言（按 D 编号）：
 *   D1 矩阵双源一致：platform-capability-matrix.md 表格行 ↔ platform/capabilities.json
 *      （claim 集合、状态 ✅🟡❌、排期 phase 三者必须一一对应）
 *   D2 无退役门禁：① `npm run verify:<不存在>` 一律失败（可执行命令零容忍）；
 *      ② 散文提及必须存在于 package.json，或在 platform/retired-gates.json 登记为已退役（含替代者/日期）
 *   D3 相对链接可达：markdown 相对链接目标必须存在（外链 / 锚点除外）
 *   D4 索引登记：docs/**\/*.md 必须登记在 docs/README.md；
 *      docs/requirements/*.md 还必须登记在 docs/requirements/README.md
 *   D5 数字纪律（§6.3）：纲领/入口/操作手册**不写死现存门禁的断言条数**（要么不写、
 *      要么带「截至」）；需求文档里的验收表不查——那是当时的交付记录，改成
 *      「以脚本输出为准」反而销毁证据。D5b 用五种写法自证规则不是空转。
 *   D6 命令入口对拍：文档里的 `npm run modu -- <sub>` 必须被 scripts/modu.mjs 接住
 *      （本表或 SERVER_COMMANDS 转发），`cli.ts <sub>` 必须是服务端 CLI 认识的子命令（分派在 run.ts）
 *   D7 常量对拍：文档里 `WRITABLE_DATA_SOURCE_KINDS = {…}` 的 kind 集合必须等于代码；
 *      文档里「✅N / 🟡M / ❌K」状态计数必须等于 capabilities.json 实况
 *   D7c 门禁条数对拍：文档里「N 条 verify:*（M 条进 verify:all，K 条按需重跑）」必须等于
 *      package.json 的 verify:* 实况与 scripts/verify-all.mjs 的 SEQ / EXCLUDED，且 N = M + K
 *   D8 案例运行文档链路：每个 examples/<name> 目录必须被平台文档点名（否则新案例不可发现），
 *      平台文档里写到的 examples/<name> 必须真实存在（裸路径不在 D3 的链接语法范围内）
 *   D9 已确认不存在的能力（如 `DataTable` 表尾合计）不得只写「改为…」：每次提到必须当场否定，
 *      否则规划的话会被任务卡、验收、交付一层层抄下去，每个环节都以为「该做且已排期」
 *   D10 交付证据进 git：`.modu/proposals/{changes,gaps,requirements}` 与 `workitems/` 不被
 *      `.gitignore` 排除；`.applied/` 与 `audit/` 必须排除（proposalStore 的「提案本体随项目走」
 *      与缺口台账的「平台可汇总」都押在 git 上；`modu backup` 只备库，不备提案）
 *
 * 退役登记纪律：platform/retired-gates.json 每条写 `gate` + `replacedBy` + `retiredAt` + `reason`。
 * 它是**平台事实**（这个门禁没了、由谁接替），不是逐文件豁免；且「已登记退役却仍存在于
 * package.json」判失败——防止登记表自己腐烂成第二份真相。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsonMode = process.argv.includes("--json");

const problems = [];
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  if (!ok) problems.push({ name, detail });
}

const read = (rel) => readFileSync(path.join(root, rel), "utf8");

// ---------------------------------------------------------------- 收集 md 文件
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".modu", "target", ".trae", ".zcode"]);
const mdFiles = [];
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name));
    } else if (entry.name.endsWith(".md")) {
      mdFiles.push(path.relative(root, path.join(dir, entry.name)));
    }
  }
}
walk(path.join(root, "docs"));
for (const top of ["AGENTS.md", "README.md"]) {
  if (existsSync(path.join(root, top))) mdFiles.push(top);
}
for (const entry of readdirSync(path.join(root, "platform"), { withFileTypes: true })) {
  if (entry.isDirectory() && entry.name !== "tasks") walk(path.join(root, "platform", entry.name));
}

const pkg = JSON.parse(read("package.json"));
const scripts = new Set(Object.keys(pkg.scripts));

// ---------------------------------------------------------------- D1 矩阵双源一致
const MATRIX_MD = "docs/requirements/platform-capability-matrix.md";
const MATRIX_JSON = "platform/capabilities.json";
const STATUS_SYMBOL = { "✅": "implemented", "🟡": "partial", "❌": "missing" };

function parseMatrixRows(mdText) {
  const rows = [];
  let inMatrix = false;
  for (const line of mdText.split("\n")) {
    if (/^##\s+1\.\s*矩阵/.test(line)) {
      inMatrix = true;
      continue;
    }
    if (inMatrix && /^##\s+/.test(line)) break;
    if (!inMatrix || !line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    // | claim | status | evidence | gap | phase | → ["", claim, status, ...]
    if (cells.length < 7) continue;
    const claim = cells[1];
    if (!claim || claim === "能力" || claim.startsWith("---") || claim.startsWith("**")) continue;
    rows.push({ claim, status: cells[2], phase: cells[5] });
  }
  return rows;
}

const matrixRows = parseMatrixRows(read(MATRIX_MD));
const matrixJson = JSON.parse(read(MATRIX_JSON));
const capsByClaim = new Map(matrixJson.capabilities.map((cap) => [cap.claim, cap]));

const d1 = [];
for (const row of matrixRows) {
  const cap = capsByClaim.get(row.claim);
  if (!cap) {
    d1.push(`${MATRIX_MD} 有主张但 JSON 没有：「${row.claim}」`);
    continue;
  }
  const expected = STATUS_SYMBOL[row.status];
  if (!expected) d1.push(`${row.claim}：状态标记非法「${row.status}」`);
  else if (expected !== cap.status) d1.push(`${row.claim}：文档标 ${row.status}(${expected})、JSON 是 ${cap.status}`);
  if (row.phase !== cap.phase) d1.push(`${row.claim}：文档排期 ${row.phase}、JSON 是 ${cap.phase}`);
  capsByClaim.delete(row.claim);
}
for (const cap of capsByClaim.values()) d1.push(`JSON 有主张但矩阵没有：${cap.id}「${cap.claim}」`);
check(`D1 矩阵双源一致（${matrixRows.length} 行 ↔ ${matrixJson.capabilities.length} 条）`, d1.length === 0, d1);

// ---------------------------------------------------------------- D2 退役门禁
// 两层判定，刻意不设「按文件逐条豁免」：
//   D2a **可执行命令**（`npm run verify:X`）必须真实存在 —— 抄下来就撞墙的东西零容忍，无例外；
//   D2b 散文提及必须是现存门禁，或在 platform/retired-gates.json 里登记过「已退役 + 替代者」。
// 为什么用全局退役登记而不是 40 条按文件例外：退役是**平台事实**（这个门禁被删了、
// 由谁接替），写一次即可；按文件例外会跟着文档数量膨胀，最终变成第二份真相。
const RETIRED_PATH = "platform/retired-gates.json";
const retired = existsSync(path.join(root, RETIRED_PATH))
  ? new Map((JSON.parse(read(RETIRED_PATH)).retired ?? []).map((item) => [item.gate, item]))
  : new Map();

const GATE_TOKEN = /verify:[A-Za-z0-9:_-]+/g;
const d2 = [];
const mentionsOfRetired = new Map();
for (const file of mdFiles) {
  const lines = read(file).split("\n");
  lines.forEach((line, index) => {
    for (const match of line.matchAll(GATE_TOKEN)) {
      const gate = match[0].replace(/[:*,.、）)]+$/, "");
      if (scripts.has(gate)) continue;
      if (line.includes(`npm run ${gate}`)) {
        d2.push(`${file}:${index + 1} 可执行命令指向不存在的门禁：npm run ${gate}`);
        continue;
      }
      const entry = retired.get(gate);
      if (!entry) {
        d2.push(`${file}:${index + 1} 提及不存在的门禁 ${gate}（若确已退役，登记 ${RETIRED_PATH}）`);
        continue;
      }
      mentionsOfRetired.set(gate, [...(mentionsOfRetired.get(gate) ?? []), file]);
    }
  });
}
// 退役登记自我防腐：已登记为退役的门禁不得又出现在 package.json
for (const [gate, entry] of retired) {
  if (scripts.has(gate)) d2.push(`${RETIRED_PATH} 说 ${gate} 已退役，但 package.json 里还有它`);
  if (!entry.replacedBy) d2.push(`${RETIRED_PATH} 的 ${gate} 缺 replacedBy（退役门禁必须说明由谁接替）`);
  if (!entry.retiredAt) d2.push(`${RETIRED_PATH} 的 ${gate} 缺 retiredAt`);
}
check(
  `D2 无退役门禁引用（${mdFiles.length} 份 md；退役登记 ${retired.size} 条，涉及 ${new Set([...mentionsOfRetired.values()].flat()).size} 份文档）`,
  d2.length === 0,
  d2,
);

// ---------------------------------------------------------------- D3 相对链接可达
const d3 = [];
for (const file of mdFiles) {
  const lines = read(file).split("\n");
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = match[1];
      if (/^(https?:|mailto:|tel:|#)/.test(target)) continue;
      const clean = target.split("#")[0];
      if (!clean) continue;
      const abs = path.resolve(path.dirname(path.join(root, file)), clean);
      if (!existsSync(abs)) d3.push(`${file}:${index + 1} → ${target}`);
    }
  });
}
check(`D3 相对链接可达`, d3.length === 0, d3);

// ---------------------------------------------------------------- D4 索引登记
const docsIndex = read("docs/README.md");
const reqIndex = read("docs/requirements/README.md");
const d4 = [];
for (const file of mdFiles) {
  if (file === "docs/README.md") continue;
  if (file.startsWith("docs/")) {
    const rel = path.relative("docs", file).split(path.sep).join("/");
    if (!docsIndex.includes(`](${rel})`)) d4.push(`${file} 未登记在 docs/README.md`);
  }
  if (file.startsWith("docs/requirements/") && file !== "docs/requirements/README.md") {
    const name = path.basename(file);
    if (!reqIndex.includes(`](${name})`)) d4.push(`${file} 未登记在 docs/requirements/README.md`);
  }
}
check(`D4 索引登记（docs 内 ${mdFiles.filter((f) => f.startsWith("docs/")).length} 份）`, d4.length === 0, d4);

// ---------------------------------------------------------------- D5 数字纪律（§6.3 的自动化形态）
// 现象：同一门禁在三份文档里写三个数（verify:mcp 一份记 74、一份记 83、脚本实际输出 81）。
// 不是洁癖——「跑过 verify:mcp」因此失去可比性，而补断言的人不知道该改哪份。
// 口径分两层，故意只查第一层：
//   纲领/入口/操作手册（下表）写的是**现在的口径**，数字必须跟着脚本输出走（要么不写、要么带「截至」）；
//   docs/requirements/** 的验收表写的是**当时的交付记录**，那是历史事实，改成「以脚本输出为准」
//   反而销毁证据。那一层由 §6.3 的「快照数字注明截至日期」继续作为写作约定。
const D5_FILES = ["AGENTS.md", "README.md", "docs/README.md", "docs/deploy.md", "docs/architecture.md", "docs/handbook.md", "docs/dsl-guide.md"];
const countLines = [];
for (const file of D5_FILES) {
  if (!mdFiles.includes(file)) continue;
  read(file)
    .split("\n")
    .forEach((line, index) => {
      const gates = [...line.matchAll(/verify:[A-Za-z0-9:_-]+/g)].map((m) => m[0]);
      if (!gates.some((g) => scripts.has(g))) return; // 整行都在说退役门禁 → 数字不会漂
      if (/截至|退役|当时口径/.test(line)) return; // 明说是历史的数字不会漂
      const m = line.match(/\d{1,5}\s*项(?:通过|全绿)?/);
      if (m) countLines.push(`${file}:${index + 1} ${m[0]} ← ${line.trim().slice(0, 70)}`);
    });
}
check(
  `D5 纲领与入口文档不写死门禁条数（§6.3；${D5_FILES.length} 份；带「截至」的快照与退役门禁历史记录除外）`,
  countLines.length === 0,
  countLines,
);
// 自我证伪：规则不能只对着空气绿——四种写法各判一次。
const d5Probe = (line) => {
  const gates = [...line.matchAll(/verify:[A-Za-z0-9:_-]+/g)].map((m) => m[0]);
  if (!gates.some((g) => scripts.has(g))) return false;
  if (/截至|退役|当时口径/.test(line)) return false;
  return /\d{1,5}\s*项(?:通过|全绿)?/.test(line);
};
check(
  "D5b 本规则对已知写法判红、对「截至」快照与退役门禁放行（防规则空转）",
  d5Probe("改 `verify:logic`（74 项）") === true &&
    d5Probe("| `npm run verify:model` | 31 项通过 |") === true &&
    d5Probe("`verify:logic` 覆盖，条数以脚本输出为准") === false &&
    d5Probe("`verify:logic`（截至 2026-11-01：83 项）") === false &&
    d5Probe("`verify:editor` 109 项（已随 studio 退役）") === false &&
    d5Probe("`verify:surfaces`（双壳产物互不包含，37 项）") === true,
  [],
);

// ---------------------------------------------------------------- D6 纲领命令入口对拍
// 现象（2026-11-10 自省）：AGENTS.md 的运维命令表写 `npm run modu -- backup / restore / cockpit /
// change / release / env`，而 `npm run modu` 落到 scripts/modu.mjs，它的 commands 表里一个都没有，
// 六组命令全部走「未知命令」退出。备份与回滚拿到假指引，代价比一个错别字大得多。
// 守卫分两半，支持集都从源码现场提取 —— 在这里再抄一份就等于多一份会腐烂的真相：
//   ① 文档里的 `npm run modu -- <sub>` 必须被 scripts/modu.mjs 接住（本表 commands 或 SERVER_COMMANDS 转发）；
//   ② 文档里的 `node modu-server/src/cli.ts <sub>` 必须是 cli.ts 认识的子命令。
// 带方括号的可选写法（`[serve|hub]`）与占位符（`<sub>`）跳过，它们不是在指认具体子命令。
function commandsBlockOf(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) return "";
  const end = src.indexOf("\n};", start);
  return end < 0 ? "" : src.slice(start, end);
}
const orchestratorSrc = read("scripts/modu.mjs");
const orchestratorCommands = new Set(
  [...commandsBlockOf(orchestratorSrc, "const commands = {").matchAll(/^\s{2}"?([a-z][a-z-]*)"?:\s*[A-Za-z]/gm)].map((m) => m[1]),
);
const forwarded = new Set(
  [...(orchestratorSrc.match(/const SERVER_COMMANDS = new Set\(\[([^\]]*)\]\)/) ?? [, ""])[1].matchAll(/"([a-z][a-z-]*)"/g)].map((m) => m[1]),
);
// 2026-12-05：命令分派搬进 run.ts（cli.ts 只剩 argv → runCli 的 bin 转接），两处都扫。
const serverCliCommands = new Set(
  ["modu-server/src/run.ts", "modu-server/src/cli.ts"].flatMap((file) =>
    [...read(file).matchAll(/command === "([a-z][a-z-]*)"/g)].map((m) => m[1]),
  ),
);
const d6 = [];
const TOKEN_ONLY = /^[a-z][a-z-]*$/;
// P1 升级（2026-11-12）：除 `npm run modu -- <sub>` / `cli.ts <sub>` 外，再对拍裸调用
// `modu <sub>`（含 `node scripts/modu.mjs <sub>`）。入口唯一化（cli-surface.md）之后，
// 文档里任何「modu 打头」的调用都必须被 dispatcher 接住，否则抄文档就撞未知命令。
// 范围与豁免：
//   - docs/archive/ 与 platform/tasks/ 是历史快照/任务记录，不回改（回顾性文字，不是操作指引）；
//   - 行内带 🟡/📋/❌ 的跳过 —— 那是「规划中/提案/未实施」的动词（如 cli-surface §2.2 的
//     `modu build 🟡`），对拍它会把计划当欠账；已实现动词的行没有这些标记。
const D6_SKIP_DIRS = ["docs/archive/", "platform/tasks/"];
const PLANNED_MARKER = /🟡|📋|❌/;
for (const file of mdFiles) {
  const skippedDir = D6_SKIP_DIRS.some((prefix) => file.startsWith(prefix));
  read(file)
    .split("\n")
    .forEach((line, index) => {
      const where = `${file}:${index + 1}`;
      for (const match of line.matchAll(/npm run modu --\s+(\S+)/g)) {
        const sub = match[1];
        if (!TOKEN_ONLY.test(sub)) continue;
        if (!orchestratorCommands.has(sub) && !forwarded.has(sub)) {
          d6.push(`${where} npm run modu -- ${sub}（scripts/modu.mjs 与 SERVER_COMMANDS 都不认）`);
        }
      }
      for (const match of line.matchAll(/cli\.ts\s+(\S+)/g)) {
        const sub = match[1];
        if (!TOKEN_ONLY.test(sub)) continue;
        if (!serverCliCommands.has(sub)) {
          d6.push(`${where} modu-server/src/cli.ts ${sub}（cli.ts 不认这个子命令）`);
        }
      }
      if (skippedDir || PLANNED_MARKER.test(line)) return;
      for (const match of line.matchAll(/(?:^|[^a-zA-Z-])modu\s+([a-z][a-z-]*)/g)) {
        const sub = match[1];
        if (!TOKEN_ONLY.test(sub)) continue;
        if (!orchestratorCommands.has(sub) && !forwarded.has(sub)) {
          d6.push(`${where} modu ${sub}（命令面唯一入口不认这个动词；规划中的动词请带 🟡/📋 标记）`);
        }
      }
    });
}
// 自我证伪：两边支持集都非空，且消歧后的动词确实在对应表里（否则上面的正则匹配空了也会「全绿」）。
check(
  `D6 纲领命令入口对拍（编排层 ${orchestratorCommands.size} 个子命令 + 转发 ${forwarded.size} 个 → 服务端 CLI ${serverCliCommands.size} 个）`,
  d6.length === 0 && orchestratorCommands.has("validate") && orchestratorCommands.has("apps") && orchestratorCommands.has("check") && forwarded.has("backup") && serverCliCommands.has("backup"),
  d6,
);

// ---------------------------------------------------------------- D7 常量对拍
// 现象（2026-11-10 自省）：同一件事在三处写成三个值 ——
//   `docs/dsl-guide.md:220` 与 `docs/requirements/page-editor-v2.md:274` 说可写 kind 白名单是
//   `{mock}` / `{mock,pglite}`，而 `packages/core/src/datasources/operations.ts` 实际是
//   `{mock, pglite, proxy}`；README 说能力矩阵 40 条、矩阵 §4 说 ✅43，JSON 里是 44。
// 这类漂移的特点是：**读文档的人不会去翻源码**，照着文档写 spec 就撞墙。
// 所以两处都守，且都从源码/JSON 现场取基准：
//   D7a 文档里凡声明可写 kind 白名单的句子，其 kind 集合必须等于 WRITABLE_DATA_SOURCE_KINDS；
//   D7b 文档里凡写「✅ N / 🟡 M / ❌ K」这种状态计数的，必须等于 capabilities.json 的实况。
const kindsSrc = read("packages/contracts/src/datasource/types.ts");
const allKinds = new Set(
  [...((kindsSrc.match(/export type DataSourceKind =([^;]+);/) ?? [, ""])[1]).matchAll(/"([a-z]+)"/g)].map((m) => m[1]),
);
const writableSource = read("packages/contracts/src/datasource/operations.ts");
const writableMatch = writableSource.match(
  /WRITABLE_DATA_SOURCE_KINDS[^=]*=\s*new Set<DataSourceKind>\(\[([^\]]*)\]\)/,
);
const writableKinds = new Set(
  [...(writableMatch ? writableMatch[1] : "").matchAll(/"([a-z]+)"/g)].map((m) => m[1]),
);
const d7a = [];
const d7b = [];
const statusCount = matrixJson.capabilities.reduce((acc, cap) => {
  acc[cap.status] = (acc[cap.status] ?? 0) + 1;
  return acc;
}, {});
for (const file of mdFiles) {
  read(file)
    .split("\n")
    .forEach((line, index) => {
      const where = `${file}:${index + 1}`;
      // 只认**集合字面量**，不认「提到常量名」的句子：`把 pglite 移出 WRITABLE_DATA_SOURCE_KINDS`
      // 这种回滚说明、`不进 WRITABLE_DATA_SOURCE_KINDS` 这种排除说明都合法，均不含 `= {…}`。
      const literal = line.match(/WRITABLE_DATA_SOURCE_KINDS`?\s*=\s*\{([^}]*)\}/);
      const kindPhrase = !literal && line.match(/白名单\s*kind\s*=\s*(.+)$/);
      if (literal || kindPhrase) {
        const scope = literal ? literal[1] : kindPhrase[1];
        const mentioned = new Set(
          [...scope.matchAll(/[`"]?([a-z]+)[`"]?/g)].map((m) => m[1]).filter((k) => allKinds.has(k)),
        );
        const same =
          mentioned.size === writableKinds.size && [...writableKinds].every((kind) => mentioned.has(kind));
        if (!same) {
          d7a.push(`${where} 写 {${[...mentioned].join(",")}}，代码是 {${[...writableKinds].join(",")}}`);
        }
      }
      // 「当日口径 / 截至」是历史快照，与 D5 同一豁免（但过时数字仍应人工更新）
      if (/当日口径|截至|当时口径/.test(line)) return;
      const statusLine = line.match(/✅\s*(\d+)\s*\/\s*🟡\s*(\d+)\s*\/\s*❌\s*(\d+)/);
      if (statusLine) {
        const [, ok, partial, missing] = statusLine.map(Number);
        const actual = [statusCount.implemented ?? 0, statusCount.partial ?? 0, statusCount.missing ?? 0];
        if (ok !== actual[0] || partial !== actual[1] || missing !== actual[2]) {
          d7b.push(`${where} 写 ✅${ok}/🟡${partial}/❌${missing}，JSON 是 ✅${actual[0]}/🟡${actual[1]}/❌${actual[2]}`);
        }
      }
    });
}
check(
  `D7a 可写 kind 白名单对拍（代码 {${[...writableKinds].join(",")}}，kind 全集 ${allKinds.size} 种）`,
  d7a.length === 0 && writableKinds.size > 0,
  d7a,
);
check(`D7b 能力状态计数对拍（JSON ✅${statusCount.implemented ?? 0}）`, d7b.length === 0 && matrixJson.capabilities.length > 0, d7b);

// ---------------------------------------------------------------- D7c 门禁条数对拍
// 这一条是被咬出来的：矩阵与 capabilities.json 同步改成「62 条 verify:*（50 进 verify:all）」时，
// JSON 那条留在 60/48 —— D1 报的是「主张文本不一致」，人看到的是两串数字，仍不知道该信哪个。
// 真相在 package.json 与 scripts/verify-all.mjs：总数 = verify:* 去掉 verify:all 自身；
// 进 all 的 = SEQ 数组长度；按需重跑 = EXCLUDED 对象条数。三者必须相加自洽。
const verifyAllSrc = read("scripts/verify-all.mjs");
// 名字里带第二段冒号（`verify:system:browser`、`verify:datastat:browser`）也算一条 ——
// 最初这里写成 `[a-z-]+`，于是这两条被漏掉，算出 49 而不是 50，反过来诬告文档写错。
const GATE_NAME = "verify:[a-z0-9:-]+";
const seqCount = [...((verifyAllSrc.match(/const SEQ = \[([\s\S]*?)\n\];/) ?? [, ""])[1]).matchAll(new RegExp(`"${GATE_NAME}"`, "g"))].length;
const excludedCount = [...((verifyAllSrc.match(/const EXCLUDED = \{([\s\S]*?)\n\};/) ?? [, ""])[1]).matchAll(new RegExp(`^\\s{2}"?${GATE_NAME}"?\\s*:`, "gm"))].length;
const gateTotal = Object.keys(pkg.scripts).filter((name) => name.startsWith("verify:") && name !== "verify:all").length;
const d7c = [];
for (const file of mdFiles) {
  read(file)
    .split("\n")
    .forEach((line, index) => {
      const at = `${file}:${index + 1}`;
      const total = line.match(/(\d+)\s*条\s*verify:\*/);
      if (total && Number(total[1]) !== gateTotal) d7c.push(`${at} 写 ${total[1]} 条 verify:*，package.json 是 ${gateTotal}`);
      const inAll = line.match(/(\d+)\s*条进\s*verify:all/);
      if (inAll && Number(inAll[1]) !== seqCount) d7c.push(`${at} 写 ${inAll[1]} 条进 verify:all，SEQ 是 ${seqCount}`);
      const lazy = line.match(/(\d+)\s*条按需重跑/);
      if (lazy && Number(lazy[1]) !== excludedCount) d7c.push(`${at} 写 ${lazy[1]} 条按需重跑，EXCLUDED 是 ${excludedCount}`);
    });
}
const gateConsistent = gateTotal > 0 && gateTotal === seqCount + excludedCount;
check(
  `D7c 门禁条数对拍（总计 ${gateTotal} = 进 all ${seqCount} + 按需 ${excludedCount}）`,
  d7c.length === 0 && gateConsistent,
  d7c.length > 0 ? d7c : gateConsistent ? [] : [`自洽检查失败：${gateTotal} ≠ ${seqCount} + ${excludedCount}`],
);

// ---------------------------------------------------------------- D8 案例运行文档链路
// 现象（shop README G11）：`examples/` 下六个案例，平台文档只在行内顺口提过一句
// 「`examples/` 里六个案例都能跑」，**没有一处说清哪个案例测什么、怎么单独起**。
// 想跑 notify 的人只能去翻目录，而 `npm run demo:hub` 不带 `--project` 是硬失败。
// 案例 README 是现场记录（怎么跑、哪里撞墙），平台文档是入口索引 —— 两者缺前者不可跑，
// 缺后者不可发现。所以守两件事：
//   ① 每份案例目录必须被某份平台文档点名（`examples/<name>` 出现在 md 里）；
//   ② 平台文档里写到的 `examples/<name>` 必须是真实目录（拼错的裸路径 D3 抓不到，它不是链接语法）。
const platformDocs = mdFiles.filter((file) => !file.startsWith("examples/"));
const exampleDirs = readdirSync(path.join(root, "examples"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
  .map((entry) => entry.name);
const d8Missing = exampleDirs.filter(
  (name) => !platformDocs.some((file) => read(file).includes(`examples/${name}`)),
);
const d8Dangling = [];
for (const file of platformDocs) {
  read(file)
    .split("\n")
    .forEach((line, index) => {
      for (const match of line.matchAll(/examples\/([a-z0-9][a-z0-9-]*)/g)) {
        // 后面紧跟 `.` 的是**文件名**（`examples/docker-compose.yml`、`examples/README.md`），
        // 不是案例目录名——正则的贪婪匹配会把 `docker-compose.yml` 截成 `docker-compose`，
        // 不排除就变成「文档写了不存在的案例」，而它本来只是举了个文件
        if (line[match.index + match[0].length] === ".") continue;
        if (!exampleDirs.includes(match[1])) d8Dangling.push(`${file}:${index + 1} examples/${match[1]}（目录不存在）`);
      }
    });
}
const handbook = read("docs/handbook.md");
check(
  `D8 案例运行文档链路（${exampleDirs.length} 个案例目录全部被平台文档点名）`,
  d8Missing.length === 0 &&
    d8Dangling.length === 0 &&
    exampleDirs.length >= 6 &&
    handbook.includes("npm run apps -- start --only"),
  [...d8Missing.map((name) => `platform 文档未登记 examples/${name}`), ...d8Dangling],
);

// ---------------------------------------------------------------- D9 不存在的能力不许被写成既有
// 现象（2026-11-11，矩阵 §8 偏差表 matrix:268）：规划写「`DataStat` 与 `DataTable` 表尾合计改为下推」，
// 而 `DataTable` **从来没有**表尾合计。这不是「漏做」，是「写了一条不存在的既有能力」——
// 更麻烦的是它会自我繁殖：规划那么写 → 任务卡抄一遍 → 交付时按卡验收 → 谁也没做那半条，
// 但每个环节读到的都是「该做且已排期」。所以凡是**已确认不存在**的能力点，文档里每次提到
// 都必须当场带上否定词（没有 / 从未 / 不存在 / 作废 / 不成立），不允许只写「改为…」。
// 窗口取「本行 + 后两行」：允许「规划原文」和紧跟其下的「落地实况」分两行写。
const NONEXISTENT = [
  {
    // 2026-11-17：DataTable 表尾合计（summary）已实现；这条登记改为「服务端全量合计」——
    // 页面 summary 是客户端当前行集口径，跨页全量仍要靠 resource.list.rollup。
    label: "DataTable 服务端全量合计",
    match: /DataTable/,
    context: /服务端全量|跨页合计/,
    deny: /没有|从未|不存在|作废|不成立|客户端当前行集/,
  },
];
const d9 = [];
for (const file of mdFiles) {
  const lines = read(file).split("\n");
  lines.forEach((line, index) => {
    for (const entry of NONEXISTENT) {
      if (!entry.match.test(line) || !entry.context.test(line)) continue;
      const window = lines.slice(index, index + 3).join("\n");
      if (!entry.deny.test(window)) d9.push(`${file}:${index + 1} 把「${entry.label}」当既有能力写（附近没有否定词）`);
    }
  });
}
const d9Probe = (line) =>
  NONEXISTENT.some((entry) => entry.match.test(line) && entry.context.test(line) && !entry.deny.test(line));
check(
  `D9 已确认不存在的能力不被写成既有（${NONEXISTENT.length} 条登记）`,
  d9.length === 0 && NONEXISTENT.length > 0 && d9Probe("`DataTable` 服务端全量合计改为下推") === true && d9Probe("`DataTable` 没有服务端全量合计") === false,
  d9,
);

// ---------------------------------------------------------------- D10 交付证据进 git
const gitInWorkTree = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8" });
const ignoreProbe = (rel) => {
  const result = spawnSync("git", ["check-ignore", "--no-index", "-q", rel], { cwd: root });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  return `git check-ignore 失败（exit ${result.status}）：${String(result.stderr ?? "").trim().slice(0, 200)}`;
};
const d10 = [];
if (gitInWorkTree.status !== 0) {
  d10.push("不在 git 工作树内：无法验证 .gitignore（本门禁需要 git）");
} else {
  const probeBase = "examples/water-quality/.modu";
  const d10Cases = [
    [`${probeBase}/proposals/changes/_d10-probe.json`, false, "提案 changes 必须可进 git"],
    [`${probeBase}/proposals/gaps/_d10-probe.json`, false, "缺口 gaps 必须可进 git"],
    [`${probeBase}/proposals/requirements/_d10-probe.json`, false, "需求提案 requirements 必须可进 git"],
    [`${probeBase}/workitems/_d10-probe.json`, false, "工作项必须可进 git"],
    [`${probeBase}/proposals/.applied/_d10-probe.json`, true, "应用记录 .applied 必须忽略"],
    [`${probeBase}/audit/_d10-probe.jsonl`, true, "审计必须忽略"],
  ];
  for (const [rel, wantIgnored, label] of d10Cases) {
    const actual = ignoreProbe(rel);
    if (typeof actual === "string") d10.push(actual);
    else if (actual !== wantIgnored) d10.push(`${label}（${rel}）：实际${actual ? "被忽略" : "未被忽略"}`);
  }
}
check(`D10 交付证据进 git（.gitignore 反忽略链）`, d10.length === 0, d10);

// ---------------------------------------------------------------- 输出
if (jsonMode) {
  console.log(
    JSON.stringify(
      {
        summary: { total: checks.length, passed: checks.filter((c) => c.ok).length, failed: problems.length },
        checks: checks.map((c) => ({ name: c.name, ok: c.ok, problems: c.detail.length })),
        problems,
      },
      null,
      2,
    ),
  );
} else {
  console.log("文档-代码一致性（docs/README.md §4 纪律的门禁形态）\n");
  for (const item of checks) {
    console.log(`${item.ok ? "✓" : "✗"} ${item.name}`);
    for (const line of item.detail.slice(0, 40)) console.log(`    - ${line}`);
    if (item.detail.length > 40) console.log(`    … 另有 ${item.detail.length - 40} 条`);
  }
  if (problems.length === 0) {
    console.log("\n✓ 文档与代码一致：矩阵双源对齐、无退役门禁、链接可达、索引已登记、纲领数字不写死");
  } else {
    const total = problems.reduce((sum, item) => sum + item.detail.length, 0);
    console.log(`\n✗ 文档漂移 ${total} 处（${problems.length} 类断言）`);
  }
}
process.exitCode = problems.length > 0 ? 1 : 0;
