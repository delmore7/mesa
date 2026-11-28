/**
 * 项目模型的持久化（铁律 1：modu 配置只存自有存储）。
 *
 * - 浏览器模式：配置库 `models` 键（`oct-modu:<appId>:models:v1`）
 * - 项目模式：`.modu/models.json` 单文件（与 datasources.json 同惯例；Workspace/Hub
 *   配置源对未知键走同一条 read/write 通道，store 层零特殊分支）
 *
 * 模型 spec 的**数据**不在配置里 —— 表结构经迁移引擎落到项目 PGlite 库的
 * `modu_app` schema（铁律 2 v2.5），这里只管「声明」。
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";
import { isModelSpec, type ModelSpec } from "./types.ts";

interface ModelsState {
  specs: ModelSpec[];
  hydrated: boolean;
}

let state: ModelsState = { specs: [], hydrated: false };
const listeners = new Set<() => void>();

function emit(): void {
  state = { ...state };
  for (const listener of listeners) listener();
}

function persist(specs: ModelSpec[]): void {
  getConfigSource().write("models", specs);
}

export const modelStore = {
  getSnapshot(): ModelsState {
    return state;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /** 启动时从配置源水合（bootstrap 调用一次；坏项跳过并告警，不阻塞其它模型） */
  hydrate(): number {
    const raw = getConfigSource().read<unknown>("models");
    if (!Array.isArray(raw)) {
      state = { ...state, hydrated: true };
      emit();
      return 0;
    }
    const specs: ModelSpec[] = [];
    for (const item of raw) {
      if (isModelSpec(item)) specs.push(item);
      else console.warn("[modu] models 里存在不合法的模型 spec，已跳过（用 studio 项目模型页或 modu check 定位）");
    }
    state = { specs: specs.sort((a, b) => a.id.localeCompare(b.id)), hydrated: true };
    emit();
    return specs.length;
  },

  list(): ModelSpec[] {
    return state.specs;
  },

  get(id: string): ModelSpec | undefined {
    return state.specs.find((item) => item.id === id);
  },

  /** 新增/更新模型（校验失败抛错，调用方展示） */
  upsert(spec: ModelSpec): void {
    if (!isModelSpec(spec)) throw new Error("模型 spec 校验失败（validateModelSpec）");
    const rest = state.specs.filter((item) => item.id !== spec.id);
    state = { ...state, specs: [...rest, spec].sort((a, b) => a.id.localeCompare(b.id)) };
    persist(state.specs);
    emit();
  },

  remove(id: string): boolean {
    const before = state.specs.length;
    state = { ...state, specs: state.specs.filter((item) => item.id !== id) };
    if (state.specs.length === before) return false;
    persist(state.specs);
    emit();
    return true;
  },
};

export function useModels(): ModelSpec[] {
  return useSyncExternalStore(
    (listener) => modelStore.subscribe(listener),
    () => modelStore.getSnapshot(),
  ).specs;
}
