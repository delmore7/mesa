/**
 * LogicBundle 校验器（business-logic.md §1.4 / §3.6 / §3.4.10）。
 *
 * 断言先写、再改实现——本文件是这些断言的执行者：
 *  - 断言 3：表达式引用（dump_ast 的 member(id:…)）与 env/inputs 声明逐一对齐；
 *  - 断言 9：引用了已 disable 的规则 → 报错；
 *  - 断言 10：sealed 字段被 override 修改 → resolveLogic 已记 mismatch，这里并入报告；
 *  - 断言 11g：effect:"write" 的集成出现在 beforeLoad/enrich → 校验失败；
 *  - 断言 11h：onError:"continue" 无 default → 校验失败；
 *  - 断言 11i：单命令外部调用步数 > 8 → 校验失败；
 *  - 断言 11k：forEach / parallel / chain.branches / 补偿节点 → 校验失败并给替代建议；
 *  - 断言 11l：命令级 `emit` 声明（§3.4.4）——形态与 $引用 对齐 + 发布/订阅名字双向对齐告警；
 *  - 断言 11m：命令级 `transition` 声明（§3.3）——machine/event 引用对齐 + 状态列唯一写入口
 *    （persist 不得写状态字段）+ batch 互斥；
 *  - 断言 12：非法流转（from/event 不在 states）被拒绝；不可达 / 无出边状态被报告；
 *  - 断言 14：override 失配（指向已删 id / 未知字段）进报告；
 *  - §3.6：比较节点右侧的内联数字字面量 → 告警（阈值应引用 params.<key>），
 *    结构性常量可用 options.structuralConstants 豁免（豁免口径必须显式声明，防噪音化）。
 */
import { astTree, checkMbel, collectRefs, dumpMbelAst, parseFunctionsFile, type MbelFunctions } from "../mbel/bridge.ts";
import type { DumpNode } from "../mbel/refs.ts";
import type {
  CommandSpec,
  IntegrationSpec,
  LogicBundle,
  LogicIssue,
  MbelExpr,
  MismatchReport,
  PersistStep,
  SlotStep,
  StateMachineSpec,
  StepRef,
  ValidationReport,
} from "./types.ts";
import {
  CALL_BUDGET,
  SLOT_PIPELINE,
  STEP_COMMON_KEYS,
  STEP_DISCRIMINANTS,
  STEP_INTO_MODE,
  STEP_INTO_ROOTS,
  STEP_KNOWN_KEYS,
  STEP_REF_ROOTS as REF_ROOTS,
  discriminantOf,
} from "./types.ts";
import { lintLogic } from "./lint.ts";
import { parseNumberFormat } from "./numbering.ts";

export interface ValidateLogicOptions {
  /** 已注册插件名集合（缺省则跳过 plugin 步骤的注册检查） */
  plugins?: ReadonlySet<string>;
  /** `.modu/scripts/` 里**所有**文件名集合（含 UI 组件）；用来区分「没文件」与「没声明 server」 */
  pluginFiles?: ReadonlySet<string>;
  /**
   * `.modu/extensions/` 明确关闭的插件名（启用清单存在时）：引用了要失败闭合，
   * 不能退化成「有文件但没声明 server」的提示——那是两种修法，混成一条会误导。
   */
  pluginDisabled?: ReadonlySet<string>;
  /** 被 disable 的 base id（resolveLogic 返回；引用它们的步骤 → RULE_REF_DISABLED，断言 9） */
  disabled?: ReadonlySet<string>;
  /** 内联阈值检查：默认 "warning"；"off" 关闭（不建议——会让「改阈值要发版」回潮） */
  inlineThresholds?: "warning" | "off";
  /** 结构性常量豁免（pH 的物理边界 0–14、百分比 100 等；§3.6 要求豁免口径显式） */
  structuralConstants?: number[];
  /** resolveLogic 的失配报告（断言 14：并入最终报告） */
  mismatches?: MismatchReport[];
  /** 已建模表的 id 集合（batch.model / reset.model 的存在性检查） */
  models?: ReadonlySet<string>;
  /**
   * 已解析的表达式函数集（.modu/logic/functions.json）。
   * 未传时若 bundle.functions 存在则就地解析；解析失败记为 FUNC_* 错误。
   */
  functions?: MbelFunctions | null;
  /**
   * 列型快照（`schema.table.column` → PG 类型串），交给数值 lint 做 schema 感知检查
   * （mbel-numeric-review-feedback.md §3.1）。缺省 = 只跑除法守卫，不跑列型检查。
   */
  columnTypes?: Record<string, string>;
  /** 实体表名：`entity.<列>` 引用按它查列型（缺省按列名唯一匹配） */
  entityTable?: string;
}

const COMPARISON_OPS = new Set([">", "<", ">=", "<=", "==", "!="]);
/** §3.4.10 决策三明确不做的形态：出现即报错 + 替代建议 */
const FORBIDDEN_STEP_KEYS: Record<string, string> = {
  forEach: "批量走导入命令（同一命令循环调用），不要在链里循环",
  parallel: "顺序是默认也是唯一语义；确需并行请用插件或外部工作流",
  branches: "需要分支说明这是流程不是数据流——交给插件或外部工作流（铁律 8）",
  compensate: "补偿/回滚链是分布式事务——交给外部工作流（铁律 8）",
  retry: "重试在集成定义里配置（retry.times），不在步骤上",
};

