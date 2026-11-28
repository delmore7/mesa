/**
 * AI 设置与会话的持久化（铁律 1：自有存储）。
 *
 * 与其它 store 一样：内存缓存同步读 + 异步落库；启动时由 bootstrapConfig() 水合。
 * 键：`oct-modu:<appId>:ai:v1`，按应用命名空间化。
 * **密钥永不落库**：供应商配置里只有 apiKeyRef 引用名（值在请求时由 env.ts 解析）。
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";
import type { AiChatMessage, AiChatSession, AiProviderConfig, AiSessionContext, AiSettings } from "./types.ts";

/** 会话裁剪阈值：防配置库被长对话撑爆 */
const MAX_MESSAGES_PER_SESSION = 60;
const MAX_SESSIONS = 30;

function newId(prefix: string): string {
  const cryptoRef = globalThis as { crypto?: { randomUUID?: () => string } };
  const uuid = cryptoRef.crypto?.randomUUID?.();
  return `${prefix}-${uuid ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`}`;
}

export { newId };

interface AiState extends AiSettings {}

const EMPTY: AiState = { providers: [], sessions: [] };

class AiStore {
  private state: AiState = EMPTY;
  private listeners = new Set<() => void>();

  private read(): AiState {
    const parsed = getConfigSource().read<Partial<AiState>>("ai");
    return {
      providers: Array.isArray(parsed?.providers) ? parsed.providers : [],
      activeProviderId: parsed?.activeProviderId,
      sessions: Array.isArray(parsed?.sessions) ? parsed.sessions : [],
    };
  }

  /** 启动水合（在 React 渲染前调用） */
  hydrate(): void {
    this.state = this.read();
    this.emit();
  }

  private persist(): void {
    getConfigSource().write("ai", this.state);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): AiState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  // ---- 供应商 ----

  upsertProvider(provider: AiProviderConfig): void {
    const providers = [...this.state.providers];
    const index = providers.findIndex((item) => item.id === provider.id);
    if (index >= 0) providers[index] = provider;
    else providers.push(provider);
    this.state = { ...this.state, providers };
    this.persist();
    this.emit();
  }

  removeProvider(id: string): void {
    const providers = this.state.providers.filter((item) => item.id !== id);
    const activeProviderId =
      this.state.activeProviderId === id ? providers[0]?.id : this.state.activeProviderId;
    this.state = { ...this.state, providers, activeProviderId };
    this.persist();
    this.emit();
  }

  setActiveProvider(id: string): void {
    this.state = { ...this.state, activeProviderId: id };
    this.persist();
    this.emit();
  }

  // ---- 会话 ----

  createSession(context?: Partial<AiSessionContext>, title = "新对话"): AiChatSession {
    const now = new Date().toISOString();
    const session: AiChatSession = {
      id: newId("ai-chat"),
      title,
      createdAt: now,
      updatedAt: now,
      context: { resources: context?.resources ?? [], targetPageId: context?.targetPageId },
      messages: [],
    };
    const sessions = [session, ...this.state.sessions].slice(0, MAX_SESSIONS);
    this.state = { ...this.state, sessions };
    this.persist();
    this.emit();
    return session;
  }

  private mutateSession(sessionId: string, mutate: (session: AiChatSession) => AiChatSession): void {
    const sessions = this.state.sessions.map((session) =>
      session.id === sessionId ? mutate(session) : session,
    );
    this.state = { ...this.state, sessions };
    this.persist();
    this.emit();
  }

  setSessionContext(sessionId: string, context: AiSessionContext): void {
    this.mutateSession(sessionId, (session) => ({ ...session, context, updatedAt: new Date().toISOString() }));
  }

  renameSession(sessionId: string, title: string): void {
    this.mutateSession(sessionId, (session) => ({ ...session, title }));
  }

  appendMessage(sessionId: string, message: AiChatMessage): void {
    this.mutateSession(sessionId, (session) => {
      const messages = [...session.messages, message].slice(-MAX_MESSAGES_PER_SESSION);
      const title =
        session.messages.length === 0 && message.role === "user"
          ? message.content.slice(0, 24) || session.title
          : session.title;
      return { ...session, messages, title, updatedAt: new Date().toISOString() };
    });
  }

  updateMessage(sessionId: string, messageId: string, patch: Partial<AiChatMessage>): void {
    this.mutateSession(sessionId, (session) => ({
      ...session,
      updatedAt: new Date().toISOString(),
      messages: session.messages.map((message) =>
        message.id === messageId ? { ...message, ...patch } : message,
      ),
    }));
  }

  removeSession(id: string): void {
    this.state = { ...this.state, sessions: this.state.sessions.filter((session) => session.id !== id) };
    this.persist();
    this.emit();
  }
}

export const aiStore = new AiStore();

export function useAiSettings(): AiState {
  return useSyncExternalStore(aiStore.subscribe, aiStore.getSnapshot, aiStore.getSnapshot);
}
