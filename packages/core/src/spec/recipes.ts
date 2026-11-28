/**
 * 页面配方（P2 v1）：把常见页面装配编译成 PageSpec v2。
 *
 * 为什么是「编译成既有 PageSpec」而不是新运行时：PageSpec 已经是可校验、可 diff、
 * 可回滚的唯一事实源；配方只是**编译期模板**，产出物仍走同一套 catalog 校验与运行时。
 * v1 只做 `list-detail`：列表 + 详情抽屉 + 编辑/新建弹窗 + 写后刷新。
 */
import type { PageSpecV2 } from "./types.ts";

export interface RecipeField {
  name: string;
  label?: string;
  type?: "text" | "number" | "date" | "textarea" | "select" | "switch" | "datetime" | "file";
  required?: boolean;
  /** 模型 ui.placeholder 透传（DataForm 消费） */
  placeholder?: string;
  /** 模型 ui.width 透传（表格/表单可消费） */
  width?: number;
  /** 关系字段（模型 relations 派生） */
  relation?: { resource: string; labelField?: string; valueField?: string; multiple?: boolean };
}

export interface ListDetailRecipe {
  version: 1;
  kind: "recipe";
  recipe: "list-detail";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  fields: string[];
  detailFields?: string[];
  formFields?: RecipeField[];
  createCommand?: string;
  updateCommand?: string;
  pageSize?: number;
  select?: string;
  /** 列表搜索（P2 v1）：输入 + contains 查询 */
  search?: { field: string; placeholder?: string };
  /** 行操作「分享」：创建记录分享链接（P6） */
  shareRow?: boolean;
}

export interface MasterDetailRecipe {
  version: 1;
  kind: "recipe";
  recipe: "master-detail";
  id: string;
  title: string;
  group?: string;
  description?: string;
  dataSource?: string;
  master: { model: string; fields: string[]; key?: string; labelField?: string; pageSize?: number; select?: string };
  detail: { model: string; fields: string[]; foreignKey: string; pageSize?: number; select?: string; title?: string };
}

export interface DashboardRecipe {
  version: 1;
  kind: "recipe";
  recipe: "dashboard";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  stats: Array<{ label: string; field: string; agg: "sum" | "count" | "avg" | "min" | "max"; unit?: string; precision?: number; model?: string }>;
  charts?: Array<{ title?: string; type: "bar" | "line" | "area" | "pie"; xField: string; yFields: string[]; select: string; group?: string; height?: number }>;
  /** 顶部单字段筛选（输入后重取统计卡/图表） */
  filter?: { field: string; label?: string; placeholder?: string };
}

export interface SettingsRecipe {
  version: 1;
  kind: "recipe";
  recipe: "settings";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  fields: RecipeField[];
  command: string;
  submitLabel?: string;
}

export interface WizardRecipe {
  version: 1;
  kind: "recipe";
  recipe: "wizard";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model?: string;
  dataSource?: string;
  steps: Array<{ title: string; fields: RecipeField[] }>;
  command: string;
  submitLabel?: string;
}

export interface CalendarRecipe {
  version: 1;
  kind: "recipe";
  recipe: "calendar";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  dateField: string;
  fields: string[];
  pageSize?: number;
}

export interface KanbanRecipe {
  version: 1;
  kind: "recipe";
  recipe: "kanban";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  statusField: string;
  titleField: string;
  descField?: string;
  groups?: Array<{ value: string; label?: string; color?: string }>;
  height?: number;
}

export interface GanttRecipe {
  version: 1;
  kind: "recipe";
  recipe: "gantt";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  labelField: string;
  startField: string;
  endField: string;
  progressField?: string;
  scale?: "day" | "week" | "month";
  height?: number;
}

export interface TreeRecipe {
  version: 1;
  kind: "recipe";
  recipe: "tree";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  fields: string[];
  idField?: string;
  parentIdField?: string;
  labelField?: string;
}

export interface MapRecipe {
  version: 1;
  kind: "recipe";
  recipe: "map";
  id: string;
  title: string;
  group?: string;
  description?: string;
  model: string;
  dataSource?: string;
  /** 聚合 select，如 "region,count"；groupBy 缺省时用首列 */
  select: string;
  groupBy?: string;
  nameField: string;
  valueField: string;
  mapName?: string;
  mapData?: Record<string, unknown>;
  mapUrl?: string;
  height?: number;
}

export interface SearchRecipe {
  version: 1;
  kind: "recipe";
  recipe: "search";
  id: string;
  title: string;
  group?: string;
  description?: string;
  placeholder?: string;
  resources: Array<{ model: string; field: string; label?: string; fields?: string[]; dataSource?: string }>;
}

export interface PrintRecipe {
  version: 1;
  kind: "recipe";
  recipe: "print";
  id: string;
  title: string;
  group?: string;
  description?: string;
  /** 带 print 步骤的命令 */
  command: string;
  input?: Record<string, unknown>;
  label?: string;
}

