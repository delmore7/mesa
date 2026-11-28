/**
 * 领域循环（ai-harness H2）：生成 → 提取 → 校验 → 修复回传 → 提案载荷。
 *
 * 为什么在 core 而不在 MCP：循环是**领域知识**（错误→修法），MCP / CLI / 将来的 cockpit 只是
 * 同一循环的三个驱动入口（ai-harness.md §3.1 五入口）。燃料（模型）由调用方注入——
 * 借宿主（host 自己跑）、借进程（A2A 委托）、直连（providers.chat）都只是换一个 `generate`，
 * 循环本身不认模型来源。
 *
 * 边界：本模块**不写文件、不发网络**。它只产出 `{ spec, rounds, firstErrors }`；
 * 落提案走 spec/proposal.ts 的 `submitSpecProposal`（同一闸门、同一保留策略），
 * 应用仍只走 applySpecFiles / `spec_apply`（铁律 4）。
 */
import { extractSpec } from "./extract.ts";
import type { ChatTurn } from "./providers.ts";
import { buildContextLines, buildRepairTurn, buildSystemPrompt } from "./prompt.ts";
import type { ResourceSchemaSummary } from "./prompt.ts";
import { validateSpecDraft } from "../spec/proposal.ts";
import type { PageSpecV2 } from "../spec/types.ts";

/** 燃料：一轮模型调用。宿主/进程/直连三种来源都收敛到这个签名（含流式回调，便于 UI 增量） */
export type AiGenerate = (turns: ChatTurn[], onDelta?: (partial: string) => void) => Promise<string>;

export interface SpecLoopInput {
  /** 人的一句话需求 */
  prompt: string;
  /** 燃料（必填；循环不猜模型、不读配置） */
  generate: AiGenerate;
  /** 用户勾选的资源 schema（只元数据，不含业务行） */
  resources?: ResourceSchemaSummary[];
  /** 迭代目标页：在既有 spec 上改，而不是重写 */
  targetSpec?: PageSpecV2;
  /** 最多几轮（默认 6，夹在 1..12；上限是「拒绝天级长循环」的显式边界） */
  maxRounds?: number;
  /** 每轮回调（UI 流式 / CLI 进度用）；循环自身不打印 */
  onRound?: (round: SpecRoundTrace) => void;
}

export interface SpecRoundTrace {
  round: number;
  /** 本轮模型输出原文（截断到 8KB，够落盘重放，不膨胀提案） */
  text: string;
  /** 本轮校验错误（空数组 = 通过；提取失败时是一条提取错误） */
  errors: string[];
}

export interface SpecLoopResult {
  ok: boolean;
  spec?: PageSpecV2;
  /** 实际用了几轮（成功时是收敛轮次，失败时等于 maxRounds） */
  rounds: number;
  /** 首轮错误（空 = 首轮就过；提案 meta 用它量化 FPR） */
  firstErrors: string[];
  /** 最后一轮错误（成功时为空） */
  lastErrors: string[];
  /** 每轮轨迹（截断后的文本 + 错误），供落盘/回放 */
  transcript: SpecRoundTrace[];
}

export const DEFAULT_MAX_ROUNDS = 6;
export const HARD_MAX_ROUNDS = 12;
const TRACE_TEXT_LIMIT = 8 * 1024;

function clampRounds(value: number | undefined): number {
  const raw = Number.isFinite(value) ? Math.trunc(value as number) : DEFAULT_MAX_ROUNDS;
  return Math.min(HARD_MAX_ROUNDS, Math.max(1, raw));
}

function clip(text: string): string {
  return text.length <= TRACE_TEXT_LIMIT ? text : `${text.slice(0, TRACE_TEXT_LIMIT)}\n…（截断 ${text.length - TRACE_TEXT_LIMIT} 字符）`;
}

/**
 * 跑一轮领域循环。
 *
 * 关键语义（与 ai-authoring.md 的 studio 闭环一致，只是把驱动方换成调用方）：
 *  - 首轮 = 系统提示词（含物料目录 + 骨架 + 示例）+ 上下文（资源 schema / 目标页）+ 用户一句话；
 *  - 每轮先 extract（容忍解说文字），再 validate（物料/属性/插槽/动作/信号）；
 *  - 不过就 `buildRepairTurn(errors)` 回传——修法是确定性查表，不让模型靠提示词重学；
 *  - 轮数用尽即失败，**不追加无界重试**（天级长循环是明确不做的 H4 地盘）。
 */
export async function runSpecLoop(input: SpecLoopInput): Promise<SpecLoopResult> {
  const maxRounds = clampRounds(input.maxRounds);
  const system = [buildSystemPrompt(), ...buildContextLines(input.resources ?? [], input.targetSpec)].join("\n");
  const turns: ChatTurn[] = [
    { role: "system", content: system },
    { role: "user", content: input.prompt },
  ];

  const transcript: SpecRoundTrace[] = [];
  let firstErrors: string[] = [];
  let lastErrors: string[] = [];

  for (let round = 1; round <= maxRounds; round += 1) {
    const text = await input.generate(turns);
    const extracted = extractSpec(text);
    let errors: string[] = [];
    if (extracted.error) {
      errors = [extracted.error];
    } else if (extracted.spec) {
      const verdict = validateSpecDraft(extracted.spec);
      errors = verdict.errors;
      if (verdict.ok) {
        const trace: SpecRoundTrace = { round, text: clip(text), errors: [] };
        transcript.push(trace);
        input.onRound?.(trace);
        return { ok: true, spec: extracted.spec, rounds: round, firstErrors, lastErrors: [], transcript };
      }
    } else {
      // extractSpec 的契约是「spec 或 error 二选一」，走到这里说明实现漂了
      errors = ["提取器没有返回 spec 也没有返回 error（实现漂移，检查 extract.ts）"];
    }

    if (round === 1) firstErrors = errors;
    lastErrors = errors;
    const trace: SpecRoundTrace = { round, text: clip(text), errors };
    transcript.push(trace);
    input.onRound?.(trace);
    if (round === maxRounds) break;

    turns.push({ role: "assistant", content: text });
    turns.push({ role: "user", content: buildRepairTurn(errors) });
  }

  return { ok: false, rounds: maxRounds, firstErrors, lastErrors, transcript };
}
