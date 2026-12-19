import readXlsxFile from "read-excel-file/web-worker";

import { PREVIEW_LIMITS } from "./limits.ts";
import type { XlsxPreviewResult, XlsxPreviewSheet, XlsxWorkerResponse } from "./xlsxTypes.ts";

interface WorkerScope {
  onmessage: ((event: MessageEvent<{ buffer: ArrayBuffer }>) => void) | null;
  postMessage: (message: XlsxWorkerResponse) => void;
}

const scope = self as unknown as WorkerScope;

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  }
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(value).slice(0, PREVIEW_LIMITS.cellMaxChars);
}

function buildPreview(sheets: Array<{ sheet: string; data: unknown[][] }>): XlsxPreviewResult {
  const maxSheets = Math.min(sheets.length, PREVIEW_LIMITS.sheetMaxCount);
  let usedCells = 0;
  const out: XlsxPreviewSheet[] = [];
  let truncatedCells = false;
  for (let index = 0; index < maxSheets; index += 1) {
    const source = sheets[index]!;
    const allRows = source.data;
    let columnCount = 0;
    for (const row of allRows.slice(0, PREVIEW_LIMITS.rowMax)) {
      columnCount = Math.max(columnCount, Math.min(row.length, PREVIEW_LIMITS.colMax));
    }
    const remaining = Math.max(PREVIEW_LIMITS.totalCellMax - usedCells, 0);
    const cellBudgetRows = columnCount > 0 ? Math.floor(remaining / columnCount) : PREVIEW_LIMITS.rowMax;
    const takeRows = Math.min(allRows.length, PREVIEW_LIMITS.rowMax, Math.max(cellBudgetRows, 0));
    if (takeRows < Math.min(allRows.length, PREVIEW_LIMITS.rowMax)) truncatedCells = true;
    const rows = allRows.slice(0, takeRows).map((row) => {
      const cells: string[] = [];
      for (let col = 0; col < columnCount; col += 1) cells.push(cellText(row[col]));
      return cells;
    });
    usedCells += rows.length * columnCount;
    out.push({
      name: source.sheet || `Sheet ${index + 1}`,
      rows,
      rowCount: allRows.length,
      columnCount,
      truncatedRows: allRows.length > rows.length,
      truncatedCols: allRows.slice(0, PREVIEW_LIMITS.rowMax).some((row) => row.length > PREVIEW_LIMITS.colMax),
    });
  }
  return {
    sheets: out,
    sheetCount: sheets.length,
    truncatedSheets: sheets.length > PREVIEW_LIMITS.sheetMaxCount,
    truncatedCells,
  };
}

function parseError(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (code === "XLS_FILE_NOT_SUPPORTED") return "暂不支持旧版 .xls，请下载后用本地软件打开或另存为 .xlsx。";
  if (code === "INVALID_ZIP" || code === "FILE_NOT_SUPPORTED" || code === "NO_DATA") return "表格文件损坏或格式不受支持。";
  return error instanceof Error ? error.message : "表格解析失败";
}

scope.onmessage = (event) => {
  const { buffer } = event.data;
  void (async () => {
    try {
      const sheets = await readXlsxFile(buffer, { trim: false, worker: false });
      scope.postMessage({ ok: true, result: buildPreview(sheets as Array<{ sheet: string; data: unknown[][] }>) });
    } catch (error) {
      scope.postMessage({ ok: false, error: parseError(error) });
    }
  })();
};
