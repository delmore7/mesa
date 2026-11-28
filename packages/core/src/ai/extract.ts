/**
 * 从模型输出提取 PageSpec v2 提案。LLM 输出不可信 —— **坏数据不炸**，只返回错误说明，
 * 由界面把错误回传给模型修复（闭环见 docs/requirements/ai-authoring.md）。
 *
 * 注意：这里只做结构判定（isPageSpecV2）；物料/属性级校验交给 validateSpec
 * （需要物料契约已注册，浏览器与 CLI 各自负责 import contracts）。
 */
import { isPageSpecV2, type PageSpecV2 } from "../spec/types.ts";

export interface ExtractResult {
  spec?: PageSpecV2;
  error?: string;
}

const FENCE = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/g;

/** 提取 spec：取**最后一个**能通过结构判定的 JSON 候选（模型常先解说再给最终版）。 */
export function extractSpec(text: string): ExtractResult {
  const blocks: string[] = [];
  for (const match of text.matchAll(FENCE)) blocks.push(match[1] ?? "");

  const candidates: string[] = [...blocks.reverse(), text];
  let shapeError: string | undefined;
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // 解析失败的候选跳过（比如解说文字段），不中断
    }
    if (isPageSpecV2(parsed)) return { spec: parsed };
    shapeError ??= "内容是合法 JSON，但不是 PageSpec v2（需要 version:2 / id / root / elements）";
  }
  return {
    error:
      shapeError ??
      "输出里没有找到 JSON。请把完整的 PageSpec v2 放进一个 ```json 代码块里重新输出。",
  };
}
