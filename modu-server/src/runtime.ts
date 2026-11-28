/**
 * 服务端运行时件（server-runtime.md §5–§8）：
 *   - ParamService：参数表（site → org → global 解析；P0#6）
 *   - OutboxWorker：投递器（至少一次 / 指数退避 / 死信；P1#7，deliverFn 可注入）
 *   - Scheduler：定时任务（schedules.json → source:"timer"；P1#8；everyMinutes 或 5 段 cron，可选 IANA 时区，
 *     逐次记录 lastRunAt/lastStatus/consecutiveFailures，连续失败达阈值自动停摆告警）
 *   - runImport：批量导入（JSON/CSV → 同一命令循环；P1#9）
 *   - ReplayRunner：历史重放（dryRun；P2#15）
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { IamState } from "@modu/core/iam/model.ts";
import type { IntegrationSpec } from "@modu/core/logic/types.ts";

import type { SecretStore } from "./secretStore.ts";
import { DEFAULT_SIGNATURE_HEADER, DEFAULT_TIMESTAMP_HEADER, signWorkflowPayload } from "./webhookSignature.ts";
import type { SqlDatabase } from "./store.ts";

// ---------------------------------------------------------------- 参数表（P0#6）

export interface ResolvedParams {
  values: Record<string, unknown>;
  /** 每个键的来源档位（诊断） */
  sources: Record<string, string>;
}

export class ParamService {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  /** site → org → global（后者兜底；site = actor 组织链上最近的 site 型组织） */
  async resolve(actor: string, state: IamState | null): Promise<ResolvedParams> {
    const result: ResolvedParams = { values: {}, sources: {} };
    const apply = async (scope: string, scopeKey: string | null, label: string): Promise<void> => {
      const found = await this.db.query<{ key: string; value: unknown }>(
        "select key, value from modu_param where scope = $1 and ($2::text is null or scope_key = $2)",
        [scope, scopeKey],
      );
      for (const row of found.rows) {
        result.values[row.key] = row.value;
        result.sources[row.key] = label;
      }
    };
    await apply("global", null, "global");
    const user = state?.users.find((item) => item.id === actor);
    if (user?.orgId) {
      await apply("org", user.orgId, `org:${user.orgId}`);
      // site：组织链上最近的 site 型组织（含自身）
      const byId = new Map(state?.orgs.map((org) => [org.id, org]) ?? []);
      const chain: string[] = [];
      let cursor = byId.get(user.orgId);
      while (cursor) {
        chain.push(cursor.id);
        cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      }
      // OrgType 的并集里有 "site"（site 型组织：站点/场站）
      const siteOrg = chain
        .map((id) => byId.get(id))
        .find((org) => org?.orgType === ("site" as never));
      if (siteOrg) await apply("site", siteOrg.id, `site:${siteOrg.id}`);
    }
    return result;
  }

  async upsert(scope: string, scopeKey: string | null, key: string, value: unknown, updatedBy: string): Promise<void> {
    if (!["global", "org", "site"].includes(scope)) throw new Error(`非法参数 scope：${scope}`);
    if (scope !== "global" && !scopeKey) throw new Error(`${scope} 档参数必须提供 scopeKey`);
    await this.db.query(
      `insert into modu_param (id, scope, scope_key, key, value, updated_by)
       values ($1, $2, $3, $4, $5::jsonb, $6)
       on conflict (scope, scope_key, key) do update
         set value = $5::jsonb, version = modu_param.version + 1, updated_at = now(), updated_by = $6`,
      [crypto.randomUUID(), scope, scopeKey ?? "", key, JSON.stringify(value ?? null), updatedBy],
    );
  }

  /**
   * 删除一个参数行（回到「未配置」状态，而不是被改成一个显式默认值）。
   * 返回是否真的删掉了一行——没删到应当让调用方看见 404，而不是当成成功。
   */
  async remove(scope: string, scopeKey: string | null, key: string): Promise<boolean> {
    if (!["global", "org", "site"].includes(scope)) throw new Error(`非法参数 scope：${scope}`);
    if (scope !== "global" && !scopeKey) throw new Error(`${scope} 档参数必须提供 scopeKey`);
    const result = await this.db.query("delete from modu_param where scope = $1 and scope_key = $2 and key = $3", [
      scope,
      scopeKey ?? "",
      key,
    ]);
    const affected = (result as unknown as { rowCount?: number; affectedRows?: number });
    // PGlite 的 delete 不总回 rowCount：无该字段时退回「删成功后按存在性再查一次」
    if (typeof affected.rowCount === "number") return affected.rowCount > 0;
    const rest = await this.db.query("select 1 from modu_param where scope = $1 and scope_key = $2 and key = $3", [
      scope,
      scopeKey ?? "",
      key,
    ]);
    return rest.rows.length === 0;
  }
}

// ---------------------------------------------------------------- outbox 投递器（P1#7）

/** 全局 webhook 消费者在投递器内部的伪集成 id（只出现在日志里，不落集成表） */
export const OUTBOX_WEBHOOK_ID = "modu.outbox.webhook";

/** 一次投递拿到的事件（createdAt 供消费方按事件时间对账） */
export interface OutboxEvent {
  id: string;
  name: string;
  payload: unknown;
  createdAt?: string;
}

/**
 * 事件的投递状态（`modu_outbox.delivery_status`）：
 *  - `pending`：待投递（NULL 视同 pending——旧库/旧事件不回填也能被扫到）
 *  - `delivering`：**仅 DSN（真 PG）多实例**：已被某个实例用 `for update skip locked`
 *    认领、正在投递的中间态（`next_attempt_at` 复用为租约到期时刻）。崩溃残留的
 *    delivering 行在租约到期后被重新认领，不会永远卡住。
 *  - `delivered`：已投递（dispatched=1）
 *  - `skipped_no_consumer`：**没有消费者**，标记并记录，**不算失败**（dispatched 保持 0，事件留在表里对账）
 *  - `dead_letter`：重试超上限，人工对账
 */
export type OutboxDeliveryStatus = "pending" | "delivering" | "delivered" | "skipped_no_consumer" | "dead_letter";

export interface OutboxWorkerOptions {
  db: SqlDatabase;
  integrations: IntegrationSpec[];
  /** 投递实现（缺省真 HTTP POST；测试注入零网络桩） */
  deliverFn?: (integration: IntegrationSpec, event: OutboxEvent) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 进程内消费者（P3 审批回调）：返回 handled:false 时继续走集成投递；
   * handled:true 时 ok/error 直接进入同一套重试/死信语义。
   */
  localHandler?: (event: OutboxEvent) => Promise<{ handled: boolean; ok?: boolean; error?: string }>;
  /**
   * 运维级全局消费者（`MODU_OUTBOX_WEBHOOK`）：优先投给声明了 `events` 的集成；
   * 一个都没有时投到这个 URL，而不是把事件丢掉（显式订阅 > 全局兜底）。
   */
  webhookUrl?: string;
  intervalMs?: number;
  maxAttempts?: number;
  /** 单次 HTTP 投递超时（缺省 10s）：外部系统不响应时不能把整轮扫描挂住 */
  deliveryTimeoutMs?: number;
  /**
   * 死信告警出口（`MODU_ALERT_WEBHOOK`，与 Scheduler.alertWebhook 同一口径）。
   *
   * 为什么日志不够：死信意味着「上游持续不可用、事件已放弃重试」，必须人工对账；
   * 日志是「事后去查」，webhook 才是「主动告诉你」。未配时行为不变（只打日志）。
   * 纪律：告警推送失败**绝不影响投递与死信标记**（吞掉并记一行 error）。
   */
  alertWebhook?: string;
  /** 告警 HTTP 实现（测试注入；缺省 globalThis.fetch） */
  fetchImpl?: typeof fetch;
  /** 死信时的进程内回调（可选；指标/审计等非 HTTP 通知口，异常同样吞掉） */
  onDeadLetter?: (event: OutboxEvent, error: string) => void;
  /**
   * SQL 方言（v2.11 ④「outbox 单活」）：
   *  - `pglite`（缺省，开发态单实例）：整表扫描语义**逐字不变**——同库只有一个写者，
   *    加锁只是白付开销；
   *  - `postgres`（DSN 生产态，可能多实例）：认领改成
   *    `update ... where id in (select ... for update skip locked) returning ...`：
   *    两个实例同一轮扫到同一批事件时，后到的那个**跳过已被占用的行**，
   *    于是「双投」在库层面被拦住，而不是靠进程内约定。
   */
  dialect?: "pglite" | "postgres";
  /** postgres 方言单轮认领上限（缺省 100）：一轮别把全表都锁住 */
  claimBatchSize?: number;
  /** postgres 方言投递租约（毫秒，缺省 120s）：过期后 delivering 行可被重新认领 */
  claimLeaseMs?: number;
  /**
   * 出向凭据解析（M2②/L17）：集成声明 `auth`（bearer/apiKey/hmac）时按引用名取值带头。
   * 出站投递是异步路径，SecretStore 三后端（env/file/http）都适用；未传时集成声明了
   * auth 一律按「凭据解析失败」处理（fail closed，不发明明文通道）。
   */
  secrets?: SecretStore;
  /** 日志出口（无消费者跳过、重新排队、投递异常都记这里；缺省静默） */
  log?: (message: string) => void;
}

