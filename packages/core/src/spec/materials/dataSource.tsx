/**
 * v2 数据物料：**自带数据源**的组件（DataSelect / DataList / DataStat / DataDetail）。
 *
 * 与 `data.tsx` 的分工：
 *  - `data.tsx` 的物料是**纯展示**（rows 由外部 action 喂）；
 *  - 这里的物料**自己取数**（props.data 声明 resource，内部 useList/useOne），
 *    并且能把选中值**广播成命名信号**，供别的组件引用。
 *
 * 为什么允许组件内部取数（v1 的设计原则是"物料不藏数据依赖"）：
 * v2 的取舍是「用户不必先想数据流」。数据依赖仍然**写在 spec 里**（props.data），
 * 所以静态可推理这一点没丢 —— 只是从"外部 action"移到了"组件声明"。
 */
import { useEffect, useMemo, useState } from "react";
import { Descriptions as AntDescriptions, Empty, Select, Space, Statistic, Table, Tag, Typography } from "./ui.ts";
import { useList, useOne, type BaseRecord, type CrudFilter } from "@refinedev/core";

import { catalogStore, useCatalog } from "../../catalog/catalogStore.ts";
import { statFailureText } from "../../datasources/proxyProvider.ts";
import { truncationNotice } from "./notice.ts";

export { truncationNotice };
import { defineMaterial } from "../catalog.ts";
import {
  dataDetailContract,
  dataListContract,
  dataSelectContract,
  dataStatContract,
} from "../contracts/data.ts";
import { roundDecimalText } from "./data.tsx";

/** props.data 的形状（与契约里的 dataSourceSchema 对应） */
interface DataSpec {
  dataSource?: string;
  resource: string;
  select?: string;
  filter?: Record<string, unknown>;
  sort?: Array<{ field: string; order: "asc" | "desc" }>;
  pageSize?: number;
}

function readData(props: Record<string, unknown>): DataSpec | undefined {
  const data = props.data as DataSpec | undefined;
  if (!data || typeof data.resource !== "string" || data.resource === "") return undefined;
  return data;
}

/** `{ org_id: "x", status: "0" }` → refine 的 filters 数组 */
/** 声明式 filter → refine CrudFilter（Chart / Kanban / Gantt / DataList 共用一份，别再各写一份） */
export function toFilters(filter: Record<string, unknown> | undefined): CrudFilter[] {
  if (!filter) return [];
  return Object.entries(filter)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([field, value]) => ({ field, operator: "eq" as const, value }));
}

/** 取列名：优先显式 columns，否则用元数据前几列 */
function columnsOf(resource: string, explicit: string[] | undefined): string[] {
  if (explicit && explicit.length > 0) return explicit;
  const table = catalogStore.getTable(resource);
  if (table) return [...new Set([...table.primaryKey, ...table.columns.slice(0, 6).map((c) => c.name)])];
  return [];
}

