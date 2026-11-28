/**
 * `modu spec apply`：PageSpec v2 校验后写入 `.modu/specs/<id>.json`（备份 + 原子写）。
 *
 * 与旧 MCP 的 spec_apply 共享同一个 validateSpec（catalog 注册顺序同 specValidateCli）；
 * 这里只负责单 spec 落盘，不处理 tests/ChangeSet（测试工件与人工过目属于后续动作）。
 */
import path from "node:path";
import { validateSpec } from "@modu/core/spec/catalog.ts";
import "@modu/core/spec/contracts/index.ts";
import "@modu/core/pages/materials/refineContracts.ts";
import { flag, projectDir, readInput, writeAtomic } from "./projectConfigCli.ts";

function emit(json: boolean, payload: Record<string, unknown>, code: number): number {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else if (payload.ok) console.log(`✓ ${String(payload.where ?? "")}`);
  else {
    console.error(`✗ ${String(payload.error ?? "失败")}`);
    for (const error of (payload.errors as string[] | undefined) ?? []) console.error(`  - ${error}`);
  }
  return code;
}

export async function runSpec(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dry = argv.includes("--dry");
  if (argv[0] !== "apply") {
    console.error("用法：modu spec apply --project <目录> --file <json|-> [--dry] [--json]");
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
  const spec = raw && typeof raw === "object" && !Array.isArray(raw) && "spec" in raw
    ? (raw as { spec: unknown }).spec
    : raw;
  const verdict = validateSpec(spec as never);
  if (verdict.errors.length > 0) {
    return emit(json, { ok: false, error: "spec 未通过校验", errors: verdict.errors, warnings: verdict.warnings }, 1);
  }
  const id = (spec as { id?: unknown })?.id;
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    return emit(json, { ok: false, error: "spec.id 缺失或含非法字符（允许字母数字 . _ -）" }, 1);
  }

  const where = path.join(dir, ".modu", "specs", `${id}.json`);
  if (dry) return emit(json, { ok: true, dry: true, id, where, warnings: verdict.warnings }, 0);
  const backup = writeAtomic(where, spec, "page");
  return emit(json, { ok: true, id, where, warnings: verdict.warnings, ...(backup ? { backup } : {}) }, 0);
}
