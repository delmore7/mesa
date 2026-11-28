/**
 * OpenAI 兼容 chat/completions 客户端 —— AGENTS.md 第八节「窄例外 2」的唯一出网点。
 *
 * 零 SDK、纯 fetch；流式（SSE）优先，供对话实时显示。SSE 解析是纯函数（SseSplitter /
 * contentFromSseLine），verify:ai 零网络锁行为。
 */
import type { AiProviderConfig } from "./types.ts";

export interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

/** baseURL 归一化：各种写法都落到 `<root>/chat/completions`，且绝不重复拼接。 */
export function chatCompletionsUrl(baseURL: string): string {
  const root = baseURL.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(root)) return root;
  return `${root}/chat/completions`;
}

/** SSE 按行切分（跨 chunk 断行安全：不完整的尾行留到下一次 push）。 */
export class SseSplitter {
  private pending = "";

  push(chunk: string): string[] {
    const lines = (this.pending + chunk).split("\n");
    this.pending = lines.pop() ?? "";
    return lines.map((line) => line.replace(/\r$/, ""));
  }

  flush(): string[] {
    const rest = this.pending.trim();
    this.pending = "";
    return rest ? [rest] : [];
  }
}

/** 从一条 SSE 行提取增量内容；非 data 行 / [DONE] / 心跳半包 → undefined（跳过，不炸）。 */
export function contentFromSseLine(line: string): string | undefined {
  if (!line.startsWith("data:")) return undefined;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return undefined;
  try {
    const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
    return parsed.choices?.[0]?.delta?.content ?? undefined;
  } catch {
    return undefined;
  }
}

export interface ChatOptions {
  turns: ChatTurn[];
  signal?: AbortSignal;
  /** 传了就走流式（SSE），每收到一段增量回调一次已累积全文 */
  onDelta?: (partial: string) => void;
}

function headersFor(apiKey: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/** 发起对话（唯一允许的非数据源 POST）。返回完整回复文本。 */
export async function chat(
  provider: AiProviderConfig,
  apiKey: string | undefined,
  options: ChatOptions,
): Promise<string> {
  const body: Record<string, unknown> = {
    model: provider.model,
    messages: options.turns,
    stream: Boolean(options.onDelta),
  };
  if (provider.temperature !== undefined) body.temperature = provider.temperature;

  const response = await fetch(chatCompletionsUrl(provider.baseURL), {
    method: "POST",
    headers: headersFor(apiKey),
    body: JSON.stringify(body),
    signal: options.signal,
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`LLM 请求失败 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
  }

  if (!options.onDelta) {
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content ?? "";
  }

  if (!response.body) throw new Error("响应没有 body，无法流式读取");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const splitter = new SseSplitter();
  let full = "";
  const consume = (line: string): void => {
    const delta = contentFromSseLine(line);
    if (delta) {
      full += delta;
      options.onDelta?.(full);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const line of splitter.push(decoder.decode(value, { stream: true }))) consume(line);
  }
  for (const line of splitter.flush()) consume(line);
  return full;
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs?: number;
  /** 成功时的说明 */
  note?: string;
  /** 失败原因（HTTP 状态 / 网络 / 凭据） */
  error?: string;
}

/** models 端点：各种 baseURL 写法都落到 `<root>/models` */
export function modelsUrl(baseURL: string): string {
  const root = baseURL.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(root)) return root.replace(/\/chat\/completions$/, "/models");
  if (/\/models$/.test(root)) return root;
  return `${root}/models`;
}

export interface ModelsResult {
  ok: boolean;
  models: string[];
  error?: string;
}

/**
 * 拉取模型列表（OpenAI 兼容 `GET /v1/models`）。
 *
 * 为什么值得做：本地网关（DSH / new-api / LiteLLM / Ollama）的模型名是**运行时才知道**的，
 * 手填容易写错；拉一次列表让人点选，比让人去 `ollama list` 抄名字可靠。
 *
 * 边界：仍是只读 GET、仍只发往用户显式配置的端点（窄例外 2 语义不变）。
 */
export async function listModels(
  provider: AiProviderConfig,
  apiKey: string | undefined,
): Promise<ModelsResult> {
  try {
    const response = await fetch(modelsUrl(provider.baseURL), {
      method: "GET",
      headers: headersFor(apiKey),
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) {
      return { ok: false, models: [], error: `HTTP ${response.status}` };
    }
    const payload = (await response.json()) as { data?: Array<{ id?: unknown }> };
    const models = (payload.data ?? [])
      .map((item) => (typeof item?.id === "string" ? item.id : undefined))
      .filter((id): id is string => Boolean(id))
      .sort((a, b) => a.localeCompare(b));
    return { ok: true, models };
  } catch (error) {
    return { ok: false, models: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** 连通性测试：发一条最小请求（"ping"）。 */
export async function testProvider(
  provider: AiProviderConfig,
  apiKey: string | undefined,
): Promise<ProviderTestResult> {
  const started = Date.now();
  try {
    const text = await chat(provider, apiKey, { turns: [{ role: "user", content: "ping" }] });
    return { ok: true, latencyMs: Date.now() - started, note: text ? `已回复 ${text.length} 字符` : "已连通" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
