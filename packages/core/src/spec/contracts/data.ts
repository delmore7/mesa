/** 数据物料的契约（纯数据）。数据一律由 spec 的 action 传入，物料不取数。 */
import { z } from "zod";

import { evalMbelSync, isKernelReady } from "../../mbel/bridge.ts";
import { defineContract } from "../catalog.ts";
import { truthy } from "../expr.ts";

const rowSchema = z.record(z.string(), z.unknown());

/**
 * 列渲染词汇（v2.4，materials.md §1）：**封闭枚举，不是模板表达式**。
 *
 * 为什么不做自由模板：spec 必须机器可校验（铁律 4）；个性化格式长在 render 词汇与
 * ValueCell 里，不往 spec 里塞代码。`auto`（缺省）= 落回 ValueCell 按资源元数据隐式格式化。
 */
export const columnStyleSchema = z.object({
  /** 覆盖表头文案 */
  title: z.string().optional(),
  /** 列宽（px） */
  width: z.number().int().min(40).max(1200).optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  /**
   * 渲染方式：缺省 auto = ValueCell 按列元数据隐式格式化；avatar = 首字色块 + 文本；
   * tags = 数组值多标签；date = 只显示 YYYY-MM-DD（date 列从库里回来是零点时间戳，
   * 直接渲染会多出「08:00:00」这种并不存在的精度）。
   */
  render: z.enum(["auto", "tag", "tags", "avatar", "link", "number", "currency", "progress", "datetime", "date"]).optional(),
  /** number：小数位（0-6） */
  precision: z.number().int().min(0).max(6).optional(),
  /** number：后缀单位（如 万元、%） */
  unit: z.string().optional(),
  /** currency：ISO 4217 三位码（缺省 CNY） */
  currency: z.string().length(3).optional(),
  /** link：跳转地址取该字段的值（缺省用本格值） */
  hrefField: z.string().optional(),
  /**
   * tag / tags / avatar 的取值→颜色静态映射（antd 预设名如 success / warning / error，
   * 或 #RRGGBB）。不给时用默认色板。仍是数据不是代码，spec 可校验（铁律 4）。
   */
  colorMap: z.record(z.string(), z.string()).optional(),
  /**
   * 取值→显示文案的静态映射（如 normal → 正常）：库里存英文枚举、界面上要中文时用它。
   * 只改显示不改数据，仍是可校验配置；未命中的值原样显示。
   */
  valueMap: z.record(z.string(), z.string()).optional(),
  /** 单元格副文本：取同一行该字段的值，渲染在主值下方（如「过期 26 天」） */
  subField: z.string().optional(),
  /** 空值占位文案（如「长期」）；不写则沿用「—」 */
  emptyText: z.string().optional(),
  /** 自定义单元格插槽名（v2.12）：对应元素 slots 里的同名插槽，插槽内可用 { "$row": true } 读当前行 */
  slot: z.string().optional(),
  /** 悬浮提示取同一行该字段的值 */
  tooltipField: z.string().optional(),
  /** 悬浮提示固定文案 */
  tooltip: z.string().optional(),
  /** 固定列（v2.13）：left/right 横向滚动时贴边固定（表头与数据单元格同步 sticky） */
  fixed: z.enum(["left", "right"]).optional(),
  /** 超长文本省略（配合列宽；fixed 列建议开启） */
  ellipsis: z.boolean().optional(),
}).strict();

