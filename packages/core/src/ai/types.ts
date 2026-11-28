/**
 * AI 对话生成的类型（铁律 4：AI 是 spec 的另一个生产入口，不是绕过校验的后门）。
 *
 * 产出物只能是 PageSpec v2（packages/core/src/spec/types.ts）；
 * 出网边界见 AGENTS.md 第八节「窄例外 2」与 docs/requirements/ai-authoring.md。
 */
import type { PageSpecV2 } from "../spec/types.ts";

/**
 * 一个 LLM 供应商配置（OpenAI 兼容 /chat/completions）。
 * 没有内置端点、没有默认供应商 —— baseURL 一定是用户在 studio 里显式配置的。
 */
export interface AiProviderConfig {
  id: string;
  label: string;
  /** OpenAI 兼容根地址，如 https://api.deepseek.com/v1（不带 /v1 也行，客户端会归一化） */
  baseURL: string;
  /** 模型名，如 deepseek-chat / glm-4.7 / qwen-max / llama3（Ollama） */
  model: string;
  /** 凭据引用名（如 VITE_AI_KEY）；留空 = 匿名请求（本地 Ollama / 免鉴权网关） */
  apiKeyRef?: string;
  temperature?: number;
}

export type AiRole = "user" | "assistant";

export interface AiChatMessage {
  id: string;
  role: AiRole;
  content: string;
  createdAt: string;
  /** assistant 消息里提取出的 spec 提案（有且仅有 assistant 消息可能携带） */
  proposal?: PageSpecV2;
  /** 提取失败的原因（有 proposal 时为空；"没有产出 spec"也走这里） */
  extractError?: string;
}

/** 会话上下文：注入什么、迭代哪页 —— 都由用户显式勾选，不静默收集 */
export interface AiSessionContext {
  /** 注入提示词的资源（resourceId，如 demo.orders）；只有 schema 元数据，不含业务行数据 */
  resources: string[];
  /** 迭代目标页：选中后提示词带上当前 spec，提案 diff 与它比较 */
  targetPageId?: string;
}

export interface AiChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  context: AiSessionContext;
  messages: AiChatMessage[];
}

/** `oct-modu:<appId>:ai:v1` 的内容（铁律 1：自有存储；密钥只存引用名） */
export interface AiSettings {
  providers: AiProviderConfig[];
  activeProviderId?: string;
  sessions: AiChatSession[];
}
