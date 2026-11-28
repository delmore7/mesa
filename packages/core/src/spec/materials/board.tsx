/**
 * 看板 / 甘特图（2026-11-16，M7）：**零新依赖**。
 *
 *  - Kanban：antd Card + 原生 HTML5 拖拽（draggable / dragover / drop）
 *  - Gantt：antd + CSS Grid 自绘（日/周/月三档刻度）
 *
 * 共同纪律：物料只读渲染 + 抛事件（`move` / `reschedule`），**不发请求、不写库**；
 * 落库由页面把事件绑到 `command.invoke`（与「页面 $expr 只是展示」同一口径）。
 *
 * 为什么不用第三方看板/甘特库：它们各自要拖拽引擎、主题适配与无障碍方案，
 * 而这里只需要「列分组 + 横向拖动改期」两种交互；用平台已有的 antd + 原生 API
 * 换掉一个依赖，也换掉一份版本矩阵（§9.1 物料依赖替换方案）。
 */
import { useMemo, useRef, useState } from "react";
import { Card, Empty, Select, Tag, Tooltip, Typography } from "./ui.ts";
import { useList, type BaseRecord } from "@refinedev/core";

import { defineMaterial } from "../catalog.ts";
import { ganttContract, kanbanContract } from "../contracts/board.ts";
import { toFilters } from "./dataSource.tsx";
import { addDays, dayKey, diffDays, parseDay } from "./dayUtils.ts";

type Row = Record<string, unknown>;

export const Kanban = defineMaterial({
  ...kanbanContract,
  impl: ({ props, emit }) => {
    const data = props.data as { resource?: string; dataSource?: string; filter?: unknown; sort?: unknown; pageSize?: number } | undefined;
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
    const groupField = String(props.groupField ?? "status");
    const titleField = String(props.titleField ?? "title");
    const descField = props.descField ? String(props.descField) : undefined;
    const readonly = props.readonly === true;
    const limit = Number(props.limitPerGroup ?? 100);
    const [dragging, setDragging] = useState<Row | null>(null);
    const [over, setOver] = useState<string | null>(null);
    /*
     * 乐观移动：拖放后先按目标列渲染，再 refetch；refetch 完成即清空（数据说了算）。
     * 没有它，卡片会在「事件已抛、数据未回来」的窗口里弹回原列——用户看到的是「拖不动」，
     * 而真正的原因可能是没绑 command.invoke（写没发生）。让它弹回去反而是诚实的反馈。
     */
    const [pending, setPending] = useState<Record<string, string>>({});
    const groupValueOf = (row: Row): string => pending[String(row.id ?? "")] ?? String(row[groupField] ?? "—");
    const move = (row: Row, to: string): void => {
      const id = String(row.id ?? "");
      const from = String(row[groupField] ?? "—");
      if (readonly || !id || from === to) return;
      emit("move", { id, from, to });
      setPending((current) => ({ ...current, [id]: to }));
      void query.refetch().finally(() => setPending({}));
    };

    const declared = (props.groups as Array<{ value: string; label?: string; color?: string }> | undefined) ?? [];
    const values = declared.length > 0
      ? declared.map((group) => group.value)
      : [...new Set(rows.map((row) => String(row[groupField] ?? "—")))];
    const groups = values.map((value) => {
      const declaredGroup = declared.find((group) => group.value === value);
      return {
        value,
        label: declaredGroup?.label ?? value,
        color: declaredGroup?.color,
        items: rows.filter((row) => groupValueOf(row) === value).slice(0, limit),
        total: rows.filter((row) => groupValueOf(row) === value).length,
      };
    });

    if (!data) {
      return <Typography.Text type="secondary">请为「看板」配置数据源</Typography.Text>;
    }
    if (!query.isLoading && rows.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" />;
    }

    return (
      <div style={{ display: "flex", gap: 12, overflowX: "auto", minHeight: Number(props.height ?? 520) }}>
        {groups.map((group) => (
          <div
            key={group.value}
            onDragOver={(event) => {
              if (readonly || !dragging) return;
              event.preventDefault();
              setOver(group.value);
            }}
            onDragLeave={() => setOver((current) => (current === group.value ? null : current))}
            onDrop={(event) => {
              event.preventDefault();
              setOver(null);
              if (dragging) move(dragging, group.value);
              setDragging(null);
            }}
            style={{
              flex: "0 0 260px",
              background: over === group.value ? "rgba(22,119,255,0.06)" : "rgba(0,0,0,0.02)",
              borderRadius: 8,
              padding: 8,
              outline: over === group.value ? "1px dashed #1677ff" : "none",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
              <Tag color={group.color ?? "default"}>{group.label}</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {group.total}
              </Typography.Text>
            </div>
            {group.items.map((row) => (
              <Card
                key={String(row.id ?? Math.random())}
                size="small"
                style={{ marginBottom: 8, cursor: readonly ? "default" : "grab" }}
                draggable={!readonly}
                onDragStart={() => setDragging(row)}
                onDragEnd={() => setDragging(null)}
              >
                <div style={{ fontWeight: 500 }}>{String(row[titleField] ?? "—")}</div>
                {descField ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {String(row[descField] ?? "")}
                  </Typography.Text>
                ) : null}
                {readonly ? null : (
                  /*
                   * 移动下拉：HTML5 拖拽只认鼠标，触屏与键盘用户没有等价路径。
                   * 用 antd Select 补一条——同一份 move()，不是第二套写逻辑。
                   */
                  <Select
                    size="small"
                    placeholder="移动到…"
                    value={undefined}
                    style={{ marginTop: 6, width: "100%" }}
                    options={groups
                      .filter((candidate) => candidate.value !== groupValueOf(row))
                      .map((candidate) => ({ value: candidate.value, label: candidate.label }))}
                    onChange={(to) => move(row, String(to))}
                  />
                )}
              </Card>
            ))}
            {group.total > group.items.length ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                +{group.total - group.items.length}
              </Typography.Text>
            ) : null}
          </div>
        ))}
      </div>
    );
  },
});

