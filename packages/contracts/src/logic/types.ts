/**
 * L2 业务逻辑契约（business-logic.md §7）：规则 / 状态机 / 命令 / 集成。
 *
 * 四类承载对应 §2 的分档：表达式规则（①②a）· 命名查询（②b，落在数据源侧的
 * 只读投影，不在本文件建模）· 状态机（③）· 写用例/插槽管道（④）。
 * 统一的是骨架与契约；逻辑差异只允许出现在**可 diff 的配置**（本文件）
 * 或**受控的代码插件**（SlotHandler，P4 注册表）。
 *
 * 类型约定（§7 开头）：`MbelExpr` 是**独立具名类型**而不是 string 别名——
 * 让「这里需要一段表达式」在类型层面与「任意字符串」可区分（拼 SQL、拼路径都塞不进来）。
 * spec 实际来自 JSON，用 asMbelExpr 在**校验后**收窄。
 */

import type { MbelFunctionDef } from "../mbel/types.ts";

/** MBEL 表达式源文本。不得用 `string` 别名替代（见文件头） */
export type MbelExpr = string & { readonly __mbel: unique symbol };

/** 校验后收窄：把一段字符串标记为 MBEL 表达式（调用方必须先过 validateLogic / checkMbel） */
export function asMbelExpr(source: string): MbelExpr {
  return source as MbelExpr;
}

/** 页面层步骤引用：`$绑定名.路径` 字符串，与页面层 $state 语法互斥（§3.4） */
export type StepRef = string & { readonly __stepRef: unique symbol };

export function asStepRef(source: string): StepRef {
  return source as StepRef;
}
/**
 * persist 可选值（G6）：缺省时用 default，而不是整条命令拒绝。
 *   { "$input": "endDate", "default": null }
 *   { "$ref": "$input.endDate", "default": null }
 * 只有对象形态才允许 default；裸 `$ref` 仍按严格口径（悬空即错）。
 */
export type PersistValueRef = StepRef | { $input: string; default?: unknown } | { $ref: string; default?: unknown };

/**
 * 解析上下文里可用的绑定名（persist / 步骤 with 的 $引用 从这里解析）。
 *
 * `actor` / `org`（2026-11-11）：**当前操作者与其主组织**，由宿主在执行时盖章，
 * 请求体里没有这两个东西——所以「属主」「组织」这类字段终于可以写成
 * `$actor`（userId）或 `$org`（orgId），而不是让表单多一个「请填写属主账号」的输入框。
 * 由人自报的属主字段可伪造（`self` 档数据范围就建在假字段上），这是词表缺口的真实代价。
 *
 * 取不到时的语义是**失败而不是猜**：`$actor` 缺失（匿名执行器）落 "anonymous"，
 * `$org` 缺失则解析成 undefined 并触发 `STEP_REF_DANGLING`——宁可不写，也不写一个假的组织。
 */
export const STEP_REF_ROOTS = ["input", "entity", "params", "derived", "decision", "actor", "org", "today"] as const;

// ---------------------------------------------------------------- 参数（§3.6）

/** 项目参数包（阈值、税率、允许超量%…）。结构 vs 参数：参数落业务表，不进配置 */
export type ParamBag = Record<string, unknown>;

// ---------------------------------------------------------------- 规则（①②a）

export interface RuleBranch {
  /** MBEL 判断表达式（如 `row.cod > params.cod`） */
  when: MbelExpr;
  /** 命中后的结论（任意 JSON：对象/字符串/数值） */
  then: unknown;
}

export interface RuleSpec {
  id: string;
  kind: "judge" | "compute";
  /** 挂靠的资源（文档/编辑器用；求值本身与数据源无关，铁律 9） */
  resource?: string;
  /** 声明入参 → MBEL env 的顶层键；引用超出即校验失败（§1.4 断言 3） */
  inputs?: string[];
  /** judge：有序分支，首个命中胜出 */
  rules?: RuleBranch[];
  /** compute：单一表达式（可被 judge 与页面共用） */
  expr?: MbelExpr;
  /** judge 全部落空时的默认结论 */
  default?: unknown;
  /** sealed 字段：项目 override 不可触碰（§4 治理） */
  sealed?: string[];
  /** 人类可读说明 */
  note?: string;
}

// ---------------------------------------------------------------- 状态机（③）

export interface MachineTransition {
  from: string[];
  event: string;
  to: string;
  /** MBEL guard（如 `row.completeness == 100`），求值环境由调用方给定 */
  guard?: MbelExpr;
  /** 功能权限码（casbin；前端判定仅 UX） */
  permission?: string;
  /** 流转副作用指向的命令名（§3.4） */
  effect?: string;
}

