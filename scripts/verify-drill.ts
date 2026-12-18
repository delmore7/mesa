/**
 * 下钻 DSL 纯逻辑/运行时门禁（不需要浏览器/服务）：
 *   node --no-warnings scripts/verify-drill.ts
 *
 * 覆盖：MetricSpec 层级校验、PageSpec drills 结构校验与引用、compileDrills 展开、
 * runtime 路径推进/回退/跳转/末层 no-op/派生过滤、URL 编解码与非法输入截断。
 */
import { parseMetricsFile, type MetricSpec } from "../packages/core/src/analytics/metrics.ts";
import "../packages/core/src/spec/contracts/index.ts";
import { validateSpec } from "../packages/core/src/spec/catalog.ts";
import {
  compileDrills,
  decodeDrillParam,
  deriveDrillStates,
  drillEvalContext,
  encodeDrillParam,
  normalizeDrillSnapshot,
  resolveDrillPlans,
  urlDrillSnapshot,
  validateDrillBindings,
  type DrillCatalog,
  type DrillSnapshot,
} from "../packages/core/src/spec/drill.ts";
import { createSpecRuntime } from "../packages/core/src/spec/runtime.ts";
import type { PageSpecV2 } from "../packages/core/src/spec/types.ts";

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

function metric(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: "metric.tickets.online",
    title: "在线工单量",
    table: "modu_app.tickets",
    measure: { agg: "count" },
    dimensions: ["region", "city", "channel"],
    filterable: ["region", "city", "channel"],
    hierarchies: {
      geo: {
        title: "区域到城市",
        levels: [
          { field: "region", label: "区域", note: "先找掉量的大区" },
          { field: "city", label: "城市" },
          { field: "channel", label: "渠道" },
        ],
      },
    },
    permission: "analytics.tickets.read",
    ...extra,
  };
}

function pageSpec(extra: Record<string, unknown> = {}): PageSpecV2 {
  return {
    version: 2,
    id: "tickets",
    title: "工单看板",
    state: { channel: "在线" },
    drills: {
      geo: {
        metric: "metric.tickets.online",
        hierarchy: "geo",
        rootLabel: "全国",
        filter: { channel: { $template: "eq.${/channel}" } },
      },
    },
    root: "root",
    elements: {
      root: { type: "Stack", props: {}, children: ["title", "left", "right", "nav"] },
      title: {
        type: "Text",
        props: { text: { $template: "9月${/__drills/geo/scopeText}各${/__drills/geo/current/label}在线工单量" } },
      },
      left: {
        type: "Chart",
        props: { type: "bar", drill: "geo", height: 300 },
      },
      right: {
        type: "Chart",
        props: { type: "pie", drill: "geo", height: 300 },
      },
      nav: { type: "DrillNav", props: { context: "geo" } },
    },
    ...extra,
  };
}

console.log("verify:drill · MetricSpec 层级");
const validMetric = parseMetricsFile([metric()]);
check("合法三层层级通过解析", validMetric.errors.length === 0 && Boolean(validMetric.metrics[0]?.hierarchies?.geo), validMetric.errors);
check("层级 label/note 保留", validMetric.metrics[0]?.hierarchies?.geo.levels[0]?.note === "先找掉量的大区");
check("维度不在 dimensions → 拒绝", parseMetricsFile([metric({ hierarchies: { geo: { levels: [{ field: "region" }, { field: "warehouse" }] } } })]).errors.some((e) => e.includes("不在指标 dimensions")));
check("祖先不在 filterable → 拒绝", parseMetricsFile([metric({ filterable: ["city", "channel"] })]).errors.some((e) => e.includes("必须在 filterable")));
check("少于两层 → 拒绝", parseMetricsFile([metric({ hierarchies: { geo: { levels: [{ field: "region" }] } } })]).errors.some((e) => e.includes("至少两层")));
check("重复层级字段 → 拒绝", parseMetricsFile([metric({ hierarchies: { geo: { levels: [{ field: "region" }, { field: "region" }] } } })]).errors.some((e) => e.includes("重复")));
check("旧指标（无 hierarchies）不受影响", parseMetricsFile([metric({ hierarchies: undefined })]).errors.length === 0);

const metrics = validMetric.metrics as MetricSpec[];
const catalog: DrillCatalog = Object.fromEntries(
  metrics.map((item) => [item.id, { hierarchies: item.hierarchies }]),
);