export const DataSelect = defineMaterial({
  ...dataSelectContract,
  impl: ({ props, broadcast, emit }) => {
    const data = readData(props);
    const labelField = (props.labelField as string | undefined) ?? "name";
    const valueField = (props.valueField as string | undefined) ?? "id";
    const broadcastName = props.broadcast as string | undefined;
    const multiple = props.multiple === true;
    const controlled = props.value as string | number | Array<string | number> | undefined;

    const [inner, setInner] = useState<string | number | Array<string | number> | undefined>(controlled);

    // 外部值变化时同步（受控模式）
    useEffect(() => {
      if (controlled !== undefined) setInner(controlled);
    }, [controlled]);

    const filters = useMemo(() => toFilters(data?.filter), [data?.filter]);
    const { result, query } = useList<BaseRecord>({
      resource: data?.resource ?? "",
      dataProviderName: data?.dataSource,
      filters,
      sorters: data?.sort,
      pagination: { currentPage: 1, pageSize: data?.pageSize ?? 100, mode: "server" },
      meta: data?.select ? { select: data.select } : undefined,
      queryOptions: { enabled: Boolean(data), refetchOnWindowFocus: false },
    });

    if (!data) {
      return (
        <Typography.Text type="secondary">
          请在属性面板为「数据选择器」选择数据源与数据表
        </Typography.Text>
      );
    }

    const rows = (result?.data ?? []) as Array<Record<string, unknown>>;
    const labelFields = props.labelFields as string[] | undefined;
    const options = rows.map((row) => ({
      label: labelFields && labelFields.length > 0
        ? labelFields.map((key) => row[key]).filter((v) => v !== undefined && v !== null && v !== "").join(" · ")
        : String(row[labelField] ?? row[valueField] ?? "—"),
      value: row[valueField] as string | number,
    }));

    const onChange = (next: string | number | Array<string | number> | undefined): void => {
      setInner(next);
      const selected = Array.isArray(next) ? next : next === undefined ? [] : [next];
      const selectedRows = rows.filter((item) => selected.includes(item[valueField] as string | number));
      const row = multiple ? selectedRows : selectedRows[0];
      // 广播信号（若声明了）→ 别的组件用 $signal 读
      if (broadcastName) broadcast?.(broadcastName, next);
      emit("change", { value: next, row });
    };

    return (
      <Select
        mode={multiple ? "multiple" : undefined}
        style={{ width: "100%", minWidth: 160 }}
        allowClear={props.allowClear !== false}
        loading={query.isLoading}
        placeholder={(props.placeholder as string | undefined) ?? `选择${labelField}`}
        value={inner}
        onChange={onChange}
        options={options}
        showSearch
        optionFilterProp="label"
        notFoundContent={query.isLoading ? "加载中…" : "无匹配选项"}
      />
    );
  },
});

export const DataList = defineMaterial({
  ...dataListContract,
  impl: ({ props, broadcast, emit }) => {
    const data = readData(props);
    const broadcastName = props.broadcast as string | undefined;
    const rowKey = props.rowKey as string | undefined;

    const filters = useMemo(() => toFilters(data?.filter), [data?.filter]);
    const { result, query } = useList<BaseRecord>({
      resource: data?.resource ?? "",
      dataProviderName: data?.dataSource,
      filters,
      sorters: data?.sort,
      pagination: { currentPage: 1, pageSize: data?.pageSize ?? 20, mode: "server" },
      meta: data?.select ? { select: data.select } : undefined,
      queryOptions: { enabled: Boolean(data), refetchOnWindowFocus: false },
    });

    if (!data) {
      return (
        <Typography.Text type="secondary">请在属性面板为「数据列表」选择数据源与数据表</Typography.Text>
      );
    }

    const rows = (result?.data ?? []) as Array<Record<string, unknown>>;
    const columns = columnsOf(data.resource, props.columns as string[] | undefined);
    const table = catalogStore.getTable(data.resource);
    const keyField = rowKey ?? table?.primaryKey[0] ?? "id";
    // 截断可见性（G 主张 3）：总数已知且 > 行数、或总数未知但顶满页长 → 「按当前页」脚注
    const listNotice = truncationNotice(result?.total ?? null, rows.length, data?.pageSize ?? 20);

    return (
      <Space direction="vertical" size={6} style={{ width: "100%" }}>
        {props.title ? <Typography.Text strong>{String(props.title)}</Typography.Text> : null}
        <Table<Record<string, unknown>>
          size="small"
          rowKey={(row) => String(row[keyField] ?? JSON.stringify(row))}
          loading={query.isLoading}
          dataSource={rows}
          pagination={false}
          locale={{ emptyText: (props.emptyText as string | undefined) ?? "暂无数据" }}
          onRow={(row) => ({
            onClick: () => {
              if (broadcastName) broadcast?.(broadcastName, row);
              emit("rowClick", { row });
            },
            style: { cursor: "pointer" },
          })}
          columns={columns.map((name) => ({
            title: name,
            dataIndex: name,
            key: name,
            ellipsis: true,
            render: (value: unknown) => {
              if (value === null || value === undefined) {
                return <Typography.Text type="secondary">—</Typography.Text>;
              }
              if (typeof value === "object") {
                return (
                  <Typography.Text code style={{ fontSize: 12 }}>
                    {JSON.stringify(value)}
                  </Typography.Text>
                );
              }
              return String(value);
            },
          }))}
        />
        {rows.length === 0 && !query.isLoading ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={(props.emptyText as string) ?? "暂无数据"} />
        ) : null}
        {listNotice ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {listNotice}
          </Typography.Text>
        ) : null}
      </Space>
    );
  },
});

