/**
 * 逻辑文件：rules / machines / commands / integrations 四键 + expressions 函数集
 * （functions.json）。functions 不是可写逻辑键（没有 override / 写通道），
 * 但校验与运行都必须看见它——表达式会直接调用其中函数。
 *
 * 为什么单独一层：`modu check`（CLI）与 MCP `logic_apply`（写通道）必须用**同一套判定**，
 * 而且都不能拖进 PGlite / 业务库依赖。这里只做文件读取、信封识别与 `validateLogic` 调用。
 *
 * 两种物理布局，**语义完全等价**（docs/requirements/logic-write-and-check.md §1b）：
 *   ① 单文件 `.modu/rules.json`（裸数组，或 `{version, rules:[...]}` 信封）
 *   ② 目录   `.modu/rules/<module>.json`（每个文件同上形态，按文件名字典序拼接）
 *
 * 不变式：**id 是身份，文件只是布局**。把一条规则从 `task.json` 挪到 `ops.json` 不改变任何
 * 语义，只改变 diff 落在哪个文件；文件名也可以手工改。所以布局可以按模块重排，而**不可能**
 * 让行为漂移——这是拆分安全的唯一前提，也是它比「模块注册表」便宜的原因。
 * 两种形态同时存在时**拒绝**（不静默合并）：否则「我改了 rules.json 却没生效」无从排查。
 *
 * 纪律：不写文件（写由调用方负责原子替换 + 备份 + 审计）。
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LogicBundle } from "@modu/core/logic/types.ts";
import { validateLogic } from "@modu/core/logic/validate.ts";
import { setWasmBytesLoader } from "@modu/core/mbel/kernel.ts";
import { ensureMbel } from "@modu/core/mbel/bridge.ts";

const LOGIC_FILES: Array<[keyof LogicBundle, string]> = [
  ["rules", "rules.json"],
  ["machines", "machines.json"],
  ["commands", "commands.json"],
  ["integrations", "integrations.json"],
];

export type LogicKind = keyof LogicBundle;

/** 可以目录化的逻辑键（目录名与逻辑键同名：`.modu/rules/` 等） */
export const LOGIC_KINDS: LogicKind[] = ["rules", "machines", "commands", "integrations"];

/** 模块名取不到时的兜底文件名（`_misc.json`），显式可见，不假装知道归属 */
const MODULE_FALLBACK = "_misc";

export interface KindPlacement {
  /** 目录形态下的文件名（`task.json`）；单文件形态是 `rules.json` */
  file: string;
  entries: unknown[];
}

export interface KindRead {
  entries: unknown[];
  source: "file" | "dir" | "none";
  /** 单文件形态的原始 JSON（保留信封里的其他键，写回时要用）；目录形态为 undefined */
  raw?: unknown;
  /** 条目到文件的映射（写回按 id 归位，尊重手工挪动/改名） */
  placement: KindPlacement[];
  problems: string[];
}

export interface ReadLogicResult {
  bundle: LogicBundle;
  /** 每个文件的原始 JSON（保留信封里的其他键，写回时要用）；functions 只读 */
  raw: Partial<Record<LogicKind | "functions", unknown>>;
  problems: string[];
}

/** 表达式函数文件（MBEL functions file v1；约定位置 `.modu/logic/functions.json`） */
const FUNCTIONS_FILE = "logic/functions.json";

let kernelReady = false;

/** 加载 MBEL vendor wasm（与 logicService.injectMbelKernel 同一组候选路径） */
export function initMbelForValidation(): void {
  if (kernelReady) return;
  const candidates: string[] = [];
  try {
    const require = createRequire(import.meta.url);
    const keysTs = require.resolve("@modu/core/config/keys.ts");
    candidates.push(path.join(path.dirname(path.dirname(keysTs)), "mbel", "vendor", "mbel-0.5.0.wasm"));
  } catch {
    /* 产物态解析不到 @modu/core */
  }
  candidates.push(path.join(path.dirname(fileURLToPath(import.meta.url)), "mbel-vendor", "mbel-0.5.0.wasm"));
  candidates.push(path.join(path.dirname(fileURLToPath(import.meta.url)), "mbel-0.5.0.wasm"));
  const wasmPath = candidates.find((candidate) => existsSync(candidate));
  if (!wasmPath) {
    throw new Error("找不到 MBEL vendor wasm（源码态需 node_modules/@modu/core；产物态需 dist/mbel-vendor/）");
  }
  setWasmBytesLoader(() => readFileSync(wasmPath));
  kernelReady = true;
}

