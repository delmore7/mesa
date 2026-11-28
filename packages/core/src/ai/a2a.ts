/**
 * A2A（Agent2Agent）借进程 —— 把「一次 LLM 回合」委托给外部 agent（ai-harness.md §4.2 的实验路径）。
 *
 * 为什么存在：主路径是借宿主（host 自带模型与循环），但 modu 侧的内循环（`modu generate`/`eval`）
 * 在没有模型凭据的环境里也需要一个执行体。A2A 让 modu **主动**把任务发给外部 agent，拿回文本，
 * 再走既有的 extract → validate → repair 流程——循环仍旧是 modu 的，只是燃料换成了另一个 agent。
 *
 * 协议形状（A2A v0.3，JSON-RPC over HTTP）：
 *   - 发现：`GET {base}/.well-known/agent-card.json`
 *   - 调用：`POST {base}` body `{"jsonrpc":"2.0","id":…,"method":"message/send","params":{"message":{…}}}`
 *   - 返回：`Message`（parts[].text）或 `Task`（artifacts[].parts[].text）
 * 如果某个宿主的实现不同，只改本文件的 `A2A_METHOD` / `cardUrlOf` 两个常量即可——形状已由 stub 测试钉住。
 *
 * 边界：这是一条**出网**通道（目标为显式配置的 A2A 端点），与 LLM 端点同属窄例外；
 * 上生产前必须在 AGENTS.md 第八节登记，别当成免费能力。
 */
import type { AiGenerate } from "./runner.ts";
import type { ChatTurn } from "./providers.ts";

export interface A2aCard {
  name?: string;
  description?: string;
  url?: string;
  skills?: { id?: string; name?: string; description?: string }[];
}

export interface A2aCardResult {
  ok: boolean;
  card?: A2aCard;
  problem?: string;
}

const CARD_PATH = "/.well-known/agent-card.json";
const A2A_METHOD = "message/send";

function cardUrlOf(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${CARD_PATH}`;
}

/** 读 agent card（发现阶段；失败给可读原因，不抛） */
export async function fetchA2aCard(baseUrl: string, opts: { timeoutMs?: number } = {}): Promise<A2aCardResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000);
  try {
    const response = await fetch(cardUrlOf(baseUrl), { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) return { ok: false, problem: `agent card 返回 HTTP ${response.status}（${cardUrlOf(baseUrl)}）` };
    return { ok: true, card: (await response.json()) as A2aCard };
  } catch (error) {
    return { ok: false, problem: `读不到 agent card：${error instanceof Error ? error.message : String(error)}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 从 A2A 返回体里取文本：Message（parts）或 Task（artifacts/status message） */
export function textFromA2aResult(result: unknown): string {
  const pick = (parts: unknown): string =>
    Array.isArray(parts)
      ? parts
          .map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
          .filter((text): text is string => typeof text === "string")
          .join("\n")
      : "";
  if (!result || typeof result !== "object") return "";
  const body = result as { kind?: string; parts?: unknown; artifacts?: unknown; status?: { message?: { parts?: unknown } } };
  const chunks: string[] = [];
  if (body.kind === "message" || body.parts) chunks.push(pick(body.parts));
  if (Array.isArray(body.artifacts)) {
    for (const artifact of body.artifacts) chunks.push(pick((artifact as { parts?: unknown })?.parts));
  }
  if (body.status?.message?.parts) chunks.push(pick(body.status.message.parts));
  return chunks.filter(Boolean).join("\n").trim();
}

/**
 * 把「一轮模型调用」变成「一次 A2A 委托」。
 *
 * 会话角色在 A2A 里只有 user/agent 两种，而我们的 loop 带 system/assistant 轮次——
 * 所以把 transcript 按角色标注后合成一条 user 消息（A2A 侧 agent 自己会解析）。
 * 不做重试：A2A 调用可能产生对端费用，失败交回 loop 决定（失败一次不自动重发）。
 */
export function createA2aGenerate(opts: { baseUrl: string; timeoutMs?: number }): AiGenerate {
  const endpoint = opts.baseUrl.replace(/\/+$/, "");
  return async (turns: ChatTurn[]) => {
    const transcript = turns
      .map((turn) => `## ${turn.role}\n${turn.content}`)
      .join("\n\n");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 120_000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: A2A_METHOD,
          params: {
            message: {
              kind: "message",
              role: "user",
              messageId: `modu-${Date.now().toString(36)}`,
              parts: [{ kind: "text", text: transcript }],
            },
          },
        }),
      });
      const body = (await response.json().catch(() => ({}))) as { result?: unknown; error?: { message?: string } };
      if (!response.ok || body.error) {
        throw new Error(`A2A 调用失败 HTTP ${response.status}：${body.error?.message ?? "unknown"}`);
      }
      const text = textFromA2aResult(body.result);
      if (!text) throw new Error("A2A 返回里没有文本（Message/Artifact 都是空）");
      return text;
    } finally {
      clearTimeout(timer);
    }
  };
}