console.log("verify:drill · PageSpec 校验与编译");
const spec = pageSpec();
const validation = validateSpec(spec);
check("合法下钻页面通过 validateSpec", validation.errors.length === 0, validation.errors);
const missingContext = pageSpec({
  elements: { ...pageSpec().elements, left: { type: "Chart", props: { type: "bar", drill: "nope" } } },
});
check("Chart 引用未知上下文 → 报错", validateSpec(missingContext).errors.some((e) => e.includes("未声明的下钻上下文")));
const conflict = pageSpec({
  elements: { ...pageSpec().elements, left: { type: "Chart", props: { type: "bar", drill: "geo", metricFilter: { region: "eq.A" } } } },
});
check("Chart drill 与手写 metricFilter 冲突 → 报错", validateSpec(conflict).errors.some((e) => e.includes("不能再手写 metricFilter")));
const unknownAction = pageSpec({
  elements: { ...pageSpec().elements, root: { type: "Stack", props: {}, children: ["btn"] }, btn: { type: "Button", props: { label: "x" }, events: { press: [{ kind: "drill.back", context: "nope" }] } } },
});
check("drill 动作引用未知上下文 → 报错", validateSpec(unknownAction).errors.some((e) => e.includes("未声明的下钻上下文 nope")));
const reservedState = pageSpec({ state: { "__drills": {} } });
check("state 声明 /__drills 保留路径 → 报错", validateSpec(reservedState).errors.some((e) => e.includes("保留路径")));
const badAction = pageSpec({
  elements: { ...pageSpec().elements, root: { type: "Stack", props: {}, children: ["btn"] }, btn: { type: "Button", props: { label: "x" }, events: { press: [{ kind: "state.set", path: "/__drills/geo/filter", value: {} }] } } },
});
check("state.set 写 /__drills → 报错", validateSpec(badAction).errors.some((e) => e.includes("只读下钻状态")));
check("跨文件层级缺失 → 校验报错", validateDrillBindings(pageSpec({ drills: { geo: { metric: "metric.tickets.online", hierarchy: "missing" } } }), catalog).some((e) => e.includes("层级不存在")));

const resolved = resolveDrillPlans(spec, catalog);
check("resolveDrillPlans 解析出三层计划", resolved.errors.length === 0 && resolved.plans.geo?.levels.length === 3, resolved.errors);
const compiled = compileDrills(spec, resolved.plans);
const compiledChart = compiled.elements.left as { props: Record<string, unknown>; events?: { select?: unknown[] } };
check("compileDrills：Chart 注入 metric", compiledChart.props.metric === "metric.tickets.online");
check(
  "compileDrills：dimensions 绑定派生状态",
  JSON.stringify(compiledChart.props.dimensions) === JSON.stringify({ $state: "/__drills/geo/dimensions" }),
);
check(
  "compileDrills：metricFilter 绑定派生过滤",
  JSON.stringify(compiledChart.props.metricFilter) === JSON.stringify({ $state: "/__drills/geo/filter" }),
);
const selectActions = compiledChart.events?.select as Array<{ kind?: string; context?: string }> | undefined;
check("compileDrills：select 自动加 drill.enter", selectActions?.[0]?.kind === "drill.enter" && selectActions?.[0]?.context === "geo");
const compiledNav = compiled.elements.nav as { props: Record<string, unknown>; events?: Record<string, Array<{ kind?: string }>> };
check("compileDrills：DrillNav 注入 breadcrumb", JSON.stringify(compiledNav.props.items) === JSON.stringify({ $state: "/__drills/geo/breadcrumb" }));
check("compileDrills：DrillNav back/select 绑定", compiledNav.events?.back?.[0]?.kind === "drill.back" && compiledNav.events?.select?.[0]?.kind === "drill.to");

console.log("verify:drill · 运行时路径与派生状态");
const plans = resolved.plans;
const changes: Array<{ snapshot: DrillSnapshot; intent: string }> = [];
const runtime = createSpecRuntime({
  spec,
  queryClient: { invalidateQueries: () => Promise.resolve() } as never,
  drillPlans: plans,
  onDrillChange: (snapshot, intent) => changes.push({ snapshot, intent }),
});
const derivedRoot = (runtime.getState().__drills as Record<string, { filter: Record<string, string>; dimensions: string[]; scopeText: string; current: { label: string } }>).geo;
check("根层：维度=region，过滤=基线 channel", JSON.stringify(derivedRoot.dimensions) === '["region"]' && derivedRoot.filter.channel === "eq.在线" && derivedRoot.filter.region === undefined, derivedRoot);
check("根层：标题片段=全国 / 区域", derivedRoot.scopeText === "全国" && derivedRoot.current.label === "区域");
const rootNote = (runtime.getState().__drills as Record<string, { current?: { note?: string } }>).geo?.current?.note;
check("根层：note 保留当前层分析提示", rootNote === "先找掉量的大区", rootNote);

await runtime.run({ kind: "drill.enter", context: "geo", value: "华东" });
const derivedL1 = (runtime.getState().__drills as Record<string, any>).geo;
check("进入华东：维度=city，过滤器追加 region", derivedL1.dimensions[0] === "city" && derivedL1.filter.region === "eq.华东" && derivedL1.filter.channel === "eq.在线", derivedL1.filter);
check("进入华东：面包屑/标题片段/可返回", derivedL1.scopeText === "华东" && derivedL1.current.label === "城市" && derivedL1.canBack === true && derivedL1.breadcrumb.length === 3, derivedL1);
check("onDrillChange 收到可分享快照", changes.length === 1 && changes[0]?.intent === "enter" && changes[0]?.snapshot.geo?.[0]?.value === "华东", changes);