export interface StateMachineSpec {
  id: string;
  resource: string;
  /** 状态字段（如 "status"） */
  stateField: string;
  states: string[];
  initial: string;
  transitions: MachineTransition[];
  /** sealed 字段（initial 默认 sealed，§4） */
  sealed?: string[];
  /**
   * 完成时间戳（G9）：流转进入 states 时自动写 field（ISO 串）。
   * 例：{ "field": "completed_at", "states": ["done", "cancelled"] }
   */
  completedAt?: { field: string; states: string[] };
  note?: string;
}

// ---------------------------------------------------------------- 命令（④）

/**
 * 一个插槽步骤的五种填法——对骨架完全等价（§3.4.6）：
 * 具名规则 / 内联表达式 / 项目代码插件 / 外部集成调用 / 受控读取（§3.4.4 的 from/by/into）。
 */
export type SlotStep =
  | { rule: string; with?: Record<string, StepRef>; into?: string; when?: MbelExpr }
  | { expr: MbelExpr; into: string; when?: MbelExpr }
  /**
   * 日期格式化（P1）：epoch-ns / ISO / 日期串 → pattern 串（YYYY-MM-DD 等）。
   * 为什么是步骤而不是 MBEL 函数：MBEL 内核没有反向格式化算子；这是纯函数，
   * 事务内可安全执行，供甘特改期、按日汇总、提醒模板共用。
   */
  | { formatDate: { from: StepRef; pattern?: string; tz?: string }; into: string; when?: MbelExpr }
  /**
   * 项目代码插件。`with` 解析后作为 `ctx.args` 传入（不是 ctx 顶层字段，避免与 input/derived 撞名）。
   * **没有 `into`**：插件的产出走 `patch.derived/decision/events`，`into` 在插件步骤上无意义；
   * 写了会被校验器以 `PLUGIN_INTO_UNSUPPORTED` 拒绝（2026-11-20，之前静默忽略）。
   */
  | { plugin: string; with?: Record<string, StepRef>; when?: MbelExpr }
  | {
      /**
       * 打印渲染（只会出现在 afterCommit）：模板 + 数据 → 渲染服务 → 附件。
       * 为什么是步骤而不是命令级数组：复用既有的 `into` 绑定与 `when` 跳过语义，
       * 一条命令里可以按条件打不同的单据。
       */
      print: { template: string; data?: Record<string, StepRef> };
      into?: string;
      when?: MbelExpr;
    }
  | {
      call: string;
      with?: Record<string, StepRef>;
      into: string;
      /** 只跳过，不分支（§3.4.10 决策三：没有 else 路径） */
      when?: MbelExpr;
      onError?: "abort" | "continue";
      default?: unknown;
    }
  /** 受控读取（存储读，非网络）：from 资源 + by 定位（id 或过滤）→ into 绑定。
   * validate 插槽靠它做事务内只读（§3.4.2「跨行」约束）；beforeLoad 靠它定位实体。 */
  | {
      from: string;
      by: StepRef | Record<string, StepRef>;
      into: string;
      /**
       * 多行读：`by` 用过滤对象时绑定**全部命中行**（数组），而不是首行。
       * 打印单据要循环渲染明细（模板 `{{#each items}}`）、跨行比对要拿到整组行——
       * 都需要数组绑定；缺省 false = 绑首行（向后兼容）。
       * `many` 不允许 `into: "entity"`：entity 永远是单行（状态机流转与乐观锁 CAS 都按单行语义走）。
       */
      many?: boolean;
      when?: MbelExpr;
    };

/**
 * 步骤判别键（SlotStep 各变体的首个键）。执行器的分派与校验器的键白名单**共用这一份**：
 * 新增步骤形态时在这里加一项，`runStep` 的分派与 validate 的「未知键」报错才不会分叉
 * （L154 引擎发现 #2 的根因正是两处各自手抄这份清单，校验器落后运行时拒掉合法步骤）。
 */
export const STEP_DISCRIMINANTS = ["rule", "expr", "formatDate", "plugin", "print", "call", "from"] as const;

/** 步骤通用键（各变体可携带的修饰键；`formatDate`/`from` 等判别键见上） */
export const STEP_COMMON_KEYS = ["with", "into", "when", "onError", "default", "by", "many"] as const;

/** 校验器认识的全键集合 = 判别键 + 通用键（validateStepShape 的 known 白名单从这里派生） */
export const STEP_KNOWN_KEYS: readonly string[] = [...STEP_DISCRIMINANTS, ...STEP_COMMON_KEYS];

