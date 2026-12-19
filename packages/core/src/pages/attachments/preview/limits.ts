/** 预览侧硬上限：宁可截断并提示下载，也不让一个文档拖死浏览器标签页。 */
export const PREVIEW_LIMITS = {
  docxMaxBytes: 25 * 1024 * 1024,
  xlsxMaxBytes: 25 * 1024 * 1024,
  zipMaxEntries: 4096,
  zipMaxUncompressedBytes: 64 * 1024 * 1024,
  zipMaxRatio: 200,
  sheetMaxCount: 10,
  rowMax: 500,
  colMax: 50,
  cellMaxChars: 2000,
  totalCellMax: 60_000,
} as const;
