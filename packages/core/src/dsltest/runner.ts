/**
 * DSL 测试 runner 核心（docs/requirements/dsl-testing-and-formal.md §2.3）。
 *
 * **浏览器安全**：只 import core 内部模块（spec/logic/mbel），零第三方值依赖——
 * QueryClient 由宿主注入（`DslTestHost.createQueryClient`）。Node 侧（scripts/dsl-test）
 * 与 studio 侧（DSL 测试面板）跑的是**同一份实现**——「测试跑的就是生产执行器」
 * 在两个环境同样成立。
 *
 * 纪律：
 *  - 规则走 logic/evaluate、命令走 logic/command（内存库 + 桩集成 + 注入时钟）、
 *    页面动作走 spec/runtime（createSpecRuntime + mock provider）。
 *  - 集成桩只响应 setup 显式声明的集成 id；完全不声明 → 生产默认零网络失败
 *    （INTEGRATION_RUNNER_MISSING）。「测试天然无真实网络」由生产代码保证。
 */
import { ensureMbel, parseFunctionsFile } from "../mbel/bridge.ts";
import type { MbelFunctions } from "../mbel/functions.ts";
import { evaluateCompute, evaluateJudge } from "../logic/evaluate.ts";
import { availableTransitions, resolveTransition, transitionEvents } from "../logic/machine.ts";
import { MemoryCommandStore, MemoryUnitOfWork, createCommandExecutor, memoryBatchReader, setIntegrationRunner } from "../logic/command.ts";
import type { SlotHandler } from "../logic/types.ts";
import { readPath, resolveValue } from "../spec/expr.ts";
import { compileSignals, } from "../spec/signals.ts";
import { validateSpec } from "../spec/catalog.ts";
import { createSpecRuntime } from "../spec/runtime.ts";
// 物料契约注册（import 即注册；纯 .ts，无 JSX）：页面 spec 校验需要 catalog 里有物料
import "../spec/contracts/index.ts";
import { canonical, diff, rowsMatch, subsetMatch } from "./match.ts";
import {
  TIER_VALUES,
  type CaseResult,
  type CommandExpect,
  type CommandSetup,
  type FileResult,
  type PageFlow,
  type TestFile,
} from "./types.ts";

type Row = Record<string, unknown>;

/** 宿主注入面（浏览器/Node 各自给实现；core 内不 import @tanstack） */
export interface DslTestHost {
  createQueryClient: () => unknown;
}

/** 装载好的测试项目（fs 无关；scripts/project.ts 负责从目录装载，studio 负责从存储装载） */
export interface DslTestProject {
  bundle: {
    rules: Array<Record<string, unknown>>;
    machines: Array<Record<string, unknown>>;
    commands: Array<Record<string, unknown>>;
    integrations: Array<Record<string, unknown>>;
    functions?: Array<Record<string, unknown>>;
    /**
     * 项目模型声明（`.modu/models.json`）。只有 batch 命令需要它：
     * `batch.model` 写的是**模型 id**，真表名在 `table` 字段里，两者不必同名。
     */
    models?: Array<Record<string, unknown>>;
  };
  pages: Map<string, Record<string, unknown>>;
  tests: Array<{ file: string; raw: TestFile }>;
  /**
   * 项目插件表（`.modu/scripts` 里 surface:"server" 的，按应用加载，L160）。
   * Node 侧由 scripts/dsl-test 装载；浏览器侧（studio）可不给 = 无插件。
   * 含 `{plugin}` 步骤的命令用例只有给了它才能跑——否则必然是 PLUGIN_NOT_FOUND。
   */
  plugins?: ReadonlyMap<string, SlotHandler>;
}

// ---------------------------------------------------------------- 完整性校验（断言 3）

const KIND_TOP_KEYS: Record<string, ReadonlySet<string>> = {
  rule: new Set(["target", "tier", "note", "cases"]),
  machine: new Set(["target", "tier", "note", "cases"]),
  expression: new Set(["target", "tier", "note", "cases"]),
  command: new Set(["target", "tier", "note", "setup", "cases"]),
  page: new Set(["target", "tier", "note", "setup", "flows"]),
  scenario: new Set(["target", "tier", "note", "setup", "steps", "expect"]),
};