/**
 * 六插槽固定骨架的**顺序与 IO 模式**（§3.4.2，铁律级约定）：
 *   - phase `pre`  = 事务外（可 I/O，集成仅 read）
 *   - phase `inTx` = 事务内（零网络）
 *   - phase `post` = 提交后（集成可写；afterCommit 独有）
 *
 * 执行器按 phase 分段消费这张表（begin/commit 的事务边界仍写在骨架代码里——边界是
 * 「固定骨架」的语义本体，不进表）；校验器按同一张表模拟绑定可用性。此前执行器与
 * 校验器各手抄一份插槽顺序，正是 L154「校验器与运行时能力对齐」要修的那类漂移。
 */
export const SLOT_PIPELINE = [
  { slot: "beforeLoad", io: "read", phase: "pre" },
  { slot: "enrich", io: "read", phase: "pre" },
  { slot: "compute", io: "none", phase: "pre" },
  { slot: "validate", io: "none", phase: "inTx" },
  { slot: "decide", io: "none", phase: "inTx" },
  { slot: "afterCommit", io: "all", phase: "post" },
] as const;

/**
 * `into` 允许落位的固定根（applyInto 白名单的静态子集）。
 * `item` 只在 batch 上下文合法（校验器在 batch 段单独加入）；`actor`/`org`/`today`
 * 是环境注入根、不可 into。校验器用「不在表内的 into 根 = 新具名绑定」判定可用性增长。
 */
export const STEP_INTO_ROOTS = ["input", "entity", "params", "derived", "decision"] as const;

/**
 * 各步骤变体的**绑定产出规则**（「谁产生绑定、into 是否必填」的单一声明）：
 *  - `required`：into 必填——expr / formatDate / call / from 算了不落绑定 = 白算，
 *    校验器对 JSON 形态缺 into 直接报错（TS 类型上这四类已是必填，JSON 无类型可依）；
 *  - `optional`：into 可选——rule / print（具名规则常只求副作用，甘特打印不回绑）；
 *  - `none`：不产绑定——plugin 产出走 patch.derived/decision/events，写了 into 即配置错
 *    （PLUGIN_INTO_UNSUPPORTED）。
 * 校验器的绑定可用性模拟与运行器的 applyInto 是「模拟 vs 执行」，代码注定两份；
 * 这张表让**规则**只有一份：两边对「谁产绑定」的理解都从它读，不再靠注释互指。
 */
export const STEP_INTO_MODE: Record<(typeof STEP_DISCRIMINANTS)[number], "required" | "optional" | "none"> = {
  rule: "optional",
  expr: "required",
  formatDate: "required",
  plugin: "none",
  print: "optional",
  call: "required",
  from: "required",
};

/** 步骤判别键：SlotStep 各变体的首个键（类型收窄用） */
export type StepDiscriminant = (typeof STEP_DISCRIMINANTS)[number];

/** 读步骤的判别键（运行器分派与校验器共用的形状读取；未知形态由 validateStepShape 拦在前面） */
export function discriminantOf(step: SlotStep): StepDiscriminant {
  for (const key of STEP_DISCRIMINANTS) {
    if (key in (step as Record<string, unknown>)) return key;
  }
  return "rule";
}

/** 六个命名插槽（§3.4.2）。值为有序列表，后步可引用前步 into 的绑定（§3.4.10 决策二）。
 * decide 额外支持字符串简写：一条 MBEL 表达式求值为 "auto"/"manual"/…（§3.4.4 示例）。 */
export interface CommandSlots {
  beforeLoad?: SlotStep[];
  enrich?: SlotStep[];
  compute?: SlotStep[];
  validate?: SlotStep[];
  decide?: SlotStep[] | MbelExpr;
  afterCommit?: SlotStep[];
  /**
   * 拒绝留痕（§3.4.2 补充）：decide 判为不放行时，业务事务已回滚，随后用**独立事务**
   * 跑这一段写库步骤。用途是「被金额闸门挡下也要落一行台账」——否则「今天为什么
   * 没取数」事后查不到（AGENTS 铁律 2 末句）。
   *
   * 纪律：这里**只接受 persist 步骤**（insert/update/delete），不接受集成调用与业务
   * 表达式——拒绝路径不允许外部 I/O，也不允许改写判定结果。
   */
  onReject?: PersistStep[];
}

/** 声明式写库步骤（固定段执行；事务语义不可覆盖，§3.4.7）。
 * update 的 `ifVersion`（可选，enterprise-hardening.md §2）：给出即乐观锁 CAS——
 * 解析为整数并与目标行当前 version 比较，不等 → VERSION_CONFLICT（回滚 + 审计 failed）。
 * 典型引用：beforeLoad 受控读进 entity 后写 `"$entity.version"`。 */
