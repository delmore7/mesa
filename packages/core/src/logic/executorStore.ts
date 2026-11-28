/**
 * 命令执行器的浏览器宿主（**仅 studio**）。
 *
 * 从 logic/store.ts 拆出来的原因（business-logic.md §8.5.3 断言 18）：workbench 是呈现端，
 * 命令执行器（事务/审计/幂等）不得进它的产物——`verify:surfaces` 用
 * `createCommandExecutor` / `MemoryUnitOfWork` / `CALL_IN_TRANSACTION` 等特征串守护。
 * store 只留 bundle 数据（双端水合用），executor 留在这里。
 */
import { createCommandExecutor, MemoryCommandStore, MemoryUnitOfWork, type CommandExecutor } from "./command.ts";
import { logicStore } from "./store.ts";

const executorCache = new Map<string, CommandExecutor>();

/** store 数据变化时清缓存（save* 之后的下一次 executor() 重建） */
export function invalidateCommandExecutor(): void {
  executorCache.clear();
}

/**
 * 当前应用的命令执行器（appId 级单例，§1.4 断言 15 的浏览器形态）：
 * mock 内存 UoW（与数据源 kind=mock 同级，无网络写请求）；集成执行器不注入
 * → 插槽里的 ctx.call 一律零网络快速失败。
 */
export function commandExecutor(appId: string): CommandExecutor {
  const cached = executorCache.get(appId);
  if (cached) return cached;
  const bundle = logicStore.getBundle();
  const store = new MemoryCommandStore();
  const created = createCommandExecutor({
    commands: bundle.commands,
    rules: bundle.rules,
    integrations: bundle.integrations,
    store,
    uowFactory: () => new MemoryUnitOfWork(store),
  });
  executorCache.set(appId, created);
  return created;
}

/** studio 注入 SpecRenderer 的 runCommand：mock 内存执行器；命令未注册时零副作用失败 */
export function getStudioCommandInvoker(): (
  command: string,
  input: Record<string, unknown>,
) => Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }> {
  const executor = commandExecutor("studio");
  return async (command, input) => {
    const result = await executor.invoke(command, input, { actor: "studio-preview", source: "ui" });
    return { ok: result.ok, data: result.data, error: result.error };
  };
}