export interface OutboxTickResult {
  /** 有消费者、真正尝试投递的事件数 */
  attempted: number;
  delivered: number;
  deadLettered: number;
  /** 没有消费者 → 标记 skipped_no_consumer 的事件数（**不是失败**） */
  skipped: number;
}

/** 本轮认领到的一行 outbox 事件（`claimDue` 的返回形状，两种方言同一形状） */
interface OutboxClaimRow {
  id: string;
  name: string;
  payload: unknown;
  attempts: number;
  created_at: unknown;
}

export class OutboxWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private prepared: Promise<void> | null = null;
  private readonly options: OutboxWorkerOptions;
  private readonly maxAttempts: number;
  /** 认领方言（缺省 pglite：单实例开发态保持原有整表扫描语义） */
  private readonly dialect: "pglite" | "postgres";
  private readonly claimBatchSize: number;
  private readonly claimLeaseMs: number;

  constructor(options: OutboxWorkerOptions) {
    this.options = options;
    this.maxAttempts = options.maxAttempts ?? 8;
    this.dialect = options.dialect ?? "pglite";
    this.claimBatchSize = options.claimBatchSize ?? 100;
    this.claimLeaseMs = options.claimLeaseMs ?? 120_000;
  }

  /** 定时器是否在跑（启动自检/测试用；`/health.observability.outboxDelivering` 读它） */
  get started(): boolean {
    return this.timer !== null;
  }

  /** 装配期后注入进程内消费者（CommandService 构造完成后才能拿到 service 自身） */
  setLocalHandler(handler: NonNullable<OutboxWorkerOptions["localHandler"]>): void {
    this.options.localHandler = handler;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        // 定时器回调里绝不能留下未处理的 rejection（Node 会直接终止进程）：
        // 单轮失败只记日志，下一轮照常重试。
        this.options.log?.(`[outbox] 扫描失败（下一轮重试）：${error instanceof Error ? error.message : String(error)}`);
      });
    }, this.options.intervalMs ?? 30_000);
    // 定时器不该把进程钉住：worker 是后台件，CLI/脚本跑完应当自然退出（serve 另有 server 句柄持活）
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * 启动前的接线（`CommandService.create` await 它，失败不拦启动）：
   * 配了全局消费者就把此前 `skipped_no_consumer` 的事件重新排队——否则它们会永远停在 skipped，
   * 「先上线再配 webhook」的部署顺序会静默丢掉第一批事件。
   */
  async rearmSkipped(): Promise<number> {
    if (!this.options.webhookUrl?.trim()) return 0;
    await this.prepare();
    const result = await this.options.db.query<{ id: string }>(
      "update modu_outbox set delivery_status = 'pending' where delivery_status = 'skipped_no_consumer' returning id",
    );
    const count = result.rows.length;
    if (count > 0) {
      this.options.log?.(`[outbox] 已配置 MODU_OUTBOX_WEBHOOK：重新排队 ${count} 条此前 skipped_no_consumer 的事件`);
    }
    return count;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 幂等准备：`delivery_status` 列由投递器自己补（store.ts 迁移只管基础列）。
   * NULL 视同 pending——老库/老事件不需要回填也能被扫描到。
   */
  private prepare(): Promise<void> {
    this.prepared ??= this.options.db
      .query("alter table modu_outbox add column if not exists delivery_status text")
      .then(() => undefined);
    return this.prepared;
  }

  /**
   * 本事件的消费者（按优先级）：
   *  1. 声明了 `events` 的 effect:"write" 集成（项目显式订阅）；
   *  2. 没有 → 配了 `webhookUrl` 就用全局伪集成投到该地址；
   *  3. 仍然没有 → 空数组 = 没有消费者。
   */
  private consumersFor(eventName: string): IntegrationSpec[] {
    const declared = this.options.integrations.filter(
      (integration) => integration.effect === "write" && integration.events?.includes(eventName),
    );
    if (declared.length > 0) return declared;
    const webhookUrl = this.options.webhookUrl?.trim();
    if (!webhookUrl) return [];
    return [
      {
        id: OUTBOX_WEBHOOK_ID,
        kind: "http",
        method: "POST",
        endpoint: webhookUrl,
        effect: "write",
        events: [eventName],
      },
    ];
  }

  /**
   * 集成声明的出向凭据 → 请求头（M2②/L17；workflow-binding.md §10.1-B）：
   *  - `bearer`：`authorization: Bearer <tokenRef 解析值>`（此前投递器不读 auth——
   *    examples/leave 的 integrations 注记与实现不符、真跑会被入向 Bearer 校验 401 的缺口就在这）；
   *  - `apiKey`：`headers[headerName ?? "x-api-key"]`；
   *  - `hmac`：与外部工作流引擎同一信封（webhookSignature.ts，`sha256=<hex(HMAC(secret,"<ts>.<body>"))>`）。
   * 引用值走 SecretStore（env/file/http 三后端，出站是异步路径）；解析失败返回错误串
   * （该次投递失败、attempts 照常累计、下一轮重试），**绝不发空凭据或降级匿名**。
   */
  private async applyAuth(integration: IntegrationSpec, headers: Record<string, string>, bodyText: string): Promise<string | null> {
    const auth = integration.auth;
    if (!auth || auth.type === "none") return null;
    if (auth.type === "hmac") {
      const secret = await this.resolveRef(integration, auth.tokenRef);
      if (!secret.ok) return secret.error;
      const timestamp = Math.floor(Date.now() / 1000).toString();
      headers[DEFAULT_TIMESTAMP_HEADER] = timestamp;
      headers[DEFAULT_SIGNATURE_HEADER] = signWorkflowPayload(secret.value, timestamp, bodyText);
      return null;
    }
    const value = await this.resolveRef(integration, auth.tokenRef);
    if (!value.ok) return value.error;
    if (auth.type === "bearer") headers.authorization = `Bearer ${value.value}`;
    if (auth.type === "apiKey") headers[auth.headerName?.trim() || "x-api-key"] = value.value;
    return null;
  }

  private async resolveRef(integration: IntegrationSpec, ref: string | undefined): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
    if (!ref || ref.trim() === "") return { ok: false, error: `集成 ${integration.id} 声明了凭据但没给 tokenRef 引用名` };
    if (!this.options.secrets) return { ok: false, error: `集成 ${integration.id} 声明了凭据但投递器未接 SecretStore（装配缺失）` };
    const resolved = await this.options.secrets.resolve(ref.trim());
    if (!resolved.ok) return { ok: false, error: `集成 ${integration.id} 凭据解析失败（${ref}）：${resolved.error.code}` };
    return { ok: true, value: resolved.value };
  }

  /** 缺省投递实现：POST `{ name, payload, createdAt }`（集成 endpoint / MODU_OUTBOX_WEBHOOK 同一份） */
  private async httpDeliver(integration: IntegrationSpec, event: OutboxEvent): Promise<{ ok: boolean; error?: string }> {
    const endpoint = (integration.endpoint ?? "").trim();
    if (!endpoint) return { ok: false, error: `集成 ${integration.id} 未配置 endpoint，无法投递` };
    const bodyText = JSON.stringify({ name: event.name, payload: event.payload ?? {}, createdAt: event.createdAt ?? null });
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    const authError = await this.applyAuth(integration, headers, bodyText);
    if (authError) return { ok: false, error: authError };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.deliveryTimeoutMs ?? 10_000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: bodyText,
        signal: controller.signal,
      });
      if (response.ok) return { ok: true };
      const text = await response.text().catch(() => "");
      return { ok: false, error: `HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ""}` };
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      return { ok: false, error: aborted ? "投递超时" : error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 本轮要投递的事件（v2.11 ④「outbox 单活」的库层执行点）。
   *
   *  - **postgres（DSN 生产态）**：`select ... for update skip locked` 认领 +
   *    `update ... returning` 一次做完：被认领的行立刻置 `delivering` 并把
   *    `next_attempt_at` 写成租约到期时刻。第二个实例同轮扫到同一批行时，
   *    锁被占用的行**直接跳过**（`skip locked`），因此「两个实例双投同一事件」
   *    不依赖调度单活锁也拦得住；租约到期后崩溃残留的 `delivering` 行可被重新认领。
   *  - **pglite（开发态单实例）**：保持原有整表扫描语义**逐字不变**——
   *    同库只有一个写者，加锁只白付开销。
   */
  private async claimDue(now: Date): Promise<OutboxClaimRow[]> {
    if (this.dialect === "postgres") {
      const leaseUntil = new Date(now.getTime() + this.claimLeaseMs).toISOString();
      const claimed = await this.options.db.query<OutboxClaimRow>(
        `update modu_outbox
            set delivery_status = 'delivering', next_attempt_at = $2
          where id in (
            select id from modu_outbox
             where dispatched = 0 and dead_letter = false
               and (
                     ((delivery_status is null or delivery_status = 'pending')
                       and (next_attempt_at is null or next_attempt_at <= $1))
                  or (delivery_status = 'delivering' and next_attempt_at < $1)
               )
             order by created_at
                limit $3
               for update skip locked
          )
          returning id, name, payload, attempts, created_at`,
        [now.toISOString(), leaseUntil, this.claimBatchSize],
      );
      return claimed.rows;
    }
    const due = await this.options.db.query<OutboxClaimRow>(
      `select id, name, payload, attempts, created_at from modu_outbox
        where dispatched = 0 and dead_letter = false
          and (delivery_status is null or delivery_status = 'pending')
          and (next_attempt_at is null or next_attempt_at <= $1)
        order by created_at`,
      [now.toISOString()],
    );
    return due.rows;
  }

  /** 单轮扫描：到期未投递事件 → 逐消费者投递 → 成功 dispatched=1 / 失败退避 / 超限死信 / 无消费者跳过 */
  async tick(now = new Date()): Promise<OutboxTickResult> {
    if (this.running) return { attempted: 0, delivered: 0, deadLettered: 0, skipped: 0 };
    this.running = true;
    let attempted = 0;
    let delivered = 0;
    let deadLettered = 0;
    let skipped = 0;
    try {
      await this.prepare();
      const due = { rows: await this.claimDue(now) };
      for (const event of due.rows) {
        const createdAt = event.created_at instanceof Date ? event.created_at.toISOString() : String(event.created_at ?? "");
        const delivery: OutboxEvent = { id: event.id, name: event.name, payload: event.payload, createdAt };
        let localHandled = false;
        let localOk = true;
        let localError: string | undefined;
        if (this.options.localHandler) {
          const local = await this.options.localHandler(delivery);
          if (local.handled) {
            localHandled = true;
            localOk = local.ok ?? true;
            localError = local.error;
          }
        }
        const consumers = localHandled ? [] : this.consumersFor(event.name);
        if (!localHandled && consumers.length === 0) {
          /*
           * 没有消费者：标记 + 记录，**不算失败**（不进 attempts、不进死信）。
           * dispatched 故意保持 0——事件继续留在表里对账；配上 MODU_OUTBOX_WEBHOOK 后
           * start() 会把它重新排队。人工重新武装：
           *   update modu_outbox set delivery_status = 'pending' where delivery_status = 'skipped_no_consumer'
           */
          skipped += 1;
          await this.options.db.query("update modu_outbox set delivery_status = 'skipped_no_consumer' where id = $1", [event.id]);
          this.options.log?.(`[outbox] 事件 ${event.name}#${event.id} 无消费者 → delivered=noop（skipped_no_consumer），不算失败`);
          continue;
        }
        attempted += 1;
        let allOk = localHandled ? localOk : true;
        let lastError: string | undefined = localError;
        for (const integration of consumers) {
          const outcome = this.options.deliverFn
            ? await this.options.deliverFn(integration, delivery)
            : await this.httpDeliver(integration, delivery);
          if (outcome.ok) continue;
          allOk = false;
          lastError = outcome.error ?? "投递失败";
        }
        if (allOk) {
          delivered += 1;
          await this.options.db.query(
            "update modu_outbox set dispatched = 1, delivery_status = 'delivered', last_error = null, next_attempt_at = null where id = $1",
            [event.id],
          );
          continue;
        }
        const attempts = Number(event.attempts) + 1;
        if (attempts >= this.maxAttempts) {
          deadLettered += 1;
          const deadError = lastError ?? "投递失败";
          // 先落死信标记：告警/日志再出问题也不能改变「事件已被放弃重试」这个事实
          await this.options.db.query(
            "update modu_outbox set attempts = $2, last_error = $3, dead_letter = true, delivery_status = 'dead_letter' where id = $1",
            [event.id, attempts, lastError ?? null],
          );
          this.options.log?.(
            `[outbox] !!! 死信 !!! 事件 ${event.name}#${event.id} 重试 ${attempts} 次仍失败` +
              `（最后错误：${deadError}），已标记 dead_letter，需人工对账`,
          );
          this.emitDeadLetter(delivery, deadError, attempts, now);
        } else {
          const backoffMs = 30_000 * 2 ** attempts; // 指数退避：30s、1m、2m…
          await this.options.db.query(
            "update modu_outbox set attempts = $2, last_error = $3, next_attempt_at = $4, delivery_status = 'pending' where id = $1",
            [event.id, attempts, lastError ?? null, new Date(now.getTime() + backoffMs).toISOString()],
          );
        }
      }
    } finally {
      this.running = false;
    }
    return { attempted, delivered, deadLettered, skipped };
  }

  /**
   * 死信告警（`kind:"outbox.dead_letter"`）。
   *
   * 纪律（与 Scheduler.emitAlert 同口径，但对象是投递器）：
   *  - **只在死信时**发：普通失败重试、`skipped_no_consumer` 都不发——上游一次故障会按
   *    重试轮次刷屏，真死信反而被淹没；
   *  - 推送失败绝不影响投递与死信标记：死信标记已先落库，这里只 catch 后记一行 error；
   *  - fire-and-forget：告警端点慢/挂不能把本轮其它事件的投递拖住。
   */
  private emitDeadLetter(event: OutboxEvent, error: string, attempts: number, at: Date): void {
    // 进程内回调先给：配没配 webhook 都应能观测到死信（指标/审计等）
    try {
      this.options.onDeadLetter?.(event, error);
    } catch (hookError) {
      console.error(`[outbox] onDeadLetter 回调失败：${hookError instanceof Error ? hookError.message : String(hookError)}`);
    }
    const url = this.options.alertWebhook ?? process.env.MODU_ALERT_WEBHOOK;
    if (!url) return;
    const fetcher = this.options.fetchImpl ?? globalThis.fetch;
    if (!fetcher) return;
    // 只带定位字段，不带 payload：告警通道不该是业务数据的外泄面
    const body = JSON.stringify({
      kind: "outbox.dead_letter",
      source: "modu-outbox",
      eventId: event.id,
      eventName: event.name,
      attempts,
      error,
      at: at.toISOString(),
    });
    void Promise.resolve()
      .then(() => fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body }))
      .catch((pushError: unknown) => {
        const message = `[outbox] 死信告警推送失败 url=${url}：${pushError instanceof Error ? pushError.message : String(pushError)}`;
        if (this.options.log) this.options.log(message);
        else console.error(message);
      });
  }
}

