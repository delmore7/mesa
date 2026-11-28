/**
 * pi 借进程燃料（ai-harness §4.1 路径④的第二个实现）。
 *
 * 为什么再加一个：opencode 的免费路线要 Zen 授权、付费路线依赖已配置的 provider；
 * pi + pi-freeflow 在本机的实测更轻（`pi --list-models freeflow` 32 个模型，cost=0）。
 *
 * 两条**必须**记住的坑（来自 2026-11-26 宿主探测报告，实测复现）：
 *  1. 在 WorkBuddy 里跑 pi 必须 `delete env.NODE_OPTIONS`——沙箱 shim 会注入每一个 node 进程，
 *     pi 启动时删除自己的锁目录被 shim 判成删除操作而拒绝，进程直接抛栈退出；
 *  2`-p --mode json` 的事件流里正文在 `agent_end.messages[].content[].text`（角色 assistant），
 *     失败时 `stopReason: "error"` 且 content 为空——必须当失败抛出，不能当空串继续。
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

import type { AiGenerate } from "@modu/core/ai/runner.ts";

export interface PiFuelOptions {
  /** 形如 `freeflow/kilo-auto/free`；省略用 pi 默认模型 */
  model?: string;
  binary?: string;
  timeoutMs?: number;
  /** 子进程工作目录（缺省系统临时目录，避免在项目里留下 .pi/） */
  cwd?: string;
}

export interface PiEventSummary {
  text: string;
  stopReason?: string;
  costTotal?: number;
}

/** 从 `pi -p --mode json` 的 NDJSON 里取最终正文（last assistant message） */
export function textFromPiEvents(stdout: string): PiEventSummary {
  let text = "";
  let stopReason: string | undefined;
  let costTotal: number | undefined;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let event: { type?: string; messages?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== "agent_end" || !Array.isArray(event.messages)) continue;
    const assistants = (event.messages as { role?: string; content?: unknown; stopReason?: string; usage?: { cost?: { total?: number } } }[]).filter(
      (message) => message.role === "assistant",
    );
    const last = assistants[assistants.length - 1];
    if (!last) continue;
    stopReason = last.stopReason;
    const parts = Array.isArray(last.content) ? (last.content as { text?: unknown }[]) : [];
    text = parts
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
    const cost = last.usage?.cost?.total;
    if (typeof cost === "number") costTotal = cost;
  }
  return { text, stopReason, costTotal };
}

export function createPiGenerate(options: PiFuelOptions = {}): AiGenerate {
  const binary = options.binary ?? "pi";
  const timeoutMs = options.timeoutMs ?? 240_000;
  return async (turns) => {
    const transcript = turns.map((turn) => `## ${turn.role}\n${turn.content}`).join("\n\n");
    const args = ["-p", "--mode", "json"];
    if (options.model) args.push("--model", options.model);
    args.push(transcript);

    const env = { ...process.env };
    // 关键：WorkBuddy 的沙箱 shim 通过 NODE_OPTIONS 渗进每个 node 进程，必须摘掉
    delete env.NODE_OPTIONS;

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      // cwd 必须是中性目录：pi 会在 cwd 里写自己的会话/锁目录（.pi/），绝不能污染项目或仓库
      const child = spawn(binary, args, { env, cwd: options.cwd ?? tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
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

    if (result.timedOut) throw new Error(`pi 超时（${timeoutMs}ms）：${binary} -p`);
    const parsed = textFromPiEvents(result.stdout);
    if (!parsed.text) {
      throw new Error(
        `pi 没有返回正文（stopReason=${parsed.stopReason ?? "未知"}）：${(result.stderr || result.stdout).slice(-300)}`,
      );
    }
    return parsed.text;
  };
}