export type RecipeSpec = ListDetailRecipe | MasterDetailRecipe | DashboardRecipe | SettingsRecipe | WizardRecipe | CalendarRecipe | TreeRecipe | MapRecipe | SearchRecipe | PrintRecipe | KanbanRecipe | GanttRecipe;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateRecipe(input: unknown): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["recipe 必须是对象"];
  const recipe = input as Partial<Omit<ListDetailRecipe, "recipe">> & { recipe?: string; master?: MasterDetailRecipe["master"]; detail?: MasterDetailRecipe["detail"] };
  if (recipe.version !== 1) errors.push("version 必须是 1");
  if (recipe.kind !== "recipe") errors.push('kind 必须是 "recipe"');
  if (!["list-detail", "master-detail", "dashboard", "settings", "wizard", "calendar", "tree", "map", "search", "print", "kanban", "gantt"].includes(String(recipe.recipe))) errors.push('recipe 只支持 list-detail / master-detail / dashboard / settings / wizard / calendar / tree / map / search / print / kanban / gantt');
  if (recipe.recipe === "map") {
    const map = recipe as Partial<MapRecipe>;
    if (typeof map.select !== "string" || map.select === "") errors.push("map.select 必填");
    if (typeof map.nameField !== "string" || !FIELD_NAME.test(map.nameField)) errors.push("map.nameField 必须是合法列名");
    if (typeof map.valueField !== "string" || !FIELD_NAME.test(map.valueField)) errors.push("map.valueField 必须是合法列名");
    if (map.mapData === undefined && map.mapUrl === undefined) errors.push("map.mapData 或 map.mapUrl 至少给一个（平台不内置 GeoJSON）");
    return errors;
  }
  if (recipe.recipe === "search") {
    const search = recipe as Partial<SearchRecipe>;
    if (!Array.isArray(search.resources) || search.resources.length === 0) errors.push("search.resources 必须是非空数组");
    else {
      for (const item of search.resources) {
        if (!item || typeof item.model !== "string" || item.model === "") errors.push("search.resources.model 必填");
        if (!item || typeof item.field !== "string" || !FIELD_NAME.test(item.field)) errors.push("search.resources.field 必须是合法列名");
      }
    }
    return errors;
  }
  if (recipe.recipe === "print") {
    const print = recipe as Partial<PrintRecipe>;
    if (typeof print.command !== "string" || print.command === "") errors.push("print.command 必填");
    if (print.input !== undefined && (!print.input || typeof print.input !== "object" || Array.isArray(print.input))) errors.push("print.input 必须是对象");
    return errors;
  }
  if (recipe.recipe === "calendar") {
    const calendar = recipe as Partial<CalendarRecipe>;
    if (typeof calendar.dateField !== "string" || !FIELD_NAME.test(calendar.dateField)) errors.push("calendar.dateField 必须是合法列名");
    if (!Array.isArray(calendar.fields) || calendar.fields.length === 0) errors.push("calendar.fields 必须是非空数组");
    return errors;
  }
  if (recipe.recipe === "kanban") {
    const kanban = recipe as Partial<KanbanRecipe>;
    if (typeof kanban.statusField !== "string" || !FIELD_NAME.test(kanban.statusField)) errors.push("kanban.statusField 必须是合法列名");
    if (typeof kanban.titleField !== "string" || !FIELD_NAME.test(kanban.titleField)) errors.push("kanban.titleField 必须是合法列名");
    if (kanban.descField !== undefined && !FIELD_NAME.test(kanban.descField)) errors.push("kanban.descField 必须是合法列名");
    return errors;
  }
  if (recipe.recipe === "gantt") {
    const gantt = recipe as Partial<GanttRecipe>;
    for (const key of ["labelField", "startField", "endField", "progressField"] as const) {
      if (key === "progressField") continue;
      if (typeof gantt[key] !== "string" || !FIELD_NAME.test(gantt[key]!)) errors.push(`gantt.${key} 必须是合法列名`);
    }
    if (gantt.progressField !== undefined && !FIELD_NAME.test(gantt.progressField)) errors.push("gantt.progressField 必须是合法列名");
    if (gantt.scale !== undefined && !["day", "week", "month"].includes(gantt.scale)) errors.push("gantt.scale 必须是 day/week/month");
    return errors;
  }
  if (recipe.recipe === "tree") {
    const tree = recipe as Partial<TreeRecipe>;
    if (!Array.isArray(tree.fields) || tree.fields.length === 0) errors.push("tree.fields 必须是非空数组");
    for (const key of ["idField", "parentIdField", "labelField"] as const) {
      if (tree[key] !== undefined && (typeof tree[key] !== "string" || !FIELD_NAME.test(tree[key]!))) errors.push(`tree.${key} 必须是合法列名`);
    }
    return errors;
  }
  if (recipe.recipe === "wizard") {
    const wizard = recipe as Partial<WizardRecipe>;
    if (!Array.isArray(wizard.steps) || wizard.steps.length === 0) errors.push("steps 必须是非空数组");
    else {
      for (const [index, step] of wizard.steps.entries()) {
        if (!step || typeof step !== "object" || typeof step.title !== "string" || step.title === "") errors.push(`steps[${index}].title 必填`);
        if (!step || !Array.isArray(step.fields) || step.fields.length === 0) errors.push(`steps[${index}].fields 必须是非空数组`);
        for (const field of step?.fields ?? []) {
          if (!field || typeof field.name !== "string" || !FIELD_NAME.test(field.name)) errors.push(`steps[${index}] 含非法字段 name`);
        }
      }
    }
    if (typeof wizard.command !== "string" || wizard.command === "") errors.push("wizard.command 必填");
    return errors;
  }
  if (recipe.recipe === "dashboard") {
    const stats = (recipe as Partial<DashboardRecipe>).stats;
    if (!Array.isArray(stats) || stats.length === 0) errors.push("stats 必须是非空数组");
    else {
      const dashboardFilter = (recipe as Partial<DashboardRecipe>).filter;
      if (dashboardFilter !== undefined && (typeof dashboardFilter.field !== "string" || !FIELD_NAME.test(dashboardFilter.field))) {
        errors.push("dashboard.filter.field 必须是合法列名");
      }
      for (const stat of stats) {
        if (!stat || typeof stat !== "object") { errors.push("stats 项必须是对象"); continue; }
        if (typeof stat.label !== "string" || stat.label === "") errors.push("stats.label 必填");
        if (typeof stat.field !== "string" || !FIELD_NAME.test(stat.field)) errors.push("stats.field 必须是合法列名");
        if (!["sum", "count", "avg", "min", "max"].includes(stat.agg)) errors.push("stats.agg 必须是 sum/count/avg/min/max");
      }
    }
    return errors;
  }
  if (recipe.recipe === "settings") {
    const settings = recipe as Partial<SettingsRecipe>;
    if (!Array.isArray(settings.fields) || settings.fields.length === 0) errors.push("fields 必须是非空数组");
    if (typeof settings.command !== "string" || settings.command === "") errors.push("settings.command 必填");
    for (const field of settings.fields ?? []) {
      if (!field || typeof field.name !== "string" || !FIELD_NAME.test(field.name)) errors.push("fields 含非法 name");
    }
    return errors;
  }
  if (recipe.recipe === "master-detail") {
    const master = recipe.master;
    const detail = recipe.detail;
    if (!master || typeof master !== "object" || typeof master.model !== "string" || master.model === "") errors.push("master.model 必填");
    if (!master || !Array.isArray(master.fields) || master.fields.length === 0) errors.push("master.fields 必须是非空数组");
    if (!detail || typeof detail !== "object" || typeof detail.model !== "string" || detail.model === "") errors.push("detail.model 必填");
    if (!detail || typeof detail.foreignKey !== "string" || !FIELD_NAME.test(detail.foreignKey)) errors.push("detail.foreignKey 必须是合法列名");
    if (!detail || !Array.isArray(detail.fields) || detail.fields.length === 0) errors.push("detail.fields 必须是非空数组");
    if (master?.key !== undefined && !FIELD_NAME.test(master.key)) errors.push("master.key 必须是合法列名");
    for (const [name, fields] of [["master.fields", master?.fields], ["detail.fields", detail?.fields]] as const) {
      for (const field of fields ?? []) if (typeof field !== "string" || !FIELD_NAME.test(field)) errors.push(`${name} 含非法列名：${String(field)}`);
    }
    return errors;
  }
  for (const key of ["id", "title", "model"] as const) {
    if (typeof recipe[key] !== "string" || recipe[key] === "") errors.push(`缺 ${key}`);
  }
  if (!Array.isArray(recipe.fields) || recipe.fields.length === 0) errors.push("fields 必须是非空数组");
  else {
    const seen = new Set<string>();
    for (const field of recipe.fields) {
      if (typeof field !== "string" || !FIELD_NAME.test(field)) errors.push(`fields 含非法列名：${String(field)}`);
      else if (seen.has(field)) errors.push(`fields 列名重复：${field}`);
      else seen.add(field);
    }
  }
  for (const field of recipe.formFields ?? []) {
    if (!field || typeof field !== "object" || typeof field.name !== "string" || !FIELD_NAME.test(field.name)) {
      errors.push(`formFields 含非法 name：${JSON.stringify(field)}`);
    }
  }
  if (recipe.search !== undefined) {
    if (!recipe.search || typeof recipe.search !== "object" || typeof recipe.search.field !== "string" || !FIELD_NAME.test(recipe.search.field)) {
      errors.push("search.field 必须是合法列名");
    }
  }
  if (recipe.pageSize !== undefined && (!Number.isInteger(recipe.pageSize) || recipe.pageSize < 1 || recipe.pageSize > 500)) {
    errors.push("pageSize 必须是 1..500 的整数");
  }
  for (const key of ["createCommand", "updateCommand"] as const) {
    if (recipe[key] !== undefined && (typeof recipe[key] !== "string" || recipe[key] === "")) errors.push(`${key} 必须是非空字符串`);
  }
  return errors;
}

