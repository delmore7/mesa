/**
 * opencode 借进程燃料（ai-harness §4.1 路径④的落地形态）。
 *
 * 为什么选它：opencode 是开源 CLI agent，`opencode run --format json -m <model>` 直接可编程，
 * 且能列出模型（`opencode models`）——**模型选择这个原本卡在宿主 UI 的动作，变成了一个参数**。
 * 实测（v2.2.5）输出是 NDJSON 事件流：`{type:"text", part:{type:"text", text}}`，
 * `step_finish` 里还带 cost/tokens，可做成本记账。
 *
 * 边界：
 *  - 每次「一轮」起一个子进程（不常驻），超时可控；失败不重试（可能产生对端费用）；
 *  - 子进程继承当前环境（opencode 的凭据由它自己管理，modu 不碰密钥）；
 *  - 这是 **借进程**，不是借模型：测出来的口径是「opencode + 其配置的模型 + modu 循环」。
 */
import { spawn } from "node:child_process";

import type { AiGenerate } from "@modu/core/ai/runner.ts";

export interface OpencodeFuelOptions {
  /** 形如 `opencode/deepseek-v4.1-flash-free` 或 `litellm/Kimi-K3`；省略用 opencode 默认模型 */
  model?: string;
  /** 可执行文件名（测试可注入假二进制） */
  binary?: string;
  cwd?: string;
  timeoutMs?: number;
  /** 默认 true：给 --auto（否则 agent 可能停在权限询问上，表现为"卡住到超时"） */
  autoApprove?: boolean;
  /** 追加给 `opencode run` 的参数（排障/实验用） */
  extraArgs?: string[];
}

/** 从 NDJSON 事件流里取最终文本（容忍非 JSON 行与 ANSI） */
export function textFromOpencodeEvents(stdout: string): { text: string; cost?: number; tokens?: number } {
  const chunks: string[] = [];
  let cost: number | undefined;
  let tokens: number | undefined;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let event: {
      type?: string;
      part?: { type?: string; text?: string; cost?: number; tokens?: { input?: number; output?: number } };
    };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "text" && event.part?.type === "text" && typeof event.part.text === "string") {
      chunks.push(event.part.text);
    }
    if (event.type === "step_finish" && event.part) {
      if (typeof event.part.cost === "number") cost = (cost ?? 0) + event.part.cost;
      const inTokens = event.part.tokens?.input ?? 0;
      const outTokens = event.part.tokens?.output ?? 0;
      if (inTokens + outTokens > 0) tokens = (tokens ?? 0) + inTokens + outTokens;
    }
  }
  return { text: chunks.join("").trim(), cost, tokens };
}

export function createOpencodeGenerate(options: OpencodeFuelOptions = {}): AiGenerate {
  const binary = options.binary ?? "opencode";
  const timeoutMs = options.timeoutMs ?? (Number(process.env.MODU_AI_OPENCODE_TIMEOUT_MS) || 180_000);
  return async (turns) => {
    const transcript = turns.map((turn) => `## ${turn.role}\n${turn.content}`).join("\n\n");
    const args = ["run", "--format", "json"];
    if (options.autoApprove !== false) args.push("--auto");
    if (options.extraArgs) args.push(...options.extraArgs);
    if (options.model) args.push("-m", options.model);
    args.push(transcript);

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      const child = spawn(binary, args, { cwd: options.cwd, env: process.env });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMs);
      child.stdout?.on("data", (chunk) => (stdout += chunk));
      child.stderr?.on("data", (chunk) => (stderr += chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: `${stderr}${String(error.message)}`, timedOut });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });

    if (result.timedOut) throw new Error(`opencode 超时（${timeoutMs}ms）：${binary} run`);
    if (result.code !== 0) {
      throw new Error(`opencode 退出码 ${result.code}：${result.stderr.slice(-400) || result.stdout.slice(-200)}`);
    }
    const parsed = textFromOpencodeEvents(result.stdout);
    if (!parsed.text) throw new Error("opencode 返回里没有文本（--format json 无 text 事件）");
    return parsed.text;
  };
}