export const dataTableContract = defineContract({
  name: "DataTable",
  title: "数据表格",
  category: "data",
  dynamicSlots: true,
  description:
    "展示一组记录。rows 通常来自 $state（由 resource.list 写入）。传 resource 可复用元数据做类型化渲染与中文表头。点行抛 rowClick；rowActions 声明行操作按钮（v2.4），点击抛 rowAction。total 绑定 resource.list 的 totalInto（v2.11 G3）：总数大于已显示行数时表格底部出现「按当前页」字样——截断结果不允许当全量呈现。",
  events: [
    { name: "rowClick", description: "点击某一行", payload: "row: 该行完整数据, rowIndex: 行下标（0 起）" },
    { name: "rowAction", description: "点击某个行操作按钮", payload: "row: 该行完整数据, key: 行操作标识, rowIndex: 行下标（0 起）" },
    { name: "selectionChange", description: "勾选行变化（selectable=true 时）", payload: "keys: 选中行 key 数组, rows: 选中行数据" },
    { name: "sortChange", description: "表头排序变化（v2.13）：可写回状态并联动 resource.list.sort / pref.save", payload: "sort: 当前主排序 {field,order} 或 null, sorters: 排序数组" },
  ],
  props: z.object({
    rows: z.array(rowSchema).default([]),
    columns: z.array(z.string()).optional(),
    /** 每列的显式渲染词汇（键 = 列名）；未声明的列落回 ValueCell 隐式格式化 */
    columnStyle: z.record(z.string(), columnStyleSchema).optional(),
    /** 行操作按钮（渲染在行尾）；点击抛 rowAction；danger 走红色危险态 */
    rowActions: z
      .array(
        z.object({
          key: z.string(),
          label: z.string(),
          danger: z.boolean().optional(),
          /** MBEL（env {row}）为真才渲染该按钮（approval G12；缺省恒显） */
          when: z.string().optional(),
          /** 图标名（antd 图标，如 EyeOutlined / EditOutlined / DeleteOutlined） */
          icon: z.string().optional(),
          /** MBEL（env {row}）为真时置灰 */
          disabledWhen: z.string().optional(),
          /** 置灰原因（tooltip 显示） */
          disabledReason: z.string().optional(),
          /** 所需平台权限码（单个或数组）；无权限时隐藏（hideWhenDenied=false 则置灰） */
          requires: z.union([z.string(), z.array(z.string())]).optional(),
          hideWhenDenied: z.boolean().optional(),
          /** inline=直接显示；more=收进「更多」下拉 */
          group: z.enum(["inline", "more"]).optional(),
        }),
      )
      .optional(),
    resource: z.string().optional(),
    pageSize: z.number().int().min(1).max(500).optional(),
    /**
     * 过滤结果的总行数（通常 $state 绑定 resource.list 的 totalInto）。
     * 已知且 > rows 长度 → 底部「按当前页」脚注（截断可见性，任务 G 主张 3）；
     * 未知（null/缺省）且行数顶满 pageSize → 同样出脚注（总数未知 ≠ 全量）。
     */
    total: z.number().int().min(0).nullable().optional(),
    loading: z.boolean().optional(),
    size: z.enum(["small", "middle"]).default("small"),
    emptyText: z.string().optional(),
    scrollX: z.number().int().positive().optional(),
    /** 表尾汇总（P2）：当前行集口径（客户端），不替代服务端 rollup。 */
    summary: z
      .array(z.object({
        field: z.string(),
        agg: z.enum(["sum", "count", "avg", "min", "max"]),
        label: z.string().optional(),
        precision: z.number().int().min(0).max(6).optional(),
      }))
      .optional(),
    /** 可排序列（v2.7）：客户端排序（数字按数值、其余按字符串）；服务端排序仍走 action 的 sort */
    sortable: z.array(z.string()).optional(),
    /** 行选择（v2.8）：勾选列 + selectionChange 事件，配合 BulkBar 做批量操作 */
    selectable: z.boolean().default(false),
    /** 虚拟滚动（v2.12）：大表只渲染可视区域行；需配合 height */
    virtual: z.boolean().default(false),
    /** 虚拟滚动视口高度（px） */
    height: z.number().int().min(120).max(1200).optional(),
    /** 是否显示行号列（v2.12） */
    rowIndex: z.boolean().default(false),
    /** 固定列简写（v2.13）：与 columnStyle.<col>.fixed 等价；columnStyle.fixed 优先 */
    fixedColumns: z
      .object({
        left: z.array(z.string()).optional(),
        right: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    /** 操作列固定在右侧（v2.13，缺省 false） */
    rowActionsFixed: z.boolean().default(false),
    /** 默认排序（v2.13）：单个 {field,order} 或数组（多列按优先级）；表头显示排序态 */
    defaultSort: z
      .union([
        z.object({ field: z.string(), order: z.enum(["asc", "desc"]).default("asc") }),
        z.array(z.object({ field: z.string(), order: z.enum(["asc", "desc"]).default("asc") })).min(1),
      ])
      .optional(),
    /** 受控排序（v2.13）：绑 state（数组或单个 {field,order}）；不写 = 组件内部维护 */
    sort: z.unknown().optional(),
  }),
});

export const descriptionsContract = defineContract({
  name: "Descriptions",
  title: "详情字段",
  category: "data",
  description: "按字段展示一条记录的详情；record 通常来自 $state。",
  props: z.object({
    record: rowSchema.optional(),
    columns: z.array(z.string()).optional(),
    /** 资源名（如 modu_app.lab_permit）：给了才能按列元数据隐式格式化日期 / 枚举 / 外键 */
    resource: z.string().optional(),
    /**
     * 每列的标签与渲染词汇（键 = 列名）：只取 title 作为中文标签，
     * 让详情卡的字段名可读（site_code → 场所编码）；未声明的列仍显示原始列名。
     */
    columnStyle: z.record(z.string(), columnStyleSchema).optional(),
    column: z.number().int().min(1).max(4).default(2),
    bordered: z.boolean().default(true),
    showPrimaryKey: z.boolean().default(true),
  }),
});

export const statContract = defineContract({
  name: "Stat",
  title: "指标卡",
  category: "data",
  description: "展示一个数值指标；value 常用 $computed（如 countWhere）。",
  props: z.object({
    title: z.string().default("指标"),
    value: z.union([z.number(), z.string()]).default(0),
    suffix: z.string().optional(),
    prefix: z.string().optional(),
    precision: z.number().int().min(0).max(6).optional(),
  }),
});

export const tagsContract = defineContract({
  name: "Tags",
  title: "标签组",
  category: "data",
  description: "把值渲染成一组标签；value 可以是数组或单个值。",
  props: z.object({
    value: z.union([z.array(z.union([z.string(), z.number()])), z.string(), z.number()]).optional(),
    color: z.string().optional(),
    max: z.number().int().min(1).max(50).default(12),
  }),
});

export const jsonViewerContract = defineContract({
  name: "JsonViewer",
  title: "JSON 查看器",
  category: "data",
  description: "原样展示 JSON（调试、以及查看接口原始返回时用）。",
  props: z.object({
    value: z.unknown().optional(),
    maxHeight: z.number().int().min(80).max(800).default(320),
    label: z.string().optional(),
  }),
});

export const calloutContract = defineContract({
  name: "Callout",
  title: "提示条",
  category: "data",
  description: "展示一条提示/警告；文案常用 $cond 做动态内容。",
  props: z.object({
    type: z.enum(["success", "info", "warning", "error"]).default("info"),
    message: z.string().optional(),
    description: z.string().optional(),
    showIcon: z.boolean().default(true),
  }),
});

/**
 * 表单联动条件（任务 I · roadmap §6.1）：**值环境只有这张表单的字段值**（`$form`）。
 *
 * 为什么不用现成的 `$state/$expr` 算子：表单联动读的是**这张表单此刻采集到的值**，
 * 它不属于页面 state，也不该被任何人拿来读 `$row`／`rules`／别的表的数据。
 * `.strict()` 是这条边界的**执行**而不是注释——写了 `{"$state": "/row"}` 或
 * `{"rules": "..."}`，`validateSpec` 在校验期就报错（verify-authoring 第 5 节断言）。
 * 一旦允许，页面就开始藏业务判断，违铁律 4。
 *
 * 为什么字段名写在 `field` 而不是 `{"$form": …}`：渲染前 `resolveProps` 会**深挖**每个
 * prop，凡带 `$` 前缀的键都归表达式引擎（spec/expr.ts 的 EXPR_OPERATORS），`$form` 不在
 * 其列——要么校验期判「未知的表达式算子」，要么运行期把整个条件对象吃掉。
 * 因此这里用不带 `$` 的 `field` 寻址，**取值范围仍然只有本表单**；写成 `$form` 会被
 * strict 拒掉，而不是悄悄生效（2026-11-02 门禁首跑即抓到这条）。
 *
 * 判据（roadmap §6.3 · 铁律 8）：**能表达成「这个输入框的上界是多少 / 哪个字段填了它才必填」
 * 的归 modu；需要知道「这个节点该显示哪几个区块、谁能批」的归外部 workflow 引擎。**
 * 多个比较器同时给出 = AND。缺省（键不存在）= 无条件成立。
 *
 * **两种形态，同一个值环境**（workflow-binding.md §3 活 1 的 `$expr` 口）：
 * 1. 结构化（`field` + 比较键）：单字段比较，**不依赖求值内核**，可在校验期完全静态推理；
 * 2. 表达式（`expr`）：一段 MBEL 源码，env 只有一个根 `form`（本表单当前值），
 *    与外部引擎的 rules 表达式**同方言、源码原样透传**。用于「或 / 且 / 跨两个字段」这类
 *    结构化条件表达不了的联动——正因为表达力强，它才必须**显式**存在：
 *    编译器只在结构化条件收不下时才落这一形态，能静态推理的一律优先结构化。
 *
 * 为什么键名是 `expr` 而不是 `{ "$expr": … }`：这一层 prop 会被 `resolveProps` 深挖，
 * 凡 `$` 前缀键都归页面表达式引擎（`spec/expr.ts` 的 EXPR_OPERATORS），它的 env 是
 * **页面状态**——表单里的当前值不在页面状态里，写成 `$expr` 要么被校验期判未知算子，
 * 要么运行期拿到一片 undefined 然后「条件恒不成立」。用不带 `$` 的 `expr` 寻址，
 * 值环境仍然只有本表单（`:strict` + 求值时只塞 `form` 一个根）。
 */
export const formConditionSchema = z
  .object({
    /** 读哪个字段的当前值：**本表单的字段名**，不是 JSON-Pointer，不能跨表单/跨行 */
    field: z.string().min(1).optional(),
    eq: z.union([z.string(), z.number(), z.boolean()]).optional(),
    ne: z.union([z.string(), z.number(), z.boolean()]).optional(),
    /** 值落在给定集合里 */
    in: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    /** 数值/日期字符串比较（ISO 与 `YYYY-MM-DD` 可按字典序比） */
    gt: z.union([z.string(), z.number()]).optional(),
    gte: z.union([z.string(), z.number()]).optional(),
    lt: z.union([z.string(), z.number()]).optional(),
    lte: z.union([z.string(), z.number()]).optional(),
    /** 「有没有填」：true = 必须有值，false = 必须为空 */
    hasValue: z.boolean().optional(),
    /**
     * 表达式形态：MBEL 源码（standard 方言）。env 只有一个根 `form`。
     * 与上面的比较键**互斥**（混写等于两个条件，条件位是单槽——不猜"哪个优先"）。
     */
    expr: z.string().min(1).max(8192).optional(),
  })
  .strict()
  .superRefine((condition, ctx) => {
    const comparators = ["eq", "ne", "in", "gt", "gte", "lt", "lte", "hasValue"] as const;
    if (condition.expr !== undefined) {
      if (condition.field !== undefined || comparators.some((key) => condition[key] !== undefined)) {
        ctx.addIssue({
          code: "custom",
          message: "expr 与 field/比较键不能混写（一个条件位只有一个条件：要么结构化，要么表达式）",
        });
      }
      return;
    }
    if (condition.field === undefined) {
      // 老形状（只有 field+比较键）与表达式形态之外，空对象曾经是合法的——那等于「永真」，
      // 静默永真就是约束没上，不猜。
      ctx.addIssue({ code: "custom", message: "联动条件必须给 field（结构化）或 expr（MBEL 表达式）之一" });
    }
  });

export type FormCondition = z.infer<typeof formConditionSchema>;

/** 空值口径：undefined / null / 空串 / 空数组都算「没填」 */
function filledValue(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** 比较时的类型口径：布尔与数字不互相强转成字符串（`true` ≠ `"true"`） */
function sameScalar(left: unknown, right: string | number | boolean): boolean {
  if (typeof left === "boolean" || typeof right === "boolean") return left === right;
  if (typeof left === "number" || typeof right === "number") {
    const asNumber = typeof left === "number" ? left : Number(left);
    return Number.isFinite(asNumber) && asNumber === (typeof right === "number" ? right : Number(right));
  }
  return String(left) === String(right);
}

/**
 * 求值联动条件的结论（物料与门禁共用）。
 *
 * `error` 非空 = **没能求出结论**（内核未就绪 / 表达式语法或名字错），与「条件不成立」
 * 是两件事，调用方必须分开处理：一个表达式写坏不该把字段悄悄藏起来，也不该把提交堵死。
 * 物料侧口径（materials/data.tsx）：`visibleIf` 出错 → 显示；`requiredIf` / `readonlyIf`
 * 出错 → 不必填 / 可编辑。三个方向都朝「不缩小可用性」，代价只是那一条联动不生效。
 */
export interface FormConditionVerdict {
  holds: boolean;
  error?: string;
}

/**
 * 求值联动条件（纯函数，供物料与门禁共用）。
 * `values` 是表单当前值；`field` 指向的字段不存在 = 没填（UNKNOWN 不折成 false 之外的含义）。
 *
 * 条件整体缺省 = **成立**：这是给 `visibleIf` 定的（不写就等于一直显示）。
 * `requiredIf` 必须先判条件存不存在再调这里，否则没写条件的字段全都会变必填。
 */
export function evaluateFormCondition(
  condition: FormCondition | undefined,
  values: Record<string, unknown>,
): FormConditionVerdict {
  if (!condition) return { holds: true };
  if (condition.expr !== undefined) {
    if (!isKernelReady()) return { holds: false, error: "MBEL 内核未就绪（表达式条件需要内核求值）" };
    try {
      // env 只有 form 一个根：写 `user.x` / `row.y` 会被内核判 unknown name，不会读到别处
      return { holds: truthy(evalMbelSync(condition.expr, { form: values }, null)) };
    } catch (error) {
      return { holds: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { holds: structuredConditionHolds(condition, values) };
}

/** 只要布尔结论的调用方（`formConditionHolds`）与门禁断言用；出错按「不成立」折平 */
export function formConditionHolds(condition: FormCondition | undefined, values: Record<string, unknown>): boolean {
  return evaluateFormCondition(condition, values).holds;
}

/** 该条件是否要走求值内核（物料据此决定「先等内核再渲染联动」） */
export function conditionNeedsKernel(condition: FormCondition | undefined): boolean {
  return condition?.expr !== undefined;
}

/** 结构化形态的求值（不含 expr；纯比较，可在校验期静态推理） */
function structuredConditionHolds(condition: FormCondition, values: Record<string, unknown>): boolean {
  if (condition.field === undefined) return false; // 校验期已拦；运行期兜底不猜
  const value = values[condition.field];
  if (condition.eq !== undefined && !sameScalar(value, condition.eq)) return false;
  if (condition.ne !== undefined && sameScalar(value, condition.ne)) return false;
  if (condition.in !== undefined && !condition.in.some((item) => sameScalar(value, item))) return false;
  if (condition.hasValue !== undefined && filledValue(value) !== condition.hasValue) return false;
  // 区间比较：没填的字段不参与比较（否则空串会被当成「小于任何数」，凭空把字段设成必填）
  const comparable = filledValue(value) ? value : undefined;
  if (comparable !== undefined) {
    const at = typeof comparable === "number" ? comparable : String(comparable);
    for (const [key, bound] of [
      ["gt", condition.gt],
      ["gte", condition.gte],
      ["lt", condition.lt],
      ["lte", condition.lte],
    ] as const) {
      if (bound === undefined) continue;
      const edge = typeof bound === "number" ? bound : String(bound);
      const holds = key === "gt" ? at > edge : key === "gte" ? at >= edge : key === "lt" ? at < edge : at <= edge;
      if (!holds) return false;
    }
  }
  return true;
}

/** `unit` / `currency` / `format` 的展示与解析口径（任务 I）：locale 显式写死 zh-CN，不跟浏览器走 */
export const FORM_LOCALE = "zh-CN";

/** 数字字段的 Intl 口径（渲染 + 解析共用一份描述，避免显示与解析不对称） */
export interface NumberDisplaySpec {
  currency?: string;
  format?: "plain" | "thousands" | "percent";
  precision?: number;
}

function intlOf(display: NumberDisplaySpec): Intl.NumberFormat | undefined {
  const options: Intl.NumberFormatOptions = {};
  if (display.precision !== undefined) {
    options.minimumFractionDigits = display.precision;
    options.maximumFractionDigits = display.precision;
  }
  if (display.currency) {
    options.style = "currency";
    options.currency = display.currency;
  } else if (display.format === "percent") {
    options.style = "percent";
  }
  // plain 且不指定精度 = 交给浏览器默认（会出现 1e+21 这类科学计数）；显式关掉分组才是"plain"
  if (display.format === "plain" && display.currency === undefined) options.useGrouping = false;
  try {
    return new Intl.NumberFormat(FORM_LOCALE, options);
  } catch {
    // 非法货币码等在构造时抛 RangeError；契约层已拦一道，这里再兜一次：不格式化，原样进出
    return undefined;
  }
}

/**
 * 输入框里的显示文本（控件内的值是 number，这里只决定它长什么样）。
 * percent 的口径：存 0.25 → 显示 `25%`；`Intl` 的 percent 就是这个语义（乘 100）。
 */
export function formatForDisplay(value: unknown, display: NumberDisplaySpec): string {
  if (value === null || value === undefined || value === "") return "";
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  const format = intlOf(display);
  return format ? format.format(numeric) : String(value);
}

/**
 * 显示文本 → 值（`formatForDisplay` 的逆）。
 *
 * 为什么必须成对写：percent 显示 `25%` 而存的是 0.25——只格式化不复原，
 * 提交出去的就是 25（放大 100 倍的金额）。解析不出数字时返回 undefined
 * （交给 required 规则报「请填写」），不猜、不补 0。
 */
export function parseFromDisplay(text: string, display: NumberDisplaySpec): number | undefined {
  const cleaned = text.replace(/[^\d,.\-+]/g, "").replace(/,/g, "");
  if (cleaned === "" || cleaned === "-" || cleaned === "+") return undefined;
  const numeric = Number(cleaned);
  if (!Number.isFinite(numeric)) return undefined;
  const percent = !display.currency && display.format === "percent";
  const scaled = percent ? numeric / 100 : numeric;
  if (display.precision === undefined) return scaled;
  // 精度是**展示**口径，不是截断承诺：控件里存到 precision 位，服务端列的 scale 才是裁判
  const factor = 10 ** display.precision;
  return Math.round(scaled * factor) / factor;
}

// ---------------------------------------------------------------- v2.3：表单采集（受控写通道的采集端）


/**
 * DataForm（v2.3）：采集字段值并抛 submit 事件（payload: values）。
 * 物料本身**不发请求**——写入由 spec 把 submit 接到 resource.create/update 完成，
 * 受运行时写门禁约束（仅显式可写的数据源）。
 *
 * v2.4：字段有类型（v2.3 全部渲染 <Input/>）；select 选项可来自静态 options
 * 或系统字典（`dict` code，materials.md §1 —— spec 只存引用名，字典数据不进 spec）。
 *
 * 任务 I（roadmap §6.1）加的键**全部可选**⇒ 现存 spec 一字不改仍然通过。
 * 它们是**预检**，不是裁决：命令 `validate` / `decide` 槽与列的 `numeric(p,s)`、
 * CHECK、NOT NULL 仍然照跑，关掉这些键同一个请求的服务端结论不变
 * （verify-authoring 第 5 节把这条钉成断言）。
 * `precision` 与任务 H 的 `decimal` 联动口径：字段精度**不得超过列的 scale**——
 * 但 spec 里的 DataForm 不携带目标资源/列，跨不过去，所以这一条由服务端列定义当裁判
 * （`numeric(18,2)` 收到三位小数会自己报错），前端 `precision` 只管输入框里的位数。
 */
/** DataForm 字段 schema（运行时也用于校验 fieldsFrom 动态字段） */
export const formFieldSchema = z
          .object({
            name: z.string(),
            label: z.string().optional(),
            /** 分组名（多分组时 DataForm 以 Tabs 渲染，顺序按首次出现） */
            group: z.string().optional(),
            required: z.boolean().default(false),
            /**
             * 字段控件类型（缺省 text）。
             * v2.4：text/number/date/textarea/select；v2.7：switch/checkbox/radio；
             * v2.8：dateRange/datetime/time/password/search/tags/autoComplete/rate/slider/color。
             */
            type: z
              .enum([
                "text", "number", "date", "textarea", "select",
                "switch", "checkbox", "radio",
                "dateRange", "datetime", "time", "password", "search",
                "tags", "autoComplete", "rate", "slider", "color", "relation", "file",
              ])
              .default("text"),
            placeholder: z.string().optional(),
            /** select 的静态选项；与 dict 二选一，同时填时 options 优先 */
            options: z.array(z.object({ label: z.string(), value: z.union([z.string(), z.number()]), color: z.string().optional() })).optional(),
            /** select 选项取系统字典的 code（引用名；字典数据不进 spec） */
            dict: z.string().optional(),
            /**
             * 关系字段（type:"relation"）：选项来自数据表（如 modu_iam.user）。
             * 单选存 id；多选存 id 数组，页面把数组交给命令，用
             * `delete.where + insertMany` 同事务替换连接表。
             */
            relation: z.object({
              dataSource: z.string().optional(),
              resource: z.string(),
              labelField: z.string().optional(),
              valueField: z.string().optional(),
              multiple: z.boolean().default(false),
              pageSize: z.number().int().min(1).max(200).optional(),
              /**
               * 级联过滤（v2.12）：字段 → 值表达式；值可为字面量或 { "$form": "字段名" }。
               * 依赖的父字段变化时重取选项并清空当前值。
               */
              filter: z.record(z.string(), z.unknown()).optional(),
            }).optional(),

            // ---- 任务 I：字段约束（全可选）----
            /** number/slider/rate：下界（同时生成预检规则，不只是控件属性） */
            min: z.number().optional(),
            /** number/slider/rate：上界 */
            max: z.number().optional(),
            /** number/slider：步进 */
            step: z.number().positive().optional(),
            /** number：输入框里的小数位（0-6）。列的 scale 由服务端裁决，见上方注释 */
            precision: z.number().int().min(0).max(6).optional(),
            /** text/textarea/password：正则（源串，不含 // 分隔符）。编不出来直接拒——静默忽略等于约束没上 */
            pattern: z.string().optional(),
            /** text/textarea/password/search：最大长度（1-2000） */
            maxLength: z.number().int().min(1).max(2000).optional(),
            /** 展示单位（输入框尾缀，不进值） */
            unit: z.string().max(12).optional(),
            /** ISO 4217 三位码（CNY/USD…）：走 Intl 的货币口径 */
            currency: z.string().length(3).optional(),
            /** 数字展示与解析口径（plain=不分组 / thousands=千分位 / percent=百分数，存的是小数） */
            format: z.enum(["plain", "thousands", "percent"]).optional(),
            /** 联动必填：条件只读本表单的字段值（见 formConditionSchema） */
            requiredIf: formConditionSchema.optional(),
            /** 联动显示：条件不成立时**不渲染、也不进 submit payload** */
            visibleIf: formConditionSchema.optional(),
            /**
             * 静态只读：这个框永远不给改（自动编号、外部系统回填、状态列）。
             * 只读字段**不挂必填预检**——它填不进去又非填不可，就是把提交堵死；
             * 服务端 NOT NULL / validate 槽仍是裁判。
             */
            readonly: z.boolean().default(false),
            /**
             * 联动只读：条件成立时这个框不给改。值环境与 requiredIf/visibleIf 完全一致
             * （只有本表单字段）。这是外部引擎 rules 里 `effect: "readonly"` 的落地位
             * （workflow-binding.md §3 活 1）。
             */
            readonlyIf: formConditionSchema.optional(),
          })
          // 嵌套对象默认会被 zod 静默丢未知键；表单约束丢一个键 = 约束没生效，必须 strict
          .strict()
          .refine((field) => field.min === undefined || field.max === undefined || field.min <= field.max, {
            message: "min 不得大于 max（这样写等于这个框永远填不进值）",
          })
          .refine((field) => {
            if (field.pattern === undefined) return true;
            try {
              new RegExp(field.pattern);
              return true;
            } catch {
              return false;
            }
          }, { message: "pattern 不是合法正则（编译失败的约束等于没写，不能静默忽略）" })
          .refine((field) => {
            if (field.currency === undefined) return true;
            try {
              new Intl.NumberFormat(FORM_LOCALE, { currency: field.currency }).format(0);
              return true;
            } catch {
              return false;
            }
          }, { message: "currency 必须是 Intl 认得的 ISO 4217 货币码（三位字母）" })
          .refine(
            (field) => field.precision === undefined || field.format !== "percent" || field.precision <= 4,
            { message: "percent 字段最多保留 4 位小数（0.00004 显示成 0.004%，再多是给机器看的，不是给人核对的）" },
          )
          .refine((field) => field.type !== "relation" || field.relation !== undefined, {
            message: "type=relation 必须给 relation: { resource, ... }（没有数据源的关系字段无法渲染）",
          });

export const dataFormContract = defineContract({
  name: "DataForm",
  title: "数据表单",
  category: "form",
  description:
    "采集字段值并在提交时抛出 submit 事件（payload: values 为字段名→值对象）。字段类型：text/number/date/textarea/select/switch/checkbox/radio/dateRange/datetime/time/password/search/tags/autoComplete/rate/slider/color；选项类字段的选项可来自静态 options 或系统字典。字段约束：min/max/step/precision（数值）、pattern/maxLength（文本）、unit/currency/format（展示与解析口径，Intl zh-CN）、requiredIf/visibleIf/readonlyIf（联动，值环境只有本表单字段，条件可写成结构化比较或 MBEL 表达式 expr）、readonly（静态只读，不挂必填预检）。与 resource.create/update 动作组合完成受控写入。",
  events: [
    { name: "submit", description: "提交表单", payload: "values: 字段名 → 值 的对象" },
    { name: "change", description: "任一字段值变化（供表单外的联动预览读取；程序回填不触发）", payload: "values: 字段名 → 值 的对象" },
  ],
  props: z.object({
    /** 静态字段（与 fieldsFrom 动态字段合并；两者都可只用其一） */
    fields: z.array(formFieldSchema).default([]),
    /** 动态字段来源（v2.12）：绑 state/resource.list 得到的字段数组，形状同 fields */
    fieldsFrom: z.unknown().optional(),
    initialValues: z.record(z.string(), z.unknown()).optional(),
    /** 提交中（绑 $state，如 /saving）：禁用提交并防重复点击 */
    loading: z.boolean().default(false),
    /** 服务端字段级错误映射（字段名 → 错误文案）：显示在对应字段下 + 顶部摘要 */
    errors: z.record(z.string(), z.string()).optional(),
    submitLabel: z.string().default("提交"),
    layout: z.enum(["vertical", "horizontal", "inline"]).default("vertical"),
    disabled: z.boolean().default(false),
  }),
});

/**
 * SubFormList（v2.12）：可重复子表单（数组行增删改、上下移）。
 * value 绑数组状态；每次增删改排序都抛 change（payload: value 为完整数组），
 * spec 用 state.set 写回即可；itemFields 复用 DataForm 字段 schema，支持必填/类型校验。
 */
export const subFormListContract = defineContract({
  name: "SubFormList",
  title: "可重复子表单",
  category: "form",
  description:
    "可重复子表单：value 绑定数组状态，itemFields 声明每行字段（同 DataForm 字段 schema），支持新增/删除/上下移动与逐项必填校验；任何修改抛 change（payload: value 为完整数组）。",
  events: [
    { name: "change", description: "数组内容变化", payload: "value: 新的完整数组" },
  ],
  props: z.object({
    value: z.array(z.record(z.string(), z.unknown())).default([]),
    itemFields: z.array(formFieldSchema).min(1),
    addLabel: z.string().default("新增一行"),
    maxItems: z.number().int().min(1).max(1000).optional(),
    emptyText: z.string().default("暂无数据"),
    disabled: z.boolean().default(false),
    /** 是否允许上下移动（缺省 true） */
    movable: z.boolean().default(true),
    /** 新增行的初始值（不写则用各字段默认值） */
    defaultItem: z.record(z.string(), z.unknown()).optional(),
    /** 行标题字段（缺省「第 N 项」） */
    titleField: z.string().optional(),
  }),
});

// ---------------------------------------------------------------- v2：自带数据源的组件

/**
 * 数据声明（v2 核心）：组件自己说"我读哪个数据源的哪张表"。
 *
 * 与 v1 的区别：v1 的组件是纯展示，数据靠外部 action 写进 state 再 `$state` 读；
 * v2 的组件可以直接声明 data，内部用 refine hooks 取数 —— 用户不必先想"数据写到哪个路径"。
 * 两种模式并存：有 data 就自取数，没有就按 `$state` 求值。
 */
export const dataSourceSchema = z.object({
  /** 多数据源时的数据源 id；空 = 默认数据源 */
  dataSource: z.string().optional(),
  /** 资源（schema.table 或 ds:resource）；必须来自已 introspect 的目录 */
  resource: z.string(),
  /** 只取这些列（逗号分隔），大表建议填 */
  select: z.string().optional(),
  /** 固定筛选条件；值可写 $state / $signal 表达式 */
  filter: z.record(z.string(), z.unknown()).optional(),
  /** 排序 */
  sort: z
    .array(z.object({ field: z.string(), order: z.enum(["asc", "desc"]) }))
    .optional(),
  /** 每页条数 */
  pageSize: z.number().int().min(1).max(500).optional(),
});

export const dataSelectContract = defineContract({
  name: "DataSelect",
  title: "数据选择器",
  category: "data",
  description:
    "下拉选择器，选项来自数据表。选中后可通过「广播信号」把值传给别的组件（如让列表按选中组织过滤）。",
  props: z.object({
    /** 数据来源：组件自取数 */
    data: dataSourceSchema,
    /** 选项显示哪个字段 */
    labelField: z.string().optional(),
    /**
     * 多字段拼成选项标签（如姓名 + 工号）。拼出来的文本同时参与搜索，
     * 所以按其中任一段输入都能定位到记录；给值时优先取这段声明。
     */
    labelFields: z.array(z.string()).optional(),
    /** 选项值取哪个字段 */
    valueField: z.string().optional(),
    placeholder: z.string().optional(),
    allowClear: z.boolean().default(true),
    /** 对外广播的信号名（选中变化时写入）；空 = 不广播 */
    broadcast: z.string().optional(),
    /** 受控值（v1 风格，可选；不填则内部维护） */
    value: z.unknown().optional(),
    /** 多选（N:M 关系的取值端）；change 的 value 是数组 */
    multiple: z.boolean().default(false),
  }),
  events: [{ name: "change", description: "选中项变化", payload: "value, row（多选时 value 为数组）" }],
});

export const dataListContract = defineContract({
  name: "DataList",
  title: "数据列表",
  category: "data",
  description:
    "自动取数的列表：声明 data 即可，不必先配动作。点行可发事件，常与选择器的信号配合做联动。",
  props: z.object({
    data: dataSourceSchema,
    /** 显示哪些列；空 = 取资源的前几列 */
    columns: z.array(z.string()).optional(),
    /** 主键字段（点行时用于定位） */
    rowKey: z.string().optional(),
    title: z.string().optional(),
    pageSize: z.number().int().min(1).max(200).optional(),
    /** 点行时广播的信号名（写入整行）；空 = 不广播 */
    broadcast: z.string().optional(),
    emptyText: z.string().optional(),
  }),
  events: [{ name: "rowClick", description: "点击某行", payload: "row" }],
});

/**
 * DataStat（v2）：自带数据源的指标卡。
 *
 * 与 Stat 的区别：Stat 是纯展示（value 由外部喂），DataStat 自己取数 + 聚合。
 * 这让"看板页"的每个指标卡都能独立声明数据源，不用先写一堆取数 action。
 */
export const dataStatContract = defineContract({
  name: "DataStat",
  title: "数据指标卡",
  category: "data",
  description:
    "自动取数并聚合的指标卡（count / sum / avg）。声明 data 与 aggregate 即可，不必先配取数动作。",
  props: z.object({
    data: dataSourceSchema,
    /** 聚合方式：count=计数（默认）、sum=求和、avg=平均 */
    aggregate: z.enum(["count", "sum", "avg"]).default("count"),
    /** sum / avg 时对哪个字段聚合；count 时可空 */
    field: z.string().optional(),
    title: z.string().optional(),
    prefix: z.string().optional(),
    suffix: z.string().optional(),
    precision: z.number().int().min(0).max(6).optional(),
  }),
});

/**
 * DataDetail（v2）：自带数据源的详情面板。
 *
 * id 可以是字面量，也可以是 `{ $signal: "..." }` —— 这是「点列表行 → 右侧出详情」的标准形态。
 */
export const dataDetailContract = defineContract({
  name: "DataDetail",
  title: "数据详情",
  category: "data",
  description:
    "按 id 取一条记录并展示字段。id 常绑定到信号（如列表选中行的 id），实现「点行出详情」。",
  props: z.object({
    data: dataSourceSchema,
    /** 记录 id；可写 $signal 表达式（会按 id 再取一次） */
    id: z.unknown(),
    /**
     * 直接给记录对象（v2.6）：常绑 `$state`（如表格 rowAction 写回的选中行）。
     * 给了 record 就不再按 id 取数——「点行出详情」零额外请求，也不会因二次取数拿到过期数据。
     */
    record: z.unknown().optional(),
    /** 展示哪些字段；空 = 全部 */
    fields: z.array(z.string()).optional(),
    column: z.number().int().min(1).max(4).default(2),
    title: z.string().optional(),
  }),
});