function formFieldsOf(recipe: ListDetailRecipe): RecipeField[] {
  return recipe.formFields ?? recipe.fields.map((name) => ({ name, label: name, type: "text" as const }));
}

function commandInput(fields: RecipeField[], update: boolean): Record<string, unknown> {
  const pairs = fields.map((field) => `${field.name}: v.${field.name}`);
  if (update) pairs.unshift("id: editing.id");
  return {
    $expr: `{${pairs.join(", ")}}`,
    env: {
      ...(update ? { editing: { $state: "/editing" } } : {}),
      v: { $event: "values" },
    },
  };
}

function submitActions(recipe: ListDetailRecipe, fields: RecipeField[]): unknown[] {
  const after = [
    { kind: "notify", type: "success", message: "已保存" },
    { kind: "state.set", path: "/formOpen", value: false },
    { kind: "resource.list", dataSource: recipe.dataSource, resource: recipe.model, ...(recipe.select ? { select: recipe.select } : {}), pageSize: recipe.pageSize ?? 50, into: "/rows", refresh: true },
  ];
  const fail = [{ kind: "notify", type: "error", message: { $template: "保存被拒：${/result/error/message}" } }];
  const action = (command: string, update: boolean) => ({
    kind: "command.invoke",
    command,
    input: commandInput(fields, update),
    into: "/result",
  });
  const branches: unknown[] = [];
  if (recipe.createCommand) {
    branches.push({
      kind: "if",
      when: { $expr: 'mode == "create"', env: { mode: { $state: "/mode" } } },
      then: [action(recipe.createCommand, false), { kind: "if", when: { $state: "/result/ok" }, then: after, else: fail }],
    });
  }
  if (recipe.updateCommand) {
    branches.push({
      kind: "if",
      when: { $expr: 'mode == "edit"', env: { mode: { $state: "/mode" } } },
      then: [action(recipe.updateCommand, true), { kind: "if", when: { $state: "/result/ok" }, then: after, else: fail }],
    });
  }
  return branches;
}

