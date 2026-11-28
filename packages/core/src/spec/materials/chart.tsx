/**
 * Chart 物料实现（v2.4，materials.md §1；category=chart）。
 *
 * 数据双模式与 dataSource.tsx 一致：v1 `rows` 由动作喂（$state），v2 `data` 自取数（useList）。
 * echarts **动态 import**（materials.md §2.1）：不进主 bundle；按需注册 line/bar/pie 三个图表，
 * 不整包引入。spec 词表 → echarts option 的映射全部封装在本文件——**不透传库 option**，
 * 否则 validateSpec / catalogPrompt / CLI 校验链对图表配置失守（materials.md §2.1 红线）。
 */
import { useEffect, useMemo, useState } from "react";
import { Empty, Spin, Typography } from "./ui.ts";
import { useList, type BaseRecord } from "@refinedev/core";

import { defineMaterial } from "../catalog.ts";
import { toFilters } from "./dataSource.tsx";
import { ensureMap, useEChart } from "./chartAdapter.ts";
import { chartContract } from "../contracts/chart.ts";

/** props.data 的形状（与 contracts/data.ts 的 dataSourceSchema 对应） */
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

/** spec 词表 → echarts option（type/xField/yFields → 系列；pie 用 colorField/xField + 第一个度量） */
/**
 * 类目轴系列（line / bar 及其变体）的 option 构造。
 *
 * 抽成函数而不是散在 buildOption 里：area=line+填充、hbar=bar+轴对调，
 * 三者共用「类目轴 + 多序列 + yAxisLabels + 断点」这一整套口径。
 * 复制三份的结果是改一处、漏两处（温度档标签这种细节最容易漏）。
 */
function categoryOption(
  seriesType: "line" | "bar",
  props: Record<string, unknown>,
  rows: Array<Record<string, unknown>>,
  flags: { area?: boolean; swapAxes?: boolean } = {},
): unknown {
  const xField = (props.xField as string | undefined) ?? "name";
  const yFields = (props.yFields as string[] | undefined) ?? ["value"];
  const legend = (props.legend as string | undefined) ?? "top";
  const stack = Boolean(props.stack);
  const smooth = Boolean(props.smooth);

  const categories = rows.map((row) => String(row[xField] ?? ""));
  const single = yFields.length === 1;

  /**
   * y 轴标签映射：给了 `yAxisLabels` 就把 y 转成类目轴，系列值当序号查标签。
   * 这样「温度档 0..6」画出来是 冻/寒/凉/平/温/热/沸，而不是一堆看不懂的数字。
   * 越界与空值给 null（断点）——不插值，和「缺日不补点」同一口径。
   */
  const axisLabels = Array.isArray(props.yAxisLabels) ? (props.yAxisLabels as string[]) : undefined;
  const labeled = axisLabels !== undefined && axisLabels.length > 0;
  const valueOf = (row: Record<string, unknown>, field: string): unknown => {
    const raw = row[field];
    if (!labeled) return raw;
    const idx = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(idx) || idx < 0 || idx >= axisLabels.length) return null;
    return axisLabels[idx];
  };

  const categoryAxis = { type: "category" as const, ...(flags.swapAxes ? {} : { data: categories }) };
  const valueAxis = labeled
    ? { type: "category" as const, data: axisLabels, boundaryGap: false }
    : { type: "value" as const };

  return {
    tooltip: { trigger: "axis" },
    legend: legend === "none" ? undefined : { top: legend },
    grid: { left: labeled ? 56 : 40, right: 16, top: legend === "none" ? 16 : 40, bottom: 28 },
    // hbar：类目轴换到 y，数值轴换到 x（横向条形）
    ...(flags.swapAxes
      ? { xAxis: valueAxis, yAxis: { type: "category" as const, data: categories } }
      : { xAxis: categoryAxis, yAxis: valueAxis }),
    series: yFields.map((field) => ({
      name: single ? ((props.name as string | undefined) ?? field) : field,
      type: seriesType,
      data: rows.map((row) => valueOf(row, field)),
      smooth,
      connectNulls: false,
      stack: stack && !single ? "total" : undefined,
      // area：折线加填充（ECharts 里面积图就是 line + areaStyle，不需要新序列类型）
      ...(flags.area ? { areaStyle: { opacity: 0.25 } } : {}),
    })),
  };
}

