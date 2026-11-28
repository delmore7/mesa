/**
 * DSL 测试工件格式（docs/requirements/dsl-testing-and-formal.md §2.2 的权威形状）。
 *
 * 测试也是 spec：JSON 数据、随项目进 git、走同一道「校验 → diff → 应用」闸门。
 * 断言词汇刻意保持小——复杂断言拆成多个 case，不为测试发明新 DSL 语法。
 */

/** 五档表达力台账标注（dsl-testing-and-formal.md §3.6） */
export type Tier = "①" | "②a" | "②b" | "③" | "④" | "⑤";

export interface TestTarget {
  kind: "rule" | "machine" | "expression" | "command" | "page" | "scenario";
  /** rule/machine/command/page 指向项目 spec 的 id；expression/scenario 是文件内标签 */
  id: string;
}

/** 断言 6：五档标注（可选；进覆盖率台账） */
export interface TestEnvelope {
  target: TestTarget;
  tier?: Tier;
  note?: string;
}

// ---------------------------------------------------------------- L1 单元

export interface RuleCase {
  name: string;
  /** MBEL env：键必须 ⊆ 规则声明的 inputs */
  env: Record<string, unknown>;
  /** judge → 与 conclusion 深比较；compute → 与 value 深比较 */
  expect?: unknown;
  /** 期望求值失败（MbelError code，如 EXPR_TYPE_ERROR） */
  expectError?: string;
}

export interface RuleTestFile extends TestEnvelope {
  target: TestTarget & { kind: "rule" };
  cases: RuleCase[];
}

export interface MachineCase {
  name: string;
  from: string;
  event: string;
  /** guard 求值 env（通常 { row, params }） */
  env?: Record<string, unknown>;
  /** 期望的目标状态；流转被拒绝（事件不合法 / guard 未过）填 "reject" */
  expect: string;
}

export interface MachineTestFile extends TestEnvelope {
  target: TestTarget & { kind: "machine" };
  cases: MachineCase[];
}

export interface ExpressionCase {
  name: string;
  /** 页面层值表达式（字面量 / $state / $signal / $event / $template / $cond / $computed / $expr） */
  expr: unknown;
  /** $state 读取的状态树（键为嵌套明文：readPath 把 "/a/b" 解析为 a.b） */
  state?: Record<string, unknown>;
  /** $event 读取的事件载荷 */
  event?: Record<string, unknown>;
  /** $signal 的信号初值（信号名 → 值；按生产语义落到 __signals 命名空间） */
  signals?: Record<string, unknown>;
  expect?: unknown;
  expectError?: string;
}

export interface ExpressionTestFile extends TestEnvelope {
  target: TestTarget & { kind: "expression" };
  cases: ExpressionCase[];
}

// ---------------------------------------------------------------- L2 集成

export interface CommandSetup {
  /** 种子表：resource → 行数组（每行含 id） */
  store?: Record<string, Array<Record<string, unknown>>>;
  /** 项目参数包（modu_param 解析后的形态） */
  params?: Record<string, unknown>;
  /** 集成桩：集成 id → 固定响应（未声明的集成调用 = 零网络快速失败，铁律 2） */
  integrations?: Record<string, { response?: unknown; fail?: boolean }>;
  /**
   * 打印桩：声明即注入 print 执行器（记录每次请求，返回固定 attachmentId）——
   * 打印命令的用例才能断言 data 装配（order/items 数组）。不声明 = 生产默认
   * （print 步骤 PRINT_UNAVAILABLE 落审计），要测「渲染服务没配」的负例就不声明。
   * `fail: true` 模拟渲染服务失败（命令映射 PRINT_FAILED）。
   */
  print?: { fail?: boolean };
  /** 注入时钟（ISO 或 ms）——测试必须可重放 */
  clock?: string | number;
  /** 权限桩：填 "deny" 时 checkPermission 恒 false（测拒绝路径） */
  permission?: "deny";
}

export interface CommandCase {
  name: string;
  input: Record<string, unknown>;
  actor?: string;
  source?: "ui" | "import" | "api" | "timer";
  expect: CommandExpect;
}

