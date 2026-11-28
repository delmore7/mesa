/**
 * jsondir 数据源（本地 JSON 文件只读直连，datasources.md §3.5，2026-10-31）。
 *
 * 场景：报表/静态数据由外部工具生成 JSON 文件放在项目目录（如 reports/dashboard_trend.json），
 * 页面像查表一样查它——不再把数据烘焙进 spec 的 state 快照。
 *
 * 纪律（每条都对应纲领）：
 *  - **只读**：不进 WRITABLE_DATA_SOURCE_KINDS（铁律 2）——文件由外部工具/git 管理，modu 只消费；
 *  - **文件清单白名单**：descriptor.files 显式声明，读取端（FSA/hub/fetch）只碰清单内文件；
 *  - **读的通道按端解析**（hubSource 同一思路）：
 *    studio → WorkspacePort.readFile（FSA 项目目录）；hub/发布 → fetch（同源 /__modu/data/<rel>）。
 *  - 纯数据 + 推断：无元数据的 JSON 用首行采样推断 ColumnMeta（kind 契约与 REST 采样同族）。
 */
import type { CrudFilter, DataProvider, GetListParams, GetManyParams, GetOneParams } from "@refinedev/core";

import { ReadOnlyViolationError } from "../postgrest/http.ts";
import type { ColumnMeta, SchemaMeta, TableMeta } from "../postgrest/types.ts";
import { getWorkspacePort } from "../workspace/registry.ts";
import { workspaceStore } from "../workspace/store.ts";
import type { DataSourceDescriptor } from "../datasources/types.ts";
import { withWriteGuard } from "../datasources/writeGate.ts";

/** jsondir 描述符里声明的文件（项目内相对路径，^[A-Za-z0-9_./-]+\.json$） */
export function jsondirFiles(descriptor: DataSourceDescriptor): string[] {
  const raw = (descriptor as { files?: unknown }).files;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && /^[\w./-]+\.json$/.test(item) && !item.includes(".."));
}

/** 文件 → 资源名（去目录与扩展名：reports/dashboard_trend.json → dashboard_trend） */
export function resourceOf(file: string): string {
  const base = file.split("/").pop() ?? file;
  return base.replace(/\.json$/, "");
}

/** 读一个数据文件的文本（按端解析；读不到返回 undefined 由调用方呈现） */
async function readText(file: string): Promise<string | undefined> {
  // studio 项目模式：FSA 项目目录直读（workspaceStore 已连接）
  const port = getWorkspacePort();
  const project = workspaceStore.getSnapshot().project;
  if (port && project) {
    return port.readFile(project, file);
  }
  // workbench hub / 发布模式：同源数据端点（窄例外 4 ⑤b / dist/__modu/data/）
  if (typeof window !== "undefined") {
    try {
      const response = await fetch(`/__modu/data/${encodeURI(file)}`, {
        method: "GET", // 只读，唯一允许的方法
        cache: "no-store",
      });
      if (response.ok) return await response.text();
    } catch {
      /* 网络失败交回 undefined */
    }
  }
  return undefined;
}

interface JsondirDataset {
  file: string;
  resource: string;
  rows: Array<Record<string, unknown>>;
}

