/**
 * 看板与甘特图的契约（2026-11-16，M7）。
 *
 * 两者都是**数据可视化物料**：自带数据源（与 Chart/DataList 同模式），只读渲染；
 * 拖拽/改期只**抛事件**（`move` / `reschedule`），落库由页面把事件绑到 `command.invoke`。
 * 这条边界与「页面 $expr 只是展示、落库结论来自服务端」一致——物料不发请求、不写库。
 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";
import { dataSourceSchema } from "./data.ts";

const groupSchema = z.object({
  value: z.string(),
  label: z.string().optional(),
  /** 列头颜色（antd 语义色或任意色值） */
  color: z.string().optional(),
});

export const kanbanContract = defineContract({
  name: "Kanban",
  title: "看板",
  category: "chart",
  description:
    "按某个字段分组的卡片看板（拖拽在列间移动）。只读渲染；拖拽抛 move 事件，落库请在 events.move 里绑 command.invoke。",
  events: [{ name: "move", description: "卡片被拖到另一列", payload: "{ id, from, to }" }],
  props: z.object({
    data: dataSourceSchema,
    /** 分组字段（列） */
    groupField: z.string().default("status"),
    /** 卡片标题字段 */
    titleField: z.string().default("title"),
    /** 卡片副标题字段（可选） */
    descField: z.string().optional(),
    /** 列定义；不给则按数据里的分组值自动生成 */
    groups: z.array(groupSchema).optional(),
    /** 只读（不显示拖拽手柄） */
    readonly: z.boolean().default(false),
    /** 每列最多显示多少张卡（超出显示 +N） */
    limitPerGroup: z.number().int().min(1).max(500).default(100),
    height: z.number().int().min(240).max(1200).default(520),
  }),
});

export const ganttContract = defineContract({
  name: "Gantt",
  title: "甘特图",
  category: "chart",
  description:
    "按起止日期画任务条（日/周/月三档刻度）。只读渲染；拖动任务条抛 reschedule 事件（按天），落库请在 events.reschedule 里绑 command.invoke。",
  events: [{ name: "reschedule", description: "任务条被拖到新的开始日期", payload: "{ id, start, days }" }],
  props: z.object({
    data: dataSourceSchema,
    /** 任务名字段 */
    labelField: z.string().default("name"),
    /** 开始日期字段（YYYY-MM-DD 或 ISO） */
    startField: z.string().default("start"),
    /** 结束日期字段（含当天） */
    endField: z.string().default("end"),
    /** 分组字段（可选，仅作左侧前缀） */
    groupField: z.string().optional(),
    /**
     * 进度字段（0-100 的数值列，如 progress）。给出后进度条内部分段：
     * 深色段 = 已完成比例，浅色段 = 剩余；悬停提示里带百分比。
     * 不给则整条单色（只知道起止、不知道做到哪）。
     */
    progressField: z.string().optional(),
    scale: z.enum(["day", "week", "month"]).default("day"),
    /** 是否允许拖动改期 */
    readonly: z.boolean().default(false),
    height: z.number().int().min(240).max(1200).default(420),
  }),
});
