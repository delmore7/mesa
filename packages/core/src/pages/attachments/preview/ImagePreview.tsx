import { Alert, Spin } from "antd";
import { useEffect, useState } from "react";

import { fetchPreviewContent } from "./api.ts";
import type { PreviewSession } from "./types.ts";

/** 仅光栅图（服务端按魔数识别）；SVG 不会进入这里 */
export function ImagePreview({ session }: { session: PreviewSession }): React.ReactElement {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    let cancelled = false;
    setSrc(null);
    setError(null);
    void (async () => {
      try {
        const response = await fetchPreviewContent(session.ticket, { signal: controller.signal });
        const blob = await response.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      } catch (cause) {
        if (!cancelled && !controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "图片加载失败");
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [session.ticket]);

  if (error) return <Alert type="error" showIcon message="无法预览该图片" description={error} />;
  if (!src) return <div style={{ padding: 48, textAlign: "center" }}><Spin tip="正在加载图片…" /></div>;
  return (
    <div style={{ height: "100%", overflow: "auto", display: "flex", alignItems: "center", justifyContent: "center", background: "#f5f5f5", borderRadius: 6 }}>
      <img src={src} alt={session.filename} style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", display: "block" }} />
    </div>
  );
}
