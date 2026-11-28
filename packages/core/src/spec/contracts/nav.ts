/**
 * v2.8 导航与布局物料补全（全量补齐第二批）：页头 / 面包屑 / 菜单 / 分栏 / 图钉 /
 * 悬浮按钮 / 轮播 / 水印 / 头像 / 二维码 / 日历。
 *
 * 与 v2.7（feedback.ts）的分工：这里全是「页面骨架与导航」，不承载业务数据流。
 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";

// ---------------------------------------------------------------- 页头

/** PageHeader（v2.8）：详情/编辑页的标准头部（返回 + 标题 + 右侧操作）。 */
export const pageHeaderContract = defineContract({
  name: "PageHeader",
  title: "页头",
  category: "layout",
  description:
    "页面头部：返回按钮 + 标题 + 副标题 + 右侧操作区（extra 插槽）。详情页、编辑页的标配；点返回抛 back 事件。",
  slots: [
    { name: "extra", description: "右侧操作区（按钮组）" },
    { name: "default", description: "标题下方的补充说明/标签" },
  ],
  events: [{ name: "back", description: "点击返回", payload: "{}" }],
  props: z.object({
    title: z.string().default("标题"),
    subTitle: z.string().optional(),
    back: z.boolean().default(true),
    backText: z.string().default("返回"),
    /** 标题下方的分隔线 */
    divider: z.boolean().default(true),
  }),
});

// ---------------------------------------------------------------- 面包屑

export const breadcrumbContract = defineContract({
  name: "Breadcrumb",
  title: "面包屑",
  category: "layout",
  description: "层级导航：items 声明路径（最后一项是当前页）。点非当前项抛 navigate（payload 含 to）。",
  events: [{ name: "navigate", description: "点击面包屑节点", payload: "to: 该节点的 href" }],
  props: z.object({
    items: z
      .array(
        z.object({
          title: z.string(),
          /** 目标路由（如 #/pages/trend-holdings）；当前页留空 */
          href: z.string().optional(),
        }),
      )
      .min(1),
    separator: z.string().default("/"),
  }),
});

// ---------------------------------------------------------------- 菜单

export const menuContract = defineContract({
  name: "Menu",
  title: "菜单",
  category: "layout",
  description: "页内菜单/横向导航：items 声明项，点选抛 select（payload 含 key）。侧栏全局导航由项目 menus.json 负责，这里是页内切换。",
  events: [{ name: "select", description: "选中菜单项", payload: "key: 菜单项 key" }],
  props: z.object({
    items: z
      .array(z.object({ key: z.string(), label: z.string(), disabled: z.boolean().optional() }))
      .min(1),
    mode: z.enum(["horizontal", "inline"]).default("horizontal"),
    /** 当前选中项（常绑 $state） */
    selectedKey: z.unknown().optional(),
    theme: z.enum(["light", "dark"]).default("light"),
  }),
});

// ---------------------------------------------------------------- 分栏与图钉

/** Splitter（v2.8）：左右（或上下）两栏，可拖动分隔条。 */
export const splitterContract = defineContract({
  name: "Splitter",
  title: "分栏",
  category: "layout",
  description: "两栏可拖拽分栏：left/right 两个插槽，默认 50/50。适合「列表 + 详情」并排且宽度可调。",
  slots: [
    { name: "left", description: "左（上）栏内容" },
    { name: "right", description: "右（下）栏内容" },
  ],
  props: z.object({
    vertical: z.boolean().default(false),
    /** 两栏初始比例（百分数，和不必为 100） */
    leftSize: z.number().min(10).max(90).default(50),
  }),
});

/** Affix（v2.8）：滚动到一定位置后把内容钉住（筛选条、操作条常用）。 */
export const affixContract = defineContract({
  name: "Affix",
  title: "图钉",
  category: "layout",
  description: "滚动到距顶部 offsetTop 时把内容钉住（筛选条、批量操作条常用）。",
  slots: [{ name: "default", description: "要钉住的内容" }],
  props: z.object({
    offsetTop: z.number().int().min(0).max(400).default(0),
  }),
});

// ---------------------------------------------------------------- 悬浮按钮

export const floatButtonContract = defineContract({
  name: "FloatButton",
  title: "悬浮按钮",
  category: "action",
  description: "右下角悬浮按钮（回到顶部、新建、帮助）。type=backTop 时内置回顶行为；其余抛 click。",
  events: [{ name: "click", description: "点击悬浮按钮", payload: "{}" }],
  props: z.object({
    type: z.enum(["default", "primary", "backTop"]).default("default"),
    label: z.string().optional(),
    tooltip: z.string().optional(),
  }),
});

