/**
 * 燃尽图（2026-11-17）：按日展示「剩余任务数」与理想燃尽线。
 *
 * 为什么不做成 Chart 的配置项：Chart 只做「行 → 系列」的映射，不做聚合；
 * 燃尽图要按日**重算历史剩余**（完成日期 → 当天还没做完的数量），这是一次带时间窗的派生计算。
 * spec 词表写不了循环，把计算塞进 Chart 会让「图表词表」变成万能脚本入口。
 *
 * 纪律与 Kanban/Gantt 一致：只读渲染、不发写请求；数据自取（任务行）。
 * 零新依赖：SVG 自绘（与甘特同一路线）。
 */
import { useMemo } from "react";
import { Empty, Typography } from "./ui.ts";
import { useList, type BaseRecord } from "@refinedev/core";

import { defineMaterial } from "../catalog.ts";
import { toFilters } from "./dataSource.tsx";
import { burndownContract } from "../contracts/chart.ts";
import { addDays, dayKey, diffDays, parseDay } from "./dayUtils.ts";

type Row = Record<string, unknown>;

/** 时间窗上限：超过这个天数只画前 N 天（燃尽图看的是节奏，不是日历全量） */
const MAX_DAYS = 180;

export const Burndown = defineMaterial({
  ...burndownContract,
  impl: ({ props }) => {
    const data = props.data as
      | { resource?: string; dataSource?: string; filter?: unknown; sort?: unknown; pageSize?: number }
      | undefined;
    const filters = useMemo(() => toFilters(data?.filter as Record<string, unknown> | undefined), [data?.filter]);
    const { result, query } = useList<BaseRecord>({
      resource: data?.resource ?? "",
      dataProviderName: data?.dataSource,
      filters,
      sorters: data?.sort as never,
      pagination: { currentPage: 1, pageSize: data?.pageSize ?? 500, mode: "server" },
      queryOptions: { enabled: Boolean(data), refetchOnWindowFocus: false },
    });
    const rows = ((result?.data ?? []) as Row[]) ?? [];
    const startField = String(props.startField ?? "start_date");
    const dueField = String(props.dueField ?? "due_date");
    const completedField = String(props.completedField ?? "completed_at");
    const height = Number(props.height ?? 300);

    if (!data) {
      return <Typography.Text type="secondary">请为「燃尽图」配置数据源</Typography.Text>;
    }
    if (!query.isLoading && rows.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={String(props.emptyText ?? "该项目暂无任务")} />;
    }

    const dated = rows
      .map((row) => ({ start: parseDay(row[startField]), end: parseDay(row[dueField]), row }))
      .filter((item): item is { start: Date; end: Date; row: Row } => item.start !== null && item.end !== null);
    if (dated.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="任务缺少起止日期，画不出燃尽" />;
    }

    // 时间窗：任务最早开始 → 最晚截止；超过 MAX_DAYS 只画前段（保持刻度可读）
    const min = new Date(Math.min(...dated.map((item) => item.start.getTime())));
    const max = new Date(Math.max(...dated.map((item) => item.end.getTime())));
    const totalDays = Math.min(MAX_DAYS, Math.max(1, diffDays(min, max) + 1));
    const total = rows.length;

    const points = Array.from({ length: totalDays }, (_, index) => {
      const day = addDays(min, index);
      // 剩余 = 完成日期晚于当天（或没有完成日期）的任务数
      const remaining = rows.filter((row) => {
        const done = parseDay(row[completedField]);
        return done === null || done.getTime() > day.getTime();
      }).length;
      const ideal = total * (1 - index / Math.max(1, totalDays - 1));
      return { day, remaining, ideal };
    });

    const maxY = Math.max(total, ...points.map((point) => point.remaining), 1);
    const W = 640;
    const H = height;
    const padLeft = 36;
    const padRight = 12;
    const padTop = 14;
    const padBottom = 40;
    const innerW = W - padLeft - padRight;
    const innerH = H - padTop - padBottom;
    const x = (index: number): number => padLeft + (totalDays === 1 ? innerW / 2 : (index / (totalDays - 1)) * innerW);
    const y = (value: number): number => padTop + (1 - value / maxY) * innerH;
    const line = (pick: (point: { remaining: number; ideal: number }) => number): string =>
      points.map((point, index) => `${x(index)},${y(pick(point))}`).join(" ");

    // x 刻度：均匀取 6 个点（含首尾），标签带年月日
    const tickCount = Math.min(6, totalDays);
    const ticks = Array.from({ length: tickCount }, (_, index) =>
      Math.round((index / Math.max(1, tickCount - 1)) * (totalDays - 1)),
    ).filter((index, position, list) => list.indexOf(index) === position);

    return (
      <div style={{ width: "100%" }}>
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height }} role="img" aria-label="燃尽图">
          {/* y 轴网格与刻度（0 / 中值 / 总数） */}
          {[0, Math.round(maxY / 2), maxY].map((value) => (
            <g key={`y-${value}`}>
              <line x1={padLeft} y1={y(value)} x2={W - padRight} y2={y(value)} stroke="rgba(0,0,0,0.06)" />
              <text x={padLeft - 6} y={y(value) + 4} textAnchor="end" fontSize={11} fill="rgba(0,0,0,0.45)">
                {value}
              </text>
            </g>
          ))}
          {/* 理想燃尽线（虚线灰） */}
          <polyline points={line((point) => point.ideal)} fill="none" stroke="#8c8c8c" strokeWidth={1.5} strokeDasharray="4 4" />
          {/* 实际剩余线（实线蓝） */}
          <polyline points={line((point) => point.remaining)} fill="none" stroke="#1677ff" strokeWidth={2} />
          {points.map((point, index) => (
            <circle key={`p-${index}`} cx={x(index)} cy={y(point.remaining)} r={2.5} fill="#1677ff">
              <title>{`${dayKey(point.day)}｜剩余 ${point.remaining} 条（理想 ${Math.round(point.ideal)}）`}</title>
            </circle>
          ))}
          {/* x 刻度：显示年月日 */}
          {ticks.map((index) => (
            <text
              key={`x-${index}`}
              x={x(index)}
              y={H - padBottom + 14}
              textAnchor={index === 0 ? "start" : index === totalDays - 1 ? "end" : "middle"}
              fontSize={11}
              fill="rgba(0,0,0,0.45)"
            >
              {dayKey(points[index]!.day)}
            </text>
          ))}
        </svg>
        <div style={{ display: "flex", gap: 16, fontSize: 12, color: "rgba(0,0,0,0.65)" }}>
          <span><span style={{ display: "inline-block", width: 14, borderTop: "2px solid #1677ff", verticalAlign: "middle", marginRight: 4 }} />剩余任务</span>
          <span><span style={{ display: "inline-block", width: 14, borderTop: "2px dashed #8c8c8c", verticalAlign: "middle", marginRight: 4 }} />理想燃尽</span>
          <span style={{ color: "rgba(0,0,0,0.45)" }}>按完成日期重算；没有完成日期的任务全程计入剩余</span>
        </div>
      </div>
    );
  },
});
