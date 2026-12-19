import { DownloadOutlined } from "@ant-design/icons";
import { Button, Modal, Result, Space, Spin, Typography } from "antd";
import { useEffect, useState } from "react";

import { createPreviewTicket } from "./preview/api.ts";
import { DocxPreview } from "./preview/DocxPreview.tsx";
import { ImagePreview } from "./preview/ImagePreview.tsx";
import { PdfPreview } from "./preview/PdfPreview.tsx";
import { TextPreview } from "./preview/TextPreview.tsx";
import type { PreviewSession } from "./preview/types.ts";
import { XlsxPreview } from "./preview/XlsxPreview.tsx";

export interface AttachmentPreviewItem {
  id: string;
  filename: string;
  mime: string;
  size: number;
}

type PreviewState =
  | { phase: "loading" }
  | { phase: "ready"; session: PreviewSession }
  | { phase: "unsupported"; message: string }
  | { phase: "error"; message: string };

interface AttachmentPreviewModalProps {
  attachment: AttachmentPreviewItem | null;
  onClose: () => void;
  onDownload: () => void;
}

function Viewer({ session }: { session: PreviewSession }): React.ReactElement {
  switch (session.kind) {
    case "pdf":
      return <PdfPreview session={session} />;
    case "image":
      return <ImagePreview session={session} />;
    case "markdown":
      return <TextPreview session={session} markdown />;
    case "text":
      return <TextPreview session={session} />;
    case "docx":
      return <DocxPreview session={session} />;
    case "xlsx":
      return <XlsxPreview session={session} />;
  }
}

/**
 * 附件在线预览壳：向后端申请短票据 → 按嗅探类型分发查看器。
 * 不支持的类型/解析失败一律保留「下载原文件」出口，不把用户困在空白弹窗里。
 */
export function AttachmentPreviewModal({ attachment, onClose, onDownload }: AttachmentPreviewModalProps): React.ReactElement {
  const [state, setState] = useState<PreviewState>({ phase: "loading" });
  const [reloadTick, setReloadTick] = useState(0);
  const attachmentId = attachment?.id ?? "";

  useEffect(() => {
    if (!attachmentId) return;
    const controller = new AbortController();
    let cancelled = false;
    setState({ phase: "loading" });
    void (async () => {
      try {
        const { status, body } = await createPreviewTicket(attachmentId, controller.signal);
        if (cancelled) return;
        if (status === 200 && body.ok && body.preview) {
          setState({ phase: "ready", session: body.preview });
        } else if (status === 415) {
          setState({ phase: "unsupported", message: body.error?.message ?? "该类型暂不支持在线预览，请下载查看" });
        } else {
          setState({ phase: "error", message: body.error?.message ?? `无法创建预览会话（HTTP ${status}）` });
        }
      } catch (cause) {
        if (!cancelled && !controller.signal.aborted) {
          setState({ phase: "error", message: cause instanceof Error ? cause.message : "无法创建预览会话" });
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [attachmentId, reloadTick]);

  const kindLabel = state.phase === "ready" ? ` · ${state.session.kind.toUpperCase()}` : "";
  return (
    <Modal
      open={Boolean(attachment)}
      title={
        <Typography.Text ellipsis style={{ maxWidth: "calc(94vw - 150px)" }}>
          {attachment?.filename ?? ""}
          <Typography.Text type="secondary" style={{ fontWeight: 400 }}>{kindLabel}</Typography.Text>
        </Typography.Text>
      }
      width="min(1040px, 94vw)"
      centered
      destroyOnHidden
      onCancel={onClose}
      styles={{ body: { height: "min(74vh, 820px)", minHeight: 360, overflow: "hidden", paddingTop: 8 } }}
      footer={
        <Space>
          <Button icon={<DownloadOutlined />} onClick={onDownload} disabled={!attachment}>下载原文件</Button>
          <Button onClick={onClose}>关闭</Button>
        </Space>
      }
    >
      {state.phase === "loading" ? (
        <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Spin tip="正在准备预览…" />
        </div>
      ) : null}
      {state.phase === "ready" ? <Viewer key={`${state.session.ticket}:${reloadTick}`} session={state.session} /> : null}
      {state.phase === "unsupported" ? (
        <Result
          status="info"
          title="暂不支持在线预览"
          subTitle={`${state.message}。可下载原文件后用本地软件打开。`}
        />
      ) : null}
      {state.phase === "error" ? (
        <Result
          status="warning"
          title="预览加载失败"
          subTitle={state.message}
          extra={<Button onClick={() => setReloadTick((value) => value + 1)}>重试</Button>}
        />
      ) : null}
    </Modal>
  );
}
