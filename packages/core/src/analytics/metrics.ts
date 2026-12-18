/**
 * 分析执行器 IR（B3）：MetricSpec / ChartSpec 的契约与校验（analytics.md §2）。
 *
 * 纯数据 + 纯校验，Node 可加载（不需要浏览器/服务端依赖）——校验器与执行器同一份词表：
 * `AGGREGATES` 词表在服务端查询层（单一来源），本文件按同一词表收窄定义。
 * fail-closed：清单结构/词表/跨文件引用失败即报错，装载方（serve / check）决定拒绝还是提示。
 */

export const METRIC_AGGREGATES = ["count", "sum", "avg", "min", "max"] as const;
export type MetricAggregate = (typeof METRIC_AGGREGATES)[number];

/** 静态过滤算子的 v1 子集（与 pgliteQuery.OPERATORS 同源；v1 只放等值类，防表达式化） */
export const METRIC_FILTER_OPERATORS = ["eq", "neq", "in"] as const;
export type MetricFilterOperator = (typeof METRIC_FILTER_OPERATORS)[number];

export const CHART_KINDS = ["bar", "line", "pie"] as const;
export type ChartKind = (typeof CHART_KINDS)[number];

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const METRIC_ID = /^[a-z][a-z0-9_.-]*$/;
const TABLE_RESOURCE = /^modu_app\.[a-z_][a-z0-9_]{0,62}$/;

export interface MetricMeasure {
  agg: MetricAggregate;
  /** count 可省；其余必填 */
  column?: string;
}

export interface MetricHierarchyLevel {
  field: string;
  label?: string;
  /** 可选分析提示：这一层下钻要回答什么问题（给页面/DrillNav 展示） */
  note?: string;
}

export interface MetricHierarchy {
  title?: string;
  levels: MetricHierarchyLevel[];
}

export interface MetricSpec {
  version: 1;
  id: string;
  title: string;
  /** 必须是本机项目库 app 段（`modu_app.<table>`；下推判据 §3.1） */
  table: string;
  measure: MetricMeasure;
  /** 分组列（≤3，防爆炸）；请求期只能取子集（收窄不扩张） */
  dimensions?: string[];
  /**
   * 命名层级（下钻用）：每层字段必须来自 dimensions，除叶层外必须在 filterable 里。
   * 只描述语义，不改 SQL；下钻 = 按当前层 field 分组 + 按所有祖先 field 过滤。
   */
  hierarchies?: Record<string, MetricHierarchy>;
  /** 静态过滤：列 → `<算子>.<值>`（算子 ∈ METRIC_FILTER_OPERATORS） */
  filter?: Record<string, string>;
  /**
   * 请求期可过滤列白名单（除静态 filter 已有键之外）：
   * 切片器/图表联动按这些列过滤时才放行；未声明的列仍拒绝（防临时拼维度绕列策略）。
   */
  filterable?: string[];
  /** 时间列（声明后请求可带 granularity=day|week|month 做分桶） */
  timeField?: string;
  /** 资源权限码（指标默认非公开；verify 与 iam rolePermissions 对账） */
  permission: string;
}

export interface ChartSpec {
  version: 1;
  id: string;
  title: string;
  /** 引用的 MetricSpec.id（跨文件引用校验） */
  metric: string;
  chart: ChartKind;
  /** 分组维度（必须 ∈ metric.dimensions） */
  x: string;
  /** 聚合值列名（执行器输出固定 "value"；保留字段以便未来扩展） */
  y?: string;
}

export interface ParsedMetrics {
  metrics: MetricSpec[];
  errors: string[];
}

