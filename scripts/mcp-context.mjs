/**
 * MCP 上下文记忆（agent-delivery-loop.md §4.4 的最小实现）。
 *
 * 定位：**建议性知识**（约定/决策/需求/术语），住在 `.modu/mcp/context/`，平台不读它、
 * `modu check` 不校验它——强制规则必须落 rules/permissions/check，绝不落记忆。
 *
 * 形态刻意朴素：一文件一条目（front-matter + ≤2KB 正文），不落生成索引（扫描现拼，避免第二份真相），
 * 不做向量检索（<100 条时 Markdown + 线性扫描足够，见 §8-V3 的定案）。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const CONTEXT_KINDS = ["profile", "convention", "requirement", "decision", "glossary"];
const MAX_BODY = 2048;
const DEFAULT_BUDGET = 3000;

export function contextDir(projectDir) {
  return path.join(projectDir, ".modu", "mcp", "context");
}

function sha(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 标题 → 稳定 id（中文标题没法做 slug，用摘要前 10 位；同标题同 kind 会覆盖，这是 upsert 语义） */
function contextId(kind, title) {
  return `ctx-${kind.slice(0, 4)}-${sha(`${kind}:${title}`).slice(0, 10)}`;
}

function serialize(entry) {
  const lines = [
    "---",
    `id: ${entry.id}`,
    `kind: ${entry.kind}`,
    `title: ${entry.title}`,
    `tags: ${entry.tags.join(",")}`,
    `source: ${entry.source}`,
    `workItem: ${entry.workItem ?? ""}`,
    `check-forbid: ${(entry.checkForbid ?? []).join("||")}`,
    `updatedAt: ${entry.updatedAt}`,
    `revision: ${entry.revision}`,
    "---",
    "",
    entry.body,
    "",
  ];
  return lines.join("\n");
}

function parse(text, file) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { problems: [`${file}: 缺 front-matter`] };
  const meta = {};
  for (const line of match[1].split("\n")) {
    const index = line.indexOf(":");
    if (index > 0) meta[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return {
    entry: {
      id: meta.id,
      kind: meta.kind,
      title: meta.title,
      tags: (meta.tags ?? "").split(",").filter(Boolean),
      source: meta.source,
      workItem: meta.workItem || undefined,
      checkForbid: (meta["check-forbid"] ?? "").split("||").map((item) => item.trim()).filter(Boolean),
      updatedAt: meta.updatedAt,
      revision: meta.revision,
      body: match[2].trim(),
    },
  };
}

/** 写一条记忆（同 kind+title 覆盖；原子写） */
export function rememberContext(projectDir, input) {
  const kind = String(input?.kind ?? "").trim();
  const title = String(input?.title ?? "").trim();
  const body = String(input?.body ?? "").trim();
  if (!CONTEXT_KINDS.includes(kind)) return { ok: false, problems: [`kind 必须是 ${CONTEXT_KINDS.join("|")}`] };
  if (!title) return { ok: false, problems: ["缺 title"] };
  if (!body) return { ok: false, problems: ["缺 body（正文，含 why）"] };
  if (body.length > MAX_BODY) return { ok: false, problems: [`body 过长（${body.length} > ${MAX_BODY}）；请拆成多条`] };
  if (!/why|原因|因为/i.test(body)) return { ok: false, problems: ["正文缺理由（why）——没有理由的约定无法判断何时该推翻"] };

  const dir = contextDir(projectDir);
  mkdirSync(dir, { recursive: true });
  const id = contextId(kind, title);
  const entry = {
    id,
    kind,
    title,
    tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
    source: ["user", "agent", "scan"].includes(input.source) ? input.source : "user",
    workItem: input.workItem ? String(input.workItem) : undefined,
    checkForbid: Array.isArray(input.checkForbid) ? input.checkForbid.map(String).filter(Boolean) : [],
    updatedAt: new Date().toISOString(),
    body,
  };
  entry.revision = `sha256:${sha(serialize({ ...entry, revision: "" }))}`;
  const file = path.join(dir, `${id}.md`);
  const temp = `${file}.tmp-${Date.now()}`;
  writeFileSync(temp, serialize(entry), "utf8");
  renameSync(temp, file);
  return { ok: true, entry: { ...entry, file: path.relative(projectDir, file) } };
}

/** 读预算内摘要：按 profile → convention → requirement → decision → glossary 排序，超预算截断并标 truncated */
export function getContextSummary(projectDir, opts = {}) {
  const dir = contextDir(projectDir);
  const budget = Number.isFinite(opts.budgetChars) ? Math.max(200, Number(opts.budgetChars)) : DEFAULT_BUDGET;
  if (!existsSync(dir)) return { ok: true, count: 0, text: "", truncated: false, problems: [] };
  const order = new Map(CONTEXT_KINDS.map((kind, index) => [kind, index]));
  const problems = [];
  const entries = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".md"))) {
    const parsed = parse(readFileSync(path.join(dir, file), "utf8"), file);
    if (parsed.problems) problems.push(...parsed.problems);
    else if (parsed.entry) entries.push(parsed.entry);
  }
  entries.sort((a, b) => (order.get(a.kind) ?? 9) - (order.get(b.kind) ?? 9) || a.title.localeCompare(b.title));

  const blocks = [];
  let used = 0;
  let truncated = false;
  for (const entry of entries) {
    const block = `## [${entry.kind}] ${entry.title}\n${entry.body}`;
    if (used + block.length > budget) {
      truncated = true;
      break;
    }
    blocks.push(block);
    used += block.length;
  }
  return { ok: true, count: entries.length, text: blocks.join("\n\n"), truncated, problems };
}

