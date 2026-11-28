/**
 * 新建页面模式（B2，2026-11-05）的路由标记与纯校验——不落盘、无 React、无重依赖，
 * pages/frame/Designer/useDesigner/PreviewHost 都能轻量引用。
 *
 * 为什么用 `+new` 当路由标记：`+` 不在 pageId 字符集 `[A-Za-z0-9._-]` 内，
 * 与真实页面的 `#/design/<id>` 天然无碰撞。预览宿主侧同理用 `+draft` 做「任意草稿 id」
 * 的通配标记——新建页面时 spec.id 还没定，预览必须接受 id 变化。
 */
export const CREATE_PAGE_ID = "+new";
export const CREATE_DRAFT_ID = "+draft";

/** 页面 id 规则：与 sidecar `readPageDetail` 的文件安全字符集一致，另加「首字符须是字母数字」。 */
export const PAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 返回 null 表示 id 合法可用（格式层面）；否则给出人可读的问题。 */
export function pageIdProblem(value: string): string | null {
  if (!value) return "页面 id 不能为空";
  if (!PAGE_ID_PATTERN.test(value)) {
    return "页面 id 只能用字母/数字/点/下划线/连字符，且以字母或数字开头（将作为 .modu/specs/<id>.json 的文件名）";
  }
  return null;
}

/** 新建页面的 ChangeSet target（`.modu/` 开头的项目相对路径，信封校验器同款规则）。 */
export function pageTargetOf(pageId: string): string {
  return `.modu/specs/${pageId}.json`;
}
