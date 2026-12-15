/**
 * ChangeSet v1 信封与状态机（N 卡 R2-B B3；字段定稿见 `docs/requirements/studio-cockpit.md` §5.1）。
 *
 * 这是**驾驶舱唯一的产物**：它不写配置，只产出「想改什么、改成什么、为什么」。应用与回滚
 * 都由 CLI/MCP 执行。所以本模块的全部价值在两条判据上：
 *
 *   ① **能不能说清一份提案合不合法**（而不是「结构看起来像 JSON」）——
 *      信封是跨进程契约，坏信封进去会让应用器在写到第 3 个文件时才发现第 2 项的 target 是 `../../etc/passwd`；
 *   ② **状态只能沿着白名单走**——`draft → applied` 这种跳步一旦允许，
 *      「谁批准了它」就永远查不出来，而审计能回答的前提是状态机拒绝非法迁移。
 *
 * 三条设计纪律（与 §5.2 同源）：
 *
 *   - **状态只追加不删除**：本模块不改历史，只给出「下一步能到哪」；每次迁移由调用方
 *     追加一行审计（`audit/admin.jsonl`），信封里的 `status` 只是**投影**。
 *   - **不猜**：缺 `decision` 却写着 `approved`，直接判不合法，而不是补一个空 decision。
 *     补出来的东西和真审批长得一样，事后无法区分。
 *   - **target 是路径，必须当场判越界**：`target` 会被应用器拿去写文件，
 *     所以这里按「项目相对路径、必须在 `.modu/` 下、不含 `..`」逐条卡住。
 *
 * 与 `system/diff.ts` 的关系：哈希的**规范串**复用 `stableStringify`（键序无关），
 * 摘要算法本身放在服务端（`node:crypto`），本模块只认格式 `sha256:<64 hex>`——
 * core 要在浏览器里跑，不能引 node 内建模块。
 */
import { stableStringify } from "../system/diff.ts";

/** item 白名单（§5.1）：收紧到枚举，新增一类必须改这里并同步应用器 */
export const CHANGE_ITEM_KINDS = [
  "page",
  "logic",
  "menu",
  "datasource",
  "model",
  "metric",
  "chart",
  "api",
  "theme",
  "iam",
  "schedule",
] as const;
export type ChangeItemKind = (typeof CHANGE_ITEM_KINDS)[number];

/** kind → 中文名（审计与 UI 共用；不要在两处各写一套） */
export const CHANGE_ITEM_LABEL: Record<ChangeItemKind, string> = {
  page: "页面",
  logic: "业务逻辑",
  menu: "菜单",
  datasource: "数据源",
  model: "数据模型",
  metric: "指标",
  chart: "图表",
  api: "对外接口",
  theme: "主题",
  iam: "权限",
  schedule: "调度",
};

export type ChangeSetStatus =
  | "draft"
  | "submitted"
  | "approved"
  | "rejected"
  | "applied"
  | "rolled_back"
  | "failed";

export const CHANGE_SET_STATUSES: ChangeSetStatus[] = [
  "draft",
  "submitted",
  "approved",
  "rejected",
  "applied",
  "rolled_back",
  "failed",
];

export const CHANGE_SET_STATUS_LABEL: Record<ChangeSetStatus, string> = {
  draft: "草稿",
  submitted: "待审批",
  approved: "已批准",
  rejected: "已退回",
  applied: "已应用",
  rolled_back: "已回滚",
  failed: "应用失败",
};

export type ChangeAction = "submit" | "approve" | "reject" | "apply" | "rollback" | "fail" | "cancel";

/**
 * 状态机（§5.2 的逐行落码）。
 *
 * 两处需要解释：
 * - `approved --cancel--> draft`：§5.2 写「应用 / 取消」。取消**回到草稿**而不是「删除」——
 *   删掉提案等于销毁「有人要改这件事」的证据，与「只追加不删除」冲突。
 * - `approved --fail--> failed`：应用器在写到一半失败时，状态必须能落在 `failed`，
 *   而不是假装 `applied`（§5.3-4「不假装成功」）。
 */
