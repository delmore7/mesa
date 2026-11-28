/**
 * 物料文案的纯函数层（无 JSX、无 React）——门禁在 Node 下直接 import 断言，
 * 不为验证把 .tsx 拖进验证链（Node 的类型剥离不认 JSX）。
 */

/**
 * 截断可见性（任务 G 主张 3，R2 风险的关闭项）：结果被 maxRows / 页长截断时，界面必须把
 * 「这是局部」说出口——不允许把截断结果当全量呈现。
 *  - 总数已知且大于已显示行数 → 「共 T 行，按当前页显示前 N 行（截断，不是全量）」；
 *  - 总数未知（通道没给 Content-Range）但行数已顶满页长 → 「总数未知，按当前页显示 N 行」
 *    ——「没问到总数」不等于「全量就在这里」；
 *  - 其余（总数 ≤ 已显示、空结果）→ null（不说废话）。
 */
export function truncationNotice(
  total: number | null | undefined,
  shown: number,
  pageSize?: number,
): string | null {
  if (shown <= 0) return null;
  if (typeof total === "number" && Number.isFinite(total)) {
    return total > shown ? `共 ${total} 行，按当前页显示前 ${shown} 行（截断，不是全量）` : null;
  }
  if (typeof pageSize === "number" && pageSize > 0 && shown >= pageSize) {
    return `总数未知，按当前页显示 ${shown} 行（截断，不是全量）`;
  }
  return null;
}