export type PersistStep =
  /**
   * 插入。`into` 绑写入行**含生成的主键**（`{...values, id}`）——同一命令的后续步骤
   * 可写 `"order_id": "$header.id"` 做父写子（头 + 明细同一事务）。
   * 业务键（单号/编码）仍是跨命令、可重放的对账键；主键只解决同事务内的父子关联。
   */
  | { kind: "insert"; resource: string; values: Record<string, PersistValueRef>; into?: string }
  /**
   * 更新。**定位二选一**：
   *  - `id`：目标行主键（已有实体绑定时用，如 `$entity.id`）；
   *  - `where`：业务键等值条件（`{ "data_date": "$input.period", "tm_id": "$input.tmId" }`）。
   *
   * 为什么补 `where`（2026-11-11）：很多写入天然没有主键——按业务键回写的日快照、
   * 扫描后改状态、按单号改单据。此前只能 `id`，于是这类场景被迫先查一遍拿 id，
   * 或者接受前端自报一个 id（可伪造、并发下还会改错行）。
   *
   * 语义是**失败闭合**：`where` 一行都没命中 → 整条命令失败（`STEP_UPDATE_NO_MATCH`），
   * 而不是静默改 0 行——后者会让「以为改了、其实没改」一直藏到对账那天。
   * 命中多行是允许的（按数据日批量回写），但必须至少命中一行。
   */
  | {
      kind: "update";
      resource: string;
      id?: StepRef;
      where?: Record<string, StepRef>;
      values: Record<string, PersistValueRef>;
      ifVersion?: StepRef;
    }
  /**
   * 删除。定位二选一：`id`（主键）或 `where`（业务键等值条件）。
   * N:M 关系的「提交时替换连接表」= 先 `delete where {from_key}` 再 `insertMany`，
   * 两步在同一条命令事务里；空 where 拒绝（等于清表）。
   */
  | { kind: "delete"; resource: string; id?: StepRef; where?: Record<string, StepRef> }
  /**
   * 按**数组**逐行插入（接口一次返回 N 行时用）。
   *
   * 为什么需要：`insert` 是固定条数的声明式步骤，而「调一次接口拿回 N 行」是取数的常态。
   * 没有这一步，取数结果只能靠外部循环逐行调命令——事务与审计就被切碎了。
   *
   * `rows` 指向绑定里的数组；`values` 的每项可用 `$item.<field>` 取当行字段，
   * 也可写成 `{ from, map }` 做值映射（典型：接口 true/false → 业务三态「是/否/UNKNOWN」）。
   */
  | {
      kind: "insertMany";
      resource: string;
      rows: StepRef;
      values: Record<string, StepRef | { from: StepRef; map?: Record<string, unknown> }>;
      /**
       * 业务键列（如 `["data_date","tm_id"]`）：逐行先按这些列删同键行再插入 = **upsert**。
       * 为什么需要：快照表有 `(data_date, tm_id)` 唯一约束，重跑同一数据日会撞键；
       * 而「整表删再插」会误伤没取到的标的。按业务键替换才是正确的重跑语义。
       */
      keyColumns?: string[];
    }
  /**
   * 按数组逐行更新（P1 批量写）：`rows` 数组里每行用 `key` 列取主键，
   * `values` 每项可用 `$item.<field>`。任一行缺主键 → 整条命令失败，不静默跳过。
   */
  | {
      kind: "updateMany";
      resource: string;
      rows: StepRef;
      /** 主键列名（通常是 id；也允许业务唯键） */
      key: string;
      values: Record<string, PersistValueRef>;
    }
  /**
   * **号码模板解析**（与 `sequence` 共用同一份解析器，但不发号、不写库）。
   *
   * 为什么需要：配置类命令要把推导结果落表——列表显示「按日重置」、导出带示例号。
   * 让页面自己算就会有第二份实现，改模板后可能出现「表里写按日、实际按年发号」。
   * 写回值是 `{ digits, period, sample }`。
   */
  | {
      kind: "numbering";
      /** 号码模板（引用或字面量） */
      format: StepRef;
      /** 示例号使用的业务日期；缺省服务器当前时间 */
      at?: StepRef;
      /** 写回绑定的名字 */
      into: string;
    }
  /**
   * **发号**（编号规则 / 序号管理）：从计数器原子取一个序号，按模板格式化后写回绑定。
   *
   * 为什么必须是独立步骤而不是「读一次 + 算一次 + 更新一次」：那三步在并发下会撞号——
   * 两个请求读到同一个 `last_value=7`，各自算出 8，后写的把先写的覆盖掉，两张单据
   * 拿到同一个号。发号必须由**一条** `insert ... on conflict do update ... returning`
   * 完成（PG 的行锁 + 原子回读），中间没有可交错的窗口。这条纪律无法用表达式拼出来，
   * 所以它是内核能力，不是一个可以被配置层模拟的写法。
   *
   * 语义（与业务单据系统的常识一致）：
   *   - 号一旦发出**不可回滚**——后续步骤失败、命令被拒绝，该号已消耗，表现为跳号。
   *     宁可跳号也不能重号：重号意味着两张单据争同一个编号，跳号只是少用几个数字。
   *   - 计数器按「规则标识 + 周期键」分桶，周期由模板里的日期 token 推导（见 `numbering.ts`）；
   *     不需要「每天清一次」的定时任务，漏跑也不会重号。
   *   - 写回值是 `{ seq, no, period, rule }`，后续 persist / emit 用 `$<into>.no` 取完整号码。
   */
  | {
      kind: "sequence";
      /** 计数器表（必须是已建模的业务表，例：`modu_app.lab_seq_counter`） */
      resource: string;
      /** 序列标识（同一标识共用一条序列；改模板不重置序列） */
      rule: StepRef;
      /** 号码模板，如 `SP-YYYYMMDD-###`（词汇见 numbering.ts） */
      format: StepRef;
      /** 业务日期（`2026-11-12` 或 ISO 时间）；缺省服务器当前时间。周期切分与日期 token 都用它 */
      at?: StepRef;
      /**
       * 该周期内的首个序号，缺省 1。
       * 支持 StepRef（如 `$entity.start_value`）让规则表配置起始值；数字字面量仍兼容。
       * 只在计数器行不存在时生效——已发过号的桶不受改动影响（"改规则不重置序列"）。
       */
      start?: number | StepRef;
      /** 写回绑定的名字（用 `$<into>.no` 引用格式化后的号码） */
      into: string;
      /** 计数器键列名，缺省 `counter_key` */
      keyColumn?: string;
      /** 计数器值列名，缺省 `last_value` */
      valueColumn?: string;
    };