// ---------------------------------------------------------------- 调度器（P1#8）

export interface ScheduleEntry {
  id: string;
  /** 间隔（分钟）；与 cron 二选一 */
  everyMinutes?: number;
  /** 5 段标准 cron（分 时 日 月 周）；与 everyMinutes 二选一 */
  cron?: string;
  /** IANA 时区（如 "Asia/Shanghai"）；缺省按运行环境本地时区 */
  timeZone?: string;
  command: string;
  input?: Record<string, unknown>;
  /** 定时身份（命令级权限码照常判定） */
  actor: string;
  /**
   * 进程停机期间错过的 cron 窗口是否补跑（缺省 false）。
   *
   * 为什么默认关：补跑是**有副作用的决定**。日结/月结这类「错过就要补」的调度需要它；
   * 而「每 5 分钟采集一次」的调度补跑只会灌进一堆过期数据。默认关 = 不替用户做危险决定，
   * 需要补的条目显式写 `catchUp: true`。
   *
   * 只对 `cron` 生效（`everyMinutes` 是相对间隔，没有「窗口」概念可补）。
   */
  catchUp?: boolean;
  /** 补跑最多回溯多少个窗口（缺省 1；防止停机一周后一口气跑 10080 次） */
  catchUpMax?: number;
  /** 依赖的另一条调度：它上次没成功时本条跳过（不做隐式重试） */
  after?: string;
}

