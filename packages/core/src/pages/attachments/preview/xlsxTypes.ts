export interface XlsxPreviewSheet {
  name: string;
  rows: string[][];
  rowCount: number;
  columnCount: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

export interface XlsxPreviewResult {
  sheets: XlsxPreviewSheet[];
  sheetCount: number;
  truncatedSheets: boolean;
  truncatedCells: boolean;
}

export type XlsxWorkerResponse =
  | { ok: true; result: XlsxPreviewResult }
  | { ok: false; error: string };