/**
 * batch.prev（上一份历史，batch-steps.md「prev（上一数据日）」）：
 * 按 `matchBy` 键给每行配上一份**严格早于当日**的最近行，注入规则端的 `$prev`。
 *
 * 为什么需要：纪律里「从右侧 true 变 false」「从平位升温」这类条款要看前一份有效状态；
 * 没有它，一批依赖历史的规则只能按「无历史」求值（UNKNOWN 或 false），与基线口径不符。
 *
 * 语义要点：**按每个 matchBy 键各自找最近一条**（该键缺席的日期不算历史，不补造）——
 * 与「全局上一个数据日」不同：某个标的在上一数据日没有行时，它的 prev 应继续往前找，
 * 而不是空。读取器一次返回全部键的历史行（禁止逐行 N+1 查询）。
 */
export interface BatchPrevSpec {
  /** 历史表（模型 id）；缺省 = batch.model（同一张表） */
  model?: string;
  /** 与当日行对齐的键列；缺省 tm_id */
  matchBy?: string;
  /** 数据日列；缺省 data_date */
  dateColumn?: string;
  /**
   * 可选：用 `batch.shape` 里的哪个投影作为规则端 `$prev`（如 "row"）。
   * 声明了 batch.prev 时它**覆盖** shape 里的同名静态值。
   * 缺省给读取器返回的原始行。
   */
  shapeKey?: string;
}

/**
 * 批量求值（batch-steps 提案）：从一张建模表读一批行，每行跑同一组求值步骤并写库。
 *
 * 为什么需要：调度器一次只给一份固定 input，而「一天重算 5724 行」必须遍历数据；
 * 命令原先只能单行执行，靠外部循环就失去了事务与审计。batch 把循环放进同一个事务：
 *   读（同一事务快照）→ 逐行 shape/steps → 逐行 persist → 一起 commit。
 */
export interface BatchSpec {
  /** 读哪张表（模型 id；执行方映射到 modu_app.<table>） */
  model: string;
  /** 等值过滤；值可为 `$input.x` 之类的引用，或字面量 `@latest`（服务端解析为最大 data_date 等） */
  filter?: Record<string, StepRef>;
  /** 排序字段（可选，只用于确定性） */
  orderBy?: string;
  /** 单次最多处理行数（缺省 5000，上限 20000） */
  limit?: number;
  /** 幂等重跑：写之前先按该过滤删除（同事务） */
  reset?: { model: string; filter?: Record<string, StepRef> };
  /** 每行构造的对象（key → 引用映射；可带值映射，如 {"是":true,"否":false}） */
  shape?: Record<string, Record<string, StepRef | { from: StepRef; map?: Record<string, unknown> }>>;
  /** 上一份历史（按 matchBy 键各取最近一条）→ 规则端 `$prev`；缺省不带历史 */
  prev?: BatchPrevSpec;
  /** 批头：全批只执行一次（可算 $today/汇总阈值），结果进 derived 供每行引用 */
  header?: SlotStep[];
  /** 每行执行的求值步骤（只允许 rule / expr；不允许 call/plugin） */
  steps?: SlotStep[];
  /** 每行写库（可引用 $item 与 shape 出来的对象） */
  persist: PersistStep[];
  /** 空结果时的行为：skip（默认，命令成功、写 0 行） */
  whenEmpty?: "skip" | "error";
}