export async function validateLogic(bundle: LogicBundle, options: ValidateLogicOptions = {}): Promise<ValidationReport> {
  const errors: LogicIssue[] = [];
  const warnings: LogicIssue[] = [];
  const issue = (severity: "error" | "warning", code: string, message: string, at?: string, hint?: string): void => {
    (severity === "error" ? errors : warnings).push(hint ? { code, severity, message, at, hint } : { code, severity, message, at });
  };

  const ruleIds = new Set<string>();
  const machineIds = new Set<string>();
  const commandIds = new Set<string>();
  const integrationIds = new Set<string>();

  // 表达式函数：优先用调用方已解析的实例；否则从 bundle 就地解析。
  // 校验失败不中断——后面每条表达式都会以「未知函数」报错，先给出根因。
  let functions = options.functions ?? null;
  if (!functions && bundle.functions && bundle.functions.length > 0) {
    try {
      const parsed = parseFunctionsFile({ version: 1, functions: bundle.functions });
      if (parsed.ok) functions = parsed.functions;
      else issue("error", parsed.code, `functions 文件校验失败：${parsed.message}`, "functions");
    } catch (error) {
      issue(
        "error",
        "KERNEL_UNAVAILABLE",
        `functions 文件校验需要 MBEL 内核：${error instanceof Error ? error.message : String(error)}`,
        "functions",
      );
    }
  }
  if (functions) options = { ...options, functions };

  const checkDup = (kind: string, id: string, set: Set<string>, at: string): void => {
    if (set.has(id)) issue("error", "LOGIC_ID_DUP", `${kind} id 重复：${id}`, at);
    set.add(id);
  };

  for (const rule of bundle.rules) checkDup("rule", rule.id, ruleIds, `rule:${rule.id}`);
  for (const machine of bundle.machines) checkDup("machine", machine.id, machineIds, `machine:${machine.id}`);
  for (const command of bundle.commands) checkDup("command", command.id, commandIds, `command:${command.id}`);
  for (const integration of bundle.integrations) checkDup("integration", integration.id, integrationIds, `integration:${integration.id}`);

  // ---- 规则（①②a）----
  for (const rule of bundle.rules) {
    const at = `rule:${rule.id}`;
    if (rule.kind === "judge" && (rule.rules ?? []).length === 0 && rule.default === undefined) {
      issue("error", "RULE_EMPTY", `judge 规则 ${rule.id} 没有 rules 也没有 default`, at);
    }
    if (rule.kind === "compute" && typeof rule.expr !== "string") {
      issue("error", "RULE_EMPTY", `compute 规则 ${rule.id} 缺少 expr`, at);
    }
    const inputs = new Set(rule.inputs ?? []);
    if (!rule.inputs || rule.inputs.length === 0) {
      issue("warning", "RULE_NO_INPUTS", `规则 ${rule.id} 未声明 inputs——引用对齐检查无从谈起`, at, "声明 inputs: [\"row\", \"params\"]");
    }
    const exprs: Array<[string, string]> = [];
    for (const [index, branch] of (rule.rules ?? []).entries()) exprs.push([`${at}#rules[${index}].when`, branch.when]);
    if (typeof rule.expr === "string") exprs.push([`${at}#expr`, rule.expr]);
    for (const [where, source] of exprs) {
      checkExpression(source, inputs, where, issue, options);
    }
  }

  // ---- 状态机（③，断言 12）----
  for (const machine of bundle.machines) {
    validateMachine(machine, issue, options);
  }

  // ---- 集成（§3.4.10）----
  const integrationById = new Map<string, IntegrationSpec>();
  for (const integration of bundle.integrations) {
    const at = `integration:${integration.id}`;
    integrationById.set(integration.id, integration);
    if (integration.kind === "app") {
      // 应用间调用（req-20261101-distributed-app-binding S3）：目标必须是 peer id + 命令 id
      if (!integration.app || !integration.command) {
        issue("error", "INTEGRATION_APP_TARGET", `集成 ${integration.id} 是 kind:"app"，必须声明 app 与 command`, at);
      }
    } else if (!integration.endpoint || !/^https?:\/\//.test(integration.endpoint)) {
      issue("error", "INTEGRATION_ENDPOINT", `集成 ${integration.id} 的 endpoint 必须是 http(s) URL`, at);
    }
    if ((integration.timeoutMs ?? 3_000) > 3_000) {
      issue("error", "INTEGRATION_TIMEOUT", `集成 ${integration.id} 的 timeoutMs 超过预算上限 3000ms（§3.4.10 决策四）`, at);
    }
    const tokenRef = integration.auth?.tokenRef;
    if (tokenRef && (/\s/.test(tokenRef) || /^bearer /i.test(tokenRef))) {
      issue("warning", "INTEGRATION_TOKEN_LITERAL", `集成 ${integration.id} 的 tokenRef 疑似内联了凭据值（必须只存引用名）`, at);
    }
    // outbox 订阅（server-runtime.md §6）：投递是外部写——effect:"read" 声明 events → 校验失败
    if (integration.events !== undefined && integration.effect !== "write") {
      issue("error", "INTEGRATION_EVENTS_MISMATCH", `集成 ${integration.id} 订阅了 outbox 事件但 effect 为 "${integration.effect}"——投递是外部写，只允许 effect:"write"`, at, "改 effect 为 write，或把投递逻辑移进 effect:write 的独立集成");
    }
  }

  // ---- 命令（④）----
  const emittedNames = new Set<string>();
  const machineById = new Map<string, StateMachineSpec>(bundle.machines.map((machine) => [machine.id, machine]));
  for (const command of bundle.commands) {
    validateCommand(command, ruleIds, integrationById, machineById, issue, options);
    for (const spec of command.emit ?? []) emittedNames.add(spec.name);
  }

  // 发布/订阅双向对齐（server-runtime.md §6）：名字对不上的故障最难查——
  // 事件安静地躺在 outbox 里永远 pending，页面上一切正常。
  const subscribedNames = new Set<string>();
  for (const integration of bundle.integrations) {
    for (const name of integration.events ?? []) {
      subscribedNames.add(name);
      if (!emittedNames.has(name)) {
        issue(
          "warning",
          "EVENT_NO_PRODUCER",
          `集成 ${integration.id} 订阅事件「${name}」，但没有任何命令 emit 发布它`,
          `integration:${integration.id}`,
          "若事件由代码插件的 patch.events 产生可忽略（静态分析看不见插件）；否则在命令上补 emit",
        );
      }
    }
  }
  for (const command of bundle.commands) {
    for (const [index, spec] of (command.emit ?? []).entries()) {
      if (typeof spec.name !== "string" || !subscribedNames.has(spec.name)) {
        issue(
          "warning",
          "EVENT_NO_SUBSCRIBER",
          `命令 ${command.id} 发布事件「${String(spec.name)}」，但没有集成用 events 订阅它`,
          `${command.id}#emit[${index}]`,
          "补一条 effect:\"write\" 的集成并写 events: [\"" + String(spec.name) + "\"]，否则事件只会留在 outbox",
        );
      }
    }
  }

  // ---- override 失配（断言 14）----
  for (const mismatch of options.mismatches ?? []) {
    issue("error", mismatch.code, mismatch.message, `${mismatch.kind}:${mismatch.id}（${mismatch.layer} 层）`);
  }

  // ---- schema 感知 lint（mbel-numeric-review-feedback.md §3.1）----
  /*
   * 为什么放在 validateLogic 里而不是单独一个门禁：`logic_apply` 写入前、`modu check`、
   * serve 启动三处都走这一个函数——lint 挂在这里就自动是「同一套判定」，不会出现
   * 「CLI 说没问题、服务端起不来」。severity 一律 warning（§5-1 拍板）。
   */
  try {
    for (const finding of lintLogic(bundle, { columnTypes: options.columnTypes, entityTable: options.entityTable })) {
      issue(finding.severity, finding.code, finding.message, finding.at, finding.hint);
    }
  } catch (error) {
    // 内核未就绪：lint 跑不了。这**不是**「没问题」，如实说清楚（空集合当通过是这里最坏的结果）
    issue(
      "warning",
      "LINT_SKIPPED",
      `数值 lint 未执行（MBEL 内核未就绪）：${error instanceof Error ? error.message : String(error)}`,
      "lint",
      "在调用 validateLogic 前 await ensureMbel()（modu-server 已在启动时加载）；否则除零/浮点/大整数三类风险都不会被检查",
    );
  }

  return { errors, warnings, mismatches: options.mismatches ?? [] };
}

type IssueFn = (severity: "error" | "warning", code: string, message: string, at?: string, hint?: string) => void;