function buildOption(props: Record<string, unknown>, rows: Array<Record<string, unknown>>): unknown {
  const type = (props.type as string) ?? "line";
  const xField = (props.xField as string | undefined) ?? "name";
  const yFields = (props.yFields as string[] | undefined) ?? ["value"];
  const single = yFields.length === 1;
  const colorField = (props.colorField as string | undefined) ?? xField;
  const legend = (props.legend as string | undefined) ?? "top";

  /* 面积图：折线 + 填充（不用新建序列类型，ECharts 里就是 line + areaStyle） */
  if (type === "area") {
    return categoryOption("line", props, rows, { area: true });
  }

  /* 横向条形：把 x/y 轴对调（排行类数据横着读更快） */
  if (type === "hbar") {
    return categoryOption("bar", props, rows, { swapAxes: true });
  }

  /* 散点：两个数值轴；数据必须成对 [x, y]，缺一边就是断点（不补 0） */
  if (type === "scatter") {
    const yField = yFields[0] ?? "value";
    const points = rows
      .map((row) => [Number(row[xField]), Number(row[yField])] as [number, number])
      .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
    return {
      tooltip: { trigger: "item" },
      grid: { left: 48, right: 16, top: legend === "none" ? 16 : 36, bottom: 32 },
      xAxis: { type: "value", name: xField },
      yAxis: { type: "value", name: yField },
      series: [{ type: "scatter", name: props.name ?? yField, data: points, symbolSize: 8 }],
    };
  }

  /* 漏斗：与饼图同构（名称 + 值），按值自动排序 */
  if (type === "funnel") {
    const valueField = yFields[0] ?? "value";
    return {
      tooltip: { trigger: "item" },
      legend: legend === "none" ? undefined : { top: legend },
      series: [
        {
          type: "funnel",
          sort: "descending",
          data: rows.map((row) => ({ name: String(row[colorField] ?? "—"), value: Number(row[valueField] ?? 0) })),
          label: { formatter: "{b}: {c}" },
        },
      ],
    };
  }

  /* 矩形树图：扁平 name/value 也能画（层级数据留给以后） */
  if (type === "treemap") {
    const valueField = yFields[0] ?? "value";
    return {
      tooltip: { trigger: "item" },
      series: [
        {
          type: "treemap",
          roam: false,
          data: rows.map((row) => ({ name: String(row[colorField] ?? "—"), value: Number(row[valueField] ?? 0) })),
        },
      ],
    };
  }

  /*
   * 雷达：yFields 是指标轴，每行一个对象（xField 作序列名）。
   * 指标上限取该指标在所有行里的最大值（空值忽略）——不自动四舍五入，避免把差异吃掉。
   */
  if (type === "radar") {
    const indicator = yFields.map((field) => {
      const max = rows.reduce((acc, row) => {
        const value = Number(row[field]);
        return Number.isFinite(value) ? Math.max(acc, value) : acc;
      }, 0);
      return { name: field, max: max > 0 ? max : 1 };
    });
    return {
      tooltip: { trigger: "item" },
      legend: legend === "none" ? undefined : { top: legend },
      radar: { indicator, radius: "62%" },
      series: [
        {
          type: "radar",
          data: rows.slice(0, 6).map((row) => ({
            name: String(row[xField] ?? props.name ?? ""),
            value: yFields.map((field) => Number(row[field] ?? 0)),
          })),
        },
      ],
    };
  }

  /*
   * 地图：GeoJSON 填色。rows 的 nameField 对齐 GeoJSON 的 properties.name，
   * yFields[0] 是值；不给值就是纯轮廓图（不是错误，很多场景只要边界）。
   * 地图数据由应用提供（mapData 内联 / mapUrl 外部），平台不内置。
   */
  if (type === "map") {
    const valueField = yFields[0] ?? "value";
    const nameField = String(props.nameField ?? "name");
    const values = rows.map((row) => ({ name: String(row[nameField] ?? row.name ?? ""), value: row[valueField] }));
    const numeric = values.map((item) => Number(item.value)).filter((value) => Number.isFinite(value));
    return {
      tooltip: { trigger: "item", formatter: "{b}: {c}" },
      visualMap: numeric.length > 0
        // 放右下：地图默认从左上铺开，色标放左边会压在图形上
        ? { min: Math.min(...numeric), max: Math.max(...numeric), right: 12, bottom: 12, calculable: true, inRange: { color: ["#e6f4ff", "#1677ff"] } }
        : undefined,
      series: [
        {
          type: "map",
          map: String(props.mapName ?? "map"),
          roam: Boolean(props.roam),
          emphasis: { label: { show: true } },
          data: values,
        },
      ],
    };
  }

  /*
   * 热力图：xField=横轴类目，colorField=纵轴类目，yFields[0]=值。
   * 值域用 visualMap 自动分档；缺的格子**不补 0**（不画就是没数据）。
   */
  if (type === "heatmap") {
    const valueField = yFields[0] ?? "value";
    const xs = [...new Set(rows.map((row) => String(row[xField] ?? "")))];
    const ys = [...new Set(rows.map((row) => String(row[colorField] ?? "")))];
    const data = rows.map((row) => [
      xs.indexOf(String(row[xField] ?? "")),
      ys.indexOf(String(row[colorField] ?? "")),
      Number(row[valueField] ?? 0),
    ]);
    return {
      tooltip: { trigger: "item" },
      grid: { left: 72, right: 16, top: 24, bottom: 40 },
      xAxis: { type: "category", data: xs, splitArea: { show: true } },
      yAxis: { type: "category", data: ys, splitArea: { show: true } },
      visualMap: { min: 0, max: Math.max(1, ...data.map((item) => Number(item[2]))), calculable: true, orient: "horizontal", left: "center", bottom: 0 },
      series: [{ type: "heatmap", data, label: { show: false } }],
    };
  }

  if (type === "pie") {
    const valueField = yFields[0] ?? "value";
    return {
      tooltip: { trigger: "item" },
      legend: legend === "none" ? undefined : { orient: "horizontal", top: legend },
      series: [
        {
          type: "pie",
          radius: "62%",
          data: rows.map((row) => ({ name: String(row[colorField] ?? "—"), value: row[valueField] })),
          label: { formatter: "{b}: {d}%" },
        },
      ],
    };
  }

  if (type === "gauge") {
    // 仪表盘：取第一行第一个度量字段当读数；min/max 用 rows 里的 min/max 字段（可选）
    const valueField = yFields[0] ?? "value";
    const first = rows[0] ?? {};
    const min = typeof first.min === "number" ? first.min : 0;
    const max = typeof first.max === "number" ? first.max : 100;
    return {
      series: [
        {
          type: "gauge",
          min,
          max,
          progress: { show: true },
          axisLine: { lineStyle: { width: 12 } },
          detail: { formatter: "{value}", fontSize: 20 },
          data: [{ value: Number(first[valueField] ?? 0), name: String(first.name ?? props.name ?? "") }],
        },
      ],
    };
  }

  if (type === "sparkline") {
    // 迷你趋势：无坐标轴/图例/网格，只留一条线（KPI 卡里嵌）
    return {
      grid: { left: 0, right: 0, top: 2, bottom: 2 },
      tooltip: { trigger: "axis" },
      xAxis: { type: "category", show: false, data: rows.map((row) => String(row[xField] ?? "")) },
      yAxis: { type: "value", show: false },
      series: yFields.map((field) => ({
        type: "line",
        name: single ? ((props.name as string | undefined) ?? field) : field,
        data: rows.map((row) => row[field]),
        smooth: true,
        showSymbol: false,
        lineStyle: { width: 2 },
      })),
    };
  }

  return categoryOption(type === "bar" ? "bar" : "line", props, rows);
}