// ------------------------------------------------------------ cron 最小实现（零依赖）

/** 已展开的 cron 集合（分/时/日/月/周；周 0=周日，7 归一为 0） */
export interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  /** 日字段是否被限定（非 *）：Vixie 语义下日/周同时限定时取「或」 */
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
  /** 归一后的表达式原文 */
  expression: string;
}

/**
 * 解析单段 cron 字段，支持 `*`、`*​/n`、`a`、`a,b`、`a-b`、`a-b/n` 与 `a/n`。
 * 越界、空段、非法步长一律返回 null（调用方据此拒绝该条调度）。
 */
function parseCronField(raw: string, min: number, max: number): number[] | null {
  if (raw === "") return null;
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    if (part === "") return null;
    const [rangePart, stepPart, ...rest] = part.split("/");
    if (rest.length > 0 || rangePart === undefined) return null;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (step <= 0) return null;
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [low, high, ...more] = rangePart.split("-");
      if (more.length > 0 || !/^\d+$/.test(low ?? "") || !/^\d+$/.test(high ?? "")) return null;
      start = Number(low);
      end = Number(high);
    } else {
      if (!/^\d+$/.test(rangePart)) return null;
      start = Number(rangePart);
      end = stepPart === undefined ? start : max;
    }
    if (start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return [...values].sort((left, right) => left - right);
}

/** 解析 5 段标准 cron；非法表达式返回 null（不抛错，便于装载时跳过） */
export function parseCron(expression: string): CronSpec | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteField, hourField, dayOfMonthField, monthField, dayOfWeekField] = fields as [string, string, string, string, string];
  const minutes = parseCronField(minuteField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const daysOfMonth = parseCronField(dayOfMonthField, 1, 31);
  const months = parseCronField(monthField, 1, 12);
  // 周日既可写 0 也可写 7；先按 0–7 解析再归一
  const rawDaysOfWeek = parseCronField(dayOfWeekField, 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !rawDaysOfWeek) return null;
  const daysOfWeek = [...new Set(rawDaysOfWeek.map((day) => (day === 7 ? 0 : day)))].sort((left, right) => left - right);
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayOfMonthRestricted: dayOfMonthField !== "*",
    dayOfWeekRestricted: dayOfWeekField !== "*",
    expression: fields.join(" "),
  };
}

/** IANA 时区是否被运行时接受 */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** 某时刻在指定时区下的日历字段（缺省时区 = 进程本地时区） */
export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0=周日 … 6=周六 */
  weekday: number;
}

export function zonedParts(at: Date, timeZone?: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const fields: Record<string, string> = {};
  for (const part of formatter.formatToParts(at)) {
    if (part.type !== "literal") fields[part.type] = part.value;
  }
  const year = Number(fields.year);
  const month = Number(fields.month);
  const day = Number(fields.day);
  // 部分引擎在 hour12:false 下把午夜格式化为 "24"
  const hour = Number(fields.hour) % 24;
  const minute = Number(fields.minute);
  // 星期由该时区下的日历日反推，避免依赖 locale 的星期名
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, weekday };
}

/** 该时刻是否命中 cron（按时区换算本地分钟；Vixie 日/周「或」语义） */
export function cronMatches(spec: CronSpec, at: Date, timeZone?: string): boolean {
  const parts = zonedParts(at, timeZone);
  if (!spec.minutes.includes(parts.minute)) return false;
  if (!spec.hours.includes(parts.hour)) return false;
  if (!spec.months.includes(parts.month)) return false;
  const dayOfMonthHit = spec.daysOfMonth.includes(parts.day);
  const dayOfWeekHit = spec.daysOfWeek.includes(parts.weekday);
  return spec.dayOfMonthRestricted && spec.dayOfWeekRestricted
    ? dayOfMonthHit || dayOfWeekHit
    : dayOfMonthHit && dayOfWeekHit;
}

/** cronMatches 的表达式入口（表达式非法时恒为 false） */
export function cronMatchesExpression(expression: string, at: Date, timeZone?: string): boolean {
  const spec = parseCron(expression);
  return spec === null ? false : cronMatches(spec, at, timeZone);
}

export function loadSchedules(projectDir?: string): ScheduleEntry[] {
  if (!projectDir) return [];
  const file = path.join(projectDir, ".modu", "schedules.json");
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  return Array.isArray(parsed) ? (parsed as ScheduleEntry[]) : [];
}

/** 单次 tick 的运行状态（诊断 / 端点可见） */
export interface ScheduleStatus {
  id: string;
  /** 最近一次触发的时刻（ISO；从未运行为 null） */
  lastRunAt: string | null;
  /** 最近一次结果；从未运行为 null */
  lastStatus: "ok" | "error" | null;
  /** 连续失败次数（成功即清零） */
  consecutiveFailures: number;
  /** 最近一次的错误码（error.name 归一；无错误为 null） */
  lastErrorCode: string | null;
  /** 连续失败达阈值后停摆（不再触发） */
  stopped: boolean;
  /** 命中的触发方式与表达式（诊断） */
  trigger: "interval" | "cron";
  /** 上次停机时刻（补跑基准；无则 null） */
  lastDownAt: string | null;
  /** 因依赖未成功而跳过时的原因（诊断） */
  lastSkipReason?: string | null;
  /** 已补跑的窗口数（诊断：补跑是否真的发生过） */
  catchUpRuns: number;
  /** 最近一次补跑的时间点清单（最多保留 5 个，够核对就行） */
  catchUpWindows: string[];
}

