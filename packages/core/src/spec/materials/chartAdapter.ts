/**
 * ECharts 适配层（2026-11-16，M5 抽离）。
 *
 * 职责只有三件，且**只在这一个文件里出现 `echarts` 字样**：
 *   1. 动态 import + 按需注册（不进主 bundle：materials.md §2.1）；
 *   2. 实例生命周期（init / setOption / ResizeObserver / dispose）；
 *   3. 暴露一个最小类型面 `EchartOption`（**不透传库类型**给物料契约）。
 *
 * 为什么抽出来：`chart.tsx` 原来同时干「声明式词表 → option」与「echarts 运行时」两件事，
 * 换图表库时无法一眼看出要改多少行；抽出后替换成本 = 重写本文件（~100 行），
 * chart.tsx 的映射逻辑与物料契约一行不动。
 *
 * 纪律：新图表类型**只在这里注册**；不要在别处 import echarts。
 */
import { useEffect, useRef, useState } from "react";

/** echarts 运行时的最小类型面（避免为动态 import 写 any） */
interface EchartsLike {
  use(modules: unknown[]): void;
  init(el: HTMLElement): EchartsInstanceLike;
  registerMap(name: string, geoJson: unknown): void;
  getMap(name: string): unknown;
}
interface EchartsInstanceLike {
  setOption(option: unknown): void;
  resize(): void;
  dispose(): void;
  on(event: string, handler: (params: unknown) => void): void;
}

export interface ChartPick {
  name?: unknown;
  seriesName?: string;
  value?: unknown;
  dataIndex?: number;
  seriesIndex?: number;
}

/** 按需注册的模块缓存（首次渲染时加载一次，之后所有 Chart 实例共享） */
let echartsPromise: Promise<EchartsLike> | undefined;

async function loadEcharts(): Promise<EchartsLike> {
  if (!echartsPromise) {
    echartsPromise = (async () => {
      const [core, charts, components, renderers] = await Promise.all([
        import("echarts/core"),
        import("echarts/charts"),
        import("echarts/components"),
        import("echarts/renderers"),
      ]);
      const echarts = core as unknown as EchartsLike;
      echarts.use([
        charts.LineChart,
        charts.BarChart,
        charts.PieChart,
        charts.GaugeChart,
        // 2026-11-16 M4：补齐 7 种（全部 ECharts 内置，**不新增依赖**）
        charts.ScatterChart,
        charts.RadarChart,
        charts.FunnelChart,
        charts.HeatmapChart,
        charts.TreemapChart,
        charts.MapChart,
        components.GridComponent,
        components.TooltipComponent,
        components.LegendComponent,
        components.RadarComponent,
        components.VisualMapComponent,
        renderers.CanvasRenderer,
      ]);
      return echarts;
    })();
  }
  return echartsPromise;
}

/**
 * 注册地图数据（幂等：同名同源只注册一次）。
 *
 * 平台不内置 GeoJSON：世界图约 800KB、中国地图还涉及审图号，必须由应用提供
 * （内联 mapData，或 mapUrl 指向自己的静态资源）。这里只做「注册」，
 * 不做下载策略与缓存策略——那是应用的事。
 */
const registeredMaps = new Set<string>();
export async function ensureMap(mapName: string, geoJson: unknown): Promise<void> {
  if (!mapName || geoJson === undefined || geoJson === null) return;
  if (registeredMaps.has(mapName)) return;
  const echarts = await loadEcharts();
  // 已经被别处注册过（同一页面两个 Chart 用同一份数据）就跳过，避免重复解析
  if (echarts.getMap(mapName)) {
    registeredMaps.add(mapName);
    return;
  }
  echarts.registerMap(mapName, geoJson);
  registeredMaps.add(mapName);
}

/**
 * 薄封装：init / setOption / ResizeObserver / dispose。
 * 不引第三方 React 封装：它只包这四件事，却要跟着别人的发布节奏升级。
 */
export function useEChart(option: unknown, onPick?: (pick: ChartPick) => void): {
  containerRef: React.MutableRefObject<HTMLDivElement | null>;
  ready: boolean;
} {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EchartsInstanceLike | undefined>(undefined);
  const observerRef = useRef<ResizeObserver | undefined>(undefined);
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const [ready, setReady] = useState(false);

  /*
   * 初始化必须挂在 **option 变化** 上，而不是挂在「挂载一次」上。
   *
   * 原因（2026-11-16 回归修复）：Chart 在数据为空时会渲染一句占位文案（没有容器 div），
   * 数据回来后才渲染容器。若初始化只跑一次，那一跑发生在容器还不存在的时刻，
   * 拿到 null ref 就返回了 —— 之后容器出现也再没人去 init，图表永远空白。
   * 所以：option 就绪 + 容器在 → 建实例；实例已在 → 只 setOption。
   */
  useEffect(() => {
    if (option === undefined || option === null) return;
    let cancelled = false;
    void loadEcharts().then((echarts) => {
      if (cancelled || !containerRef.current) return;
      if (!chartRef.current) {
        const instance = echarts.init(containerRef.current);
        chartRef.current = instance;
        instance.on("click", (params: unknown) => {
          const p = (params ?? {}) as {
            name?: unknown;
            seriesName?: unknown;
            value?: unknown;
            dataIndex?: unknown;
            seriesIndex?: unknown;
          };
          pickRef.current?.({
            name: p.name,
            ...(typeof p.seriesName === "string" ? { seriesName: p.seriesName } : {}),
            value: p.value,
            ...(typeof p.dataIndex === "number" ? { dataIndex: p.dataIndex } : {}),
            ...(typeof p.seriesIndex === "number" ? { seriesIndex: p.seriesIndex } : {}),
          });
        });
        observerRef.current = new ResizeObserver(() => instance.resize());
        observerRef.current.observe(containerRef.current);
        setReady(true);
      }
      chartRef.current.setOption(option);
    });
    return () => {
      cancelled = true;
    };
  }, [option]);

  // 卸载收口：断开 ResizeObserver + 释放实例（否则切页会漏 canvas）
  useEffect(() => {
    return () => {
      observerRef.current?.disconnect();
      observerRef.current = undefined;
      chartRef.current?.dispose();
      chartRef.current = undefined;
    };
  }, []);

  return { containerRef, ready };
}
