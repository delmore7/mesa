/**
 * 运行时宿主接缝（F2-1：datasource 传输）。
 *
 * 纪律与 `extensionHost.ts` 相同：**结构对齐、无共享代码**——base 只依赖这个接口，
 * Pro 用自己的 JS 实现并经 `setRuntimeHostOverride()` 注入；Pro 不 import base 源码。
 *
 * 这里只放「传输」这一层能力（不是完整 RuntimeHost API）：base 的 dataProxy 仍负责
 * 权限 / 数据范围 / 字段策略 / 审计，宿主只替换**最后一段 HTTP 转发**——把
 * 「Pro 连接器独立进程 + rest facade」收敛成同一进程里的一个 handler。
 * 能力式增量：后续 cockpit 路由 / approval engine 各加一个可选成员，不推倒重来。
 */
import type { ApprovalDef, ApprovalStepDef, ApprovalStepState } from "@modu/core/logic/approvals.ts";

export const RUNTIME_HOST_API = 1;

export type RuntimeHostMode = "base" | "pro";

/** 宿主看到的 datasource 切片（只含路由所需字段，不把 base 内部类型漏出去）。 */
export interface RuntimeDataSourceRef {
  id: string;
  kind: string;
  label?: string;
  baseUrl?: string;
  readOnly?: boolean;
  writable?: boolean;
  /** Pro connector manifest id（`.modu/connectors/<id>.json`） */
  connector?: string;
  timeoutMs?: number;
}