export interface CommandSpec {
  id: string;
  /**
   * 命令级权限码：先于任何读写校验（casbin；工程语义，**不可被 override**）。
   * **缺省拒绝**（AGENTS.md 铁律 2 v2.11 ④）：未声明（undefined）→ 服务端拒绝执行；
   * 显式 `null` = 豁免（任何 actor 可执行）——「公开命令」必须写出来，不能靠漏配。
   */
  permission?: string | null;
  /** 幂等键（输入字段名）；机制焊死、键可配（§3.4.7） */
  idempotentBy: string[];
  /** 业务语义：可被项目 override */
  slots: CommandSlots;
  /** 声明式写库：固定段执行（与 batch 二选一） */
  persist: PersistStep[];
  /**
   * 声明式发事件：固定段，在事务内、persist 之后求值，与业务表**同一条提交**落 outbox（§3.4.4）。
   * 纯配置项目发布领域事件的唯一通道（代码插件另走 `patch.events`，两条口汇入同一个 `uow.enqueue()`）。
   */
  emit?: EmitSpec[];
  /** 状态机流转声明（§3.3）：固定段，与 batch 互斥（流转是单行语义） */
  transition?: CommandTransition;
  /** 批量求值（与 persist 二选一） */
  batch?: BatchSpec;
  /** sealed 字段（permission / idempotentBy 默认 sealed） */
  sealed?: string[];
  note?: string;
}

// ---------------------------------------------------------------- 事件发布（§3.4.4）

/**
 * 事件发布声明（固定段，与 persist 同批提交）。
 * 名字由集成用 `events: [name]` 订阅，投递语义见 server-runtime.md §6。
 */
export interface EmitSpec {
  /** 事件名（点分小写，如 `measurement.created`） */
  name: string;
  /** 事件体：值同 persist 的 `$引用`；解析为 undefined 即整条命令回滚，不发半个 payload */
  payload?: Record<string, StepRef>;
  /** 条件（MBEL）：只跳过、不分支（与插槽步骤的 `when` 同语义） */
  when?: MbelExpr;
}

// ---------------------------------------------------------------- 状态机流转声明（§3.3）

/**
 * 命令级流转声明：权威流转校验在服务端命令管道——validate/decide 之后读行校验
 * （非法流转 / guard 不过在 persist 写任何业务值之前失败），persist 之后写状态字段
 * （状态列的唯一写入口；persist.values 出现状态字段由校验器拒绝）。
 */
export interface CommandTransition {
  /** 状态机 id（machines.json 已注册） */
  machine: string;
  /** 触发的事件名（必须是该状态机声明的合法事件） */
  event: string;
  /** 目标行 id 的 `$引用`（如 `$input.id`） */
  id: StepRef;
}

// ---------------------------------------------------------------- 集成（§3.4.10 决策一）

export interface IntegrationSpec {
  id: string;
  /**
   * `http` = 外部 HTTP 接口（endpoint 必填）；
   * `app`  = 另一个 modu 应用的命令（`app` + `command`，走服务身份与 traceId；endpoint 忽略）。
   */
  kind: "http" | "app";
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** 允许 {var} 占位（来自 with 参数）；kind:"app" 时不需要 */
  endpoint?: string;
  /** kind:"app"：对端应用 id（.modu/apps.json 里的 id） */
  app?: string;
  /** kind:"app"：对端命令 id */
  command?: string;
  /** 凭据只存引用名（authRef/tokenRef），值由服务端环境解析（铁律 1） */
  auth?: { type: "none" | "bearer" | "apiKey" | "hmac"; tokenRef?: string; headerName?: string };
  /** 默认 3000，上限 3000（预算把链钉死，§3.4.10 决策四） */
  timeoutMs?: number;
  retry?: { times: number; backoffMs: number };
  /** 响应字段映射（轻量 JSONPath：$.data.price） */
  response?: Record<string, string>;
  /** 同一命令内同参只调一次 */
  cache?: { ttlSeconds: number };
  /** read 可用于 beforeLoad/enrich/afterCommit；write 仅可用于 afterCommit（决策五） */
  effect: "read" | "write";
  /** 订阅的 outbox 事件名（server-runtime.md §6；仅 effect:"write" 可声明——投递是外部写） */
  events?: string[];
  note?: string;
}

