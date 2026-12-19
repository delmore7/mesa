/**
 * 布局物料的**契约**（纯数据，不依赖 React/antd）。
 *
 * 契约与实现分离的意义（对标 LowCodeEngine"物料只是对既有组件的描述"、json-render 的 catalog）：
 *  - 契约可在 **Node 里加载** → 校验器/CLI/CI/MCP 都能用它，不必跑浏览器
 *  - 实现只在浏览器里注册 → 换个渲染目标（React/Vue/出码）只需换实现
 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";

const gapProp = z.number().int().min(0).max(64).optional();

export const stackContract = defineContract({
  name: "Stack",
  title: "堆叠容器",
  category: "layout",
  description: "把子元素纵向或横向排列；最常用的容器。",
  slots: [{ name: "default", description: "子元素" }],
  props: z.object({
    direction: z.enum(["vertical", "horizontal"]).default("vertical"),
    gap: gapProp,
    wrap: z.boolean().optional(),
    align: z.enum(["start", "center", "end", "baseline"]).optional(),
    fullWidth: z.boolean().optional(),
  }),
});

export const rowContract = defineContract({
  name: "Row",
  title: "栅格行",
  category: "layout",
  description: "24 栅格布局的行；子元素通常是 Col。",
  slots: [{ name: "default", description: "列（建议用 Col）" }],
  props: z.object({
    gutter: z.number().int().min(0).max(64).default(16),
    align: z.enum(["top", "middle", "bottom"]).optional(),
    justify: z.enum(["start", "center", "end", "space-between"]).optional(),
  }),
});

export const colContract = defineContract({
  name: "Col",
  title: "栅格列",
  category: "layout",
  description: "24 栅格布局的列；span 控制宽度。",
  slots: [{ name: "default", description: "列内容" }],
  props: z.object({
    span: z.number().int().min(1).max(24).default(24),
    xs: z.number().int().min(1).max(24).optional(),
    md: z.number().int().min(1).max(24).optional(),
    lg: z.number().int().min(1).max(24).optional(),
    xl: z.number().int().min(1).max(24).optional(),
  }),
});

export const cardContract = defineContract({
  name: "Card",
  title: "卡片",
  category: "layout",
  description: "带标题的容器；常用于把页面分区。",
  slots: [
    { name: "default", description: "卡片内容" },
    { name: "extra", description: "右上角操作区" },
  ],
  props: z.object({
    title: z.string().optional(),
    size: z.enum(["default", "small"]).default("small"),
    bordered: z.boolean().default(true),
    bodyPadding: z.number().int().min(0).max(48).optional(),
    loading: z.boolean().optional(),
  }),
});

export const tabsContract = defineContract({
  name: "Tabs",
  title: "标签页",
  category: "layout",
  description: "按 items 声明的顺序，把子元素分别放进各标签页（子元素顺序需与 items 一致）。切换时抛 change，可配合 state.set 做筛选态切换。",
  slots: [{ name: "default", description: "标签页内容，顺序与 items 对应" }],
  events: [{ name: "change", description: "切换标签页", payload: "key: 当前标签页 key" }],
  props: z.object({
    items: z
      .array(
        z.object({
          key: z.string(),
          label: z.string(),
          /** 所需平台权限码（可选）：不满足时该标签隐藏 */
          requires: z.union([z.string(), z.array(z.string())]).optional(),
        }),
      )
      .min(1),
    defaultActiveKey: z.string().optional(),
  }),
});

export const textContract = defineContract({
  name: "Text",
  title: "文本",
  category: "layout",
  description: "一行文本；text 常与 $state / $template / $computed 搭配做摘要。",
  props: z.object({
    text: z.union([z.string(), z.number(), z.boolean()]).optional(),
    level: z.number().int().min(1).max(5).optional(),
    type: z.enum(["secondary", "success", "warning", "danger"]).optional(),
    strong: z.boolean().optional(),
    code: z.boolean().optional(),
    copyable: z.boolean().optional(),
    ellipsis: z.boolean().optional(),
  }),
});

/**
 * Section（v2）：页面的**可视分区**。
 *
 * 为什么需要它（见 docs/requirements/page-editor-v2.md §4）：
 * 裸 Stack/Row 只是一层容器，用户在编辑器里看不出"页面被分成了几块"。
 * Section 是一个带标题、带边框、可调宽度的块 —— 编辑器能把它渲染成"能往里扔组件的地方"。
 */