/** 解析文件内容：支持「对象数组」与 { rows: [...] } 包装两种形态 */
function parseRows(text: string): Array<Record<string, unknown>> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { rows?: unknown }).rows)) {
      return ((parsed as { rows: unknown[] }).rows).filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 加载数据源的全部数据集（带简单内存缓存；文件即全量，读一次够） */
const cache = new Map<string, { datasets: JsondirDataset[]; at: number }>();
const CACHE_TTL = 30_000; // 30s：dev 期外部脚本重生成文件后刷新可见

export async function loadJsondirDatasets(descriptor: DataSourceDescriptor): Promise<JsondirDataset[]> {
  const key = `${descriptor.id}:${jsondirFiles(descriptor).join(",")}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.datasets;
  const datasets: JsondirDataset[] = [];
  for (const file of jsondirFiles(descriptor)) {
    const text = await readText(file);
    if (text === undefined) continue; // 文件缺失：资源不出现（与 mock 坏表跳过同一容错）
    const rows = parseRows(text);
    if (rows === undefined) continue;
    datasets.push({ file, resource: resourceOf(file), rows });
  }
  cache.set(key, { datasets, at: Date.now() });
  return datasets;
}

/** 值 → ColumnMeta 推断（数字/布尔/ISO 日期/字符串；与 REST 采样推断同族） */
function inferColumn(name: string, value: unknown): ColumnMeta {
  const base = { name, required: false, hasDefault: false, primaryKey: false, isArray: false };
  if (typeof value === "number") {
    return { ...base, pgType: Number.isInteger(value) ? "integer" : "double precision", jsonType: Number.isInteger(value) ? "integer" : "number", kind: Number.isInteger(value) ? "integer" : "number" };
  }
  if (typeof value === "boolean") {
    return { ...base, pgType: "boolean", jsonType: "boolean", kind: "boolean" };
  }
  const text = typeof value === "string" ? value : "";
  if (text && (/^\d{4}-\d{2}-\d{2}$/.test(text) || (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text) && !Number.isNaN(Date.parse(text))))) {
    return { ...base, pgType: text.length === 10 ? "date" : "timestamptz", jsonType: "string", kind: text.length === 10 ? "date" : "datetime" };
  }
  return { ...base, pgType: "text", jsonType: "string", kind: "string" };
}

/** jsondir 的 introspect：文件首行采样推断 schema（铁律 9 三能力之一） */
export async function jsondirSchemas(descriptor: DataSourceDescriptor): Promise<SchemaMeta[]> {
  const datasets = await loadJsondirDatasets(descriptor);
  const tables: TableMeta[] = datasets.map((dataset) => {
    const first = dataset.rows[0] ?? {};
    // 列序取首行键序（稳定）；行间出现的新键补在后面（宽容：JSON 文件天然 schema-free）
    const names = [...new Set(dataset.rows.flatMap((row) => Object.keys(row)))];
    const columns = names.map((name) => inferColumn(name, first[name] ?? dataset.rows.find((row) => row[name] !== undefined)?.[name]));
    const idKey = names.find((name) => name === "id") ?? names[0];
    return {
      dataSource: descriptor.id,
      resourceId: `${descriptor.id}:${dataset.resource}`,
      schema: descriptor.id,
      name: dataset.resource,
      kind: "table" as const,
      writable: false, // 铁律 2：jsondir 恒只读
      primaryKey: idKey ? [idKey] : [],
      columns,
      description: `JSON 文件 ${dataset.file}（${dataset.rows.length} 行，采样推断 schema）`,
    };
  });
  return [{ name: descriptor.id, tables, loadedAt: Date.now() }];
}

function matches(row: Record<string, unknown>, filters: CrudFilter[] | undefined): boolean {
  const one = (filter: CrudFilter): boolean => {
    if ("field" in filter && filter.field) {
      const value = row[filter.field];
      const text = value === null || value === undefined ? "" : String(value);
      const expected = filter.value;
      switch (filter.operator) {
        case "eq":
          return value === expected || text === String(expected);
        case "ne":
          return !(value === expected || text === String(expected));
        case "lt":
          return Number(value) < Number(expected);
        case "lte":
          return Number(value) <= Number(expected);
        case "gt":
          return Number(value) > Number(expected);
        case "gte":
          return Number(value) >= Number(expected);
        case "contains":
          return text.toLowerCase().includes(String(expected ?? "").toLowerCase());
        case "containss":
          return text.includes(String(expected ?? ""));
        case "startswith":
          return text.toLowerCase().startsWith(String(expected ?? "").toLowerCase());
        case "endswith":
          return text.toLowerCase().endsWith(String(expected ?? "").toLowerCase());
        case "in":
          return Array.isArray(expected) && expected.map(String).includes(text);
        case "nin":
          return !(Array.isArray(expected) && expected.map(String).includes(text));
        case "between": {
          const range = Array.isArray(expected) ? expected : [];
          return range.length === 2 ? Number(value) >= Number(range[0]) && Number(value) <= Number(range[1]) : true;
        }
        case "null":
          return value === null || value === undefined;
        case "nnull":
          return !(value === null || value === undefined);
        default:
          return true;
      }
    }
    // 逻辑组合（and/or）：与 pglite provider 的 build() 同族
    const children = (Array.isArray(filter.value) ? (filter.value as CrudFilter[]) : []).map(one);
    if (children.length === 0) return true;
    return filter.operator === "or" ? children.some(Boolean) : children.every(Boolean);
  };
  return (filters ?? []).every(one);
}

/** jsondir 的 DataProvider：内存过滤分页（文件即全量）。写方法一律 ReadOnlyViolationError
 * （第 1 层拦截收成 withWriteGuard 单源，文案保留 jsondir 的上下文）。 */
export function createJsondirDataProvider(descriptor: DataSourceDescriptor): DataProvider {
  const datasetOf = async (resource: string): Promise<JsondirDataset | undefined> => {
    const body = resource.includes(":") ? resource.slice(resource.indexOf(":") + 1) : resource;
    const datasets = await loadJsondirDatasets(descriptor);
    return datasets.find((dataset) => dataset.resource === body);
  };

  const idOf = (dataset: JsondirDataset): string => {
    const first = dataset.rows[0] ?? {};
    const key = "id" in first ? "id" : Object.keys(first)[0] ?? "";
    return key;
  };

  return withWriteGuard(
    {
      getApiUrl: () => `jsondir://${descriptor.id}`,

      async getList<TData>(params: GetListParams) {
        const dataset = await datasetOf(params.resource);
        const rows = (dataset?.rows ?? []).filter((row) => matches(row, params.filters));
        // 排序（多键；undefined 保持稳定）
        const sorters = params.sorters ?? [];
        const sorted = [...rows].sort((a, b) => {
          for (const sorter of sorters) {
            const av = a[sorter.field];
            const bv = b[sorter.field];
            const cmp = av === bv ? 0 : (av === undefined || av === null ? 1 : bv === undefined || bv === null ? -1 : av > bv ? 1 : -1);
            if (cmp !== 0) return sorter.order === "desc" ? -cmp : cmp;
          }
          return 0;
        });
        const page = params.pagination?.currentPage ?? 1;
        const size = params.pagination?.pageSize ?? (sorted.length || 20);
        const start = (page - 1) * size;
        return { data: sorted.slice(start, start + size) as TData[], total: sorted.length };
      },

      async getOne<TData>(params: GetOneParams) {
        const dataset = await datasetOf(params.resource);
        if (!dataset) return { data: undefined as TData | undefined };
        const key = idOf(dataset);
        const found = dataset.rows.find((row) => String(row[key]) === String(params.id));
        return { data: found as TData | undefined };
      },

      async getMany<TData>(params: GetManyParams) {
        const dataset = await datasetOf(params.resource);
        if (!dataset) return { data: [] as TData[] };
        const key = idOf(dataset);
        const wanted = params.ids.map(String);
        return { data: dataset.rows.filter((row) => wanted.includes(String(row[key]))) as TData[] };
      },
    } as DataProvider,
    {
      writable: false, // jsondir kind 永不在 WRITABLE_DATA_SOURCE_KINDS 内
      deny: (action) =>
        new ReadOnlyViolationError(`${action}（jsondir 数据源 ${descriptor.id} 是只读的本地 JSON 文件；文件由外部工具/git 管理，铁律 2）`),
    },
  );
}
