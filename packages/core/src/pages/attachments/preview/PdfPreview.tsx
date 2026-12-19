import { Alert, Button, Space, Spin } from "antd";
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";

import { previewContentUrl } from "./api.ts";
import type { PreviewSession } from "./types.ts";

let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;

async function loadPdfJs(): Promise<typeof import("pdfjs-dist")> {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")])
      .then(([lib, worker]) => {
        lib.GlobalWorkerOptions.workerSrc = worker.default;
        return lib;
      })
      .catch((error: unknown) => {
        pdfjsPromise = null;
        throw error;
      });
  }
  return pdfjsPromise;
}

function pdfErrorText(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === "PasswordException") return "加密 PDF 不支持在线预览，请下载后在本地打开。";
  if (name === "InvalidPDFException") return "PDF 文件损坏或格式不受支持。";
  return error instanceof Error ? error.message : "PDF 加载失败";
}

/**
 * PDF：pdf.js worker 解析 + Canvas 渲染（不执行 PDF 内嵌脚本、不创建可点击注释 DOM）。
 * 文件通过短票据 URL + Range 按需读取，不经过整文件 Base64 中转。
 */
export function PdfPreview({ session }: { session: PreviewSession }): React.ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderRef = useRef<RenderTask | null>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [loading, setLoading] = useState(true);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [documentTick, setDocumentTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<typeof import("pdfjs-dist")["getDocument"]> | null = null;
    setPdf(null);
    setNumPages(0);
    setPage(1);
    setZoom(1);
    setLoading(true);
    setError(null);
    setRenderError(null);
    void (async () => {
      try {
        const lib = await loadPdfJs();
        if (cancelled) return;
        task = lib.getDocument({
          url: previewContentUrl(),
          httpHeaders: { "x-modu-preview-ticket": session.ticket },
          withCredentials: false,
          enableXfa: false,
          disableRange: false,
          // 关闭顺序流式读取：pdf.js 先取响应头，再按页用 Range 只取需要的块，
          // 避免大 PDF 在用户只看第一页时就把整个文件拉完
          disableStream: true,
          rangeChunkSize: 64 * 1024,
        });
        const doc = await task.promise;
        if (cancelled) return;
        setPdf(doc);
        setNumPages(doc.numPages);
        setLoading(false);
      } catch (cause) {
        if (!cancelled) {
          setError(pdfErrorText(cause));
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      if (task) void task.destroy().catch(() => undefined);
    };
  }, [session.ticket, documentTick]);

  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    setRenderError(null);
    void (async () => {
      const previous = renderRef.current;
      if (previous) {
        previous.cancel();
        await previous.promise.catch(() => undefined);
      }
      try {
        if (cancelled) return;
        const pdfPage = await pdf.getPage(page);
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = pdfPage.getViewport({ scale: 1.15 * zoom * dpr });
        const context = canvas.getContext("2d");
        if (!context) throw new Error("浏览器不支持 Canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const lib = await loadPdfJs();
        if (cancelled) return;
        const task = pdfPage.render({
          canvas,
          viewport,
          annotationMode: lib.AnnotationMode?.DISABLE ?? 0,
        });
        renderRef.current = task;
        await task.promise;
        if (renderRef.current === task) renderRef.current = null;
      } catch (cause) {
        if (cancelled) return;
        if ((cause as { name?: string } | null)?.name === "RenderingCancelledException") return;
        setRenderError(pdfErrorText(cause));
      }
    })();
    return () => {
      cancelled = true;
      renderRef.current?.cancel();
    };
  }, [pdf, page, zoom]);

  if (error) {
    return (
      <div style={{ padding: 24 }}>
        <Alert
          type="error"
          showIcon
          message="无法预览该 PDF"
          description={error}
          action={<Button size="small" onClick={() => setDocumentTick((value) => value + 1)}>重试</Button>}
        />
      </div>
    );
  }
  if (loading || !pdf) {
    return <div style={{ padding: 48, textAlign: "center" }}><Spin tip="正在加载 PDF…" /></div>;
  }
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "0 0 8px", flexWrap: "wrap" }}>
        <Space size={6}>
          <Button size="small" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>上一页</Button>
          <span style={{ minWidth: 68, textAlign: "center" }}>{page} / {numPages}</span>
          <Button size="small" disabled={page >= numPages} onClick={() => setPage((value) => Math.min(numPages, value + 1))}>下一页</Button>
        </Space>
        <Space size={6}>
          <Button size="small" disabled={zoom <= 0.5} onClick={() => setZoom((value) => Math.max(0.5, value - 0.25))}>−</Button>
          <span style={{ minWidth: 46, textAlign: "center" }}>{Math.round(zoom * 100)}%</span>
          <Button size="small" disabled={zoom >= 3} onClick={() => setZoom((value) => Math.min(3, value + 0.25))}>＋</Button>
        </Space>
      </div>
      {renderError ? (
        <Alert type="error" showIcon message={renderError} style={{ marginBottom: 8 }} />
      ) : null}
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", background: "#525659", borderRadius: 6, padding: 16, textAlign: "center" }}>
        <canvas ref={canvasRef} style={{ display: "inline-block", background: "#fff", boxShadow: "0 2px 10px rgba(0,0,0,.3)" }} />
      </div>
    </div>
  );
}