function compileMasterDetail(recipe: MasterDetailRecipe): PageSpecV2 {
  const masterKey = recipe.master.key ?? "id";
  const labelField = recipe.master.labelField ?? "name";
  const detailTitle = recipe.detail.title ?? "明细";
  const elements: Record<string, Record<string, unknown>> = {
    root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["masterTable", "detailTitle", "detailTable"] },
    masterTable: {
      type: "DataTable",
      props: {
        rows: { $state: "/masters" },
        columns: recipe.master.fields,
        rowActions: [{ key: "select", label: "查看明细" }],
        emptyText: "暂无主表数据",
      },
      mount: [{
        kind: "resource.list",
        dataSource: recipe.dataSource,
        resource: recipe.master.model,
        ...(recipe.master.select ? { select: recipe.master.select } : {}),
        pageSize: recipe.master.pageSize ?? 50,
        into: "/masters",
      }],
      events: {
        rowAction: [{
          kind: "if",
          when: { $expr: 'k == "select"', env: { k: { $event: "key" } } },
          then: [
            { kind: "state.set", path: "/selected", value: { $event: "row" } },
            { kind: "state.set", path: "/selectedId", value: { $event: `row/${masterKey}` } },
            {
              kind: "resource.list",
              dataSource: recipe.dataSource,
              resource: recipe.detail.model,
              ...(recipe.detail.select ? { select: recipe.detail.select } : {}),
              filter: { [recipe.detail.foreignKey]: { $state: "/selectedId" } },
              pageSize: recipe.detail.pageSize ?? 50,
              into: "/details",
              refresh: true,
            },
          ],
        }],
      },
    },
    detailTitle: {
      type: "Text",
      props: { text: { $template: `${detailTitle} · \${/selected/${labelField}}` } },
    },
    detailTable: {
      type: "DataTable",
      props: { rows: { $state: "/details" }, columns: recipe.detail.fields, emptyText: "请选择主表行查看明细" },
    },
  };
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state: { "/masters": [], "/selected": null, "/selectedId": null, "/details": [] },
    root: "root",
    elements: elements as unknown as PageSpecV2["elements"],
  };
}

