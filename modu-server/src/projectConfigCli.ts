/**
 * `modu menu replace` / `modu datasource upsert`：基础 CLI 的项目配置写通道。
 *
 * 与旧 MCP 的 menu_replace / datasource_upsert 同一语义：先校验（contracts 实现），
 * 覆盖前备份到 `.modu/.backup/<kind>/`，临时文件 + rename 原子写；校验失败整批拒绝。
 * 这是 Pro 编排 `.modu/` 的 CLI 入口（单一写者：Pro 不直接写配置文件）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { validateMenuItems } from "@modu/core/lowcode/menuSchema.ts";
import { validateDescriptorInput } from "@modu/core/datasources/operations.ts";

export function flag(argv: string[], name: string): string {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : "";
}

export function readInput(file: string): unknown {
  const text = file === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(process.cwd(), file), "utf8");
  return JSON.parse(text);
}

export function projectDir(argv: string[]): string {
  return path.resolve(process.cwd(), flag(argv, "project") || process.cwd());
}

function backupBefore(file: string, kind: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const dir = path.join(path.dirname(file), ".backup", kind);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(dir, `${stamp}-${path.basename(file)}`);
  writeFileSync(target, readFileSync(file, "utf8"), "utf8");
  return target;
}

export function writeAtomic(file: string, value: unknown, kind: string): string | undefined {
  mkdirSync(path.dirname(file), { recursive: true });
  const backup = backupBefore(file, kind);
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, file);
  return backup;
}

function emit(json: boolean, payload: Record<string, unknown>, code: number): number {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else if (payload.ok) console.log(`✓ ${String(payload.where ?? "")}`);
  else {
    console.error(`✗ ${String(payload.error ?? "失败")}`);
    for (const error of (payload.errors as string[] | undefined) ?? []) console.error(`  - ${error}`);
  }
  return code;
}

export async function runMenu(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dry = argv.includes("--dry");
  if (argv[0] !== "replace") {
    console.error("用法：modu menu replace --project <目录> --file <json|-> [--dry] [--json]");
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
  const verdict = validateMenuItems(raw);
  if (!verdict.ok) return emit(json, { ok: false, error: "menus 未通过结构校验", errors: verdict.errors }, 1);

  const where = path.join(dir, ".modu", "menus.json");
  if (dry) return emit(json, { ok: true, dry: true, count: verdict.items?.length ?? 0, where }, 0);
  const backup = writeAtomic(where, verdict.items ?? [], "menu");
  return emit(json, { ok: true, count: verdict.items?.length ?? 0, where, ...(backup ? { backup } : {}) }, 0);
}

export async function runDatasource(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dry = argv.includes("--dry");
  if (argv[0] !== "upsert") {
    console.error("用法：modu datasource upsert --project <目录> --file <json|-> [--dry] [--json]");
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
  const input = raw && typeof raw === "object" && !Array.isArray(raw) && "descriptor" in raw
    ? (raw as { descriptor: unknown }).descriptor
    : raw;
  const verdict = validateDescriptorInput(input);
  if (!verdict.ok) return emit(json, { ok: false, error: "descriptor 未通过校验", errors: verdict.errors }, 1);

  const where = path.join(dir, ".modu", "datasources.json");
  const current = existsSync(where) ? JSON.parse(readFileSync(where, "utf8")) : [];
  const list = Array.isArray(current) ? current : Array.isArray(current?.datasources) ? current.datasources : [];
  const next = [...list];
  const index = next.findIndex((item) => item && typeof item === "object" && (item as { id?: unknown }).id === verdict.value?.id);
  if (index >= 0) next[index] = { ...next[index], ...verdict.value };
  else if (verdict.value) next.push(verdict.value);

  if (dry) {
    return emit(json, { ok: true, dry: true, id: verdict.value?.id, kind: verdict.value?.kind, readOnly: verdict.value?.readOnly, notices: verdict.notices, where }, 0);
  }
  const backup = writeAtomic(where, next, "datasource");
  return emit(json, { ok: true, id: verdict.value?.id, kind: verdict.value?.kind, readOnly: verdict.value?.readOnly, notices: verdict.notices, where, ...(backup ? { backup } : {}) }, 0);
}