/** 条目 id（逻辑条目一律按 id 寻址；没有 id 的交给 validateLogic 报） */
export function entryId(entry: unknown): string | undefined {
  const id = (entry as { id?: unknown })?.id;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * 模块名：id 的第二段（`lab.task.create` → `task`；`lab.person-check` → `person`）。
 *
 * 刻意只做「取第二段 + 文件名安全化」这一条规则：不维护模块清单、不做依赖图。
 * 判错的代价被压到最低——文件名只是布局，手工改名立即生效，语义不受影响。
 */
export function moduleOfId(id: string | undefined): string {
  const tokens = String(id ?? "")
    .split(/[._\-\s]+/u)
    .filter(Boolean);
  const raw = tokens.length >= 2 ? tokens[1] : "";
  const safe = raw.replace(/[^A-Za-z0-9_-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return safe || MODULE_FALLBACK;
}

/** 单文件与目录里的条目列表：裸数组，或同名数组字段的信封 */
function asEntryList(parsed: unknown, kind: string, label: string, problems: string[]): unknown[] | undefined {
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown>)?.[kind])
      ? ((parsed as Record<string, unknown>)[kind] as unknown[])
      : undefined;
  if (!list) {
    problems.push(`${label} 既不是数组，也没有 \`${kind}\` 数组字段（形如 {"version":1,"${kind}":[...]}）`);
  }
  return list;
}

/**
 * 读某一逻辑键（单文件或目录）。坏文件收进 problems，不抛——由调用方决定「报」还是「拒」。
 */
export function readKind(projectDir: string, kind: LogicKind): KindRead {
  const moduDir = path.join(projectDir, ".modu");
  const file = `${kind}.json`;
  const single = path.join(moduDir, file);
  const dir = path.join(moduDir, kind);
  const problems: string[] = [];
  const hasFile = existsSync(single);
  const hasDir = existsSync(dir);

  if (hasFile && hasDir) {
    return {
      entries: [],
      source: "none",
      placement: [],
      problems: [`.modu/${file} 与 .modu/${kind}/ 同时存在：二选一（拒绝静默合并，否则改了不生效）`],
    };
  }

  if (hasDir) {
    const placement: KindPlacement[] = [];
    for (const name of readdirSync(dir)
      .filter((entry) => entry.endsWith(".json"))
      .sort()) {
      const label = `.modu/${kind}/${name}`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as unknown;
      } catch (error) {
        problems.push(`${label} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const list = asEntryList(parsed, kind, label, problems);
      if (list) placement.push({ file: name, entries: list });
    }
    return { entries: placement.flatMap((part) => part.entries), source: "dir", placement, problems };
  }

  if (!hasFile) return { entries: [], source: "none", placement: [], problems: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(single, "utf8")) as unknown;
  } catch (error) {
    return {
      entries: [],
      source: "file",
      placement: [],
      problems: [`.modu/${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const list = asEntryList(parsed, kind, `.modu/${file}`, problems);
  const entries = list ?? [];
  return { entries, source: "file", raw: parsed, placement: [{ file, entries }], problems };
}

/** 读 `.modu/` 的逻辑四键（单文件或目录）；坏文件 → problems（不抛，交给调用方报） */
export function readLogic(projectDir: string): ReadLogicResult {
  const moduDir = path.join(projectDir, ".modu");
  const bundle: LogicBundle = { rules: [], machines: [], commands: [], integrations: [] };
  const raw: Partial<Record<LogicKind | "functions", unknown>> = {};
  const problems: string[] = [];

  for (const [kind] of LOGIC_FILES) {
    const read = readKind(projectDir, kind);
    problems.push(...read.problems);
    if (read.source === "none") continue;
    raw[kind] = read.raw;
    (bundle[kind] as unknown[]) = read.entries;
  }

  // functions.json：只做形状装载；名称/参数/body 的引擎级校验留给 validateLogic
  // （那里内核已就绪，且能把错误收进统一报告）。目录形态不适用（函数集是单文件）。
  const functionsFile = path.join(moduDir, FUNCTIONS_FILE);
  if (existsSync(functionsFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(functionsFile, "utf8"));
    } catch (error) {
      problems.push(`.modu/${FUNCTIONS_FILE} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
      return { bundle, raw, problems };
    }
    raw.functions = parsed;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as Record<string, unknown>)?.functions)
        ? ((parsed as Record<string, unknown>).functions as unknown[])
        : undefined;
    if (!list) {
      problems.push(`.modu/${FUNCTIONS_FILE} 既不是数组，也没有 \`functions\` 数组字段（形如 {"version":1,"functions":[...]}）`);
    } else {
      bundle.functions = list as LogicBundle["functions"];
    }
  }
  return { bundle, raw, problems };
}

/**
 * 按 id 增量合并（upsert):已存在的 id 原地替换（保序）、新的追加、deleteIds 删除。
 *
 * 存在的理由：`logic_apply` 的整体替换语义让「加一条规则」必须回写全部条目
 * （lab-compliance 规模 = 单次 35k token）。条目级增量把写入量压回「改了多少写多少」。
 */
export function mergeById(
  current: unknown[],
  upsert: unknown[],
  deleteIds: string[] = [],
): { entries: unknown[]; problems: string[] } {
  const problems: string[] = [];
  const next = current.slice();
  const at = new Map<string, number>();
  next.forEach((entry, index) => {
    const id = entryId(entry);
    if (id && !at.has(id)) at.set(id, index);
  });
  upsert.forEach((entry, index) => {
    const id = entryId(entry);
    if (!id) {
      problems.push(`content[${index}] 缺 id（upsert 按 id 归位）`);
      return;
    }
    const slot = at.get(id);
    if (slot === undefined) {
      at.set(id, next.length);
      next.push(entry);
    } else {
      next[slot] = entry;
    }
  });
  const doomed = new Set(deleteIds);
  const missing = deleteIds.filter((id) => !at.has(id));
  if (missing.length > 0) problems.push(`deleteIds 里有不存在的 id：${missing.slice(0, 5).join("、")}`);
  return {
    entries: next.filter((entry) => {
      const id = entryId(entry);
      return !(id && doomed.has(id));
    }),
    problems,
  };
}

/** 条目落哪个文件：已存在的 id 留在原文件（尊重手工挪动/改名），新 id 按模块名归位 */
function planByModule(
  entries: unknown[],
  placement: KindPlacement[],
): Array<{ file: string; entries: unknown[] }> {
  const owner = new Map<string, string>();
  for (const part of placement) {
    for (const entry of part.entries) {
      const id = entryId(entry);
      if (id && !owner.has(id)) owner.set(id, part.file);
    }
  }
  const buckets = new Map<string, unknown[]>();
  for (const entry of entries) {
    const id = entryId(entry);
    const file = (id && owner.get(id)) || `${moduleOfId(id)}.json`;
    const bucket = buckets.get(file);
    if (bucket) bucket.push(entry);
    else buckets.set(file, [entry]);
  }
  return [...buckets.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([file, list]) => ({ file, entries: list }));
}

export interface KindWrite {
  /** 相对 `.modu/` 的路径（`rules.json` 或 `rules/task.json`） */
  rel: string;
  value: unknown;
  /** 内容未变则跳过写盘（保住 mtime → 不触发配置热重载） */
  changed: boolean;
  /**
   * 目录形态下**最后一个条目被删掉**的模块文件：写通道要先备份再删。
   *
   * 不能留一个空文件了事——那不是「删干净了」，磁盘上还可能留着旧内容（若写通道跳过它），
   * 下一次读取会把被删的条目读回来。删除必须落到文件消失或内容变空，二者都得写盘。
   */
  remove?: boolean;
}

/**
 * 规划某一逻辑键的落盘：目录形态按模块拆文件（只写变化的文件）；单文件形态保持信封
 * （`version`/`note` 等键不被写穿）。
 *
 * `layout` 是**目标**布局而不是现状：`layout:"dir"` 时即使当前是单文件也按模块重排
 * （单文件里没有「条目属于哪个文件」的信息，只能按 id 重新归位）。
 * 纯规划，不写盘——调用方拿 `KindWrite[]` 自己备份 + 原子替换 + 审计。
 */
export function planKindWrite(kind: LogicKind, current: KindRead, entries: unknown[], layout: "file" | "dir"): KindWrite[] {
  if (layout === "dir") {
    // 目录形态才谈「条目原来在哪个文件」；从单文件迁过来时一律按模块归位
    const placement = current.source === "dir" ? current.placement : [];
    const planned = planByModule(entries, placement);
    const writes: KindWrite[] = planned.map((part) => {
      const before = placement.find((item) => item.file === part.file)?.entries;
      return {
        rel: `${kind}/${part.file}`,
        value: part.entries,
        changed: JSON.stringify(before ?? null) !== JSON.stringify(part.entries),
      };
    });
    /*
     * 被清空的模块文件必须显式回收：条目删光的文件不会出现在计划里，
     * 如果就这么结束，磁盘上那一份仍然带着被删的条目 —— 表现为「删了但有没删」。
     */
    for (const part of placement) {
      if (planned.some((item) => item.file === part.file)) continue;
      if (part.entries.length === 0) continue;
      writes.push({ rel: `${kind}/${part.file}`, value: [], changed: true, remove: true });
    }
    return writes.sort((left, right) => left.rel.localeCompare(right.rel));
  }
  const existing = current.raw;
  const value =
    existing === undefined || Array.isArray(existing)
      ? entries
      : { ...(existing as Record<string, unknown>), [kind]: entries };
  // 单文件形态每次都整文件替换（与改造前一致），信封键在 value 里已保留
  return [{ rel: `${kind}.json`, value, changed: true }];
}

/** 候选校验：传入「某一种逻辑被替换后」的完整 bundle */
export async function validateBundle(
  bundle: LogicBundle,
  options: {
    models?: ReadonlySet<string>;
    plugins?: ReadonlySet<string>;
    pluginFiles?: ReadonlySet<string>;
    pluginDisabled?: ReadonlySet<string>;
  } = {},
): Promise<{ errors: string[]; warnings: string[] }> {
  initMbelForValidation();
  await ensureMbel();
  const report = await validateLogic(bundle, options);
  return {
    errors: report.errors.map((issue) => `[${issue.code}] ${issue.message}`),
    warnings: report.warnings.map((issue) => `[${issue.code}] ${issue.message}`),
  };
}
