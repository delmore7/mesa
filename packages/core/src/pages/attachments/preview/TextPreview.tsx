import { Alert, Spin } from "antd";
import { useEffect, useState } from "react";

import { fetchPreviewContent } from "./api.ts";
import { buildMarkdownDocument, buildPlainTextDocument } from "./documentFrame.ts";
import { SafeHtmlFrame } from "./SafeHtmlFrame.tsx";
import type { PreviewSession } from "./types.ts";

async function loadText(session: PreviewSession, signal: AbortSignal): Promise<{ text: string; truncated: boolean }> {
  const maxBytes = Math.max(1024, session.textMaxBytes);
  const truncated = session.size > maxBytes;
  const response = await fetchPreviewContent(session.ticket, {
    signal,
    ...(truncated ? { range: `bytes=0-${maxBytes - 1}` } : {}),
  });
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, maxBytes));
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(bytes), truncated };
}

async function sanitizeMarkdown(text: string): Promise<string> {
  const [{ default: MarkdownIt }, { default: DOMPurify }] = await Promise.all([
    import("markdown-it"),
    import("dompurify"),
  ]);
  // html:false 关闭原始 HTML；输出再过白名单清洗，双层防御
  const raw = new MarkdownIt({ html: false, linkify: true, breaks: true }).render(text);
  return String(
    DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: [
        "a", "p", "br", "hr", "strong", "em", "s", "del", "blockquote", "pre", "code",
        "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6",
        "table", "thead", "tbody", "tr", "th", "td", "img",
      ],
      ALLOWED_ATTR: ["href", "title", "src", "alt", "align", "colspan", "rowspan"],
      ALLOW_DATA_ATTR: false,
      FORBID_TAGS: ["style", "form", "input", "button", "iframe", "object", "embed", "svg", "math"],
    }),
  );
}

interface TextPreviewProps {
  session: PreviewSession;
  markdown?: boolean;
}

/** Markdown 与纯文本共用：拉取有上限的字节 → 清洗 → 无脚本 iframe */
export function TextPreview({ session, markdown = false }: TextPreviewProps): React.ReactElement {
  const [doc, setDoc] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setDoc(null);
    setError(null);
    void (async () => {
      try {
        const { text, truncated: cut } = await loadText(session, controller.signal);
        const html = markdown ? await sanitizeMarkdown(text) : null;
        if (cancelled) return;
        setTruncated(cut);
        setDoc(markdown ? buildMarkdownDocument(html ?? "", session.filename) : buildPlainTextDocument(text, session.filename));
      } catch (cause) {
        if (!cancelled && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : "预览加载失败");
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [session.ticket, session.filename, markdown, session.textMaxBytes, session.size]);

  if (error) return <Alert type="error" showIcon message="预览加载失败" description={error} />;
  if (doc === null) return <div style={{ padding: 48, textAlign: "center" }}><Spin tip="正在加载文档…" /></div>;
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", gap: 8 }}>
      {truncated ? (
        <Alert
          type="info"
          showIcon
          message={`内容较长，仅预览前 ${Math.round(session.textMaxBytes / 1024)} KB；完整内容请下载原文件查看。`}
        />
      ) : null}
      <div style={{ flex: 1, minHeight: 0, border: "1px solid #f0f0f0", borderRadius: 6, overflow: "hidden" }}>
        <SafeHtmlFrame title={`预览：${session.filename}`} document={doc} />
      </div>
    </div>
  );
}
