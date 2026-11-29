/**
 * 配方依赖图（S7 / extension-model.md §5：组合而非继承，依赖进 manifest 由无环校验守）。
 *
 * 输入是一组 pack 的核心校验结果（`validatePackCore` 产出）；只在 `kind:"recipe"` 的节点上建图，
 * 边 = `recipe.recipes` 引用（`recipe.*` 命名约定，license 映射 `pack.recipe.*` 有稳定形状）。
 * 纯函数、确定性输出；base 的 `modu pack recipes` 只读命令与 MESA Pro 的安装注册表共用这一份
 * 判定——安装器不另写环检测（与 extensionDeps 同一纪律）。
 */
export interface RecipeGraphNode {
  id: string;
  kind?: string;
  recipe?: { recipes?: string[] };
}

export type RecipeGraphProblemCode =
  | "RECIPE_DEP_MISSING"
  | "RECIPE_DEP_NOT_RECIPE"
  | "RECIPE_DEP_SELF"
  | "RECIPE_DEP_CYCLE";

export interface RecipeGraphProblem {
  code: RecipeGraphProblemCode;
  message: string;
}

export function resolveRecipeOrder(
  packs: readonly RecipeGraphNode[],
): { order: string[]; problems: RecipeGraphProblem[] } {
  const problems: RecipeGraphProblem[] = [];
  const recipes = packs.filter((pack) => pack.kind === "recipe");
  const byId = new Map(recipes.map((pack) => [pack.id, pack]));
  const allIds = new Set(packs.map((pack) => pack.id));

  for (const pack of recipes) {
    for (const dep of pack.recipe?.recipes ?? []) {
      if (dep === pack.id) {
        problems.push({ code: "RECIPE_DEP_SELF", message: `配方 ${pack.id} 依赖自己（自依赖即环）` });
        continue;
      }
      if (!byId.has(dep)) {
        problems.push({
          code: allIds.has(dep) ? "RECIPE_DEP_NOT_RECIPE" : "RECIPE_DEP_MISSING",
          message: allIds.has(dep)
            ? `配方 ${pack.id} 引用的 "${dep}" 不是 recipe pack（kind 必须是 recipe）`
            : `配方 ${pack.id} 引用的 "${dep}" 不在本批 pack 里（补齐后再校验图）`,
        });
      }
    }
  }

  // Kahn：边 = 被依赖 → 依赖者；已报 MISSING 的边不参与成环判定（避免双重报错）。
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const pack of recipes) {
    indegree.set(pack.id, 0);
    dependents.set(pack.id, []);
  }
  for (const pack of recipes) {
    for (const dep of pack.recipe?.recipes ?? []) {
      if (!byId.has(dep) || dep === pack.id) continue;
      indegree.set(pack.id, (indegree.get(pack.id) ?? 0) + 1);
      dependents.get(dep)!.push(pack.id);
    }
  }
  const ready = recipes.filter((pack) => indegree.get(pack.id) === 0).map((pack) => pack.id).sort();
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

  if (order.length < recipes.length) {
    const remaining = recipes.filter((pack) => !order.includes(pack.id)).map((pack) => pack.id);
    problems.push({
      code: "RECIPE_DEP_CYCLE",
      message: `配方依赖存在环：${extractCyclePath(remaining, byId).join(" → ")}（先解开 recipe.recipes 环再分发）`,
    });
  }
  return { order, problems };
}

/** 环里的每个节点都有指向环内的依赖；从任一节点沿依赖走，回到走过的节点即得环路径。 */
function extractCyclePath(remaining: readonly string[], byId: Map<string, RecipeGraphNode>): string[] {
  const remainingSet = new Set(remaining);
  const seen = new Map<string, number>();
  const path: string[] = [];
  let current = remaining[0]!;
  while (!seen.has(current)) {
    seen.set(current, path.length);
    path.push(current);
    const deps = byId.get(current)?.recipe?.recipes ?? [];
    current = deps.find((dep) => remainingSet.has(dep)) ?? current;
  }
  return [...path.slice(seen.get(current)!), current];
}
