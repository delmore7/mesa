/**
 * v2.8 数据流与录入物料补全（全量补齐第二批）：
 * 筛选条 / 批量操作条 / 权限守卫 / 分页 / 导出 / 导入 / 可编辑表格 /
 * 趋势指标 / Markdown / 上传 / 树选择 / 日期范围。
 *
 * 边界：
 *  - 导出/导入都在**浏览器内**完成（Blob 下载 / FileReader 解析），不发任何请求；
 *  - 上传只做「选文件 + 抛元数据」，真正的写入必须走服务端命令管道（铁律 2）。
 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";

// ---------------------------------------------------------------- 筛选条

/**
 * FilterBar（v2.8）：列表页的条件区。
 *
 * 为什么不让它自己取数：筛选值是运行态，取数仍由 spec 的 `resource.list` 完成——
 * FilterBar 只把值抛出去（query），spec 把每个字段 `state.set` 到 `/filters/<name>`，
 * 列表的 `filter` 再绑 `$state`。这样数据流仍是静态可推理的（铁律 4）。
 */
export const filterBarContract = defineContract({
  name: "FilterBar",
  title: "筛选条",
  category: "form",
  description:
    "列表页条件区：字段 + 查询/重置。点查询抛 query（payload: values），spec 把值写进状态、列表 filter 再绑状态。",
  events: [
    { name: "query", description: "点击查询", payload: "values: 字段名 → 值" },
    { name: "reset", description: "点击重置", payload: "{}" },
  ],
  props: z.object({
    fields: z
      .array(
        z.object({
          name: z.string(),
          label: z.string().optional(),
          type: z.enum(["text", "select", "date"]).default("text"),
          placeholder: z.string().optional(),
          options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
        }),
      )
      .min(1),
    submitText: z.string().default("查询"),
    resetText: z.string().default("重置"),
    inline: z.boolean().default(true),
  }),
});

// ---------------------------------------------------------------- 批量操作条

export const bulkBarContract = defineContract({
  name: "BulkBar",
  title: "批量操作条",
  category: "action",
  description:
    "选中行后的批量操作条：count 常绑表格 selectionChange 写下的数量，actions 声明按钮；点按钮抛 action（payload: key）。",
  events: [{ name: "action", description: "点击批量操作", payload: "key: 操作标识" }],
  props: z.object({
    count: z.number().int().min(0).default(0),
    actions: z.array(z.object({ key: z.string(), label: z.string(), danger: z.boolean().optional() })).min(1),
    /** 未选中时的提示文案 */
    emptyText: z.string().default("未选择任何行"),
  }),
});

// ---------------------------------------------------------------- 权限守卫

/**
 * Can（v2.8）：按权限码决定是否渲染子元素。
 *
 * 判定走 `rbacStore.can(obj, act)`（UX 级；服务端仍是权威）。`perm` 形如 "orders:read"
 * 或 "*:*"；`fallback` 插槽在无权限时显示（不填 = 隐藏）。
 */
export const canContract = defineContract({
  name: "Can",
  title: "权限守卫",
  category: "business",
  description:
    "按权限码显示/隐藏内容：perm 形如 \"orders:read\"（也支持 \"*:*\"）。无权限时显示 fallback 插槽（不填就隐藏）。只影响前端 UX，服务端仍是权威。",
  slots: [
    { name: "default", description: "有权限时显示的内容" },
    { name: "fallback", description: "无权限时显示的内容（可选）" },
  ],
  props: z.object({
    perm: z.string().default("*:*"),
    /** 无权限时是否直接隐藏（false = 显示 fallback） */
    hide: z.boolean().default(true),
  }),
});

// ---------------------------------------------------------------- 分页

export const paginationContract = defineContract({
  name: "Pagination",
  title: "分页",
  category: "action",
  description: "独立分页控件：current/pageSize 常绑 $state，total 绑查询结果的 total；翻页抛 change（payload: {current,pageSize}）。total 为 null（或缺失）= 服务端没给出总数，控件显示「共 ? 条」并退化为上一页/下一页。",
  events: [{ name: "change", description: "翻页", payload: "current / pageSize" }],
  props: z.object({
    current: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(500).default(20),
    total: z.number().int().min(0).nullish(),
    showSizeChanger: z.boolean().default(false),
    simple: z.boolean().default(false),
  }),
});

// ---------------------------------------------------------------- 导出与导入