/** 表达式三查：语法（checkMbel）→ 引用 ⊆ 声明键（collectRefs）→ 内联阈值（AST 扫描） */
function checkExpression(
  source: string,
  allowedRoots: Set<string>,
  at: string,
  issue: IssueFn,
  options: ValidateLogicOptions,
): void {
  let check: ReturnType<typeof checkMbel>;
  try {
    check = checkMbel(
      source,
      Object.fromEntries([...allowedRoots].map((key) => [key, null])),
      options.functions,
    );
  } catch (error) {
    issue("error", "KERNEL_UNAVAILABLE", `表达式检查需要 MBEL 内核：${error instanceof Error ? error.message : String(error)}`, at);
    return;
  }
  if (!check.ok) {
    // 占位 env 全是 null：member(null) 上的比较会产生类型错误——那是占位假象，不是规则错误
    // （真实类型错误在运行期由 evalMbelSync 抛出）。语法与未知名仍是硬错误。
    const shapeArtifact = check.code === "EXPR_TYPE_ERROR" && allowedRoots.size > 0;
    if (!shapeArtifact) {
      issue("error", `EXPR_${check.code.replace("EXPR_", "")}`, check.message, at);
      return; // 语法/名字都错了，引用对齐没有意义
    }
  }
  let refs: string[];
  try {
    refs = collectRefs(source);
  } catch {
    return; // 语法已通过但 dump 失败——不阻塞（内核不一致时才可能）
  }
  for (const ref of refs) {
    if (!allowedRoots.has(ref)) {
      issue("error", "EXPR_REF_MISMATCH", `表达式引用了未声明的根：${ref}（声明的 env/inputs：${[...allowedRoots].join("、") || "无"}）`, at);
    }
  }
  if ((options.inlineThresholds ?? "warning") === "warning") {
    for (const literal of inlineThresholdLiterals(source, options.structuralConstants ?? [])) {
      issue(
        "warning",
        "INLINE_THRESHOLD",
        `比较右侧出现内联数字 ${literal}——阈值应引用 params.<key>（改阈值不发版，§3.6）`,
        at,
        "把数字挪进参数表，表达式改成 row.cod > params.cod",
      );
    }
  }
}

/**
 * 比较节点右侧的数字字面量（§3.6：AST 扫描，非正则）。
 *
 * **与 0 的比较一律不算阈值**（shop 案例 G12）：`qty <= 0`、`new_qty < 0` 这类是
 * 「正整数/非负数」的**数学定义**，不是可以按项目调的业务量纲。把它们也报成
 * 「阈值应进参数表」，结果是每个案例开局就带几条永久提示——提示一旦长期无法消除，
 * 人就会学会忽略它，那时真正的告警（COD 限 30、金额闸门 100）也一起被忽略。
 * 0 是量纲原点：把它挪进参数表没有业务含义，只会多一个键。
 */
function inlineThresholdLiterals(source: string, exempt: number[]): string[] {
  let tree: DumpNode;
  try {
    tree = astTree(source);
  } catch {
    return [];
  }
  const found: string[] = [];
  const exemptSet = new Set(exempt.map(String));
  const visit = (node: DumpNode): void => {
    if (node.name === "bin" && node.children.length >= 3) {
      const [op, , rhs] = node.children;
      if (op && COMPARISON_OPS.has(op.name) && rhs && (rhs.name === "int" || rhs.name === "float") && rhs.value !== undefined) {
        const num = String(Number(rhs.value));
        const isOrigin = Number(rhs.value) === 0;
        if (!isOrigin && !exemptSet.has(rhs.value) && !exemptSet.has(num)) found.push(rhs.value);
      }
    }
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return found;
}

function validateMachine(machine: StateMachineSpec, issue: IssueFn, options: ValidateLogicOptions): void {
  const at = `machine:${machine.id}`;
  const states = new Set(machine.states);
  if (!states.has(machine.initial)) {
    issue("error", "MACHINE_INVALID_INITIAL", `状态机 ${machine.id} 的 initial（${machine.initial}）不在 states 里`, at);
  }
  const edges = new Set<string>();
  for (const [index, transition] of machine.transitions.entries()) {
    const tat = `${at}#transitions[${index}]`;
    for (const from of transition.from) {
      if (!states.has(from)) {
        issue("error", "MACHINE_TRANSITION_INVALID", `流转 ${transition.event} 的 from（${from}）不是已声明状态`, tat);
      }
    }
    if (!states.has(transition.to)) {
      issue("error", "MACHINE_TRANSITION_INVALID", `流转 ${transition.event} 的 to（${transition.to}）不是已声明状态`, tat);
    }
    const key = `${transition.from.slice().sort().join("|")}::${transition.event}`;
    if (edges.has(key)) {
      issue("error", "MACHINE_TRANSITION_DUP", `同一 from 集合 + 事件 ${transition.event} 重复定义`, tat);
    }
    edges.add(key);
    if (typeof transition.guard === "string") {
      // guard 的 env 由调用方给定（通常含 row/entity），这里只查语法与内联阈值
      checkSyntaxOnly(transition.guard, `${tat}#guard`, issue, options);
    }
  }
  if (machine.completedAt !== undefined) {
    const completed = machine.completedAt;
    if (!completed || typeof completed !== "object" || typeof completed.field !== "string" || completed.field === "" || !Array.isArray(completed.states) || completed.states.length === 0) {
      issue("error", "MACHINE_COMPLETED_AT_INVALID", `状态机 ${machine.id} 的 completedAt 需要 { field, states[] }`, at);
    } else {
      for (const state of completed.states) {
        if (!states.has(state)) issue("error", "MACHINE_COMPLETED_AT_STATE", `状态机 ${machine.id} 的 completedAt.states 含未知状态：${state}`, at);
      }
    }
  }

  // 可达性：从 initial 沿流转 BFS
  const reachable = new Set<string>([machine.initial]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const transition of machine.transitions) {
      if (reachable.has(transition.to)) continue;
      if (transition.from.some((from) => reachable.has(from))) {
        reachable.add(transition.to);
        grew = true;
      }
    }
  }
  for (const state of machine.states) {
    if (!reachable.has(state)) {
      issue("error", "MACHINE_UNREACHABLE", `状态 ${state} 从 initial 不可达`, at);
    }
    const hasOutgoing = machine.transitions.some((transition) => transition.from.includes(state));
    if (!hasOutgoing) {
      issue("warning", "MACHINE_NO_OUTGOING", `状态 ${state} 没有任何出边（终态请确认是否刻意）`, at);
    }
  }
}

function checkSyntaxOnly(source: string, at: string, issue: IssueFn, options: ValidateLogicOptions): void {
  try {
    dumpMbelAst(source);
  } catch (error) {
    issue("error", "EXPR_SYNTAX", error instanceof Error ? error.message : String(error), at);
    return;
  }
  if ((options.inlineThresholds ?? "warning") === "warning") {
    for (const literal of inlineThresholdLiterals(source, options.structuralConstants ?? [])) {
      issue("warning", "INLINE_THRESHOLD", `比较右侧出现内联数字 ${literal}——阈值应引用 params.<key>（§3.6）`, at);
    }
  }
}

