/**
 * 扩展清单依赖解析（architecture.md §13-B5 / extension-model.md §6：无环依赖校验 ADP）。
 *
 * 输入是 scanProjectExtensions() 产出的清单（id 已去重、dependencies 已做结构校验），
 * 这里只做三件语义事：
 *   1. 引用存在性：dependencies 只能引用同一应用 `.modu/extensions/` 里已声明的清单 id；
 *   2. 状态一致：启用的清单不能依赖 enabled:false 的清单（被关的清单不再装载）；
 *   3. 无环（ADP）：依赖图成环时点名环路径，fail-closed。
 *
 * 纯函数、确定性输出；check / serve / `modu test` 共用这一份判定，没有第二实现。
 */
export interface ExtensionDepNode {
  id: string;
  /** 相对项目根的清单路径（报错点名用） */
  file: string;
  enabled: boolean;
  dependencies: readonly string[];
}

export type ExtensionDepProblemCode =
  | "PLUGIN_DEP_MISSING"
  | "PLUGIN_DEP_DISABLED"
  | "PLUGIN_DEP_CYCLE";

export interface ExtensionDepProblem {
  code: ExtensionDepProblemCode;
  message: string;
}

export interface ExtensionDepResult {
  /** 拓扑序（被依赖者在前；Kahn + 字母序保稳定）；成环时只含环外节点 */
  order: string[];
  problems: ExtensionDepProblem[];
}

export function resolveExtensionOrder(manifests: readonly ExtensionDepNode[]): ExtensionDepResult {
  const problems: ExtensionDepProblem[] = [];
  const byId = new Map(manifests.map((manifest) => [manifest.id, manifest]));

  for (const manifest of manifests) {
    if (!manifest.enabled) continue; // 关闭的清单不装载，依赖关系不生效
    for (const dep of manifest.dependencies) {
      const target = byId.get(dep);
      if (!target) {
        problems.push({
          code: "PLUGIN_DEP_MISSING",
          message: `清单 ${manifest.id}（${manifest.file}）依赖的清单 "${dep}" 不存在——dependencies 只能引用同一应用 .modu/extensions/ 里已声明的清单 id`,
        });
      } else if (!target.enabled) {
        problems.push({
          code: "PLUGIN_DEP_DISABLED",
          message: `清单 ${manifest.id}（${manifest.file}）依赖的清单 "${dep}" 是 enabled:false——启用的清单不能依赖被关闭的清单（要么开启它，要么去掉依赖）`,
        });
      }
    }
  }

  // Kahn：节点 = 全部清单；边 = 被依赖 → 依赖者。已报 MISSING 的边不参与成环判定（避免双重报错）。
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const manifest of manifests) {
    indegree.set(manifest.id, 0);
    dependents.set(manifest.id, []);
  }
  for (const manifest of manifests) {
    for (const dep of manifest.dependencies) {
      if (!byId.has(dep)) continue;
      indegree.set(manifest.id, (indegree.get(manifest.id) ?? 0) + 1);
      dependents.get(dep)!.push(manifest.id);
    }
  }
  const ready = manifests
    .filter((manifest) => indegree.get(manifest.id) === 0)
    .map((manifest) => manifest.id)
    .sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const child of dependents.get(id)!) {
      const next = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, next);
      if (next === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }

  if (order.length < manifests.length) {
    const remaining = manifests.filter((manifest) => !order.includes(manifest.id)).map((manifest) => manifest.id);
    problems.push({
      code: "PLUGIN_DEP_CYCLE",
      message: `清单依赖存在环：${extractCyclePath(remaining, byId).join(" → ")}（先解开 dependencies 环再启用）`,
    });
  }
  return { order, problems };
}

/** 环里的每个节点都有指向环内的依赖；从任一节点沿依赖走，回到走过的节点即得环路径。 */
function extractCyclePath(remaining: readonly string[], byId: Map<string, ExtensionDepNode>): string[] {
  const remainingSet = new Set(remaining);
  const seen = new Map<string, number>();
  const path: string[] = [];
  let current = remaining[0]!;
  while (!seen.has(current)) {
    seen.set(current, path.length);
    path.push(current);
    const deps = byId.get(current)?.dependencies ?? [];
    current = deps.find((dep) => remainingSet.has(dep)) ?? current;
  }
  return [...path.slice(seen.get(current)!), current];
}