export interface SchedulerOptions {
  /** 连续失败达该次数即停摆该条调度（缺省 3） */
  maxConsecutiveFailures?: number;
  /** cron 模式的扫描间隔（毫秒；缺省 30s，按分钟边界命中） */
  cronTickMs?: number;
  /** 时钟注入（测试确定性；缺省 new Date()） */
  now?: () => Date;
  /** 失败告警出口（缺省 console.error + console.warn） */
  onFailure?: (status: ScheduleStatus, error: unknown) => void;
  onStop?: (status: ScheduleStatus) => void;
  /**
   * 外部告警出口（P1：`MODU_ALERT_WEBHOOK`）。失败与停摆都会推一条 JSON 过去。
   *
   * 为什么日志不够：调度在**后台**失败，没人盯着 stdout。日志是「去查得到」，
   * webhook 是「主动告诉你」——后者才是告警。推送失败绝不影响调度本身（吞掉并记一条日志）。
   */
  alertWebhook?: string;
  /** 告警 HTTP 实现（测试注入；缺省 globalThis.fetch） */
  fetchImpl?: typeof fetch;
  /** 上次停机时刻（补跑基准；缺省读 `MODU_SCHEDULE_LAST_DOWN_AT` 环境变量） */
  lastDownAt?: Date | null;
}

/** 失败错误码：优先 err.code / err.name，全部缺失时归一为 "UNKNOWN" */
export function errorCodeOf(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; name?: unknown };
    if (typeof record.code === "string" && record.code) return record.code;
    if (typeof record.name === "string" && record.name) return record.name;
  }
  return "UNKNOWN";
}

export class Scheduler {
  private timers = new Map<string, ReturnType<typeof setInterval>>();
  private running = new Set<string>();
  private readonly cronTickers = new Map<string, { spec: CronSpec; timer: ReturnType<typeof setInterval> }>();
  private readonly entries: ScheduleEntry[];
  private readonly invoke: (entry: ScheduleEntry) => Promise<void>;
  private readonly options: SchedulerOptions;
  private readonly statuses = new Map<string, ScheduleStatus>();
  private lastCronMinute = new Map<string, number>();

  constructor(entries: ScheduleEntry[], invoke: (entry: ScheduleEntry) => Promise<void>, options: SchedulerOptions = {}) {
    this.entries = entries;
    this.invoke = invoke;
    this.options = options;
    for (const entry of entries) this.statuses.set(entry.id, this.initialStatus(entry));
  }

  private initialStatus(entry: ScheduleEntry): ScheduleStatus {
    return {
      id: entry.id,
      lastRunAt: null,
      lastStatus: null,
      consecutiveFailures: 0,
      lastErrorCode: null,
      stopped: false,
      trigger: typeof entry.cron === "string" && entry.cron.trim() !== "" ? "cron" : "interval",
      lastDownAt: null,
      lastSkipReason: null,
      catchUpRuns: 0,
      catchUpWindows: [],
    };
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  start(): void {
    for (const entry of this.entries) {
      if (this.timers.has(entry.id) || this.cronTickers.has(entry.id)) continue;
      const cronText = typeof entry.cron === "string" ? entry.cron.trim() : "";
      if (cronText !== "") {
        const spec = parseCron(cronText);
        if (!spec) {
          // 非法 cron 不静默：报错并保留条目（stopped 便于 /api 侧核对）
          const status = this.statuses.get(entry.id)!;
          status.lastErrorCode = "INVALID_CRON";
          status.stopped = true;
          this.emitFailure(status, new Error(`cron 表达式非法：${entry.cron}`));
          continue;
        }
        if (entry.timeZone !== undefined && !isValidTimeZone(entry.timeZone)) {
          const status = this.statuses.get(entry.id)!;
          status.lastErrorCode = "INVALID_TIME_ZONE";
          status.stopped = true;
          this.emitFailure(status, new Error(`IANA 时区非法：${entry.timeZone}`));
          continue;
        }
        const tickMs = this.options.cronTickMs ?? 30_000;
        // 补跑：进程刚起来时，把停机期间错过的窗口补上（仅显式 catchUp: true）
        void this.catchUpMissed(entry, spec);
        const timer = setInterval(() => {
          void this.tickCron(entry, spec);
        }, tickMs);
        // 不阻塞进程退出（命令行/测试场景）
        timer.unref?.();
        this.cronTickers.set(entry.id, { spec, timer });
        continue;
      }
      const everyMinutes = Number(entry.everyMinutes);
      if (!Number.isFinite(everyMinutes) || everyMinutes <= 0) continue;
      const timer = setInterval(() => {
        void this.tickEntry(entry);
      }, everyMinutes * 60_000);
      timer.unref?.();
      this.timers.set(entry.id, timer);
    }
  }

  stop(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    for (const { timer } of this.cronTickers.values()) clearInterval(timer);
    this.cronTickers.clear();
    this.lastCronMinute.clear();
  }

  /** 手动触发（端点用；同一入口 → source:"timer"；失败仍向上抛，同时记入状态） */
  async runNow(entry: ScheduleEntry): Promise<void> {
    const outcome = await this.execute(entry);
    if (!outcome.ok) throw outcome.error;
  }

  /** cron 扫描：同一分钟内只触发一次，避免 tick 抖动重复执行 */
  private async tickCron(entry: ScheduleEntry, spec: CronSpec): Promise<void> {
    const status = this.statuses.get(entry.id);
    if (!status || status.stopped) return;
    const at = this.now();
    if (!cronMatches(spec, at, entry.timeZone)) return;
    const minuteKey = Math.floor(at.getTime() / 60_000);
    if (this.lastCronMinute.get(entry.id) === minuteKey) return;
    this.lastCronMinute.set(entry.id, minuteKey);
    await this.tickEntry(entry);
  }

  /** 单次执行：单飞 + 记录 lastRunAt/lastStatus/consecutiveFailures + 连续失败停摆 */
  private async tickEntry(entry: ScheduleEntry): Promise<void> {
    await this.execute(entry);
  }

  /** 成功后触发依赖链；深度上限防配置环（校验器另有环检测，这里运行期兜底） */
  private async runDependents(parentId: string, visited: Set<string>, depth: number): Promise<void> {
    if (depth >= 16) return;
    for (const entry of this.entries) {
      if (entry.after !== parentId || visited.has(entry.id)) continue;
      visited.add(entry.id);
      await this.execute(entry);
    }
  }

  /** 执行核心（返回结果而不抛，便于 runNow 决定是否上抛） */
  private async execute(entry: ScheduleEntry): Promise<{ ok: true } | { ok: false; error: unknown }> {
    const status = this.statuses.get(entry.id) ?? this.initialStatus(entry);
    this.statuses.set(entry.id, status);
    if (status.stopped) return { ok: true };
    if (entry.after !== undefined) {
      const dependency = this.statuses.get(entry.after);
      if (!dependency) {
        status.lastSkipReason = `SCHEDULE_DEPENDENCY_MISSING：${entry.after}`;
        return { ok: true };
      }
      if (dependency.lastStatus !== "ok") {
        status.lastSkipReason = `SCHEDULE_DEPENDENCY_WAIT：${entry.after} 上次未成功`;
        return { ok: true };
      }
    }
    status.lastSkipReason = null;
    if (this.running.has(entry.id)) return { ok: true }; // 单飞：上一轮没跑完不叠加
    this.running.add(entry.id);
    status.lastRunAt = this.now().toISOString();
    try {
      await this.invoke(entry);
      status.lastStatus = "ok";
      status.consecutiveFailures = 0;
      status.lastErrorCode = null;
      /*
       * 依赖链：成功后自动触发 after 指向本条的调度（按 entries 顺序、深度有界）。
       * 失败不触发——依赖方保持等待，下一轮自己再判；自动重试留给调度间隔。
       */
      await this.runDependents(entry.id, new Set([entry.id]), 0);
      return { ok: true };
    } catch (error) {
      status.lastStatus = "error";
      status.consecutiveFailures += 1;
      status.lastErrorCode = errorCodeOf(error);
      this.emitFailure(status, error);
      const limit = this.options.maxConsecutiveFailures ?? 3;
      if (status.consecutiveFailures >= limit) {
        status.stopped = true;
        this.stopEntry(entry.id);
        this.emitStop(status, error);
      }
      return { ok: false, error };
    } finally {
      this.running.delete(entry.id);
    }
  }

  /**
   * 补跑停机期间错过的 cron 窗口（P1）。
   *
   * 只在**启动时**补一次，且只在条目显式 `catchUp: true` 时补——理由见 `ScheduleEntry.catchUp`。
   *
   * 窗口枚举：从 `lastDownAt` 起按分钟走到「现在」，取出命中 cron 的时刻，
   * 取**最近 `catchUpMax` 个**（缺省 1）。只补最近的是刻意的：把停机一周的 10080 个窗口
   * 全跑一遍，对业务不是「补数据」而是「灌垃圾」。
   *
   * 幂等：补跑走的是同一个 `execute`（同一条 invoke），命令自身的 `idempotentBy`
   * 仍然生效——补跑不会绕过幂等。
   */
  private async catchUpMissed(entry: ScheduleEntry, spec: CronSpec): Promise<void> {
    if (entry.catchUp !== true) return;
    const status = this.statuses.get(entry.id);
    if (!status) return;
    const lastDown = this.options.lastDownAt ?? this.readLastDownFromEnv();
    if (!lastDown) return;
    status.lastDownAt = lastDown.toISOString();

    const now = this.now();
    if (lastDown.getTime() >= now.getTime()) return;
    const max = Math.max(1, Math.min(Number(entry.catchUpMax ?? 1) || 1, 60));

    // 逐分钟扫（上限 7 天，防一条错配置把启动拖死）
    const windowMs = 60_000;
    const span = Math.min(now.getTime() - lastDown.getTime(), 7 * 24 * 60 * 60 * 1000);
    const hits: Date[] = [];
    for (let offset = windowMs; offset <= span; offset += windowMs) {
      const at = new Date(lastDown.getTime() + offset);
      if (cronMatches(spec, at, entry.timeZone)) hits.push(at);
    }
    const targets = hits.slice(-max);
    if (targets.length === 0) return;
    this.emitAlert({
      kind: "schedule.catchup",
      schedule: entry.id,
      command: entry.command,
      missedWindows: hits.length,
      catchingUp: targets.length,
      since: lastDown.toISOString(),
      windows: targets.map((at) => at.toISOString()),
    });
    for (const at of targets) {
      if (status.stopped) break;
      status.catchUpWindows = [...status.catchUpWindows.slice(-4), at.toISOString()];
      await this.execute(entry);
      status.catchUpRuns += 1;
    }
  }

  private readLastDownFromEnv(): Date | null {
    const raw = process.env.MODU_SCHEDULE_LAST_DOWN_AT;
    if (!raw) return null;
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  /**
   * 推一条告警（`MODU_ALERT_WEBHOOK`）。
   *
   * 纪律：**推送失败绝不影响调度**（吞掉错误），但要在本地留一行 error——
   * 「告警系统自己挂了」不能变成「业务也挂了」，也不能变成「什么都没记录」。
   */
  private emitAlert(payload: Record<string, unknown>): void {
    const url = this.options.alertWebhook ?? process.env.MODU_ALERT_WEBHOOK;
    if (!url) return;
    const body = JSON.stringify({ ...payload, at: this.now().toISOString(), source: "modu-scheduler" });
    const fetcher = this.options.fetchImpl ?? globalThis.fetch;
    if (!fetcher) return;
    void Promise.resolve()
      .then(() => fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body }))
      .catch((error: unknown) => {
        console.error(`[scheduler] 告警推送失败 url=${url}：${error instanceof Error ? error.message : String(error)}`);
      });
  }

