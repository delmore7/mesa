import type { CSSProperties } from "react";

interface SafeHtmlFrameProps {
  title: string;
  document: string;
  frameRef?: (frame: HTMLIFrameElement | null) => void;
  onLoad?: () => void;
  /** 仅 DOCX 挂载需要 allow-same-origin 让父页面写入 DOM；脚本永不允许 */
  allowSameOrigin?: boolean;
  style?: CSSProperties;
}

/**
 * 脚本禁用 + CSP 的内容隔离区。
 * Markdown/纯文本用 sandbox=""（唯一源，父页面也进不去）；
 * DOCX 用 sandbox="allow-same-origin"（父页面可写入，但文档内脚本仍被 sandbox 禁止）。
 */
export function SafeHtmlFrame({ title, document, frameRef, onLoad, allowSameOrigin, style }: SafeHtmlFrameProps): React.ReactElement {
  return (
    <iframe
      ref={frameRef}
      title={title}
      sandbox={allowSameOrigin ? "allow-same-origin" : ""}
      srcDoc={document}
      referrerPolicy="no-referrer"
      onLoad={onLoad}
      style={{ width: "100%", height: "100%", border: 0, display: "block", background: "#fff", ...style }}
    />
  );
}
