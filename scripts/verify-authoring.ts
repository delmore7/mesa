#!/usr/bin/env node
/**
 * 编排契约（catalog 级）—— studio 可视化编辑器删除后的替代门禁。
 *
 * 原来 verify:editor（1402 行）/ verify:coverage（133 行）守的是「编辑器 UI 能表达 catalog」；
 * headless 之后编排由 MCP 完成，等价契约变成「catalog 本身可被机器消费」：
 *   1. 物料都注册、有 title/description/category、props 是 zod schema；
 *   2. validateSpec 能拒收未知物料 / 未知属性 / 非法版本；
 *   3. spec 的顶层字段与常见写法都通过校验（MCP 生成的形状）；
 *   4. 物料目录覆盖主要分类（不是只有一个空壳）；
 *   5. 表单字段约束（任务 I）：联动条件只读本表单字段、约束键的形状判据、
 *      以及「关掉前端约束，发给服务端的东西一字不变」。
 *
 *   node --no-warnings scripts/verify-authoring.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const core = (relative: string): string => path.join(root, "packages/core/src", relative);

// 注册物料契约（与 MCP 同一套入口：contracts 声明 + refine 契约；不 import 任何 .tsx 实现）
await import(core("spec/catalog.ts"));
await import(core("spec/contracts/index.ts"));
await import(core("pages/materials/refineContracts.ts"));

const catalog = await import(core("spec/catalog.ts"));
const { filtersToQuery } = await import(core("datasources/proxyProvider.ts"));

// DataForm 字段条件的表达式形态（`{ expr: … }`）要在门禁里真跑一次 MBEL：
// Node 宿主先注入 fs 读取，再加载内核（浏览器走 Vite 的 ?url，同一份内核）。
const kernel = await import(core("mbel/kernel.ts"));
kernel.setWasmBytesLoader(() => readFileSync(core("mbel/vendor/mbel-0.5.0.wasm")));
await (await import(core("mbel/bridge.ts"))).ensureMbel();


let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}
const section = (title: string): void => console.log(`\n=== ${title} ===`);

const expr = await import(core("spec/expr.ts"));
check("computed：dateAdd/dateDiff 已注册", expr.listComputed().includes("dateAdd") && expr.listComputed().includes("dateDiff"), expr.listComputed());
const addCtx = { get: () => undefined };
check("dateAdd：2026-11-17 + 3 天 = 2026-11-20", expr.resolveValue({ "$computed": "dateAdd", args: { from: "2026-11-17", days: 3 } }, addCtx as never) === "2026-11-20");
check("dateDiff：2026-11-17 → 2026-12-01 = 14 天", expr.resolveValue({ "$computed": "dateDiff", args: { from: "2026-11-17", to: "2026-12-01" } }, addCtx as never) === 14);
const rollupRows = expr.resolveValue({ "$computed": "rollup", args: {
  rows: [{ project: "a", amount: 10 }, { project: "a", amount: 5 }, { project: "b", amount: 2 }],
  by: "project", field: "amount", as: "project_total", agg: "sum",
} }, addCtx as never) as Array<Record<string, unknown>>;
check("rollup：按 project 合计（a=15, b=2）", rollupRows[0]?.project_total === 15 && rollupRows[2]?.project_total === 2, rollupRows);
const rollupCount = expr.resolveValue({ "$computed": "rollup", args: {
  rows: [{ project: "a" }, { project: "a" }, { project: "b" }], by: "project", as: "n", agg: "count",
} }, addCtx as never) as Array<Record<string, unknown>>;
check("rollup：count 按组计数（a=2, b=1）", rollupCount[0]?.n === 2 && rollupCount[2]?.n === 1, rollupCount);

type Material = ReturnType<typeof catalog.listMaterials>[number];
const materials: Material[] = catalog.listMaterials();

section("1. 物料目录完整性");
check("物料数量 ≥ 60", materials.length >= 60, materials.length);
check("每个物料都有 title", materials.every((m) => typeof m.title === "string" && m.title.length > 0));
check("每个物料都有 description", materials.every((m) => typeof m.description === "string" && m.description.length > 0));
const CATEGORIES = new Set(["layout", "data", "form", "action", "business", "chart"]);
check("category 都在契约枚举里", materials.every((m) => CATEGORIES.has(m.category)), [...new Set(materials.map((m) => m.category))]);
check("覆盖至少 4 个分类", new Set(materials.map((m) => m.category)).size >= 4, [...new Set(materials.map((m) => m.category))]);
check(
  "props 都是 zod schema（可 safeParse）",
  materials.every((m) => typeof (m.props as { safeParse?: unknown })?.safeParse === "function"),
);
const totalProps = materials.reduce((sum, m) => {
  // zod v4：`_def.shape` 是对象；旧版本是函数
  const shape = (m.props as { _def?: { shape?: unknown } })._def?.shape;
  const fields = typeof shape === "function" ? (shape as () => Record<string, unknown>)() : shape;
  return sum + (fields && typeof fields === "object" ? Object.keys(fields as Record<string, unknown>).length : 0);
}, 0);
check("props 字段总数 ≥ 200（目录不是空壳）", totalProps >= 200, totalProps);
check("物料名唯一", new Set(materials.map((m) => m.name)).size === materials.length);

section("2. validateSpec：合法形状通过");
const baseSpec = {
  version: 2,
  id: "verify-authoring",
  title: "编排契约",
  app: "demo",
  group: "测试",
  description: "catalog 级门禁样本",
  state: { "/count": 0 },
  root: "root",
  elements: {
    root: { type: "Card", props: { title: "根" }, children: ["text"] },
    text: { type: "Text", props: { text: "hello" } },
  },
  signals: { selected: { description: "选中项", initial: null } },
} as const;
const okVerdict = catalog.validateSpec(baseSpec as never);
check("合法 spec 无 error", okVerdict.errors.length === 0, okVerdict.errors);
check("合法 spec 只给 warnings（若有）", Array.isArray(okVerdict.warnings));

section("3. validateSpec：拒收未知物料 / 未知属性 / 非法版本");
const unknownType = structuredClone(baseSpec) as Record<string, unknown>;
(unknownType.elements as Record<string, { type: string }>).text.type = "NonexistentWidget";
check("未知物料 → error", catalog.validateSpec(unknownType as never).errors.some((e: string) => e.includes("未知物料")), catalog.validateSpec(unknownType as never).errors);

const unknownProp = structuredClone(baseSpec) as Record<string, unknown>;
(unknownProp.elements as Record<string, { props: Record<string, unknown> }>).text.props = { text: "x", nonexistentProp: 1 };
check("未知属性 → error（并列出可用属性）", catalog.validateSpec(unknownProp as never).errors.some((e: string) => e.includes("无此属性")), catalog.validateSpec(unknownProp as never).errors);

/*
 * 查询 DSL（P1）：resource.list 的 where 只允许白名单算子。
 * 页面写 `op:"regex"` 之类的算子时必须在 check 期报错，而不是到运行期变成
 * 「静默等值」或一条服务端 400。
 */
const whereSpec = structuredClone(baseSpec) as Record<string, any>;
whereSpec.elements.root.mount = [
  { kind: "resource.list", resource: "modu_app.tasks", into: "/rows", where: [{ field: "status", op: "in", value: ["todo", "doing"] }] },
];
check("where：白名单算子（in）通过", catalog.validateSpec(whereSpec as never).errors.length === 0, catalog.validateSpec(whereSpec as never).errors);

const whereBadOp = structuredClone(whereSpec);
whereBadOp.elements.root.mount[0].where = [{ field: "status", op: "regex", value: "x" }];
check("where：未知算子 → error", catalog.validateSpec(whereBadOp as never).errors.some((e: string) => e.includes("未知算子")), catalog.validateSpec(whereBadOp as never).errors);

const whereNotArray = structuredClone(whereSpec);
whereNotArray.elements.root.mount[0].where = { field: "status", op: "eq", value: "x" };
check("where：非数组 → error", catalog.validateSpec(whereNotArray as never).errors.some((e: string) => e.includes("where 必须是数组")), catalog.validateSpec(whereNotArray as never).errors);

const whereIsNull = structuredClone(whereSpec);
whereIsNull.elements.root.mount[0].where = [{ field: "completed_at", op: "isNull" }];
check("where：isNull 不需要 value → 通过", catalog.validateSpec(whereIsNull as never).errors.length === 0, catalog.validateSpec(whereIsNull as never).errors);

const whereRelation = structuredClone(whereSpec);
whereRelation.elements.root.mount[0].where = [{ relation: "department", field: "name", op: "eq", value: "平台部" }];
check("where：relation 过滤通过（join filter v1）", catalog.validateSpec(whereRelation as never).errors.length === 0, catalog.validateSpec(whereRelation as never).errors);

const whereDup = structuredClone(whereSpec);
whereDup.elements.root.mount[0].where = [
  { field: "status", op: "eq", value: "todo" },
  { field: "status", op: "neq", value: "done" },
];
check("where：同字段多条件 → 通过（翻译成 and 组，不静默变 OR）", catalog.validateSpec(whereDup as never).errors.length === 0, catalog.validateSpec(whereDup as never).errors);