  /** 停掉单条调度的计时器（interval 与 cron 都摘） */
  private stopEntry(id: string): void {
    const intervalTimer = this.timers.get(id);
    if (intervalTimer) {
      clearInterval(intervalTimer);
      this.timers.delete(id);
    }
    const cronTicker = this.cronTickers.get(id);
    if (cronTicker) {
      clearInterval(cronTicker.timer);
      this.cronTickers.delete(id);
    }
  }

  private emitFailure(status: ScheduleStatus, error: unknown): void {
    this.emitAlert({
      kind: "schedule.failure",
      schedule: status.id,
      errorCode: status.lastErrorCode ?? errorCodeOf(error),
      consecutiveFailures: status.consecutiveFailures,
      message: error instanceof Error ? error.message : String(error),
    });
    if (this.options.onFailure) {
      this.options.onFailure(status, error);
      return;
    }
    console.error(
      `[scheduler] 调度失败 schedule=${status.id} code=${status.lastErrorCode ?? errorCodeOf(error)} ` +
        `consecutiveFailures=${status.consecutiveFailures} at=${status.lastRunAt ?? "n/a"}`,
      error,
    );
  }

  private emitStop(status: ScheduleStatus, error: unknown): void {
    this.emitAlert({
      kind: "schedule.stopped",
      schedule: status.id,
      errorCode: status.lastErrorCode ?? errorCodeOf(error),
      consecutiveFailures: status.consecutiveFailures,
      message: `连续失败 ${status.consecutiveFailures} 次，已停止该条调度，需人工介入`,
    });
    if (this.options.onStop) {
      this.options.onStop(status);
      return;
    }
    console.warn(
      `[scheduler] !!! 调度停摆 !!! schedule=${status.id} code=${status.lastErrorCode ?? errorCodeOf(error)} ` +
        `连续失败 ${status.consecutiveFailures} 次，已停止该条调度，需人工介入`,
    );
  }

  /** 全部调度状态（端点/运维面可见） */
  status(): ScheduleStatus[] {
    return this.entries.map((entry) => ({ ...(this.statuses.get(entry.id) ?? this.initialStatus(entry)) }));
  }

  get ids(): string[] {
    return this.entries.map((entry) => entry.id);
  }
}

// ---------------------------------------------------------------- 导入（P1#9）

/** 极简 CSV：首行表头；支持双引号包裹与转义；值均为字符串（由命令语义决定数值转换） */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inQuotes) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else field += char;
      continue;
    }
    if (char === '"') inQuotes = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += char;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return [];
  const headers = rows[0]!;
  return rows.slice(1).map((cells) => Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? ""])));
}

export interface ImportSummary {
  total: number;
  ok: number;
  failed: number;
  errors: Array<{ row: number; error: { code?: string; message: string } }>;
  /** 可直接下载/落盘的错误文件（CSV；公式注入防护同导出） */
  errorsCsv: string;
}