function compileDashboard(recipe: DashboardRecipe): PageSpecV2 {
  const state: Record<string, unknown> = {};
  const children: string[] = [];
  const elements: Record<string, Record<string, unknown>> = {
    root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children },
  };
  const filterActions: unknown[] = [];
  if (recipe.filter) {
    children.push("filterForm");
    elements.filterForm = {
      type: "DataForm",
      props: {
        layout: "inline",
        submitLabel: "筛选",
        fields: [{ name: "filter", label: recipe.filter.label ?? "筛选", type: "text", placeholder: recipe.filter.placeholder ?? "输入筛选值" }],
      },
      events: { submit: [] },
    };
  }
  const statsRow: string[] = [];
  recipe.stats.forEach((stat, index) => {
    const model = stat.model ?? recipe.model;
    const statId = `stat${index}`;
    const loaderId = `statLoader${index}`;
    state[`/${statId}`] = [];
    statsRow.push(statId);
    elements[loaderId] = {
      type: "Text",
      props: { text: "" },
      when: false,
      mount: [{
        kind: "resource.list",
        dataSource: recipe.dataSource,
        resource: model,
        select: `${stat.field}(${stat.agg})`,
        pageSize: 1,
        into: `/${statId}`,
      }],
    };
    elements[statId] = {
      type: "Stat",
      props: {
        title: stat.label,
        value: { $state: `/${statId}/0/${stat.field}_${stat.agg}` },
        ...(stat.unit ? { suffix: stat.unit } : {}),
        ...(stat.precision !== undefined ? { precision: stat.precision } : {}),
      },
    };
  });
  if (statsRow.length > 0) {
    children.push("statsRow");
    elements.statsRow = { type: "Stack", props: { direction: "horizontal", gap: 12, wrap: true }, children: statsRow };
  }
  if (recipe.filter) {
    const apply = (form: { kind: "resource.list"; dataSource?: string; resource: string; select: string; group?: string; pageSize: number; into: string; filter: Record<string, unknown>; refresh: boolean }) => ({
      ...form,
      filter: { [recipe.filter!.field]: { $expr: "v.filter", env: { v: { $event: "values" } } } },
    });
    // 筛选提交后重取全部统计卡与图表
    recipe.stats.forEach((stat, index) => {
      filterActions.push(apply({
        kind: "resource.list", dataSource: recipe.dataSource, resource: stat.model ?? recipe.model,
        select: `${stat.field}(${stat.agg})`, pageSize: 1, into: `/stat${index}`, filter: {}, refresh: true,
      }));
    });
    (recipe.charts ?? []).forEach((chart, index) => {
      filterActions.push(apply({
        kind: "resource.list", dataSource: recipe.dataSource, resource: recipe.model,
        select: chart.select, ...(chart.group ? { group: chart.group } : {}), pageSize: 500, into: `/chart${index}`, filter: {}, refresh: true,
      }));
    });
    const form = elements.filterForm as { events?: { submit?: unknown[] } };
    form.events = { submit: filterActions };
  }

  (recipe.charts ?? []).forEach((chart, index) => {
    const chartId = `chart${index}`;
    const cardId = `chartCard${index}`;
    const loaderId = `chartLoader${index}`;
    state[`/${chartId}`] = [];
    children.push(cardId);
    const model = recipe.model;
    elements[loaderId] = {
      type: "Text",
      props: { text: "" },
      when: false,
      mount: [{
        kind: "resource.list", dataSource: recipe.dataSource, resource: model,
        select: chart.select,
        ...(chart.group ? { group: chart.group } : {}),
        pageSize: 500, into: `/${chartId}`,
      }],
    };
    elements[cardId] = {
      type: "Card",
      props: { title: chart.title ?? "" },
      children: [chartId],
    };
    elements[chartId] = {
      type: "Chart",
      props: {
        type: chart.type,
        rows: { $state: `/${chartId}` },
        xField: chart.xField,
        yFields: chart.yFields,
        height: chart.height ?? 320,
      },
    };
  });
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state,
    root: "root",
    elements: elements as unknown as PageSpecV2["elements"],
  };
}

function compileSettings(recipe: SettingsRecipe): PageSpecV2 {
  const fields = recipe.fields;
  const pairs = fields.map((field) => `${field.name}: v.${field.name}`);
  const elements: Record<string, Record<string, unknown>> = {
    root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["settingsForm", "resultView"] },
    settingsForm: {
      type: "DataForm",
      props: { fields, layout: "vertical", submitLabel: recipe.submitLabel ?? "保存" },
      events: {
        submit: [{
          kind: "command.invoke",
          command: recipe.command,
          input: { $expr: `{${pairs.join(", ")}}`, env: { v: { $event: "values" } } },
          into: "/result",
        }, {
          kind: "if",
          when: { $state: "/result/ok" },
          then: [{ kind: "notify", type: "success", message: "已保存" }],
          else: [{ kind: "notify", type: "error", message: { $template: "保存被拒：${/result/error/message}" } }],
        }],
      },
    },
    resultView: { type: "JsonViewer", props: { value: { $state: "/result" }, label: "保存结果" } },
  };
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state: { "/result": null },
    root: "root",
    elements: elements as unknown as PageSpecV2["elements"],
  };
}

