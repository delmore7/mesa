import { Alert, Button, Spin } from "antd";
import { useEffect, useState } from "react";

import { fetchPreviewContent } from "./api.ts";
import { PREVIEW_LIMITS } from "./limits.ts";
import type { PreviewSession } from "./types.ts";
import { parseXlsxInWorker } from "./xlsxClient.ts";
import type { XlsxPreviewResult } from "./xlsxTypes.ts";
import { guardZip } from "./zipGuard.ts";

function columnLabel(index: number): string {
  let value = index + 1;
  let label = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}

const cellStyle: React.CSSProperties = {
  border: "1px solid #e5e7eb",
  padding: "4px 8px",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  verticalAlign: "top",
  minWidth: 72,
  maxWidth: 360,
};

export function XlsxPreview({ session }: { session: PreviewSession }): React.ReactElement {
  const [result, setResult] = useState<XlsxPreviewResult | null>(null);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setResult(null);
    setError(null);
    setActive(0);
    if (session.size > PREVIEW_LIMITS.xlsxMaxBytes) {
      setError(`文件较大（${(session.size / 1024 / 1024).toFixed(1)} MB），请下载后用本地软件查看。`);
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
        const parsed = await parseXlsxInWorker(data);
        if (!cancelled) setResult(parsed);
      } catch (cause) {
        if (!cancelled && !controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "Excel 加载失败");
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [session.ticket, session.size]);

  if (error) return <Alert type="error" showIcon message="无法预览该 Excel 文件" description={error} />;
  if (!result) return <div style={{ padding: 48, textAlign: "center" }}><Spin tip="正在解析表格…" /></div>;
  if (result.sheets.length === 0) return <Alert type="info" showIcon message="工作簿中没有可预览的工作表" />;
  const sheet = result.sheets[Math.min(active, result.sheets.length - 1)]!;
  const notices: string[] = [];
  if (result.truncatedSheets) notices.push(`仅显示前 ${PREVIEW_LIMITS.sheetMaxCount} 个工作表（共 ${result.sheetCount} 个）`);
  if (sheet.truncatedRows) notices.push(`仅显示前 ${sheet.rows.length} 行（共 ${sheet.rowCount} 行）`);
  if (sheet.truncatedCols) notices.push(`仅显示前 ${PREVIEW_LIMITS.colMax} 列`);
  if (result.truncatedCells) notices.push("表格过大，已截断后续内容");
  if (notices.length === 0) notices.push("仅展示单元格显示值与基础结构，不计算公式、不保留样式和图表");

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {result.sheets.map((item, index) => (
          <Button
            key={`${item.name}-${index}`}
            size="small"
            type={index === active ? "primary" : "default"}
            onClick={() => setActive(index)}
          >
            {item.name}
          </Button>
        ))}
      </div>
      <Alert type="info" showIcon message={notices.join("；")} />
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", border: "1px solid #f0f0f0", borderRadius: 6 }}>
        {sheet.rows.length === 0 ? (
          <div style={{ padding: 24, color: "#888" }}>空工作表</div>
        ) : (
          <table aria-label={`工作表：${sheet.name}`} style={{ borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr>
                <th style={{ ...cellStyle, background: "#fafafa", position: "sticky", top: 0, left: 0, zIndex: 2, minWidth: 42, textAlign: "center" }}>#</th>
                {Array.from({ length: sheet.columnCount }, (_, index) => (
                  <th key={index} style={{ ...cellStyle, background: "#fafafa", position: "sticky", top: 0, zIndex: 1, textAlign: "center", color: "#666" }}>
                    {columnLabel(index)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  <th style={{ ...cellStyle, background: "#fafafa", color: "#888", textAlign: "center", position: "sticky", left: 0 }}>{rowIndex + 1}</th>
                  {Array.from({ length: sheet.columnCount }, (_, colIndex) => (
                    <td key={colIndex} style={cellStyle}>{row[colIndex] ?? ""}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
