/**
 * 基准任务集与离线评估骨架（ai-harness.md §6.2/§7.6）。
 *
 * 一条任务 = **一句需求 + 结构期望**（不是逐字参考答案）。为什么不存全文参考答案：
 * 页面 spec 的合法解不唯一，逐字比对会把「另一个正确写法」判成错；结构期望（物料集合、
 * 根类型、轮数上限）能机器判到 L2，且对配方演进不敏感。
 *
 * 边界（诚实）：本模块只做「跑循环 + 打分」，**不发网络**——燃料由调用方注入。
 * 门禁层用 mock 燃料回放（零网络）；真模型评估是离线动作（`modu eval`，不进 CI）。
 */
import { type AiGenerate, runSpecLoop } from "./runner.ts";
import type { PageSpecV2 } from "../spec/types.ts";

export interface BenchmarkTask {
  id: string;
  /** 一句需求（与实施者实际输入同构） */
  prompt: string;
  expect: {
    /** 必须出现的物料 type（少一个就算没覆盖到需求） */
    materials?: string[];
    /** 根元素的 type */
    rootType?: string;
    /** 最多几轮收敛（超出算不达标） */
    maxRounds?: number;
  };
}

export interface TaskScore {
  id: string;
  ok: boolean;
  rounds: number;
  /** 不达标原因（人话；空数组 = 过） */
  problems: string[];
  /** 最后一轮校验错误（诊断用：没有它，「未收敛」等于没说） */
  lastErrors: string[];
}

/** 收集 spec 里用到的物料 type（含根） */
function materialTypes(spec: PageSpecV2): string[] {
  const types = new Set<string>();
  for (const element of Object.values(spec.elements ?? {})) {
    const type = (element as { type?: unknown })?.type;
    if (typeof type === "string") types.add(type);
  }
  return [...types];
}

/**
 * 给一次循环结果打分（L1/L2 的机器部分）：
 *  - 必须收敛（否则 L1 不过）；
 *  - 期望物料必须出现（需求覆盖）；
 *  - 根类型一致（结构没跑偏）；
 *  - 轮数不超过上限（弱模型门槛：修得太慢等于不能用）。
 */
export function scoreTask(
  task: BenchmarkTask,
  result: { ok: boolean; spec?: PageSpecV2; rounds: number; lastErrors?: string[] },
): TaskScore {
  const problems: string[] = [];
  if (!result.ok || !result.spec) {
    problems.push(`未收敛（${result.rounds} 轮）`);
    return { id: task.id, ok: false, rounds: result.rounds, problems, lastErrors: result.lastErrors ?? [] };
  }
  const types = materialTypes(result.spec);
  for (const material of task.expect.materials ?? []) {
    if (!types.includes(material)) problems.push(`期望物料缺失：${material}（实际：${types.join(",") || "空"}）`);
  }
  if (task.expect.rootType) {
    const root = (result.spec.elements?.[result.spec.root] as { type?: unknown } | undefined)?.type;
    if (root !== task.expect.rootType) problems.push(`根类型应为 ${task.expect.rootType}，实际 ${String(root)}`);
  }
  const maxRounds = task.expect.maxRounds;
  if (maxRounds !== undefined && result.rounds > maxRounds) problems.push(`收敛用 ${result.rounds} 轮（上限 ${maxRounds}）`);
  return { id: task.id, ok: problems.length === 0, rounds: result.rounds, problems, lastErrors: [] };
}

export interface BenchmarkRun {
  scores: TaskScore[];
  /** 通过率（0..1；任务集为空时按 0） */
  passRate: number;
  /** 平均收敛轮数（只统计已收敛的） */
  averageRounds: number;
  /** 首轮通过率（FPR）：rounds === 1 且 ok 的比例 */
  firstPassRate: number;
}

/** 逐条跑循环并打分（零网络：燃料由调用方注入） */
export async function runBenchmark(input: {
  tasks: BenchmarkTask[];
  generate: AiGenerate;
  maxRounds?: number;
  onTask?: (score: TaskScore) => void;
}): Promise<BenchmarkRun> {
  const scores: TaskScore[] = [];
  for (const task of input.tasks) {
    const loop = await runSpecLoop({ prompt: task.prompt, generate: input.generate, maxRounds: input.maxRounds });
    const score = scoreTask(task, loop);
    scores.push(score);
    input.onTask?.(score);
  }
  const passed = scores.filter((score) => score.ok).length;
  const converged = scores.filter((score) => score.rounds > 0 && score.problems.every((problem) => !problem.startsWith("未收敛")));
  const totalRounds = converged.reduce((sum, score) => sum + score.rounds, 0);
  return {
    scores,
    passRate: scores.length === 0 ? 0 : passed / scores.length,
    averageRounds: converged.length === 0 ? 0 : totalRounds / converged.length,
    firstPassRate: scores.length === 0 ? 0 : scores.filter((score) => score.ok && score.rounds === 1).length / scores.length,
  };
}
