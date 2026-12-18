/**
 * 图表物料的契约（v2.4，materials.md §1；纯数据，Node 可加载）。
 *
 * 设计红线（materials.md §2.1）：**spec 词表不透传 echarts option**。
 * 契约只暴露声明式词汇（type/xField/yFields），option 映射封装在实现里——
 * 否则 Chart 退化成「库配置转发器」，AI 生成边界、validateSpec、CLI 校验全部失守。
 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";
import { dataSourceSchema } from "./data.ts";

const rowSchema = z.record(z.string(), z.unknown());

export const chartContract = defineContract({
  name: "Chart",
  title: "图表",
  category: "chart",
  description:
    "图表（line/area/bar/hbar/scatter/pie/funnel/gauge/radar/heatmap/treemap/sparkline）。数据三模式：metric 走分析执行器按指标聚合（优先），v1 rows 由动作喂（$state），v2 声明 data 自取数（与 DataStat 同模式）。xField 是维度字段，yFields 是一个或多个度量字段（多序列）。",
  props: z.object({
    /**
     * 图表类型。全部映射到 ECharts 内置序列，**不新增依赖**：
     *  - line / area / bar / hbar：类目轴
     *  - scatter：数值双轴（xField 与 yFields[0] 都必须是数值）
     *  - pie / funnel / treemap：名称 + 值
     *  - gauge：单读数（可选 min/max 字段）
     *  - radar：yFields 是「指标轴」，xField 是序列名（每行一条）
     *  - heatmap：xField=横轴类目、colorField=纵轴类目、yFields[0]=值（0–1 归一或计数）
     *  - map：GeoJSON 填色图（nameField 对齐 GeoJSON 的 properties.name；yFields[0]=值）
     *  - sparkline：迷你趋势（无轴）
     */
    type: z
      .enum([
        "line",
        "area",
        "bar",
        "hbar",
        "scatter",
        "pie",
        "funnel",
        "treemap",
        "gauge",
        "radar",
        "heatmap",
        "map",
        "sparkline",
      ])
      .default("line"),
    /** 数据来源（v2 自取数）；与 rows 二选一，同时填时 data 优先 */
    data: dataSourceSchema.optional(),
    /** 数据行（v1 受控）；常写 { "$state": "/…" } */
    rows: z.array(rowSchema).optional(),
    /**
     * 指标模式（优先于 data/rows）：MetricSpec id。
     * 物料自己调 `/api/analytics/query`，权限/行级范围/下推全在服务端；请求期维度/过滤只能收窄。
     */
    metric: z.string().optional(),
    /**
     * 下钻上下文（PageSpec.drills 的 key）。写上后由编译器接管 metric/dimensions/metricFilter，
     * 点击自动 drill.enter，下一层按当前层级字段分组并继承祖先过滤；
     * 不能再手写 metric/dimensions/xField/metricFilter/chartSpec/granularity。
     */
    drill: z.string().optional(),
    /**
     * ChartSpec 模式（最高优先）：`.modu/charts.json` 里的图表 id。
     * 物料先读 `/api/analytics/metrics` 解析出 metric/x/chart，再按指标模式取数渲染；
     * metric/x 以 ChartSpec 为准，metricFilter 仍可用于联动筛选。
     */
    chartSpec: z.string().optional(),
    /** 指标模式：时间粒度分桶（指标需声明 timeField）；日/周/月 */
    granularity: z.enum(["day", "week", "month"]).optional(),
    /** 指标模式：请求期分组维度（必须是该指标 dimensions 的子集；缺省用指标全部维度） */
    dimensions: z.array(z.string()).optional(),
    /**
     * 指标模式：请求期过滤（覆盖指标静态 filter 的既有键，值格式 `<算子>.<值>`，如 `eq.paid`）。
     * 值也可以是表达式（如 `{ "$state": "/selectedStatus" }`）——图表联动/切片器用；
     * 求值后必须是字符串，服务端仍按白名单收窄。
     */
    metricFilter: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.unknown())])).optional(),
    /** 维度字段（x 轴 / 扇区名） */
    xField: z.string().optional(),
    /** 度量字段，一个或多个（多序列）；pie 时取第一个 */
    yFields: z.array(z.string()).min(1).default(["value"]),
    /** pie：扇区名字段（缺省用 xField） */
    colorField: z.string().optional(),
    /** 系列名模板：单序列时的图例名（多序列时用字段名） */
    name: z.string().optional(),
    height: z.number().int().min(160).max(1200).default(320),
    /** line：平滑曲线 */
    smooth: z.boolean().default(false),
    /** bar/line 多序列是否堆叠 */
    stack: z.boolean().default(false),
    /** 图例位置 */
    legend: z.enum(["top", "bottom", "none"]).default("top"),
    /**
     * map：注册名（同一份 GeoJSON 只注册一次，重复注册不会重复解析）。
     * 为什么必须显式给名字：echarts 的 map 系列按名字引用已注册的地图数据，
     * 而「名字」是应用侧的命名，平台不该替它取。
     */
    mapName: z.string().optional(),
    /**
     * map：内联 GeoJSON（FeatureCollection）。
     * 平台**不内置任何地图数据**——世界图 ~800KB，中国地图还涉及审图号，
     * 不是我们能在内核里替客户拍板的东西。小图（测试、示意）直接内联。
     */
    mapData: z.record(z.string(), z.unknown()).optional(),
    /** map：GeoJSON 的 URL（跨域需服务端允许；与 mapData 二选一，mapData 优先） */
    mapUrl: z.string().optional(),
    /** map：地区名字取自 GeoJSON properties 的哪个键（缺省 name） */
    nameField: z.string().default("name"),
    /** map：是否允许缩放拖动 */
    roam: z.boolean().default(false),
    /**
     * y 轴的「序号 → 标签」映射（温度档 0冻 1寒 … 6沸 这类有序档位用）。
     *
     * 给了就把 y 轴转成**类目轴**，系列值当作序号去查标签：数值 `2` 画在「凉」那一行。
     * 越界或空值画成断点（null），不插值、不补点——与「缺日不补」同一纪律。
     * 不给则维持数值轴。
     */
    yAxisLabels: z.array(z.string()).optional(),
  }),
  events: [
    {
      name: "select",
      description: "点击图形元素（类目/系列）抛出选择；可绑到 state/signal 驱动其他图表筛选",
      payload: "{ xField, xValue, seriesName?, value?, dataIndex?, seriesIndex? }",
    },
  ],
});