/** 每次外部调用的快照（决策六）：回放与对账的唯一证据 */
export interface IntegrationCallLog {
  id: string;
  commandRunId: string;
  integrationId: string;
  args: Record<string, unknown>;
  status: "ok" | "timeout" | "http_error" | "error";
  durationMs: number;
  response: unknown;
  at: string;
}

// ---------------------------------------------------------------- 管道（§3.4.3）

export interface Decision {
  allow: boolean;
  level?: "warn" | "error";
  reason?: string;
  /** decide 的原始结论（如 "auto" / "manual"） */
  value?: string;
}

export interface BizError {
  code: string;
  message: string;
  /** 来源定位（如 "validate[1]"），排障用 */
  at?: string;
}

export interface DomainEvent {
  name: string;
  payload?: Record<string, unknown>;
}

export interface PatchOp {
  resource: string;
  id?: string;
  values: Record<string, unknown>;
  /** 删除/更新前的行快照（删除时 recordHistory 用它，不能事后 load） */
  before?: Record<string, unknown> | null;
}

/** 插槽共享并按顺序加工的上下文（§3.4.3） */
export interface PipelineCtx {
  input: unknown;
  /** 已加载的目标行（beforeLoad 后可能有） */
  entity?: Record<string, unknown>;
  params: ParamBag;
  /** 中间结果（compute 写这里） */
  derived: Record<string, unknown>;
  decision?: Decision;
  patches: PatchOp[];
  events: DomainEvent[];
  /** 本命令已发生的 I/O 调用（按序），落 integration_call_log */
  calls: IntegrationCallLog[];
  /** 批量命令：读写的模型与处理行数（审计/结果用） */
  batch?: { model: string; rows: number };
}

/** 插件拿到的上下文：只读数据 + 一个受控调用口；**无 uow / fetch / emit**（§3.4.3 沙箱） */
/**
 * 受控项目库访问（M7，2026-11-23，可编程边界 roadmap P2 的受控形态）。
 *
 * 只在 **afterCommit** 插槽注入（事务已提交，插件 SQL 为独立自动提交——与 afterCommit
 * 集成调用同语义，失败不回滚、落失败审计可重试）；事务内插槽（pre/inTx）为 undefined
 * （fail-closed）——插件写库不参与命令事务，避免破坏「一次命令一个事务」。
 * 护栏在宿主提供的句柄里（modu_app.* 白名单 / 单语句 / 其它 schema 前缀拒绝），
 * 本接口只定义形状。用途：项目级派生/对账类逻辑（典型：trend 持仓重算——份额由流水合计）。
 */