function validateCommand(
  command: CommandSpec,
  ruleIds: Set<string>,
  integrationById: Map<string, IntegrationSpec>,
  machineById: Map<string, StateMachineSpec>,
  issue: IssueFn,
  options: ValidateLogicOptions,
): void {
  const at = `command:${command.id}`;
  // batch 命令每次按数据日重跑：允许空 idempotentBy（执行器据此不做缓存）
  if (!command.batch && (!command.idempotentBy || command.idempotentBy.length === 0)) {
    issue("error", "COMMAND_NO_IDEMPOTENT", `命令 ${command.id} 缺少 idempotentBy（幂等机制焊死，键必填）`, at);
  }
  if (command.permission === undefined) {
    // 缺省拒绝（铁律 2 v2.11 ④）：未声明 permission 的命令在服务端被拒；显式 null 才是豁免
    issue(
      "warning",
      "COMMAND_NO_PERMISSION",
      `命令 ${command.id} 未声明 permission（服务端缺省拒绝执行；公开命令显式声明 permission: null）`,
      at,
    );
  }
  if (!Array.isArray(command.persist)) {
    issue("error", "COMMAND_NO_PERSIST", `命令 ${command.id} 缺少 persist（声明式写库步骤）`, at);
  }
  // ---- 状态机流转声明（断言 11m：声明形态 + 发布/实现双向对齐）----
  if (command.transition) {
    const t = command.transition;
    const tat = `${at}#transition`;
    if (command.batch) {
      issue("error", "MACHINE_BATCH_UNSUPPORTED", `命令 ${command.id} 是 batch——流转是单行语义，batch 命令不允许声明 transition`, tat);
    }
    if (t.id === undefined || t.id === null || t.id === "") {
      issue("error", "MACHINE_TRANSITION_SHAPE", `transition.id 必须给出（目标行的 $引用，如 "$input.id"）`, tat);
    }
    if (typeof t.machine !== "string" || t.machine === "") {
      issue("error", "MACHINE_TRANSITION_SHAPE", `transition.machine 必须是非空字符串（machines.json 里的状态机 id）`, tat);
    } else {
      const machine = machineById.get(t.machine);
      if (!machine) {
        issue("error", "MACHINE_REF_MISSING", `transition.machine 不存在：${t.machine}（machines.json 里没有该状态机）`, tat);
      } else {
        if (typeof t.event !== "string" || t.event === "" || !machine.transitions.some((tr) => tr.event === t.event)) {
          issue(
            "error",
            "MACHINE_EVENT_ILLEGAL",
            `transition.event 不是状态机 ${machine.id} 声明的合法事件：${String(t.event)}（合法：${machine.transitions.map((tr) => tr.event).join("、") || "无"}）`,
            tat,
          );
        }
        // 状态列唯一写入口：带 transition 的命令不得在 persist 里又写状态字段（两处写必然漂移）
        const sameResource = (a: string, b: string): boolean => a.replace(/^modu_app\./, "") === b.replace(/^modu_app\./, "");
        for (const [index, step] of (command.persist ?? []).entries()) {
          if (
            (step.kind === "update" || step.kind === "insert") &&
            typeof step.resource === "string" &&
            sameResource(step.resource, machine.resource) &&
            step.values !== undefined &&
            machine.stateField in (step.values as Record<string, unknown>)
          ) {
            issue(
              "error",
              "MACHINE_STATE_FIELD_IN_PERSIST",
              `命令 ${command.id} 声明了 transition，persist[${index}] 又写状态字段 ${machine.stateField}（状态列只由流转写入）`,
              `${at}#persist[${index}]`,
            );
          }
        }
      }
    }
  }
  if (command.batch) {
    const spec = command.batch;
    if (Array.isArray(command.persist) && command.persist.length > 0) {
      issue("error", "BATCH_AND_PERSIST", `命令 ${command.id} 同时声明了 batch 与 persist（二选一）`, at);
    }
    if (!spec.model) issue("error", "BATCH_NO_MODEL", `batch 缺少 model`, at);
    else if (options.models && !options.models.has(spec.model)) {
      issue("error", "BATCH_MODEL_MISSING", `batch.model 不存在：${spec.model}（models.json 里没有该模型）`, at);
    }
    if (spec.limit !== undefined && (!Number.isInteger(spec.limit) || spec.limit <= 0 || spec.limit > 20000)) {
      issue("error", "BATCH_LIMIT", `batch.limit 必须是 1..20000 的整数，实际：${String(spec.limit)}`, at);
    }
    if (spec.reset && options.models && !options.models.has(spec.reset.model)) {
      issue("error", "BATCH_MODEL_MISSING", `batch.reset.model 不存在：${spec.reset.model}`, at);
    }
    for (const [phase, steps] of [["header", spec.header ?? []], ["steps", spec.steps ?? []]] as const) {
      for (const [index, step] of steps.entries()) {
        const sat = `${at}#batch.${phase}[${index}]`;
        validateStepShape(step, sat, issue);
        if ("call" in step || "plugin" in step) {
          issue("error", "BATCH_STEP_UNSUPPORTED", `batch ${phase} 只允许 rule / expr（事务内零 I/O；${"call" in step ? "call" : "plugin"} 不允许）`, sat);
        }
        if ("rule" in step && !ruleIds.has(step.rule) && !options.disabled?.has(step.rule)) {
          issue("error", "RULE_REF_MISSING", `步骤引用不存在的规则：${step.rule}`, sat);
        }
      }
    }
    const shapeKeys = new Set(Object.keys(spec.shape ?? {}));
    const batchAvailable = new Set<string>([...REF_ROOTS, "item", ...shapeKeys]);
    const refsOf = (steps: PersistStep[]): unknown[] => {
      const refs: unknown[] = [];
      for (const step of steps) {
        const values: unknown[] = "values" in step ? Object.values(step.values) : [];
        if ("id" in step) values.push(step.id);
        refs.push(...values);
      }
      return refs;
    };
    for (const ref of refsOf(spec.persist)) {
      for (const root of stepRefRoot(ref)) {
        if (!batchAvailable.has(root)) {
          issue("error", "STEP_REF_DANGLING", `batch.persist $引用指向不可用绑定：${ref}（可用：${[...batchAvailable].join("、")}）`, at);
        }
      }
    }
    for (const [name, fields] of Object.entries(spec.shape ?? {})) {
      for (const field of Object.values(fields)) {
        const ref = typeof field === "string" ? field : field.from;
        for (const root of stepRefRoot(ref)) {
          if (root !== "item") {
            issue("error", "BATCH_SHAPE_REF", `batch.shape.${name} 只能引用 $item.*，实际：${ref}`, at);
          }
        }
      }
    }
    // batch.prev：上一份历史（batch-steps.md「prev（上一数据日）」）。缺省值在运行期补，
    // 这里只查**显式写了但写坏**的字段——写空的键列会让读取器拿不到对齐依据。
    if (spec.prev !== undefined) {
      const prevAt = `${at}#batch.prev`;
      if (typeof spec.prev !== "object" || spec.prev === null) {
        issue("error", "BATCH_PREV_SHAPE", `batch.prev 必须是对象（{model?, matchBy?, dateColumn?, shapeKey?}）`, prevAt);
      } else {
        if (spec.prev.model !== undefined) {
          if (typeof spec.prev.model !== "string" || spec.prev.model.trim() === "") {
            issue("error", "BATCH_PREV_MODEL", `batch.prev.model 必须是非空字符串，实际：${String(spec.prev.model)}`, prevAt);
          } else if (options.models && !options.models.has(spec.prev.model)) {
            issue("error", "BATCH_PREV_MODEL_MISSING", `batch.prev.model 不存在：${spec.prev.model}（models.json 里没有该模型）`, prevAt);
          }
        }
        for (const key of ["matchBy", "dateColumn"] as const) {
          const value = spec.prev[key];
          if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
            issue("error", "BATCH_PREV_KEY", `batch.prev.${key} 必须是非空字符串（对齐用的列名），实际：${String(value)}`, prevAt);
          }
        }
        if (spec.prev.shapeKey !== undefined && !shapeKeys.has(spec.prev.shapeKey)) {
          issue(
            "error",
            "BATCH_PREV_SHAPE_MISSING",
            `batch.prev.shapeKey 指向不存在的 shape：${String(spec.prev.shapeKey)}（可用：${[...shapeKeys].join("、") || "（无）"}）`,
            prevAt,
          );
        }
      }
    }
  }

  const slots = command.slots ?? {};
  const available = new Set<string>([...REF_ROOTS]);
  let callSteps = 0;

  // 插槽顺序与 IO 模式吃 SLOT_PIPELINE 单源（跳过 post 段：afterCommit 在下面单独对齐，
  // 那时全部绑定已可用）——此前这里手抄一份五元组，与执行器骨架分叉过（L154 #2）。
  for (const { slot: slotName, io: mode } of SLOT_PIPELINE) {
    if (mode === "all") continue;
    const steps = slots[slotName] as SlotStep[] | MbelExpr | undefined;
    if (!steps) continue;
    const list: SlotStep[] = Array.isArray(steps) ? steps : [];
    if (typeof steps === "string") {
      checkSyntaxOnly(steps, `${at}#decide`, issue, options);
    }
    for (const [index, step] of list.entries()) {
      const sat = `${at}#${slotName}[${index}]`;
      validateStepShape(step, sat, issue);
      /*
       * 绑定产出规则从 STEP_INTO_MODE 单源读（谁产绑定 / into 是否必填）：
       *  - none：不支持 into（plugin 产出走 patch）——之前类型上允许、运行期静默忽略，
       *    配置看着对、结果永远不出现，是最贵的那种错；
       *  - required：JSON 形态缺 into 在这里拦下（TS 类型挡得住 TS 侧，JSON 无类型可依；
       *    旧实现放行到运行时被 applyInto 静默吞掉——「算了不落绑定 = 白算」）。
       */
      const intoMode = STEP_INTO_MODE[discriminantOf(step)] ?? "optional";
      if (intoMode === "none" && "into" in step) {
        issue(
          "error",
          "PLUGIN_INTO_UNSUPPORTED",
          `插件步骤不支持 into（现在写的是 ${String((step as { into?: unknown }).into)}）——插件用 patch.derived / patch.decision / patch.events 回填`,
          sat,
          "要产生一个具名绑定，用 compute 槽的 expr/rule 步骤；插件只产出 patch",
        );
      }
      if (intoMode === "required" && !("into" in step)) {
        issue(
          "error",
          "INTO_REQUIRED",
          `${discriminantOf(step)} 步骤的 into 必填（结果不落绑定 = 算了白算）`,
          sat,
          "写成 into: \"<名字>\" 把结果交给后续步骤引用",
        );
      }
      if ("print" in step) {
        // 本循环只覆盖事务内五插槽（SLOT_PIPELINE 跳过 post 段），print 在这里出现必然是错位
        issue(
          "error",
          "PRINT_EFFECT_MISMATCH",
          `print 步骤只能出现在 afterCommit（现在在 ${slotName}）——渲染与落附件都是外部副作用`,
          sat,
          "移到 afterCommit，或改用事件 + 外部服务",
        );
        const printSpec = (step as { print?: { template?: unknown; data?: Record<string, StepRef> } }).print ?? {};
        if (typeof printSpec.template !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(printSpec.template)) {
          issue("error", "PRINT_TEMPLATE_INVALID", "print.template 必须是小写字母/数字/下划线/短横的模板 id", sat);
        }
        for (const ref of Object.values(printSpec.data ?? {})) {
          for (const root of stepRefRoot(ref)) {
            if (!available.has(root)) {
              issue("error", "STEP_REF_DANGLING", `print.data 的 $引用指向不可用绑定：${ref}`, sat);
            }
          }
        }
      }
      if ("call" in step) {
        callSteps += 1;
        const integration = integrationById.get(step.call);
        if (!integration) {
          issue("error", "INTEGRATION_MISSING", `调用指向未定义的集成：${step.call}`, sat);
        } else {
          if (mode === "read" && integration.effect === "write") {
            issue(
              "error",
              "INTEGRATION_EFFECT_MISMATCH",
              `effect:"write" 的集成 ${step.call} 出现在 ${slotName}——事务未提交时外部已写成功则无法回滚`,
              sat,
              "移到 afterCommit，或改用 outbox 事件（§3.4.10 决策五）",
            );
          }
          if (step.onError === "continue" && !("default" in step)) {
            issue("error", "STEP_ON_ERROR_NO_DEFAULT", `onError:"continue" 必须给 default 值`, sat);
          }
        }
      }
      if ("rule" in step && !ruleIds.has(step.rule)) {
        if (options.disabled?.has(step.rule)) {
          issue("error", "RULE_REF_DISABLED", `步骤引用了已 disable 的规则：${step.rule}（disable 后不参与求值）`, sat);
        } else {
          issue("error", "RULE_REF_MISSING", `步骤引用不存在的规则：${step.rule}`, sat);
        }
      }
      if ("plugin" in step && options.plugins && !options.plugins.has(step.plugin)) {
        /*
         * 引用了插件但注册表里没有：默认**报错**（从前是 warning，而且 options.plugins 从没人传，
         * 等于从不触发）。两种情况分开说：
         *  - 文件在、但没声明 `surface:"server"` → 多半把 UI 组件文件当服务端插件写了（warning，提示改法）
         *  - 文件都没有 → 运行期必然 PLUGIN_NOT_FOUND，必须是 error
         */
        if (options.pluginDisabled?.has(step.plugin)) {
          issue(
            "error",
            "PLUGIN_DISABLED",
            `插件 ${step.plugin} 在 .modu/extensions/ 里被关闭（enabled:false）或未声明——启用清单存在时它是权威，不再回落到「目录里有文件就加载」`,
            sat,
            "在对应 .modu/extensions/<scope>/*.json 的 plugins 里声明它并 enabled:true",
          );
        } else if (options.pluginFiles?.has(step.plugin)) {
          issue(
            "warning",
            "PLUGIN_SURFACE_UI",
            `插件 ${step.plugin} 有文件但没声明 surface:"server"（服务端不会加载它；如果是命令步骤，请在该文件加 export const surface = "server"）`,
            sat,
          );
        } else {
          issue(
            "error",
            "PLUGIN_REF_MISSING",
            `命令引用了不存在的插件：${step.plugin}（需要 .modu/scripts/${step.plugin}.js 且声明 surface:"server"；启用清单存在时还须在 .modu/extensions/<scope>/*.json 里声明）`,
            sat,
          );
        }
      }
      // 引用对齐：with / by 的 $引用 必须指向当前可用绑定；into 扩充可用绑定
      const refs: string[] = [];
      if ("with" in step && step.with) {
        for (const ref of Object.values(step.with)) refs.push(...stepRefRoot(ref));
      }
      if ("formatDate" in step && step.formatDate && typeof step.formatDate.from === "string") {
        refs.push(...stepRefRoot(step.formatDate.from));
      }
      if ("by" in step) {
        if (typeof step.by === "string") refs.push(...stepRefRoot(step.by));
        else for (const ref of Object.values(step.by)) refs.push(...stepRefRoot(ref));
      }
      const exprs: Array<[string, string]> = [];
      if ("when" in step && typeof step.when === "string") exprs.push([`${sat}#when`, step.when]);
      if ("expr" in step && typeof step.expr === "string") exprs.push([`${sat}#expr`, step.expr]);
      for (const [where, source] of exprs) {
        try {
          for (const ref of collectRefs(source)) {
            if (!available.has(ref)) {
              issue("error", "STEP_REF_DANGLING", `表达式引用了尚不可用的绑定：${ref}（可用：${[...available].join("、")}）`, where);
            }
          }
        } catch (error) {
          issue("error", "EXPR_SYNTAX", error instanceof Error ? error.message : String(error), where);
        }
      }
      for (const ref of refs) {
        if (!available.has(ref)) {
          issue("error", "STEP_REF_DANGLING", `$引用指向尚不可用的绑定：${ref}`, sat);
        }
      }
      const into = "into" in step && typeof step.into === "string" ? step.into : undefined;
      if (into) {
        const root = into.split(".")[0]!;
        // 固定根（STEP_INTO_ROOTS）永远可用；其它根 = 本步骤新产生的具名绑定，收进 available
        if (!(STEP_INTO_ROOTS as readonly string[]).includes(root)) available.add(root);
      }
    }
  }

  if (callSteps > CALL_BUDGET.maxCallSteps) {
    issue(
      "error",
      "CALL_BUDGET_EXCEEDED",
      `单命令外部调用 ${callSteps} 步，超过预算 ${CALL_BUDGET.maxCallSteps}（超过说明这不该是同步链，§3.4.10 决策四）`,
      at,
      "拆成多命令，或把聚合逻辑移进插件/外部工作流",
    );
  }

  // persist 的 $引用 对齐（decision 在 decide 后可用；beforeLoad/enrich 的具名绑定同样可用——
  // 运行期 bindings 由执行器累积，persist 引用 `$seqRule.format` 这类具名绑定是合法形态；
  // 旧实现只认固定根，把合法写法误报成 STEP_REF_DANGLING，逼着每个命令多做一次 derived 拷贝
  // （L154 引擎发现 #2：校验器与运行时能力对齐，固定根之外收编插槽 into 出来的根）。
  const persistAvailable = new Set<string>([...REF_ROOTS]);
  for (const root of available) {
    if (!REF_ROOTS.includes(root as never)) persistAvailable.add(root);
  }
  for (const [index, step] of (command.persist ?? []).entries()) {
    const pat = `${at}#persist[${index}]`;
    const values: unknown[] = [];
    if (step.kind === "numbering") {
      // 纯计算步骤：把模板解析成「位数 / 周期 / 示例号」写回绑定（不写库、不发号）
      if (typeof step.format !== "string" || step.format.trim() === "") {
        issue("error", "NUMBERING_FORMAT", `persist[${index}] 的 numbering.format 必填（模板引用或字面模板）`, pat);
      } else {
        values.push(step.format);
        if (!step.format.startsWith("$")) {
          const parsed = parseNumberFormat(step.format);
          if (!parsed.ok) issue("error", "NUMBERING_FORMAT_INVALID", `persist[${index}]：${parsed.error}`, pat);
        }
      }
      if (typeof step.into !== "string" || step.into.trim() === "") {
        issue("error", "NUMBERING_INTO", `persist[${index}] 的 numbering.into 必填（解析结果写回哪个绑定）`, pat);
      }
      if (step.at !== undefined) {
        if (typeof step.at !== "string") {
          issue("error", "NUMBERING_AT", `persist[${index}] 的 numbering.at 必须是 $引用（业务日期）`, pat);
        } else {
          values.push(step.at);
        }
      }
      const knownNumbering = new Set(["kind", "format", "at", "into"]);
      for (const key of Object.keys(step)) {
        if (!knownNumbering.has(key)) {
          issue(
            "error",
            "NUMBERING_UNSUPPORTED_KEY",
            `persist[${index}] 的 numbering 出现未知键：${key}`,
            pat,
            `允许：${[...knownNumbering].join(" / ")}`,
          );
        }
      }
    } else if (step.kind === "sequence") {
      /*
       * 发号步骤（编号规则）：形态在交付态查完，运行期只剩「解析模板 + 取号」。
       *
       * 资源必须是 `modu_app.*`：发号要落真表（计数器有唯一键，靠它做并发裁决）。
       * 指向骨架资源等于没有唯一约束，`on conflict` 会在运行期报错——不如现在拒绝。
       */
      if (typeof step.resource !== "string" || !step.resource.startsWith("modu_app.")) {
        issue(
          "error",
          "SEQUENCE_RESOURCE",
          `persist[${index}] 的 sequence.resource 必须指向已建模业务表（modu_app.<table>），当前 ${String(step.resource)}`,
          pat,
          '例：{"kind":"sequence","resource":"modu_app.lab_seq_counter","rule":"$entity.code","format":"$entity.format","into":"derived.no"}',
        );
      }
      if (typeof step.rule !== "string" || step.rule.trim() === "") {
        issue("error", "SEQUENCE_RULE", `persist[${index}] 的 sequence.rule 必填（序列标识：同一标识共用一条序列）`, pat);
      } else {
        values.push(step.rule);
      }
      if (typeof step.format !== "string" || step.format.trim() === "") {
        issue("error", "SEQUENCE_FORMAT", `persist[${index}] 的 sequence.format 必填（模板引用或字面模板）`, pat);
      } else {
        values.push(step.format);
        // 字面模板可以直接在设计期判死；引用模板只能运行期判（值来自数据行）
        if (!step.format.startsWith("$")) {
          const parsed = parseNumberFormat(step.format);
          if (!parsed.ok) issue("error", "SEQUENCE_FORMAT_INVALID", `persist[${index}]：${parsed.error}`, pat);
        }
      }
      if (typeof step.into !== "string" || step.into.trim() === "") {
        issue(
          "error",
          "SEQUENCE_INTO",
          `persist[${index}] 的 sequence.into 必填——发号结果不写回绑定，后面的单据号列就没有值可用`,
          pat,
          '例：into:"derived.no"，之后用 "no": "$derived.no.no" 取完整号码',
        );
      }
      if (step.start !== undefined) {
        if (typeof step.start === "string" && step.start.startsWith("$")) {
          // 起始值来自数据行（如 $entity.start_value）：运行期才看得到值，引用合法即可
          values.push(step.start);
        } else if (!Number.isInteger(step.start) || (step.start as number) < 1) {
          issue("error", "SEQUENCE_START", `persist[${index}] 的 sequence.start 必须是 ≥1 的整数或 $引用，当前 ${String(step.start)}`, pat);
        }
      }
      if (step.at !== undefined) {
        if (typeof step.at !== "string") {
          issue("error", "SEQUENCE_AT", `persist[${index}] 的 sequence.at 必须是 $引用（业务日期，如 "$input.bizDate"）`, pat);
        } else {
          values.push(step.at);
        }
      }
      const knownSequence = new Set(["kind", "resource", "rule", "format", "at", "start", "into", "keyColumn", "valueColumn"]);
      for (const key of Object.keys(step)) {
        if (!knownSequence.has(key)) {
          issue(
            "error",
            "SEQUENCE_UNSUPPORTED_KEY",
            `persist[${index}] 的 sequence 出现未知键：${key}`,
            pat,
            `允许：${[...knownSequence].join(" / ")}`,
          );
        }
      }
      for (const column of [step.keyColumn, step.valueColumn]) {
        if (column !== undefined && (typeof column !== "string" || column.trim() === "")) {
          issue("error", "SEQUENCE_COLUMN", `persist[${index}] 的 sequence.{keyColumn,valueColumn} 必须是非空列名`, pat);
        }
      }
    } else if (step.kind === "updateMany") {
      if (typeof step.key !== "string" || step.key.trim() === "") {
        issue("error", "UPDATE_MANY_KEY", `persist[${index}] 的 updateMany.key 必须是非空列名`, pat);
      }
      values.push(step.rows);
      for (const ref of Object.values(step.values)) values.push(ref);
    } else if (step.kind === "insertMany") {
      // 逐行插入：rows 必须是引用；values 允许 $item.<field> 与 {from, map}
      values.push(step.rows);
      for (const ref of Object.values(step.values)) {
        values.push(typeof ref === "string" ? ref : ref.from);
      }
    } else if (step.kind === "insert" || step.kind === "update") {
      for (const ref of Object.values(step.values)) values.push(ref);
      if (step.kind === "update") {
        /*
         * 定位二选一（2026-11-11）：`id` 或 `where`，不能都写也不能都不写。
         * 都写 → 语义含糊（改哪一行？）；都不写 → 运行时才发现没有目标。
         * `where: {}` 单独拦：空条件的 update 是「全表改一遍」，不该藏在一次配置手误里。
         */
        const hasId = typeof step.id === "string" && step.id.trim() !== "";
        const hasWhere = step.where !== undefined && step.where !== null;
        if (hasId === hasWhere) {
          issue(
            "error",
            "UPDATE_TARGET_AMBIGUOUS",
            `persist[${index}] 的 update 必须二选一：id（主键）或 where（业务键条件），当前${hasId ? "两个都写了" : "两个都没写"}`,
            pat,
            '主键已知写 {"id": "$entity.id"}；只有业务键时写 {"where": {"data_date": "$input.period"}}',
          );
        }
        if (hasId) values.push(step.id as string);
        if (hasWhere) {
          const entries = Object.entries(step.where as Record<string, unknown>);
          if (entries.length === 0) {
            issue("error", "UPDATE_WHERE_EMPTY", `persist[${index}] 的 update.where 是空对象（空条件等于全表更新）`, pat);
          }
          for (const ref of entries.map(([, value]) => value)) {
            if (typeof ref === "string") values.push(ref);
          }
        }
      }
    } else if (step.kind === "delete") {
      /*
       * 删除定位二选一（P1，N:M 替换配方的基础）：id 或 where。
       * 都写/都不写都拒绝；空 where 等同清表，必须拦在交付前。
       */
      const hasId = typeof step.id === "string" && step.id.trim() !== "";
      const hasWhere = step.where !== undefined && step.where !== null;
      if (hasId === hasWhere) {
        issue(
          "error",
          "DELETE_TARGET_AMBIGUOUS",
          `persist[${index}] 的 delete 必须二选一：id（主键）或 where（业务键条件），当前${hasId ? "两个都写了" : "两个都没写"}`,
          pat,
          '主键已知写 {"id": "$entity.id"}；按业务键批量删写 {"where": {"from_key": "$input.taskId"}}',
        );
      }
      if (hasId) values.push(step.id as string);
      if (hasWhere) {
        const entries = Object.entries(step.where as Record<string, unknown>);
        if (entries.length === 0) {
          issue("error", "DELETE_WHERE_EMPTY", `persist[${index}] 的 delete.where 是空对象（空条件等于清表）`, pat);
        }
        for (const ref of entries.map(([, value]) => value)) {
          if (typeof ref === "string") values.push(ref);
        }
      }
    }
    // 乐观锁 ifVersion（enterprise-hardening.md §2）同样只允许五个根
    if ("ifVersion" in step && typeof step.ifVersion === "string") values.push(step.ifVersion);
    for (const ref of values) {
      for (const root of stepRefRoot(ref)) {
        // `$item` 只在 insertMany 的单行作用域内存在
        if ((step.kind === "insertMany" || step.kind === "updateMany") && root === "item") continue;
        if (!persistAvailable.has(root)) {
          issue("error", "STEP_REF_DANGLING", `persist $引用指向不可用绑定：${ref}`, pat);
        }
      }
    }
    /*
     * 本步的 `into` 从**下一步**起可用：insert 绑写入行（含生成的主键）→ 子行写
     * `"parent_id": "$header.id"` 做父写子；numbering/sequence 写回派生值同理。
     * 与插槽 into 的推进规则一致——只前向可用，不能引用自己。
     */
    if ((step.kind === "insert" || step.kind === "numbering" || step.kind === "sequence") && typeof step.into === "string") {
      const root = step.into.split(".")[0]!;
      if (root !== "") persistAvailable.add(root);
    }
  }

  // emit（固定段，§3.4.4）：形态与引用对齐。事件与 persist 同批提交，写坏了必须在交付态发现
  for (const [index, spec] of (command.emit ?? []).entries()) {
    const eat = `${at}#emit[${index}]`;
    const known = new Set(["name", "payload", "when"]);
    for (const key of Object.keys(spec)) {
      if (!known.has(key)) {
        issue("error", "EMIT_UNSUPPORTED_KEY", `emit 项只支持 name / payload / when，出现未知键：${key}`, eat, "允许：name / payload / when");
      }
    }
    const name = spec.name;
    if (typeof name !== "string" || name.trim() === "") {
      issue("error", "EMIT_NAME", `emit[${index}].name 必须是非空字符串（事件名是与集成订阅匹配的唯一钥匙）`, eat);
    } else if (/\s/.test(name)) {
      issue("error", "EMIT_NAME", `事件名不能含空白（订阅端按字符串精确匹配）：${name}`, eat);
    } else if (!/^[a-z][a-z0-9_.-]*$/.test(name)) {
      issue("warning", "EMIT_NAME_STYLE", `事件名建议用点分小写，当前：${name}`, eat, "与集成 events 里的字符串必须逐字相同");
    }
    if (spec.payload !== undefined && (typeof spec.payload !== "object" || spec.payload === null || Array.isArray(spec.payload))) {
      issue("error", "EMIT_PAYLOAD", `emit[${index}].payload 必须是对象（字段名 → $引用）`, eat);
    } else {
      for (const ref of Object.values(spec.payload ?? {})) {
        for (const root of stepRefRoot(ref)) {
          if (!persistAvailable.has(root)) {
            issue("error", "STEP_REF_DANGLING", `emit $引用指向不可用绑定：${ref}（可用：${[...persistAvailable].join("、")}）`, eat);
          }
        }
      }
    }
    if (typeof spec.when === "string") {
      const whenAt = `${eat}#when`;
      checkSyntaxOnly(spec.when, whenAt, issue, options);
      try {
        for (const ref of collectRefs(spec.when)) {
          if (!persistAvailable.has(ref)) {
            issue("error", "STEP_REF_DANGLING", `emit when 表达式引用了不可用绑定：${ref}（可用：${[...persistAvailable].join("、")}）`, whenAt);
          }
        }
      } catch (error) {
        issue("error", "EXPR_SYNTAX", error instanceof Error ? error.message : String(error), whenAt);
      }
    }
  }

  // afterCommit：引用对齐（此时全部绑定可用）
  const afterCommit = slots.afterCommit ?? [];
  for (const [index, step] of afterCommit.entries()) {
    const sat = `${at}#afterCommit[${index}]`;
    validateStepShape(step, sat, issue);
    if ("call" in step) {
      const integration = integrationById.get(step.call);
      if (!integration) issue("error", "INTEGRATION_MISSING", `调用指向未定义的集成：${step.call}`, sat);
      if (step.onError === "continue" && !("default" in step)) {
        issue("error", "STEP_ON_ERROR_NO_DEFAULT", `onError:"continue" 必须给 default 值`, sat);
      }
    }
  }

  // onReject（拒绝留痕）：只接受 persist 步骤形态；引用必须能解析（decide 之后全部可用）
  const onReject = (slots as { onReject?: PersistStep[] }).onReject;
  if (onReject !== undefined && !Array.isArray(onReject)) {
    issue("error", "ON_REJECT_SHAPE", `命令 ${command.id} 的 onReject 必须是 persist 步骤数组`, at);
  }
  for (const [index, step] of (Array.isArray(onReject) ? onReject : []).entries()) {
    const sat = `${at}#onReject[${index}]`;
    const kind = (step as { kind?: unknown }).kind;
    if (kind !== "insert" && kind !== "update" && kind !== "delete") {
      issue(
        "error",
        "ON_REJECT_NOT_PERSIST",
        `onReject[${index}] 只能是 insert/update/delete——拒绝路径不允许外部调用或业务表达式`,
        sat,
      );
      continue;
    }
    if (typeof (step as { resource?: unknown }).resource !== "string") {
      issue("error", "ON_REJECT_NO_RESOURCE", `onReject[${index}] 缺少 resource`, sat);
    }
    const step2 = step as { values?: Record<string, StepRef>; id?: StepRef; ifVersion?: StepRef };
    const refs: string[] = [];
    if (step2.values) refs.push(...Object.values(step2.values));
    if (typeof step2.id === "string") refs.push(step2.id);
    if (typeof step2.ifVersion === "string") refs.push(step2.ifVersion);
    for (const ref of refs) {
      for (const root of stepRefRoot(ref)) {
        if (!persistAvailable.has(root)) {
          issue("error", "STEP_REF_DANGLING", `onReject $引用指向不可用绑定：${ref}`, sat);
        }
      }
    }
  }
}

