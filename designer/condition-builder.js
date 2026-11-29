/**
 * 条件构建器（零依赖纯函数）：字段/算子/值 ↔ MBEL 条件源。
 * 只负责**简单比较式**的生成与回填；复杂组合（and/or/函数）仍可直接编辑 MBEL。
 * 生成的字符串进入 `edge.condition.source` / 决策表 `when`，因此值必须安全转义。
 */

export const CONDITION_OPS = [
  { op: ">=", label: "≥ 大于等于" },
  { op: "<=", label: "≤ 小于等于" },
  { op: ">", label: "> 大于" },
  { op: "<", label: "< 小于" },
  { op: "==", label: "= 等于" },
  { op: "!=", label: "≠ 不等于" },
];

const OP_RE = /^(>=|<=|==|!=|>|<)$/;
const CONDITION_RE = /^\s*form\.([A-Za-z_][\w.]*)\s*(>=|<=|==|!=|>|<)\s*(.+?)\s*$/;

/** MBEL 字符串字面量（双引号 + 转义反斜杠/双引号/换行） */
export function mbelString(value) {
  const text = String(value);
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;
}

/** 根据字段类型把输入值转成 MBEL 字面量 */
export function mbelLiteral(value, type) {
  const text = String(value ?? "");
  if (type === "number") {
    if (text.trim() === "" || Number.isNaN(Number(text))) return null;
    return String(Number(text));
  }
  if (type === "boolean") {
    if (text !== "true" && text !== "false") return null;
    return text;
  }
  return mbelString(text);
}

/**
 * 生成条件源；字段名必须是标识符（防注入），算子必须来自白名单，
 * 值为 null 表示输入不合法（调用方不得写入 spec）。
 */
export function buildCondition(field, op, value, type = "text") {
  if (typeof field !== "string" || !/^[A-Za-z_][\w.]*$/.test(field)) return null;
  if (typeof op !== "string" || !OP_RE.test(op)) return null;
  const literal = mbelLiteral(value, type);
  if (literal === null) return null;
  return `form.${field} ${op} ${literal}`;
}

/** 回填：只解析 `form.<field> <op> <value>` 单比较式；解析失败返回 null（走手写） */
export function parseCondition(source) {
  if (typeof source !== "string") return null;
  const match = CONDITION_RE.exec(source);
  if (!match) return null;
  const [, field, op, raw] = match;
  let value = raw;
  let type = "text";
  if (/^".*"$/.test(raw)) {
    value = raw.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    type = "text";
  } else if (/^-?\d+(\.\d+)?$/.test(raw)) {
    type = "number";
  } else if (raw === "true" || raw === "false") {
    type = "boolean";
  } else {
    return null;
  }
  return { field, op, value: String(value), type };
}

/** 从 formSpec 取字段清单（designer 侧下拉用） */
export function listFormFields(formSpec) {
  const fields = Array.isArray(formSpec?.fields) ? formSpec.fields : [];
  return fields
    .filter((field) => field && typeof field.name === "string" && field.name !== "")
    .map((field) => ({ name: field.name, label: field.label ?? field.name, type: field.type ?? "text" }));
}