/**
 * DataStat：自取数 + **服务端**聚合的指标卡。
 *
 * 合计一律下推（roadmap §5.3 · 任务 G）：count/sum/avg 发成 `select=列(函数)`，
 * 由 SQL 在**整个过滤结果**上算（任务 F 的聚合通道），页面只读回一个数。
 * 旧写法是拉回一页（`pageSize` 最多 1000）再用 JS `reduce` 相加，同时犯两个错：
 *  ① 那一页是当前页，不是全表——把局部当整体，界面上还写得像全量；
 *  ② `+=` 是 double 累加，0.1 加五万次不等于 0.1×50000，钱的合计经不起这么算。
 * `numeric` 以字符串回来（任务 H），中途不 `Number()`，只在展示那一步取整。
 */
export const DataStat = defineMaterial({
  ...dataStatContract,
  impl: ({ props }) => {
    const data = readData(props);
    const aggregate = (props.aggregate as "count" | "sum" | "avg") ?? "count";
    const field = typeof props.field === "string" && props.field !== "" ? props.field : undefined;
    const precision = typeof props.precision === "number" ? props.precision : undefined;

    /*
     * count 数哪一列是**语义**问题，不是风格问题：SQL 的 `count(列)` 不数 null，
     * 所以「这张表有几行」要用主键（或第一个非空列）当代理。
     * `useCatalog()` 不是多余的：目录是异步水合的，而这个查询在列名定下来前是 disabled——
     * 不订阅目录就永远停在这句提示上（2026-11-02 浏览器实测：合计卡出数、计数卡不出）。
     * 目录有了但没有主键/非空列时退回 `id`：项目库每张业务表都带隐式 id 列（引擎的稳定
     * 排序本身就靠它）。外部数据源真没有这一列时会**报错**，页面显示「取数失败」，
     * 不会退回 0——「没问」和「一行都没有」是两件事。
     */
    useCatalog();
    const table = data ? catalogStore.getTable(data.resource) : undefined;
    const column =
      aggregate === "count"
        ? field ?? table?.primaryKey[0] ?? table?.columns.find((item) => item.required)?.name ?? (table ? "id" : undefined)
        : field;

    const filters = useMemo(() => toFilters(data?.filter), [data?.filter]);
    const { result, query } = useList<BaseRecord>({
      resource: data?.resource ?? "",
      dataProviderName: data?.dataSource,
      filters,
      /*
       * 不带 sorters：聚合查询只能按分组列排序（整表合计连分组列都没有），
       * 传 order 会被服务端判 400（AGG_ORDER）。结果最多一行，pageSize 也不再
       * 决定「算了多少行」——旧写法里它就是那个隐形的截断闸门。
       */
      pagination: { currentPage: 1, pageSize: 1, mode: "server" },
      meta: column ? { select: `${column}(${aggregate})` } : undefined,
      queryOptions: { enabled: Boolean(data) && Boolean(column), refetchOnWindowFocus: false },
    });

    if (!data) {
      return (
        <Typography.Text type="secondary">
          请在属性面板为「数据指标卡」选择数据源与数据表
        </Typography.Text>
      );
    }

    if (!column) {
      return (
        <Typography.Text type="secondary">
          {aggregate === "count" && !table
            ? "计数列未确定：这张表的元数据还没就绪（不猜列，也不显示 0）"
            : `请在属性面板为「数据指标卡」指定聚合字段${aggregate === "count" ? "（计数需要一个非空列）" : "（sum / avg 需要列名）"}`}
        </Typography.Text>
      );
    }

    /*
     * 服务端回来的键是 `列_函数`（`amount_sum`），与 SQL 里的内部位置别名无关。
     * `null` 是真的「一个值都没有」（空集或整列 null），不是 0；不补值。
     */
    const first = (result?.data ?? []) as Array<Record<string, unknown>>;
    const raw = first[0]?.[`${column}_${aggregate}`];
    const text = raw === null || raw === undefined ? null : String(raw);
    const shown = text === null ? "—" : precision === undefined ? text : roundDecimalText(text, precision);

    /*
     * 失败文案分两种（边界 vs 本次取数出错），判据与文案本体都在 `statFailureText` 里
     * ——纯函数放数据源层，门禁能在 Node 下直接断言，不为验证把 React 拖进验证链。
     */
    return (
      <Space direction="vertical" size={2} style={{ width: "100%" }}>
        <Statistic
          title={String(props.title ?? data.resource)}
          value={shown}
          prefix={props.prefix as string | undefined}
          suffix={props.suffix as string | undefined}
          loading={query.isLoading}
        />
        {query.isError ? <Typography.Text type="danger" style={{ fontSize: 12 }}>{statFailureText(query.error)}</Typography.Text> : null}
      </Space>
    );
  },
});