function compileWizard(recipe: WizardRecipe): PageSpecV2 {
  const elements: Record<string, Record<string, unknown>> = {
    root: { type: "Stack", props: { direction: "vertical", gap: 16 }, children: ["steps", ...recipe.steps.map((_, index) => `step${index}`)] },
    steps: {
      type: "Steps",
      props: { items: recipe.steps.map((step) => ({ title: step.title })), current: { $state: "/step" } },
    },
  };
  const last = recipe.steps.length - 1;
  recipe.steps.forEach((step, index) => {
    const nextActions: unknown[] = [
      { kind: "state.merge", path: "/form", value: { $event: "values" } },
    ];
    if (index < last) {
      nextActions.push(
        { kind: "state.set", path: "/step", value: { $expr: "step + 1", env: { step: { $state: "/step" } } } },
        { kind: "notify", type: "success", message: "已保存本步，进入下一步" },
      );
    } else {
      nextActions.push(
        { kind: "command.invoke", command: recipe.command, input: { $state: "/form" }, into: "/result" },
        {
          kind: "if",
          when: { $state: "/result/ok" },
          then: [{ kind: "notify", type: "success", message: "提交成功" }],
          else: [{ kind: "notify", type: "error", message: { $template: "提交被拒：${/result/error/message}" } }],
        },
      );
    }
    elements[`step${index}`] = {
      type: "DataForm",
      props: {
        fields: step.fields,
        layout: "vertical",
        submitLabel: index < last ? "下一步" : recipe.submitLabel ?? "提交",
      },
      visible: [{ $expr: `step == ${index}`, env: { step: { $state: "/step" } } }],
      events: { submit: nextActions },
    };
  });
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state: { "/step": 0, "/form": {}, "/result": null },
    root: "root",
    elements: elements as unknown as PageSpecV2["elements"],
  };
}

function compileCalendar(recipe: CalendarRecipe): PageSpecV2 {
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state: { "/selectedDate": "", "/rows": [] },
    root: "root",
    elements: {
      root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["calendar", "table"] },
      calendar: {
        type: "Calendar",
        props: { value: { $state: "/selectedDate" }, fullscreen: false },
        events: {
          select: [
            { kind: "state.set", path: "/selectedDate", value: { $event: "date" } },
            {
              kind: "resource.list", dataSource: recipe.dataSource, resource: recipe.model,
              filter: { [recipe.dateField]: { $event: "date" } },
              pageSize: recipe.pageSize ?? 50, into: "/rows", refresh: true,
            },
          ],
        },
      },
      table: { type: "DataTable", props: { rows: { $state: "/rows" }, columns: recipe.fields, emptyText: "选择日期查看记录" } },
    } as unknown as PageSpecV2["elements"],
  };
}

function compileTree(recipe: TreeRecipe): PageSpecV2 {
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state: { "/rows": [] },
    root: "root",
    elements: {
      root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["tree"] },
      tree: {
        type: "Tree",
        props: {
          rows: { $state: "/rows" },
          ...(recipe.idField ? { idField: recipe.idField } : {}),
          ...(recipe.parentIdField ? { parentIdField: recipe.parentIdField } : {}),
          ...(recipe.labelField ? { labelField: recipe.labelField } : {}),
        },
        mount: [{
          kind: "resource.list", dataSource: recipe.dataSource, resource: recipe.model,
          select: recipe.fields.join(","), pageSize: 500, into: "/rows",
        }],
      },
    } as unknown as PageSpecV2["elements"],
  };
}

function compileMap(recipe: MapRecipe): PageSpecV2 {
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state: { "/mapRows": [] },
    root: "root",
    elements: {
      root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["mapCard"] },
      mapLoader: {
        type: "Text", props: { text: "" }, when: false,
        mount: [{
          kind: "resource.list", dataSource: recipe.dataSource, resource: recipe.model,
          select: recipe.select, ...(recipe.groupBy ? { group: recipe.groupBy } : {}),
          pageSize: 500, into: "/mapRows",
        }],
      },
      mapCard: {
        type: "Card", props: { title: recipe.title },
        children: ["mapChart"],
      },
      mapChart: {
        type: "Chart",
        props: {
          type: "map",
          rows: { $state: "/mapRows" },
          nameField: recipe.nameField,
          yFields: [recipe.valueField],
          ...(recipe.mapName ? { mapName: recipe.mapName } : {}),
          ...(recipe.mapData ? { mapData: recipe.mapData } : {}),
          ...(recipe.mapUrl ? { mapUrl: recipe.mapUrl } : {}),
          height: recipe.height ?? 420,
        },
      },
    } as unknown as PageSpecV2["elements"],
  };
}