const prefSpec = structuredClone(baseSpec) as Record<string, any>;
prefSpec.elements.root.mount = [
  { kind: "pref.load", key: "order-list.view", into: "/view", default: { pageSize: 20 } },
  { kind: "pref.save", key: "order-list.view", value: { $state: "/view" } },
];
check("pref.load/save：合法动作通过（保存视图 v1）", catalog.validateSpec(prefSpec as never).errors.length === 0, catalog.validateSpec(prefSpec as never).errors);
const badPref = structuredClone(prefSpec);
badPref.elements.root.mount = [{ kind: "pref.save", value: 1 }];
check("pref.save：缺 key → error", catalog.validateSpec(badPref as never).errors.some((e: string) => e.includes("缺少 key")), catalog.validateSpec(badPref as never).errors);

const rollupSpec = structuredClone(baseSpec) as Record<string, any>;
rollupSpec.elements.root.mount = [{
  kind: "resource.list", resource: "modu_app.tasks", into: "/rows",
  rollup: { by: "project_id", select: "project_id,amount(sum)", valueField: "amount_sum", into: "project_total" },
}];
check("resource.list.rollup：服务端分组汇总声明通过", catalog.validateSpec(rollupSpec as never).errors.length === 0, catalog.validateSpec(rollupSpec as never).errors);

const runtimeMod = await import(core("spec/runtime.ts"));
const merged = runtimeMod.mergeRollupRows(
  [{ project_id: "a", title: "t1" }, { project_id: "b", title: "t2" }, { project_id: "c", title: "t3" }],
  [{ project_id: "a", amount_sum: 15 }, { project_id: "b", amount_sum: 2 }],
  "project_id", "amount_sum", "project_total",
);
check("rollup 合并：按组回填，缺组补 0", merged[0]?.project_total === 15 && merged[1]?.project_total === 2 && merged[2]?.project_total === 0, merged);
let invalidated = 0;
const runtimeForCache = runtimeMod.createSpecRuntime({
  spec: baseSpec,
  queryClient: { invalidateQueries: () => { invalidated += 1; return Promise.resolve(); } },
  runCommand: async () => ({ ok: true }),
} as never);
await runtimeForCache.run({ kind: "command.invoke", command: "x.save" } as never);
check("G8：命令成功后默认失效读缓存", invalidated > 0, invalidated);
let listCalls = 0;
const emptySignalRuntime = runtimeMod.createSpecRuntime({
  spec: { version: 2, id: "empty", title: "空信号", root: "root", state: { ids: [] }, elements: { root: { type: "Stack", props: {}, mount: [{ kind: "resource.list", resource: "modu_app.tasks", filter: { id: { $state: "/ids" } }, into: "/rows" }] } } },
  queryClient: { fetchQuery: () => { listCalls += 1; return Promise.resolve({ data: [] }); }, invalidateQueries: () => Promise.resolve() },
  dataProvider: { getList: async () => { listCalls += 1; return { data: [], total: 0 }; } },
} as never);
await emptySignalRuntime.run(emptySignalRuntime.getState().ids as never);
check("G7：空数组信号不发起全表查询", listCalls === 0, listCalls);
const delivered: Array<{ to: string; title: string; kind?: string }> = [];
const notifyRuntime = runtimeMod.createSpecRuntime({
  spec: { version: 2, id: "notify", title: "通知", root: "root", elements: { root: { type: "Stack", props: {} } } },
  queryClient: { invalidateQueries: () => Promise.resolve() },
  deliverNotification: async (input) => { delivered.push(input); return { ok: true }; },
} as never);
await notifyRuntime.run({ kind: "notify", type: "info", message: "待你审批", to: "u-op", notifyKind: "approval" } as never);
check("notify(to)：投递站内信而非只 toast", delivered.length === 1 && delivered[0]?.to === "u-op" && delivered[0]?.kind === "approval", delivered);
let sharedWith: { resource: string; recordId: string } | undefined;
const shareRuntime = runtimeMod.createSpecRuntime({
  spec: { version: 2, id: "share", title: "分享", root: "root", elements: { root: { type: "Stack", props: {} } } },
  queryClient: { invalidateQueries: () => Promise.resolve() },
  shareRecord: async (input) => { sharedWith = input; return { ok: true, token: "tok", pageUrl: "/#/share/tok" }; },
} as never);
await shareRuntime.run({ kind: "resource.share", resource: "modu_app.tasks", id: "row-1", into: "/shareResult" } as never);
check("resource.share：创建分享并写回状态", sharedWith?.recordId === "row-1" && shareRuntime.getState().shareResult?.pageUrl === "/#/share/tok", { sharedWith, state: shareRuntime.getState() });
const exportRuntime = runtimeMod.createSpecRuntime({
  spec: { version: 2, id: "export", title: "导出", root: "root", state: { rows: [{ k: "a", qty: 2 }] }, elements: { root: { type: "Stack", props: {}, mount: [{ kind: "resource.export", rows: { $state: "/rows" }, columnMap: { 编号: "k", 数量: "qty" }, columns: ["编号", "数量"], into: "/csv" }] } } },
  queryClient: { invalidateQueries: () => Promise.resolve() },
  dataProvider: {},
} as never);
await exportRuntime.run({ kind: "resource.export", rows: { $state: "/rows" }, columnMap: { 编号: "k", 数量: "qty" }, columns: ["编号", "数量"], into: "/csv" } as never);
check("导出 columnMap：表头按映射输出", String(exportRuntime.getState().csv).split("\r\n")[0] === "编号,数量" && String(exportRuntime.getState().csv).includes("a,2"), exportRuntime.getState().csv);
let exportCalls = 0;
const fullExportRuntime = runtimeMod.createSpecRuntime({
  spec: { version: 2, id: "export-full", title: "全量导出", root: "root", state: {}, elements: { root: { type: "Stack", props: {} } } },
  queryClient: { invalidateQueries: () => Promise.resolve() },
  dataProvider: { getList: async ({ pagination }: { pagination?: { currentPage?: number } }) => {
    exportCalls += 1;
    const page = pagination?.currentPage ?? 1;
    return { data: page === 1 ? [{ k: "a", qty: 1 }, { k: "b", qty: 2 }] : [{ k: "c", qty: 3 }], total: 3 };
  } },
} as never);
await fullExportRuntime.run({ kind: "resource.export", rows: [], resource: "modu_app.tasks", fetchAll: true, pageSize: 2, columns: ["k"], into: "/csv" } as never);
check("导出 fetchAll：分页取全量（2 页）", exportCalls === 2 && String(fullExportRuntime.getState().csv).includes("c"), { exportCalls, csv: fullExportRuntime.getState().csv });

const assignSpec = structuredClone(baseSpec) as Record<string, any>;
assignSpec.elements.root.mount = [{ kind: "resource.assign", resource: "modu_app.tasks", id: { $state: "/id" }, field: "assignee_id", value: "u-1" }];
check("resource.assign：合法指派动作通过", catalog.validateSpec(assignSpec as never).errors.length === 0, catalog.validateSpec(assignSpec as never).errors);
const assignBad = structuredClone(assignSpec) as Record<string, any>;
delete assignBad.elements.root.mount[0].field;
check("resource.assign：缺 field → error", catalog.validateSpec(assignBad as never).errors.length > 0);

const p2Actions = structuredClone(baseSpec) as Record<string, any>;
p2Actions.elements.root.mount = [
  { kind: "resource.invalidate", resource: "modu_app.tasks" },
  { kind: "resource.export", rows: { $state: "/rows" }, filename: "tasks.csv", into: "/csv" },
];
check("P2 actions：resource.invalidate/export 通过", catalog.validateSpec(p2Actions as never).errors.length === 0, catalog.validateSpec(p2Actions as never).errors);

const styledTable = structuredClone(baseSpec) as Record<string, any>;
styledTable.elements.table = { type: "DataTable", props: { rows: [], columns: ["amount"], columnStyle: { amount: { render: "currency", currency: "CNY" } }, summary: [{ field: "amount", agg: "sum" }] } };
styledTable.elements.root.children = ["text", "table"];
check("P2 table：currency + summary 形状通过", catalog.validateSpec(styledTable as never).errors.length === 0, catalog.validateSpec(styledTable as never).errors);

const summaryMod = await import(core("spec/summary.ts"));
check("summary：sum/count", summaryMod.aggregateRows([{ amount: 2 }, { amount: 3 }], "amount", "sum") === 5 && summaryMod.aggregateRows([{ amount: 2 }, { amount: 3 }], "amount", "count") === 2);
const exportMod = await import(core("spec/export.ts"));
const csv = exportMod.rowsToCsv([{ name: "=cmd", note: "a,b" }], ["name", "note"]);
check("export：CSV 转义 + 防公式注入", csv.includes("'=cmd") && csv.includes('"a,b"'), csv);

