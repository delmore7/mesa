/** 生成 HTML 预览文档：禁用脚本、插件与外部请求；样式允许内联以承载 Markdown/Word 排版 */
const PREVIEW_CSP =
  "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function head(title: string, extraStyle = ""): string {
  return (
    '<meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    `<title>${escapeHtml(title)}</title>` +
    "<style>" +
    "html,body{margin:0;padding:0;background:#fff;color:#1f2328;}" +
    "body{font:14px/1.7 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;padding:20px 24px;box-sizing:border-box;word-wrap:break-word;}" +
    extraStyle +
    "</style>"
  );
}

const MARKDOWN_STYLE =
  "h1,h2,h3,h4{margin:1.1em 0 .5em;line-height:1.35;}h1{font-size:1.7em;}h2{font-size:1.4em;}h3{font-size:1.2em;}" +
  "p{margin:.6em 0;}a{color:#1677ff;}blockquote{margin:.8em 0;padding:.1em 1em;border-left:3px solid #d0d7de;color:#59636e;}" +
  "pre{background:#f6f8fa;padding:12px 14px;border-radius:6px;overflow:auto;font:12.5px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;}" +
  "code{font:12.5px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;background:#f6f8fa;padding:.15em .35em;border-radius:4px;}pre code{background:none;padding:0;}" +
  "table{border-collapse:collapse;margin:.8em 0;max-width:100%;display:block;overflow:auto;}th,td{border:1px solid #d0d7de;padding:6px 10px;text-align:left;}th{background:#f6f8fa;}" +
  "img{max-width:100%;height:auto;}hr{border:0;border-top:1px solid #d0d7de;margin:1.2em 0;}";

const PLAIN_STYLE =
  "body{padding:16px 20px;}pre.plain{margin:0;white-space:pre-wrap;word-break:break-word;font:12.5px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace;}";

export function buildMarkdownDocument(sanitizedHtml: string, title: string): string {
  return `<!doctype html><html><head>${head(title, MARKDOWN_STYLE)}</head><body>${sanitizedHtml}</body></html>`;
}

export function buildPlainTextDocument(text: string, title: string): string {
  return `<!doctype html><html><head>${head(title, PLAIN_STYLE)}</head><body><pre class="plain">${escapeHtml(text)}</pre></body></html>`;
}

/** docx-preview 的挂载骨架：无脚本，父页面仅通过 allow-same-origin 写入渲染结果 */
export function buildDocxFrameDocument(): string {
  return `<!doctype html><html><head>${head("", "body{padding:0;background:#f2f3f5;}")}</head><body></body></html>`;
}
