/**
 * `modu spec apply`：PageSpec v2 校验后写入 `.modu/specs/<id>.json`（备份 + 原子写）。
 * `modu spec list|get`：只读查看已落盘 spec（Pro MCP list_specs/get_spec 的 base 契约）。
 *
 * 与旧 MCP 的 spec_apply 共享同一个 validateSpec（catalog 注册顺序同 specValidateCli）；
 * 这里只负责单 spec 落盘，不处理 tests/ChangeSet（测试工件与人工过目属于后续动作）。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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

function specHash(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function listSpecs(dir: string, json: boolean): number {
  const specsDir = path.join(dir, ".modu", "specs");
  if (!existsSync(specsDir)) {
    if (json) console.log(JSON.stringify({ ok: true, specs: [], problems: [] }, null, 2));
    else console.log("specs：空");
    return 0;
  }
  const specs: Array<Record<string, unknown>> = [];
  const problems: string[] = [];
  for (const name of readdirSync(specsDir).filter((item) => item.endsWith(".json")).sort()) {
    const file = path.join(specsDir, name);
    try {
      const spec = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown; title?: unknown };
      const id = typeof spec.id === "string" ? spec.id : name.replace(/\.json$/, "");
      specs.push({ id, title: typeof spec.title === "string" ? spec.title : id, file: path.relative(dir, file), hash: specHash(file), bytes: readFileSync(file).length });
    } catch (error) {
      problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (json) console.log(JSON.stringify({ ok: problems.length === 0, specs, problems }, null, 2));
  else for (const spec of specs) console.log(`${String(spec.id)} · ${String(spec.title)} · ${String(spec.file)}`);
  return problems.length === 0 ? 0 : 1;
}

function getSpec(dir: string, id: string | undefined, json: boolean): number {
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    if (json) console.log(JSON.stringify({ ok: false, error: "spec id 非法" }, null, 2));
    else console.error("✗ spec id 非法");
    return 2;
  }
  const file = path.join(dir, ".modu", "specs", `${id}.json`);
  if (!existsSync(file)) {
    if (json) console.log(JSON.stringify({ ok: false, error: "SPEC_NOT_FOUND", id }, null, 2));
    else console.error(`✗ spec 不存在：${id}`);
    return 1;
  }
  try {
    const text = readFileSync(file, "utf8");
    const spec = JSON.parse(text);
    if (json) console.log(JSON.stringify({ ok: true, id, file: path.relative(dir, file), hash: specHash(file), spec }, null, 2));
    else console.log(text);
    return 0;
  } catch (error) {
    if (json) console.log(JSON.stringify({ ok: false, error: "SPEC_INVALID", id, message: error instanceof Error ? error.message : String(error) }, null, 2));
    else console.error(`✗ spec 解析失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export async function runSpec(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dry = argv.includes("--dry");
  const dir = projectDir(argv);
  if (argv[0] === "list") return listSpecs(dir, json);
  if (argv[0] === "get") return getSpec(dir, argv[1] && !argv[1].startsWith("--") ? argv[1] : undefined, json);
  if (argv[0] !== "apply") {
    console.error("用法：modu spec <apply --file <json|-> [--dry] | list | get <id>> --project <目录> [--json]");
    return 2;
  }
  const file = flag(argv, "file");
  if (!file) return emit(json, { ok: false, error: "缺 --file" }, 2);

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
