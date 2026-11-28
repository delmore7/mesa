/**
 * L2 业务逻辑 bundle 的持久化（本地数据库，铁律 1）——rules / machines / commands / integrations。
 *
 * 与 spec/store.ts 同一模式：内存缓存同步读 + 异步落库；启动时由 bootstrapConfig() 水合。
 * 键：`oct-modu:<appId>:rules:v1` 等（business-logic.md §4）。项目模式下落 `.modu/*.json`，
 * 由 WorkspaceConfigSource 按 ConfigName 读写（进 git，可 diff）。
 *
 * **与执行器分居**（business-logic.md §8.5.3 断言 18）：本文件只管「bundle 数据」，双端可用；
 * 命令执行器（事务/审计/幂等，`createCommandExecutor`/`MemoryUnitOfWork`）在
 * `logic/executorStore.ts`，**只进 studio 产物**——workbench 是呈现端，
 * command.invoke 保持「未接入执行器零副作用」（renderer/runtime 的拒绝分支）。
 *
 * 本模块依赖 react（useSyncExternalStore），**不在 CORE_SERVER_SAFE 白名单**——
 * server 侧直接消费 LogicBundle（见 modu-server），不经过这里。
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";
import type { CommandSpec, IntegrationSpec, LogicBundle, RuleSpec, StateMachineSpec } from "./types.ts";

type LogicState = {
  rules: RuleSpec[];
  machines: StateMachineSpec[];
  commands: CommandSpec[];
  integrations: IntegrationSpec[];
};

type LogicKind = keyof LogicState;

function readList<T>(name: LogicKind): T[] {
  const parsed = getConfigSource().read<unknown>(name);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

class LogicStore {
  private state: LogicState = { rules: [], machines: [], commands: [], integrations: [] };
  private listeners = new Set<() => void>();

  hydrate(): void {
    this.state = {
      rules: readList<RuleSpec>("rules"),
      machines: readList<StateMachineSpec>("machines"),
      commands: readList<CommandSpec>("commands"),
      integrations: readList<IntegrationSpec>("integrations"),
    };
    this.emit();
  }

  private persist(kind: LogicKind): void {
    getConfigSource().write(kind, this.state[kind] as unknown[]);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): LogicState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getBundle(): LogicBundle {
    return {
      rules: this.state.rules,
      machines: this.state.machines,
      commands: this.state.commands,
      integrations: this.state.integrations,
    };
  }

  saveRules(rules: RuleSpec[]): void {
    this.state = { ...this.state, rules };
    this.persist("rules");
    this.emit();
  }

  saveMachines(machines: StateMachineSpec[]): void {
    this.state = { ...this.state, machines };
    this.persist("machines");
    this.emit();
  }

  saveCommands(commands: CommandSpec[]): void {
    this.state = { ...this.state, commands };
    this.persist("commands");
    this.emit();
  }

  saveIntegrations(integrations: IntegrationSpec[]): void {
    this.state = { ...this.state, integrations };
    this.persist("integrations");
    this.emit();
  }
}

export const logicStore = new LogicStore();

export function useLogicBundle(): LogicBundle {
  return useSyncExternalStore(logicStore.subscribe, logicStore.getSnapshot, logicStore.getSnapshot);
}