export interface CommandExpect {
  ok?: boolean;
  error?: { code: string };
  /** derived 子集匹配 */
  derived?: Record<string, unknown>;
  /** store 全表匹配：每个期望行子集匹配一行实际行，且行数一致 */
  store?: Record<string, Array<Record<string, unknown>>>;
  storeUnchanged?: boolean;
  /**
   * 领域事件断言（emit 声明与插件 `patch.events` 汇进同一条口）：
   * 按声明顺序逐项子集匹配（payload 为键子集），且期望条数 === 实际条数。
   * 命令失败时无 `data`，故拒绝/回滚路径的「零事件」写成 `"events": []`。
   */
  events?: Array<{ name: string; payload?: Record<string, unknown> }>;
  /** 按集成 id 的成功调用次数 */
  calls?: Array<{ integrationId: string; count: number }>;
  /**
   * 打印桩调用断言（本 case 的新增调用）：按声明顺序逐项子集匹配
   * （template 全等 + data 键子集），且期望条数 === 实际条数。
   */
  print?: Array<{ template?: string; data?: Record<string, unknown> }>;
  /** 本 case 新增调用总数 */
  newCalls?: number;
  /** 幂等重放（审计 status = replay） */
  replay?: boolean;
  /** 审计终态计数（ok/rejected/failed/replay → 次数） */
  audit?: Record<string, number>;
}

export interface CommandTestFile extends TestEnvelope {
  target: TestTarget & { kind: "command" };
  setup?: CommandSetup;
  cases: CommandCase[];
}

// ---------------------------------------------------------------- L2 页面动作流

export interface PageSetup {
  /** mock 数据源：数据源 id → resource → 种子行 */
  providers?: Record<string, Record<string, Array<Record<string, unknown>>>>;
  /** 页面里的 command.invoke 所需的命令测试环境（内存库/桩/参数/时钟） */
  commands?: CommandSetup;
}

export type PageStep =
  | { mount: true }
  | { event: { element: string; name: string; payload?: Record<string, unknown> } }
  | { run: unknown };

export interface PageFlow {
  name: string;
  steps: PageStep[];
  expect?: PageExpect;
}

export interface PageExpect {
  /** 状态子集匹配（对象递归子集；数组整体深比较） */
  state?: Record<string, unknown>;
  /** provider 请求断言（子集匹配：op/resource/filter） */
  requests?: Array<{ op?: string; resource?: string; filter?: Record<string, unknown> }>;
  /** notify 断言（子集匹配） */
  notified?: Array<{ type?: string; message?: string }>;
  /** 动作错误信息包含断言 */
  errors?: string[];
}

export interface PageTestFile extends TestEnvelope {
  target: TestTarget & { kind: "page" };
  setup?: PageSetup;
  flows: PageFlow[];
}

// ---------------------------------------------------------------- L3 场景

export interface ScenarioSetup extends CommandSetup {
  providers?: Record<string, Record<string, Array<Record<string, unknown>>>>;
}

export type ScenarioStep =
  | { command: string; input: Record<string, unknown>; actor?: string; expect?: { ok?: boolean; error?: { code: string } } }
  | { event: { page: string; element: string; name: string; payload?: Record<string, unknown> } };

export interface ScenarioTestFile extends TestEnvelope {
  target: TestTarget & { kind: "scenario" };
  setup?: ScenarioSetup;
  steps: ScenarioStep[];
  expect?: {
    store?: Record<string, Array<Record<string, unknown>>>;
    audit?: Record<string, number>;
  };
}

export type TestFile =
  | RuleTestFile
  | MachineTestFile
  | ExpressionTestFile
  | CommandTestFile
  | PageTestFile
  | ScenarioTestFile;

// ---------------------------------------------------------------- 运行结果

export interface CaseResult {
  name: string;
  pass: boolean;
  /** 失败时的期望/实际差异（人读 + JSON 可读） */
  diff?: string;
}

export interface FileResult {
  file: string;
  kind: string;
  target: string;
  tier?: Tier;
  cases: CaseResult[];
  /** 文件级错误（格式/引用完整性）——存在时 cases 为空 */
  errors: string[];
}

export const TIER_VALUES: readonly Tier[] = ["①", "②a", "②b", "③", "④", "⑤"];