function compileSearch(recipe: SearchRecipe): PageSpecV2 {
  const state: Record<string, unknown> = { "/q": "" };
  const children = ["searchForm"];
  const elements: Record<string, Record<string, unknown>> = {
    root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children },
    searchForm: {
      type: "DataForm",
      props: { layout: "inline", submitLabel: "搜索", fields: [{ name: "q", label: "关键词", type: "search", placeholder: recipe.placeholder ?? "输入关键词" }] },
      events: {
        submit: recipe.resources.map((item, index) => {
          state[`/result${index}`] = [];
          children.push(`card${index}`);
          return {
            kind: "resource.list", dataSource: item.dataSource, resource: item.model,
            where: [{ field: item.field, op: "contains", value: { $expr: "v.q", env: { v: { $event: "values" } } } }],
            pageSize: 20, into: `/result${index}`, refresh: true,
          };
        }),
      },
    },
  };
  recipe.resources.forEach((item, index) => {
    elements[`card${index}`] = {
      type: "Card", props: { title: item.label ?? item.model }, children: [`table${index}`],
    };
    elements[`table${index}`] = {
      type: "DataTable", props: { rows: { $state: `/result${index}` }, columns: item.fields ?? [item.field] },
    };
  });
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state,
    root: "root",
    elements: elements as unknown as PageSpecV2["elements"],
  };
}

function compilePrint(recipe: PrintRecipe): PageSpecV2 {
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    state: { "/printResult": null },
    root: "root",
    elements: {
      root: { type: "Stack", props: { direction: "horizontal", gap: 8 }, children: ["printButton", "downloadButton"] },
      printButton: {
        type: "Button",
        props: { label: recipe.label ?? "打印", type: "primary" },
        events: { press: [{ kind: "command.invoke", command: recipe.command, ...(recipe.input ? { input: recipe.input } : {}), into: "/printResult" }] },
      },
      downloadButton: {
        type: "AttachmentButton",
        props: { attachmentId: { $state: "/printResult/data/printed/0/attachmentId" }, label: "下载 PDF" },
      },
    } as unknown as PageSpecV2["elements"],
  };
}

function compileKanban(recipe: KanbanRecipe): PageSpecV2 {
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    root: "root",
    elements: {
      root: {
        type: "Kanban",
        props: {
          data: { resource: recipe.model, ...(recipe.dataSource ? { dataSource: recipe.dataSource } : {}) },
          groupField: recipe.statusField,
          titleField: recipe.titleField,
          ...(recipe.descField ? { descField: recipe.descField } : {}),
          ...(recipe.groups ? { groups: recipe.groups } : {}),
          ...(recipe.height ? { height: recipe.height } : {}),
        },
        events: {
          move: [{
            kind: "resource.update",
            resource: recipe.model,
            ...(recipe.dataSource ? { dataSource: recipe.dataSource } : {}),
            id: "$event.id",
            values: { [recipe.statusField]: "$event.to" },
          }],
        },
      },
    },
  } as PageSpecV2;
}

function compileGantt(recipe: GanttRecipe): PageSpecV2 {
  return {
    version: 2,
    id: recipe.id,
    title: recipe.title,
    ...(recipe.group ? { group: recipe.group } : {}),
    ...(recipe.description ? { description: recipe.description } : {}),
    root: "root",
    elements: {
      root: {
        type: "Gantt",
        props: {
          data: { resource: recipe.model, ...(recipe.dataSource ? { dataSource: recipe.dataSource } : {}) },
          labelField: recipe.labelField,
          startField: recipe.startField,
          endField: recipe.endField,
          ...(recipe.progressField ? { progressField: recipe.progressField } : {}),
          ...(recipe.scale ? { scale: recipe.scale } : {}),
          ...(recipe.height ? { height: recipe.height } : {}),
        },
        events: {
          reschedule: [{
            kind: "resource.update",
            resource: recipe.model,
            ...(recipe.dataSource ? { dataSource: recipe.dataSource } : {}),
            id: "$event.id",
            values: { [recipe.startField]: "$event.start", [recipe.endField]: "$event.end" },
          }],
        },
      },
    },
  } as PageSpecV2;
}