/**
 * DataDetail：按 id 取单条记录并展示。
 *
 * id 通常绑定到信号（如列表选中行的主键），实现「点行 → 右侧出详情」。
 * id 未就绪时显示占位（不发请求，避免误查）。
 */
export const DataDetail = defineMaterial({
  ...dataDetailContract,
  impl: ({ props }) => {
    const data = readData(props);
    const id = props.id;
    const hasId = id !== undefined && id !== null && id !== "";
    // v2.6：record 直接给对象（如 rowAction 写回选中行）——不再按 id 二次取数。
    const direct = props.record;
    const hasRecord = typeof direct === "object" && direct !== null && !Array.isArray(direct);

    const { result, query } = useOne<BaseRecord>({
      resource: data?.resource ?? "",
      dataProviderName: data?.dataSource,
      id: hasId && !hasRecord ? String(id) : "",
      queryOptions: { enabled: Boolean(data) && hasId && !hasRecord, refetchOnWindowFocus: false },
    });

    if (!data && !hasRecord) {
      return (
        <Typography.Text type="secondary">
          请在属性面板为「数据详情」选择数据源与数据表（或给 record 绑定一条记录）
        </Typography.Text>
      );
    }

    if (!hasRecord && !hasId) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择一条记录查看详情" />;
    }

    const record = (hasRecord ? direct : (result?.data ?? {})) as Record<string, unknown>;
    const table = catalogStore.getTable(data?.resource ?? (typeof props.resource === "string" ? props.resource : ""));
    const fields =
      (props.fields as string[] | undefined) ??
      (table ? [...new Set([...table.primaryKey, ...table.columns.map((c) => c.name)])] : Object.keys(record));

    return (
      <Space direction="vertical" size={6} style={{ width: "100%" }}>
        {props.title ? <Typography.Text strong>{String(props.title)}</Typography.Text> : null}
        <AntDescriptions
          bordered
          size="small"
          column={props.column as number}
          items={fields.map((name) => {
            const meta = table?.columns.find((c) => c.name === name);
            const value = record[name];
            return {
              key: name,
              label: (
                <Space size={4}>
                  <span>{name}</span>
                  {meta?.primaryKey ? <Tag color="gold">PK</Tag> : null}
                  {meta?.foreignKey ? <Tag color="cyan">FK</Tag> : null}
                </Space>
              ),
              children: query.isLoading ? (
                <Typography.Text type="secondary">加载中…</Typography.Text>
              ) : value === null || value === undefined ? (
                <Typography.Text type="secondary">—</Typography.Text>
              ) : typeof value === "object" ? (
                <Typography.Text code style={{ fontSize: 12 }}>
                  {JSON.stringify(value)}
                </Typography.Text>
              ) : (
                String(value)
              ),
            };
          })}
        />
      </Space>
    );
  },
});
