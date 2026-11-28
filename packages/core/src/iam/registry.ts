/**
 * 生成即登记：把资源页与低码页面同步到权限码目录。
 *
 * 为什么单独一个文件而不是塞进 bootstrap：
 * ① 它要**订阅**两个 store（resourceStore / specStore），有生命周期，不只是启动时跑一次；
 * ② 它把 L1（iam）与 L2（lowcode/spec）接在一起 —— 这条依赖只允许出现在 shell 层，
 *    不能出现在 iam 内部（否则骨架反向依赖配置层，见 AGENTS.md 第二节）。
 *
 * 幂等策略：每次变更都「全量重算 + 对比差异」，而不是增量累加。
 * 增量累加会出现「资源删了、权限码还在」的漂移；全量重算天然不会。
 */
import type { PermissionObject } from "./model.ts";

interface RegistryIamStore {
  registerPermissionObjects: (objects: PermissionObject[]) => void;
  unregisterPermissionObjects: (codes: string[]) => void;
}

interface ResourceLike {
  id: string;
  label: string;
  group?: string;
  enabled?: boolean;
}

interface SpecLike {
  id: string;
  title: string;
  group?: string;
}

/**
 * store 的最小订阅面。
 *
 * `getSnapshot` 用 `any` 而不是泛型：两个 store 的快照类型比这里的结构更具体
 * （`ResourceConfig[]` / `PageSpecV2[]`），用 `unknown` 会拒绝赋值。
 * 这里只读 id/label/group 三个字段，结构收敛在读侧完成。
 */
interface Subscribable {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => unknown;
}

export interface RegistryDeps {
  iamStore: RegistryIamStore;
  resourceStore: Subscribable;
  specStore: Subscribable;
  buildPermissionObjects: (input: {
    resources: Array<{ id: string; label: string; group?: string }>;
    pages: Array<{ id: string; title: string; group?: string }>;
  }) => PermissionObject[];
}

/**
 * 安装注册器：立即同步一次，之后跟随两个 store 变更。
 *
 * 返回取消订阅函数（供测试或热更新使用）。
 */
export function installPermissionRegistry(deps: RegistryDeps): () => void {
  let previous = new Set<string>();

  const sync = (): void => {
    // 两个 store 的快照都是 `{ configs }` / `{ specs }` 包装对象，不是数组
    const resourceState = deps.resourceStore.getSnapshot() as { configs?: ResourceLike[] } | undefined;
    const specState = deps.specStore.getSnapshot() as { specs?: SpecLike[] } | undefined;
    const resources = resourceState?.configs ?? [];
    const pages = specState?.specs ?? [];

    const objects = deps.buildPermissionObjects({
      // 停用的资源不再授权（它的页面在菜单里也隐藏了）
      resources: resources
        .filter((item) => item.enabled !== false)
        .map((item) => ({ id: item.id, label: item.label, group: item.group })),
      pages: pages.map((item) => ({ id: item.id, title: item.title, group: item.group })),
    });

    const next = new Set(objects.map((item) => item.code));

    // 先注销消失的（资源被删/被停用），再注册新增的；顺序保证幂等
    const removed = [...previous].filter((code) => !next.has(code));
    if (removed.length > 0) deps.iamStore.unregisterPermissionObjects(removed);

    deps.iamStore.registerPermissionObjects(objects);
    previous = next;
  };

  sync();

  const unsubscribeResources = deps.resourceStore.subscribe(sync);
  const unsubscribeSpecs = deps.specStore.subscribe(sync);

  return () => {
    unsubscribeResources();
    unsubscribeSpecs();
  };
}
