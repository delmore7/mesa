/**
 * casbin 策略 store：策略文本与当前身份存 localStorage（LS key `oct-modu:rbac:v1`）。
 *
 * 说明：这是**前端 UX 级**拦截（菜单/按钮/路由），不是安全边界；
 * 真正的鉴权应由 PostgREST 的 JWT + RLS（行级安全）承担。
 * 通过 `VITE_PG_RBAC=true` 或权限页开关启用；默认关闭时 `can()` 恒为 true，行为与原来一致。
 */
import { getConfigSource } from "../config/configSource.ts";
import { newEnforcer, newModelFromString, StringAdapter, type Enforcer } from "casbin";
import { useSyncExternalStore } from "react";

import { appConfig } from "../config.ts";
import { DEFAULT_POLICY, RBAC_MODEL, type PermissionAction } from "./model.ts";

export interface RbacState {
  /** 是否启用前端权限控制 */
  enabled: boolean;
  /** casbin 策略文本（含 p / g 行） */
  policy: string;
  /** 当前身份（用户或角色） */
  subject: string;
  /** enforcer 是否已就绪 */
  ready: boolean;
}

/** 配置从本地数据库读写（铁律 1） */
function readPersisted(): Partial<RbacState> {
  const parsed = getConfigSource().read<Partial<RbacState>>("rbac");
  return typeof parsed === "object" && parsed !== null ? parsed : {};
}

class RbacStore {
  private state: RbacState;
  private enforcer: Enforcer | null = null;
  private listeners = new Set<() => void>();

  constructor() {
    const persisted = readPersisted();
    this.state = {
      enabled: persisted.enabled ?? appConfig.rbac,
      policy: persisted.policy ?? DEFAULT_POLICY,
      subject: persisted.subject ?? "alice",
      ready: false,
    };
    // enforcer 始终构建：开关只管「是否用结果拦界面」，权限页的策略矩阵需要一直可求值
    void this.rebuild();
  }

  getSnapshot = (): RbacState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private persist(): void {
    getConfigSource().write("rbac", {
      enabled: this.state.enabled,
      policy: this.state.policy,
      subject: this.state.subject,
    });
  }

  /** 启动水合：配置源就绪后调用（会按持久化值重建 enforcer） */
  hydrate(): void {
    const persisted = readPersisted();
    this.state = {
      ...this.state,
      enabled: persisted.enabled ?? this.state.enabled,
      policy: persisted.policy ?? this.state.policy,
      subject: persisted.subject ?? this.state.subject,
    };
    this.emit();
    void this.rebuild();
  }

  private async rebuild(): Promise<void> {
    try {
      const model = newModelFromString(RBAC_MODEL);
      const adapter = new StringAdapter(this.state.policy);
      this.enforcer = await newEnforcer(model, adapter);
    } catch (error) {
      this.enforcer = null;
      console.error("[rbac] casbin enforcer 构建失败，权限校验将放行：", error);
    }
    this.state = { ...this.state, ready: true };
    this.emit();
  }

  /** 是否允许：`can(obj, act)`。未启用或 enforcer 未就绪时放行（fail-open，仅 UX 级） */
  can(obj: string, act: PermissionAction): boolean {
    if (!this.state.enabled || !this.enforcer) return true;
    return this.check(this.state.subject, obj, act);
  }

  /**
   * 直接按策略求值（不受总开关影响，也不看当前身份）。
   * 供权限页的策略矩阵 / 生效检查使用；enforcer 未就绪时保守返回 true。
   *
   * 用 `enforceSync` 而非 `enforce`：后者在 casbin v5 返回 Promise，而渲染需要同步结果
   * （`Boolean(promise)` 恒为 true，会把所有判断都放行）。
   */
  check(subject: string, obj: string, act: PermissionAction): boolean {
    if (!this.enforcer) return true;
    try {
      return Boolean(this.enforcer.enforceSync(subject, obj, act));
    } catch {
      return true;
    }
  }

  setEnabled(value: boolean): void {
    this.state = { ...this.state, enabled: value };
    this.persist();
    this.emit();
  }

  setSubject(subject: string): void {
    this.state = { ...this.state, subject };
    this.persist();
    this.emit();
  }

  setPolicy(policy: string): void {
    this.state = { ...this.state, policy };
    this.persist();
    void this.rebuild();
  }

  resetPolicy(): void {
    this.setPolicy(DEFAULT_POLICY);
  }

  /** 从策略文本里抽取所有主体（p 行的角色 + g 行的用户） */
  subjects(): string[] {
    const set = new Set<string>();
    for (const line of this.state.policy.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const parts = trimmed.split(",").map((item) => item.trim());
      if (parts[0] === "p" && parts[1]) set.add(parts[1]);
      if (parts[0] === "g" && parts[1]) set.add(parts[1]);
    }
    return [...set];
  }
}

export const rbacStore = new RbacStore();

export function useRbac(): RbacState {
  return useSyncExternalStore(rbacStore.subscribe, rbacStore.getSnapshot, rbacStore.getSnapshot);
}