/** 逐行调同一命令（幂等可重放；部分成功不回滚——§3.4.8 四来源之一） */
export async function runImport(
  rows: Array<Record<string, unknown>>,
  invoke: (input: Record<string, unknown>) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }>,
): Promise<ImportSummary> {
  const summary: ImportSummary = { total: rows.length, ok: 0, failed: 0, errors: [], errorsCsv: "" };
  for (const [index, row] of rows.entries()) {
    const result = await invoke(row);
    if (result.ok) summary.ok += 1;
    else {
      summary.failed += 1;
      summary.errors.push({ row: index + 1, error: { code: result.error?.code, message: result.error?.message ?? "执行失败" } });
    }
  }
  const escape = (value: string): string => {
    const guarded = /^[=+\-@]/.test(value) ? `'${value}` : value;
    return /[",\n\r]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
  };
  summary.errorsCsv = [
    "row,code,message",
    ...summary.errors.map((item) => [String(item.row), escape(item.error.code ?? ""), escape(item.error.message)].join(",")),
  ].join("\r\n");
  return summary;
}

// ---------------------------------------------------------------- 对账 worker（M2③/L17）

/**
 * 对账条目（`.modu/reconcile.json`；workflow-binding.md §10.1-C）：
 * webhook 只是**叫醒铃**——投递丢失/迟到/未签名都不影响正确性，权威状态由轮询引擎收敛。
 * 一条 = 「哪张业务表的哪一列是投影状态、拿哪个列里的 instance id 去问哪个集成」。
 */
export interface ReconcileEntrySpec {
  /** 条目 id（诊断与 /health 展示） */
  id: string;
  /** integrations.json 里的 kind:"http" 集成 id；endpoint 必须含 `{instanceId}` 占位 */
  integration: string;
  /** 业务真表（`modu_app.<table>`，必须是 models.json 声明过的表） */
  model: string;
  /** 投影状态列（外部引擎六值枚举：running/completed/rejected/withdrawn/cancelled/failed） */
  stateField: string;
  /** 存引擎 instance id 的列（挂接键——workflow-binding.md §2.2：不依赖 businessKey 反查） */
  instanceField: string;
  /** 视为在途的本地状态值（缺省 ["running"]）；只有这些行会被轮询 */
  pendingStates?: string[];
  /** 远端状态的点路径（缺省 "summary.status"——引擎 InstanceDetail 的 summary.status） */
  remoteStatusPath?: string;
  /** ISO 时间列：提供才启用「超龄才轮询」过滤（缺省关——全量在途行每轮都问，宁多问不漏收） */
  sinceField?: string;
  /** 超龄阈值（秒，缺省 600）：仅 sinceField 提供时生效 */
  olderThanSeconds?: number;
  note?: string;
}

const RECONCILE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const RECONCILE_TABLE_RE = /^modu_app\.[a-z_][a-z0-9_]*$/;
const RECONCILE_COLUMN_RE = /^[a-z_][a-z0-9_]*$/;
const RECONCILE_PATH_RE = /^[A-Za-z_$][A-Za-z0-9_.$]*$/;
/** 单条目单轮轮询上限：防大表把对账变成全量爬库（宁 可分几轮收敛） */
const RECONCILE_ROW_CAP = 200;

/** 校验并归一 reconcile.json 的一个条目；返回错误信息数组（空 = 合法） */
export function validateReconcileEntry(raw: unknown, seen: Set<string>): { spec?: ReconcileEntrySpec; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["reconcile 条目必须是对象"] };
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === "string" ? entry.id : "";
  if (!RECONCILE_ID_RE.test(id)) errors.push(`reconcile[].id 必须是小写字母/数字/连字符：${String(entry.id)}`);
  if (seen.has(id)) errors.push(`reconcile[].id 重复：${id}`);
  seen.add(id);
  const integration = typeof entry.integration === "string" ? entry.integration.trim() : "";
  if (!integration) errors.push(`reconcile[${id}].integration 必须引用 integrations.json 的 kind:"http" 集成 id`);
  const model = typeof entry.model === "string" ? entry.model.trim() : "";
  if (!RECONCILE_TABLE_RE.test(model)) errors.push(`reconcile[${id}].model 必须是 modu_app.<table>，实际：${model}`);
  const stateField = typeof entry.stateField === "string" ? entry.stateField.trim() : "";
  if (!RECONCILE_COLUMN_RE.test(stateField)) errors.push(`reconcile[${id}].stateField 必须是列名：${String(entry.stateField)}`);
  const instanceField = typeof entry.instanceField === "string" ? entry.instanceField.trim() : "";
  if (!RECONCILE_COLUMN_RE.test(instanceField)) errors.push(`reconcile[${id}].instanceField 必须是列名：${String(entry.instanceField)}`);
  let pendingStates: string[] | undefined;
  if (entry.pendingStates !== undefined) {
    if (!Array.isArray(entry.pendingStates) || entry.pendingStates.length === 0 || !entry.pendingStates.every((s) => typeof s === "string" && s.trim() !== "")) {
      errors.push(`reconcile[${id}].pendingStates 必须是非空字符串数组`);
    } else {
      pendingStates = (entry.pendingStates as string[]).map((s) => s.trim());
    }
  }
  let remoteStatusPath: string | undefined;
  if (entry.remoteStatusPath !== undefined) {
    const p = typeof entry.remoteStatusPath === "string" ? entry.remoteStatusPath.trim().replace(/^\$\.?/, "") : "";
    if (!RECONCILE_PATH_RE.test(p)) errors.push(`reconcile[${id}].remoteStatusPath 必须是点路径（如 summary.status）：${String(entry.remoteStatusPath)}`);
    else remoteStatusPath = p;
  }
  let sinceField: string | undefined;
  if (entry.sinceField !== undefined) {
    const s = typeof entry.sinceField === "string" ? entry.sinceField.trim() : "";
    if (!RECONCILE_COLUMN_RE.test(s)) errors.push(`reconcile[${id}].sinceField 必须是列名：${String(entry.sinceField)}`);
    else sinceField = s;
  }
  let olderThanSeconds: number | undefined;
  if (entry.olderThanSeconds !== undefined) {
    const n = typeof entry.olderThanSeconds === "number" ? Math.floor(entry.olderThanSeconds) : NaN;
    if (!Number.isFinite(n) || n <= 0) errors.push(`reconcile[${id}].olderThanSeconds 必须是正整数（秒）`);
    else olderThanSeconds = n;
  }
  if (errors.length > 0) return { errors };
  return {
    spec: {
      id,
      integration,
      model,
      stateField,
      instanceField,
      ...(pendingStates ? { pendingStates } : {}),
      ...(remoteStatusPath ? { remoteStatusPath } : {}),
      ...(sinceField ? { sinceField } : {}),
      ...(olderThanSeconds !== undefined ? { olderThanSeconds } : {}),
      ...(typeof entry.note === "string" ? { note: entry.note } : {}),
    },
    errors: [],
  };
}

/** 读 .modu/reconcile.json（裸数组与 { version, entries: [...] } 信封两种形态都收） */
export function loadReconcile(projectDir: string | undefined): { entries: ReconcileEntrySpec[]; errors: string[] } {
  if (!projectDir) return { entries: [], errors: [] };
  const file = path.join(projectDir, ".modu", "reconcile.json");
  if (!existsSync(file)) return { entries: [], errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { entries: [], errors: [`reconcile.json 解析失败：${error instanceof Error ? error.message : String(error)}`] };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown>)?.entries)
      ? ((parsed as Record<string, unknown>).entries as unknown[])
      : undefined;
  if (!list) return { entries: [], errors: ["reconcile.json 必须是数组或 { entries: [...] } 信封"] };
  const seen = new Set<string>();
  const entries: ReconcileEntrySpec[] = [];
  const errors: string[] = [];
  for (const [index, item] of list.entries()) {
    const verdict = validateReconcileEntry(item, seen);
    if (verdict.spec) entries.push(verdict.spec);
    errors.push(...verdict.errors.map((message) => `reconcile[${index}]: ${message}`));
  }
  return { entries, errors };
}

/** 对账单条目的运行状态（/health 暴露；lastError 非空即「未对账」的可观测形态） */
export interface ReconcileEntryStatus {
  id: string;
  lastRunAt: string | null;
  lastError: string | null;
  /** 最近一轮：轮询的行数 / 收敛更新的行数 / 引擎不可达的行数 */
  lastChecked: number;
  lastUpdated: number;
  lastUnreachable: number;
}

export interface ReconcileTickResult {
  checked: number;
  updated: number;
  unreachable: number;
  /** 本地状态已不在 pending（并发流转过）→ 放弃本次回写 */
  superseded: number;
}

export interface ReconcileWorkerOptions {
  /** 项目库（modu_app.*）；无项目模型时 undefined（worker 不可用，只报配置错误） */
  db?: SqlDatabase;
  entries: ReconcileEntrySpec[];
  integrations: IntegrationSpec[];
  /** models.json 声明的真表索引（buildTableIndex 产物；列白名单二次收敛用） */
  declaredTables: ReadonlyMap<string, { schema: string; table: string; columns: ReadonlySet<string> }>;
  secrets?: SecretStore;
  fetchImpl?: typeof fetch;
  /** 扫描间隔（缺省 60s） */
  intervalMs?: number;
  /** 单次 HTTP 超时（缺省 10s） */
  timeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * 对账 worker（M2③/L17）：扫投影状态列「在途」的行 → 按行轮询引擎权威状态 → 收敛本地投影列。
 *
 * 纪律（workflow-binding.md §10.1-C）：
 *  - 只碰 pending 行；回写带 `WHERE stateField = <选中时的本地值>` 守卫——本地在轮询期间
 *    发生了流转（回传命令已改）就以本地为准，绝不拿旧轮询结果盖新状态；
 *  - 引擎不可达 → **不改状态**（保持「未对账」的可观测形态：/health 的 entry.lastError），
 *    绝不标「无信号」，也绝不猜终态；
 *  - 凭据走 SecretStore（出站异步路径）；认证只支持 bearer/apiKey——对账是 GET，
 *    没有请求体可签，hmac 集成在装配期报错（引擎 API 本来就是 bearer）；
 *  - 跟随调度单活锁：只有 leader 实例启动（装配层负责），失锁即停。
 */
export class ReconcileWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly statuses = new Map<string, ReconcileEntryStatus>();
  private readonly options: ReconcileWorkerOptions;