/** ExportButton（v2.8）：把 rows 导出成 CSV（浏览器内生成，零网络）。 */
export const exportButtonContract = defineContract({
  name: "ExportButton",
  title: "导出 CSV",
  category: "action",
  description:
    "把 rows（常绑列表状态）导出为 CSV 文件：浏览器本地生成并下载，不发任何请求。columns 不填则取首行键名。",
  props: z.object({
    rows: z.array(z.record(z.string(), z.unknown())).default([]),
    columns: z.array(z.string()).optional(),
    filename: z.string().default("export.csv"),
    label: z.string().default("导出"),
    size: z.enum(["small", "middle", "large"]).default("middle"),
  }),
});

/**
 * AttachmentButton（2026-11-16）：按附件 id 下载文件（带 access token 取 blob 再触发保存）。
 *
 * 为什么必须是个物料而不是 <a href>：下载端点只认 `Authorization: Bearer`，
 * 裸链接带不上头。命令产出附件的典型链路是「命令 invoke → data.printed[0].attachmentId
 * → 绑到本按钮的 attachmentId」，所以它天然接在命令结果后面。
 */
export const attachmentButtonContract = defineContract({
  name: "AttachmentButton",
  title: "下载附件",
  category: "action",
  description:
    "按附件 id 下载（带 token 取 blob 后触发保存）。id 常来自命令结果 data.printed[0].attachmentId；没 id 时按钮禁用。",
  props: z.object({
    /** 附件 id（常绑 $state，如 /printResult/data/printed/0/attachmentId） */
    attachmentId: z.string().default(""),
    label: z.string().default("下载附件"),
    /** 覆盖下载文件名（缺省用服务端返回的 filename） */
    filename: z.string().optional(),
    type: z.enum(["default", "primary", "dashed", "link", "text"]).default("default"),
    size: z.enum(["small", "middle", "large"]).default("middle"),
    block: z.boolean().default(false),
  }),
});

/**
 * AttachmentPreview（2026-11-17）：按附件 id 内嵌预览（打印弹窗的「预览」面）。
 *
 * 和 AttachmentButton 一样的取数路径（带 token fetch → blob），但产物是 objectURL
 * 塞进 iframe 内联渲染，而不是触发保存。安全边界与服务端 inline 白名单同源：
 * 只内联 pdf / 图片（html/svg/xml 服务端已强制降级 octet-stream，这里对齐收紧）。
 * 空 attachmentId 渲染空态——打印命令还没跑过时，弹窗里先有「尚未生成」。
 */
export const attachmentPreviewContract = defineContract({
  name: "AttachmentPreview",
  title: "附件预览",
  category: "action",
  description:
    "按附件 id 内嵌预览（带 token 取 blob → iframe）。id 常来自命令结果 data.printed[0].attachmentId；空 id 显示空态；只内联 pdf/图片，其余类型显示不支持。",
  events: [{ name: "error", description: "取附件失败（网络/权限/不存在）", payload: "code: HTTP_xxx | SERVER_NOT_CONFIGURED, message" }],
  props: z.object({
    /** 附件 id（常绑 $state，如 /printResult/data/printed/0/attachmentId） */
    attachmentId: z.string().default(""),
    /** 预览区高度（px） */
    height: z.number().int().min(120).max(2000).default(480),
    /** 空 id 时的空态文案 */
    emptyText: z.string().default("尚未生成"),
  }),
});

/** ImportButton（v2.8）：读取本地 CSV 并抛 rows（零网络；写入由 spec 决定）。 */
export const importButtonContract = defineContract({
  name: "ImportButton",
  title: "导入 CSV",
  category: "action",
  description:
    "选本地 CSV 文件 → 解析成对象数组并抛 import（payload: rows）。只读本地文件、零网络；写入由 spec 的受控动作决定。",
  events: [{ name: "import", description: "解析完成", payload: "rows: 行对象数组" }],
  props: z.object({
    label: z.string().default("导入"),
    accept: z.string().default(".csv,text/csv"),
    size: z.enum(["small", "middle", "large"]).default("middle"),
    /** 列映射（P2 v1）：CSV 表头 → 模型字段；required 在浏览器内先预检 */
    mapping: z.object({
      columns: z.record(z.string(), z.string()),
      required: z.array(z.string()).optional(),
      ignoreUnknown: z.boolean().default(false),
    }).optional(),
  }),
});

