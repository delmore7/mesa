/**
 * `modu proposal submit`：提案（ChangeSet）的 CLI 落盘通道。
 *
 * 只写 `.modu/proposals/<id>.json` + `.modu/audit/admin.jsonl`；不应用配置。
 * 应用/回滚仍是 `modu change apply|rollback`（人工确认）。MCP 的提案工具可走这里，
 * 从而把「直接 apply」与「先交提案」分开。
 */
import { appendProposalAudit, createProposal } from "./proposalStore.ts";
import { flag, projectDir, readInput } from "./projectConfigCli.ts";

function emit(json: boolean, payload: Record<string, unknown>, code: number): number {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else if (payload.ok) console.log(`✓ 提案 ${String(payload.id)} → ${String(payload.path)}`);
  else {
    console.error(`✗ ${String(payload.error ?? "提案被拒绝")}`);
    for (const problem of (payload.problems as string[] | undefined) ?? []) console.error(`  - ${problem}`);
  }
  return code;
}

export async function runProposal(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv[0] !== "submit") {
    console.error("用法：modu proposal submit --project <目录> --file <changeset.json|-> [--json]");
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
  const result = createProposal(dir, raw);
  const id = (raw as { id?: unknown })?.id;
  const idText = typeof id === "string" ? id : "unknown";
  appendProposalAudit(dir, {
    ts: new Date().toISOString(),
    action: "proposal.submit",
    actor: "cli",
    project: dir,
    entity: "proposal",
    entityId: idText,
    changeSetId: idText,
    ...(result.changeSet?.status ? { to: result.changeSet.status } : {}),
    summary: typeof (raw as { title?: unknown })?.title === "string" ? String((raw as { title: string }).title) : "proposal",
    result: result.ok ? "ok" : "rejected",
    code: result.status,
    ...(result.ok ? {} : { reason: result.problems.join("；").slice(0, 500) }),
  });
  if (!result.ok) {
    return emit(json, { ok: false, code: result.status, error: "提案被拒绝", problems: result.problems }, 1);
  }
  return emit(json, { ok: true, id: result.changeSet?.id, status: result.changeSet?.status, path: result.path }, 0);
}
