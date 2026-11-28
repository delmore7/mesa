/**
 * 个人视图/界面偏好（P1 保存视图 v1）。
 *
 * 存储口径：浏览器 localStorage；不可用（Node/隐私模式）时降级进程内 Map。
 * 作用域由调用方拼：`modu.pref.<pageId>.<key>`，避免不同页面互相覆盖。
 *
 * 这是 v1：**按浏览器**记忆，不跨设备；服务端用户偏好（modu_pref）是下一期。
 * 不把偏好写进任何数据源表（铁律 1）。
 */
export interface PrefsAdapter {
  load(key: string): Promise<unknown> | unknown;
  save(key: string, value: unknown): Promise<void> | void;
}

const memory = new Map<string, string>();

function storage(): Storage | undefined {
  try {
    const candidate = (globalThis as { localStorage?: Storage }).localStorage;
    if (!candidate) return undefined;
    const probe = "__modu_pref_probe__";
    candidate.setItem(probe, "1");
    candidate.removeItem(probe);
    return candidate;
  } catch {
    return undefined;
  }
}

export function loadPref<T = unknown>(key: string): T | undefined {
  const raw = storage()?.getItem(key) ?? memory.get(key);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function savePref(key: string, value: unknown): void {
  const raw = JSON.stringify(value ?? null);
  const store = storage();
  if (store) store.setItem(key, raw);
  else memory.set(key, raw);
}

export function clearPref(key: string): void {
  storage()?.removeItem(key);
  memory.delete(key);
}