export const Gantt = defineMaterial({
  ...ganttContract,
  impl: ({ props, emit }) => {
    const data = props.data as { resource?: string; dataSource?: string; filter?: unknown; sort?: unknown; pageSize?: number } | undefined;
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
    const labelField = String(props.labelField ?? "name");
    const startField = String(props.startField ?? "start");
    const endField = String(props.endField ?? "end");
    const readonly = props.readonly === true;
    const scale = String(props.scale ?? "day") as "day" | "week" | "month";
    const groupField = props.groupField ? String(props.groupField) : undefined;
    const progressField = props.progressField ? String(props.progressField) : undefined;
    const dragRef = useRef<{ row: Row; startX: number; startDay: Date; endDay: Date; perDayPx: number } | null>(null);

    const bars = rows
      .map((row) => {
        const start = parseDay(row[startField]);
        const end = parseDay(row[endField]) ?? start;
        return start && end ? { row, start, end } : null;
      })
      .filter((item): item is { row: Row; start: Date; end: Date } => item !== null);

    if (!data) {
      return <Typography.Text type="secondary">请为「甘特图」配置数据源</Typography.Text>;
    }
    if (!query.isLoading && bars.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有可画的起止日期" />;
    }

    // 时间窗：数据的最早开始 → 最晚结束；两侧各留一天余量（不让条贴边）
    const min = new Date(Math.min(...bars.map((bar) => bar.start.getTime())));
    const max = new Date(Math.max(...bars.map((bar) => bar.end.getTime())));
    const first = addDays(min, -1);
    const last = addDays(max, 1);
    const totalDays = Math.max(1, diffDays(first, last) + 1);
    /*
     * 每天多少像素（不是「每列多少像素」）：此前 week=24px/周、month=8px/月 是**整幅压进一屏**
     * 的算法，2 个多月的项目被挤成 250px、11 个周刻度标签互相压字（2026-11-17 实拍确认）。
     * 时间轴改为按天定宽，超出视口横向滚动（外层本来就 overflowX: auto）。
     */
    const perDayPx = scale === "day" ? 36 : scale === "week" ? 12 : 2.4;
    const labelWidth = 220;

    /*
     * 两行刻度（2026-11-17 走查反馈：单行塞 `2026-10-11` 间距奇怪/易压字）：
     *  - 上行：自然月分界，标签 `YYYY-MM`（跨年时年份自然后移：2026-12 → 2027-01）
     *  - 下行：按 scale 的日期刻度（week 对齐周一 / day 日号，月首写 MM-DD / month 每月 1 号）
     * 两行各占一半时间轴宽度；行高 padTop 相应加大。
     */
    type Tick = { key: string; label: string; offset: number; width: number };
    const pad2 = (value: number): string => String(value).padStart(2, "0");
    const dateLabel = (date: Date): string => `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

    // 上行：按自然月切段（首段从 first 起、末段到 last 止）
    const monthTicks: Tick[] = [];
    for (
      let cursor = new Date(first.getFullYear(), first.getMonth(), 1);
      cursor.getTime() <= last.getTime();
    ) {
      const monthStart = new Date(cursor);
      const nextMonth = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
      const segStart = monthStart < first ? first : monthStart;
      const segEnd = nextMonth.getTime() > last.getTime() ? addDays(last, 1) : nextMonth;
      const offset = diffDays(first, segStart);
      const width = Math.max(1, diffDays(segStart, segEnd));
      monthTicks.push({
        key: `m-${cursor.getFullYear()}-${cursor.getMonth()}`,
        label: `${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}`,
        offset,
        width,
      });
      cursor = nextMonth;
    }

    // 下行：日期刻度
    const dayTicks: Tick[] = [];
    let leadingPx = 0;
    if (scale === "day") {
      for (let index = 0; index < totalDays; index += 1) {
        const date = addDays(first, index);
        dayTicks.push({
          key: dayKey(date),
          label: date.getDate() === 1 ? dateLabel(date) : String(date.getDate()),
          offset: index,
          width: 1,
        });
      }
    } else if (scale === "week") {
      // 对齐周一（一周的起点）：从 first 之后第一个周一开始每 7 天
      let startOffset = 0;
      for (let step = 0; step < 7; step += 1) {
        if (addDays(first, step).getDay() === 1) {
          startOffset = step;
          break;
        }
      }
      leadingPx = startOffset * perDayPx;
      for (let index = startOffset; index < totalDays; index += 7) {
        const date = addDays(first, index);
        dayTicks.push({ key: dayKey(date), label: dateLabel(date), offset: index, width: Math.min(7, totalDays - index) });
      }
    } else {
      // month 尺度：下行只标每月 1 号（月/年已在上行）
      for (let index = 0; index < totalDays; index += 1) {
        const date = addDays(first, index);
        if (date.getDate() === 1) {
          dayTicks.push({ key: dayKey(date), label: dateLabel(date), offset: index, width: 1 });
        }
      }
    }

    return (
      <div style={{ overflowX: "auto", height: Number(props.height ?? 420) }}>
        <div style={{ display: "grid", gridTemplateColumns: `${labelWidth}px ${totalDays * perDayPx}px`, fontSize: 12 }}>
          {/* 上行：年月（每月一格） */}
          <div style={{ borderBottom: "1px solid rgba(0,0,0,0.04)" }} />
          <div style={{ display: "flex", borderBottom: "1px solid rgba(0,0,0,0.04)" }}>
            {monthTicks.map((tick) => (
              <div
                key={tick.key}
                style={{
                  width: tick.width * perDayPx,
                  flex: "0 0 auto",
                  paddingLeft: 4,
                  color: "rgba(0,0,0,0.65)",
                  fontWeight: 500,
                  overflow: "hidden",
                  whiteSpace: "nowrap",
                }}
              >
                {tick.label}
              </div>
            ))}
          </div>
          {/* 下行：日期刻度 */}
          <div style={{ borderBottom: "1px solid rgba(0,0,0,0.06)" }} />
          <div style={{ display: "flex", borderBottom: "1px solid rgba(0,0,0,0.06)" }}>
            {leadingPx > 0 ? <div style={{ width: leadingPx, flex: "0 0 auto" }} /> : null}
            {dayTicks.map((tick) => (
              <div
                key={tick.key}
                style={{ width: tick.width * perDayPx, flex: "0 0 auto", textAlign: "center", color: "rgba(0,0,0,0.45)" }}
              >
                {tick.label}
              </div>
            ))}
          </div>
          {bars.map((bar, rowIndex) => {
            const offset = diffDays(first, bar.start);
            const span = Math.max(1, diffDays(bar.start, bar.end) + 1);
            const group = groupField ? String(bar.row[groupField] ?? "") : "";
            const progressRaw = progressField ? Number(bar.row[progressField]) : Number.NaN;
            const progress = Number.isFinite(progressRaw) ? Math.max(0, Math.min(100, progressRaw)) : null;
            return (
              <div key={`row-${rowIndex}`} style={{ display: "contents" }}>
                <div style={{ padding: "6px 8px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {String(bar.row[labelField] ?? "—")}
                </div>
                <div
                  style={{
                    position: "relative",
                    height: 32,
                    borderBottom: "1px solid rgba(0,0,0,0.04)",
                    background: rowIndex % 2 === 0 ? "rgba(0,0,0,0.015)" : undefined,
                  }}
                >
                  <Tooltip
                    title={
                      <div style={{ fontSize: 12, lineHeight: 1.6 }}>
                        <div>{String(bar.row[labelField] ?? "—")}</div>
                        {group ? <div style={{ opacity: 0.8 }}>负责人：{group}</div> : null}
                        <div style={{ opacity: 0.8 }}>{dayKey(bar.start)} → {dayKey(bar.end)}（{span} 天）</div>
                        {progress !== null ? <div style={{ opacity: 0.8 }}>进度：{progress}%</div> : null}
                      </div>
                    }
                  >
                  <div
                    style={{
                      position: "absolute",
                      left: offset * perDayPx,
                      width: Math.max(8, span * perDayPx - 2),
                      top: 7,
                      height: 18,
                      borderRadius: 4,
                      /* 浅色 = 整段时段；深色 = 已完成比例（progressField 给出时） */
                      background: progress !== null ? "#bae0ff" : "#1677ff",
                      opacity: 0.9,
                      overflow: "hidden",
                      cursor: readonly ? "default" : "ew-resize",
                    }}
                    onPointerDown={(event) => {
                      if (readonly) return;
                      (event.target as HTMLElement).setPointerCapture(event.pointerId);
                      dragRef.current = { row: bar.row, startX: event.clientX, startDay: bar.start, endDay: bar.end, perDayPx };
                    }}
                    onPointerUp={(event) => {
                      const drag = dragRef.current;
                      dragRef.current = null;
                      if (!drag || readonly) return;
                      const days = Math.round((event.clientX - drag.startX) / drag.perDayPx);
                      if (days === 0) return;
                      // 只抛事件：落库由页面绑 command.invoke（物料不直写）
                      emit("reschedule", {
                        id: String(drag.row.id ?? ""),
                        start: dayKey(addDays(drag.startDay, days)),
                        end: dayKey(addDays(drag.endDay, days)),
                        days,
                      });
                    }}
                  >
                    {progress !== null ? (
                      <div
                        style={{
                          position: "absolute",
                          left: 0,
                          top: 0,
                          bottom: 0,
                          width: `${progress}%`,
                          background: "#1677ff",
                        }}
                      />
                    ) : null}
                  </div>
                  </Tooltip>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  },
});