export interface ParsedCharts {
  charts: ChartSpec[];
  errors: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asList(raw: unknown, key: string): { list?: unknown[]; error?: string } {
  if (Array.isArray(raw)) return { list: raw };
  if (isObject(raw) && Array.isArray(raw[key])) return { list: raw[key] as unknown[] };
  return { error: `必须是数组或 { ${key}: [] }` };
}

export function validateMetric(raw: unknown): { spec?: MetricSpec; errors: string[] } {
  const errors: string[] = [];
  if (!isObject(raw)) return { errors: ["MetricSpec 必须是对象"] };
  const item = raw as Partial<MetricSpec> & Record<string, unknown>;
  if (typeof item.version !== "number" || item.version !== 1) errors.push("version 必须是 1");
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!METRIC_ID.test(id)) errors.push(`id 非法：${String(item.id)}（[a-z][a-z0-9_.-]）`);
  if (typeof item.title !== "string" || item.title.trim() === "") errors.push("title 不能为空");
  const table = typeof item.table === "string" ? item.table.trim() : "";
  if (!TABLE_RESOURCE.test(table)) {
    errors.push(`table 必须是 modu_app.<表名>（B1 段白名单；下推只支持本机项目库）：${String(item.table)}`);
  }
  const measure = item.measure;
  let agg: MetricAggregate | undefined;
  let column: string | undefined;
  if (!isObject(measure)) {
    errors.push("measure 必须是对象（{ agg, column? }）");
  } else {
    if (typeof measure.agg !== "string" || !METRIC_AGGREGATES.includes(measure.agg as MetricAggregate)) {
      errors.push(`measure.agg 必须是 ${METRIC_AGGREGATES.join(" / ")} 之一`);
    } else {
      agg = measure.agg as MetricAggregate;
    }
    if (measure.column !== undefined) {
      if (typeof measure.column !== "string" || !IDENT.test(measure.column)) {
        errors.push(`measure.column 非法：${String(measure.column)}`);
      } else {
        column = measure.column;
      }
    } else if (agg !== undefined && agg !== "count") {
      errors.push(`measure.agg=${agg} 必须给 column`);
    }
  }
  let dimensions: string[] | undefined;
  if (item.dimensions !== undefined) {
    if (!Array.isArray(item.dimensions)) {
      errors.push("dimensions 必须是数组");
    } else {
      const cleaned: string[] = [];
      for (const dim of item.dimensions) {
        if (typeof dim !== "string" || !IDENT.test(dim)) errors.push(`dimensions 里的列名非法：${String(dim)}`);
        else if (!cleaned.includes(dim)) cleaned.push(dim);
      }
      if (cleaned.length > 3) errors.push("dimensions 最多 3 个（防分组爆炸）");
      if (cleaned.length > 0) dimensions = cleaned;
    }
  }
  let hierarchies: Record<string, MetricHierarchy> | undefined;
  if (item.hierarchies !== undefined) {
    if (!isObject(item.hierarchies)) {
      errors.push("hierarchies 必须是对象（层级名 → { title?, levels }）");
    } else {
      const cleaned: Record<string, MetricHierarchy> = {};
      const dimSet = new Set(dimensions ?? []);
      for (const [name, rawHierarchy] of Object.entries(item.hierarchies)) {
        if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name)) {
          errors.push(`hierarchies 的层级名非法：${name}（[a-z][a-z0-9_-]）`);
          continue;
        }
        if (!isObject(rawHierarchy)) {
          errors.push(`hierarchies.${name} 必须是对象（{ title?, levels }）`);
          continue;
        }
        if (rawHierarchy.title !== undefined && (typeof rawHierarchy.title !== "string" || rawHierarchy.title.trim() === "")) {
          errors.push(`hierarchies.${name}.title 必须是非空字符串`);
        }
        const rawLevels = rawHierarchy.levels;
        if (!Array.isArray(rawLevels)) {
          errors.push(`hierarchies.${name}.levels 必须是数组`);
          continue;
        }
        if (rawLevels.length < 2) {
          errors.push(`hierarchies.${name}.levels 至少两层（下钻需要父层 → 子层）`);
        }
        const levels: MetricHierarchyLevel[] = [];
        const seenFields = new Set<string>();
        rawLevels.forEach((rawLevel, levelIndex) => {
          const at = `hierarchies.${name}.levels[${levelIndex}]`;
          if (!isObject(rawLevel)) {
            errors.push(`${at} 必须是对象（{ field, label?, note? }）`);
            return;
          }
          const field = typeof rawLevel.field === "string" ? rawLevel.field.trim() : "";
          if (!IDENT.test(field)) errors.push(`${at}.field 列名非法：${String(rawLevel.field)}`);
          if (seenFields.has(field)) errors.push(`${at}.field 重复：${field}`);
          seenFields.add(field);
          if (field && !dimSet.has(field)) errors.push(`${at}.field "${field}" 不在指标 dimensions 里`);
          if (rawLevel.label !== undefined && (typeof rawLevel.label !== "string" || rawLevel.label.trim() === "")) {
            errors.push(`${at}.label 必须是非空字符串`);
          }
          if (rawLevel.note !== undefined && (typeof rawLevel.note !== "string" || rawLevel.note.trim() === "")) {
            errors.push(`${at}.note 必须是非空字符串`);
          }
          levels.push({
            field,
            ...(typeof rawLevel.label === "string" && rawLevel.label.trim() !== "" ? { label: rawLevel.label.trim() } : {}),
            ...(typeof rawLevel.note === "string" && rawLevel.note.trim() !== "" ? { note: rawLevel.note.trim() } : {}),
          });
        });
        cleaned[name] = {
          ...(typeof rawHierarchy.title === "string" && rawHierarchy.title.trim() !== "" ? { title: rawHierarchy.title.trim() } : {}),
          levels,
        };
      }
      if (Object.keys(cleaned).length > 0) hierarchies = cleaned;
    }
  }
  let filter: Record<string, string> | undefined;
  if (item.filter !== undefined) {
    if (!isObject(item.filter)) {
      errors.push("filter 必须是对象（{ 列: \"<算子>.<值>\" }）");
    } else {
      filter = {};
      for (const [key, value] of Object.entries(item.filter)) {
        if (!IDENT.test(key)) {
          errors.push(`filter 列名非法：${key}`);
          continue;
        }
        if (typeof value !== "string" || value.trim() === "") {
          errors.push(`filter.${key} 必须是非空字符串`);
          continue;
        }
        const dot = value.indexOf(".");
        const op = dot >= 0 ? value.slice(0, dot) : "";
        if (!METRIC_FILTER_OPERATORS.includes(op as MetricFilterOperator)) {
          errors.push(`filter.${key} 的算子非法：${value}（允许 ${METRIC_FILTER_OPERATORS.join(" / ")}）`);
          continue;
        }
        filter[key] = value.trim();
      }
      if (Object.keys(filter).length === 0) filter = undefined;
    }
  }
  let filterable: string[] | undefined;
  if (item.filterable !== undefined) {
    if (!Array.isArray(item.filterable)) {
      errors.push("filterable 必须是数组（可请求过滤的列白名单）");
    } else {
      const cleaned: string[] = [];
      for (const column of item.filterable) {
        if (typeof column !== "string" || !IDENT.test(column)) errors.push(`filterable 里的列名非法：${String(column)}`);
        else if (!cleaned.includes(column)) cleaned.push(column);
      }
      if (cleaned.length > 0) filterable = cleaned;
    }
  }
  // 祖先层必须能作为请求期过滤列（否则下钻到子层时父级范围无法下推）；放在 filterable 解析后统一检查。
  if (hierarchies) {
    for (const [name, hierarchy] of Object.entries(hierarchies)) {
      hierarchy.levels.slice(0, -1).forEach((level, index) => {
        if (level.field && !(filterable ?? []).includes(level.field)) {
          errors.push(`hierarchies.${name}.levels[${index}].field "${level.field}" 必须在 filterable 里（祖先过滤列白名单）`);
        }
      });
    }
  }
  let timeField: string | undefined;
  if (item.timeField !== undefined) {
    if (typeof item.timeField !== "string" || !IDENT.test(item.timeField)) errors.push(`timeField 列名非法：${String(item.timeField)}`);
    else timeField = item.timeField;
  }
  if (typeof item.permission !== "string" || item.permission.trim() === "") errors.push("permission 必填（指标默认非公开）");
  if (errors.length > 0) return { errors };
  return {
    errors: [],
    spec: {
      version: 1,
      id,
      title: (item.title as string).trim(),
      table,
      measure: { agg: agg!, ...(column ? { column } : {}) },
      ...(dimensions ? { dimensions } : {}),
      ...(hierarchies ? { hierarchies } : {}),
      ...(filter ? { filter } : {}),
      ...(filterable ? { filterable } : {}),
      ...(timeField ? { timeField } : {}),
      permission: (item.permission as string).trim(),
    },
  };
}