export const CHANGE_TRANSITIONS: Record<ChangeSetStatus, Partial<Record<ChangeAction, ChangeSetStatus>>> = {
  draft: { submit: "submitted" },
  submitted: { approve: "approved", reject: "rejected" },
  approved: { apply: "applied", fail: "failed", cancel: "draft" },
  rejected: {},
  applied: { rollback: "rolled_back" },
  rolled_back: {},
  failed: { apply: "applied", rollback: "rolled_back" },
};

/** 终态：不接受任何动作（`rejected` 后可新建提案，不改旧提案） */
export const TERMINAL_STATUSES: ChangeSetStatus[] = ["rejected", "rolled_back"];

/**
 * 端点能做的动作（§6.1：`POST /changes/:id/decision` 只批准/退回）。
 *
 * `apply` / `rollback` / `fail` **不在**这里：它们要写配置文件，
 * 属于应用器（`modu` CLI / MCP），不是驾驶舱能触发的事。
 */
export const DECISION_ACTIONS: ChangeAction[] = ["approve", "reject"];

export interface ChangeAuthor {
  kind: "agent" | "human";
  id: string;
}

export interface ChangeItem {
  kind: ChangeItemKind;
  /** 项目相对路径（必须在 `.modu/` 下；应用器直接按它写文件） */
  target: string;
  /** 应用前校验：`sha256:<64 hex>`；文件尚不存在时是 `null`（新增） */
  beforeHash: string | null;
  after: unknown;
  /** 人可读语义 diff（可用 core diff 生成；缺省不影响合法性） */
  diff?: string;
}

export interface ChangeSetDecision {
  by: string;
  at: string;
  note?: string;
}

export interface ChangeSetApply {
  by: string;
  at: string;
  channel: "mcp" | "cli";
  result: "ok" | "partial" | "failed";
}

export interface ChangeSetRollback {
  by: string;
  at: string;
  reason?: string;
}

/** 机器判决（ai-harness 之后的新增；应用器的硬门前置） */
export interface ChangeSetVerification {
  /** 被验内容的摘要：`hashOfValue(items)`，验完到应用之间内容被改即不符 */
  afterHash: string;
  status: "passed" | "failed";
  gates: { id: string; status: "passed" | "failed" }[];
  at: string;
  /**
   * 判决载体。**当前只有 CLI**（MCP 侧还没有 verify 工具）——枚举里不预留没有写入者的值；
   * 将来开 MCP 自验时，连同工具、门禁与这里一起改。**不接受 "agent"**：判决不能由模型自己签字。
   */
  by: "cli";
}

export interface ChangeSet {
  version: 1;
  id: string;
  title: string;
  author: ChangeAuthor;
  createdAt: string;
  status: ChangeSetStatus;
  items: ChangeItem[];
  decision?: ChangeSetDecision;
  apply?: ChangeSetApply;
  rollback?: ChangeSetRollback;
  /** 机器判决：缺省时受项目策略约束（缺省全 hard，见 changeApply 的 verificationGate） */
  verification?: ChangeSetVerification;
  /** 工作项 id（交付闭环的 join key；与 wi- 前缀一致） */
  workItemId?: string;
}

/** 上限：一份提案塞 200 项已经不是「一个变更」，而是「一次搬家」 */
export const MAX_ITEMS = 200;
export const MAX_TITLE = 200;
/** id 会直接成为文件名，所以字符集比标题严得多 */
const ID_PATTERN = /^cs-[a-z0-9][a-z0-9-]{0,78}$/;
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function isChangeItemKind(value: unknown): value is ChangeItemKind {
  return typeof value === "string" && (CHANGE_ITEM_KINDS as readonly string[]).includes(value);
}

export function isChangeSetStatus(value: unknown): value is ChangeSetStatus {
  return typeof value === "string" && (CHANGE_SET_STATUSES as readonly string[]).includes(value);
}

/**
 * 目标路径判越界。
 *
 * 三条一起判，缺一条都能绕过：
 *   - 绝对路径（`/etc/passwd`、`C:\...`）—— Windows 盘符与 POSIX 根都要挡；
 *   - `..` 段（`a/../../x`）—— 只查前缀 `..` 会漏掉中间段；
 *   - 反斜杠 —— 在 Windows 上 `..\\x` 等价于 `../x`，而 `path.join` 会把它当分隔符。
 */
