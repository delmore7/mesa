/** 导入列映射（P2 v1）：CSV 表头 → 模型字段，附带必填校验与错误行号。 */
export interface CsvMapping {
  /** 源表头 → 目标字段；未列出的表头按 ignoreUnknown 处理 */
  columns: Record<string, string>;
  /** 目标字段必填（空串/undefined 算没填） */
  required?: string[];
  /** 未映射的表头是否保留（缺省 false = 丢弃） */
  ignoreUnknown?: boolean;
}

export interface ImportMappingResult {
  rows: Array<Record<string, unknown>>;
  errors: Array<{ row: number; message: string }>;
}

export function mapCsvRows(source: Array<Record<string, unknown>>, mapping: CsvMapping): ImportMappingResult {
  const entries = Object.entries(mapping.columns ?? {});
  if (entries.length === 0) return { rows: [], errors: [{ row: 0, message: "mapping.columns 不能为空" }] };
  const rows: Array<Record<string, unknown>> = [];
  const errors: Array<{ row: number; message: string }> = [];
  source.forEach((record, index) => {
    const rowNo = index + 2; // CSV 第 1 行是表头
    const mapped: Record<string, unknown> = {};
    for (const [sourceName, target] of entries) {
      const source = record ?? {};
      mapped[target] = sourceName in source ? source[sourceName] : source[target];
    }
    if (mapping.ignoreUnknown !== true) {
      const known = new Set(entries.map(([sourceName]) => sourceName));
      for (const [key, value] of Object.entries(record ?? {})) {
        if (!known.has(key) && !(key in mapped)) mapped[key] = value;
      }
    }
    for (const field of mapping.required ?? []) {
      const value = mapped[field];
      if (value === undefined || value === null || value === "") errors.push({ row: rowNo, message: `必填字段 ${field} 为空` });
    }
    rows.push(mapped);
  });
  return { rows, errors };
}