// ---------------------------------------------------------------- 轮播

export const carouselContract = defineContract({
  name: "Carousel",
  title: "轮播",
  category: "layout",
  description: "图片轮播（公告图、引导图）：images 声明地址与替代文本。",
  props: z.object({
    images: z
      .array(z.object({ src: z.string(), alt: z.string().optional() }))
      .min(1),
    autoplay: z.boolean().default(true),
    interval: z.number().int().min(1000).max(20000).default(4000),
    height: z.number().int().min(80).max(800).default(240),
  }),
});

// ---------------------------------------------------------------- 水印

export const watermarkContract = defineContract({
  name: "Watermark",
  title: "水印",
  category: "layout",
  description: "给内容铺水印（内部系统防截图外传）：text 声明水印文字。",
  slots: [{ name: "default", description: "被水印覆盖的内容" }],
  props: z.object({
    text: z.string().default("内部资料"),
    opacity: z.number().min(0.02).max(1).default(0.12),
    fontSize: z.number().int().min(10).max(48).default(16),
    rotate: z.number().int().min(-90).max(90).default(-22),
  }),
});

// ---------------------------------------------------------------- 头像与二维码

export const avatarContract = defineContract({
  name: "Avatar",
  title: "头像",
  category: "data",
  description: "头像：src 有图显示图，否则用 text 的文字当头像（如姓名首字）。",
  props: z.object({
    src: z.string().optional(),
    text: z.string().optional(),
    size: z.number().int().min(16).max(160).default(40),
    shape: z.enum(["circle", "square"]).default("circle"),
  }),
});

export const qrCodeContract = defineContract({
  name: "QRCode",
  title: "二维码",
  category: "data",
  description: "二维码：value 是要编码的内容（链接/编号），常绑 $state。",
  props: z.object({
    value: z.union([z.string(), z.number()]).default("https://modu.local"),
    size: z.number().int().min(64).max(400).default(160),
    bordered: z.boolean().default(true),
  }),
});

// ---------------------------------------------------------------- 锚点

/**
 * Anchor（v2.8）：页内锚点导航。
 *
 * 渲染器给每个元素挂了 `data-spec-id`（renderer.tsx），所以锚点直接用元素 id 滚动，
 * 不需要用户自己写 DOM id——spec 里只出现元素 id，仍是可校验的配置。
 */
export const anchorContract = defineContract({
  name: "Anchor",
  title: "锚点",
  category: "layout",
  description: "页内锚点导航：items 指向页面里的元素 id（渲染器已挂 data-spec-id），点击滚动到该元素。",
  props: z.object({
    items: z
      .array(z.object({ elementId: z.string(), label: z.string() }))
      .min(1),
    direction: z.enum(["vertical", "horizontal"]).default("vertical"),
    /** 滚动偏移（px），避开吸顶条 */
    offsetTop: z.number().int().min(0).max(400).default(0),
  }),
});

// ---------------------------------------------------------------- 日历

export const calendarContract = defineContract({
  name: "Calendar",
  title: "日历",
  category: "data",
  description: "日历：展示月份网格，点某天抛 select（payload: date，YYYY-MM-DD）。排班/日程场景用。",
  events: [{ name: "select", description: "选中某天", payload: "date: YYYY-MM-DD" }],
  props: z.object({
    /** 当前日期（YYYY-MM-DD；空 = 今天） */
    value: z.string().optional(),
    fullscreen: z.boolean().default(false),
  }),
});

/** Tree（P2）：扁平行 → 层级树；点节点抛 select。 */
export const treeContract = defineContract({
  name: "Tree",
  title: "树",
  category: "data",
  description: "把扁平行按 parentId 组建成层级树；点节点抛 select（payload: id, node）。",
  events: [{ name: "select", description: "选中节点", payload: "id: 节点 id, node: 原始行" }],
  props: z.object({
    rows: z.array(z.record(z.string(), z.unknown())).default([]),
    idField: z.string().default("id"),
    parentIdField: z.string().default("parent_id"),
    labelField: z.string().default("name"),
    emptyText: z.string().default("暂无数据"),
    showLine: z.boolean().default(true),
    expandAll: z.boolean().default(true),
  }),
});