export const Chart = defineMaterial({
  ...chartContract,
  impl: ({ props }) => {
    const data = readData(props);
    const v1Rows = (props.rows as Array<Record<string, unknown>> | undefined) ?? [];

    const filters = useMemo(() => toFilters(data?.filter), [data?.filter]);
    const { result, query } = useList<BaseRecord>({
      resource: data?.resource ?? "",
      dataProviderName: data?.dataSource,
      filters,
      sorters: data?.sort,
      pagination: { currentPage: 1, pageSize: data?.pageSize ?? 1000, mode: "server" },
      meta: data?.select ? { select: data.select } : undefined,
      queryOptions: { enabled: Boolean(data), refetchOnWindowFocus: false },
    });

    const rows = data ? ((result?.data ?? []) as Array<Record<string, unknown>>) : v1Rows;
    const isMap = (props.type as string) === "map";
    /*
     * 地图数据就位之前不能 init：echarts 的 map 系列在注册前渲染会画出一张空图，
     * 而且不会自动重画。所以用 mapReady 把渲染卡住（只有 map 类型受影响）。
     */
    const [mapReady, setMapReady] = useState(!isMap);
    useEffect(() => {
      if (!isMap) return;
      let cancelled = false;
      void (async () => {
        try {
          if (props.mapData) {
            await ensureMap(String(props.mapName ?? "map"), props.mapData);
          } else if (typeof props.mapUrl === "string" && props.mapUrl !== "") {
            const response = await fetch(props.mapUrl);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            await ensureMap(String(props.mapName ?? "map"), await response.json());
          }
        } catch (error) {
          console.error("[Chart] 地图数据加载失败", error);
        } finally {
          if (!cancelled) setMapReady(true);
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [isMap, props.mapData, props.mapName, props.mapUrl]);

    const option = useMemo(() => buildOption(props, rows), [props, rows]);
    const { containerRef, ready } = useEChart(mapReady ? option : undefined);

    if (!data && v1Rows.length === 0) {
      return (
        <Typography.Text type="secondary">
          请在属性面板为「图表」配置数据（v2 自取数声明 data，或 v1 由动作写入 rows）
        </Typography.Text>
      );
    }

    return (
      <Spin spinning={Boolean(data) && query.isLoading && !ready}>
        <div style={{ position: "relative", height: Number(props.height ?? 320) }}>
          <div ref={containerRef} style={{ width: "100%", height: "100%" }} />
          {!query.isLoading && rows.length === 0 ? (
            <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" />
            </div>
          ) : null}
        </div>
      </Spin>
    );
  },
});