export const sectionContract = defineContract({
  name: "Section",
  title: "分区",
  category: "layout",
  description: "页面的一个可视区块（带标题与边框）。往里放组件，就是「这一块负责什么」。",
  slots: [{ name: "default", description: "分区内的组件" }],
  props: z.object({
    title: z.string().optional(),
    /** 24 栅格里的宽度；默认占满 */
    span: z.number().int().min(1).max(24).default(24),
    /** 描述/副标题 */
    description: z.string().optional(),
    /** 是否显示边框（默认显示，便于编辑器分辨分区） */
    bordered: z.boolean().default(true),
    /** 最小高度（px），便于空分区也能被点中 */
    minHeight: z.number().int().min(0).max(800).optional(),
  }),
});

// ---------------------------------------------------------------- v2.3：弹层物料

/** Modal（v2.3 / v2.6）：open 绑 $state；close 事件由动作把状态写回 false。 */
export const modalContract = defineContract({
  name: "Modal",
  title: "弹窗",
  category: "layout",
  description: "受控弹窗：open 常绑 $state；点遮罩/关闭按钮抛 close 事件（由动作把 open 写回 false）。",
  slots: [
    { name: "default", description: "弹窗内容" },
    { name: "footer", description: "底部操作区（v2.6）：放按钮等；不填时按 showFooter 生成内置确认按钮" },
  ],
  events: [
    { name: "close", description: "请求关闭弹窗", payload: "{}" },
    { name: "ok", description: "点击内置确认按钮", payload: "{}" },
  ],
  props: z.object({
    open: z.unknown(),
    title: z.string().optional(),
    width: z.number().int().min(240).max(1200).default(520),
    /** 是否显示内置确认按钮（默认只有关闭叉与遮罩）；footer 插槽优先 */
    showFooter: z.boolean().default(false),
    okText: z.string().default("确定"),
    cancelText: z.string().default("取消"),
    /** 异步确认 loading（绑 $state，如 /saving）：内置确认按钮进入 loading */
    confirmLoading: z.boolean().default(false),
    /** 脏数据离开确认（v2.12）：子 DataForm 有未提交修改时先确认再抛 close */
    dirtyGuard: z.boolean().default(false),
    dirtyMessage: z.string().default("有未保存的修改，确定要关闭吗？"),
    /** 关闭即卸载内容 */
    destroyOnHidden: z.boolean().default(false),
  }),
});

/**
 * Drawer（v2.3 / v2.6）：同 Modal 的抽屉形态。
 *
 * v2.6 补的是「详情抽屉」这套真实用法缺的词汇（点行「详情」→ 抽屉里看该行明细 + 关联数据）：
 *  - `extra` / `footer` 插槽：标题栏右侧操作（上一条/下一条、导出）与底部操作（保存/关闭）；
 *  - `placement`：右侧（默认）/左侧/顶部/底部；
 *  - `closable` / `maskClosable`：关闭叉与点遮罩关闭；
 *  - `destroyOnHidden`：关闭即卸载内容（避免抽屉里的大表格常驻内存）。
 */
export const drawerContract = defineContract({
  name: "Drawer",
  title: "侧边抽屉",
  category: "layout",
  description:
    "受控抽屉：open 常绑 $state；关闭时抛 close 事件（动作把 open 写回 false）。详情抽屉的标准形态：表格 rowAction 写「选中行 + 打开」，抽屉里放 Descriptions（record 绑选中行）或 DataTable。",
  slots: [
    { name: "default", description: "抽屉内容" },
    { name: "extra", description: "标题栏右侧操作区（如「上一条 / 下一条」「导出」）" },
    { name: "footer", description: "底部操作区（如「关闭」「保存」）" },
  ],
  events: [
    { name: "close", description: "请求关闭抽屉", payload: "{}" },
    { name: "ok", description: "点击内置确认按钮", payload: "{}" },
  ],
  props: z.object({
    open: z.unknown(),
    title: z.string().optional(),
    width: z.number().int().min(240).max(1200).default(480),
    placement: z.enum(["right", "left", "top", "bottom"]).default("right"),
    /** 是否显示右上角关闭叉 */
    closable: z.boolean().default(true),
    /** 点遮罩是否关闭（默认是；配置了 footer 操作时可关掉防止误触） */
    maskClosable: z.boolean().default(true),
    /** 关闭即卸载内容（大表格/图表抽屉建议开） */
    destroyOnHidden: z.boolean().default(false),
    /** 显示内置底部确认/取消（footer 插槽优先） */
    showFooter: z.boolean().default(false),
    okText: z.string().default("确定"),
    cancelText: z.string().default("取消"),
    /** 异步确认 loading（绑 $state，如 /saving） */
    confirmLoading: z.boolean().default(false),
    /** 脏数据离开确认（v2.12） */
    dirtyGuard: z.boolean().default(false),
    dirtyMessage: z.string().default("有未保存的修改，确定要关闭吗？"),
  }),
});

