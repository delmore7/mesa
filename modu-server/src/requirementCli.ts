/**
 * `modu requirement submit`：应用侧需求提案（铁律 10）的 CLI 落盘通道。
 *
 * 只写 `.modu/proposals/requirements/<id>.json` + `.modu/audit/cli.jsonl`；不改任何页面/配置。
 * 与旧 MCP submit_requirement 同一形状与校验；Pro 的 MCP 可继续走 MCP，基础 CLI 提供无 MCP 时的回退。
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { flag, projectDir, readInput, writeAtomic } from "./projectConfigCli.ts";

const LIMITS = { title: 120, problem: 4000, proposal: 8000, impact: 2000 };

function emit(json: boolean, payload: Record<string, unknown>, code: number): number {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else if (payload.ok) console.log(`✓ 需求提案 ${String(payload.id)}（${String(payload.status)}）\n  ${String(payload.path)}`);
  else {
    console.error(`✗ ${String(payload.error ?? "失败")}`);
    for (const error of (payload.errors as string[] | undefined) ?? []) console.error(`  - ${error}`);
  }
  return code;
}

export async function runRequirement(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv[0] !== "submit") {
    console.error("用法：modu requirement submit --project <目录> --file <json|-> [--force] [--json]");
    return 2;
  }
  const file = flag(argv, "file");
  if (!file) return emit(json, { ok: false, error: "缺 --file" }, 2);
  const dir = projectDir(argv);

  let raw: unknown;
  try {
    raw = readInput(file);
  } catch (error) {
    return emit(json, { ok: false, error: `读取/解析失败：${error instanceof Error ? error.message : String(error)}` }, 1);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emit(json, { ok: false, error: "需求提案必须是 JSON 对象" }, 1);
  }
  const input = raw as Record<string, unknown>;
  const title = String(input.title ?? "").trim();
  const problem = String(input.problem ?? "").trim();
  const proposal = String(input.proposal ?? "").trim();
  const impact = input.impact === undefined ? "" : String(input.impact).trim();
  const priority = ["P0", "P1", "P2"].includes(String(input.priority)) ? String(input.priority) : "P2";

  const errors: string[] = [];
  if (!title) errors.push("title 必填（一句话说清要什么）");
  if (title.length > LIMITS.title) errors.push(`title 过长（≤${LIMITS.title}）`);
  if (!problem) errors.push("problem 必填（现在的阻塞：复现步骤/报错/期望 vs 实际）");
  if (problem.length > LIMITS.problem) errors.push(`problem 过长（≤${LIMITS.problem}）`);
  if (!proposal) errors.push("proposal 必填（建议怎么补；可以是物料/命令/动作/数据源能力）");
  if (proposal.length > LIMITS.proposal) errors.push(`proposal 过长（≤${LIMITS.proposal}）`);
  if (impact.length > LIMITS.impact) errors.push(`impact 过长（≤${LIMITS.impact}）`);
  if (errors.length > 0) return emit(json, { ok: false, error: "需求提案未通过校验", errors }, 1);

  const requestedId = input.id === undefined ? "" : String(input.id).trim();
  let id = requestedId;
  if (id) {
    if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(id)) {
      return emit(json, { ok: false, error: "id 必须是小写字母/数字/连字符（3–60 字符），如 req-drawer-focus" }, 1);
    }
  } else {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
    id = `req-${stamp}${slug ? `-${slug}` : ""}`;
  }

  const where = path.join(dir, ".modu", "proposals", "requirements", `${id}.json`);
  const force = argv.includes("--force");
  if (existsSync(where) && !force) {
    return emit(json, { ok: false, error: `需求提案已存在：${id}（用 --force 覆盖，覆盖前会备份）` }, 1);
  }
  const record = {
    version: 1,
    id,
    title,
    problem,
    proposal,
    impact: impact || undefined,
    priority,
    project: path.basename(dir) || undefined,
    status: "proposed",
    createdAt: new Date().toISOString(),
  };
  mkdirSync(path.dirname(where), { recursive: true });
  const backup = writeAtomic(where, record, "requirement");
  const auditDir = path.join(dir, ".modu", "audit");
  mkdirSync(auditDir, { recursive: true });
  appendFileSync(
    path.join(auditDir, "cli.jsonl"),
    `${JSON.stringify({ ts: new Date().toISOString(), tool: "requirement_submit", args: { id, title, priority }, ok: true })}\n`,
  );
  return emit(
    json,
    {
      ok: true,
      id,
      path: where,
      status: "proposed",
      ...(backup ? { backup } : {}),
      next: "提案已落盘（不改任何配置）；modu 侧评估 → 实现 → 打包 → 回填 accepted/rejected。",
    },
    0,
  );
}