await runtime.run({ kind: "drill.enter", context: "geo", value: "上海" });
const derivedL2 = (runtime.getState().__drills as Record<string, any>).geo;
check("进入上海：维度=channel，过滤含 region+city", derivedL2.dimensions[0] === "channel" && derivedL2.filter.region === "eq.华东" && derivedL2.filter.city === "eq.上海", derivedL2.filter);
check("末层：canDrillDown=false 且面包屑到渠道", derivedL2.canDrillDown === false && derivedL2.breadcrumb.at(-1)?.title === "渠道", derivedL2);
const beforeLeaf = JSON.stringify(runtime.getState().__drills);
const changesBeforeLeaf = changes.length;
await runtime.run({ kind: "drill.enter", context: "geo", value: "自然流量" });
check("末层再点击 no-op（不改路径/不再通知）", JSON.stringify(runtime.getState().__drills) === beforeLeaf && changes.length === changesBeforeLeaf);

await runtime.run({ kind: "drill.back", context: "geo" });
const afterBack = (runtime.getState().__drills as Record<string, any>).geo;
check("回退一层：过滤器的 city 自动消失", afterBack.dimensions[0] === "city" && afterBack.filter.city === undefined && afterBack.filter.region === "eq.华东", afterBack.filter);
check("回退触发 onDrillChange(back)", changes.at(-1)?.intent === "back");

await runtime.run({ kind: "drill.to", context: "geo", depth: 0 });
const afterTo = (runtime.getState().__drills as Record<string, any>).geo;
check("面包屑跳根：所有祖先过滤清空，仅留基线", afterTo.dimensions[0] === "region" && afterTo.filter.region === undefined && afterTo.filter.channel === "eq.在线", afterTo.filter);
check("跳根触发 onDrillChange(to)", changes.at(-1)?.intent === "to" && Object.keys(changes.at(-1)?.snapshot ?? {}).length === 0);

runtime.restoreDrills?.({ geo: [{ field: "region", value: "华南" }, { field: "city", value: "深圳" }] });
const restored = (runtime.getState().__drills as Record<string, any>).geo;
check("restoreDrills：深链路径恢复", restored.depth === 2 && restored.filter.region === "eq.华南" && restored.filter.city === "eq.深圳", restored);
const beforeRestoreNotify = changes.length;
runtime.restoreDrills?.({ geo: [{ field: "region", value: "华南" }] });
check("restoreDrills：同值不重复通知", changes.length === beforeRestoreNotify);
runtime.restoreDrills?.({
  geo: [
    { field: "city", value: "错字段" },
    { field: "city", value: "深圳" },
  ],
});
check("restoreDrills：字段不匹配的路径截断到根", (runtime.getState().__drills as Record<string, any>).geo.depth === 0);

console.log("verify:drill · URL 编码与纯派生");
const fullSnapshot: DrillSnapshot = { geo: [{ field: "region", value: "华东" }, { field: "city", value: "上海" }] };
const encoded = encodeDrillParam(fullSnapshot);
check("encode→decode 往返一致", JSON.stringify(decodeDrillParam(encoded)) === JSON.stringify(fullSnapshot), { encoded });
check("根路径编码为空串", encodeDrillParam({}) === "");
check("损坏 JSON 返回根层", JSON.stringify(decodeDrillParam("{oops")) === "{}");
check("非法值/超长输入返回根层", JSON.stringify(decodeDrillParam("[]")) === "{}" && JSON.stringify(decodeDrillParam("x".repeat(9000))) === "{}");
check(
  "normalize 对越界/错字段截断",
  normalizeDrillSnapshot(plans, { geo: [{ field: "region", value: "华东" }, { field: "channel", value: "x" }] }).geo?.length === 1,
);
const derived = deriveDrillStates(
  plans,
  { geo: [{ field: "region", value: "华东" }] },
  drillEvalContext({ channel: "在线" }),
);
check("纯派生：基线 filter 支持 $state 表达式", derived.geo?.filter.channel === "eq.在线", derived.geo?.filter);
check("url 快照只含启用 url 的上下文", encodeDrillParam(urlDrillSnapshot(plans, { geo: [{ field: "region", value: "华东" }] })).includes("华东"));
const hiddenUrlPlans = { ...plans, geo: { ...plans.geo!, url: false } };
check("url=false 上下文不进 URL 快照", JSON.stringify(urlDrillSnapshot(hiddenUrlPlans, fullSnapshot)) === "{}");

console.log(`\nverify:drill：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
