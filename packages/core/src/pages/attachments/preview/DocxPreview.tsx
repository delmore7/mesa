import { Alert, Spin } from "antd";
import { useEffect, useRef, useState } from "react";

import { fetchPreviewContent } from "./api.ts";
import { buildDocxFrameDocument } from "./documentFrame.ts";
import { PREVIEW_LIMITS } from "./limits.ts";
import { SafeHtmlFrame } from "./SafeHtmlFrame.tsx";
import type { PreviewSession } from "./types.ts";
import { guardZip } from "./zipGuard.ts";

/**
 * DOCX：解析与渲染在父页面，但结果只写进 sandbox="allow-same-origin" 的无脚本 iframe。
 * 文档内嵌 HTML/事件属性即便漏网也无法执行；外部图片/字体被 CSP 拦截。
 */
export function DocxPreview({ session }: { session: PreviewSession }): React.ReactElement {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [buffer, setBuffer] = useState<ArrayBuffer | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [rendering, setRendering] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBuffer(null);
    setRendering(true);
    setError(null);
    if (session.size > PREVIEW_LIMITS.docxMaxBytes) {
      setError(`文件较大（${(session.size / 1024 / 1024).toFixed(1)} MB），请下载后用本地软件查看。`);
      setRendering(false);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchPreviewContent(session.ticket, { signal: controller.signal });
        const data = await response.arrayBuffer();
        const guarded = guardZip(data);
        if (!guarded.ok) throw new Error(guarded.reason);
        if (!cancelled) setBuffer(data);
      } catch (cause) {
        if (!cancelled && !controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "DOCX 加载失败");
          setRendering(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [session.ticket, session.size]);

  useEffect(() => {
    if (!buffer || !frameReady) return;
    let cancelled = false;
    void (async () => {
      try {
        const { renderAsync } = await import("docx-preview");
        const doc = frameRef.current?.contentDocument;
        if (!doc) throw new Error("预览容器不可用");
        if (cancelled) return;
        doc.body.innerHTML = "";
        await renderAsync(buffer, doc.body, doc.head, {
          className: "docx-preview",
          inWrapper: true,
          breakPages: true,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          useBase64URL: true,
        });
        if (!cancelled) setRendering(false);
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? `文档解析失败：${cause.message}` : "DOCX 解析失败");
          setRendering(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [buffer, frameReady]);

  return (
    <div style={{ position: "relative", height: "100%", background: "#f2f3f5" }}>
      <SafeHtmlFrame
        title={`预览：${session.filename}`}
        document={buildDocxFrameDocument()}
        frameRef={(frame) => {
          frameRef.current = frame;
        }}
        onLoad={() => setFrameReady(true)}
        allowSameOrigin
      />
      {rendering && !error ? (
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(255,255,255,.72)" }}>
          <Spin tip="正在渲染 Word 文档…" />
        </div>
      ) : null}
      {error ? (
        <div style={{ position: "absolute", inset: 0, padding: 24, background: "#fff", overflow: "auto" }}>
          <Alert type="error" showIcon message="无法预览该 Word 文档" description={error} />
          <div style={{ marginTop: 12, color: "#666" }}>复杂版式、旧版 .doc 或加密文档可能无法在线呈现，请下载后用本地软件打开。</div>
        </div>
      ) : null}
    </div>
  );
}
