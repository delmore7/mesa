/**
 * 审计导出（CSV，客户端生成）。
 *
 * 为什么不在服务端做：导出是「把已经看得到的行拿走」，不需要新的权限面；
 * 多一个下载端点就多一个必须单独鉴权、单独限流、单独防注入（CSV formula injection）
 * 的入口。浏览器生成只需要防一样东西——单元格以 `= + - @` 开头时会被 Excel 当公式，
 * 前面补一个单引号即可（RFC4180 双引号转义解决分隔与换行）。
 */
import type { SystemAuditView } from "../../../system/types.ts";

const HEADER = ["时间", "来源", "操作者", "动作", "对象", "对象ID", "结果", "明细"];

function cell(raw: unknown): string {
  const text = raw === null || raw === undefined ? "" : String(raw);
  // 公式注入：Excel 会把 =cmd 之类当公式执行；单引号前缀让它保持文本
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function auditCsv(entries: SystemAuditView[]): string {
  const lines = [HEADER.map(cell).join(",")];
  for (const entry of entries) {
    lines.push(
      [
        entry.createdAt,
        entry.source,
        entry.actor,
        entry.action,
        entry.entity,
        entry.entityId ?? "",
        entry.status ?? "",
        entry.detail ? JSON.stringify(entry.detail) : "",
      ]
        .map(cell)
        .join(","),
    );
  }
  // BOM：Excel 打开 UTF-8 CSV 不带 BOM 会把中文显示成乱码
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

/**
 * 交给浏览器下载（Blob + `a[download]`）。
 *
 * 放在这里而不是页面里：它和 CSV 编码是同一件事（导出），页面只负责「什么时候点」。
 * `index.tsx` 有 120 行的编排层上限（page-layout.md L2），把这类实现细节留在页面里
 * 会逼着后来者去删注释——删掉的通常是最该留的那几条。
 */
export function downloadCsv(content: string): void {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `modu-audit-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}
