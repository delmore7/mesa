/**
 * 命令执行器（business-logic.md §3.4）：固定骨架 + 六个命名插槽。
 *
 * 「把业务语义留空，把工程语义焊死」——事务边界、权限判定、幂等**机制**、审计、
 * 错误码全部由本骨架统一提供（§3.4.7），插槽里只填业务语义。
 *
 * 执行时序（§3.4.1，修过的事故模板——事务开始必须在 enrich 之后）：
 *   权限 → 幂等 → beforeLoad/enrich（事务外，集成仅 effect=read）
 *   → compute（纯计算，I/O 禁止）→ [事务开始]
 *   → validate/decide（事务内，集成调用一律拒绝）→ persist（声明式步骤）
 *   → [提交 + 审计（含各插槽耗时）+ outbox] → afterCommit（事务外，失败可重试不回滚）
 *
 * 沙箱边界（§3.4.3）：插件拿不到 uow / 裸连接 / fetch / emit——
 * SlotHandlerCtx 只有只读数据 + ctx.call(id, args) 一个受控 I/O 口。
 * 默认未注入 IntegrationRunner → 任何 ctx.call 都零网络快速失败
 * （浏览器端的集成执行在服务端落地前不开通，铁律 2 的窄例外纪律）。
 */
import { evalMbelSync, MbelError } from "../mbel/bridge.ts";
import type { MbelFunctions } from "../mbel/functions.ts";
import { evaluateCompute, evaluateJudge } from "./evaluate.ts";
import { resolveTransition } from "./machine.ts";
import { counterKeyOf, parseBusinessDate, parseNumberFormat, periodKeyOf, renderNumber } from "./numbering.ts";
import { formatDateValue } from "./dateFormat.ts";
import { readRef } from "./refs.ts";
import type { PluginProjectDb,

  BizError,
  CommandAuditEntry,
  CommandResult,
  CommandSlots,
  CommandSource,
  CommandSpec,
  DomainEvent,
  EmitSpec,
  IntegrationCallLog,
  IntegrationSpec,
  MbelExpr,
  ParamBag,
  PersistStep,
  PipelineCtx,
  RuleSpec,
  SlotHandler,
  SlotHandlerCtx,
  SlotResult,
  SlotStep,
  StateMachineSpec,
  StepRef,

} from "./types.ts";
import { CALL_BUDGET, SLOT_PIPELINE } from "./types.ts";

// ---------------------------------------------------------------- 注册表

/** 项目代码插件注册表（§3.4.6）：填的是与声明式步骤同一个 SlotHandler 契约 */
const pluginRegistry = new Map<string, SlotHandler>();

export function registerLogicPlugin(name: string, handler: SlotHandler): void {
  if (pluginRegistry.has(name)) {
    throw new Error(`逻辑插件重复注册：${name}（同一条业务逻辑只允许一个权威实现，§1.4 断言 15）`);
  }
  pluginRegistry.set(name, handler);
}

export function listLogicPlugins(): string[] {
  return [...pluginRegistry.keys()].sort();
}

export function getLogicPlugin(name: string): SlotHandler | undefined {
  return pluginRegistry.get(name);
}

/**
 * 集成执行器：唯一的真实外部 I/O 通道（§3.4.10 决策一）。
 * 宿主注入（server 侧实现 HTTP 调用）；未注入 → ctx.call 快速失败，零网络。
 */
export type IntegrationRunner = (
  spec: IntegrationSpec,
  args: Record<string, unknown>,
  timeoutMs: number,
) => Promise<{ ok: boolean; status: IntegrationCallLog["status"]; response: unknown }>;

/**
 * 全局默认执行器（进程级）：单应用宿主（CLI/测试/浏览器演示）用它。
 * **多应用宿主不要用它**——请给每个 `createCommandExecutor` 传自己的 `integrationRunner`，
 * 否则两个应用的集成配置（tokenRef/超时/白名单）会互相污染（多应用隔离的核心）。
 */
let globalIntegrationRunner: IntegrationRunner | null = null;

/** 设置进程级默认执行器（多应用场景请改用 deps.integrationRunner） */
export function setIntegrationRunner(runner: IntegrationRunner | null): void {
  globalIntegrationRunner = runner;
}

/** 读当前进程级默认执行器（宿主自检/测试用） */
export function getIntegrationRunner(): IntegrationRunner | null {
  return globalIntegrationRunner;
}

// ---------------------------------------------------------------- 存储与 UoW

/** 命令的受控读口（load/query；实现方决定底层是内存还是 PG） */
export interface CommandStore {
  load(resource: string, id: string): Promise<Record<string, unknown> | undefined>;
  query?(resource: string, filter: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  /** outbox 落库（与业务写同一事务）；缺省只进审计 */
  outbox?(events: DomainEvent[]): Promise<void> | void;
}

/**
 * 事务接口（P4 内存实现；P6 server 换 PG 事务）。一次命令执行 = 一个事务。
 * 写操作先缓冲、commit 时统一应用——事务内零网络的同时保证原子性。
 */
export interface UnitOfWork {
  begin(): Promise<void>;
  /**
   * 插入一行，返回**主键**（调用时即生成，不是 commit 时）。返回值存在的理由：
   * 后续步骤要拿它当子行的外键——`insert` 的 `into` 绑定 `{...values, id}`，
   * 子行 `values` 里写 `"order_id": "$header.id"`。
   * 业务键（单号/编码）仍是跨命令、可重放的对账键；主键只解决同一条命令里的父写子。
   */
  insert(resource: string, values: Record<string, unknown>): Promise<{ id: string }>;
  /** `expectedVersion` 给出即乐观锁 CAS（enterprise-hardening.md §2）：与目标行当前 version 不等 → VersionConflictError */
  update(resource: string, id: string, values: Record<string, unknown>, expectedVersion?: number): Promise<void>;
  /**
   * 按**业务键等值条件**批量更新（persist.update 的 `where` 形态）。
   *
   * 与 `deleteWhere` 同一个理由：没有主键时不该逼调用方先查一遍。**命中 0 行必须抛错**
   * （`STEP_UPDATE_NO_MATCH`）——静默改 0 行是「以为改了其实没改」的温床。
   *
   * 返回值（两种实现的共同契约，C8 conformance 钉死）：
   *  - **缓冲式实现**（Memory / Pglite：写先缓冲、commit 统一应用）在调用期无法得知
   *    命中数，恒返回 0——真正的失败闭合在 `commit()` 判定（0 行 → STEP_UPDATE_NO_MATCH，
   *    整个事务回滚）；
   *  - 非缓冲实现返回实际命中行数。
   *  调用方（执行器）当前 `void matched`——返回值是给将来记审计用的，不是判定依据。
   */
  updateWhere?(resource: string, filter: Record<string, unknown>, values: Record<string, unknown>): Promise<number>;
  delete(resource: string, id: string): Promise<void>;
  /** 按等值条件批量删除（batch.reset 用；可选实现） */
  deleteWhere?(resource: string, filter: Record<string, unknown>): Promise<void>;
  /**
   * 原子发号（persist `kind:"sequence"`）：从 `(resource, key)` 这条计数器上加一，返回新序号。
   *
   * **实现纪律（不可省略）**：必须是**一条**语句完成「不存在则建、存在则加一、回读新值」，
   * 让数据库的行锁去做并发裁决。任何实现方式只要拆成「查一次、再写一次」，并发下就会
   * 两个请求拿到同一个号——这是这个接口存在的全部理由。
   *
   * **时机**：在 `commit()` 之前调用（发号结果要参与后续 persist 的取值），因此它落在
   * 业务事务之外，**不可回滚**：命令后续失败时该号已消耗，表现为跳号。这是有意为之。
   */
  allocateSequence?(request: SequenceRequest): Promise<number>;
  enqueue(events: DomainEvent[]): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/** 发号请求（`persist` 的 `kind:"sequence"` 解析后交给事务实现的最小面） */
export interface SequenceRequest {
  /** 计数器表（`modu_app.<table>`） */
  resource: string;
  /** 分桶键：`规则标识|周期键`（见 numbering.ts 的 counterKeyOf） */
  key: string;
  /** 该桶首个序号（已存在时忽略） */
  start: number;
  keyColumn: string;
  valueColumn: string;
}

/** 乐观锁冲突（enterprise-hardening.md §2）：可读错误码，事务回滚、审计 failed */
export class VersionConflictError extends Error {
  readonly code = "VERSION_CONFLICT";
  override name = "VersionConflictError";
  constructor(resource: string, id: string, expected: number, actual: number) {
    super(`乐观锁冲突：${resource}#${id} 期望版本 ${expected}，当前 ${actual}（数据已被他人修改，请刷新后重试）`);
  }
}

/** 内存存储（mock）：与数据源 kind=mock 同级——无网络写请求、不含生产数据 */
export class MemoryCommandStore implements CommandStore {
  readonly outboxLog: DomainEvent[] = [];
  private tables = new Map<string, Map<string, Record<string, unknown>>>();
  /** 行版本（乐观锁）：key = `${resource}#${id}`；行存在即有版本（seed 行从 1 起），update 递增 */
  private versions = new Map<string, number>();
  private seq = 0;

  versionOf(resource: string, id: string): number {
    return this.versions.get(`${resource}#${id}`) ?? 1;
  }

  /** 版本 +1（commit 时调用；首更新 1→2） */
  bumpVersion(resource: string, id: string): number {
    const key = `${resource}#${id}`;
    const next = (this.versions.get(key) ?? 1) + 1;
    this.versions.set(key, next);
    return next;
  }

  constructor(seed?: Record<string, Record<string, unknown>[]>) {
    for (const [resource, rows] of Object.entries(seed ?? {})) {
      const table = new Map<string, Record<string, unknown>>();
      for (const row of rows) table.set(String(row.id), { ...row });
      this.tables.set(resource, table);
    }
  }

  table(resource: string): Map<string, Record<string, unknown>> {
    let table = this.tables.get(resource);
    if (!table) {
      table = new Map();
      this.tables.set(resource, table);
    }
    return table;
  }

  async load(resource: string, id: string): Promise<Record<string, unknown> | undefined> {
    const row = this.table(resource).get(id);
    // version 合并进行数据：beforeLoad 受控读可把它带进绑定（ifVersion: "$entity.version"）
    return row === undefined ? undefined : { ...row, version: this.versionOf(resource, id) };
  }

