/**
 * v2.7 物料补全（第一批）的契约：反馈 / 浮层 / 状态 / 空态 / 导航片段。
 *
 * 为什么单独一个文件：这一批的共同点是「不取数、只表达状态与交互」，与 layout（排布）、
 * data（取数与展示表）区分开，方便后续继续按族补（导航族、上传族、富文本族）。
 *
 * 契约仍是纯数据（zod），Node 可加载——校验器 / CLI / AI catalog / 属性面板同源。
 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";

// ---------------------------------------------------------------- 危险操作确认

/**
 * Popconfirm（v2.7）：点一下不直接执行，先给一句确认。
 *
 * 为什么必须有：`resource.delete` 是真实写动作，误点就是数据没了。平台里 42 处删除
 * 都靠 antd Popconfirm 兜底，但 spec 侧此前没有任何等价物——用户只能直接绑 delete。
 */
export const popconfirmContract = defineContract({
  name: "Popconfirm",
  title: "确认气泡",
  category: "action",
  description:
    "把子元素包一层「确定吗？」确认：确认时抛 confirm 事件（由动作执行 resource.delete 等危险操作）。删除/停用/重置这类不可逆动作应先过它。",
  slots: [{ name: "default", description: "触发元素（按钮/链接/图标）；不填时用 okText 生成一个危险按钮" }],
  events: [{ name: "confirm", description: "用户点了「确定」", payload: "{}" }],
  props: z.object({
    title: z.string().optional(),
    /** 补充说明（小字，如「删除后不可恢复」） */
    description: z.string().optional(),
    okText: z.string().default("确定"),
    cancelText: z.string().default("取消"),
    /** 确认按钮是否红色（默认红色——用于删除这类危险动作） */
    danger: z.boolean().default(true),
    placement: z.enum(["top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"]).default("top"),
  }),
});

// ---------------------------------------------------------------- 下拉菜单

/** Dropdown（v2.7）：一个触发器 + 一组菜单项；选中抛 select（payload: {key}）。 */
export const dropdownContract = defineContract({
  name: "Dropdown",
  title: "下拉菜单",
  category: "action",
  description:
    "点触发器弹出菜单（行操作收纳、更多操作）。选中某项抛 select 事件（payload 含 key），由动作分发。不填子元素时用 label 生成一个按钮。",
  slots: [{ name: "default", description: "触发元素；不填时用 label 生成按钮" }],
  events: [{ name: "select", description: "选中菜单项", payload: "key: 菜单项的 key" }],
  props: z.object({
    label: z.string().default("更多操作"),
    items: z
      .array(
        z.object({
          key: z.string(),
          label: z.string(),
          danger: z.boolean().optional(),
          disabled: z.boolean().optional(),
        }),
      )
      .min(1),
    trigger: z.enum(["click", "hover"]).default("click"),
    placement: z.enum(["bottomLeft", "bottom", "bottomRight", "topLeft", "top", "topRight"]).default("bottomLeft"),
    buttonType: z.enum(["default", "primary", "text", "link"]).default("default"),
  }),
});

// ---------------------------------------------------------------- 可交互浮层

/**
 * Popover（v2.7）：比 Tooltip 更强的浮层——有标题、可放富内容、可交互（按钮/表单）。
 *
 * 与 Tooltip 的分工：Tooltip 是「看」的（纯文本、悬停即走）；Popover 是「用」的
 * （点击打开、可停留操作）。两者都放进 layout 族，和 Modal/Drawer 一起构成弹层光谱。
 */
export const popoverContract = defineContract({
  name: "Popover",
  title: "气泡卡片",
  category: "layout",
  description:
    "点触发器弹出可交互浮层：title + content 插槽（可放按钮/表单/列表）。适合筛选面板、快速设置、更多信息。纯展示不要用浮层请改 Tooltip。",
  slots: [
    { name: "default", description: "触发元素；不填时用 title 自身当触发器" },
    { name: "content", description: "浮层内容（可交互）" },
  ],
  props: z.object({
    title: z.string().optional(),
    placement: z.enum(["top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"]).default("bottom"),
    trigger: z.enum(["click", "hover", "focus"]).default("click"),
    maxWidth: z.number().int().min(160).max(800).default(360),
  }),
});

// ---------------------------------------------------------------- 状态与进度

/** Badge（v2.7）：状态点 / 计数徽标。 */
export const badgeContract = defineContract({
  name: "Badge",
  title: "徽标",
  category: "data",
  description:
    "状态点或数字徽标：count 显示计数（如「待处理 3」）；status 显示语义状态点（success/processing/error/warning/default）。",
  props: z.object({
    count: z.number().int().min(0).optional(),
    status: z.enum(["success", "processing", "default", "error", "warning"]).optional(),
    text: z.string().optional(),
    dot: z.boolean().default(false),
    overflowCount: z.number().int().min(1).max(999).default(99),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }),
});