export function compileRecipe(input: unknown): PageSpecV2 {
  const errors = validateRecipe(input);
  if (errors.length > 0) throw new Error(`配方不合法：${errors.join("；")}`);
  const recipe = input as RecipeSpec;
  if (recipe.recipe === "master-detail") return compileMasterDetail(recipe);
  if (recipe.recipe === "dashboard") return compileDashboard(recipe);
  if (recipe.recipe === "settings") return compileSettings(recipe);
  if (recipe.recipe === "wizard") return compileWizard(recipe);
  if (recipe.recipe === "calendar") return compileCalendar(recipe);
  if (recipe.recipe === "print") return compilePrint(recipe);
  if (recipe.recipe === "tree") return compileTree(recipe);
  if (recipe.recipe === "map") return compileMap(recipe);
  if (recipe.recipe === "search") return compileSearch(recipe);
  if (recipe.recipe === "kanban") return compileKanban(recipe);
  if (recipe.recipe === "gantt") return compileGantt(recipe);
  const listRecipe = recipe as ListDetailRecipe;
  const fields = formFieldsOf(listRecipe);
  const detailFields = listRecipe.detailFields ?? listRecipe.fields;
  const rowActions: Array<Record<string, unknown>> = [{ key: "detail", label: "详情" }];
  if (listRecipe.updateCommand) rowActions.push({ key: "edit", label: "编辑" });
  if (listRecipe.shareRow) rowActions.push({ key: "share", label: "分享" });

  const elements: Record<string, Record<string, unknown>> = {
    root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["toolbar", "table", "detailDrawer", "editModal"] },
    ...(listRecipe.search
      ? {
          toolbar: { type: "Stack", props: { direction: "horizontal", gap: 8 }, children: ["searchForm", "addButton"] },
          searchForm: {
            type: "DataForm",
            props: { layout: "inline", submitLabel: "搜索", fields: [{ name: "q", label: "搜索", type: "search", placeholder: listRecipe.search.placeholder ?? "输入关键词" }] },
            events: { submit: [{
              kind: "resource.list", dataSource: listRecipe.dataSource, resource: listRecipe.model,
              ...(listRecipe.select ? { select: listRecipe.select } : {}),
              pageSize: listRecipe.pageSize ?? 50,
              where: [{ field: listRecipe.search.field, op: "contains", value: { $expr: "v.q", env: { v: { $event: "values" } } } }],
              into: "/rows", refresh: true,
            }] },
          },
          addButton: {
            type: "Button", props: { label: "新增", type: "primary" },
            events: { press: listRecipe.createCommand ? [
              { kind: "state.set", path: "/editing", value: {} },
              { kind: "state.set", path: "/mode", value: "create" },
              { kind: "state.set", path: "/formOpen", value: true },
            ] : [{ kind: "notify", type: "info", message: "该配方未配置新建命令" }] },
          },
        }
      : {
          toolbar: {
            type: "Button", props: { label: "新增", type: "primary" },
            events: { press: listRecipe.createCommand ? [
              { kind: "state.set", path: "/editing", value: {} },
              { kind: "state.set", path: "/mode", value: "create" },
              { kind: "state.set", path: "/formOpen", value: true },
            ] : [{ kind: "notify", type: "info", message: "该配方未配置新建命令" }] },
          },
        }),
    table: {
      type: "DataTable",
      props: { rows: { $state: "/rows" }, columns: listRecipe.fields, rowActions },
      mount: [{
        kind: "resource.list",
        dataSource: listRecipe.dataSource,
        resource: listRecipe.model,
        ...(listRecipe.select ? { select: listRecipe.select } : {}),
        pageSize: listRecipe.pageSize ?? 50,
        into: "/rows",
      }],
      events: {
        rowAction: [
          {
            kind: "if",
            when: { $expr: 'k == "detail"', env: { k: { $event: "key" } } },
            then: [
              { kind: "state.set", path: "/detailRow", value: { $event: "row" } },
              { kind: "state.set", path: "/detailOpen", value: true },
            ],
          },
          ...(listRecipe.shareRow ? [{
            kind: "if",
            when: { $expr: 'k == "share"', env: { k: { $event: "key" } } },
            then: [{ kind: "resource.share", resource: listRecipe.model, ...(listRecipe.dataSource ? { dataSource: listRecipe.dataSource } : {}), id: { $event: "row.id" }, into: "/shareResult" }],
          }] : []),
          ...(listRecipe.updateCommand ? [{
            kind: "if",
            when: { $expr: 'k == "edit"', env: { k: { $event: "key" } } },
            then: [
              { kind: "state.set", path: "/editing", value: { $event: "row" } },
              { kind: "state.set", path: "/mode", value: "edit" },
              { kind: "state.set", path: "/formOpen", value: true },
            ],
          }] : []),
        ],
      },
    },
    detailDrawer: {
      type: "Drawer",
      props: { open: { $state: "/detailOpen" }, title: { $template: "详情 · ${/detailRow/title}" }, width: 640, placement: "right", maskClosable: true },
      children: ["detailInfo"],
      events: { close: [{ kind: "state.set", path: "/detailOpen", value: false }] },
    },
    detailInfo: { type: "Descriptions", props: { record: { $state: "/detailRow" }, columns: detailFields, showPrimaryKey: false } },
    editModal: {
      type: "Modal",
      props: { open: { $state: "/formOpen" }, title: { $template: "${/mode} 记录" }, width: 560, showFooter: false },
      children: ["editForm"],
      events: { close: [{ kind: "state.set", path: "/formOpen", value: false }] },
    },
    editForm: {
      type: "DataForm",
      props: { fields, layout: "vertical", submitLabel: "保存", initialValues: { $state: "/editing" } },
      events: { submit: submitActions(recipe, fields) },
    },
  };

  return {
    version: 2,
    id: listRecipe.id,
    title: listRecipe.title,
    ...(listRecipe.group ? { group: listRecipe.group } : {}),
    ...(listRecipe.description ? { description: listRecipe.description } : {}),
    state: {
      "/rows": [],
      "/detailRow": null,
      "/detailOpen": false,
      "/editing": {},
      "/formOpen": false,
      "/mode": "edit",
      "/result": null,
    },
    root: "root",
    elements: elements as unknown as PageSpecV2["elements"],
  };
}