// ---------------------------------------------------------------- v2.4：纯展示流作物料（materials.md §1）

/** Timeline（v2.4）：操作记录 / 审批轨迹等时间线；items 可绑 $state。 */
export const timelineContract = defineContract({
  name: "Timeline",
  title: "时间线",
  category: "layout",
  description: "按 items 声明的时间线（操作记录、审批轨迹）。items 常绑定 $state（动作把记录数组写进来）。",
  props: z.object({
    items: z
      .array(
        z.object({
          title: z.string(),
          description: z.string().optional(),
          /** 节点颜色：antd 语义色或任意色值 */
          color: z.string().optional(),
        }),
      )
      .default([]),
    reverse: z.boolean().default(false),
  }),
});

/** Steps（v2.4）：流程步骤条；current 指示进行到第几步（0 起）。 */
export const stepsContract = defineContract({
  name: "Steps",
  title: "步骤条",
  category: "layout",
  description: "按 items 声明的步骤条；current 指示当前进行到第几步（0 起，常绑 $state）。",
  props: z.object({
    items: z
      .array(
        z.object({
          title: z.string(),
          description: z.string().optional(),
          /** 覆盖该步状态（缺省按 current 推导）：wait/process/finish/error */
          status: z.enum(["wait", "process", "finish", "error"]).optional(),
        }),
      )
      .min(1),
    current: z.number().int().min(0).default(0),
    size: z.enum(["default", "small"]).default("default"),
  }),
});

// ---------------------------------------------------------------- v2.6：悬浮提示（2026-10-31）

/**
 * Tooltip（v2.6）：把子元素包一层悬浮提示。
 *
 * 为什么补它：平台此前只有「DataTable 的 json 列内置 Tooltip」这一条悬浮路径
 * （见 materials/data.tsx 的列渲染），应用项目要做悬浮窗口/长文按压提示时没有物料可用，
 * 只能把完整内容塞进表格列或另起一页。Tooltip 把它变成普通容器物料：
 * 子元素（文本/图标/表格/卡片）当触发器，`title` 显示悬浮内容（可绑 $state / $template）。
 *
 * 纪律：纯展示物料，不取数、不发请求；`title` 由 spec 表达式求值后传入。
 */
export const tooltipContract = defineContract({
  name: "Tooltip",
  title: "悬浮提示",
  category: "layout",
  description:
    "把子元素包一层悬浮提示：悬停（或点击/聚焦）时在浮层里显示 title。适合把长文本、计算过程、口径说明收进悬浮层；title 可绑 $state / $template 做动态内容。需要富内容（列表/卡片）时用 content 插槽。",
  slots: [
    { name: "default", description: "触发悬浮的元素（文本、图标、卡片等）；不填时用 title 自身当触发器" },
    { name: "content", description: "浮层内容（可选，优先级高于 title）：可放卡片/列表等富内容，浮层里按普通元素渲染" },
  ],
  props: z.object({
    /** 浮层内容（已求值的字符串；支持 $state / $template / $computed） */
    title: z.string().optional(),
    placement: z
      .enum(["top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"])
      .default("top"),
    trigger: z.enum(["hover", "click", "focus"]).default("hover"),
    /** 浮层最大宽度（px）：长文本自动换行，默认 360 */
    maxWidth: z.number().int().min(120).max(800).default(360),
    arrow: z.boolean().default(true),
    /** 浮层背景色（#rrggbb）；缺省用 antd 深色浮层 */
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }),
});