/** Progress（v2.7）：进度条 / 进度环（仓位占用、完成度）。 */
export const progressContract = defineContract({
  name: "Progress",
  title: "进度",
  category: "data",
  description:
    "进度条或进度环：percent 0-100（常绑 $state，如仓位占用比）。超额/异常用 status=exception，成功用 success。",
  props: z.object({
    percent: z.number().min(0).max(100).default(0),
    type: z.enum(["line", "circle", "dashboard"]).default("line"),
    status: z.enum(["normal", "active", "success", "exception"]).optional(),
    strokeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    showInfo: z.boolean().default(true),
    size: z.number().int().min(60).max(240).optional(),
  }),
});

// ---------------------------------------------------------------- 空态与结果

/** Empty（v2.7）：空态占位（无数据 / 未选择）。 */
export const emptyContract = defineContract({
  name: "Empty",
  title: "空状态",
  category: "data",
  description: "空态占位：没数据、没选中时给一句说明，而不是一片空白。",
  props: z.object({
    description: z.string().default("暂无数据"),
    image: z.enum(["simple", "default"]).default("simple"),
  }),
});

/** Result（v2.7）：整块结果页（成功/失败/无权限/找不到）。 */
export const resultContract = defineContract({
  name: "Result",
  title: "结果页",
  category: "data",
  description: "整块结果反馈：成功页、失败页、403/404/500。给标题与说明即可，可再放一个操作按钮。",
  slots: [{ name: "default", description: "结果下方的补充内容（如返回按钮、错误详情）" }],
  props: z.object({
    status: z.enum(["success", "error", "info", "warning", "404", "403", "500"]).default("info"),
    title: z.string().default("结果"),
    subTitle: z.string().optional(),
  }),
});

/** Skeleton（v2.7）：加载骨架屏（有子元素时作为 loading 包裹层）。 */
export const skeletonContract = defineContract({
  name: "Skeleton",
  title: "骨架屏",
  category: "data",
  description:
    "加载占位：loading 为真时显示骨架（可带头像与多行），为假时显示子元素。常绑 $state 的 loading 标志。",
  slots: [{ name: "default", description: "加载完成后显示的内容" }],
  props: z.object({
    loading: z.unknown(),
    avatar: z.boolean().default(false),
    rows: z.number().int().min(1).max(12).default(3),
    active: z.boolean().default(true),
  }),
});

/** Divider（v2.7）：分隔线（可带文字）。 */
export const dividerContract = defineContract({
  name: "Divider",
  title: "分隔线",
  category: "layout",
  description: "分隔线：把页面的不同段落分开；可带中间文字。",
  props: z.object({
    text: z.string().optional(),
    orientation: z.enum(["left", "center", "right"]).default("center"),
    dashed: z.boolean().default(false),
    vertical: z.boolean().default(false),
  }),
});

// ---------------------------------------------------------------- 折叠与分段

/** Collapse（v2.7）：折叠面板（详情分组、高级设置）。 */
export const collapseContract = defineContract({
  name: "Collapse",
  title: "折叠面板",
  category: "layout",
  description:
    "折叠面板：把多组信息收起，只展开需要的。items 每项一个面板（label + text）；要放复杂内容用 default 插槽配合多个面板不现实，优先 text 或另起分区。",
  props: z.object({
    items: z
      .array(
        z.object({
          key: z.string(),
          label: z.string(),
          text: z.string().optional(),
        }),
      )
      .min(1),
    accordion: z.boolean().default(false),
    defaultActiveKey: z.array(z.string()).optional(),
    bordered: z.boolean().default(true),
  }),
});

/** Segmented（v2.7）：分段控制器（视图切换/时间范围）。 */
export const segmentedContract = defineContract({
  name: "Segmented",
  title: "分段切换",
  category: "action",
  description:
    "分段控制器：几个互斥选项平铺切换（视图、时间范围）。value 常绑 $state；切换抛 change（payload 含 value）。",
  props: z.object({
    options: z
      .array(z.object({ label: z.string(), value: z.string() }))
      .min(2),
    value: z.unknown(),
    block: z.boolean().default(false),
    size: z.enum(["small", "middle", "large"]).default("middle"),
  }),
  events: [{ name: "change", description: "切换选项", payload: "value: 选中项的值" }],
});

// ---------------------------------------------------------------- 图片

/** Image（v2.7）：图片展示 + 点击预览。 */
export const imageContract = defineContract({
  name: "Image",
  title: "图片",
  category: "data",
  description: "图片展示：src 可绑 $state；preview 开启点击放大；无 src 时显示占位说明而不是破图。",
  props: z.object({
    src: z.string().optional(),
    alt: z.string().optional(),
    width: z.number().int().min(16).max(2000).optional(),
    height: z.number().int().min(16).max(2000).optional(),
    preview: z.boolean().default(true),
    fallback: z.string().optional(),
  }),
});
