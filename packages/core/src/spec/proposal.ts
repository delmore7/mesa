/**
 * spec 提案的提交闸门（MCP 与 CLI 共用的同一份不变量）。
 *
 * 背景（ai-harness.md P1a）：`submit_spec` 的「校验拒收 + 落 `.modu/proposals/` + 只留最近 N 份」
 * 原先只活在 scripts/modu-mcp-service.mjs 里。`modu generate` 内循环要同一套规则时只能复制，
 * 而「拒收条件分叉」正是铁律 4 最怕的东西。本模块把**策略**（拒收条件、记录形状、保留份数）
 * 与 **io** 分开：策略在这里，io 由载体注入（Node fs / 测试内存），与 apply.ts 的 SpecApplyIo
 * 同一手法（core 不 import node 模块，浏览器侧仍可安全打包）。
 *
 * 边界：**只写提案**（`.modu/proposals/<id>.json`），不写配置、不应用。「校验 → diff → 应用」
 * 里的应用仍只走 applySpecFiles / `spec_apply`（铁律 4）。
 */
import { validateSpec } from "./catalog.ts";
import { isPageSpecV2 } from "./types.ts";

/** 提案保留份数（按 mtime 取最新 N 份；与原 MCP 实现的 MAX_PROPOSALS 一致） */
export const DEFAULT_MAX_PROPOSALS = 20;

/** 提案目录 io：目录/文件名由调用方给，路径拼接留在 io 里（core 不持有 node:path） */
export interface SpecProposalIo {
  ensureDir(dir: string): void;
  writeFile(dir: string, name: string, content: string): void;
  list(dir: string): { name: string; mtimeMs: number }[];
  remove(dir: string, name: string): void;
}

export interface SpecDraftVerdict {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/** 只校验、不落盘：validate_spec 工具与提交闸门共用（同一份判定，不许两套） */
export function validateSpecDraft(spec: unknown): SpecDraftVerdict {
  if (!isPageSpecV2(spec)) {
    return { ok: false, errors: ["不是 PageSpec v2 结构（需要 version:2 / id / root / elements）"], warnings: [] };
  }
  const { errors, warnings } = validateSpec(spec);
  return { ok: errors.length === 0, errors, warnings };
}

export interface SanitizedTests {
  value?: unknown[];
  invalid?: string;
}

/** 测试工件形状闸门：只判「有没有 target.id」，完整性由载体注入的 validateTests 判 */
export function sanitizeProposalTests(tests: unknown): SanitizedTests | undefined {
  if (tests === undefined) return undefined;
  if (!Array.isArray(tests)) return { invalid: "tests 必须是数组" };
  for (const item of tests) {
    const target = (item as { target?: { id?: unknown } })?.target;
    if (!item || typeof item !== "object" || !target || typeof target.id !== "string") {
      return { invalid: "每个测试工件必须有 target.id（rule/machine/expression/command/page/scenario）" };
    }
  }
  return { value: tests };
}

/** 提案元数据（ai-harness §6.3：提案文件即遥测，零埋点） */
export interface SpecProposalMeta {
  /** 谁驱动的这次生成：宿主会话 / CLI 内循环 / 人工 */
  source?: "host" | "cli" | "manual";
  /** 收敛用了多少轮（人工提交不填） */
  rounds?: number;
  /** 首轮校验错误（量化 FPR：空数组 = 首轮就过） */
  firstErrors?: string[];
}

export interface SubmitSpecProposalInput {
  /** 提案目录（调用方拼好，通常是 <项目>/.modu/proposals） */
  proposalDir: string;
  spec: unknown;
  note?: string;
  tests?: unknown;
  /** 保留份数，缺省 DEFAULT_MAX_PROPOSALS */
  maxProposals?: number;
  io: SpecProposalIo;
  /** 提案元数据（可选；缺省不写，保持既有提案文件形状） */
  meta?: SpecProposalMeta;
  /** 提交时间（可注入，便于确定性测试） */
  now?: string;
}

export interface SubmitSpecProposalResult {
  accepted: boolean;
  ok: boolean;
  errors: string[];
  warnings: string[];
  proposalId?: string;
  /** 写入的提案文件名（相对 proposalDir） */
  file?: string;
}

/**
 * 提交一份 spec 提案：校验 → 测试形状 → 落盘 → 修剪。
 *
 * 顺序与 applySpecFiles 同一条纪律：**先全部校验，后写入**——校验不过时不产生任何文件。
 * 拒收只返回 errors/warnings；人话提示（hint）与传输细节（fetch 地址）由载体补。
 */
export function submitSpecProposal(input: SubmitSpecProposalInput): SubmitSpecProposalResult {
  const verdict = validateSpecDraft(input.spec);
  if (!verdict.ok) {
    return { accepted: false, ok: false, errors: verdict.errors, warnings: verdict.warnings };
  }
  const cleanTests = sanitizeProposalTests(input.tests);
  if (cleanTests?.invalid) {
    return { accepted: false, ok: false, errors: [cleanTests.invalid], warnings: [] };
  }

  const spec = input.spec as { id: string };
  const record = {
    id: spec.id,
    submittedAt: input.now ?? new Date().toISOString(),
    note: input.note || undefined,
    spec: input.spec,
    tests: cleanTests ? cleanTests.value : undefined,
    meta: input.meta,
  };
  const file = `${spec.id}.json`;
  input.io.ensureDir(input.proposalDir);
  input.io.writeFile(input.proposalDir, file, JSON.stringify(record, null, 2));

  // 只留最近 N 份（按修改时间；同 mtime 时按文件名稳定排序，避免修剪结果抖动）
  const keep = input.maxProposals ?? DEFAULT_MAX_PROPOSALS;
  const files = input.io
    .list(input.proposalDir)
    .filter((item) => item.name.endsWith(".json"))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  for (const item of files.slice(Math.max(0, keep))) input.io.remove(input.proposalDir, item.name);

  return { accepted: true, ok: true, errors: [], warnings: [], proposalId: spec.id, file };
}