export function targetProblem(target: unknown): string | undefined {
  if (typeof target !== "string" || target.trim() === "") return "缺 target";
  if (target.includes("\\")) return `target 含反斜杠（Windows 上等价于路径分隔符，不接受）：${target}`;
  if (target.startsWith("/") || /^[A-Za-z]:/.test(target)) return `target 是绝对路径：${target}`;
  const segments = target.split("/");
  if (segments.some((segment) => segment === "..")) return `target 含 .. 段（越界）：${target}`;
  if (!target.startsWith(".modu/")) return `target 必须在 .modu/ 下（项目配置目录）：${target}`;
  if (segments.some((segment) => segment === "")) return `target 有空的路径段（重复斜杠）：${target}`;
  return undefined;
}

function isIsoDate(value: unknown): boolean {
  if (typeof value !== "string" || value === "") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

/**
 * 信封校验：返回全部问题（不是第一个）。
 *
 * 为什么不在第一个错误就返回：一次修完比「改一条跑一次」快得多，
 * 而提案是 Agent/人写出来的，常见错误是成片的（比如整个 items 都用了绝对路径）。
 */
export function validateChangeSet(raw: unknown): string[] {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["信封不是对象"];
  const file = raw as Record<string, unknown>;

  if (file.version !== 1) problems.push("version 必须是 1");
  if (typeof file.id !== "string" || !ID_PATTERN.test(file.id)) {
    problems.push(`id 不合法：${JSON.stringify(file.id)}（会成为文件名，只允许 cs- 前缀 + 小写字母/数字/连字符）`);
  }
  if (typeof file.title !== "string" || file.title.trim() === "") problems.push("缺 title");
  else if (file.title.length > MAX_TITLE) problems.push(`title 过长（>${MAX_TITLE} 字符）`);

  const author = file.author as Record<string, unknown> | undefined;
  if (!author || typeof author !== "object") problems.push("缺 author");
  else {
    if (author.kind !== "agent" && author.kind !== "human") problems.push('author.kind 只能是 "agent" 或 "human"');
    if (typeof author.id !== "string" || author.id.trim() === "") problems.push("author.id 不能为空");
  }

  if (!isIsoDate(file.createdAt)) problems.push("createdAt 不是可解析的 ISO 时间");
  if (!isChangeSetStatus(file.status)) problems.push(`status 不合法：${JSON.stringify(file.status)}`);

  const items = file.items;
  if (!Array.isArray(items) || items.length === 0) problems.push("items 必须是非空数组");
  else if (items.length > MAX_ITEMS) problems.push(`items 过多（${items.length} > ${MAX_ITEMS}）`);
  else problems.push(...itemProblems(items));

  problems.push(...verificationProblems(file));
  problems.push(...recordProblems(file));
  return problems;
}

function itemProblems(items: unknown[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, number>();
  items.forEach((item, index) => {
    const at = `items[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      problems.push(`${at} 不是对象`);
      return;
    }
    const entry = item as Record<string, unknown>;
    if (!isChangeItemKind(entry.kind)) {
      problems.push(`${at}.kind 不在白名单（${CHANGE_ITEM_KINDS.join("|")}）：${JSON.stringify(entry.kind)}`);
    }
    const targetIssue = targetProblem(entry.target);
    if (targetIssue) problems.push(`${at}.${targetIssue}`);
    else {
      const key = entry.target as string;
      /*
       * 同一 target 出现两次一定是错的：应用器逐项校验 beforeHash，
       * 第一项写完之后第二项的 beforeHash 必然对不上——报错报在「应用时」，
       * 而错误其实在「提交时」，越早发现越省事。
       */
      const previous = seen.get(key);
      if (previous !== undefined) problems.push(`${at}.target 与 items[${previous}] 重复：${key}`);
      else seen.set(key, index);
    }
    if (!("after" in entry)) problems.push(`${at} 缺 after（应用器要写什么？）`);
    if (entry.beforeHash !== null && !HASH_PATTERN.test(String(entry.beforeHash))) {
      problems.push(`${at}.beforeHash 必须是 null 或 sha256:<64 hex>：${JSON.stringify(entry.beforeHash)}`);
    }
    if (entry.diff !== undefined && typeof entry.diff !== "string") problems.push(`${at}.diff 必须是字符串`);
  });
  return problems;
}

const WORK_ITEM_PATTERN = /^wi-[a-z0-9][a-z0-9-]{0,78}$/;

/**
 * 判决与工作项字段的形状校验。
 *
 * 为什么 `by` 只认 cli|mcp：判决是「机器验过」的证据，不是「agent 说好了」。放开成任意
 * 字符串，第一个自报 `by:"agent"` 的提案就会把这道门变成摆设。
 */
function verificationProblems(file: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (file.workItemId !== undefined) {
    if (typeof file.workItemId !== "string" || !WORK_ITEM_PATTERN.test(file.workItemId)) {
      problems.push(`workItemId 不合法：${JSON.stringify(file.workItemId)}（应形如 wi-20261125-01）`);
    }
  }
  if (file.verification === undefined) return problems;
  const raw = file.verification;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [...problems, "verification 不是对象"];
  const entry = raw as Record<string, unknown>;
  if (typeof entry.afterHash !== "string" || !HASH_PATTERN.test(entry.afterHash)) {
    problems.push("verification.afterHash 必须是 sha256:<64 hex>");
  }
  if (entry.status !== "passed" && entry.status !== "failed") problems.push('verification.status 只能是 "passed" 或 "failed"');
  if (entry.by !== "cli") problems.push('verification.by 只能是 "cli"（不接受 "mcp"/"agent" 自报——MCP 还没有 verify 工具）');
  if (!isIsoDate(entry.at)) problems.push("verification.at 不是可解析的 ISO 时间");
  const gates = entry.gates;
  if (!Array.isArray(gates) || gates.length === 0) problems.push("verification.gates 必须是非空数组");
  else {
    gates.forEach((gate, index) => {
      if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
        problems.push(`verification.gates[${index}] 不是对象`);
        return;
      }
      const item = gate as Record<string, unknown>;
      if (typeof item.id !== "string" || item.id.trim() === "") problems.push(`verification.gates[${index}].id 不能为空`);
      if (item.status !== "passed" && item.status !== "failed") problems.push(`verification.gates[${index}].status 只能是 passed|failed`);
    });
  }
  return problems;
}

function recordProblems(file: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const status = file.status as ChangeSetStatus | undefined;
  const decision = file.decision as Record<string, unknown> | undefined;
  const apply = file.apply as Record<string, unknown> | undefined;
  const rollback = file.rollback as Record<string, unknown> | undefined;

  const needsDecision = status === "approved" || status === "rejected";
  if (needsDecision) {
    if (!decision || typeof decision !== "object") problems.push(`status=${status} 但没有 decision（谁批准的？）`);
    else {
      if (typeof decision.by !== "string" || decision.by.trim() === "") problems.push("decision.by 不能为空");
      if (!isIsoDate(decision.at)) problems.push("decision.at 不是可解析的 ISO 时间");
    }
  } else if (decision !== undefined && status === "submitted") {
    problems.push("status=submitted 却已经带 decision（提交时不该有审批记录）");
  }

  if (status === "applied" || status === "failed") {
    if (!apply || typeof apply !== "object") problems.push(`status=${status} 但没有 apply 记录`);
    else {
      if (apply.channel !== "mcp" && apply.channel !== "cli") problems.push('apply.channel 只能是 "mcp" 或 "cli"');
      if (!["ok", "partial", "failed"].includes(String(apply.result))) {
        problems.push(`apply.result 不合法：${JSON.stringify(apply.result)}`);
      }
      if (status === "applied" && apply.result === "failed") problems.push("status=applied 但 apply.result=failed（自相矛盾）");
      if (status === "failed" && apply.result === "ok") problems.push("status=failed 但 apply.result=ok（自相矛盾）");
    }
  }

  if (status === "rolled_back" && (!rollback || typeof rollback !== "object")) {
    problems.push("status=rolled_back 但没有 rollback 记录");
  }
  return problems;
}

export function actionsFrom(status: ChangeSetStatus): ChangeAction[] {
  return Object.keys(CHANGE_TRANSITIONS[status] ?? {}) as ChangeAction[];
}

export function transition(
  from: ChangeSetStatus,
  action: ChangeAction,
): { ok: true; to: ChangeSetStatus } | { ok: false; reason: string; allowed: ChangeAction[] } {
  const to = CHANGE_TRANSITIONS[from]?.[action];
  if (!to) {
    const allowed = actionsFrom(from);
    return {
      ok: false,
      reason:
        allowed.length === 0
          ? `状态 ${from} 是终态（${CHANGE_SET_STATUS_LABEL[from]}），不再接受动作；要改请新建提案`
          : `不能从 ${from}（${CHANGE_SET_STATUS_LABEL[from]}）执行 ${action}；允许的动作：${allowed.join(" / ")}`,
      allowed,
    };
  }
  return { ok: true, to };
}

export interface TransitionInput {
  action: ChangeAction;
  by: string;
  /** 缺省取当前时间（测试注入固定值） */
  at?: string;
  note?: string;
  channel?: "mcp" | "cli";
  result?: "ok" | "partial" | "failed";
}

export type TransitionOutcome =
  | { ok: true; changeSet: ChangeSet; from: ChangeSetStatus; to: ChangeSetStatus }
  | { ok: false; status: number; problems: string[]; allowed?: ChangeAction[] };

/**
 * 推进一份提案的状态（纯函数：输入旧信封，返回新信封，不碰磁盘）。
 *
 * 错误码语义与端点一致：
 *   400 —— 信封本身不合法，或动作的参数缺失（退回不说原因）
 *   409 —— 状态机不允许（例如对已退回的提案再退回）
 */
export function advance(raw: unknown, input: TransitionInput): TransitionOutcome {
  const problems = validateChangeSet(raw);
  if (problems.length > 0) return { ok: false, status: 400, problems };
  const changeSet = raw as ChangeSet;

  if (typeof input.by !== "string" || input.by.trim() === "") {
    return { ok: false, status: 400, problems: ["操作者（by）不能为空：审计要能回答「谁批的」"] };
  }
  if (input.action === "reject" && !input.note?.trim()) {
    return { ok: false, status: 400, problems: ["退回必须写原因（note）：没有原因的退回等于把信息丢掉"] };
  }
  if (input.action === "rollback" && !input.note?.trim()) {
    return { ok: false, status: 400, problems: ["回滚必须写原因（note）"] };
  }

  const step = transition(changeSet.status, input.action);
  if (!step.ok) return { ok: false, status: 409, problems: [step.reason], allowed: step.allowed };

  const at = input.at ?? new Date().toISOString();
  const next: ChangeSet = { ...changeSet, status: step.to };

  if (input.action === "approve" || input.action === "reject") {
    next.decision = { by: input.by, at, ...(input.note ? { note: input.note } : {}) };
  } else if (input.action === "apply") {
    next.apply = { by: input.by, at, channel: input.channel ?? "cli", result: input.result ?? "ok" };
  } else if (input.action === "fail") {
    next.apply = { by: input.by, at, channel: input.channel ?? "cli", result: "failed" };
  } else if (input.action === "rollback") {
    next.rollback = { by: input.by, at, reason: input.note };
  } else if (input.action === "cancel") {
    // 撤回审批回草稿：审批记录进审计，信封里不保留一条会误导人的「已批准」
    delete next.decision;
  }

  return { ok: true, changeSet: next, from: changeSet.status, to: step.to };
}

/** 人读的一行（CLI 输出与审计 summary 共用） */
export function changeSetSummary(changeSet: Pick<ChangeSet, "id" | "status" | "items">): string {
  const counts = new Map<ChangeItemKind, number>();
  for (const item of changeSet.items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const detail = [...counts.entries()].map(([kind, count]) => `${CHANGE_ITEM_LABEL[kind]} ${count}`).join(" / ");
  return `${changeSet.id} · ${changeSet.items.length} 项（${detail}）· ${CHANGE_SET_STATUS_LABEL[changeSet.status]}`;
}

/**
 * 哈希的规范串。
 *
 * `after` 与 `before` 都可能被不同进程序列化（浏览器 JSON.stringify 会保留插入顺序），
 * 键序不同不该改变摘要值，否则「文件没变但 beforeHash 对不上」会变成常态。
 */
export function canonicalForHash(value: unknown): string {
  return stableStringify(value ?? null);
}
