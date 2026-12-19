/** 动作物料的契约（纯数据）。 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";

export const buttonContract = defineContract({
  name: "Button",
  title: "按钮",
  category: "action",
  description: "点击后触发 press 事件；通常在 events.press 里写 state.set / navigate / notify 等动作。",
  events: [{ name: "press", description: "按钮被点击", payload: "{}" }],
  props: z.object({
    label: z.string().default("按钮"),
    type: z.enum(["default", "primary", "dashed", "link", "text"]).default("default"),
    danger: z.boolean().default(false),
    disabled: z.boolean().default(false),
    /** 禁用原因：与 disabled 一起用时作为 tooltip 显示，说明「为什么不能点」 */
    disabledReason: z.string().optional(),
    /** 所需平台权限码（单个或数组，全部满足才可用）；与后端 403 同源（iamStore.can） */
    requires: z.union([z.string(), z.array(z.string())]).optional(),
    /** 无权限时是否直接隐藏（缺省 false = 置灰并显示原因） */
    hideWhenDenied: z.boolean().default(false),
    block: z.boolean().default(false),
    size: z.enum(["small", "middle", "large"]).default("middle"),
  }),
});

export const inputContract = defineContract({
  name: "Input",
  title: "输入框",
  category: "action",
  description:
    "受控输入：text（默认）/ date（日期选择）/ number。修改时抛 change 事件（payload: value），配合 state.set 写状态——筛选、搜索的载体。",
  events: [{ name: "change", description: "值变化", payload: "value: 当前输入值" }],
  props: z.object({
    value: z.unknown().optional(),
    placeholder: z.string().optional(),
    /** 输入类型：text=文本框；date=日期选择（输出 YYYY-MM-DD）；number=数字 */
    inputType: z.enum(["text", "date", "number"]).default("text"),
    allowClear: z.boolean().default(true),
    disabled: z.boolean().default(false),
    width: z.number().int().positive().optional(),
  }),
});

export const selectContract = defineContract({
  name: "Select",
  title: "下拉选择",
  category: "action",
  description:
    "静态选项下拉（枚举过滤、状态切换）。选项由 spec 声明，不取数；选择后抛 change（payload: value）。与 DataSelect（选项来自数据表）区分。",
  events: [{ name: "change", description: "选中值变化", payload: "value: 选中值" }],
  props: z.object({
    value: z.unknown().optional(),
    /** 选项：字符串数组或 { label, value } 数组 */
    options: z.array(z.union([z.string(), z.object({ label: z.string(), value: z.unknown() })])).default([]),
    placeholder: z.string().optional(),
    allowClear: z.boolean().default(true),
    disabled: z.boolean().default(false),
    width: z.number().int().positive().optional(),
  }),
});

export const buttonsContract = defineContract({
  name: "Buttons",
  title: "按钮组",
  category: "action",
  description: "把子元素横向排列（子元素通常是 Button）；纯排版语义。",
  slots: [{ name: "default", description: "按钮们" }],
  props: z.object({
    gap: z.number().int().min(0).max(48).default(8),
    wrap: z.boolean().default(true),
  }),
});