// ---------------------------------------------------------------- 可编辑表格

/**
 * 可编辑表格的列（workflow-binding.md §3 活 2）。
 *
 * 两种写法：**字符串**（只有列名，v2.8 的老形状，一字不改仍然通过）或**带元数据的对象**。
 * 为什么要元数据：外部引擎的 rules 可以按 `<table>.<column>` 定位到某个单元格
 * （`effect: readonly/required`），没有列的声明就没有可挂的目标；而且「这一格该渲染成
 * 数字框还是下拉」不能靠猜值猜出来——猜错就把文本写进了 numeric 列。
 *
 * 边界：`required` 是**保存时的预检**（按行判，缺了就不让抛 save），服务端的 NOT NULL /
 * CHECK 仍是唯一裁判；`readonly` 只挡前端编辑，写入命令里改不改这一列由命令决定。
 */
export const editableColumnSchema = z.union([
  z.string().min(1),
  z
    .object({
      /** 字段名（= 行对象里的键） */
      name: z.string().min(1),
      /** 表头文案（缺省用 name） */
      title: z.string().optional(),
      /** 单元格控件：text/number/select/date/switch（缺省 text） */
      type: z.enum(["text", "number", "select", "date", "switch"]).default("text"),
      /** select 的选项（type=select 时必填，校验期由 refine 判） */
      options: z.array(z.object({ label: z.string(), value: z.union([z.string(), z.number()]) })).optional(),
      /** 保存时预检：这一格不能为空 */
      required: z.boolean().default(false),
      /** 这一格不给编辑（外部系统回填、计算列） */
      readonly: z.boolean().default(false),
      width: z.number().int().min(40).max(800).optional(),
      align: z.enum(["left", "center", "right"]).optional(),
      /** number：小数位（只影响显示，写入的值不做截断） */
      precision: z.number().int().min(0).max(6).optional(),
      /** number：后缀单位（亿元、% 之类，不进值） */
      unit: z.string().max(12).optional(),
    })
    .strict()
    .refine((column) => column.type !== "select" || (column.options !== undefined && column.options.length > 0), {
      message: "type=select 的列必须给 options（没有选项就没有可渲染的控件）",
    }),
]);

export type EditableColumn = z.infer<typeof editableColumnSchema>;

export const editableTableContract = defineContract({
  name: "EditableTable",
  title: "可编辑表格",
  category: "data",
  description:
    `行内编辑表格：双击单元格改值，行尾「保存/删除」抛 save / delete（payload: {row,index}）。
    columns 可以只写列名（字符串），也可以写 {name,title,type,required,readonly,options} 带元数据——
    元数据决定这一格渲染成什么控件、保存时是否必须填，也是外部规则按 <table>.<column> 定位的落点。
    物料只维护草稿，持久化由 spec 的 resource.update / delete 动作完成（受写门禁约束）。`,
  events: [
    { name: "save", description: "保存某行", payload: "row, index" },
    { name: "delete", description: "删除某行", payload: "row, index" },
  ],
  props: z.object({
    rows: z.array(z.record(z.string(), z.unknown())).default([]),
    columns: z
      .array(editableColumnSchema)
      .min(1)
      // 列名重复 = 两列写同一个键（草稿合并后互相覆盖），校验期就拒，不留到运行期才发现
      .refine((columns) => {
        const names = columns.map((column) => (typeof column === "string" ? column : column.name));
        return new Set(names).size === names.length;
      }, { message: "columns 里有重名列（两列写同一个键，草稿会互相覆盖）" }),
    pageSize: z.number().int().min(1).max(200).default(20),
    emptyText: z.string().default("暂无数据"),
  }),
});

// ---------------------------------------------------------------- 趋势指标

export const trendStatContract = defineContract({
  name: "TrendStat",
  title: "趋势指标",
  category: "data",
  description:
    `带环比/同比的指标卡：value 主值，delta 变化量（正负决定涨跌色），deltaLabel 说明（如「较上周」）。
    inverse=true 时「降」为好（成本、耗时这类指标）。`,
  props: z.object({
    title: z.string(),
    value: z.union([z.number(), z.string()]).default(0),
    delta: z.number().optional(),
    deltaLabel: z.string().default("较上期"),
    suffix: z.string().optional(),
    precision: z.number().int().min(0).max(6).default(2),
    inverse: z.boolean().default(false),
  }),
});