/**
 * 燃尽图（2026-11-17，M7 追加）：按日展示「剩余任务数」与理想燃尽线。
 *
 * 与 Chart 的分界：Chart 只做「行 → 系列」的映射，不做聚合；燃尽图需要**按日重算**
 * （完成日期 → 历史剩余），那是一次带时间窗的派生计算，放在物料实现里比在 spec 里
 * 拼表达式诚实（spec 词表不能写循环）。只读渲染，不发写请求——与 Kanban/Gantt 同一纪律。
 */
export const burndownContract = defineContract({
  name: "Burndown",
  title: "燃尽图",
  category: "chart",
  description:
    "按日展示剩余任务数与理想燃尽线。数据自取（任务行）：完成时间取 completedField（缺省 completed_at），没有完成日期的任务全程计入剩余；时间窗取任务的最早开始 → 最晚截止（超过 180 天只画前 180 天）。只读渲染。",
  props: z.object({
    data: dataSourceSchema,
    /** 任务开始日期字段（时间窗起点） */
    startField: z.string().default("start_date"),
    /** 任务截止日期字段（时间窗终点） */
    dueField: z.string().default("due_date"),
    /** 实际完成日期字段（缺省 completed_at；没有该值的任务全程计入剩余） */
    completedField: z.string().default("completed_at"),
    height: z.number().int().min(200).max(800).default(300),
    emptyText: z.string().optional(),
  }),
});