/** 测试文件与 spec 同闸门：target 必须存在、顶层键必须认识、tier 必须合法（断言 3 / 6） */
export function validateTestFile(project: DslTestProject, raw: TestFile): string[] {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || !raw.target) return ["缺少 target"];
  const { target } = raw;
  const known = KIND_TOP_KEYS[target.kind];
  if (!known) return [`target.kind 不认识：${String(target.kind)}（允许：${Object.keys(KIND_TOP_KEYS).join("/")}）`];
  if (typeof target.id !== "string" || target.id === "") errors.push("target.id 必须是非空字符串");
  for (const key of Object.keys(raw as unknown as Row)) {
    if (!known.has(key)) errors.push(`未知顶层键：${key}（${target.kind} 允许：${[...known].join("/")}）`);
  }
  if (raw.tier !== undefined && !TIER_VALUES.includes(raw.tier)) {
    errors.push(`tier 不合法：${String(raw.tier)}（允许：${TIER_VALUES.join("/")}）`);
  }
  if (target.kind === "rule" && !project.bundle.rules.some((item) => item.id === target.id)) {
    errors.push(`target 指向不存在的规则：${target.id}`);
  }
  if (target.kind === "machine" && !project.bundle.machines.some((item) => item.id === target.id)) {
    errors.push(`target 指向不存在的状态机：${target.id}`);
  }
  if (target.kind === "command" && !project.bundle.commands.some((item) => item.id === target.id)) {
    errors.push(`target 指向不存在的命令：${target.id}`);
  }
  if (target.kind === "page" && !project.pages.has(target.id)) {
    errors.push(`target 指向不存在的页面：${target.id}`);
  }
  if (target.kind === "scenario") {
    for (const step of (raw as { steps?: Array<Row> }).steps ?? []) {
      const pageId = (step.event as { page?: string } | undefined)?.page;
      if (pageId && !project.pages.has(pageId)) errors.push(`场景步骤指向不存在的页面：${pageId}`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------- 公共辅助

function readEnv(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function clockMs(clock: string | number | undefined): number {
  if (clock === undefined) return 1_700_000_000_000;
  return typeof clock === "number" ? clock : Date.parse(clock);
}

function dumpStore(store: unknown): Record<string, Row[]> {
  const tables = (store as { tables: Map<string, Map<string, Row>> }).tables;
  const out: Record<string, Row[]> = {};
  for (const [resource, table] of tables) out[resource] = [...table.values()];
  return out;
}

interface ExecutorHarness {
  executor: ReturnType<typeof createCommandExecutor>;
  /** 桩被调用次数（按集成 id；含失败尝试） */
  callCounts: Map<string, number>;
  /** 打印桩收到的请求（setup.print 声明时注入；顺序记录） */
  printCalls: Array<{ template: string; data: Row }>;
  audits: Array<{ status: string; command: string }>;
  store: unknown;
}

/**
 * 每个测试文件一个 harness（内存库 + 桩 + 注入时钟）：命令用例顺序共享它——
 * 幂等索引与审计是执行器级状态，这正是被测语义。用例间不重置（要隔离请拆文件）。
 */
function buildHarness(
  bundle: DslTestProject["bundle"],
  setup: CommandSetup,
  functions?: MbelFunctions | null,
  plugins?: ReadonlyMap<string, SlotHandler>,
): ExecutorHarness {
  const store = new MemoryCommandStore(setup.store ?? {});
  const modelTables = Object.fromEntries(
    (bundle.models ?? []).map((model) => [String(model.id), `modu_app.${String(model.table ?? model.id)}`]),
  );
  const callCounts = new Map<string, number>();
  const printCalls: ExecutorHarness["printCalls"] = [];
  const audits: Array<{ status: string; command: string }> = [];
  const stubs = setup.integrations ?? {};
  if (Object.keys(stubs).length > 0) {
    // 只有显式声明了桩才注入执行器；否则保持 null → 集成调用走生产默认零网络失败
    setIntegrationRunner(async (spec) => {
      callCounts.set(spec.id, (callCounts.get(spec.id) ?? 0) + 1);
      const stub = stubs[spec.id];
      if (!stub) return { ok: false, status: "error" as const, response: null };
      if (stub.fail) return { ok: false, status: "http_error" as const, response: null };
      return { ok: true, status: "ok" as const, response: stub.response ?? null };
    });
  }
  /*
   * 打印桩（setup.print 声明即注入）：记录请求让用例能断言 data 装配（order 单行 +
   * items 数组——many 受控读的产物）。不声明 = 生产默认（print 步骤 PRINT_UNAVAILABLE
   * 落审计），与集成桩的 opt-in 哲学一致。
   */
  const printStub = setup.print;
  const executor = createCommandExecutor({
    commands: bundle.commands as never[],
    rules: bundle.rules as never[],
    integrations: bundle.integrations as never[],
    machines: bundle.machines as never[],
    store,
    ...(plugins ? { plugins } : {}),
    uowFactory: () => new MemoryUnitOfWork(store),
    now: () => clockMs(setup.clock),
    functions,
    ...(printStub
      ? {
          print: async (request: { template: string; data: Row }) => {
            printCalls.push({ template: request.template, data: request.data });
            if (printStub.fail) throw new Error("渲染失败（测试桩）");
            return { attachmentId: `att-${printCalls.length}`, filename: `${request.template}.pdf`, mime: "application/pdf", size: 1 };
          },
        }
      : {}),
    /*
     * batch 命令的读取器（shop 案例 G5 的收口）：此前 harness 不注入它，`replenish.scan`
     * 这类 batch 命令在 DSL 测试里直接 `BATCH_UNSUPPORTED`，而服务端能跑——
     * 于是「重算」这条链路在测试里根本没有页面级用例，红绿都不说明问题。
     * 读器与内核同一个实现（memoryBatchReader），不是测试脚本里再抄一份。
     *
     * 第二参把 `.modu/models.json` 的 id → 表名映射带进来：batch.model 写的是模型 id
     * （`inventory`），真表是 `inventories`；少了这一步，读器会读到一张空表、
     * batch 静默 whenEmpty=skip，用例看到的是「命令成功但一行没动」。
     */
    batchReader: memoryBatchReader(store, modelTables),
    ...(setup.permission === "deny" ? { checkPermission: () => false } : {}),
    audit: (entry: { status: string; command: string }) => {
      audits.push({ status: entry.status, command: entry.command });
    },
  });
  return { executor, callCounts, printCalls, audits, store };
}

function callDelta(before: Map<string, number>, after: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, count] of after) out.set(id, count - (before.get(id) ?? 0));
  return out;
}

function checkCommandExpect(
  expect: CommandExpect,
  result: { ok: boolean; error?: { code: string }; data?: { derived?: Row; events?: Row[] } },
  context: {
    storeRows: Record<string, Row[]>;
    seedRows: Record<string, Row[]>;
    calls: Map<string, number>;
    caseAudits: Array<{ status: string }>;
    casePrints: Array<{ template: string; data: Row }>;
  },
): CaseResult {
  const fail = (message: string): CaseResult => ({ name: "case", pass: false, diff: message });

  if (expect.ok !== undefined && result.ok !== expect.ok) {
    return fail(`ok 期望 ${expect.ok}，实际 ${result.ok}（error: ${result.error?.code ?? "无"}）`);
  }
  if (expect.error?.code && result.error?.code !== expect.error.code) {
    return fail(`error.code 期望 ${expect.error.code}，实际 ${result.error?.code ?? "无"}`);
  }
  if (expect.derived) {
    const derived = result.data?.derived ?? {};
    if (!subsetMatch(expect.derived, derived)) return fail(diff("derived", expect.derived, derived));
  }
  if (expect.store) {
    for (const [resource, expectedRows] of Object.entries(expect.store)) {
      if (!rowsMatch(expectedRows, context.storeRows[resource] ?? [])) {
        return fail(diff(`store.${resource}`, expectedRows, context.storeRows[resource] ?? []));
      }
    }
  }
  if (expect.storeUnchanged) {
    for (const [resource, seedRows] of Object.entries(context.seedRows)) {
      if (!rowsMatch(seedRows, context.storeRows[resource] ?? [])) {
        return fail(`storeUnchanged 失败：${resource} 被写入（期望保持种子）`);
      }
    }
  }
  if (expect.events) {
    const actual = result.data?.events ?? [];
    if (actual.length !== expect.events.length) {
      return fail(diff("events 条数", expect.events.map((item) => item.name), actual.map((item) => item?.name)));
    }
    for (const [index, item] of expect.events.entries()) {
      const expected = { name: item.name, ...(item.payload ? { payload: item.payload } : {}) };
      if (!subsetMatch(expected, actual[index] ?? {})) return fail(diff(`events[${index}]`, expected, actual[index] ?? {}));
    }
  }
  if (expect.calls) {
    for (const item of expect.calls) {
      const actual = context.calls.get(item.integrationId) ?? 0;
      if (actual !== item.count) return fail(`集成 ${item.integrationId} 桩调用次数期望 ${item.count}，实际 ${actual}`);
    }
  }
  if (expect.print) {
    if (context.casePrints.length !== expect.print.length) {
      return fail(`打印桩调用条数期望 ${expect.print.length}，实际 ${context.casePrints.length}`);
    }
    for (const [index, item] of expect.print.entries()) {
      const actual = context.casePrints[index] ?? { template: "", data: {} };
      if (item.template !== undefined && actual.template !== item.template) {
        return fail(`print[${index}].template 期望 ${item.template}，实际 ${actual.template}`);
      }
      if (item.data && !subsetMatch(item.data, actual.data)) {
        return fail(diff(`print[${index}].data`, item.data, actual.data));
      }
    }
  }
  if (expect.newCalls !== undefined) {
    const total = [...context.calls.values()].reduce((sum, count) => sum + count, 0);
    if (total !== expect.newCalls) return fail(`新增桩调用总数期望 ${expect.newCalls}，实际 ${total}`);
  }
  if (expect.replay !== undefined) {
    const hasReplay = context.caseAudits.some((entry) => entry.status === "replay");
    if (hasReplay !== expect.replay) return fail(`replay 期望 ${expect.replay}，实际 ${hasReplay}`);
  }
  if (expect.audit) {
    for (const [status, count] of Object.entries(expect.audit)) {
      const actual = context.caseAudits.filter((entry) => entry.status === status).length;
      if (actual !== count) return fail(`审计 ${status} 次数期望 ${count}，实际 ${actual}`);
    }
  }
  return { name: "case", pass: true };
}

// ---------------------------------------------------------------- L1：规则

function runRuleCases(
  raw: Extract<TestFile, { target: { kind: "rule" } }>,
  project: DslTestProject,
  functions?: MbelFunctions | null,
): CaseResult[] {
  const rule = project.bundle.rules.find((item) => item.id === raw.target.id) as
    | { id: string; kind: "judge" | "compute"; expr?: string }
    | undefined;
  if (!rule) return [];
  const out: CaseResult[] = [];
  for (const testCase of raw.cases) {
    const env = readEnv(testCase.env);
    try {
      if (rule.kind === "compute") {
        const value = evaluateCompute(rule as never, env, functions);
        if (testCase.expectError) {
          out.push({ name: testCase.name, pass: false, diff: `期望错误 ${testCase.expectError}，实际求值成功` });
        } else if (!subsetMatch(testCase.expect, value)) {
          out.push({ name: testCase.name, pass: false, diff: diff("value", testCase.expect, value) });
        } else out.push({ name: testCase.name, pass: true });
      } else {
        const outcome = evaluateJudge(rule as never, env, functions);
        if (testCase.expectError) {
          out.push({ name: testCase.name, pass: false, diff: `期望错误 ${testCase.expectError}，实际求值成功` });
        } else if (!subsetMatch(testCase.expect, outcome.conclusion)) {
          out.push({ name: testCase.name, pass: false, diff: diff("conclusion", testCase.expect, outcome.conclusion) });
        } else out.push({ name: testCase.name, pass: true });
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : String(error);
      if (testCase.expectError && (code === testCase.expectError || message.includes(testCase.expectError))) {
        out.push({ name: testCase.name, pass: true });
      } else {
        out.push({ name: testCase.name, pass: false, diff: `求值抛错：${code ?? ""} ${message}`.trim() });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- L1：状态机

function runMachineCases(
  raw: Extract<TestFile, { target: { kind: "machine" } }>,
  project: DslTestProject,
  functions?: MbelFunctions | null,
): CaseResult[] {
  const spec = project.bundle.machines.find((item) => item.id === raw.target.id);
  if (!spec) return [];
  const out: CaseResult[] = [];
  for (const testCase of raw.cases) {
    try {
      const resolved = resolveTransition(spec as never, testCase.from, testCase.event, readEnv(testCase.env), functions);
      if (testCase.expect === "reject") {
        out.push({ name: testCase.name, pass: false, diff: `期望流转被拒，实际到达 ${resolved.to}` });
      } else if (resolved.to !== testCase.expect) {
        out.push({ name: testCase.name, pass: false, diff: diff("to", testCase.expect, resolved.to) });
      } else out.push({ name: testCase.name, pass: true });
    } catch {
      if (testCase.expect === "reject") out.push({ name: testCase.name, pass: true });
      else out.push({ name: testCase.name, pass: false, diff: `期望到达 ${testCase.expect}，实际流转被拒` });
    }
  }
  // 附加不变量点检：availableTransitions ⊆ transitionEvents（性质 P4 的单机版）
  for (const from of new Set(raw.cases.map((testCase) => testCase.from))) {
    const available = availableTransitions(spec as never, from, {}, functions).map((transition) => transition.event);
    const declared = transitionEvents(spec as never, from);
    if (available.some((event) => !declared.includes(event))) {
      out.push({ name: `(不变量) available ⊆ declared @${from}`, pass: false, diff: diff("available", declared, available) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- L1：表达式（$signal 编译与生产一致）

/** 与 spec/signals.ts 同一展开：{$signal:"x"} → {$state:"/__signals/x"} */
function expandSignals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandSignals);
  if (value === null || typeof value !== "object") return value;
  const record = value as Row;
  if (typeof record.$signal === "string") {
    const { $signal, ...rest } = record;
    return { ...rest, $state: `/__signals/${$signal}` };
  }
  const out: Row = {};
  for (const [key, item] of Object.entries(record)) out[key] = expandSignals(item);
  return out;
}

function runExpressionCases(
  raw: Extract<TestFile, { target: { kind: "expression" } }>,
  functions?: MbelFunctions | null,
): CaseResult[] {
  const out: CaseResult[] = [];
  for (const testCase of raw.cases) {
    const state: Row = structuredClone(readEnv(testCase.state));
    // 信号初值按生产 readPath 语义放进嵌套键（/__signals/x → __signals.x）
    for (const [name, initial] of Object.entries(readEnv((testCase as unknown as Row).signals))) {
      const bucket = (state.__signals ??= {}) as Row;
      bucket[name] = initial;
    }
    const ctx = { get: (target: string) => readPath(state, target), event: testCase.event, functions };
    try {
      const value = resolveValue(expandSignals(testCase.expr), ctx);
      if (testCase.expectError) {
        out.push({ name: testCase.name, pass: false, diff: `期望错误 ${testCase.expectError}，实际求值成功` });
      } else if (!subsetMatch(testCase.expect, value)) {
        out.push({ name: testCase.name, pass: false, diff: diff("value", testCase.expect, value) });
      } else out.push({ name: testCase.name, pass: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: string }).code;
      if (testCase.expectError && (code === testCase.expectError || message.includes(testCase.expectError))) {
        out.push({ name: testCase.name, pass: true });
      } else out.push({ name: testCase.name, pass: false, diff: `求值抛错：${message}` });
    }
  }
  return out;
}

// ---------------------------------------------------------------- L2：命令

async function runCommandCases(
  raw: Extract<TestFile, { target: { kind: "command" } }>,
  project: DslTestProject,
  functions?: MbelFunctions | null,
): Promise<CaseResult[]> {
  const setup: CommandSetup = raw.setup ?? {};
  const seedRows: Record<string, Row[]> = structuredClone(setup.store ?? {});
  const harness = buildHarness(project.bundle, setup, functions, project.plugins);
  const out: CaseResult[] = [];
  for (const testCase of raw.cases) {
    const before = new Map(harness.callCounts);
    const printBefore = harness.printCalls.length;
    const auditBefore = harness.audits.length;
    const invocation = await harness.executor.invoke(raw.target.id, testCase.input, {
      actor: testCase.actor ?? "tester",
      source: testCase.source ?? "ui",
      params: setup.params ?? {},
    });
    const calls = callDelta(before, new Map(harness.callCounts));
    const caseAudits = harness.audits.slice(auditBefore);
    const casePrints = harness.printCalls.slice(printBefore);
    const check = checkCommandExpect(testCase.expect, invocation as never, {
      storeRows: dumpStore(harness.store),
      seedRows,
      calls,
      caseAudits,
      casePrints,
    });
    out.push({ ...check, name: testCase.name });
  }
  setIntegrationRunner(null);
  return out;
}

// ---------------------------------------------------------------- L2：页面动作流

interface CapturedRequest {
  op: string;
  resource: string;
  filter?: unknown;
}

function mockDataProvider(rows: Record<string, Row[]>, capture: CapturedRequest[]): unknown {
  const applyEq = (data: Row[], filters: unknown): Row[] => {
    const list = Array.isArray(filters) ? filters : filters ? [filters] : [];
    return data.filter((row) =>
      list.every((filter) => {
        const item = filter as { field?: string; operator?: string; value?: unknown };
        if (item.operator !== "eq" || !item.field) return true;
        return String(row[item.field]) === String(item.value);
      }),
    );
  };
  return {
    getList: async (params: { resource: string; filters?: unknown }) => {
      capture.push({ op: "list", resource: params.resource, filter: params.filters });
      const data = applyEq(rows[params.resource] ?? [], params.filters);
      return { data, total: data.length };
    },
    getOne: async (params: { resource: string; id: unknown }) => {
      capture.push({ op: "one", resource: params.resource });
      const hit = (rows[params.resource] ?? []).find((row) => String(row.id) === String(params.id));
      if (!hit) throw new Error(`mock: ${params.resource}#${String(params.id)} 不存在`);
      return { data: hit };
    },
    create: async (params: { resource: string; variables: Row }) => {
      capture.push({ op: "create", resource: params.resource });
      const table = (rows[params.resource] ??= []);
      const row = { id: `mock-${table.length + 1}`, ...params.variables };
      table.push(row);
      return { data: row };
    },
    update: async (params: { resource: string; id: unknown; variables: Row }) => {
      capture.push({ op: "update", resource: params.resource });
      const table = (rows[params.resource] ??= []);
      const index = table.findIndex((row) => String(row.id) === String(params.id));
      if (index < 0) throw new Error(`mock: ${params.resource}#${String(params.id)} 不存在`);
      table[index] = { ...table[index]!, ...params.variables };
      return { data: table[index]! };
    },
    deleteOne: async (params: { resource: string; id: unknown }) => {
      capture.push({ op: "delete", resource: params.resource });
      const table = (rows[params.resource] ??= []);
      const index = table.findIndex((row) => String(row.id) === String(params.id));
      if (index >= 0) table.splice(index, 1);
      return { data: null };
    },
  };
}

function checkPageExpect(
  expect: PageFlow["expect"],
  context: { state: Row; requests: CapturedRequest[]; notified: Array<{ type: string; message: string }>; errors: string[] },
): CaseResult {
  if (!expect) return { name: "expect", pass: true };
  if (expect.state) {
    for (const [path, expected] of Object.entries(expect.state)) {
      // 键是 JSON-Pointer（生产约定），从实际状态树解析后做子集匹配
      const actual = path.startsWith("/") ? readPath(context.state, path) : (context.state as Row)[path];
      if (!subsetMatch(expected, actual)) return { name: "expect", pass: false, diff: diff(`state ${path}`, expected, actual) };
    }
  }
  if (expect.requests) {
    for (const expected of expect.requests) {
      const hit = context.requests.find((request) =>
        (expected.op === undefined || request.op === expected.op)
        && (expected.resource === undefined || request.resource === expected.resource)
        && (expected.filter === undefined || canonical(expected.filter) === canonical(request.filter)),
      );
      if (!hit) return { name: "expect", pass: false, diff: diff("request", expected, context.requests) };
    }
  }
  if (expect.notified) {
    for (const expected of expect.notified) {
      const hit = context.notified.find((item) =>
        (expected.type === undefined || item.type === expected.type)
        && (expected.message === undefined || item.message.includes(expected.message)),
      );
      if (!hit) return { name: "expect", pass: false, diff: diff("notified", expected, context.notified) };
    }
  }
  if (expect.errors) {
    for (const expected of expect.errors) {
      if (!context.errors.some((message) => message.includes(expected))) {
        return { name: "expect", pass: false, diff: `错误信息未包含「${expected}」：${canonical(context.errors)}` };
      }
    }
  }
  return { name: "expect", pass: true };
}

interface RuntimeHandle {
  run: (actions: unknown, event?: Row) => Promise<void>;
  getState: () => Row;
  elements: Record<string, Row>;
}

function createPageRuntimeFor(
  host: DslTestHost,
  compiled: { elements: Record<string, Row> },
  providerRows: Record<string, Row[]>,
  harness: ExecutorHarness,
  params: Row,
  capture: CapturedRequest[],
  notified: Array<{ type: string; message: string }>,
  errors: string[],
  functions?: MbelFunctions | null,
): RuntimeHandle {
  const queryClient = host.createQueryClient();
  const runtime = createSpecRuntime({
    spec: compiled as never,
    queryClient: queryClient as never,
    getDataProvider: (() => mockDataProvider(providerRows, capture)) as never,
    mbelFunctions: functions,
    onNotify: (type, message) => notified.push({ type, message }),
    onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    runCommand: async (name, input) => {
      const result = await harness.executor.invoke(name, input, { actor: "tester", source: "ui", params });
      return result.ok
        ? { ok: true, data: result.data }
        : { ok: false, error: { code: result.error?.code ?? "COMMAND_FAILED", message: result.error?.message ?? "" } };
    },
  });
  return {
    run: runtime.run as unknown as RuntimeHandle["run"],
    getState: runtime.getState as unknown as RuntimeHandle["getState"],
    elements: compiled.elements,
  };
}

function providerRowsFrom(setup: { providers?: Record<string, Record<string, Row[]>> }): Record<string, Row[]> {
  const rows: Record<string, Row[]> = {};
  for (const table of Object.values(setup.providers ?? {})) Object.assign(rows, table);
  return rows;
}

function compilePage(project: DslTestProject, pageId: string): { elements: Record<string, Row> } | { errors: string[] } {
  const spec = project.pages.get(pageId);
  if (!spec) return { errors: [`页面不存在：${pageId}`] };
  const compiled = compileSignals(spec as never) as never as { elements: Record<string, Row> };
  const specErrors = validateSpec(compiled as never) as { errors: string[] };
  if (specErrors.errors.length > 0) {
    return { errors: [`页面 spec 校验失败：${specErrors.errors.slice(0, 3).join("；")}`] };
  }
  return compiled;
}

async function runPageFlows(
  raw: Extract<TestFile, { target: { kind: "page" } }>,
  project: DslTestProject,
  host: DslTestHost,
  functions?: MbelFunctions | null,
): Promise<CaseResult[]> {
  const setup = raw.setup ?? {};
  const out: CaseResult[] = [];
  for (const flow of raw.flows) {
    const harness = buildHarness(project.bundle, setup.commands ?? {}, functions, project.plugins);
    const capture: CapturedRequest[] = [];
    const notified: Array<{ type: string; message: string }> = [];
    const errors: string[] = [];
    let runtime: RuntimeHandle | null = null;
    let failed: CaseResult | null = null;
    try {
      const compiled = compilePage(project, raw.target.id);
      if ("errors" in compiled) {
        failed = { name: flow.name, pass: false, diff: compiled.errors.join("；") };
      } else {
        runtime = createPageRuntimeFor(host, compiled, providerRowsFrom(setup), harness, setup.commands?.params ?? {}, capture, notified, errors, functions);
        for (const step of flow.steps) {
          if ("mount" in step) {
            for (const element of Object.values(compiled.elements)) {
              await runtime.run((element as { mount?: unknown }).mount as never);
            }
          } else if ("event" in step) {
            const element = compiled.elements[step.event.element];
            if (!element) {
              failed = { name: flow.name, pass: false, diff: `事件指向不存在的元素：${step.event.element}` };
              break;
            }
            const actions = (element.events as Record<string, unknown> | undefined)?.[step.event.name];
            await runtime.run(actions as never, step.event.payload);
          } else if ("run" in step) {
            await runtime.run(step.run as never);
          }
        }
      }
    } catch (error) {
      failed = { name: flow.name, pass: false, diff: `流程执行抛错：${error instanceof Error ? error.message : String(error)}` };
    }
    if (!failed && flow.expect && runtime) {
      const check = checkPageExpect(flow.expect, {
        state: runtime.getState(),
        requests: capture,
        notified,
        errors,
      });
      failed = check.pass ? null : { ...check, name: flow.name };
    }
    setIntegrationRunner(null);
    out.push(failed ?? { name: flow.name, pass: true });
  }
  return out;
}

// ---------------------------------------------------------------- L3：场景

async function runScenario(
  raw: Extract<TestFile, { target: { kind: "scenario" } }>,
  project: DslTestProject,
  host: DslTestHost,
  functions?: MbelFunctions | null,
): Promise<CaseResult[]> {
  const setup = raw.setup ?? {};
  const out: CaseResult[] = [];
  const harness = buildHarness(project.bundle, setup, functions, project.plugins);
  const providerRows = providerRowsFrom(setup);
  const pageRuntimes = new Map<string, RuntimeHandle>();

  const pageRuntimeFor = (pageId: string): RuntimeHandle => {
    const existing = pageRuntimes.get(pageId);
    if (existing) return existing;
    const compiled = compilePage(project, pageId);
    if ("errors" in compiled) throw new Error(compiled.errors.join("；"));
    const handle = createPageRuntimeFor(host, compiled, providerRows, harness, setup.params ?? {}, [], [], [], functions);
    pageRuntimes.set(pageId, handle);
    return handle;
  };

  for (const [index, step] of raw.steps.entries()) {
    if ("command" in step) {
      const result = await harness.executor.invoke(step.command, step.input, {
        actor: step.actor ?? "tester",
        source: "ui",
        params: setup.params ?? {},
      });
      if (step.expect?.ok !== undefined && result.ok !== step.expect.ok) {
        out.push({ name: `steps[${index}] ${step.command}`, pass: false, diff: `ok 期望 ${step.expect.ok}，实际 ${result.ok}（${result.error?.code ?? ""}）` });
      } else if (step.expect?.error?.code && result.error?.code !== step.expect.error.code) {
        out.push({ name: `steps[${index}] ${step.command}`, pass: false, diff: `error 期望 ${step.expect.error.code}，实际 ${result.error?.code ?? "无"}` });
      } else out.push({ name: `steps[${index}] ${step.command}`, pass: true });
    } else if ("event" in step) {
      const label = `steps[${index}] ${step.event.page}.${step.event.name}`;
      try {
        const runtime = pageRuntimeFor(step.event.page);
        const element = runtime.elements[step.event.element];
        if (!element) throw new Error(`元素不存在：${step.event.element}`);
        const actions = (element.events as Record<string, unknown> | undefined)?.[step.event.name];
        await runtime.run(actions, step.event.payload);
        out.push({ name: label, pass: true });
      } catch (error) {
        out.push({ name: label, pass: false, diff: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  if (raw.expect?.store) {
    const storeRows = dumpStore(harness.store);
    for (const [resource, expectedRows] of Object.entries(raw.expect.store)) {
      if (!rowsMatch(expectedRows, storeRows[resource] ?? [])) {
        out.push({ name: `expect.store.${resource}`, pass: false, diff: diff(resource, expectedRows, storeRows[resource] ?? []) });
      } else out.push({ name: `expect.store.${resource}`, pass: true });
    }
  }
  if (raw.expect?.audit) {
    for (const [status, count] of Object.entries(raw.expect.audit)) {
      const actual = harness.audits.filter((entry) => entry.status === status).length;
      if (actual !== count) out.push({ name: `expect.audit.${status}`, pass: false, diff: `期望 ${count}，实际 ${actual}` });
      else out.push({ name: `expect.audit.${status}`, pass: true });
    }
  }
  setIntegrationRunner(null);
  return out;
}

// ---------------------------------------------------------------- 总入口

export async function runTestFile(project: DslTestProject, relativeFile: string, host: DslTestHost): Promise<FileResult> {
  await ensureMbel();
  const entry = project.tests.find((item) => item.file === relativeFile);
  if (!entry) return { file: relativeFile, kind: "?", target: "?", cases: [], errors: ["测试文件不存在"] };
  const raw = entry.raw;
  const integrity = validateTestFile(project, raw);
  const base = { file: relativeFile, kind: String(raw.target?.kind ?? "?"), target: String(raw.target?.id ?? "?"), tier: raw.tier };
  if (integrity.length > 0) return { ...base, cases: [], errors: integrity };

  let functions: MbelFunctions | null = null;
  if (project.bundle.functions && project.bundle.functions.length > 0) {
    const parsed = parseFunctionsFile(project.bundle.functions);
    if (!parsed.ok) {
      return { ...base, cases: [], errors: [`functions 解析失败（${parsed.code}）：${parsed.message}`] };
    }
    functions = parsed.functions;
  }

  if (raw.target.kind === "rule") return { ...base, cases: runRuleCases(raw as never, project, functions), errors: [] };
  if (raw.target.kind === "machine") return { ...base, cases: runMachineCases(raw as never, project, functions), errors: [] };
  if (raw.target.kind === "expression") return { ...base, cases: runExpressionCases(raw as never, functions), errors: [] };
  if (raw.target.kind === "command") return { ...base, cases: await runCommandCases(raw as never, project, functions), errors: [] };
  if (raw.target.kind === "page") return { ...base, cases: await runPageFlows(raw as never, project, host, functions), errors: [] };
  return { ...base, cases: await runScenario(raw as never, project, host, functions), errors: [] };
}

export async function runProjectTests(project: DslTestProject, host: DslTestHost): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for (const { file } of project.tests) {
    results.push(await runTestFile(project, file, host));
  }
  return results;
}
