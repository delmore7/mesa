/**
 * 提示词构建。唯一事实源是 catalogPrompt() —— 物料目录由代码生成，**永不漂移**
 * （AGENTS.md 铁律 4：属性面板由契约生成，AI 的生成边界同理）。
 *
 * verify:ai 锁两件事：
 *  ① 系统提示词必含 catalogPrompt() 全文与输出契约；
 *  ② 内嵌示例 spec（EXAMPLE_SPEC）必须 validateSpec 零错误 —— 提示词漂移即门禁红。
 */
import { catalogPrompt } from "../spec/catalog.ts";
import type { PageSpecV2 } from "../spec/types.ts";

/** 一个资源（表）的 schema 摘要 —— 由调用方从 catalog 取，这里保持纯数据便于测试 */
export interface ResourceSchemaSummary {
  resource: string;
  description?: string;
  columns: Array<{ name: string; kind: string; required?: boolean; description?: string }>;
}

/**
 * 内嵌示例：一个可直接通过校验的最小页面（Stack + Text + DataTable + mount 取数）。
 * 模型模仿它的结构；物料/属性改名会立刻在 verify:ai 红掉。
 */
export const EXAMPLE_SPEC: PageSpecV2 = {
  version: 2,
  id: "ai-example-orders",
  title: "订单列表（示例）",
  group: "AI 生成",
  description: "最小可校验示例：Stack 布局 + 标题 + 数据表格，mount 里取数写入 state。",
  state: { "/orders": [], "/ordersTotal": 0 },
  root: "root",
  elements: {
    root: { type: "Stack", children: ["title", "table"] },
    title: { type: "Text", props: { text: "订单列表", level: 4 } },
    table: {
      type: "DataTable",
      props: { resource: "demo.orders", rows: { $state: "/orders" } },
      mount: [
        {
          kind: "resource.list",
          resource: "demo.orders",
          pageSize: 20,
          into: "/orders",
          totalInto: "/ordersTotal",
        },
      ],
    },
  },
};

const SKELETON = {
  version: 2,
  id: "kebab-case-id",
  title: "中文标题",
  group: "菜单分组",
  description: "一句话说明这个页面做什么",
  state: { "/路径": "初始值" },
  root: "rootId",
  elements: { rootId: { type: "Stack", children: ["a", "b"] } },
};

/** 系统提示词：输出契约 + 物料目录（catalogPrompt 全文）+ 骨架 + 示例。 */
export function buildSystemPrompt(): string {
  return [
    "你是 modu 低码平台的页面生成助手。你只做一件事：产出 PageSpec v2 JSON。",
    "",
    catalogPrompt(),
    "",
    "PageSpec v2 顶层结构（骨架）：",
    "```",
    JSON.stringify(SKELETON, null, 2),
    "```",
    "",
    "输出要求（必须全部满足）：",
    "1. 只输出**一个** ```json 代码块，内容是完整的 PageSpec v2 JSON；禁止输出 React/JSX，禁止只给片段。",
    "2. id 用英文 kebab-case；title / group / description 用中文。",
    "3. 取数只用 action 的 resource.list / resource.get（只读），结果写进 state；初始取数写在 root 元素的 mount。",
    "4. elements 是**扁平 map**：子元素用 id 字符串引用（children / slots），不要嵌套。",
    "5. 值表达式只允许 $state / $signal / $event / $template / $cond / $computed；表达式引用的状态路径必须在 state 里声明初始值。",
    "6. filter 引用状态路径（如 { \"$state\": \"/filters/orgId\" }）；未选值时默认跳过整次查询（allowUnsetFilters 默认 false）。",
    "7. 资源 id 用完整形式：schema.table 或 ds:schema.table（以「可用数据资源」清单为准，禁止发明）。",
    "",
    "下面是可直接通过校验的最小示例，模仿它的结构：",
    "",
    "## 默认交互配方（必须遵守；细节见 docs/requirements/authoring-recipes.md）",
    "IF-1 列表点行弹框编辑：DataTable events.rowClick/rowAction → state.set /selected {$event:\"row\"} → Drawer(open 绑 /editOpen) → DataForm(initialValues 绑 /editForm 回填) → submit 走 command.invoke → 成功后 notify + 关闭抽屉 + 重取。",
    "  注意：$event 只支持单键（row / values）；嵌套值先 state.set 到 /xxx 再 $state 引用。",
    "IF-2 写后必刷新：任何命令/写动作成功分支里的 resource.list 必须带 \"refresh\": true（默认 30 秒查询缓存会让你读到写之前的行，表现为「点了没反应」）；watch 触发的重取同理。",
    "IF-3 只读展示：DataTable 必配 columnStyle（中文 title；枚举 render:tag + valueMap + colorMap；日期 render:date；进度 render:progress），列表给 emptyText；KPI 用 Stat+$computed(count/countWhere)；分组图表用 resource.list 的 select:\"列(group),id(count)\" + group。",
    "IF-4 空态/加载/失败：filter 未就绪会跳过查询——给 Text 提示先选条件；表单提交挂 loadingInto；失败提示交给运行时（命令错误码→人话），页面只写成功分支，不要重复弹否则分支。",
    "IF-5 表单只走命令：DataForm 不发请求，submit → command.invoke；可选字段在命令 compute 槽兜底（input.x == nil ? nil : input.x），页面不造默认值。",
    "IF-6 视觉：分区用 Section/Card，相关表单用 Row+Col 并排；不写 CSS/绝对定位；description 一句话说人话，工程口径写元素 note。",
    "",
    "参考实现（结构照抄再改业务）：examples/lab-compliance cert-list（列表+Drawer 表单+回填+写后刷新）、examples/pm task-board（信号过滤+点行驱动表单）与 project-list（行操作弹表单+并排表单）。",
    "```json",
    JSON.stringify(EXAMPLE_SPEC, null, 2),
    "```",
  ].join("\n");
}

function describeResource(summary: ResourceSchemaSummary): string {
  const columns = summary.columns
    .map((column) => `${column.name}(${column.kind}${column.required ? ",必填" : ""})`)
    .join(", ");
  return `- ${summary.resource}${summary.description ? `：${summary.description}` : ""}\n  字段：${columns || "（无）"}`;
}

/**
 * 上下文块：用户勾选的资源 schema（只有元数据，不含业务行数据 —— 窄例外 2 的边界）
 * 与迭代目标页的当前 spec。
 */
export function buildContextLines(
  resources: ResourceSchemaSummary[],
  targetSpec?: PageSpecV2,
): string[] {
  const lines: string[] = [];
  if (resources.length > 0) {
    lines.push("## 可用数据资源（取数只能用这些 resource，字段以这里为准）");
    lines.push(...resources.map(describeResource));
    lines.push("");
  }
  if (targetSpec) {
    lines.push("## 迭代目标页（当前 spec）");
    lines.push("在这份 spec 的基础上按用户要求修改：保持 id 不变，结构变化尽量小，输出完整的新版 spec：");
    lines.push("```json", JSON.stringify(targetSpec, null, 2), "```");
    lines.push("");
  }
  return lines;
}

/** 修复回传：把校验错误清单交还模型（闭环的"错误反馈"腿）。 */
export function buildRepairTurn(errors: string[]): string {
  return [
    "你上一版 spec 未通过校验，错误清单如下（每行一条）：",
    ...errors.map((error) => `- ${error}`),
    "请逐条修正，输出**完整的新版 PageSpec v2 JSON**（仍然只输出一个 ```json 代码块）。",
  ].join("\n");
}