  constructor(options: ReconcileWorkerOptions) {
    this.options = options;
    for (const entry of options.entries) {
      this.statuses.set(entry.id, { id: entry.id, lastRunAt: null, lastError: null, lastChecked: 0, lastUpdated: 0, lastUnreachable: 0 });
    }
  }

  get started(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.options.log?.(`[reconcile] 扫描失败（下一轮重试）：${error instanceof Error ? error.message : String(error)}`);
      });
    }, this.options.intervalMs ?? 60_000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): { started: boolean; entries: ReconcileEntryStatus[] } {
    return { started: this.started, entries: [...this.statuses.values()] };
  }

  /** 一轮对账（测试可直接调；定时器只是周期性调它） */
  async tick(now: Date = new Date()): Promise<ReconcileTickResult> {
    const result: ReconcileTickResult = { checked: 0, updated: 0, unreachable: 0, superseded: 0 };
    for (const entry of this.options.entries) {
      const status = this.statuses.get(entry.id)!;
      status.lastRunAt = now.toISOString();
      try {
        const one = await this.reconcileEntry(entry, now);
        result.checked += one.checked;
        result.updated += one.updated;
        result.unreachable += one.unreachable;
        result.superseded += one.superseded;
        status.lastChecked = one.checked;
        status.lastUpdated = one.updated;
        status.lastUnreachable = one.unreachable;
        status.lastError = one.error;
      } catch (error) {
        status.lastError = error instanceof Error ? error.message : String(error);
        this.options.log?.(`[reconcile] 条目 ${entry.id} 失败：${status.lastError}`);
      }
    }
    return result;
  }

  private async reconcileEntry(entry: ReconcileEntrySpec, now: Date): Promise<ReconcileTickResult & { error: string | null }> {
    const out: ReconcileTickResult & { error: string | null } = { checked: 0, updated: 0, unreachable: 0, superseded: 0, error: null };
    const table = this.options.declaredTables.get(entry.model);
    if (!table) {
      out.error = `模型 ${entry.model} 不是 models.json 声明的真表（先建模型再启用对账）`;
      this.options.log?.(`[reconcile] 条目 ${entry.id}：${out.error}`);
      return out;
    }
    if (!this.options.db) {
      out.error = "无项目库（models.json 未声明或项目库未打开），对账不可用";
      return out;
    }
    for (const field of [entry.stateField, entry.instanceField, ...(entry.sinceField ? [entry.sinceField] : [])]) {
      if (!table.columns.has(field)) {
        out.error = `列 ${field} 不是模型 ${entry.model} 声明的列`;
        this.options.log?.(`[reconcile] 条目 ${entry.id}：${out.error}`);
        return out;
      }
    }
    const integration = this.options.integrations.find((item) => item.id === entry.integration);
    if (!integration || integration.kind !== "http" || !(integration.endpoint ?? "").includes("{instanceId}")) {
      out.error = `集成 ${entry.integration} 不存在、不是 kind:"http"、或 endpoint 缺 {instanceId} 占位`;
      this.options.log?.(`[reconcile] 条目 ${entry.id}：${out.error}`);
      return out;
    }
    if (integration.auth?.type === "hmac") {
      out.error = `集成 ${entry.integration} 用 hmac 认证：对账是 GET、无请求体可签，请改 bearer（引擎 API 即 bearer）`;
      return out;
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (integration.auth && integration.auth.type !== "none") {
      const ref = integration.auth.tokenRef?.trim();
      if (!ref || !this.options.secrets) {
        out.error = `集成 ${entry.integration} 声明了凭据但 tokenRef/SecretStore 缺失（fail closed）`;
        return out;
      }
      const resolved = await this.options.secrets.resolve(ref);
      if (!resolved.ok) {
        out.error = `集成 ${entry.integration} 凭据解析失败（${ref}）：${resolved.error.code}`;
        this.options.log?.(`[reconcile] 条目 ${entry.id}：${out.error}`);
        return out;
      }
      if (integration.auth.type === "bearer") headers.authorization = `Bearer ${resolved.value}`;
      if (integration.auth.type === "apiKey") headers[integration.auth.headerName?.trim() || "x-api-key"] = resolved.value;
    }

    const pk = table.columns.has("id") ? "id" : entry.instanceField;
    const pending = entry.pendingStates ?? ["running"];
    const where: string[] = [`"${entry.stateField}" in (${pending.map((_, i) => `$${i + 1}`).join(", ")})`, `"${entry.instanceField}" is not null`];
    const params: unknown[] = [...pending];
    if (entry.sinceField) {
      const cutoff = new Date(now.getTime() - (entry.olderThanSeconds ?? 600) * 1000).toISOString();
      params.push(cutoff);
      where.push(`"${entry.sinceField}" < $${params.length}`);
    }
    params.push(RECONCILE_ROW_CAP);
    const rows = await this.options.db.query<{ pk: unknown; instance_id: unknown; state: unknown }>(
      `select "${pk}" as pk, "${entry.instanceField}" as instance_id, "${entry.stateField}" as state
         from "${table.schema}"."${table.table}"
        where ${where.join(" and ")}
        order by "${pk}" limit $${params.length}`,
      params,
    );
    const path = (entry.remoteStatusPath ?? "summary.status").split(".");
    const fetchImpl = this.options.fetchImpl ?? fetch;
    for (const row of rows.rows) {
      const instanceId = String(row.instance_id ?? "");
      if (!instanceId) {
        out.checked += 1;
        continue;
      }
      const url = integration.endpoint!.replace("{instanceId}", encodeURIComponent(instanceId));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 10_000);
      let remote: unknown;
      try {
        const response = await fetchImpl(url, { method: "GET", headers, signal: controller.signal });
        if (!response.ok) {
          out.unreachable += 1;
          out.error = `引擎返回 HTTP ${response.status}（行 ${String(row.pk)} 保持未对账）`;
          continue;
        }
        remote = await response.json().catch(() => undefined);
      } catch (error) {
        out.unreachable += 1;
        out.error = `引擎不可达（${error instanceof Error && error.name === "AbortError" ? "超时" : error instanceof Error ? error.message : String(error)}）——行保持未对账`;
        continue;
      } finally {
        clearTimeout(timer);
      }
      let remoteStatus: unknown = remote;
      for (const segment of path) {
        remoteStatus = remoteStatus && typeof remoteStatus === "object" ? (remoteStatus as Record<string, unknown>)[segment] : undefined;
      }
      if (typeof remoteStatus !== "string" || remoteStatus === "") {
        out.unreachable += 1;
        out.error = `响应缺 ${path.join(".")}（行 ${String(row.pk)} 保持未对账）`;
        continue;
      }
      out.checked += 1;
      const localState = String(row.state ?? "");
      if (remoteStatus === localState) continue;
      // 回写守卫：只盖「选中时看到的那个本地值」——轮询期间本地流转过就放弃（本地是新真相）
      const updated = await this.options.db.query(
        `update "${table.schema}"."${table.table}" set "${entry.stateField}" = $1 where "${pk}" = $2 and "${entry.stateField}" = $3 returning 1`,
        [remoteStatus, row.pk, localState],
      );
      if (updated.rows.length > 0) out.updated += 1;
      else out.superseded += 1;
    }
    return out;
  }
}