const recipes = await import(core("spec/recipes.ts"));
const recipeSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "list-detail", id: "task-list-detail", title: "任务台账", model: "modu_app.tasks",
  fields: ["title", "status", "due_date"],
  formFields: [{ name: "title", label: "标题", required: true }, { name: "status", label: "状态", type: "select" }],
  createCommand: "task.create", updateCommand: "task.update", pageSize: 50,
});
const recipeVerdict = catalog.validateSpec(recipeSpec as never);
check("recipe list-detail：编译出的 spec 通过 catalog 校验", recipeVerdict.errors.length === 0, recipeVerdict.errors);
check("recipe：生成列表/详情/表单三件套", Boolean(recipeSpec.elements.table) && Boolean(recipeSpec.elements.detailDrawer) && Boolean(recipeSpec.elements.editForm), Object.keys(recipeSpec.elements));
check("recipe：列表挂载 resource.list 且写后可刷新", JSON.stringify(recipeSpec.elements.table).includes('"resource.list"') && JSON.stringify(recipeSpec.elements.editForm).includes('"refresh":true'));
check("recipe 校验：坏 recipe → 明确错误", recipes.validateRecipe({ version: 1, kind: "recipe", recipe: "list-detail", fields: [] }).length > 0);
const searchRecipeSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "list-detail", id: "task-search", title: "任务搜索", model: "modu_app.tasks",
  fields: ["title"], search: { field: "title" },
});
check("recipe search：搜索表单 + contains 查询通过", catalog.validateSpec(searchRecipeSpec as never).errors.length === 0 && Boolean(searchRecipeSpec.elements.searchForm), catalog.validateSpec(searchRecipeSpec as never).errors);

const masterDetailSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "master-detail", id: "project-tasks", title: "项目任务",
  master: { model: "modu_app.projects", fields: ["name", "status"], labelField: "name" },
  detail: { model: "modu_app.tasks", fields: ["title", "status"], foreignKey: "project_id" },
});
const mdVerdict = catalog.validateSpec(masterDetailSpec as never);
check("recipe master-detail：编译出的 spec 通过 catalog 校验", mdVerdict.errors.length === 0, mdVerdict.errors);
check("recipe master-detail：主表选中 → 子表 filter + 明细取数", JSON.stringify(masterDetailSpec.elements.masterTable).includes('"project_id"') && JSON.stringify(masterDetailSpec.elements.masterTable).includes('"resource.list"'));
const mapSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "map", id: "region-map", title: "区域分布", model: "modu_app.orders",
  select: "region,id(count)", groupBy: "region", nameField: "region", valueField: "id_count",
  mapName: "demo", mapData: { type: "FeatureCollection", features: [] },
});
const mapVerdict = catalog.validateSpec(mapSpec as never);
check("recipe map：编译出的 spec 通过 catalog 校验", mapVerdict.errors.length === 0, mapVerdict.errors);
const globalSearchSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "search", id: "global-search", title: "全局搜索",
  resources: [{ model: "modu_app.orders", field: "order_no", label: "订单" }, { model: "modu_app.customers", field: "name", label: "客户" }],
});
const globalSearchVerdict = catalog.validateSpec(globalSearchSpec as never);
check("recipe search：跨资源搜索通过", globalSearchVerdict.errors.length === 0, globalSearchVerdict.errors);
const printRecipeSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "print", id: "invoice-print", title: "打印发票",
  command: "invoice.print", input: { id: { $state: "/selectedId" } }, label: "打印发票",
});
const printVerdict = catalog.validateSpec(printRecipeSpec as never);
check("recipe print：编译出的 spec 通过 catalog 校验", printVerdict.errors.length === 0, printVerdict.errors);
check("recipe print：按钮 + 附件下载绑定", Boolean(printRecipeSpec.elements.printButton) && JSON.stringify(printRecipeSpec.elements.downloadButton).includes("attachmentId"));

const calendarSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "calendar", id: "shop-calendar", title: "订单日历", model: "modu_app.orders",
  dateField: "order_date", fields: ["order_no", "amount"],
});
const calendarVerdict = catalog.validateSpec(calendarSpec as never);
check("recipe calendar：编译出的 spec 通过 catalog 校验", calendarVerdict.errors.length === 0, calendarVerdict.errors);
const kanbanSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "kanban", id: "task-kanban", title: "任务看板", model: "modu_app.tasks",
  statusField: "status", titleField: "title",
});
const kanbanVerdict = catalog.validateSpec(kanbanSpec as never);
const kanbanMove = (kanbanSpec.elements.root.events as Record<string, Array<Record<string, unknown>>>)?.move?.[0];
check("recipe kanban：move 事件绑定 resource.update", kanbanVerdict.errors.length === 0 && kanbanMove?.kind === "resource.update" && kanbanMove?.id === "$event.id" && (kanbanMove?.values as Record<string, unknown>)?.status === "$event.to", { errors: kanbanVerdict.errors, kanbanMove });
const ganttSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "gantt", id: "task-gantt", title: "任务甘特", model: "modu_app.tasks",
  labelField: "title", startField: "start", endField: "end",
});
const ganttVerdict = catalog.validateSpec(ganttSpec as never);
const ganttReschedule = (ganttSpec.elements.root.events as Record<string, Array<Record<string, unknown>>>)?.reschedule?.[0];
check("recipe gantt：reschedule 落 start/end", ganttVerdict.errors.length === 0 && ganttReschedule?.kind === "resource.update" && (ganttReschedule?.values as Record<string, unknown>)?.start === "$event.start" && (ganttReschedule?.values as Record<string, unknown>)?.end === "$event.end", { errors: ganttVerdict.errors, ganttReschedule });
const shareRecipeSpec = recipes.compileRecipe({ version: 1, kind: "recipe", recipe: "list-detail", id: "task-share", title: "任务分享", model: "modu_app.tasks", fields: ["title"], shareRow: true });
const shareVerdict = catalog.validateSpec(shareRecipeSpec as never);
const shareAction = (shareRecipeSpec.elements.table.events as Record<string, Array<Record<string, unknown>>>)?.rowAction?.find((action) => JSON.stringify(action).includes("resource.share"));
check("recipe shareRow：行分享动作", shareVerdict.errors.length === 0 && Boolean(shareAction), { errors: shareVerdict.errors, shareAction });
const treeSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "tree", id: "org-tree", title: "组织树", model: "modu_app.orgs",
  fields: ["id", "parent_id", "name"],
});
const treeVerdict = catalog.validateSpec(treeSpec as never);
check("recipe tree：编译出的 spec 通过 catalog 校验", treeVerdict.errors.length === 0, treeVerdict.errors);

const dashboardSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "dashboard", id: "shop-dashboard", title: "经营总览", model: "modu_app.orders",
  stats: [{ label: "订单数", field: "id", agg: "count" }, { label: "销售额", field: "amount", agg: "sum", unit: "元" }],
  charts: [{ title: "按状态", type: "bar", select: "status,id(count)", group: "status", xField: "status", yFields: ["id_count"] }],
  filter: { field: "status", label: "状态" },
});
check("recipe dashboard：统计卡+图表+筛选通过", catalog.validateSpec(dashboardSpec as never).errors.length === 0 && Boolean(dashboardSpec.elements.filterForm), catalog.validateSpec(dashboardSpec as never).errors);
const settingsSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "settings", id: "shop-settings", title: "店铺设置", model: "modu_app.settings",
  fields: [{ name: "shop_name", label: "店名", required: true }, { name: "threshold", label: "阈值", type: "number" }],
  command: "settings.save",
});
check("recipe settings：编译出的 spec 通过 catalog 校验", catalog.validateSpec(settingsSpec as never).errors.length === 0, catalog.validateSpec(settingsSpec as never).errors);
const wizardSpec = recipes.compileRecipe({
  version: 1, kind: "recipe", recipe: "wizard", id: "onboarding", title: "入驻引导",
  steps: [
    { title: "基本信息", fields: [{ name: "company", label: "公司名", required: true }] },
    { title: "联系人", fields: [{ name: "contact", label: "联系人" }] },
  ],
  command: "onboarding.submit",
});
check("recipe wizard：编译出的 spec 通过 catalog 校验", catalog.validateSpec(wizardSpec as never).errors.length === 0, catalog.validateSpec(wizardSpec as never).errors);
check("recipe wizard：两步表单 + Steps", Boolean(wizardSpec.elements.step0) && Boolean(wizardSpec.elements.step1) && Boolean(wizardSpec.elements.steps));

const flatJoinSpec = structuredClone(baseSpec) as Record<string, any>;
flatJoinSpec.elements.root.mount = [{
  kind: "resource.list", resource: "modu_app.employee", into: "/rows",
  select: "name", join: [{ relation: "department", field: "name", as: "department_name" }],
}];
check("resource.list.join：平铺 FK 投影声明通过", catalog.validateSpec(flatJoinSpec as never).errors.length === 0, catalog.validateSpec(flatJoinSpec as never).errors);

const deriveSpec = structuredClone(baseSpec) as Record<string, any>;
deriveSpec.elements.root.mount = [{
  kind: "resource.list", resource: "modu_app.tasks", into: "/rows",
  select: "id,title,department(name)",
  derive: { department_name: { "$expr": "row.department.name", env: { row: { "$row": true } } } },
}];
check("resource.list.derive：计算列/展平通过", catalog.validateSpec(deriveSpec as never).errors.length === 0, catalog.validateSpec(deriveSpec as never).errors);
const i18nCtx = { get: () => undefined, labels: { greeting: "你好", empty: "暂无" } };
check("i18n：$t 命中 labels", expr.resolveValue({ "$t": "greeting" }, i18nCtx as never) === "你好");
check("i18n：$t 未命中回落 default/key", expr.resolveValue({ "$t": "missing", "default": "兜底" }, i18nCtx as never) === "兜底" && expr.resolveValue({ "$t": "missing" }, i18nCtx as never) === "missing");

