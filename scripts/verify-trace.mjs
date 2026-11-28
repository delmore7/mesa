#!/usr/bin/env node
/**
 * 铁律 10 配套纪律「平台侧改动必须可追溯」的门禁形态（docs/README.md §5 原 L6）。
 *
 *   node scripts/verify-trace.mjs                 # 检查 <startsAt>..HEAD
 *   node scripts/verify-trace.mjs --since <ref>   # 换起点（评审时用 main）
 *   node scripts/verify-trace.mjs --json          # 机器可读
 *
 * 为什么需要：AGENTS §八 写「改 modu-server / packages/core / scripts 的变更要能指回提案 id
 * 或 N 卡」，但**没有任何东西守着**。这条纪律的真实状态是自觉，而自觉在本仓库已经被证伪过一次
 * （本分支自己：14 条改动没有一条带引用）。更糟的后果不是不好看——是「平台改了什么、为什么改」
 * 只能靠对话记忆重建，而异步协作与三个月后的人都读不到那份记忆。
 *
 * 台账是 platform/claims.json：id → {kind, title, status, source, gates}。
 * 它同时是「未批先行」的登记处：外部提案（`req-*`）在应用侧目录里，平台看不见其状态；
 * 台账把两侧串起来，路径可读时比对状态，不可读时明说跳过（不假装验过）。
 *
 * 断言：
 *   T1 台账形状合法：id 唯一、不与 N 卡同名、status 在白名单、delivered/accepted 必须有门禁
 *   T2 每条 claim 的 source 锚点可达（路径存在；`#锚点` 必须在文件里出现）
 *   T3 范围内的平台改动提交**逐条**带 `Claim:` 尾注，且尾注里的 id 命中台账或 N 卡
 *   T4 起点 sha 可解析（防「cutoff 漂移」＝悄悄把豁免线推到最新）
 *   T5 台账引用的门禁真实存在于 package.json（防台账腐烂成第二份真相）
 *   T6 已交付主张 ↔ 应用侧提案状态一致（提案文件可读时）
 *   T7 非空转：合成提交夹具自证——缺引用判红、带未知 id 判红、只改文档判绿
 *   T8 注册纪律：脚本在 package.json 且 AGENTS §七 有登记
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const jsonMode = argv.includes("--json");

const problems = [];
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  if (!ok) problems.push({ name, detail });
}

const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

const ledgerPath = "platform/claims.json";
if (!existsSync(path.join(root, ledgerPath))) {
  console.error(`✗ 台账缺失：${ledgerPath}`);
  process.exit(1);
}
const ledger = JSON.parse(read(ledgerPath));
const policy = ledger.policy ?? {};
const claims = Array.isArray(ledger.claims) ? ledger.claims : [];

// N 卡：platform/tasks/*.md（README 不算）。它们是平台自提需求的另一种载体，不必抄进台账——
// 抄了就有两份真相，卡片改名时台账反而变成错的。
const nCards = readdirSync(path.join(root, "platform/tasks"))
  .filter((f) => f.endsWith(".md") && f !== "README.md")
  .map((f) => f.replace(/\.md$/, ""));

const claimIds = new Set([...claims.map((c) => c.id), ...nCards]);
const VALID_STATUS = ["open", "proposed", "accepted", "delivered", "rejected", "withdrawn"];
const NEEDS_GATE = ["accepted", "delivered"];

// ---------------------------------------------------------------- T1 台账形状
{
  const dupes = claims.map((c) => c.id).filter((id, i, all) => all.indexOf(id) !== i);
  check("T1a claim id 唯一", dupes.length === 0, dupes);
  const colliding = claims.map((c) => c.id).filter((id) => nCards.includes(id));
  check("T1b claim id 不与 N 卡同名（同名等于两条真相指向同一件事）", colliding.length === 0, colliding);
  const badStatus = claims.filter((c) => !VALID_STATUS.includes(c.status)).map((c) => `${c.id}:${c.status}`);
  check(`T1c status 在白名单（${VALID_STATUS.join("/")}）`, badStatus.length === 0, badStatus);
  const noGate = claims.filter((c) => NEEDS_GATE.includes(c.status) && !(c.gates ?? []).length).map((c) => c.id);
  check("T1d 声称「已交付/已批准」的必须挂门禁（否则只是把 ✅ 从文档搬进 JSON）", noGate.length === 0, noGate);
  const thin = claims.filter((c) => !c.title || !c.source || !c.id).map((c) => c.id ?? "?");
  check("T1e 每条都有 id/title/source", thin.length === 0, thin);
}

// ---------------------------------------------------------------- T2 锚点可达
{
  const broken = [];
  for (const c of claims) {
    const [rel, anchor] = String(c.source ?? "").split("#");
    if (!rel || !existsSync(path.join(root, rel))) {
      broken.push(`${c.id} → ${c.source}（路径不存在）`);
      continue;
    }
    if (anchor && !read(rel).includes(anchor)) broken.push(`${c.id} → ${c.source}（锚点文字找不到）`);
  }
  check("T2 每条 claim 的 source 锚点可达（沿用 verify:positioning 的教训：文件存在≠主张为真）", broken.length === 0, broken);
}

// ---------------------------------------------------- 引用解析（纯函数，夹具直接喂）
/**
 * 从一条提交信息里解析出被引用的 claim id；返回 {refs, unknown}。
 *
 * 只认**尾注行** `Claim: <id>[, <id>…]`（git trailer 的形态），散文里提到 `req-…` 不算引用。
 * 两条刻意的设计：
 *  - `Claim:` 只吃本行剩余。早期版本让字符类跨过换行，于是「Claim: L6」后面紧跟的
 *    `feat(trace):` 被当成第二个 id 收进来——**门禁把自己那条提交判成违规**。
 *    多行自由文本里任何「读到行尾」的解析都必须显式停在行尾。
 *  - 不扫散文里的裸 req id。看着省事，实际会把「正文解释了某个提案」误判成「本次改动归属那个提案」，
 *    而且让「写 `Claim: <id>` 的语法说明」本身变成引用（本门禁的提交正文就写了这句话）。
 */
