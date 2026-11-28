/**
 * 运行时写门禁的共享实现（铁律 2 v2.3 / v2.5）。
 *
 * 规则：数据源 kind 在 `WRITABLE_DATA_SOURCE_KINDS` 白名单内才放行写动作。
 * 白名单 = `mock`（内存、零网络写请求）+ `pglite`（项目自有库：浏览器内 PGlite，
 * modu 自有存储，不出网——铁律 2 v2.5）+ `proxy`（浏览器 → serve 数据代理，
 * 写全部落在服务端写网关：数据源白名单 → casbin → 资源 ACL → 字段策略 → 审计，
 * 铁律 2 v2.11 ① 追认；**浏览器直连数据源写入仍然禁止**）。真实数据源（postgrest/rest/…）上的
 * 写动作在发起任何请求之前被拒绝（spec/runtime.ts 第 0 层门禁）。
 *
 * 两端共用同一实现（studio 预览与 workbench 业务台），不允许各抄一份——
 * 否则白名单演进时两端语义漂移。未注入回调的宿主 = 默认全部拒绝（安全默认）。
 */
import type { DataProvider } from "@refinedev/core";
import { dataSourceStore } from "./store.ts";
import { WRITABLE_DATA_SOURCE_KINDS } from "./operations.ts";

// 供两端宿主与契约测试引用（单一事实源仍是 operations.ts）
export { WRITABLE_DATA_SOURCE_KINDS };

/**
 * 给定动作的 dataSource 名，返回该数据源是否显式可写。
 * 未知名 / 无数据源 → false（拒绝）。
 */
export function isWritableDataSource(dataSourceName?: string): boolean {
  const list = dataSourceStore.list();
  const target = dataSourceName
    ? list.find((item) => item.id === dataSourceName)
    : (list.find((item) => item.isDefault) ?? list[0]);
  return target ? WRITABLE_DATA_SOURCE_KINDS.has(target.kind) : false;
}

// ---------------------------------------------------------------- 第 1 层拦截：provider 写方法 guard

/** DataProvider 的六个写方法（refine 契约；custom 各 adapter 形状差异大，不在此列） */
const PROVIDER_WRITE_METHODS = [
  "create",
  "createMany",
  "update",
  "updateMany",
  "deleteOne",
  "deleteMany",
] as const;

/**
 * 第 1 层只读拦截（AGENTS §五表：provider 层，fetch 之前抛 ReadOnlyViolationError）的**唯一实现**。
 *
 * 此前 supabase / rest / jsondir 三家 adapter 各自手抄六个写方法 stub——规则相同、只有文案不同，
 * 新增一个写方法（或新 adapter）就要记得抄第四份。收成 wrapper 后：
 *   - `writable: false` → 六个写方法整体替换为 guard（行为与原 stub 逐一致）；
 *   - `writable: true` → 原样返回（mock/pglite/proxy 的可写语义不受影响）；
 *   - **writable 的判定仍由各 adapter 自己给**：supabase 传 `!readOnly`（VITE_PG_ALLOW_WRITE
 *     逃生口的执法点，铁律 3），rest/jsondir 传 false（这两种 kind 永远不可写）。
 *     kind 白名单（WRITABLE_DATA_SOURCE_KINDS）的判定仍单源在第 0 层（spec/runtime.ts）
 *     与服务端写网关（dataProxy.write）——本 wrapper 不改判据，只收实现。
 *
 * 三层拦截的层数不变：第 1 层 = 本 wrapper；第 2 层 = 各 adapter 的 fetch 拦截
 * （supabase client.ts 非 GET 出网拦截、rest request() 的 GET-only）；第 3 层 = introspection 客户端。
 */
export function withWriteGuard(provider: DataProvider, options: { writable: boolean; deny: (action: string) => Error }): DataProvider {
  if (options.writable) return provider;
  const guarded = { ...provider } as Record<string, unknown>;
  for (const method of PROVIDER_WRITE_METHODS) {
    if (typeof provider[method] !== "function") continue;
    guarded[method] = () => {
      throw options.deny(method);
    };
  }
  return guarded as unknown as DataProvider;
}
