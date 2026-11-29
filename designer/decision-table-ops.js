/**
 * 决策表编辑辅助（零依赖纯函数）：表格 UI ↔ 定义里的 `decisionTables`。
 * 语法约定（在页面 hint 中展示）：
 *   - outputs 行：`键=值`；值按 JSON 字面量解析（数字/true/false/"字符串"），
 *     以 `=` 开头（如 `=form.amount * 2`）表示 MBEL 表达式，落成 `{ source }`；
 *   - rule.when：由条件构建器生成的 MBEL 条件源数组（AND）。
 */

/** 值文本 → 字面量（数字/布尔/JSON 字符串），非法 JSON 原样当字符串 */
export function parseLiteral(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "") return "";
  if (trimmed === "true" || trimmed === "false") return trimmed === "true";
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (/^".*"$/.test(trimmed)) {
    try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
  }
  return trimmed;
}

/** outputs 文本（每行 `键=值`，`=expr` 为 MBEL 表达式）→ 对象 */
export function parseOutputs(text) {
  const entries = {};
  for (const line of String(text ?? "").split(/\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || !trimmed.includes("=")) continue;
    const [key, ...rest] = trimmed.split("=");
    const name = key.trim();
    if (name === "") continue;
    const raw = rest.join("=").trim();
    if (raw.startsWith("=")) entries[name] = { source: raw.slice(1).trim() };
    else entries[name] = parseLiteral(raw);
  }
  return entries;
}

/** 对象 → outputs 文本（可编辑回填） */
export function formatOutputs(outputs) {
  return Object.entries(outputs ?? {})
    .map(([key, value]) => {
      if (value && typeof value === "object" && typeof value.source === "string") return `${key}==${value.source}`;
      if (typeof value === "string") return `${key}=${value}`;
      return `${key}=${JSON.stringify(value)}`;
    })
    .join("\n");
}

export function makeTable(id = "decision-table") {
  return { id, hitPolicy: "first", outputs: [], rules: [] };
}

export function makeRule(table, conditionSource, outputsText) {
  const outputs = parseOutputs(outputsText);
  const rule = {
    id: `rule-${table.rules.length + 1}`,
    when: conditionSource ? [{ schemaVersion: "1.0", source: conditionSource }] : [],
    outputs,
  };
  table.rules.push(rule);
  for (const key of Object.keys(outputs)) if (!table.outputs.includes(key)) table.outputs.push(key);
  return rule;
}

/** 同步 outputs 名（规则增删后） */
export function syncOutputs(table) {
  const names = new Set();
  for (const rule of table.rules) for (const key of Object.keys(rule.outputs ?? {})) names.add(key);
  table.outputs = [...names];
  return table;
}

/** 编辑期结构检查（运行时 validateDefinition 仍会兜底） */
export function validateTableModel(table) {
  const problems = [];
  if (!table || typeof table.id !== "string" || table.id.trim() === "") problems.push("决策表 id 必填");
  if (!["first", "unique"].includes(table?.hitPolicy ?? "first")) problems.push("hitPolicy 必须是 first/unique");
  if (!Array.isArray(table?.rules) || table.rules.length === 0) problems.push("至少一条规则");
  for (const rule of table?.rules ?? []) {
    if (!Array.isArray(rule.when) || rule.when.length === 0 || rule.when.some((condition) => !condition?.source)) {
      problems.push(`规则 ${rule.id ?? "?"} 缺条件`);
    }
    if (!rule.outputs || Object.keys(rule.outputs).length === 0) problems.push(`规则 ${rule.id ?? "?"} 缺输出`);
  }
  return problems;
}

/** 表 → 便于比较的摘要（规则数/输出名） */
export function summarizeTable(table) {
  return `${table?.id ?? "?"} · ${table?.hitPolicy ?? "first"} · ${table?.rules?.length ?? 0} 条规则 · 输出 ${(table?.outputs ?? []).join("/") || "—"}`;
}
