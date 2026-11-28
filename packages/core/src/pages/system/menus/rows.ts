/**
 * 骨架导航的展示投影：分组 + 子页拍成两层扁平结构（侧栏也按这个顺序渲染）。
 *
 * 为什么不在 `index.tsx` 里：`page-layout.md` 的 L2 约束要求页面的 `index.tsx`
 * 只做布局与路由参数（≤120 行），「数据怎么排」属于表格这一层。
 * 放在这里也顺手给了它一个能被单测的地方。
 */
import type { SystemMenuRow } from "../../../system/repository.ts";

import type { SystemMenuView } from "./MenuTable.tsx";

/** 一级分组（`parentId === null`）在最前，其余按 `sort` 升序；没有分组时返回空 */
export function toMenuRows(menus: SystemMenuRow[]): SystemMenuView[] {
  const group = menus.find((row) => row.parentId === null);
  const children = menus.filter((row) => row.parentId !== null).sort((a, b) => a.sort - b.sort);
  return group ? [{ ...group, depth: 0 }, ...children.map((row) => ({ ...row, depth: 1 }))] : [];
}