export function parseMetricsFile(raw: unknown): ParsedMetrics {
  const { list, error } = asList(raw, "metrics");
  if (!list) return { metrics: [], errors: [`metrics.json ${error}`] };
  const metrics: MetricSpec[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  list.forEach((item, index) => {
    const verdict = validateMetric(item);
    if (verdict.spec) {
      if (seen.has(verdict.spec.id)) errors.push(`第 ${index + 1} 条：metric id 重复：${verdict.spec.id}`);
      else {
        seen.add(verdict.spec.id);
        metrics.push(verdict.spec);
      }
    }
    for (const message of verdict.errors) errors.push(`第 ${index + 1} 条：${message}`);
  });
  return { metrics, errors };
}

export function validateChart(raw: unknown, metricIds: ReadonlySet<string>): { spec?: ChartSpec; errors: string[] } {
  const errors: string[] = [];
  if (!isObject(raw)) return { errors: ["ChartSpec 必须是对象"] };
  const item = raw as Record<string, unknown>;
  if (item.version !== 1) errors.push("version 必须是 1");
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!METRIC_ID.test(id)) errors.push(`id 非法：${String(item.id)}（[a-z][a-z0-9_.-]）`);
  if (typeof item.title !== "string" || item.title.trim() === "") errors.push("title 不能为空");
  const metric = typeof item.metric === "string" ? item.metric.trim() : "";
  if (!metricIds.has(metric)) errors.push(`metric 引用不存在：${metric}（先在 metrics.json 定义）`);
  const chart = typeof item.chart === "string" ? item.chart : "";
  if (!CHART_KINDS.includes(chart as ChartKind)) errors.push(`chart 必须是 ${CHART_KINDS.join(" / ")} 之一`);
  const x = typeof item.x === "string" ? item.x.trim() : "";
  if (!IDENT.test(x)) errors.push(`x 列名非法：${String(item.x)}`);
  if (item.y !== undefined && (typeof item.y !== "string" || !IDENT.test(item.y))) errors.push(`y 列名非法：${String(item.y)}`);
  if (errors.length > 0) return { errors };
  return {
    errors: [],
    spec: {
      version: 1,
      id,
      title: (item.title as string).trim(),
      metric,
      chart: chart as ChartKind,
      x,
      ...(item.y !== undefined ? { y: item.y as string } : {}),
    },
  };
}