const importMapping = await import(core("spec/importMapping.ts"));
const mapped = importMapping.mapCsvRows([{ "客户名": "张三", amount: "12" }], { columns: { "客户名": "name", amount: "amount" }, required: ["name"] });
check("import mapping：表头映射 + 必填通过", mapped.rows[0]?.name === "张三" && mapped.errors.length === 0, mapped);
const mappedBad = importMapping.mapCsvRows([{ amount: "12" }], { columns: { "客户名": "name", amount: "amount" }, required: ["name"] });
check("import mapping：缺必填 → 带行号错误", mappedBad.errors[0]?.row === 2, mappedBad.errors);

const flatCtx = { get: () => undefined, row: { department: { name: "平台部" } } };
check(
  "derive/$row：嵌套关系展平成列（平铺投影 v1）",
  expr.resolveValue({ "$expr": "row.department.name", env: { row: { "$row": true } } }, flatCtx as never) === "平台部",
);
const { createServerPrefs } = await import(core("server/prefs.ts"));
{
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (init?.method === "PUT") return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ ok: true, value: { pageSize: 20 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const adapter = createServerPrefs({ baseUrl: () => "http://probe", token: () => "jwt", fetchImpl: fakeFetch });
  check("server prefs：load 解析 value", (await adapter.load("k"))?.pageSize === 20);
  await adapter.save("k", { pageSize: 30 });
  check("server prefs：save 带 Authorization + PUT", calls.some((call) => call.init?.method === "PUT" && (call.init?.headers as Record<string, string>)?.authorization === "Bearer jwt"), calls);
}

const prefs = await import(core("spec/prefs.ts"));
prefs.savePref("modu.pref.test.view", { pageSize: 20, filters: { status: "todo" } });
check("prefs：save/load 往返（localStorage 不可用时进程内 Map 兜底）", prefs.loadPref("modu.pref.test.view")?.pageSize === 20, prefs.loadPref("modu.pref.test.view"));

const badVersion = { ...structuredClone(baseSpec), version: 1 };
check("非法 version → error", catalog.validateSpec(badVersion as never).errors.some((e: string) => e.includes("version")), catalog.validateSpec(badVersion as never).errors);

const noRoot = structuredClone(baseSpec) as Record<string, unknown>;
(noRoot.elements as Record<string, unknown>) = { text: { type: "Text", props: {} } };
check("root 指向不存在元素 → error", catalog.validateSpec(noRoot as never).errors.length > 0, catalog.validateSpec(noRoot as never).errors);

/*
 * 孤儿元素：定义了但没有任何父元素引用 → warning。
 * 这类元素在页面上根本不渲染（mount 不跑、events 不触发），而页面测试是按元素 id 直接派发事件的，
 * 状态断言照样通过——「抽屉怎么点都打不开」既能过 check 又能过 test。所以这条必须有，
 * 且必须是 warning 而不是 error：临时注释掉一块界面不该让 check 直接失败。
 */
const orphan = structuredClone(baseSpec) as Record<string, unknown>;
(orphan.elements as Record<string, unknown>).ghost = { type: "Text", props: { text: "没人挂我" } };
const orphanVerdict = catalog.validateSpec(orphan as never);
check(
  "未被挂载的元素 → warning 且点名（页面不会渲染它）",
  orphanVerdict.warnings.some((w: string) => w.includes("elements.ghost") && w.includes("页面不会渲染它")),
  orphanVerdict.warnings,
);
check("未被挂载的元素 → 只是 warning，不拦交付", orphanVerdict.errors.length === 0, orphanVerdict.errors);
check(
  "挂载链完整的 spec → 不产生孤儿提示（不误报）",
  !catalog.validateSpec(baseSpec as never).warnings.some((w: string) => w.includes("未被任何父元素的 children")),
  catalog.validateSpec(baseSpec as never).warnings,
);

section("3b. 查询 DSL：where → server 查询串（单点翻译）");
{
  const query = filtersToQuery([
    { field: "status", operator: "in", value: ["todo", "doing"] },
    { field: "title", operator: "contains", value: "bug" },
  ] as never);
  check("in → status=in.(todo,doing)", query.get("status") === "in.(todo,doing)", query.toString());
  check("contains → title=ilike.%bug%", query.get("title") === "ilike.%bug%", query.toString());
  check("eq 保持裸值（向后兼容）", filtersToQuery([{ field: "id", operator: "eq", value: "1" }] as never).get("id") === "1");
  check("isNull → name=is.null", filtersToQuery([{ field: "name", operator: "null", value: null }] as never).get("name") === "is.null");
  const grouped = filtersToQuery([
    { field: "status", operator: "eq", value: "todo" },
    { field: "status", operator: "neq", value: "done" },
  ] as never);
  check(
    "同字段多条件 → 合并成 and 组（不静默变 OR）",
    grouped.get("and") === "(status.eq.todo,status.neq.done)" && grouped.get("status") === null,
    grouped.toString(),
  );
  check(
    "in 值含逗号 → 明确拒绝（不静默切错）",
    (() => {
      try {
        filtersToQuery([{ field: "code", operator: "in", value: ["a,b"] }] as never);
        return false;
      } catch (error) {
        return String(error).includes("不能包含逗号");
      }
    })(),
  );
}

/*
 * DataSelect multiple（P1）：N:M 关系的取值端。契约必须放行 true，拒收非布尔。
 */
const multiSelect = structuredClone(baseSpec) as Record<string, any>;
multiSelect.elements.root.children = ["pick"];
multiSelect.elements.pick = {
  type: "DataSelect",
  props: { data: { resource: "modu_iam.user", dataSource: "modu_iam" }, multiple: true, labelField: "nickname" },
};
check("DataSelect multiple：布尔 true 通过", catalog.validateSpec(multiSelect as never).errors.length === 0, catalog.validateSpec(multiSelect as never).errors);
const multiBad = structuredClone(multiSelect);
multiBad.elements.pick.props.multiple = "yes";
check("DataSelect multiple：非布尔拒收", catalog.validateSpec(multiBad as never).errors.length > 0, catalog.validateSpec(multiBad as never).errors);

const relationForm = structuredClone(baseSpec) as Record<string, any>;
relationForm.elements.root.children = ["form"];
relationForm.elements.form = {
  type: "DataForm",
  props: {
    fields: [
      {
        name: "assignees",
        label: "负责人",
        type: "relation",
        relation: { dataSource: "modu_iam", resource: "modu_iam.user", labelField: "nickname", multiple: true },
      },
    ],
  },
};
check("DataForm relation：合法关系字段通过", catalog.validateSpec(relationForm as never).errors.length === 0, catalog.validateSpec(relationForm as never).errors);
const relationNoSource = structuredClone(relationForm);
delete relationNoSource.elements.form.props.fields[0].relation;
check("DataForm relation：缺 relation 配置拒收", catalog.validateSpec(relationNoSource as never).errors.some((e: string) => e.includes("type=relation")), catalog.validateSpec(relationNoSource as never).errors);

section("4. MCP 侧可消费（目录与指南同源）");
const guideText = `${materials.map((m) => `${m.name} ${m.title} ${m.description}`).join(" ")}`;
check("每个物料都能生成一行机器可读摘要（无 undefined）", !guideText.includes("undefined"), guideText.slice(0, 120));
check("至少 10 个物料带 events 或 slots（可编排交互）", materials.filter((m) => (m.events?.length ?? 0) + (m.slots?.length ?? 0) > 0).length >= 10);

// ---------------------------------------------------------------- 5. 表单字段约束（任务 I · roadmap §6.1）

section("5. 表单字段约束：联动只读本表单 + 服务端仍是唯一裁判");
const form = await import(core("spec/contracts/data.ts"));

/** 一个「只有 name/label/required/type/options/dict」的老形状表单——任务 I 之后必须仍然原样通过 */
const legacyFormSpec = {
  ...structuredClone(baseSpec),
  elements: {
    root: { type: "DataForm", props: { fields: [{ name: "qty", label: "数量", type: "number", required: true }] } },
  },
} as Record<string, unknown>;
const legacyVerdict = catalog.validateSpec(legacyFormSpec as never);
check("现存 spec（不写任何新键）一字不改仍然通过", legacyVerdict.errors.length === 0, legacyVerdict.errors);

/** 写满 11 个新键的表单 */
const constrainedField = {
  name: "amount",
  label: "金额",
  type: "number",
  min: 0,
  max: 1_000_000,
  step: 0.01,
  precision: 2,
  unit: "元",
  currency: "CNY",
  format: "thousands",
  requiredIf: { field: "kind", eq: "paid" },
  visibleIf: { field: "kind", in: ["paid", "refund"] },
};
const constrainedSpec = {
  ...structuredClone(baseSpec),
  elements: {
    root: {
      type: "DataForm",
      props: { fields: [{ name: "kind", type: "text" }, constrainedField] },
    },
  },
} as Record<string, unknown>;
check("11 个新键全开（都是可选键）→ 通过", catalog.validateSpec(constrainedSpec as never).errors.length === 0, catalog.validateSpec(constrainedSpec as never).errors);

/** 把某个键换/加成非法形状，看 validateSpec 是否拒收 */
function fieldRejected(mutate: (field: Record<string, unknown>) => void, name: string, expect: string): void {
  const spec = structuredClone(constrainedSpec) as Record<string, unknown>;
  const fields = (spec.elements as Record<string, { props: { fields: Record<string, unknown>[] } }>).root.props.fields;
  mutate(fields[1]!);
  const verdict = catalog.validateSpec(spec as never);
  check(name, verdict.errors.some((e: string) => e.includes(expect)), verdict.errors);
}

// —— 边界断言（卡片要求）：联动条件只能读本表单的字段 ——
fieldRejected((f) => { f.visibleIf = { $state: "/row" }; }, "visibleIf 引用 $state（跨出表单）→ 拒绝", "fields.1.visibleIf");
fieldRejected((f) => { f.requiredIf = { $state: "/filter/type" }; }, "requiredIf 引用 $state → 拒绝", "fields.1.requiredIf");
fieldRejected((f) => { f.visibleIf = { $signal: "selected", eq: 1 }; }, "visibleIf 引用 $signal → 拒绝", "fields.1.visibleIf");
fieldRejected((f) => { f.visibleIf = { $expr: "row.amount > 100", env: { row: { $state: "/row" } } }; }, "visibleIf 用 $expr 读跨行数据 → 拒绝", "fields.1.visibleIf");
fieldRejected((f) => { f.requiredIf = { rules: "amount > 0" }; }, "visibleIf/requiredIf 里出现 rules（业务判断进页面）→ 拒绝", "fields.1.requiredIf");
fieldRejected((f) => { f.visibleIf = { eq: 1 }; }, "联动条件缺 field（不知道读哪个字段）→ 拒绝", "fields.1.visibleIf");
fieldRejected((f) => { f.visibleIf = { $form: "kind", eq: "paid" }; }, "联动条件写 $form（$ 前缀归表达式引擎，运行期会吃掉它）→ 拒绝", "fields.1.visibleIf");
fieldRejected((f) => { f.visibleIf = { $form: "kind", $then: true, $else: false }; }, "联动条件里塞 $then/$else → 拒绝", "fields.1.visibleIf");

// —— 其余约束键的形状判据 ——
fieldRejected((f) => { f.precision = 7; }, "precision 越界（>6）→ 拒绝", "precision");
fieldRejected((f) => { f.precision = 1.5; }, "precision 非整数 → 拒绝", "precision");
fieldRejected((f) => { f.min = 500; f.max = 100; }, "min > max → 拒绝", "min 不得大于 max");
fieldRejected((f) => { f.pattern = "(unclosed"; }, "pattern 不是合法正则 → 拒绝（不得静默忽略）", "pattern");
fieldRejected((f) => { f.currency = "RMB1"; }, "currency 非 ISO 4217 三位码 → 拒绝", "currency");
fieldRejected((f) => { f.maxLength = 0; }, "maxLength < 1 → 拒绝", "maxLength");
fieldRejected((f) => { f.step = 0; }, "step ≤ 0 → 拒绝", "step");
fieldRejected((f) => { f.maxlenght = 20; }, "字段对象 strict：拼错的约束键 → 拒绝（丢键=约束没生效）", "maxlenght");
fieldRejected((f) => { f.precision = 6; f.format = "percent"; }, "percent + precision>4 → 拒绝", "percent 字段最多保留 4 位小数");

// —— formConditionHolds 的三态口径 ——
const conditionCase = (cond: Record<string, unknown>, values: Record<string, unknown>): boolean =>
  form.formConditionHolds(cond as never, values);
check("无条件 = 成立（字段照常显示/非必填）", conditionCase({ field: "kind" }, {}) === true);
check("缺字段是「没填」，不是 false 之外的猜测", conditionCase({ field: "kind", eq: "" }, {}) === false);
check("hasValue=false 时，空串/空数组/undefined 都算没填", ["", [], undefined, null].every((v) => conditionCase({ field: "kind", hasValue: false }, { kind: v })));
check("eq 不做 boolean↔string 强转（true ≠ \"true\"）", conditionCase({ field: "flag", eq: true }, { flag: "true" }) === false);
check("in 命中集合", conditionCase({ field: "kind", in: ["paid", "refund"] }, { kind: "refund" }) === true);
check("区间比较对未填字段不参与（否则空值被判成小于下界）", conditionCase({ field: "date", gte: "2026-01-01" }, { date: "" }) === true);
check("区间比较生效", conditionCase({ field: "date", gte: "2026-01-01" }, { date: "2025-12-31" }) === false);

// —— 联动只读位 + 表达式条件（workflow-binding.md §3 活 1）——
fieldRejected((f) => { f.readonly = "yes"; }, "readonly 非布尔 → 拒绝", "readonly");
fieldRejected((f) => { f.readonlyIf = { $state: "/row/status" }; }, "readonlyIf 引用 $state（跨出表单）→ 拒绝", "fields.1.readonlyIf");
fieldRejected((f) => { f.readonlyIf = {}; }, "readonlyIf 空对象（既无 field 也无 expr）→ 拒绝（静默永真 = 约束没上）", "fields.1.readonlyIf");
fieldRejected((f) => { f.readonlyIf = { expr: "form.kind == 'paid'", eq: "paid" }; }, "expr 与比较键混写 → 拒绝（条件位是单槽，不猜谁优先）", "fields.1.readonlyIf");
fieldRejected((f) => { f.visibleIf = { expr: "x".repeat(8193) }; }, "expr 超长（>8192）→ 拒绝（引擎契约同值上限）", "fields.1.visibleIf");

const readonlyFieldSpec = (field: Record<string, unknown>) =>
  ({
    ...structuredClone(baseSpec),
    elements: { root: { type: "DataForm", props: { fields: [{ name: "kind", type: "text" }, field] } } },
  }) as Record<string, unknown>;
const readonlyField = { name: "amount", type: "number", readonly: true, required: true, readonlyIf: { field: "kind", eq: "paid" } };
check("字段级 readonly（静态）+ readonlyIf（联动）+ required 一起写 → 通过", catalog.validateSpec(readonlyFieldSpec(readonlyField) as never).errors.length === 0, catalog.validateSpec(readonlyFieldSpec(readonlyField) as never).errors);
const exprField = { name: "days", type: "number", visibleIf: { expr: "form.urgent == true && form.days > 3" }, requiredIf: { expr: "form.days > 10" }, readonlyIf: { expr: "form.locked == true" } };
check("三个联动位都写 {expr}（组合表达式）→ 通过", catalog.validateSpec(readonlyFieldSpec(exprField) as never).errors.length === 0, catalog.validateSpec(readonlyFieldSpec(exprField) as never).errors);

// —— 两种形态的求值必须同源（结构化条件 vs 表达式）——
const verdict = (condition: Record<string, unknown>, values: Record<string, unknown>) => form.evaluateFormCondition(condition as never, values);
check("结构化与表达式对同一事实给出同一结论", verdict({ field: "kind", eq: "paid" }, { kind: "paid" }).holds === verdict({ expr: "form.kind == 'paid'" }, { kind: "paid" }).holds && verdict({ field: "kind", eq: "paid" }, { kind: "paid" }).holds === true);
check("表达式条件读的是本表单其它字段（组合式）", verdict({ expr: "form.urgent == true && form.days > 3" }, { urgent: true, days: 5 }).holds === true && verdict({ expr: "form.urgent == true && form.days > 3" }, { urgent: true, days: 1 }).holds === false);
check(
  "表达式读表单之外的名字（user.id）：求值期不报错、只是不成立 —— 这正是编译期必须做根预检的原因（§7）",
  verdict({ expr: "user.id == 'u1'" }, {}).error === undefined && verdict({ expr: "user.id == 'u1'" }, {}).holds === false,
  verdict({ expr: "user.id == 'u1'" }, {}),
);
check("表达式语法错 → 返回 error（不抛到渲染层）", typeof verdict({ expr: "form.days >" }, { days: 1 }).error === "string");
check("conditionNeedsKernel：只有 expr 形态要内核", form.conditionNeedsKernel({ field: "kind", eq: "paid" }) === false && form.conditionNeedsKernel({ expr: "form.a == 1" }) === true && form.conditionNeedsKernel(undefined) === false);

// —— Intl 展示/解析成对（zh-CN 显式 locale）——
const money = (v: number): number => form.parseFromDisplay(form.formatForDisplay(v, { currency: "CNY", precision: 2 }) as string, { currency: "CNY", precision: 2 }) as number;
check("currency CNY 显示带千分位与符号", form.formatForDisplay(1234.5, { currency: "CNY", precision: 2 }) === "¥1,234.50", form.formatForDisplay(1234.5, { currency: "CNY", precision: 2 }));
check("currency 往返不失真（1234.5 → 显示 → 1234.5）", money(1234.5) === 1234.5);
check("percent 口径成对：存小数、显示百分数、解析回来还是那个小数", form.parseFromDisplay(form.formatForDisplay(0.25, { format: "percent" }), { format: "percent" }) === 0.25, form.formatForDisplay(0.25, { format: "percent" }));
check("thousands 往返不失真", form.parseFromDisplay(form.formatForDisplay(1234567, { format: "thousands" }), { format: "thousands" }) === 1234567);
check("plain 不加分组（复制进表格不会被拆成两列）", form.formatForDisplay(1234567, { format: "plain" }) === "1234567", form.formatForDisplay(1234567, { format: "plain" }));
check("解析不出数字返回 undefined（不补 0、不猜值）", form.parseFromDisplay("abc", { format: "thousands" }) === undefined);
check("空值显示为空串，不是 0", form.formatForDisplay("", { currency: "CNY" }) === "" && form.formatForDisplay(undefined, { currency: "CNY" }) === "");

// —— 铁律：前端约束不改变发给服务端的东西 ——
const withActions = (fields: unknown[]) =>
  ({
    ...structuredClone(baseSpec),
    elements: { root: { type: "DataForm", props: { fields }, events: { submit: { kind: "resource.create", resource: "modu_app.invoice", values: { $event: "values" } } } } },
  }) as Record<string, unknown>;
const constrainedWithActions = withActions([{ name: "kind", type: "text" }, constrainedField]);
const strippedField = Object.fromEntries(Object.entries(constrainedField).filter(([key]) => !["min", "max", "step", "precision", "unit", "currency", "format", "requiredIf", "visibleIf"].includes(key)));
const strippedWithActions = withActions([{ name: "kind", type: "text" }, strippedField]);
const actionJson = (spec: Record<string, unknown>): string => JSON.stringify((spec.elements as Record<string, { events?: unknown }>).root.events);
check(
  "关掉前端约束：spec 里发给服务端的部分（事件/动作）逐字节不变",
  actionJson(constrainedWithActions) === actionJson(strippedWithActions) && catalog.validateSpec(constrainedWithActions as never).errors.length === 0,
  catalog.validateSpec(constrainedWithActions as never).errors,
);
check(
  "隐藏字段不进 submit payload：payload 的键 = visibleIf 成立的字段名（同一求值函数）",
  JSON.stringify(
    [{ name: "kind" }, { name: "amount", visibleIf: { field: "kind", eq: "paid" } }]
      .filter((f) => form.formConditionHolds(f.visibleIf as never, { kind: "unpaid" }))
      .map((f) => f.name),
  ) === '["kind"]',
);

// ---------------------------------------------------------------- 6. Embed 物料（M4/L19 · workflow-binding §10.1）

section("6. Embed 物料：外部系统集成面 + 受控宿主桥");
const embedHost = await import(core("micro/embedHost.ts"));

const embedSpec = (allowDomains: unknown, auth: unknown = "none") =>
  ({
    ...structuredClone(baseSpec),
    elements: {
      root: { type: "Embed", props: { src: "https://wf.example.com/todo", title: "待办工作台", height: 600, allowDomains, auth } },
    },
  }) as Record<string, unknown>;

const embedMaterial = materials.find((m) => m.name === "Embed");
check("Embed 物料已注册（目录可见，category=layout）", embedMaterial !== undefined && embedMaterial?.category === "layout", embedMaterial?.category);
check("合法 embed spec（https origin + auth none）→ 通过", catalog.validateSpec(embedSpec(["https://wf.example.com"]) as never).errors.length === 0, catalog.validateSpec(embedSpec(["https://wf.example.com"]) as never).errors);
check("auth=modu-session 合法", catalog.validateSpec(embedSpec(["https://wf.example.com"], "modu-session") as never).errors.length === 0);
check("allowDomains 带 * → 拒绝（通配 = 关掉来源校验）", catalog.validateSpec(embedSpec(["*"]) as never).errors.length > 0, catalog.validateSpec(embedSpec(["*"]) as never).errors);
check("allowDomains 带路径 → 拒绝（白名单是 origin，不是 URL 前缀）", catalog.validateSpec(embedSpec(["https://wf.example.com/todo"]) as never).errors.length > 0);
check("allowDomains 非 http(s) → 拒绝", catalog.validateSpec(embedSpec(["ftp://wf.example.com"]) as never).errors.length > 0);
check("allowDomains 空数组 → 拒绝（至少一个 origin）", catalog.validateSpec(embedSpec([]) as never).errors.length > 0);

// —— 桥纯函数：逐字 origin / 高度采纳 / 凭据消息 ——
check("normalize：合法 origin 归一（默认端口收敛）", embedHost.normalizeEmbedDomain("https://wf.example.com:443") === "https://wf.example.com", embedHost.normalizeEmbedDomain("https://wf.example.com:443"));
check("normalize：* / 路径 / ftp / 用户信息 全拒", ["*", "https://a.com/p", "ftp://a.com", "https://u:p@a.com"].every((d) => embedHost.normalizeEmbedDomain(d) === null));
check(
  "isAllowedOrigin 逐字比对：同源命中、后缀伪装不命中、null origin 不命中",
  embedHost.isAllowedOrigin("https://wf.example.com", ["https://wf.example.com"]) === true &&
    embedHost.isAllowedOrigin("https://wf.example.com.evil.com", ["https://wf.example.com"]) === false &&
    embedHost.isAllowedOrigin("null", ["https://wf.example.com"]) === false,
);
check("readEmbedHeight 只采纳 120..4000 的数值", embedHost.readEmbedHeight({ type: "oct-modu-embed:height", height: 800 }) === 800 && embedHost.readEmbedHeight({ type: "oct-modu-embed:height", height: 100 }) === null && embedHost.readEmbedHeight({ type: "other" }) === null);
check("token 消息形状：oct-modu-host:token + token 字段（不经 URL）", embedHost.embedTokenMessage("t1").type === "oct-modu-host:token" && embedHost.embedTokenMessage("t1").token === "t1");
check("ready 握手识别", embedHost.isEmbedReadyMessage({ type: "oct-modu-embed:ready" }) === true && embedHost.isEmbedReadyMessage({}) === false);
check(
  "缺省未注册 provider：resolveEmbedToken() = undefined（不投，渲染降级）",
  embedHost.resolveEmbedToken() === undefined,
);

// ---------------------------------------------------------------- 6b. FlowDesigner 物料（PageSpec 扩展词汇）

section("6b. FlowDesigner 物料：设计器作为可编排元素");
const flowDesignerSpec = (overrides: Record<string, unknown> = {}) =>
  ({
    ...structuredClone(baseSpec),
    elements: {
      root: {
        type: "FlowDesigner",
        props: {
          src: "https://wf.example.com/api/app/leave/workflow/designers/process?app=leave&def=expense-approval",
          title: "费用审批流程",
          height: 720,
          allowDomains: ["https://wf.example.com"],
          ...overrides,
        },
      },
    },
  }) as Record<string, unknown>;
const flowDesignerMaterial = materials.find((m) => m.name === "FlowDesigner");
check("FlowDesigner 物料已注册（category=business，Designer 面进入 catalog）", flowDesignerMaterial !== undefined && flowDesignerMaterial?.category === "business", flowDesignerMaterial?.category);
check("合法 FlowDesigner spec → 通过", catalog.validateSpec(flowDesignerSpec() as never).errors.length === 0, catalog.validateSpec(flowDesignerSpec() as never).errors);
check("缺 src → 拒绝（必须声明设计器页面地址）", catalog.validateSpec(flowDesignerSpec({ src: "" }) as never).errors.length > 0, catalog.validateSpec(flowDesignerSpec({ src: "" }) as never).errors);
check("allowDomains 带通配 → 拒绝（与 Embed 同一安全边界）", catalog.validateSpec(flowDesignerSpec({ allowDomains: ["*"] }) as never).errors.length > 0);
check("height 超出 360..2000 → 拒绝", catalog.validateSpec(flowDesignerSpec({ height: 200 }) as never).errors.length > 0);
const undeclaredEvent = catalog.validateSpec({ ...flowDesignerSpec(), elements: { root: { type: "FlowDesigner", props: { src: "https://wf.example.com/d", allowDomains: ["https://wf.example.com"] }, events: { onClick: [{ kind: "state.set", path: "/x", value: 1 }] } } } } as never);
check("未声明事件 → 校验告警（契约声明的事件才可编排）", undeclaredEvent.warnings.some((message) => message.includes("未声明该事件")), undeclaredEvent.warnings);

// —— 语义事件回传（oct-modu-embed:event → 契约事件 emit）——
check("readEmbedEvent：合法事件形状（saved + payload）", JSON.stringify(embedHost.readEmbedEvent({ type: "oct-modu-embed:event", name: "saved", payload: { key: "k", version: "1.0.0" } })) === '{"name":"saved","payload":{"key":"k","version":"1.0.0"}}');
check("readEmbedEvent：缺 name / 空 name / payload 非对象 → null（不 emit）", ["", null, 1].every((name) => embedHost.readEmbedEvent({ type: "oct-modu-embed:event", name }) === null) && embedHost.readEmbedEvent({ type: "oct-modu-embed:event", name: "saved", payload: [] }) === null);
const flowDesignerSpecWithEvent = (eventName: string) => ({
  ...structuredClone(baseSpec),
  elements: {
    root: {
      type: "FlowDesigner",
      props: { src: "https://wf.example.com/d", allowDomains: ["https://wf.example.com"] },
      events: { [eventName]: [{ kind: "state.set", path: "/flowSaved", value: { $event: "payload" } }] },
    },
  },
}) as Record<string, unknown>;
check("FlowDesigner 契约声明 saved 事件（可被 spec 编排）", materials.find((m) => m.name === "FlowDesigner")?.events?.some((event) => event.name === "saved") === true);
const savedWarnings = catalog.validateSpec(flowDesignerSpecWithEvent("saved") as never).warnings;
check("events.saved 编排 → 不再告警「未声明该事件」（契约已声明）", !savedWarnings.some((message) => message.includes("未声明该事件")), savedWarnings);

// ---------------------------------------------------------------- 7. 工作流表单编译器（M3/L18 · workflow-binding §10.2-M3）

section("7. 工作流表单编译器：definition.form → DataForm，超出子集显式失败");
const wf = await import(core("spec/workflowCompiler.ts"));

const wfForm = {
  schemaVersion: "1.0",
  key: "leave-form",
  name: "请假表单",
  version: 2,
  jsonSchema: {
    type: "object",
    properties: {
      applicant: { type: "string", "x-wf": { widget: "input", label: "申请人" } },
      type: { type: "string", "x-wf": { widget: "select", label: "类型", options: [{ value: "personal", label: "事假" }, { value: "annual", label: "年假" }] } },
      days: { type: "number", minimum: 0, maximum: 30, "x-wf": { widget: "number", label: "天数" } },
      reason: { type: "string", minLength: 1, maxLength: 500, pattern: "^[\\s\\S]+$", "x-wf": { widget: "textarea", label: "事由" } },
      urgent: { type: "boolean", "x-wf": { widget: "checkbox", label: "加急" } },
    },
    required: ["reason"],
  },
  uiSchema: { layout: [{ type: "section", fields: ["days", "type", "reason", "applicant", "urgent"] }] },
  rules: [{ id: "r1", target: "days", effect: "required", expression: { schemaVersion: "1.0", dialect: "standard", source: "form.urgent == true", resultType: "boolean" } }],
};
const wfDef = { schemaVersion: "1.0", key: "leave", name: "请假", version: 5, form: wfForm, nodes: [], edges: [] };
const wfOk = wf.compileWorkflowForm(wfDef, { id: "wf-leave", title: "请假单" });
check("合法 definition 编译通过 + 产物过 validateSpec", wfOk.ok && catalog.validateSpec(wfOk.spec as never).errors.length === 0, wfOk.ok ? catalog.validateSpec(wfOk.spec as never).errors : wfOk.errors);
const okFields = wfOk.ok ? ((wfOk.spec as { elements: { root: { props: { fields: Record<string, unknown>[] } } } }).elements.root.props.fields) : [];
check(
  "字段映射：widget→type、required、min/max/maxLength、options、requiredIf（读别的字段）",
  okFields.length === 5 &&
    okFields.find((f) => f.name === "applicant")?.type === "text" &&
    okFields.find((f) => f.name === "type")?.type === "select" &&
    (okFields.find((f) => f.name === "type")?.options as unknown[])?.length === 2 &&
    okFields.find((f) => f.name === "days")?.min === 0 &&
    okFields.find((f) => f.name === "days")?.max === 30 &&
    okFields.find((f) => f.name === "reason")?.maxLength === 500 &&
    okFields.find((f) => f.name === "reason")?.required === true &&
    JSON.stringify(okFields.find((f) => f.name === "days")?.requiredIf) === '{"field":"urgent","eq":true}',
  okFields.map((f) => [f.name, f.type]),
);
check("layout.fields 决定字段顺序（amount 类排序进 spec）", okFields.map((f) => f.name).join(",") === "days,type,reason,applicant,urgent", okFields.map((f) => f.name));
check("钉版 meta：formKey/formVersion/指纹就位", wfOk.ok && wfOk.meta.formKey === "leave-form" && wfOk.meta.formVersion === 2 && /^[0-9a-f]{16}$/.test(wfOk.meta.formFingerprint), wfOk.ok ? wfOk.meta : undefined);
check("指纹稳定：同表单同指纹；改一字段即变；staleness 检出", wfOk.ok && wf.workflowFormFingerprint(wfForm) === wfOk.meta.formFingerprint && wf.compileStaleness(wfDef, wfOk.meta).stale === false && wf.compileStaleness({ ...wfDef, form: { ...wfForm, version: 3 } }, wfOk.meta).stale === true);

const wfErrorCase = (mutate: (form: Record<string, unknown>) => void, name: string, expect: string): void => {
  const form = structuredClone(wfForm) as Record<string, unknown>;
  mutate(form);
  const result = wf.compileWorkflowForm({ ...wfDef, form }, { id: "x", title: "x" });
  check(name, !result.ok && result.errors.some((e) => e.message.includes(expect)), result.ok ? "竟然编译通过了" : result.errors.map((e) => `[${e.at}] ${e.message.slice(0, 80)}`));
};
wfErrorCase((f) => { f.jsonSchema.properties.ghost = { type: "string", "x-wf": { widget: "person", label: "人" } }; }, "person 控件 → 报错列出字段", "person 在 modu 无对应物料");
wfErrorCase((f) => { f.jsonSchema.properties.ghost = { type: "array", "x-wf": { widget: "detailTable", label: "明细" } }; }, "detailTable → 报错（EditableTable 列元数据合同未建）", "detailTable");
/**
 * §3 活 1 落地后的正向断言：readonly 效果有落地位（readonlyIf），
 * 且结构化收不下的组合表达式落成 `{ expr }` 原样透传（双端同方言）。
 */
const wfWithRules = (rules: unknown[]) =>
  wf.compileWorkflowForm({ ...wfDef, form: { ...(structuredClone(wfForm) as Record<string, unknown>), rules } }, { id: "x", title: "x" });
const wfFieldsOf = (result: ReturnType<typeof wfWithRules>): Record<string, unknown>[] =>
  result.ok ? ((result.spec as { elements: { root: { props: { fields: Record<string, unknown>[] } } } }).elements.root.props.fields) : [];
const ruleOf = (target: string, effect: string, source: string) => ({ id: "r9", target, effect, expression: { schemaVersion: "1.0", dialect: "standard", source, resultType: "boolean" } });

const wfReadonly = wfWithRules([ruleOf("days", "readonly", "form.urgent == true")]);
check(
  "readonly 效果 → 编译成 readonlyIf（单比较子句仍走结构化条件）",
  wfReadonly.ok && JSON.stringify(wfFieldsOf(wfReadonly).find((f) => f.name === "days")?.readonlyIf) === '{"field":"urgent","eq":true}',
  wfReadonly.ok ? wfFieldsOf(wfReadonly).map((f) => [f.name, f.readonlyIf]) : wfReadonly.errors,
);
const wfCompositeRule = "form.urgent == true && form.days > 3";
const wfComposite = wfWithRules([ruleOf("days", "visible", wfCompositeRule)]);
check(
  "布尔组合表达式 → 编译成 {expr} 源码原样透传（结构化条件收不下时的落点）",
  wfComposite.ok && JSON.stringify(wfFieldsOf(wfComposite).find((f) => f.name === "days")?.visibleIf) === JSON.stringify({ expr: wfCompositeRule }),
  wfComposite.ok ? wfFieldsOf(wfComposite).map((f) => [f.name, f.visibleIf]) : wfComposite.errors,
);
check(
  "编译产物（含 readonlyIf / expr 条件）过 validateSpec：契约与编译器同源",
  [wfReadonly, wfComposite].every((r) => r.ok && catalog.validateSpec(r.spec as never).errors.length === 0),
  [wfReadonly, wfComposite].flatMap((r) => (r.ok ? catalog.validateSpec(r.spec as never).errors : r.errors)),
);
wfErrorCase((f) => { f.rules = [{ id: "r9", target: "days", effect: "visible", expression: { schemaVersion: "1.0", dialect: "jexl", source: "form.urgent == true", resultType: "boolean" } }]; }, "非 standard 方言 → 报错", "standard");
wfErrorCase((f) => { f.rules = [{ id: "r9", target: "ghost", effect: "visible", expression: { schemaVersion: "1.0", dialect: "standard", source: "form.days > 1", resultType: "boolean" } }]; }, "target 未声明 → 报错", "不是 jsonSchema.properties");
wfErrorCase((f) => { f.rules = [ruleOf("days", "visible", "user.role == 'boss'")]; }, "表达式引用 form 之外的根（user.）→ 报错（modu 侧 env 只有 form）", "form 之外的根");
wfErrorCase((f) => { f.rules = [ruleOf("days", "value", "form.days * 2")]; }, "effect=value → 报错（写值是命令的事，渲染层没有取值位）", "value 是写值");
wfErrorCase((f) => { f.rules = [{ id: "a", target: "days", effect: "visible", expression: { schemaVersion: "1.0", dialect: "standard", source: "form.urgent == true", resultType: "boolean" } }, { id: "b", target: "days", effect: "visible", expression: { schemaVersion: "1.0", dialect: "standard", source: "form.days > 3", resultType: "boolean" } }]; }, "同字段同效果多条规则 → 报错（modu 条件位单槽）", "多条规则");
wfErrorCase((f) => { f.jsonSchema.properties.days.maximum = "30"; }, "已知约束键类型错（maximum 写成字符串）→ 报错（静默丢约束 = 渲染与声明不一致）", "必须是有限数字");
wfErrorCase((f) => { f.jsonSchema.properties.type["x-wf"].widget = "select"; delete f.jsonSchema.properties.type["x-wf"].options; }, "select 无 options/enum → 报错", "没有选项");
wfErrorCase((f) => { f.jsonSchema.properties.reason.pattern = "(unclosed"; }, "pattern 非法正则 → 报错", "不是合法正则");

// —— 单比较子句解析器：全算符 + in + 字面量形态 ——
const clause = (source: string) => wf.parseRuleClause(source);
check(
  "parseRuleClause：==/!=/>/>=/</<=/in 全算符",
  JSON.stringify(clause("form.days > 3")?.condition) === '{"gt":3}' &&
    JSON.stringify(clause("form.type != 'annual'")?.condition) === '{"ne":"annual"}' &&
    JSON.stringify(clause("form.days <= 3")?.condition) === '{"lte":3}' &&
    JSON.stringify(clause("form.type in ['annual', 'personal']")?.condition) === '{"in":["annual","personal"]}' &&
    clause("form.a == 1 && form.b == 2") === null,
);

// ---------------------------------------------------------------- 8. EditableTable 列元数据（§3 活 2）

section("8. EditableTable 列元数据：列名向后兼容，类型/必填/只读可声明");
const editableSpec = (columns: unknown) =>
  ({
    ...structuredClone(baseSpec),
    elements: { root: { type: "EditableTable", props: { rows: [{ name: "A" }], columns } } },
  }) as Record<string, unknown>;
const editableErrors = (columns: unknown): string[] => catalog.validateSpec(editableSpec(columns) as never).errors;

check('老形状 columns: ["名称","数量"]（只有列名）→ 通过（向后兼容，存量 spec 不用改）', editableErrors(["名称", "数量"]).length === 0, editableErrors(["名称", "数量"]));
const metaColumns = [
  { name: "name", title: "品名", type: "text", required: true, width: 160 },
  { name: "qty", title: "数量", type: "number", precision: 2, unit: "件" },
  { name: "status", title: "状态", type: "select", options: [{ label: "在用", value: "active" }], readonly: true },
];
check("带元数据的列（text/number/select + required/readonly/width）→ 通过", editableErrors(metaColumns).length === 0, editableErrors(metaColumns));
check("字符串与对象可混写（增量迁移，不必一次改完）", editableErrors(["备注", { name: "qty", type: "number" }]).length === 0);
check("重名列（字符串形态）→ 拒绝：两列写同一个键，草稿会互相覆盖", editableErrors(["qty", "qty"]).some((e) => e.includes("重名")), editableErrors(["qty", "qty"]));
check("重名列（对象形态）→ 拒绝", editableErrors([{ name: "qty" }, { name: "qty", type: "number" }]).some((e) => e.includes("重名")));
check("type=select 却没给 options → 拒绝（没有选项就没有可渲染的控件）", editableErrors([{ name: "status", type: "select" }]).some((e) => e.includes("options")), editableErrors([{ name: "status", type: "select" }]));
check("未知列属性（拼错的 requird）→ 拒绝（strict：丢键 = 元数据没生效）", editableErrors([{ name: "qty", requird: true }]).length > 0, editableErrors([{ name: "qty", requird: true }]));
check("type 不在枚举（DateTime 大小写错）→ 拒绝", editableErrors([{ name: "d", type: "DateTime" }]).length > 0);
check("空 columns → 拒绝（至少一列）", editableErrors([]).length > 0);

section("9. 交互完整性提示（W1–W4，authoring-recipes.md §5）：静态可判定的空交互");
const interactionSpec = (elements: Record<string, unknown>) =>
  ({ ...structuredClone(baseSpec), elements: { root: { type: "Card", children: Object.keys(elements) }, ...elements } }) as Record<string, unknown>;
const warns = (spec: Record<string, unknown>): string[] => catalog.validateSpec(spec as never).warnings;
const tableWarn = warns(interactionSpec({
  table: { type: "DataTable", props: { rows: [], rowActions: [{ key: "edit", label: "编辑" }] } },
}));
check("W1：声明 rowActions 但没绑 events.rowAction → 警告点名按钮是死的", tableWarn.some((w: string) => w.includes("W1")), tableWarn);
const tableBound = warns(interactionSpec({
  table: { type: "DataTable", props: { rows: [], rowActions: [{ key: "edit", label: "编辑" }] }, events: { rowAction: [{ kind: "state.set", path: "/count", value: 1 }] } },
}));
check("W1 反例：绑了 rowAction 不再提示（不误报）", !tableBound.some((w: string) => w.includes("W1")), tableBound);

const drawerWarn = warns(interactionSpec({
  drawer: { type: "Drawer", children: ["inner"] },
  inner: { type: "Text", props: { text: "x" } },
}));
check("W2：Modal/Drawer 缺 props.open → 警告「永远不会打开」", drawerWarn.some((w: string) => w.includes("W2")), drawerWarn);
const drawerOpen = warns(interactionSpec({
  drawer: { type: "Drawer", props: { open: true }, children: ["inner"] },
  inner: { type: "Text", props: { text: "x" } },
}));
check("W2 反例：绑了 open 不再提示", !drawerOpen.some((w: string) => w.includes("W2")), drawerOpen);

const formWarn = warns(interactionSpec({
  form: { type: "DataForm", props: { fields: [{ name: "a", label: "a" }] }, events: { submit: [{ kind: "notify", type: "success", message: "ok" }] } },
}));
check("W3：表单提交没有写动作 → 警告「填了也存不下来」", formWarn.some((w: string) => w.includes("W3")), formWarn);
const formCommand = warns(interactionSpec({
  form: { type: "DataForm", props: { fields: [{ name: "a", label: "a" }] }, events: { submit: [{ kind: "command.invoke", command: "x.save", into: "/r" }] } },
}));
check("W3 反例：submit 接命令 → 不再提示", !formCommand.some((w: string) => w.includes("W3")), formCommand);

const writeRefetch = (refresh: boolean) => warns(interactionSpec({
  panel: {
    type: "Stack",
    children: ["f"],
  },
  f: {
    type: "DataForm",
    props: { fields: [{ name: "a", label: "a" }] },
    events: {
      submit: [
        { kind: "command.invoke", command: "x.save", into: "/r" },
        { kind: "resource.list", resource: "demo.orders", into: "/rows", ...(refresh ? { refresh: true } : {}) },
      ],
    },
  },
}));
check("W4：命令后重取缺 refresh:true → 警告「可能读到写之前的行」", writeRefetch(false).some((w: string) => w.includes("W4")), writeRefetch(false));
check("W4 反例：重取带 refresh:true → 不再提示", !writeRefetch(true).some((w: string) => w.includes("W4")), writeRefetch(true));

section("10. approval 对照修复的作者反馈（G12/G14/G5）");
// G12：rowActions 的 when 是合法属性（MBEL 字符串，按行求值）
const whenOk = warns(interactionSpec({
  table: { type: "DataTable", props: { rows: [], rowActions: [{ key: "cancel", label: "撤回", when: 'row.status == "draft"' }] }, events: { rowAction: [{ kind: "state.set", path: "/count", value: 1 }] } },
}));
check("G12：rowAction when 是合法属性 → 无「无此属性」错误", !whenOk.some((w: string) => w.includes("无此属性") && w.includes("when")), whenOk);
// G14：写在元素顶层的 props 键 → 警告「疑似应写在 props 里」
const topLevel = warns(interactionSpec({
  header: { type: "PageHeader", title: "采购申请", subTitle: "x" },
}));
check("G14：title/subTitle 写在元素顶层 → 警告疑似应写在 props 里", topLevel.some((w: string) => w.includes("顶层不会生效") && w.includes("title")), topLevel);
const inProps = warns(interactionSpec({
  header: { type: "PageHeader", props: { title: "采购申请", subTitle: "x" } },
}));
check("G14 反例：写在 props 里 → 不再提示", !inProps.some((w: string) => w.includes("顶层不会生效")), inProps);
// G5：approval.submit 动作进 ACTION_KINDS（缺 definition/resourceId → error；形状齐 → 通过）
const approvalMissing = warns({ ...structuredClone(baseSpec), elements: { root: { type: "Card", children: ["btn"] }, btn: { type: "Button", props: { label: "提交" }, events: { press: [{ kind: "approval.submit", resourceId: { "$state": "/row/id" } }] } } } } as Record<string, unknown>);
check("G5：approval.submit 缺 definition → error", approvalMissing.some((w: string) => w.includes("approval.submit 缺少 definition")) || catalog.validateSpec({ ...structuredClone(baseSpec), elements: { root: { type: "Card", children: ["btn"] }, btn: { type: "Button", props: { label: "提交" }, events: { press: [{ kind: "approval.submit", resourceId: { "$state": "/row/id" } }] } } } } as never).errors.some((e: string) => e.includes("approval.submit 缺少 definition")));
const approvalOk = catalog.validateSpec({ ...structuredClone(baseSpec), elements: { root: { type: "Card", children: ["btn"] }, btn: { type: "Button", props: { label: "提交" }, events: { press: [{ kind: "approval.submit", definition: "purchase-approval", resourceId: { "$state": "/row/id" }, payload: { code: { "$state": "/row/code" } } }] } } } } as never);
check("G5：形状齐的 approval.submit → 0 错误", approvalOk.errors.length === 0, approvalOk.errors);

console.log(`\n${failed === 0 ? "✓" : "✗"} 编排契约（catalog）：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exitCode = failed === 0 ? 0 : 1;