export interface RuntimeHostRequest {
  dataSource: RuntimeDataSourceRef;
  /** 当前应用的项目目录（多应用隔离；宿主按它读 connector manifest） */
  projectDir?: string;
  method: string;
  resource: string;
  /** 已由 base 拼好的查询串（rest 语义：current/pageSize/_sort/_order/字段过滤） */
  query: string;
  body?: unknown;
  /** base 解析完凭据引用后的请求头（含 authorization；进程内信任） */
  headers: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface RuntimeHostResponse {
  status: number;
  /** JSON 文本，与 HTTP 上游响应体同形（base 按同一套逻辑取行/Content-Range） */
  body: string;
  headers?: Record<string, string>;
}

export interface DatasourceRuntime {
  /** 是否由宿主进程内实现该数据源的传输；false → 走 base 现有 fetch/内置通道 */
  handles(dataSource: RuntimeDataSourceRef, context: { projectDir?: string }): boolean;
  request(request: RuntimeHostRequest): Promise<RuntimeHostResponse>;
}

/**
 * 运行时宿主自带的 **rt schema 贡献**（F2-5 foundation）。
 *
 * base 的 rt 迁移器是唯一 owner（A3）：宿主不直接建表，而是声明「命名空间 + 追加式版本」，
 * 由 `migrateRtSchema` 在 base 迁移之后按命名空间执行，并把版本记在
 * `modu_rt.modu_rt_meta` 的 `schema_version:<namespace>` 键下。命名空间隔离保证
 * 「Pro 的审批表」与 base 的 rt 版本线互不覆盖；每个版本一个事务，只能追加。
 */
export interface RuntimeSchemaMigration {
  /** 命名空间：`^[a-z][a-z0-9_]*$`（例如 `pro_approvals`） */
  namespace: string;
  /** 正整数，命名空间内单调递增 */
  version: number;
  /** 可含多条语句（按 `;` + 换行切分，与 base 迁移同一纪律） */
  sql: string;
}

export interface RuntimeHostSchema {
  migrations: RuntimeSchemaMigration[];
}

/**
 * 运行时上下文（F2-5）：**base 判权限/租户，宿主只消费**。
 *
 * 为什么不让宿主自己读 iam/租户：权限判定的唯一路线在 base（铁律 7）；宿主拿到的
 * `allow()` 是已经绑定 actor/tenant 的判定入口，不是策略引擎。`entitlements` 是 Pro 自己
 * 翻译的 license 授权（base 不解释），宿主自用。
 */
export interface RuntimeLogger {
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
}

export interface RuntimeContext {
  projectDir: string;
  appId: string;
  actor: string;
  tenantId?: string;
  /** base 的权限判定入口（已绑定 actor/tenant/app）；宿主不自己判权限 */
  allow(permission: string): Promise<boolean>;
  /** Pro 侧 license 授权（base 不解释） */
  entitlements?: unknown;
  logger: RuntimeLogger;
}

/** 审批实例（宿主 schema `pro_approvals` 的行形状；base 只做存储端口）。 */
export interface ApprovalInstanceRecord {
  id: string;
  appId: string;
  definitionId: string;
  /** 列表展示用标题（base 现有表 columns title；缺省回退 definitionId） */
  title?: string;
  /** 业务对象 id（base 现有表的 resource_id；去重/回调用） */
  resourceId?: string;
  /** 发起时自报 payload（base 现有表 payload） */
  payload?: unknown;
  status: "pending" | "approved" | "rejected" | "withdrawn";
  steps: ApprovalStepState[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** base 现有表用 current_step 指针；Pro 自建实例缺省用 steps 的第一个 pending 步 */
  currentStep?: number;
}

export interface ApprovalDelegation {
  from: string;
  to: string;
  startAt?: string;
  endAt?: string;
}

export interface ApprovalCallbackEntry {
  instanceId: string;
  definitionId: string;
  title?: string;
  resourceId?: string;
  payload?: unknown;
  createdBy: string;
  event: "approve" | "reject";
  comment?: string;
  voter: string;
  at: string;
}

export interface ApprovalAuditEntry {
  appId: string;
  instanceId: string;
  action: string;
  actor: string;
  at: string;
  detail?: Record<string, unknown>;
}

/**
 * 审批存储端口（base 实现，Pro 引擎消费）。
 *
 * 所有写都在 `transaction` 内完成（单写者/审计同事务）；`tx` 与 store 同形，由适配器
 * 绑定到同一事务。`resolveAudience`/`evaluateCondition` 留在 base：角色/组织解析与 MBEL
 * 求值是平台能力，不能由宿主重写。
 */
export interface ApprovalsStorePort {
  transaction<T>(fn: (tx: ApprovalsStorePort) => Promise<T>): Promise<T>;
  getDefinition(definitionId: string): Promise<ApprovalDef | undefined>;
  resolveAudience(step: ApprovalStepDef): Promise<string[]>;
  evaluateCondition(expression: string, env: { payload?: unknown; resource?: unknown }): Promise<boolean>;
  /** 同定义 + 同业务对象的进行中实例（base 的 APPROVAL_DUPLICATE_ACTIVE 去重） */
  findActiveApproval(definitionId: string, resourceId: string): Promise<{ id: string } | undefined>;
  /** 受控读业务行（resourceStateWhen / 步骤 when 的 env.resource） */
  loadResource(resource: string, resourceId: string): Promise<unknown | null>;
  /** 审批通知（base 的 notify；一次提交每步一次） */
  notify(entry: { actor: string; title: string; body?: string; link?: string }): Promise<void>;
  /** 当前生效的代理（base 读 `.modu/delegations.json`；缺省无） */
  activeDelegation(actor: string): Promise<ApprovalDelegation | undefined>;
  /** 与 actor 相关的代理（from 或 to） */
  listDelegations(actor: string): Promise<ApprovalDelegation[]>;
  listInstances(filter: { appId: string; status?: string; limit?: number }): Promise<ApprovalInstanceRecord[]>;
  getInstance(id: string): Promise<ApprovalInstanceRecord | undefined>;
  insertInstance(record: ApprovalInstanceRecord): Promise<void>;
  updateInstance(id: string, patch: Partial<ApprovalInstanceRecord>): Promise<boolean>;
  /** 乐观锁：仅当仍 pending 且 current_step 未变时更新（base 的 APPROVAL_CONFLICT 语义） */
  updateInstanceIfPending(id: string, expectedStep: number, patch: Partial<ApprovalInstanceRecord>): Promise<boolean>;
  /** onApprove/onReject 回调（base 入 outbox 并立即 tick；一次且仅一次由 outbox 去重） */
  runCallback(commandId: string, entry: ApprovalCallbackEntry): Promise<void>;
  appendAudit(entry: ApprovalAuditEntry): Promise<void>;
}

/**
 * 审批引擎（Pro 实现，base 在 RT-3 pilot 里委托）。
 *
 * v1 只收 list/submit/decide；withdraw/transfer/add-sign/delegations 与超时动作按
 * RT-3 顺序追加（见 mesa-pro docs/approvals-runtime.md 的接口冻结表）。
 */
export interface ApprovalsRuntime {
  list(store: ApprovalsStorePort, context: RuntimeContext, query?: { status?: string; limit?: number }): Promise<ApprovalInstanceRecord[]>;
  submit(
    store: ApprovalsStorePort,
    context: RuntimeContext,
    input: { definitionId: string; payload?: unknown; resourceId?: string },
  ): Promise<{ ok: true; instance: ApprovalInstanceRecord } | { ok: false; error: string }>;
  decide(
    store: ApprovalsStorePort,
    context: RuntimeContext,
    input: { id: string; decision: "approve" | "reject"; comment?: string },
  ): Promise<{ ok: true; instance: ApprovalInstanceRecord } | { ok: false; error: string }>;
  withdraw(
    store: ApprovalsStorePort,
    context: RuntimeContext,
    input: { id: string; reason?: string },
  ): Promise<{ ok: true; instance: ApprovalInstanceRecord } | { ok: false; error: string }>;
  transfer(
    store: ApprovalsStorePort,
    context: RuntimeContext,
    input: { id: string; to: string },
  ): Promise<{ ok: true; instance: ApprovalInstanceRecord } | { ok: false; error: string }>;
  addSign(
    store: ApprovalsStorePort,
    context: RuntimeContext,
    input: { id: string; to: string },
  ): Promise<{ ok: true; instance: ApprovalInstanceRecord } | { ok: false; error: string }>;
  delegations(store: ApprovalsStorePort, context: RuntimeContext): Promise<ApprovalDelegation[]>;
}

export interface RuntimeHost {
  api: number;
  datasource?: DatasourceRuntime;
  schema?: RuntimeHostSchema;
  approvals?: ApprovalsRuntime;
}

/** 校验宿主 schema 贡献的形状（与 base 迁移同一 fail-closed 纪律）。 */
export function validateRuntimeSchemaMigrations(migrations: unknown): string[] {
  const problems: string[] = [];
  if (!Array.isArray(migrations)) return ["migrations 必须是数组"];
  const seen = new Set<string>();
  for (const item of migrations) {
    const migration = item as Partial<RuntimeSchemaMigration>;
    if (typeof migration?.namespace !== "string" || !/^[a-z][a-z0-9_]*$/.test(migration.namespace)) {
      problems.push(`namespace 非法：${String(migration?.namespace)}`);
      continue;
    }
    if (!Number.isInteger(migration.version) || (migration.version as number) < 1) {
      problems.push(`${migration.namespace}: version 必须是正整数`);
      continue;
    }
    if (typeof migration.sql !== "string" || migration.sql.trim() === "") {
      problems.push(`${migration.namespace}@${migration.version}: sql 必填`);
      continue;
    }
    const key = `${migration.namespace}@${migration.version}`;
    if (seen.has(key)) problems.push(`重复的迁移：${key}`);
    seen.add(key);
  }
  return problems;
}

let hostOverride: RuntimeHost | undefined;

/** 进程内注入（Pro 组合二进制在启动时调用）。api 不匹配 = 构建不配套，直接红。 */
export function setRuntimeHostOverride(host?: RuntimeHost): void {
  if (host && host.api !== RUNTIME_HOST_API) {
    throw new Error(`运行时宿主 API 版本不匹配：宿主=${host.api} base=${RUNTIME_HOST_API}（升级 base/Pro 构建）`);
  }
  hostOverride = host;
}

/**
 * 双跑开关：缺省 `base`（旧行为）；`pro` 才询问宿主。
 * Pro 启动器会把它置为 `pro`，`MODU_RUNTIME_HOST=base` 可回退。
 */
export function currentRuntimeHostMode(): RuntimeHostMode {
  return String(process.env.MODU_RUNTIME_HOST ?? "base").trim().toLowerCase() === "pro" ? "pro" : "base";
}

export function currentRuntimeHost(): RuntimeHost | undefined {
  return currentRuntimeHostMode() === "pro" ? hostOverride : undefined;
}
