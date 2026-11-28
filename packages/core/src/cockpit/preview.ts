/**
 * 驾驶舱设计器 ↔ workbench 预览通道的地址与来源判定。
 *
 * 纯函数，便于单测/门禁：URL 形状、project/embed/previewOrigin 三个参数、workbench origin。
 */
export function workbenchOriginOf(workbenchUrl: string | undefined): string | undefined {
  if (!workbenchUrl) return undefined;
  try {
    const url = new URL(workbenchUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function buildPreviewUrl(
  workbenchUrl: string,
  pageId: string,
  cockpitOrigin: string,
): string | undefined {
  if (!workbenchUrl) return undefined;
  try {
    const url = new URL(workbenchUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    // 独立入口：不加载鉴权/菜单，B2 起只读拉取项目配置与只读数据通道（见 studio-cockpit.md §3.5）。
    url.pathname = `${url.pathname.replace(/\/$/, "")}/preview.html`;
    url.search = "";
    url.searchParams.set("page", pageId);
    url.searchParams.set("previewOrigin", cockpitOrigin);
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
