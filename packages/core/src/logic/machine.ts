/**
 * 状态机（business-logic.md §3.3）：流转是一等公民，状态图就是验收依据。
 *
 * `availableTransitions` 是页面按钮显隐的数据源（workbench 只呈现，不承载权威逻辑）；
 * 权威的流转校验在服务端命令管道里（transition 校验插在 validate 之后、persist 之前）。
 * guard 求值用同一 MBEL 内核——同一表达式三端一个语义。
 */
import { evalMbelSync } from "../mbel/bridge.ts";
import type { MbelFunctions } from "../mbel/functions.ts";
import type { MachineTransition, StateMachineSpec } from "./types.ts";

/** 当前状态下可用的事件（按钮显隐只渲染这些） */
export function transitionEvents(machine: StateMachineSpec, from: string): string[] {
  const seen = new Set<string>();
  for (const transition of machine.transitions) {
    if (transition.from.includes(from)) seen.add(transition.event);
  }
  return [...seen];
}

/** 可用流转（顺序保持 spec 声明序）。guard 由调用方给 env 后过滤 */
export function availableTransitions(
  machine: StateMachineSpec,
  from: string,
  env: Record<string, unknown> = {},
  functions?: MbelFunctions | null,
): MachineTransition[] {
  return machine.transitions.filter(
    (transition) =>
      transition.from.includes(from) &&
      (transition.guard ? evalMbelSync(transition.guard, env, functions) === true : true),
  );
}

/** 流转合法性（权威执行位置在服务端；前端同函数仅用于预览/显隐） */
export function resolveTransition(
  machine: StateMachineSpec,
  from: string,
  event: string,
  env: Record<string, unknown> = {},
  functions?: MbelFunctions | null,
): { to: string; transition: MachineTransition } {
  const candidate = machine.transitions.find(
    (transition) => transition.from.includes(from) && transition.event === event,
  );
  if (!candidate) {
    throw new Error(
      `状态机 ${machine.id} 不允许从 ${from} 触发 ${event}（合法事件：${transitionEvents(machine, from).join("、") || "无"}）`,
    );
  }
  if (candidate.guard && evalMbelSync(candidate.guard, env, functions) !== true) {
    throw new Error(`状态机 ${machine.id} 的 ${event} guard 未通过：${candidate.guard}`);
  }
  return { to: candidate.to, transition: candidate };
}