/** charts 校验需要 metric ids（跨文件引用对账）；x 必须 ∈ metric.dimensions（渲染期 404 预防） */
export function parseChartsFile(raw: unknown, metrics: readonly MetricSpec[]): ParsedCharts {
  const { list, error } = asList(raw, "charts");
  if (!list) return { charts: [], errors: [`charts.json ${error}`] };
  const byId = new Map(metrics.map((metric) => [metric.id, metric]));
  const charts: ChartSpec[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  list.forEach((item, index) => {
    const verdict = validateChart(item, new Set(byId.keys()));
    if (verdict.spec) {
      if (seen.has(verdict.spec.id)) errors.push(`第 ${index + 1} 条：chart id 重复：${verdict.spec.id}`);
      else {
        seen.add(verdict.spec.id);
        const metric = byId.get(verdict.spec.metric)!;
        if (!(metric.dimensions ?? []).includes(verdict.spec.x)) {
          errors.push(`第 ${index + 1} 条：x "${verdict.spec.x}" 不在指标 ${metric.id} 的 dimensions 里（先扩指标定义）`);
        } else {
          charts.push(verdict.spec);
        }
      }
    }
    for (const message of verdict.errors) errors.push(`第 ${index + 1} 条：${message}`);
  });
  return { charts, errors };
}
