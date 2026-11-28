/**
 * 本地数据库（IndexedDB）薄封装。
 *
 * 铁律 1：modu 的所有配置只存**自有本地存储**，绝不写入任何数据源。
 * 这里提供结构化、可版本迁移、容量远大于 localStorage 的本地库。
 *
 * 设计取舍：
 *  - 只做一个 KV 对象仓（`kv`），键是逻辑键（`oct-modu:<appId>:<name>:v1`），值是 JSON 可序列化对象。
 *    结构化到表会带来大量样板，而我们的访问模式就是"按命名空间整块读写"。
 *  - 所有 API 都 Promise 化；**读写在调用方通过内存缓存保持同步语义**（见 configSource.ts）。
 *  - 环境不支持（隐私模式/旧浏览器）时返回 null，由调用方降级到 localStorage。
 */

export const LOCAL_DB_NAME = "modu";
export const LOCAL_DB_VERSION = 1;
const STORE_NAME = "kv";

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined" && indexedDB !== null;
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB 请求失败"));
  });
}

let dbPromise: Promise<IDBDatabase | null> | undefined;

export function openLocalDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  if (!hasIndexedDb()) {
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }

    // 版本迁移入口：新增对象仓/索引时在这里按 oldVersion 分支处理
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });

  return dbPromise;
}

export async function dbGetAll(): Promise<Record<string, unknown>> {
  const db = await openLocalDb();
  if (!db) return {};
  try {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const keys = await promisify(store.getAllKeys());
    const values = await promisify(store.getAll());
    const result: Record<string, unknown> = {};
    keys.forEach((key, index) => {
      result[String(key)] = values[index];
    });
    return result;
  } catch {
    return {};
  }
}

export async function dbGet(key: string): Promise<unknown> {
  const db = await openLocalDb();
  if (!db) return undefined;
  try {
    const tx = db.transaction(STORE_NAME, "readonly");
    return await promisify(tx.objectStore(STORE_NAME).get(key));
  } catch {
    return undefined;
  }
}

export async function dbSet(key: string, value: unknown): Promise<boolean> {
  const db = await openLocalDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(value, key);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 写入失败"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 写入被中止"));
    });
    return true;
  } catch {
    return false;
  }
}

export async function dbDelete(key: string): Promise<boolean> {
  const db = await openLocalDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(key);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 删除失败"));
    });
    return true;
  } catch {
    return false;
  }
}

/** 供诊断/测试使用：本机是否真的启用了 IndexedDB */
export function localDbAvailable(): boolean {
  return hasIndexedDb();
}