/**
 * 扫项目产出记忆草稿（不写盘，除非 apply）。
 *
 * 只抽**确定性可读**的两样：项目身份（project.json）与页面清单（specs/*.json 标题）。
 * 刻意不解析 README/AGENTS 正文——那需要判断「哪句是约定」，交给 `context_lint` 之后的
 * 人工确认，比让扫描器猜要诚实。
 */
export function bootstrapContext(projectDir) {
  const drafts = [];
  const projectFile = path.join(projectDir, ".modu", "project.json");
  if (existsSync(projectFile)) {
    try {
      const project = JSON.parse(readFileSync(projectFile, "utf8"));
      drafts.push({
        kind: "profile",
        title: "应用身份",
        body: `应用 ${project.id ?? "?"}「${project.title ?? ""}」。why：记忆从这里起步，身份决定后续约定的适用范围。`,
        source: "scan",
      });
    } catch {
      /* 坏 project.json 由 modu check 负责报，这里不重复 */
    }
  }
  const specsDir = path.join(projectDir, ".modu", "specs");
  if (existsSync(specsDir)) {
    const titles = [];
    for (const file of readdirSync(specsDir).filter((name) => name.endsWith(".json"))) {
      try {
        const spec = JSON.parse(readFileSync(path.join(specsDir, file), "utf8"));
        if (spec?.title) titles.push(String(spec.title));
      } catch {
        /* 坏 spec 同上，不在这里报 */
      }
    }
    if (titles.length > 0) {
      drafts.push({
        kind: "glossary",
        title: "现有页面",
        body: `已编排页面：${titles.slice(0, 40).join("、")}。why：术语与页面名对齐，减少同一业务两个叫法。`,
        source: "scan",
      });
    }
  }
  return drafts;
}

/**
 * 确定性 lint（`context_review` 的前置）：只查机器能判的，语义冲突交给人。
 *
 * 查五样：正文带 why / 正文长度 / workItem 指向存在 / 同 kind 标题唯一 / kind 合法。
 * 为什么不做「两条约定互相矛盾」的自动判断：那需要理解语义，判错了会让人开始无视 lint——
 * 一个会误报的检查比没有检查更糟。
 */
export function lintContext(projectDir) {
  const dir = contextDir(projectDir);
  if (!existsSync(dir)) return { ok: true, problems: [], count: 0 };
  const problems = [];
  const seen = new Map();
  let count = 0;
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".md"))) {
    const parsed = parse(readFileSync(path.join(dir, file), "utf8"), file);
    if (parsed.problems) {
      problems.push({ file, code: "LINT_NO_FRONTMATTER", message: parsed.problems.join("；") });
      continue;
    }
    const entry = parsed.entry;
    count += 1;
    if (!CONTEXT_KINDS.includes(entry.kind)) {
      problems.push({ file, code: "LINT_BAD_KIND", message: `kind 不合法：${entry.kind}` });
    }
    if (!/why|原因|因为/i.test(entry.body)) {
      problems.push({ file, code: "LINT_NO_WHY", message: "正文缺理由（why）——没有理由的约定无法判断何时该推翻" });
    }
    if (entry.body.length > MAX_BODY) {
      problems.push({ file, code: "LINT_BODY_TOO_LONG", message: `正文 ${entry.body.length} 字符（上限 ${MAX_BODY}）` });
    }
    if (entry.workItem && !existsSync(path.join(projectDir, ".modu", "workitems", `${entry.workItem}.json`))) {
      problems.push({ file, code: "LINT_DANGLING_WORKITEM", message: `workItem 指向不存在的工作项：${entry.workItem}` });
    }
    const key = `${entry.kind}:${entry.title}`;
    if (seen.has(key)) problems.push({ file, code: "LINT_DUPLICATE", message: `与 ${seen.get(key)} 的 kind+title 重复` });
    else seen.set(key, file);
  }
  return { ok: problems.length === 0, problems, count };
}

/**
 * `context_review`（A 形态：约定带**可执行断言**）。
 *
 * 极小版只支持一种断言：`check-forbid` —— 一组正则，命中即违规。它故意只回答「明确写死的禁止」，
 * 不做品味判断；因此可以进门禁、零误报。断言写坏了（非法正则）当作问题报出来，不静默跳过。
 */
export function reviewContext(projectDir, spec) {
  const dir = contextDir(projectDir);
  const violations = [];
  const problems = [];
  if (!existsSync(dir)) return { ok: true, violations, problems };
  const text = JSON.stringify(spec ?? {});
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".md"))) {
    const parsed = parse(readFileSync(path.join(dir, file), "utf8"), file);
    if (parsed.problems) {
      problems.push(...parsed.problems);
      continue;
    }
    const entry = parsed.entry;
    for (const pattern of entry.checkForbid ?? []) {
      let regex;
      try {
        regex = new RegExp(pattern);
      } catch (error) {
        problems.push(`${file}: check-forbid 正则非法（${pattern}）：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const match = regex.exec(text);
      if (match) {
        violations.push({
          entry: entry.id,
          title: entry.title,
          pattern,
          matched: String(match[0]).slice(0, 80),
          message: `违反约定「${entry.title}」：命中 ${pattern}`,
        });
      }
    }
  }
  return { ok: violations.length === 0 && problems.length === 0, violations, problems };
}