  async query(resource: string, filter: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    // 空过滤返回空集（与 PgliteCommandStore.query 同语义）：query({}) 匹配全表是
    // 「受控读 by 缺位 → 绑首行」事故的另一半（L154 引擎发现 #1），两端必须一致地空。
    if (Object.keys(filter).length === 0) return [];
    return [...this.table(resource).values()]
      .filter((row) => Object.entries(filter).every(([key, value]) => String(row[key]) === String(value)))
      .map((row) => ({ ...row, version: this.versionOf(resource, String(row.id)) }));
  }

  async outbox(events: DomainEvent[]): Promise<void> {
    this.outboxLog.push(...events);
  }

  /** 生成 id（内存实现用递增序；真实实现由数据库分配） */
  nextId(prefix = "row"): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }
}

/**
 * 内存版 `batchReader`（`MemoryCommandStore` 的配套读器）。
 *
 * 为什么放在内核而不是各测试脚本里各写一份：`batch` 命令的读取语义（`@latest`、
 * 空筛选、orderBy、limit 钳制）只要有两份实现，就会在「DSL 测试绿、服务端红」或反过来时
 * 花半天找原因。服务端那份是 SQL（`modu-server/src/logicService.ts` 的 batchReader），
 * 这份是同一套规则的数组实现——口径逐条对齐，注释里标了对应的服务端行为。
 *
 * 之前 DSL 测试夹具**没有**它：`replenish.scan` 这类 batch 命令在测试里直接
 * `BATCH_UNSUPPORTED`（shop 案例 G5），于是「重算」这条链路永远没有页面级用例。
 */
export function memoryBatchReader(store: MemoryCommandStore, tables?: Record<string, string>) {
  return async (query: {
    model: string;
    filter: Record<string, unknown>;
    orderBy?: string;
    limit?: number;
  }): Promise<Array<Record<string, unknown>>> => {
    /*
     * 模型 id → 真表名：batch.model 写的是**模型 id**（`inventory`），真表是 `inventories`。
     * 服务端靠 models.json 的 tableById 做这一步；内存侧由调用方把同一张映射传进来。
     * 没传就按 `modu_app.<id>` 退化——那对「模型 id 与表名同名」的 fixture 是对的，
     * 对 shop 这种单复数不同的项目则会读到一张空表（batch 静默 skip，什么都不写）。
     */
    const tableName = tables?.[query.model] ?? `modu_app.${query.model}`;
    const all = [...store.table(tableName).values()];
    // `@latest` = 该列的**全表**最大值（服务端先对每列独立求 max，再拼 where）。
    // 关键：不能「先过滤前一列、再对后一列求 max」——那样 max 会被前一列的条件缩小。
    const latest = new Map<string, unknown>();
    for (const [column, raw] of Object.entries(query.filter)) {
      if (raw !== "@latest") continue;
      const values = all.map((row) => row[column]).filter((value) => value !== null && value !== undefined);
      latest.set(column, values.length > 0 ? [...values].sort().at(-1) : null);
    }
    let rows = all;
    for (const [column, raw] of Object.entries(query.filter)) {
      const value = raw === "@latest" ? latest.get(column) : raw;
      rows =
        value === null || value === undefined
          ? rows.filter((row) => row[column] === null || row[column] === undefined)
          : rows.filter((row) => row[column] === value);
    }
    if (query.orderBy) {
      const key = query.orderBy;
      rows = [...rows].sort((a, b) => {
        const left = String(a[key]);
        const right = String(b[key]);
        return left < right ? -1 : left > right ? 1 : 0;
      });
    }
    // 与服务端同一个钳制区间（logicService.ts: `Math.min(Math.max(limit,1),20000)`）
    return rows.slice(0, Math.min(Math.max(query.limit ?? 5000, 1), 20000));
  };
}

/** 事务内写缓冲：commit 才落 store，rollback 丢弃（零网络、可回滚） */
export class MemoryUnitOfWork implements UnitOfWork {
  private readonly store: MemoryCommandStore;
  private applied = false;
  private ops: Array<{ kind: "insert" | "update" | "delete" | "deleteWhere" | "updateWhere"; resource: string; id?: string; values?: Record<string, unknown>; filter?: Record<string, unknown>; expectedVersion?: number }> = [];
  private events: DomainEvent[] = [];

  constructor(store: MemoryCommandStore) {
    this.store = store;
  }

  async begin(): Promise<void> {}

  async insert(resource: string, values: Record<string, unknown>): Promise<{ id: string }> {
    /*
     * id 在**调用时**生成（不是 commit 时）：`insert` 步骤的 `into` 要把它交给后续
     * `insertMany` 当子行外键（头 + 明细同一事务）。放在 commit 里生成，绑定时还拿不到。
     */
    const id = String(values.id ?? this.store.nextId(resource));
    this.ops.push({ kind: "insert", resource, id, values });
    return { id };
  }

  async update(resource: string, id: string, values: Record<string, unknown>, expectedVersion?: number): Promise<void> {
    this.ops.push({ kind: "update", resource, id, values, expectedVersion });
  }

  async delete(resource: string, id: string): Promise<void> {
    this.ops.push({ kind: "delete", resource, id });
  }

  async deleteWhere(resource: string, filter: Record<string, unknown>): Promise<void> {
    this.ops.push({ kind: "deleteWhere", resource, filter });
  }

  /** 按业务键更新；命中 0 行在 commit 时抛错（与 PGlite 实现同语义） */
  async updateWhere(resource: string, filter: Record<string, unknown>, values: Record<string, unknown>): Promise<number> {
    this.ops.push({ kind: "updateWhere", resource, filter, values });
    return 0;
  }

  async enqueue(events: DomainEvent[]): Promise<void> {
    this.events.push(...events);
  }

  /**
   * 发号（内存实现）：**直接改计数器表的数据**，不入 ops 缓冲。
   *
   * 与真实实现口径一致的两点：
   *   ① 计数器落在被判定的那张表里（`modu test` 也能断言 last_value 真的涨了）；
   *   ② 发出去的号即使命令随后失败也不退回（见 UnitOfWork 的说明）。
   *
   * 单进程内没有 await 间隔，天然原子；真实并发由数据库行锁裁决（store.ts）。
   */
  async allocateSequence(request: SequenceRequest): Promise<number> {
    const table = this.store.table(request.resource);
    const key = String(request.key);
    const existing = [...table.entries()].find(([, row]) => String(row[request.keyColumn]) === key);
    if (existing) {
      const [id, row] = existing;
      const current = Number(row[request.valueColumn] ?? 0);
      const next = (Number.isFinite(current) ? Math.trunc(current) : 0) + 1;
      table.set(id, { ...row, [request.valueColumn]: next });
      return next;
    }
    const seq = Number.isFinite(request.start) ? Math.max(1, Math.trunc(request.start)) : 1;
    const id = this.store.nextId(request.resource);
    table.set(id, { id, [request.keyColumn]: key, [request.valueColumn]: seq });
    return seq;
  }

  async commit(): Promise<void> {
    if (this.applied) throw new Error("事务已结束（一次命令一个事务）");
    this.applied = true;
    for (const op of this.ops) {
      const table = this.store.table(op.resource);
      if (op.kind === "insert") {
        const id = String(op.id ?? op.values?.id ?? this.store.nextId(op.resource));
        table.set(id, { id, ...(op.values ?? {}) });
      } else if (op.kind === "update") {
        const current = table.get(String(op.id));
        if (!current) throw new Error(`更新目标不存在：${op.resource}#${op.id}`);
        // CAS 在 commit 时判定（读 + 写同一快照，与 server 的 `where version = $n` 同语义）
        if (op.expectedVersion !== undefined) {
          const actual = this.store.versionOf(op.resource, String(op.id));
          if (actual !== op.expectedVersion) {
            throw new VersionConflictError(op.resource, String(op.id), op.expectedVersion, actual);
          }
        }
        this.store.bumpVersion(op.resource, String(op.id));
        table.set(String(op.id), { ...current, ...(op.values ?? {}) });
      } else if (op.kind === "deleteWhere") {
        for (const [id, row] of [...table.entries()]) {
          const match = Object.entries(op.filter ?? {}).every(([key, value]) => row[key] === value);
          if (match) table.delete(id);
        }
      } else if (op.kind === "updateWhere") {
        const entries = Object.entries(op.filter ?? {});
        if (entries.length === 0) throw new Error(`按业务键更新需要至少一个条件：${op.resource}`);
        const hits = [...table.entries()].filter(([, row]) => entries.every(([key, value]) => row[key] === value));
        if (hits.length === 0) {
          throw {
            code: "STEP_UPDATE_NO_MATCH",
            message: `${op.resource} 按 ${entries.map(([key, value]) => `${key}=${String(value)}`).join(" 且 ")} 没有命中任何行`,
          };
        }
        for (const [id, row] of hits) {
          this.store.bumpVersion(op.resource, id);
          table.set(id, { ...row, ...(op.values ?? {}) });
        }
      } else {
        table.delete(String(op.id));
      }
    }
    if (this.events.length > 0) await this.store.outbox(this.events);
  }

