/**
 * `modu logic apply`：替换一个逻辑键（rules / machines / commands / integrations）。
 *
 * 校验走与 serve 同一份 validateBundle（readLogic 合并当前项目后整体校验）；
 * 写盘按现有布局（单文件/目录）用 planKindWrite 规划，备份 + 原子替换。
 * 这是 Pro 编排逻辑配置的 CLI 写通道（不直接改 .modu/）。
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { flag, projectDir, readInput } from "./projectConfigCli.ts";
import { LOGIC_KINDS, planKindWrite, readKind, readLogic, validateBundle, type LogicKind } from "./logicFiles.ts";
import type { LogicBundle } from "@modu/core/logic/types.ts";

const VALID = new Set<string>(LOGIC_KINDS);

function backup(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const dir = path.join(path.dirname(file), ".backup", "logic");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(dir, `${stamp}-${path.basename(file)}`);
  copyFileSync(file, target);
  return target;
}

function emit(json: boolean, payload: Record<string, unknown>, code: number): number {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else if (payload.ok) console.log(`✓ logic ${String(payload.kind)}（${String(payload.layout)}）${payload.dry ? " · dry-run" : ""}`);
  else {
    console.error(`✗ ${String(payload.error ?? "失败")}`);
    for (const error of (payload.errors as string[] | undefined) ?? []) console.error(`  - ${error}`);
  }
  return code;
}

export async function runLogic(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dry = argv.includes("--dry");
  if (argv[0] !== "apply") {
    console.error("用法：modu logic apply --project <目录> --kind rules|machines|commands|integrations --file <json|-> [--dry] [--json]");
    return 2;
  }
  const kind = flag(argv, "kind");
  if (!kind || !VALID.has(kind)) {
    return emit(json, { ok: false, error: `--kind 必须是 ${LOGIC_KINDS.join(" / ")}` }, 2);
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
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>)[kind])
      ? ((raw as Record<string, unknown>)[kind] as unknown[])
      : undefined;
  if (!entries) {
    return emit(json, { ok: false, error: `文件必须是数组，或含 ${kind} 数组字段的对象` }, 1);
  }

  const currentLogic = readLogic(dir);
  if (currentLogic.problems.length > 0) {
    return emit(json, { ok: false, error: "现有逻辑文件读取失败，拒绝覆盖", errors: currentLogic.problems }, 1);
  }
  const current = readKind(dir, kind as LogicKind);
  const bundle = { ...currentLogic.bundle, [kind as LogicKind]: entries } as LogicBundle;
  const verdict = await validateBundle(bundle);
  if (verdict.errors.length > 0) {
    return emit(json, { ok: false, error: "logic 未通过校验，未写入任何文件", errors: verdict.errors, warnings: verdict.warnings }, 1);
  }

  const layout = current.source === "dir" ? "dir" : "file";
  const plan = planKindWrite(kind as LogicKind, current, entries, layout);
  const written: string[] = [];
  const backups: string[] = [];
  for (const item of plan) {
    const target = path.join(dir, ".modu", item.rel);
    if (!item.changed) continue;
    if (dry) {
      written.push(item.rel);
      continue;
    }
    const saved = backup(target);
    if (saved) backups.push(saved);
    if (item.remove) {
      rmSync(target, { force: true });
    } else {
      mkdirSync(path.dirname(target), { recursive: true });
      const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(temp, `${JSON.stringify(item.value, null, 2)}\n`, "utf8");
      renameSync(temp, target);
    }
    written.push(item.rel);
  }
  return emit(json, { ok: true, kind, layout, dry, written, backups, warnings: verdict.warnings }, 0);
}