/** 不认识的步骤形态 / 明令禁止的编排关键字（断言 11k） */
function validateStepShape(step: SlotStep, at: string, issue: IssueFn): void {
  // 键白名单从 STEP_KNOWN_KEYS 派生（与执行器 runStep 的分派同一份清单），不再手抄
  const known = new Set(STEP_KNOWN_KEYS);
  for (const key of Object.keys(step)) {
    if (FORBIDDEN_STEP_KEYS[key]) {
      issue("error", "SLOT_UNSUPPORTED_SHAPE", `插槽步骤不支持「${key}」——${FORBIDDEN_STEP_KEYS[key]}`, at, FORBIDDEN_STEP_KEYS[key]);
    } else if (!known.has(key)) {
      issue(
        "error",
        "SLOT_UNSUPPORTED_SHAPE",
        `插槽步骤出现未知键：${key}`,
        at,
        `允许：${STEP_DISCRIMINANTS.join("/")} + ${STEP_COMMON_KEYS.join("/")}`,
      );
    }
  }
  if ("formatDate" in step) {
    const spec = (step as { formatDate?: { from?: unknown; pattern?: unknown; tz?: unknown } }).formatDate;
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      issue("error", "DATE_FORMAT_SHAPE", "formatDate 必须是对象 { from, pattern?, tz? }", at);
    } else {
      if (typeof spec.from !== "string" || !spec.from.startsWith("$")) {
        issue("error", "DATE_FORMAT_FROM", "formatDate.from 必须是 $ 引用", at);
      }
      if (spec.pattern !== undefined && typeof spec.pattern !== "string") {
        issue("error", "DATE_FORMAT_PATTERN", "formatDate.pattern 必须是字符串", at);
      }
      if (spec.tz !== undefined && typeof spec.tz !== "string") {
        issue("error", "DATE_FORMAT_TZ", "formatDate.tz 必须是 IANA 时区字符串", at);
      }
    }
    if (typeof (step as { into?: unknown }).into !== "string") {
      issue("error", "DATE_FORMAT_INTO", "formatDate 缺少 into（结果绑定名）", at);
    }
  }
  if ("from" in step && step.many) {
    if (step.into === "entity") {
      issue("error", "STEP_MANY_ENTITY", `many 读不允许绑 entity（entity 必须是单行；状态机与乐观锁都按单行走）`, at, "换一个 into 名");
    }
    if (typeof step.by === "string") {
      issue("error", "STEP_MANY_BY_ID", `many 读的 by 必须是过滤对象（{字段: $ref}）——按 id 只有一行，many 没有意义`, at, "改成过滤对象，或去掉 many");
    }
  }
}

function stepRefRoot(ref: unknown): string[] {
  if (typeof ref === "string") return ref.startsWith("$") ? [ref.slice(1).split(".")[0]!] : [];
  if (ref && typeof ref === "object" && !Array.isArray(ref)) {
    const record = ref as { $input?: unknown; $ref?: unknown };
    if (typeof record.$input === "string") return ["input"];
    if (typeof record.$ref === "string") return stepRefRoot(record.$ref);
  }
  return [];
}
