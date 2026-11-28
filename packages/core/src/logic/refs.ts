/**
 * 命令层步骤引用（business-logic.md §3.4）：`$绑定名.路径`，与页面层 $state 语法互斥。
 *
 * 为什么两套语法：命令没有页面状态、页面没有步骤绑定——混用会让校验器
 * 无法判断引用解析自哪里（§7 会话记录）。绑定环境由命令执行器累积：
 * { input, entity, params, derived, decision, actor, org, ...into 绑定 }。
 *
 * 注意：这里是**点分路径**（$input.itemId），不是页面层的 JSON-Pointer（/input/itemId）。
 */

/** 解析 "$input.itemId" / "$derived.amount" / "$decision" */
export function readRef(ref: string, bindings: Record<string, unknown>): unknown {
  if (typeof ref !== "string" || !ref.startsWith("$")) return undefined;
  const path = ref.slice(1);
  if (!path) return undefined;
  const segments = path.split(".").filter(Boolean);
  let current: unknown = bindings;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") {
      current = undefined;
      break;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  // "$decision"（无路径）→ 取 decide 的原始结论值，而不是整个 Decision 对象
  if (path === "decision" && current !== null && typeof current === "object" && "value" in (current as Record<string, unknown>)) {
    return (current as { value?: unknown }).value;
  }
  /*
   * "$actor" / "$org"（无路径）→ 直接给 id 字符串。
   *
   * 写库时绝大多数用途是 `owner_id: "$actor"` / `org_id: "$org"`（一列一个标量），
   * 让调用方每处都写 `$actor.id` 只会换来一堆漏写 `.id` 而落库成 "[object Object]" 的事故；
   * 需要别的属性时照常走 `$actor.orgId` 这类路径。
   */
  if ((path === "actor" || path === "org") && current !== null && typeof current === "object") {
    const id = (current as { id?: unknown }).id;
    return typeof id === "string" ? id : undefined;
  }
  return current;
}