function refsOf(message) {
  const found = [];
  for (const line of message.split("\n")) {
    const m = line.match(/^[ \t]*Claim:[ \t]*(.+)$/i);
    if (!m) continue;
    for (const token of m[1].split(/[,，;；\s]+/)) {
      const id = token.replace(/[.。:：]+$/g, "");
      if (id) found.push(id);
    }
  }
  return { refs: [...new Set(found)], unknown: [...new Set(found)].filter((id) => !claimIds.has(id)) };
}

function touchesPlatform(files, platformPaths) {
  return files.some((f) => platformPaths.some((p) => f === p || f.startsWith(p)));
}

/**
 * 核心判定：给定提交（{sha, subject, body, parents, files}）返回违规列表。
 * 抽成纯函数是为了 T7 能用**合成提交**证明门禁真的会红——只看历史绿不绿的门禁
 * 和只看 JSON 自洽的自省工具是同一类假绿。
 */
export function evaluateCommits(commits, { platformPaths, legacyExemptShas = [], claimNotes = {} }) {
  const violations = [];
  const exempt = (sha) => legacyExemptShas.some((prefix) => sha.startsWith(prefix));
  for (const c of commits) {
    if ((c.parents ?? []).length > 1) continue; // merge 提交不承载改动意图
    if (exempt(c.sha)) continue; // 历史豁免：trace 门禁引入前的旧提交，无法补尾注
    if (!touchesPlatform(c.files ?? [], platformPaths)) continue; // 纯文档/案例改动豁免
    const note = claimNotes[c.sha] ? `\n${claimNotes[c.sha]}` : "";
    const { refs, unknown } = refsOf(`${c.subject}\n${c.body ?? ""}${note}`);
    if (refs.length === 0) {
      violations.push({ sha: c.sha, kind: "无引用", files: (c.files ?? []).filter((f) => touchesPlatform([f], platformPaths)).slice(0, 4) });
    } else if (unknown.length > 0) {
      violations.push({ sha: c.sha, kind: `引用了未知 id：${unknown.join(", ")}`, files: [] });
    }
  }
  return violations;
}

// ---------------------------------------------------------------- T4 豁免线（派生，不许手填）
/**
 * `startsAt` 不是给人填的数字——它必须等于**引入本门禁文件的那条提交**。
 * 为什么这么定：纪律管不到创造它自己那条提交（那条提交的信息里还没有这条规则可指），
 * 所以起点天然是「门禁诞生」这一刻；但如果它是个手填字段，任何人都能把它往后挪一格
 * 来吞掉违规提交（这正是我在 T4 的提示里担心的事）。派生自 git 之后，挪线 = 红。
 */
const startsAt = String(policy.startsAt ?? "");
const introducedBy = (() => {
  try {
    const lines = git(["log", "--format=%H", "--diff-filter=A", "--", "scripts/verify-trace.mjs"]).trim().split("\n").filter(Boolean);
    return lines.length > 0 ? lines[lines.length - 1] : "";
  } catch {
    return "";
  }
})();
let startOk = false;
try {
  git(["cat-file", "-e", `${startsAt}^{commit}`]);
  startOk = startsAt.length >= 7;
} catch {
  startOk = false;
}
check(`T4a 豁免线 startsAt=${startsAt || "(空)"} 是一个可解析的提交`, startOk);
check(
  "T4b 豁免线**等于**引入 scripts/verify-trace.mjs 的提交（手挪一格来吞违规 = 红）",
  introducedBy !== "" && startsAt.length >= 7 && introducedBy.startsWith(startsAt),
  { startsAt, 引入本门禁的提交: introducedBy },
);
check(
  "T4c legacyExemptShas 必须带理由（防悄悄扩成万能白名单）",
  !Array.isArray(policy.legacyExemptShas) || policy.legacyExemptShas.length === 0 || (typeof policy.legacyExemptReason === "string" && policy.legacyExemptReason.trim() !== ""),
  { count: Array.isArray(policy.legacyExemptShas) ? policy.legacyExemptShas.length : 0 },
);