  async rollback(): Promise<void> {
    this.applied = true; // 丢弃缓冲
  }
}

// ---------------------------------------------------------------- 执行器

/** 权限判定出口：`true` 放行；`false` 通用拒绝；对象 = 带具体错误码的拒绝 */
export type CommandPermissionVerdict = true | false | { code: string; message: string };

export interface CommandExecutorDeps {
  /** 命令/规则/集成定义（resolveLogic 的 resolved 结果） */
  commands: CommandSpec[];
  rules: RuleSpec[];
  integrations: IntegrationSpec[];
  /** 状态机定义（machines.json；`transition` 声明的权威校验依据） */
  machines?: StateMachineSpec[];
  /**
   * 本执行器可用的项目插件表（多应用隔离的正解：每个应用一份，按应用目录加载）。
   * 缺省回落到进程级注册表（`registerLogicPlugin`，测试/无项目宿主用）——
   * 生产多应用宿主必须显式传，否则 A 应用的命令能解析到 B 应用的插件。
   */
  plugins?: ReadonlyMap<string, SlotHandler>;
  /**
   * afterCommit 插槽的受控项目库句柄工厂（M7，可编程边界 P2 受控形态）。
   * 宿主（logicService）按 phase 决定：post 且有项目库 → 给护栏句柄（modu_app.*
   * 白名单/单语句）；其它 phase 返回 undefined → 插件 ctx.db 为 undefined（fail-closed）。
   * 缺省（测试/无项目宿主）不提供——ctx.db 恒 undefined。
   */
  pluginDb?: (phase: "pre" | "inTx" | "post") => PluginProjectDb | undefined;
  /** 受控读 + 事务落库口 */
  store: CommandStore;
  /** 每次执行一个新事务 */
  uowFactory: () => UnitOfWork;
  /**
   * 本执行器专用的集成执行器（多应用隔离的正解：每个应用一个执行器实例）。
   * 缺省回落到进程级默认（`setIntegrationRunner`）——单应用宿主仍然照旧。
   */
  integrationRunner?: IntegrationRunner | null;
  /**
   * 打印渲染器（服务端注入；浏览器 mock 执行器不提供）。
   * 缺省时 print 步骤快速失败——绝不在没有渲染服务的情况下假装打出文件。
   */
  print?: import("./types.ts").PrintRunner;
  /**
   * 命令级权限判定（casbin 在服务端；缺省视为放行——浏览器 mock 执行器的口径）。
   * 返回 `false` = 一般「权限不足」；返回 `{ code, message }` = 判定方给出的**具体**拒绝理由
   * （AGENTS.md v2.11 ④ 的 `COMMAND_PERMISSION_REQUIRED` 走这条：漏配权限码与无权执行
   * 是两种修法，折叠成一个码就把「这条命令没配权限」的故障藏进了通用 403 里）。
   */
  checkPermission?: (
    command: CommandSpec,
    input: Record<string, unknown>,
    actor: string,
  ) => Promise<CommandPermissionVerdict> | CommandPermissionVerdict;
  /** 审计（§3.4.9：actor/命令/入参摘要/各插槽耗时；缺省只记内存） */
  audit?: (entry: CommandAuditEntry) => void | Promise<void>;
  /** 批量读取器（batch 命令用；服务端注入项目库查询实现） */
  batchReader?: (query: { model: string; filter: Record<string, unknown>; orderBy?: string; limit?: number }) => Promise<Array<Record<string, unknown>>>;
  /**
   * 幂等台账的持久化后端（可选；L154 引擎发现 #6）：进程内 `idemIndex` 在配置热重建 /
   * 重启后清空，同 ticket 会再次执行（lab-compliance 真机实测两次建号）。给了后端就
   * 「内存查不到 → 台账查」，命中按重放返回首次结果；成功后双写。写失败不阻塞业务
   * （业务事务已提交，台账只是重放优化——最坏情况退化为旧行为）。并发同键守卫仍是
   * 进程内 pendingIdemKeys；跨实例的在途互斥归部署形态（多实例共享卷 + 文件锁已由
   * instance-lock 覆盖调度，命令幂等的跨实例互斥同界）。
   */
  idempotencyStore?: {
    get(key: string): Promise<CommandResult | undefined>;
    set(key: string, result: CommandResult): Promise<void>;
  };
  /**
   * 上一份历史读取器（batch.prev 用；服务端注入项目库查询实现）。
   *
   * 语义：对这批行里出现过的每个 `matchBy` 键，取**严格早于 before 的最近一行**；
   * 该键在更早的日期没有行 → 不返回它（命令端按「无历史」给 `{}`，绝不补造）。
   * **一次调用返回全部键的历史行**（防逐行 N+1 查询）。
   */
  batchPrevReader?: (query: { model: string; matchBy: string; dateColumn: string; before: unknown; limit?: number }) => Promise<Array<Record<string, unknown>>>;
  /** 时钟（ms），可注入使求值可复现 */
  now?: () => number;
  /** id 生成器 */
  idFactory?: () => string;
  /** 项目表达式函数集（.modu/logic/functions.json）；省略 = 只认内置函数 */
  functions?: MbelFunctions | null;
}

/** `$today` 的本地日期串（服务器时区；测试/回放可用 options.today 覆盖） */
function localDateString(ms: number): string {
  const date = new Date(ms);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface CommandInvokeOptions {
  actor?: string;
  /**
   * 操作者的主组织（`$org` 的来源）。
   *
   * 由宿主从 IAM 解析后传入，**不接受请求体自报**——否则「组织」又变回一个用户自己填的字段，
   * `own_org` 数据范围就跟没做一样。缺省时 `$org` 解析为 undefined：引用了它的写步骤会以
   * `STEP_REF_DANGLING` 失败（宁可不写，也不写一个假组织）。
   */
  orgId?: string;
  source?: CommandSource;
  /**
   * 跨系统串联 id（`x-modu-trace`）。缺省时执行器生成一个，保证每条审计都有 traceId——
   * 「有时有、有时没有」的字段没法用来对账。
   */
  traceId?: string;
  /** 项目参数（§3.6：阈值/税率…落参数表；宿主按 scope 解析后传入） */
  params?: ParamBag;
  /** 历史重放（server-runtime.md §8）：全管道照跑但强制回滚，审计 status="dryrun"，零持久化、零外部写 */
  dryRun?: boolean;
  /** `$today` 的测试/回放覆盖（YYYY-MM-DD）；缺省取执行器本地日期，HTTP 请求体不接受它 */
  today?: string;
  /**
   * 调用方自带的幂等键（HTTP `Idempotency-Key`）。
   *
   * 语义：**只在命令声明了 `idempotentBy` 时生效**——没有幂等声明的命令不接受外部键，
   * 否则「谁都能给一个键，让别人的写被去重成自己的结果」。
   * 键值参与缓存键的计算（与 input 派生的键同一张索引），作用域仍是「本命令 + 这个键」。
   */
  idempotencyKey?: string;
}

export interface CommandExecutor {
  invoke(name: string, input: Record<string, unknown>, options?: CommandInvokeOptions): Promise<CommandResult>;
  /** 已注册的命令 id（页面/调试用） */
  commands(): string[];
  /** 执行历史（回放证据；幂等键命中时返回首次结果） */
  runs(): CommandAuditEntry[];
}

const SLEEP = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));