export interface PluginProjectDb {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface SlotHandlerCtx {
  readonly input: unknown;
  readonly entity?: Record<string, unknown>;
  readonly params: ParamBag;
  readonly derived: Record<string, unknown>;
  readonly decision?: Decision;
  /**
   * 受控项目库（见 PluginProjectDb）。仅 afterCommit 插槽由宿主注入；其它阶段
   * 与「无项目库」宿主为 undefined——插件端必须判空（没有就是没有，不猜）。
   */
  readonly db?: PluginProjectDb;
  /**
   * 步骤 `with` 解析后的显式入参（`{ itemId: "$input.itemId" }` → `{ itemId: 值 }`）。
   * 为什么单独放 args 而不是摊进 ctx：插件要能区分「命令入参」与「这一步的定位参数」，
   * 也不会与 input/derived 的键撞名。缺省 `{}`（不是 undefined，插件端不用判空）。
   */
  readonly args: Record<string, unknown>;
  /**
   * 受控外部调用。运行期断言（违反即抛错）：
   *  - 集成 id 必须在白名单（integrations 配置）内；
   *  - 事务内调用一律拒绝（§3.4.1 边界规则 1）；
   *  - beforeLoad/enrich 只允许 effect=read。
   */
  call(integrationId: string, args: Record<string, unknown>): Promise<unknown>;
}

export type SlotHandler = (ctx: SlotHandlerCtx) => Promise<SlotResult> | SlotResult;
export type SlotResult = { patch?: Partial<Pick<PipelineCtx, "derived" | "decision" | "events">>; errors?: BizError[] } | void;

/** 打印渲染请求（服务端注入实现；浏览器 mock 执行器没有它，print 步骤会快速失败） */
export interface PrintRequest {
  template: string;
  data: Record<string, unknown>;
  command: string;
  at: string;
  actor?: string;
}

/** 打印结果：落库后的附件元数据（`into` 绑定的就是它） */
export interface PrintResult {
  attachmentId: string;
  filename: string;
  mime: string;
  size: number;
}

export type PrintRunner = (request: PrintRequest) => Promise<PrintResult>;

// ---------------------------------------------------------------- 捆绑与覆盖（§4）

export interface LogicBundle {
  rules: RuleSpec[];
  machines: StateMachineSpec[];
  commands: CommandSpec[];
  integrations: IntegrationSpec[];
  /**
   * `.modu/logic/functions.json` 的原始定义（MBEL functions file v1）。
   * 表达式可调用这些函数；校验器用 P2 checked 注册逐个体检 body 与调用点。
   */
  functions?: MbelFunctionDef[];
}

/** 四层来源：platform base → vertical → project → params（参数落表，不在此） */
export type LogicLayer = "platform" | "vertical" | "project";

/** 四算子（§4）：merge 按字段覆盖 / replace 整条替换 / extend 前后插入 / disable 显式关闭 */
export type LogicOverrideOp = "merge" | "replace" | "extend" | "disable";

/** 一条覆盖记录：来自 rules.json / machines.json / commands.json / integrations.json 的条目 */
export interface LogicOverrideEntry {
  layer: LogicLayer;
  kind: "rule" | "machine" | "command" | "integration";
  /** merge（默认，按字段覆盖） */
  op: LogicOverrideOp;
  /** 至少含 id；结构由 kind 决定 */
  spec: Record<string, unknown>;
}

/** 失配检测报告（§1.4 断言 14：base 升级后指向已删 id / 未知字段的 override） */
export interface MismatchReport {
  code: "OVERRIDE_TARGET_MISSING" | "SEALED_VIOLATION" | "UNKNOWN_FIELD" | "DISABLE_UNKNOWN";
  layer: LogicLayer;
  kind: string;
  id: string;
  message: string;
}

export interface ResolveLogicResult {
  bundle: LogicBundle;
  /** 被 disable 的 base id 集合（引用它们 → 校验失败） */
  disabled: Set<string>;
  mismatches: MismatchReport[];
}

// ---------------------------------------------------------------- 校验报告

export type LogicIssueSeverity = "error" | "warning";

export interface LogicIssue {
  code: string;
  severity: LogicIssueSeverity;
  message: string;
  /** 定位：如 "command:measurement.create#slots.validate[2]" */
  at?: string;
  /** 替代建议（§3.4.10 决策三：不支持的形态要给出路） */
  hint?: string;
}

export interface ValidationReport {
  errors: LogicIssue[];
  warnings: LogicIssue[];
  mismatches: MismatchReport[];
}

// ---------------------------------------------------------------- 命令执行（§3.4.9）

/** 五个来源共用一条链路（§3.4.8）：界面 / 导入 / 外部 API / 定时 / 审批引擎回调（approval-callback，铁律 2 v2.12②）/ M3.1 引擎 outbox 进程内消费桥（wf-outbox-bridge） */
export type CommandSource = "ui" | "import" | "api" | "timer" | "automation" | "approval-callback" | "wf-outbox-bridge";

export interface CommandAuditEntry {
  runId: string;
  /**
   * 跨系统串联 id（`x-modu-trace` 请求头；缺省时服务端生成）。
   *
   * 为什么要有：`runId` 只能定位**一次**命令执行；一次请求可能级联多条命令、
   * 也可能跨应用（peer 调用）。按 traceId 查才能把「调了谁、谁又调了谁」串成一条链。
   */
  traceId?: string;
  command: string;
  actor: string;
  source: CommandSource;
  at: string;
  status: "ok" | "rejected" | "failed" | "replay" | "dryrun";
  /** 入参摘要（审计不落全量凭据/大字段） */
  inputSummary: string;
  /** 各插槽耗时（ms）——现场排障直接回答「哪一格慢/哪一格拒绝」 */
  slotTimings: Record<string, number[]>;
  calls: IntegrationCallLog[];
  decision?: Decision;
  error?: BizError;
  /** afterCommit 失败可重试标记（事务已提交，不回滚） */
  retryable?: boolean;
}

export interface CommandResult {
  ok: boolean;
  runId: string;
  data?: { patches: PatchOp[]; events: DomainEvent[]; derived: Record<string, unknown>; decision?: Decision };
  error?: BizError;
  durationMs: number;
  /** 幂等重放标记：同键命中（内存或台账）返回首次结果时置真——HTTP 走查与对账可辨 */
  replay?: boolean;
}

/** 预算（§3.4.10 决策四）：不是性能优化，是治理手段 */
export const CALL_BUDGET = {
  /** 单命令外部调用步数上限 */
  maxCallSteps: 8,
  /** 单次调用超时上限（集成里可调小） */
  callTimeoutMs: 3_000,
  /** 外部调用链总耗时上限 */
  chainTotalMs: 10_000,
} as const;
