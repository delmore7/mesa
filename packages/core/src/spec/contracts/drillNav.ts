/**
 * DrillNav：下钻路径与返回入口（只表现，不取数）。
 *
 * 作者只写 `{ type: "DrillNav", props: { context: "geo" } }`；
 * items / canBack / note 由 compileDrills 注入（读 /__drills/<context>），
 * back / select(depth) 也由编译器绑定到 drill.back / drill.to。
 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";

const drillCrumbSchema = z.object({
  title: z.string(),
  depth: z.number().int().min(0).nullable(),
});

export const drillNavContract = defineContract({
  name: "DrillNav",
  title: "下钻导航",
  category: "layout",
  description:
    "下钻上下文的面包屑路径与返回上一层入口。作者只填 context（对应 PageSpec.drills 的 key）；路径、返回可用性、当前层提示由运行时注入。",
  events: [
    { name: "back", description: "返回上一层（由编译器绑定 drill.back）", payload: "{}" },
    { name: "select", description: "点击面包屑节点（由编译器绑定 drill.to）", payload: "{ depth: 目标父级层数 }" },
  ],
  props: z.object({
    /** 作者必填：PageSpec.drills 的 key */
    context: z.string().min(1),
    /** 运行时注入：面包屑项；depth=null 不可点 */
    items: z.array(drillCrumbSchema).default([]),
    /** 运行时注入：是否可返回上一层 */
    canBack: z.boolean().default(false),
    /** 运行时注入：当前层级分析提示（MetricSpec.hierarchies[].levels[].note） */
    note: z.string().optional(),
    /** 是否显示“返回上一层”按钮 */
    showBack: z.boolean().default(true),
  }),
});