export function createCommandExecutor(deps: CommandExecutorDeps): CommandExecutor {
  const commandById = new Map(deps.commands.map((command) => [command.id, command]));
  const ruleById = new Map(deps.rules.map((rule) => [rule.id, rule]));
  const integrationById = new Map(deps.integrations.map((integration) => [integration.id, integration]));
  const machineById = new Map((deps.machines ?? []).map((machine) => [machine.id, machine]));
  const functions = deps.functions ?? null;
  const now = deps.now ?? (() => Date.now());
  /**
   * 执行器级集成执行器：deps 给了就用它（多应用隔离），否则回落到进程级默认。
   * 注意必须**每次取全局**而不是启动时快照——单应用宿主常常先建执行器再 setIntegrationRunner。
   */
  const runner = (): IntegrationRunner | null => deps.integrationRunner ?? globalIntegrationRunner;
  const idFactory = deps.idFactory
    ?? (() => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `run-${now()}-${Math.random()}`));
  /** 幂等索引（执行器级）：同幂等键返回首次结果（断言 11j：重放零新请求） */
  const idemIndex = new Map<string, CommandResult>();
  /** 执行中的幂等键占位：并发同键请求等待首请求终态后按重放语义返回（模型检查发现的 check-then-set 洞的执行器侧守卫；生产另有数据库唯一约束兜底，§3.4.9） */
  const pendingIdemKeys = new Map<string, Promise<void>>();
  const runs: CommandAuditEntry[] = [];
  const recordAudit = async (entry: CommandAuditEntry): Promise<void> => {
    runs.push(entry);
    await deps.audit?.(entry);
  };

  const executor: CommandExecutor = {
    commands: () => [...commandById.keys()].sort(),
    runs: () => [...runs],

    async invoke(name, input, invokeOptions = {}): Promise<CommandResult> {
      const startedAt = now();
      const actor = invokeOptions.actor ?? "anonymous";
      const source: CommandSource = invokeOptions.source ?? "api";
      const slotTimings: Record<string, number[]> = {};
      const runId = idFactory();
      /** 每条审计都带 traceId：外部传入优先，否则生成（审计没有 traceId 就无法跨命令/跨应用对账） */
      const traceId = invokeOptions.traceId && invokeOptions.traceId.trim() !== "" ? invokeOptions.traceId.trim() : idFactory();
      /** ctx.calls 引用的同一数组（fail 审计在 ctx 建立前也要读到已发生的调用） */
      const recordedCalls: IntegrationCallLog[] = [];

      const fail = async (error: BizError, status: CommandAuditEntry["status"] = "failed"): Promise<CommandResult> => {
        await recordAudit({
          runId,
          traceId,
          command: name,
          actor,
          source,
          at: new Date(now()).toISOString(),
          status,
          inputSummary: summarize(input),
          slotTimings,
          calls: recordedCalls,
          error,
        });
        return { ok: false, runId, error, durationMs: now() - startedAt };
      };

      const command = commandById.get(name);
      if (!command) {
        // 未注册命令：零副作用快速失败（§1.4 断言 11）
        return fail({ code: "COMMAND_NOT_FOUND", message: `未注册的命令：${name}` });
      }

      // 权限先于任何读写（§3.4.9）
      if (deps.checkPermission) {
        const verdict = await deps.checkPermission(command, input, actor);
        if (verdict !== true) {
          const denied =
            verdict === false
              ? { code: "PERMISSION_DENIED", message: `权限不足：${command.permission ?? command.id}` }
              : { code: verdict.code, message: verdict.message };
          return fail(denied, "rejected");
        }
      }

      // 幂等（机制焊死）：命中 → 返回首次结果，不重跑插槽、不重发集成调用。
      // dryRun（历史重放）零副作用——不查幂等索引、不占键、不写 idemIndex。
      const dryRun = invokeOptions.dryRun === true;
      /**
       * 空 `idempotentBy` = 没有可去重的业务键（校验器只对 batch 命令放行，见
       * validate.ts「batch 命令每次按数据日重跑」）。这种命令**不能进幂等索引**：
       * 否则键退化成常量 `命令名::{}`，同进程内第二次运行直接回放首次结果——
       * 日调度第二天跑的还是上一数据日的结果、而且什么都没写，页面永远停在第一天。
       */
      const idempotent = command.idempotentBy.length > 0;
      const idemValues: Record<string, unknown> = {};
      let idemKeyMissing: string | undefined;
      for (const key of command.idempotentBy) {
        const value = readRef(`$input.${key}`, { input });
        idemValues[key] = value;
        // 幂等键引用缺位（approval G8）：静默共享 undefined 缓存键会让「不同的单返回第一次结果」——
        // 宁可拒绝执行让人修正 input，也不做错误的去重。
        if (idempotent && value === undefined && idemKeyMissing === undefined) idemKeyMissing = key;
      }
      if (idempotent && idemKeyMissing !== undefined && !invokeOptions.idempotencyKey) {
        return {
          ok: false,
          runId,
          durationMs: 0,
          error: {
            code: "IDEMPOTENT_KEY_UNDEFINED",
            message: `幂等键 input.${idemKeyMissing} 缺位（undefined）：idempotentBy 引用了 input 里不存在的键，所有调用会共享同一个空缓存键`,
          },
        };
      }
      const externalIdemKey =
        idempotent && typeof invokeOptions.idempotencyKey === "string" && invokeOptions.idempotencyKey.trim() !== ""
          ? invokeOptions.idempotencyKey.trim()
          : undefined;
      const idemKey = idempotent
        ? externalIdemKey
          ? `${name}::external::${externalIdemKey}`
          : `${name}::${JSON.stringify(idemValues)}`
        : "";
      const lookupIdem = async (): Promise<CommandResult | undefined> => {
        const inMemory = idemIndex.get(idemKey);
        if (inMemory) return inMemory;
        if (!deps.idempotencyStore) return undefined;
        try {
          return await deps.idempotencyStore.get(idemKey);
        } catch {
          return undefined; // 台账读失败 = 当作没命中（fail-open 到执行；业务侧由唯一约束兜底）
        }
      };
      const previous = dryRun || !idempotent ? undefined : await lookupIdem();
      if (previous) {
        await recordAudit({
          runId,
          traceId,
          command: name,
          actor,
          source,
          at: new Date(now()).toISOString(),
          status: "replay",
          inputSummary: summarize(input),
          slotTimings: {},
          calls: [],
        });
        return { ...previous, replay: true, durationMs: now() - startedAt };
      }

      // 并发同键守卫：首个请求在执行期间占住幂等键；并发第二请求等它到终态——
      // 成功则按重放返回首次结果（与数据库唯一约束的对外语义一致），失败则按重试继续。
      // 没有这道守卫，两个并发同键请求会同时穿过上面的索引检查、双双落库（穷举模型
      // 场景 2 演示的洞）。
      while (!dryRun && idempotent && pendingIdemKeys.has(idemKey)) {
        await pendingIdemKeys.get(idemKey);
        const nowPrevious = idemIndex.get(idemKey);
        if (nowPrevious) {
          await recordAudit({
            runId,
            traceId,
            command: name,
            actor,
            source,
            at: new Date(now()).toISOString(),
            status: "replay",
            inputSummary: summarize(input),
            slotTimings: {},
            calls: [],
          });
          return { ...nowPrevious, replay: true, durationMs: now() - startedAt };
        }
      }
      let resolvePending: () => void = () => {};
      const pendingPromise = new Promise<void>((resolve) => {
        resolvePending = resolve;
      });
      if (!dryRun && idempotent) pendingIdemKeys.set(idemKey, pendingPromise);
      try {
      const ctx: PipelineCtx = {
        input,
        params: { ...(invokeOptions.params ?? {}) },
        derived: {},
        patches: [],
        events: [],
        calls: recordedCalls,
      };
      /**
       * 步骤绑定（into 累积；MBEL env 与 $引用 共用这一个环境）。
       *
       * `actor` / `org` 在这里**由执行器盖章**：操作者来自认证后的 actor，组织来自宿主传入的
       * orgId。二者都不从 input 里取——这是「属主/组织不可伪造」的唯一支点（见 STEP_REF_ROOTS）。
       */
      const bindings: Record<string, unknown> = {
        input,
        params: ctx.params,
        derived: ctx.derived,
        actor: { id: actor, ...(invokeOptions.orgId ? { orgId: invokeOptions.orgId } : {}) },
        today: invokeOptions.today ?? localDateString(now()),
        ...(invokeOptions.orgId ? { org: { id: invokeOptions.orgId } } : {}),
      };
      /** 当前作用域：批量时逐行切换，普通命令恒等于 bindings */
      let scope: Record<string, unknown> = bindings;
      const env = (): Record<string, unknown> => ({ ...scope });
      let callSteps = 0;
      const chainStartedAt = now();

      /** 同一命令内同参集成调用只发一次（§3.4.10 决策四） */
      const callCache = new Map<string, unknown>();

      // ---- 步骤辅助（invoke 作用域：需要访问 ctx / bindings / 预算状态）----

      function resolveWith(withMap?: Record<string, StepRef>): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const [key, ref] of Object.entries(withMap ?? {})) out[key] = readRef(ref, scope);
        return out;
      }

      /** into 落位：`derived.amount` 写进 ctx.derived；裸名进 bindings；`decision` 特判 */
      function applyInto(value: unknown, into?: string): void {
        if (!into) return;
        const [root, ...rest] = into.split(".");
        if (root === "derived") {
          if (rest.length === 0 && value !== null && typeof value === "object") {
            Object.assign(ctx.derived, value as Record<string, unknown>);
          } else if (rest.length > 0) {
            assignPath(ctx.derived, rest.join("."), value);
          } else {
            scope.derived = value;
          }
          return;
        }
        if (root === "decision") {
          if (typeof value === "string") applyDecision(ctx, value);
          else if (isDecisionLike(value)) ctx.decision = value;
          scope.decision = ctx.decision;
          return;
        }
        if (root === "entity") {
          ctx.entity = value as Record<string, unknown> | undefined;
          scope.entity = value;
          return;
        }
        /*
         * batch 的「回写当行」：`into: "item.xxx"` 必须写回**当前行对象**，
         * 否则 `$item.xxx` 读到的还是原值（batch 的 step 看起来算了，persist 却写旧值）。
         */
        if (root === "item") {
          // `into: "item"`（整值绑定，常见于 enrich 的集成结果）与 `into: "item.x"`（batch 回写当行）都要支持
          if (rest.length === 0) {
            scope.item = value;
            return;
          }
          const current = scope.item;
          if (current && typeof current === "object") {
            assignPath(current as Record<string, unknown>, rest.join("."), value);
          }
          return;
        }
        if (root === "input" || root === "params") {
          scope[root] = value;
          return;
        }
        scope[into] = value;
      }

      function applySlotPatch(patch: { derived?: Record<string, unknown>; decision?: PipelineCtx["decision"]; events?: DomainEvent[] } | undefined): void {
        if (!patch) return;
        if (patch.derived) Object.assign(ctx.derived, patch.derived);
        if (patch.decision) {
          ctx.decision = patch.decision;
          /*
           * `$decision` 在 persist 里由 scope 解析（readRef），不是从 ctx 取。
           * 规则/expr 的 `into:"decision"` 走 applyInto 时会同步；插件 patch 之前只写 ctx，
           * 于是「插件判定拒绝能生效、插件判定的值却进不了落库」——静默缺一半。
           */
          scope.decision = ctx.decision;
        }
        if (patch.events) ctx.events.push(...patch.events);
      }

      /** G6：可选 persist 值 `{ $input, default }`；缺位用 default，悬空仍报错 */
      function readPersistValue(ref: unknown, source: Record<string, unknown>): unknown {
        if (typeof ref === "string") return ref.startsWith("$") ? readRef(ref, source) : ref;
        if (ref !== null && typeof ref === "object" && !Array.isArray(ref)) {
          const item = ref as { $input?: unknown; $ref?: unknown; default?: unknown };
          const path = typeof item.$input === "string" ? `$input.${item.$input}` : typeof item.$ref === "string" ? item.$ref : undefined;
          if (path) {
            const value = readRef(path, source);
            return value === undefined && "default" in item ? item.default : value;
          }
        }
        return ref;
      }

      function readRecordValues(
        refs: Record<string, unknown>,
        source: Record<string, unknown>,
      ): { record: Record<string, unknown>; error?: string } {
        const record: Record<string, unknown> = {};
        for (const [key, ref] of Object.entries(refs)) {
          const value = readPersistValue(ref, source);
          if (value === undefined) return { record: {}, error: `$引用解析为 undefined：${key} = ${String(ref)}` };
          record[key] = value;
        }
        return { record };
      }

      function mapResponse(integration: IntegrationSpec, response: unknown): unknown {
        if (!integration.response) return response;
        const out: Record<string, unknown> = {};
        for (const [key, path] of Object.entries(integration.response)) {
          out[key] = jsonPath(response, path);
        }
        return out;
      }

      /**
       * 插槽定义可能整体缺省（例如只声明 `batch` 的命令）：按空对象处理，
       * 不要因为 `command.slots` 是 undefined 就抛 "Cannot read properties of undefined"。
       */
      const slotSpec = (command.slots ?? {}) as CommandSlots;
      /** print 步骤的产物（回带给调用方；见 afterCommit 收尾） */
      const printedOutputs: Array<Record<string, unknown>> = [];

      const runSlot = async (slotName: string, io: "read" | "none" | "all"): Promise<BizError | undefined> => {
        // onReject 是 persist 步骤列表，不是插槽步骤——只由 runOnReject 消费
        if (slotName === "onReject") return undefined;
        const raw = slotSpec[slotName as keyof CommandSlots] as SlotStep[] | MbelExpr | undefined;
        if (!raw) return undefined;
        const timings: number[] = [];
        try {
          if (typeof raw === "string") {
            // decide 字符串简写：表达式结论 → decision（§3.4.4 示例形态）
            const slotStart = now();
            let value: unknown;
            try {
              value = evalMbelSync(raw, env(), functions);
            } finally {
              timings.push(now() - slotStart);
            }
            applyDecision(ctx, String(value));
            bindings.decision = ctx.decision; // persist 的 $decision 由此解析
            return undefined;
          }
          for (const [index, step] of raw.entries()) {
            const at = `${slotName}[${index}]`;
            const stepStart = now();
            const error = await runStep(step, at, io);
            timings.push(now() - stepStart);
            if (error) return error;
          }
        } finally {
          if (timings.length > 0) slotTimings[slotName] = [...(slotTimings[slotName] ?? []), ...timings];
        }
        return undefined;
      };

      const runStep = async (step: SlotStep, at: string, io: "read" | "none" | "all"): Promise<BizError | undefined> => {
        if (typeof step.when === "string" && evalMbelSync(step.when, env(), functions) !== true) {
          return undefined; // 只跳过，不分支（§3.4.10 决策三）
        }
        const bizError = (code: string, message: string): BizError => ({ code, message, at });

        if ("rule" in step) {
          const rule = ruleById.get(step.rule);
          if (!rule) return bizError("RULE_MISSING", `引用的规则不存在：${step.rule}`);
          const ruleEnv = { ...env(), ...resolveWith(step.with) };
          try {
            if (rule.kind === "compute") applyInto(evaluateCompute(rule, ruleEnv, functions), step.into);
            else applyInto(evaluateJudge(rule, ruleEnv, functions).conclusion, step.into);
          } catch (error) {
            return exprError(error, at);
          }
          return undefined;
        }

        if ("expr" in step) {
          try {
            applyInto(evalMbelSync(step.expr, env(), functions), step.into);
          } catch (error) {
            return exprError(error, at);
          }
          return undefined;
        }

        if ("formatDate" in step) {
          const raw = readRef(step.formatDate.from, scope);
          const formatted = formatDateValue({ from: raw, pattern: step.formatDate.pattern, tz: step.formatDate.tz });
          if (formatted === undefined) {
            return bizError("DATE_FORMAT_INVALID", `formatDate 无法格式化：${String(raw)}（from=${step.formatDate.from}）`);
          }
          applyInto(formatted, step.into);
          return undefined;
        }

        if ("plugin" in step) {
          /*
           * 给了应用表（deps.plugins）就**只查这张表**：显式空 Map = 本应用没有插件，
           * 不允许回落到进程级注册表——否则多应用隔离形同虚设（A 的插件会被 B 解析到）。
           * 没给才回落进程级注册表（测试/无项目宿主）。
           */
          const handler = deps.plugins ? deps.plugins.get(step.plugin) : pluginRegistry.get(step.plugin);
          if (!handler) return bizError("PLUGIN_NOT_FOUND", `插件未注册：${step.plugin}`);
          // 沙箱（§3.4.3 / 断言 11a）：只给只读数据 + 受控 call；derived 给浅拷贝，patch 回填
          const pluginCtx: SlotHandlerCtx = {
            input,
            ...(ctx.entity ? { entity: { ...ctx.entity } } : {}),
            params: { ...ctx.params },
            derived: { ...ctx.derived },
            ...(ctx.decision ? { decision: { ...ctx.decision } } : {}),
            // 受控项目库只在 afterCommit（io="all"）注入：事务外自动提交，失败不回滚；
            // 事务内插槽 fail-closed（undefined）——插件写库不参与命令事务（M7 护栏）
            ...(deps.pluginDb ? { db: deps.pluginDb(io === "all" ? "post" : "pre") } : {}),
            // with 是这一步的显式入参；不摊进 ctx 顶层（避免与 input/derived 撞名）
            args: resolveWith(step.with),
            call: async (integrationId: string, args: Record<string, unknown>) => {
              const outcome = await executeCall(integrationId, args, io, at);
              if ("error" in outcome) throw outcome.error;
              return outcome.value;
            },
          };
          let result: SlotResult;
          try {
            result = await handler(pluginCtx);
          } catch (error) {
            if (isBiz(error)) return error;
            /*
             * 响应/审计只留人话 message；**排障要的栈进进程日志**（runId + 槽位），
             * 否则 PLUGIN_FAILED 只剩一句「外部系统挂了」，夜里无从下手。
             */
            if (error instanceof Error) {
              console.warn(`[modu] 插件 ${step.plugin} 执行失败（run ${runId}，${at}）：${error.message}\n${error.stack ?? ""}`);
            }
            return bizError("PLUGIN_FAILED", error instanceof Error ? error.message : String(error));
          }
          if (result?.errors?.length) return result.errors[0]!;
          applySlotPatch(result?.patch);
          return undefined;
        }

        if ("print" in step) {
          /*
           * 打印只允许 afterCommit（io === "all"）：要调渲染服务、要写附件，
           * 都是外部副作用；在事务内做会在回滚时留下孤儿文件。
           */
          if (io !== "all") {
            return bizError("PRINT_EFFECT_MISMATCH", `print 步骤只能出现在 afterCommit（现在在 ${at}）`);
          }
          if (!deps.print) {
            return bizError("PRINT_UNAVAILABLE", "打印渲染未配置：设置 MODU_PRINT_URL 指向渲染服务");
          }
          const values = readRecordValues((step.print.data ?? {}) as Record<string, unknown>, bindings);
          if (values.error) return { code: "STEP_REF_DANGLING", message: values.error, at };
          let printed: unknown;
          try {
            printed = await deps.print({ template: step.print.template, data: values.record, command: name, at, actor });
          } catch (error) {
            return bizError("PRINT_FAILED", error instanceof Error ? error.message : String(error));
          }
          if (step.into) applyInto(printed, step.into);
          printedOutputs.push({ template: step.print.template, ...(printed as Record<string, unknown>) });
          return undefined;
        }

        if ("call" in step) {
          const outcome = await executeCall(step.call, resolveWith(step.with), io, at);
          if ("error" in outcome) {
            if (step.onError === "continue") {
              applyInto(step.default, step.into);
              return undefined;
            }
            return outcome.error;
          }
          applyInto(outcome.value, step.into);
          return undefined;
        }

        if ("from" in step) {
          // 受控读（存储读，非网络）：validate 的跨行约束 / beforeLoad 的实体定位
          if (typeof step.by !== "string" && step.by !== undefined) {
            /*
             * by 对象里的 $引用解析为 undefined = 调用方给的定位键缺位（L154 引擎发现 #1）。
             * 绝不能把 error 静默吞掉继续走空过滤——内存库 query({}) 会匹配全表绑首行，
             * 「缺键」就变成「随机绑到任意一行」，闸门据此放行/拒绝全看运气。fail-closed（runSlot 契约：错误以返回值交出，不 throw——进审计的 DECISION/STEP 错误链路才完整）。
             */
            const byError = readRecordValues(step.by, bindings).error;
            if (byError) return bizError("STEP_REF_DANGLING", `受控读 by 缺位：${byError}`);
          }
          const by = typeof step.by === "string" ? readRef(step.by, bindings) : readRecordValues(step.by, bindings).record;
          /*
           * many: true = 多行读（绑全部命中行，数组）。打印单据要循环渲染明细
           * （print 步骤的 data 需要数组绑定给模板 {{#each}}）、跨行比对要拿到整组行。
           * entity 永远是单行（状态机流转与乐观锁 CAS 按单行语义走），many+entity 在校验期就拒。
           */
          if (step.many) {
            if (step.into === "entity") {
              return bizError("STEP_MANY_ENTITY", `many 读不允许绑 entity（entity 必须是单行，换一个 into 名）`);
            }
            const rows =
              by && typeof by === "object"
                ? ((await deps.store.query?.(step.from, by as Record<string, unknown>)) ?? [])
                : [];
            if (step.into) bindings[step.into] = rows;
            return undefined;
          }
          let row: Record<string, unknown> | undefined;
          if (typeof by === "string" || typeof by === "number") {
            row = await deps.store.load(step.from, String(by));
          } else if (by && typeof by === "object") {
            row = (await deps.store.query?.(step.from, by as Record<string, unknown>))?.[0];
          }
          if (step.into === "entity") {
            ctx.entity = row;
            bindings.entity = row;
          } else if (step.into) {
            bindings[step.into] = row;
          }
          return undefined;
        }

        return bizError("SLOT_UNSUPPORTED_SHAPE", `插槽步骤形态不认识：${JSON.stringify(Object.keys(step))}`);
      };

      /** 受控外部调用（§3.4.10）：预算 + 缓存 + 快照 + effect 门禁 + 事务内拒绝 */
      const executeCall = async (
        integrationId: string,
        args: Record<string, unknown>,
        io: "read" | "none" | "all",
        at: string,
      ): Promise<{ value: unknown } | { error: BizError }> => {
        const bizError = (code: string, message: string): { error: BizError } => ({ error: { code, message, at } });
        if (io === "none") {
          // 事务内零网络（§3.4.1 边界规则 1；compute 无 I/O）——在发起任何请求之前拒绝
          return bizError("CALL_IN_TRANSACTION", `集成调用出现在事务区间内（${at}）：外部调用无法随事务回滚`);
        }
        const integration = integrationById.get(integrationId);
        if (!integration) return bizError("INTEGRATION_MISSING", `未定义的集成：${integrationId}`);
        if (io === "read" && integration.effect === "write") {
          return bizError("CALL_EFFECT_MISMATCH", `effect:"write" 的集成只能在 afterCommit 调用（${at}）`);
        }
        callSteps += 1;
        if (callSteps > CALL_BUDGET.maxCallSteps) {
          return bizError("CALL_BUDGET_EXCEEDED", `外部调用 ${callSteps} 步，超过预算 ${CALL_BUDGET.maxCallSteps}`);
        }
        if (now() - chainStartedAt > CALL_BUDGET.chainTotalMs) {
          return bizError("CHAIN_BUDGET_EXCEEDED", `外部调用链总耗时超过 ${CALL_BUDGET.chainTotalMs}ms`);
        }
        const cacheKey = `${integrationId}::${JSON.stringify(args, Object.keys(args).sort())}`;
        if (callCache.has(cacheKey)) return { value: callCache.get(cacheKey) };
        const activeRunner = runner();
        if (!activeRunner) {
          // 未注入执行器 = 零网络快速失败（浏览器端服务端落地前不开通外部 I/O）
          return bizError("INTEGRATION_RUNNER_MISSING", "集成执行器未接入（外部 I/O 在服务端落地后开通）");
        }
        const timeoutMs = Math.min(integration.timeoutMs ?? CALL_BUDGET.callTimeoutMs, CALL_BUDGET.callTimeoutMs);
        const callStart = now();
        let outcome = await activeRunner(integration, args, timeoutMs);
        let retries = 0;
        while (!outcome.ok && integration.retry && retries < integration.retry.times) {
          retries += 1;
          await SLEEP(integration.retry.backoffMs);
          outcome = await activeRunner(integration, args, timeoutMs);
        }
        const durationMs = now() - callStart;
        ctx.calls.push({
          id: idFactory(),
          commandRunId: runId,
          integrationId,
          args,
          status: outcome.status,
          durationMs,
          response: outcome.response,
          at: new Date(now()).toISOString(),
        });
        if (!outcome.ok) {
          return bizError(
            outcome.status === "timeout" ? "CALL_TIMEOUT" : "CALL_FAILED",
            `集成 ${integrationId} 调用失败（${outcome.status}，${durationMs}ms）`,
          );
        }
        const mapped = mapResponse(integration, outcome.response);
        callCache.set(cacheKey, mapped);
        return { value: mapped };
      };

      /**
       * 声明式写库步骤的统一执行（persist 与 onReject 共用同一份语义，避免两套实现漂移）。
       * 抛出的 BizError 由调用方决定是回滚主事务还是只记审计。
       */
      const applyPersistSteps = async (
        steps: readonly PersistStep[],
        target: UnitOfWork,
        label: string,
        collect: boolean,
      ): Promise<void> => {
        for (const [index, step] of steps.entries()) {
          const at = `${label}[${index}]`;
          // 用 `scope` 而不是 `bindings`：batch 期间 scope 额外含 `item`（$item.id 才能解析）
          const resolveValue = (ref: unknown): unknown => readPersistValue(ref, scope);
          if (step.kind === "numbering") {
            /*
             * 纯计算步骤：把模板解析成「位数 / 重置周期 / 示例号」，不写库、不发号。
             *
             * 存在的理由是配置类命令必须把**推导结果落表**：列表要显示「按日重置」，
             * 导出要带示例号。让页面自己算一遍就会有两份实现，改模板后可能出现
             * 「表里写着按日、实际按年发号」。这里与 sequence 共用同一个解析器。
             */
            const parsed = parseNumberFormat(resolveValue(step.format));
            if (!parsed.ok) {
              throw { code: "NUMBERING_FORMAT_INVALID", message: parsed.error, at };
            }
            // 缺省业务日期 = 执行器视角的「今天」(`$today`)，不是 new Date()：
            // 测试/回放注入的 clock 与 options.today 必须能决定示例号，否则跨月就换一张答案。
            const sampleAt = parseBusinessDate(step.at === undefined ? bindings.today : resolveValue(step.at));
            if (sampleAt === undefined) {
              throw { code: "NUMBERING_DATE_INVALID", message: "numbering.at 无法解析为日期", at };
            }
            applyInto(
              {
                digits: parsed.format.digits,
                period: parsed.format.period,
                sample: renderNumber(parsed.format, sampleAt, 1),
              },
              step.into,
            );
            continue;
          }
          if (step.kind === "sequence") {
            /*
             * 发号：模板 → 周期键 → 原子取号 → 格式化 → 写回绑定。
             *
             * 五步全在这里，因为任何一步挪到配置层都会出问题：
             *   - 模板解析放配置层 → 日期 token 无 MBEL 算子可用（内核没有字符串格式化）；
             *   - 周期键放配置层 → 需要「今天」的格式化结果，同样无算子；
             *   - 取号放配置层 → 变成读-算-写三段，并发必撞号（见 UnitOfWork.allocateSequence）。
             */
            if (typeof target.allocateSequence !== "function") {
              throw { code: "SEQUENCE_UNSUPPORTED", message: "事务实现不支持原子发号（persist kind:\"sequence\"）", at };
            }
            const ruleRaw = resolveValue(step.rule);
            const ruleText = typeof ruleRaw === "string" ? ruleRaw.trim() : "";
            if (ruleText === "") {
              throw { code: "SEQUENCE_RULE_MISSING", message: `发号缺少序列标识（rule 解析为 ${String(ruleRaw)}）`, at };
            }
            const formatRaw = resolveValue(step.format);
            const parsed = parseNumberFormat(formatRaw);
            if (!parsed.ok) {
              throw { code: "SEQUENCE_FORMAT_INVALID", message: parsed.error, at };
            }
            // 同 numbering：发号的周期桶也按执行器「今天」分桶（测试 clock / 回放 today 生效）
            const atDate = parseBusinessDate(step.at === undefined ? bindings.today : resolveValue(step.at));
            if (atDate === undefined) {
              throw {
                code: "SEQUENCE_DATE_INVALID",
                message: `发号业务日期无法解析：${String(resolveValue(step.at as StepRef))}（应形如 2026-11-12 或 ISO 时间）`,
                at,
              };
            }
            const period = periodKeyOf(parsed.format, atDate);
            // 起始值支持 $ref（规则表的 start_value）：新建桶从配置值开始，已存在的桶照旧 +1
            const startRaw = step.start === undefined ? 1 : resolveValue(step.start);
            const startNum = Number(startRaw);
            const start = Number.isFinite(startNum) && startNum >= 1 ? Math.trunc(startNum) : 1;
            const seq = await target.allocateSequence({
              resource: step.resource,
              key: counterKeyOf(ruleText, period),
              start,
              keyColumn: step.keyColumn ?? "counter_key",
              valueColumn: step.valueColumn ?? "last_value",
            });
            applyInto(
              {
                seq,
                no: renderNumber(parsed.format, atDate, seq),
                period,
                rule: ruleText,
                // 台账的业务日期与发号实际使用的日期同源（不让前端另传一个可能不一致的值）
                bizDate: `${atDate.getFullYear()}-${String(atDate.getMonth() + 1).padStart(2, "0")}-${String(atDate.getDate()).padStart(2, "0")}`,
              },
              step.into,
            );
            continue;
          }
          if (step.kind === "insert") {
            const values = readRecordValues(step.values, scope);
            if (values.error) throw { code: "STEP_REF_DANGLING", message: values.error, at };
            const inserted = await target.insert(step.resource, values.record);
            if (collect) ctx.patches.push({ resource: step.resource, values: values.record });
            // into 绑写入行**含生成的主键**：子行 `values` 里可写 `"order_id": "$header.id"`
            // （业务键仍是跨命令的对账键；主键只解决同事务内的父写子）
            if (step.into) scope[step.into] = { ...values.record, id: inserted.id };
          } else if (step.kind === "insertMany") {
            /*
             * 数组逐行插入（取数结果落库的主通道）。
             * `$item` 只在单行作用域内可见：临时把 item 放进 scope，写完立刻还原，
             * 避免污染后续步骤的绑定环境。
             */
            const raw = readRef(step.rows, bindings);
            if (raw === undefined || raw === null) {
              // 接口没给行 = 空结果，不是错误（空结果是常态：数据日没变、字段没请求）
              continue;
            }
            if (!Array.isArray(raw)) {
              throw { code: "STEP_REF_NOT_ARRAY", message: `${step.rows} 解析结果不是数组（实际 ${typeof raw}）`, at };
            }
            for (const [rowIndex, item] of raw.entries()) {
              const rowScope = { ...scope, item };
              const record: Record<string, unknown> = {};
              for (const [column, ref] of Object.entries(step.values)) {
                if (typeof ref === "string") {
                  record[column] = ref.startsWith("$") ? readRef(ref, rowScope) : ref;
                  continue;
                }
                const fromRef = typeof ref.from === "string" && ref.from.startsWith("$") ? readRef(ref.from, rowScope) : ref.from;
                if (ref.map === undefined) {
                  record[column] = fromRef;
                  continue;
                }
                // 值映射：键按字符串比较（true→"true"、null→"null"），"default" 为兜底
                const key = fromRef === null || fromRef === undefined ? "null" : String(fromRef);
                record[column] = ref.map[key] ?? ref.map.default ?? null;
              }
              // 业务键 upsert：先按 keyColumns 删同键行，再插入（重跑同一数据日不撞唯一键）
              if (step.keyColumns && step.keyColumns.length > 0) {
                if (!target.deleteWhere) {
                  throw { code: "DELETE_WHERE_UNSUPPORTED", message: "事务实现不支持 deleteWhere（insertMany.keyColumns 不可用）", at };
                }
                const filter: Record<string, unknown> = {};
                for (const column of step.keyColumns) {
                  if (record[column] === undefined) {
                    throw { code: "KEY_COLUMN_MISSING", message: `insertMany.keyColumns 的 ${column} 在该行没有值`, at };
                  }
                  filter[column] = record[column];
                }
                await target.deleteWhere(step.resource, filter);
              }
              await target.insert(step.resource, record);
              if (collect) ctx.patches.push({ resource: step.resource, values: record });
              void rowIndex;
            }
          } else if (step.kind === "updateMany") {
            const raw = readRef(step.rows, bindings);
            if (raw === undefined || raw === null) continue;
            if (!Array.isArray(raw)) {
              throw { code: "STEP_REF_NOT_ARRAY", message: `${step.rows} 解析结果不是数组（实际 ${typeof raw}）`, at };
            }
            for (const item of raw) {
              if (!item || typeof item !== "object") {
                throw { code: "UPDATE_MANY_ROW", message: "updateMany.rows 的每一项必须是对象", at };
              }
              const row = item as Record<string, unknown>;
              const id = row[step.key];
              if (id === undefined || id === null || id === "") {
                throw { code: "UPDATE_MANY_KEY", message: `updateMany 行缺少主键列 ${step.key}`, at };
              }
              const rowScope = { ...scope, item: row };
              const record: Record<string, unknown> = {};
              for (const [column, ref] of Object.entries(step.values)) {
                record[column] = typeof ref === "string" && ref.startsWith("$") ? readRef(ref, rowScope) : ref;
              }
              await target.update(step.resource, String(id), record);
              if (collect) ctx.patches.push({ resource: step.resource, id: String(id), values: record });
            }
          } else if (step.kind === "update") {
            const values = readRecordValues(step.values, scope);
            if (values.error) throw { code: "STEP_REF_DANGLING", message: values.error, at };
            /*
             * 业务键形态（`where`）：定位不靠主键。
             *
             * 一行都没命中 → `STEP_UPDATE_NO_MATCH`，整条命令回滚。**不能静默成功**：
             * 「我明明改了」与「库里没变」同时成立时，人会先怀疑缓存、再怀疑权限，
             * 最后才发现是一条条件写错而命令报了 ok。
             */
            if (step.where !== undefined) {
              const filter = readRecordValues(step.where, scope);
              if (filter.error) throw { code: "STEP_REF_DANGLING", message: filter.error, at };
              const keys = Object.keys(filter.record);
              if (keys.length === 0) {
                throw { code: "UPDATE_NO_WHERE", message: "update.where 至少要有一个条件（空条件等于全表更新）", at };
              }
              if (typeof target.updateWhere !== "function") {
                throw { code: "UPDATE_WHERE_UNSUPPORTED", message: "事务实现不支持 updateWhere（业务键更新不可用）", at };
              }
              const matched = await target.updateWhere(step.resource, filter.record, values.record);
              if (collect) ctx.patches.push({ resource: step.resource, values: values.record });
              void matched;
              continue;
            }
            const id = step.id === undefined ? undefined : resolveValue(step.id);
            if (id === undefined || id === null || id === "") {
              throw { code: "STEP_REF_MISSING", message: "update 缺少目标 id（或用 where 给业务键条件）", at };
            }
            // 乐观锁 CAS（enterprise-hardening.md §2）：ifVersion 给出即断言目标行版本；
            // 不等 → VersionConflictError（可读业务错误，事务回滚、审计 failed）
            let expectedVersion: number | undefined;
            if (step.ifVersion !== undefined) {
              const raw = resolveValue(step.ifVersion);
              const expected = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
              if (!Number.isInteger(expected)) {
                throw { code: "STEP_REF_INVALID", message: `ifVersion 必须解析为整数，实际：${String(raw)}`, at };
              }
              expectedVersion = expected;
            }
            await target.update(step.resource, String(id), values.record, expectedVersion);
            if (collect) ctx.patches.push({ resource: step.resource, id: String(id), values: values.record });
          } else {
            /*
             * delete 的两种定位：id（单行）或 where（业务键批量）。
             * where 形态是 N:M「提交时替换连接表」的基础：先按 from_key 删旧连接行，
             * 再 insertMany 写新集合；两步在同一事务里，失败整体回滚。
             */
            if (step.where !== undefined) {
              const filter = readRecordValues(step.where, scope);
              if (filter.error) throw { code: "STEP_REF_DANGLING", message: filter.error, at };
              if (Object.keys(filter.record).length === 0) {
                throw { code: "DELETE_WHERE_EMPTY", message: "delete.where 至少要有一个条件（空条件等于清表）", at };
              }
              if (typeof target.deleteWhere !== "function") {
                throw { code: "DELETE_WHERE_UNSUPPORTED", message: "事务实现不支持 deleteWhere（业务键删除不可用）", at };
              }
              const beforeRows = typeof deps.store.query === "function"
                ? await deps.store.query(step.resource, filter.record).catch(() => [])
                : [];
              await target.deleteWhere(step.resource, filter.record);
              if (collect) {
                if (beforeRows.length === 0) ctx.patches.push({ resource: step.resource, values: {} });
                else for (const row of beforeRows) {
                  const id = String(row.id ?? "");
                  ctx.patches.push({ resource: step.resource, ...(id ? { id } : {}), values: {}, before: row });
                }
              }
            } else {
              const id = resolveValue(step.id as StepRef);
              if (id === undefined || id === null || id === "") {
                throw { code: "STEP_REF_MISSING", message: "delete 缺少目标 id（或用 where 给业务键条件）", at };
              }
              const before = await deps.store.load(step.resource, String(id)).catch(() => undefined);
              await target.delete(step.resource, String(id));
              if (collect) ctx.patches.push({ resource: step.resource, id: String(id), values: {}, before: before ?? null });
            }
          }
        }
      };

      /**
       * emit（固定段）：在事务内、persist 之后求值，事件与业务表**同一条提交**落 outbox
       * （§3.4.4 / server-runtime.md §6）。纯配置项目的事件出口——插件仍走 `patch.events`，
       * 两条口都汇进 `ctx.events`，由同一个 `uow.enqueue()` 落库。
       * 引用解析沿用 persist 的严格口径：解析不到即报错回滚，不发半个事件。
       */
      const applyEmitSteps = (steps: readonly EmitSpec[], label: string): void => {
        for (const [index, spec] of steps.entries()) {
          const at = `${label}[${index}]`;
          // decision 显式补进环境：decide 走规则 into 时 bindings 里已有，走字符串简写时只有 ctx 有
          const emitScope: Record<string, unknown> = { ...scope, decision: ctx.decision };
          if (typeof spec.when === "string" && spec.when !== "") {
            try {
              if (evalMbelSync(spec.when, emitScope, functions) !== true) continue; // 只跳过，不分支
            } catch (error) {
              throw exprError(error, `${at}#when`);
            }
          }
          const payload = readRecordValues((spec.payload ?? {}) as Record<string, unknown>, emitScope);
          if (payload.error) throw { code: "STEP_REF_DANGLING", message: payload.error, at };
          ctx.events.push({
            name: spec.name,
            ...(Object.keys(payload.record).length > 0 ? { payload: payload.record } : {}),
          });
        }
      };

      /**
       * 拒绝留痕（onReject）：独立事务写证据，与主事务回滚互不影响。
       * dryRun（历史重放）跳过——重放零持久化；拒绝路径同样不得落库。
       */
      const runOnReject = async (): Promise<BizError | undefined> => {
        const steps = slotSpec.onReject;
        if (!steps || steps.length === 0 || dryRun) return undefined;
        const rejectUow = deps.uowFactory();
        await rejectUow.begin();
        try {
          await applyPersistSteps(steps, rejectUow, "onReject", false);
          await rejectUow.commit();
          return undefined;
        } catch (error) {
          await rejectUow.rollback();
          return isBiz(error)
            ? { ...error, at: `onReject:${error.at}` }
            : { code: "ON_REJECT_FAILED", message: error instanceof Error ? error.message : String(error), at: "onReject" };
        }
      };

      // ---- 固定骨架：事务外（可 I/O，集成仅 read）----
      // 插槽顺序与 IO 模式吃 SLOT_PIPELINE 单源（types.ts）——begin/commit 的事务边界
      // 仍写在骨架代码里（边界是「固定骨架」的语义本体），只有「顺序 + io」进表，
      // 与校验器的绑定模拟共用一张清单（L154 引擎发现 #2 的分叉不再可能）。
      for (const entry of SLOT_PIPELINE) {
        if (entry.phase !== "pre") continue;
        const error = await runSlot(entry.slot, entry.io);
        if (error) return fail(error);
      }

      // ---- 固定骨架：事务内（零网络）----
      const uow = deps.uowFactory();
      await uow.begin();
      try {
        for (const entry of SLOT_PIPELINE) {
          if (entry.phase !== "inTx") continue;
          const error = await runSlot(entry.slot, entry.io);
          if (error) throw error;
        }
        if (ctx.decision && !ctx.decision.allow) {
          await uow.rollback();
          // 拒绝留痕（§3.4.2 onReject）：业务事务已回滚，再用独立事务记一行证据。
          // 失败不掩盖拒绝结论——只补一条审计，主结果仍是 DECISION_REJECTED。
          const rejectError = await runOnReject();
          if (rejectError) {
            await recordAudit({
              runId,
              traceId,
              command: name,
              actor,
              source,
              at: new Date(now()).toISOString(),
              status: "failed",
              inputSummary: summarize(input),
              slotTimings,
              calls: ctx.calls,
              error: rejectError,
              retryable: false,
            });
          }
          return fail(
            { code: "DECISION_REJECTED", message: ctx.decision.reason ?? `decision 拒绝（${ctx.decision.value ?? "manual"}）`, at: "decide" },
            "rejected",
          );
        }
        if (command.batch) {
          if (!deps.batchReader) {
            throw { code: "BATCH_UNSUPPORTED", message: "执行器未提供 batchReader（服务端需注入项目库读取器）", at: "batch" };
          }
          const spec = command.batch;
          const resolveFilter = (filter: Record<string, unknown> | undefined): Record<string, unknown> => {
            const out: Record<string, unknown> = {};
            for (const [key, ref] of Object.entries(filter ?? {})) {
              out[key] = typeof ref === "string" && ref.startsWith("$") ? readRef(ref, scope) : ref;
            }
            return out;
          };
          const filter = resolveFilter(spec.filter);
          if (spec.reset) {
            if (!uow.deleteWhere) {
              throw { code: "BATCH_RESET_UNSUPPORTED", message: "事务实现不支持 deleteWhere（batch.reset 不可用）", at: "batch.reset" };
            }
            await uow.deleteWhere(`modu_app.${spec.reset.model}`, resolveFilter(spec.reset.filter));
          }
          const rows = await deps.batchReader({
            model: spec.model,
            filter,
            orderBy: spec.orderBy,
            limit: spec.limit ?? 5000,
          });
          if (rows.length === 0 && spec.whenEmpty === "error") {
            throw { code: "BATCH_EMPTY", message: `batch 未读到任何行（model=${spec.model}）`, at: "batch" };
          }
          /**
           * shape 投影（当日行与历史行共用同一套口径）：把投影写进给定作用域对象，
           * 引用一律按该作用域里的 `$item` 解析。抽成函数是为了让 batch.prev 用
           * **同一份**投影去构造 `$prev`——两处各写一遍必然漂移。
           */
          const applyShape = (target: Record<string, unknown>): void => {
            for (const [name, fields] of Object.entries(spec.shape ?? {})) {
              const shaped: Record<string, unknown> = {};
              for (const [key, ref] of Object.entries(fields)) {
                if (typeof ref === "string") {
                  shaped[key] = ref.startsWith("$") ? readRef(ref, target) : ref;
                } else {
                  const raw = typeof ref.from === "string" && ref.from.startsWith("$") ? readRef(ref.from, target) : ref.from;
                  shaped[key] = ref.map && typeof raw === "string" ? (ref.map[raw] ?? null) : raw;
                }
              }
              target[name] = shaped;
            }
          };
          /*
           * 上一份历史（batch.prev）：**一次**读到全部 matchBy 键的最近历史行，
           * 建成 Map 后逐行取用（禁止逐行查询 = N+1）。
           *
           * before 的选择：filter 里显式给了数据日就用它（重跑某一天时语义明确）；
           * 否则用首行自身的日期列。`@latest` 是服务端读当日行时才解析的哨兵，
           * 不是日期——遇到它必须回落到首行日期，否则会把 "@latest" 当日期比较。
           */
          const prevMatchBy = spec.prev ? (spec.prev.matchBy ?? "tm_id") : undefined;
          const prevShapeKey = spec.prev?.shapeKey;
          let prevByKey: Map<string, Record<string, unknown>> | undefined;
          if (spec.prev && prevMatchBy !== undefined && rows.length > 0) {
            if (!deps.batchPrevReader) {
              throw {
                code: "BATCH_PREV_UNSUPPORTED",
                message: "执行器未提供 batchPrevReader（服务端需注入项目库历史读取器）",
                at: "batch.prev",
              };
            }
            if (prevShapeKey !== undefined && spec.shape?.[prevShapeKey] === undefined) {
              throw {
                code: "BATCH_PREV_SHAPE_MISSING",
                message: `batch.prev.shapeKey 指向不存在的 shape：${prevShapeKey}`,
                at: "batch.prev",
              };
            }
            const dateColumn = spec.prev.dateColumn ?? "data_date";
            const rawBefore = filter[dateColumn];
            const before = rawBefore === undefined || rawBefore === null || rawBefore === "@latest"
              ? rows[0]?.[dateColumn]
              : rawBefore;
            if (before === undefined || before === null || before === "") {
              throw {
                code: "BATCH_PREV_NO_DATE",
                message: `batch.prev 取不到基准日期：filter 里没有 ${dateColumn}，首行也没有该列（用 filter 指定数据日，或让行内带该列）`,
                at: "batch.prev",
              };
            }
            const prevRows = await deps.batchPrevReader({
              model: spec.prev.model ?? spec.model,
              matchBy: prevMatchBy,
              dateColumn,
              before,
              limit: spec.limit ?? 5000,
            });
            prevByKey = new Map();
            for (const row of prevRows) {
              const key = row[prevMatchBy];
              if (key === undefined || key === null) continue;
              prevByKey.set(String(key), row);
            }
          }
          // 批头：全批只跑一次（`$today`/阈值等跨行共享值写进 derived）
          scope = bindings;
          for (const [index, step] of (spec.header ?? []).entries()) {
            const error = await runStep(step, `batch.header[${index}]`, "none");
            if (error) throw error;
          }
          let processed = 0;
          for (const item of rows) {
            scope = { ...bindings, item };
            applyShape(scope);
            if (prevByKey !== undefined && prevMatchBy !== undefined) {
              const prevRow = prevByKey.get(String(item[prevMatchBy]));
              if (prevRow === undefined) {
                scope.prev = {}; // 没有上一份历史：空对象（规则端 `x in prev` 为 false，不补造）
              } else if (prevShapeKey !== undefined) {
                const prevScope: Record<string, unknown> = { ...bindings, item: prevRow };
                applyShape(prevScope);
                const projected = prevScope[prevShapeKey];
                scope.prev = projected === null || projected === undefined ? {} : projected;
              } else {
                scope.prev = prevRow;
              }
            }
            for (const [index, step] of (spec.steps ?? []).entries()) {
              const error = await runStep(step, `batch[${processed}].steps[${index}]`, "none");
              if (error) throw error;
            }
            await applyPersistSteps(spec.persist, uow, `batch[${processed}].persist`, true);
            processed += 1;
          }
          scope = bindings;
          ctx.batch = { model: spec.model, rows: processed };
        } else {
          /*
           * transition（固定段，校验半段）：validate/decide 之后、persist 之前——
           * 非法流转 / guard 不过在 persist 写任何业务值之前就失败（fail-fast，不留半截提交）。
           * 当前状态从 store 读（已提交的状态；事务内写不参与流转判定）。
           */
          let transitionWrite: { machine: StateMachineSpec; rowId: string; to: string } | undefined;
          if (command.transition) {
            const machine = machineById.get(command.transition.machine);
            if (!machine) {
              throw { code: "MACHINE_REF_MISSING", message: `命令声明的状态机 ${command.transition.machine} 未注册`, at: "transition" };
            }
            const rowIdRaw =
              typeof command.transition.id === "string" && command.transition.id.startsWith("$")
                ? readRef(command.transition.id, scope)
                : command.transition.id;
            if (rowIdRaw === undefined || rowIdRaw === null || rowIdRaw === "") {
              throw { code: "STEP_REF_MISSING", message: "transition.id 解析不到目标行 id", at: "transition" };
            }
            const rowId = String(rowIdRaw);
            const row = await deps.store.load(machine.resource, rowId);
            if (!row) {
              throw { code: "TRANSITION_ROW_MISSING", message: `状态机目标行不存在：${machine.resource}#${rowId}`, at: "transition" };
            }
            // guard 环境 = 插槽绑定 + decision + row（`row.<字段>` 是状态机 guard 的约定读法，三端同语义）
            const guardEnv: Record<string, unknown> = { ...scope, decision: ctx.decision, row };
            let resolvedTo: string;
            try {
              resolvedTo = resolveTransition(machine, String(row[machine.stateField]), command.transition.event, guardEnv, functions).to;
            } catch (error) {
              throw { code: "TRANSITION_ILLEGAL", message: error instanceof Error ? error.message : String(error), at: "transition" };
            }
            transitionWrite = { machine, rowId, to: resolvedTo };
          }
          // persist（固定段）：声明式步骤；同时收集 patches 供审计与返回
          await applyPersistSteps(command.persist ?? [], uow, "persist", true);
          /*
           * transition（固定段，写入半段）：persist **之后**写状态字段（状态列唯一写入口，
           * persist.values 出现状态字段由校验器拒绝）。写入放在 persist 之后是为了让同行的
           * CAS（ifVersion）仍按载入版本对拍——UoW 按 op 顺序应用，先状态后业务值会让
           * ifVersion 撞上流转自己的 version+1。
           */
          if (transitionWrite) {
            const { machine, rowId, to } = transitionWrite;
            const values: Record<string, unknown> = { [machine.stateField]: to };
            if (machine.completedAt && machine.completedAt.states.includes(to)) {
              values[machine.completedAt.field] = new Date(now()).toISOString();
            }
            await uow.update(machine.resource, rowId, values);
            ctx.patches.push({ resource: machine.resource, id: rowId, values });
          }
        }
        applyEmitSteps(command.emit ?? [], "emit");
        if (ctx.events.length > 0) await uow.enqueue(ctx.events);
        if (dryRun) {
          await uow.rollback(); // 强制回滚：历史重放零持久化（server-runtime.md §8）
        } else {
          await uow.commit();
        }
      } catch (error) {
        await uow.rollback();
        const biz = isBiz(error) ? error : { code: "COMMAND_FAILED", message: error instanceof Error ? error.message : String(error) };
        return fail(biz);
      }

      if (dryRun) {
        await recordAudit({
          runId,
          traceId,
          command: name,
          actor,
          source,
          at: new Date(now()).toISOString(),
          status: "dryrun",
          inputSummary: summarize(input),
          slotTimings,
          calls: recordedCalls,
          decision: ctx.decision,
        });
        return {
          ok: true,
          runId,
          traceId,
          data: { patches: ctx.patches, events: ctx.events, derived: ctx.derived, decision: ctx.decision, ...(ctx.batch ? { batch: ctx.batch } : {}) },
          dryRun: true,
          durationMs: now() - startedAt,
        } as CommandResult;
      }
      const result: CommandResult = {
        ok: true,
        runId,
        data: { patches: ctx.patches, events: ctx.events, derived: ctx.derived, decision: ctx.decision, ...(ctx.batch ? { batch: ctx.batch } : {}) },
        durationMs: now() - startedAt,
      };
      if (idempotent) {
        idemIndex.set(idemKey, result);
        // 台账双写（L154 引擎发现 #6）：写失败不阻塞——业务事务已提交，台账只是重放
        // 优化；最坏情况（台账没写进去）退化为旧行为（重启后同键重执行）。
        if (deps.idempotencyStore) {
          try {
            await deps.idempotencyStore.set(idemKey, result);
          } catch {
            /* 台账写失败：吞掉（见上注释） */
          }
        }
      }
      await recordAudit({
        runId,
        traceId,
        command: name,
        actor,
        source,
        at: new Date(now()).toISOString(),
        status: "ok",
        inputSummary: summarize(input),
        slotTimings,
        calls: ctx.calls,
        decision: ctx.decision,
      });

      // afterCommit（事务外；失败不回滚，落失败审计并可重试，断言 11d）。
      // dryRun 跳过：历史重放零外部写（server-runtime.md §8）
      if (dryRun) return result;
      try {
        // post 段（afterCommit）同样来自 SLOT_PIPELINE 单源
        const post = SLOT_PIPELINE.find((entry) => entry.phase === "post")!;
        const error = await runSlot(post.slot, post.io);
        /*
         * 打印产物回带给调用方（页面拿 attachmentId 去下载）。
         * 为什么挂到已构造的 result 上：afterCommit 在响应构造之后跑，
         * 而「出 PDF」是 afterCommit 的正当副作用——不让页面拿到 id，按钮就没法用。
         * 失败时 printed 为空数组（有 failed 审计，不假装成功）。
         */
        if (printedOutputs.length > 0) {
          (result.data as Record<string, unknown>).printed = printedOutputs;
        }
        if (error) {
          await recordAudit({
            runId,
            traceId,
            command: name,
            actor,
            source,
            at: new Date(now()).toISOString(),
            status: "failed",
            inputSummary: summarize(input),
            slotTimings,
            calls: ctx.calls,
            error,
            retryable: true,
          });
        }
      } catch (error) {
        await recordAudit({
          runId,
          traceId,
          command: name,
          actor,
          source,
          at: new Date(now()).toISOString(),
          status: "failed",
          inputSummary: summarize(input),
          slotTimings,
          calls: ctx.calls,
          error: { code: "AFTER_COMMIT_FAILED", message: error instanceof Error ? error.message : String(error) },
          retryable: true,
        });
      }

      return result;
      } finally {
        // 无论成败（含早期 fail 返回），占位必须释放：失败后允许重试（首次失败不进 idemIndex）
        pendingIdemKeys.delete(idemKey);
        resolvePending();
      }
    },
  };

  return executor;
}