// ---------------------------------------------------------------- T3 真实历史
const sinceIdx = argv.indexOf("--since");
const since = startsAt !== "" && sinceIdx === -1 ? startsAt : sinceIdx !== -1 ? argv[sinceIdx + 1] : startsAt;
let realCommits = [];
try {
  const raw = git(["log", "--format=%H%x1f%P%x1f%s%x1f%B%x1e", `${since}..HEAD`]);
  realCommits = raw
    .split("\x1e")
    .map((block) => block.replace(/^\n/, ""))
    .filter((block) => block.length > 0)
    .map((block) => {
      const [sha, parents, subject, body] = block.split("\x1f");
      const files = git(["show", "--name-only", "--format=", sha]).split("\n").filter(Boolean);
      return { sha, parents: (parents ?? "").split(" ").filter(Boolean), subject: subject ?? "", body: body ?? "", files };
    });
} catch (error) {
  check("T3 能读取提交范围", false, String(error).slice(0, 200));
}

const platformPaths = policy.platformPaths ?? [];
check("T3a platformPaths 覆盖 AGENTS §八 点名的三处（modu-server / packages / scripts）", (() => {
  const need = ["modu-server/", "packages/", "scripts/"];
  return need.every((p) => platformPaths.includes(p));
})(), platformPaths);

const legacyExemptShas = Array.isArray(policy.legacyExemptShas) ? policy.legacyExemptShas : [];
// 历史迁移提交的追溯归属：commit message 已无法改，用 refs/notes/claims 附 Claim id；不是豁免。
const claimNotes = (() => {
  const map = {};
  try {
    for (const line of git(["notes", "--ref=claims", "list"]).split("\n").filter(Boolean)) {
      const [, commit] = line.trim().split(/\s+/);
      if (commit) map[commit] = git(["notes", "--ref=claims", "show", commit]).trim();
    }
  } catch {
    /* 没有 notes ref 时按无归属处理 */
  }
  return map;
})();
const violations = evaluateCommits(realCommits, { platformPaths, legacyExemptShas, claimNotes });
check(
  `T3 范围内 ${realCommits.length} 条提交里，改到平台代码的都指回了 claim / N 卡 / req-* 提案`,
  violations.length === 0,
  { 违规: violations, 历史豁免: legacyExemptShas.length,  "追溯 notes": Object.keys(claimNotes).length, 口径: "merge/纯文档不计；trace 引入前的历史提交走显式 legacyExemptShas；迁移窗口用 refs/notes/claims 追溯归属" },
);

// ---------------------------------------------------------------- T5 门禁真实存在
const pkg = JSON.parse(read("package.json"));
const scripts = Object.keys(pkg.scripts ?? {});
{
  const cited = [...new Set(claims.flatMap((c) => c.gates ?? []))];
  const ghost = cited.filter((g) => !scripts.includes(g));
  check("T5 台账引用的门禁都在 package.json 里（登记腐烂即失败）", ghost.length === 0, ghost);
  const retiredPath = "platform/retired-gates.json";
  const retired = existsSync(path.join(root, retiredPath)) ? JSON.parse(read(retiredPath)).retired ?? [] : [];
  const retiredGates = retired.map((r) => r.gate);
  const resurrected = cited.filter((g) => retiredGates.includes(g));
  check("T5b 台账没有把退役门禁当成现行验收", resurrected.length === 0, resurrected);
}

// ---------------------------------------------------------------- T6 未批先行漂移
{
  const drift = [];
  const skipped = [];
  for (const c of claims.filter((x) => x.kind === "app-proposal" && x.appSideProposal)) {
    const abs = path.resolve(c.appSideProposal);
    if (!existsSync(abs)) {
      skipped.push(`${c.id}（提案文件不在本机可读：${abs}）`);
      continue;
    }
    const remote = JSON.parse(readFileSync(abs, "utf8"));
    if (["delivered", "accepted"].includes(c.status) && !["accepted", "delivered", "rejected"].includes(remote.status)) {
      drift.push(`${c.id}: 平台侧记 ${c.status}，应用侧提案仍写 ${remote.status} → 缺交付后回填`);
    }
    if (c.status === "proposed" && remote.status !== "proposed") {
      drift.push(`${c.id}: 平台侧记 ${c.status}，应用侧提案写 ${remote.status} → 两侧状态漂移`);
    }
  }
  check("T6 已交付主张 ↔ 应用侧提案状态一致（能读到的都要对上）", drift.length === 0, { drift, 跳过: skipped });
  if (skipped.length > 0) console.log(`  · 提案在仓库外、本机不可读的 ${skipped.length} 条跳过比对：${skipped.map((s) => s.split("（")[0]).join(", ")}`);
}