// ---------------------------------------------------------------- Markdown

export const markdownContract = defineContract({
  name: "Markdown",
  title: "Markdown",
  category: "data",
  description:
    `渲染 Markdown 文本（标题/粗体/行内代码/代码块/列表/链接/引用）。value 常绑 $state；
    只渲染受支持语法，**不执行 HTML**（XSS 面收口）。`,
  props: z.object({
    value: z.string().default(""),
    maxHeight: z.number().int().min(80).max(2000).optional(),
  }),
});

// ---------------------------------------------------------------- 上传

export const uploadContract = defineContract({
  name: "Upload",
  title: "上传文件",
  category: "form",
  description:
    `选择文件并抛出元数据（payload: files: [{name,size,type}]）。
    mode:"metadata"（缺省）只读文件信息、**不发任何网络请求**（铁律 2）；
    mode:"server" 走服务端附件通道（POST /api/attachments，modu 自有存储，
    受权限码 + 大小上限 + 审计约束，铁律 2 v2.11 ②），
    成功抛 change（files: [{id,filename,mime,size,name,type}]）、失败抛 error。`,
  events: [
    { name: "change", description: "文件就绪后", payload: "files: [{name,size,type}]；server 模式另含 id/filename/mime" },
    { name: "error", description: "server 模式上传失败时", payload: "error: {code,message}" },
  ],
  props: z.object({
    label: z.string().default("选择文件"),
    accept: z.string().optional(),
    multiple: z.boolean().default(false),
    maxCount: z.number().int().min(1).max(20).default(1),
    dragger: z.boolean().default(false),
    /** metadata = 只取元数据（缺省，行为不变）；server = 经服务端附件通道受控上传 */
    mode: z.enum(["metadata", "server"]).default("metadata"),
    /**
     * 拖拽区下方的提示语，覆盖缺省那句。
     *
     * 缺省文案刻意**不带实现细节**（权限码 / 审计 / 端点路径）：那是实施与运维关心的，
     * 出现在业务表单里只会让用户困惑「我要不要管这个」。确需在某个页面说明时用本字段。
     */
    hint: z.string().optional(),
  }),
});

// ---------------------------------------------------------------- 树选择

export const treeSelectContract = defineContract({
  name: "TreeSelect",
  title: "树选择",
  category: "form",
  description:
    `从 rows 构建树并选择：rows 是扁平记录，idField/parentField 建层级（如组织、分类）。
    选中抛 change（payload: value）。`,
  events: [{ name: "change", description: "选择节点", payload: "value: 节点 id" }],
  props: z.object({
    rows: z.array(z.record(z.string(), z.unknown())).default([]),
    idField: z.string().default("id"),
    parentField: z.string().default("parentId"),
    labelField: z.string().default("name"),
    value: z.unknown().optional(),
    placeholder: z.string().default("请选择"),
    allowClear: z.boolean().default(true),
    showSearch: z.boolean().default(true),
  }),
});

// ---------------------------------------------------------------- 穿梭框

export const transferContract = defineContract({
  name: "Transfer",
  title: "穿梭框",
  category: "form",
  description:
    `左右穿梭选择（权限授予、参与人挑选）：items 是候选项，value 是已选 key 数组（常绑 $state）；
    移动后抛 change（payload: value）。`,
  events: [{ name: "change", description: "已选项变化", payload: "value: 已选 key 数组" }],
  props: z.object({
    items: z
      .array(z.object({ key: z.string(), title: z.string(), disabled: z.boolean().optional() }))
      .min(1),
    value: z.unknown().optional(),
    titles: z.tuple([z.string(), z.string()]).optional(),
    showSearch: z.boolean().default(true),
  }),
});

// ---------------------------------------------------------------- 日期范围

export const dateRangePickerContract = defineContract({
  name: "DateRangePicker",
  title: "日期范围",
  category: "form",
  description:
    "起止日期选择：value 形如 [\"2026-10-01\",\"2026-10-31\"]（常绑 $state）；选择后抛 change（payload: value）。",
  events: [{ name: "change", description: "选择范围", payload: "value: [start, end]" }],
  props: z.object({
    value: z.unknown().optional(),
    placeholder: z.tuple([z.string(), z.string()]).optional(),
    allowClear: z.boolean().default(true),
    showTime: z.boolean().default(false),
  }),
});