// ---------------------------------------------------------------- 模块级辅助

function applyDecision(ctx: PipelineCtx, raw: string): void {
  const value = raw.trim();
  ctx.decision = {
    allow: value === "auto" || value === "allow" || value === "true",
    level: value === "auto" ? undefined : "warn",
    reason: value === "auto" ? undefined : `decide 结论：${value}`,
    value,
  };
}

function isBiz(error: unknown): error is BizError {
  return typeof error === "object" && error !== null
    && typeof (error as BizError).code === "string"
    && typeof (error as BizError).message === "string";
}

function isDecisionLike(value: unknown): value is NonNullable<PipelineCtx["decision"]> {
  return typeof value === "object" && value !== null && typeof (value as { allow?: unknown }).allow === "boolean";
}

function exprError(error: unknown, at: string): BizError {
  if (error instanceof MbelError) return { code: error.code, message: error.message, at };
  if (isBiz(error)) return error;
  return { code: "EXPR_FAILED", message: error instanceof Error ? error.message : String(error), at };
}

function assignPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".").filter(Boolean);
  let cursor = target;
  for (const segment of segments.slice(0, -1)) {
    const child = cursor[segment];
    if (typeof child !== "object" || child === null) cursor[segment] = {};
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]!] = value;
}

function summarize(input: unknown): string {
  try {
    const text = JSON.stringify(input) ?? "null";
    return text.length > 400 ? `${text.slice(0, 400)}…(${text.length}B)` : text;
  } catch {
    return String(input);
  }
}

function jsonPath(value: unknown, path: string): unknown {
  const segments = path.replace(/^\$\.?/, "").split(".").filter(Boolean);
  let current: unknown = value;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