// ---------------------------------------------------------------- T7 非空转夹具
{
  const fake = (subject, files, extra = "", parents = []) => ({
    sha: subject.slice(0, 8),
    parents,
    subject,
    body: extra,
    files,
  });
  const pp = ["modu-server/", "packages/", "scripts/", "platform/", "package.json", "modu-workbench/"];
  const cases = [
    { c: fake("fix(iam): 改判定链", ["packages/core/src/iam/model.ts"]), expectBad: true, why: "改平台代码但零引用 → 必须判红" },
    { c: fake("fix(iam): 改判定链", ["docs/README.md"]), expectBad: false, why: "纯文档改动 → 豁免" },
    { c: fake("fix(iam): 改判定链", ["packages/core/src/iam/model.ts"], "Claim: L1"), expectBad: false, why: "引用台账 id → 绿" },
    { c: fake("feat(cockpit): x", ["modu-server/src/a.ts"], "Claim: N-cockpit-workbench-pg"), expectBad: false, why: "引用 N 卡 → 绿" },
    { c: fake("feat(x): y", ["scripts/z.mjs"], "Claim: L99-不存在"), expectBad: true, why: "引用未知 id → 必须判红" },
    { c: fake("fix(x): y", ["packages/core/src/a.ts"], "Claim: req-20261102-persist-by-key"), expectBad: false, why: "尾注引用 req-* 提案 id → 绿" },
    { c: fake("fix(x): 落实 req-20261102-persist-by-key", ["packages/core/src/a.ts"]), expectBad: true, why: "散文里提提案 id 但没有尾注 → 判红（「解释了某个提案」≠「本次改动归属它」）" },
    { c: fake("feat(x): 见 `Claim: <id>` 语法", ["scripts/z.mjs"]), expectBad: true, why: "把语法本身抄进提交信息不算引用（本门禁的正文就写了这句话，必须不被自己糊弄）" },
    { c: fake("Claim: L1 feat(trace): 标题把尾注挤在第一行", ["packages/core/src/a.ts"]), expectBad: true, why: "`Claim:` 必须独占一行——否则下一句话的词会被当成第二个 id" },
    { c: fake("Merge branch 'main'", ["packages/core/src/a.ts"], "", ["aaaaaaa", "bbbbbbb"]), expectBad: false, why: "merge 提交不承载改动意图" },
    { c: fake("revert: 回滚 x", ["packages/core/src/a.ts"], "Claim: L1\nThis reverts commit 1234567."), expectBad: false, why: "revert 也要有 claim（它同样是平台改动）" },
  ];
  for (const { c, expectBad, why } of cases) {
    const got = evaluateCommits([c], { platformPaths: pp }).length > 0;
    check(`T7 夹具：${why}`, got === expectBad, { 判红: got, 应判红: expectBad });
  }
}

// ---------------------------------------------------------------- T8 注册纪律
{
  check("T8a 本门禁已注册进 package.json（先注册脚本、再改纲领的顺序纪律）", scripts.includes("verify:trace"));
  const agents = read("AGENTS.md");
  check("T8b AGENTS §七 登记了 verify:trace（门禁不写进纲领就等于不存在）", agents.includes("verify:trace"));
  const docsReadme = read("docs/README.md");
  check("T8c 台账在 docs/README §5 有交代（可追溯性的口径要能查到）", docsReadme.includes("claims.json"));
}

// ---------------------------------------------------------------- 输出
const traced = realCommits.filter((c) => (c.parents ?? []).length <= 1 && touchesPlatform(c.files, platformPaths)).length;
if (jsonMode) {
  console.log(JSON.stringify({ checks, problems, summary: { 提交: realCommits.length, 平台改动: traced, 违规: problems.length } }, null, 2));
} else {
  for (const c of checks) {
    const mark = c.ok ? "✓" : "✗";
    console.log(`${mark} ${c.name}${c.ok ? "" : ` —— ${JSON.stringify(c.detail)}`}`);
  }
  console.log(`\n范围内 ${realCommits.length} 条提交（其中 ${traced} 条改到平台代码），${problems.length} 条违规。`);
  if (problems.length === 0) console.log("✓ 可追溯性：平台改动全部指回 claim / N 卡 / 提案");
}
process.exit(problems.length === 0 ? 0 : 1);
