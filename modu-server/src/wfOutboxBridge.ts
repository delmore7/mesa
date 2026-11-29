/**
 * M3.1 回调省一跳（workflow-internalization.md M3.1 / 拍板记录 #2）：同机部署时 modu 直连
 * 引擎库轮询 `workflow_outbox` 的 pending 事件，按 webhook-envelope v1 组装信封、用 hook 的
 * **同一 secret** 签名后走 `handleHookInbound`（同一映射 / dedupeBy+upsert 幂等 / 审计管线）——
 * modu 进程内消费，省掉 engine→modu 的 HTTP 一跳。
 *
 * 语义：
 *  - **retry/死信复用引擎侧字段**：claim（**租约式单条 UPDATE**）→ 成功
 *    `status='delivered', sent_at=now()`；失败回 `pending` 并按 attempts 指数退避写
 *    `available_at`/`last_error`；attempts 达上限 → `dead`（与引擎 worker 同一口径）。
 *  - **租约式认领（单条 UPDATE，无行锁等待）**：PGlite socket 上跨连接的
 *    `for update skip locked` 会**永久阻塞**（连 statement_timeout 都无法取消，verify:workflow
 *    实测踩过）——单写者序列化下单条 UPDATE 天然原子；真 PG 上是标准 lease 模式；双跑竞态
 *    （引擎 HTTP worker 与本桥同时认领）由 hook 的 dedupeBy/upsert 幂等兜底（同信封同内容，
 *    重复投递无害）。
 *  - **信任边界**：本桥是同机进程内通道，签名仍按 §10.1-B 构造（secret 双侧同源），审计与
 *    HTTP 路径完全一致；跨机部署不配 `MODU_WF_OUTBOX_DSN`，走原 HTTP 形态（M2 缺省叙事）。
 *  - **连接纪律**：每 tick 一个独立 pg Client（connect/claim/close，连接与语句各 5s 超时）——
 *    任何挂死都变成可见的轮询失败，进程绝不带病堆积。
 *
 * **形态限制（实测）**：PGlite socket（dev 回环）上跨连接写操作会永久阻塞（engine 的 Kysely
 *    会话持写、其它连接的 UPDATE 永不返回）——本桥只用于**真 PG 同机部署**；dev 回环走
 *    引擎 HTTP 回调（M2 缺省叙事，verify:workflow 回路层即此形态）。
 *
 * 开关：`MODU_WF_OUTBOX_DSN`（引擎库 DSN）+ `MODU_WF_OUTBOX_HOOK_ID`（投递目标 hook）+
 * `MODU_WF_OUTBOX_INTERVAL_MS`（缺省 2000，对齐引擎 outbox 轮询）。
 */
import { Client } from "pg";

export interface WfOutboxEvent {
  id: string;
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface WfOutboxBridgeOptions {
  dsn: string;
  /** 投递目标 hook id（该应用 hooks.json 里的引擎回调 hook） */
  hookId: string;
  /** 交付回调：按 hook 管线处理一个信封事件（logicService 装配，复用 HTTP 同一依赖面） */
  deliver: (event: WfOutboxEvent) => Promise<{ ok: boolean; error?: string; duplicate?: boolean }>;
  log?: (message: string) => void;
  intervalMs?: number;
  maxAttempts?: number;
}

export class WfOutboxBridge {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt: string | null = null;
  private lastClaimed = 0;
  private lastDelivered = 0;
  private lastError: string | null = null;
  private readonly options: WfOutboxBridgeOptions;
  private readonly maxAttempts: number;

  constructor(options: WfOutboxBridgeOptions) {
    this.options = options;
    this.maxAttempts = options.maxAttempts ?? 8;
  }

  get started(): boolean {
    return this.timer !== null;
  }

  /** 运行态（/api/apps 每应用段用）：桥是否在跑 + 最近一轮认领/交付/错误 */
  stats(): { started: boolean; lastTickAt: string | null; lastClaimed: number; lastDelivered: number; lastError: string | null } {
    return { started: this.started, lastTickAt: this.lastTickAt, lastClaimed: this.lastClaimed, lastDelivered: this.lastDelivered, lastError: this.lastError };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.options.log?.(`[wf-outbox] 轮询失败（下一轮重试）：${error instanceof Error ? error.message : String(error)}`);
      });
    }, this.options.intervalMs ?? 2_000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 单轮：独立连接（connect/claim/close，连接与语句各 5s 超时）→ 逐条走 hook 管线 → 回写引擎侧状态 */
  async tick(): Promise<number> {
    this.lastTickAt = new Date().toISOString();
    this.lastError = null;
    const client = new Client({ connectionString: this.options.dsn, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
    await client.connect();
    let delivered = 0;
    try {
      const claimed = await client.query<{
        id: string;
        tenant_id: string;
        aggregate_type: string;
        aggregate_id: string;
        event_type: string;
        payload: Record<string, unknown>;
        created_at: string;
        attempts: number;
      }>(
        `update workflow_outbox o
         set status = 'delivering', attempts = o.attempts + 1, locked_by = 'modu-bridge', locked_at = now()
         where o.id in (
           select id from workflow_outbox
           where status = 'pending'
             and available_at <= now()
             and (locked_by is null or locked_at < now() - interval '120 seconds')
           order by available_at
           limit 50
         )
         returning o.id, o.tenant_id, o.aggregate_type, o.aggregate_id, o.event_type, o.payload, o.created_at, o.attempts`,
      );
      this.lastClaimed = claimed.rows.length;
      for (const row of claimed.rows) {
        const event: WfOutboxEvent = {
          id: row.id,
          tenantId: row.tenant_id,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          eventType: row.event_type,
          payload: row.payload ?? {},
          occurredAt: new Date(row.created_at).toISOString(),
        };
        let outcome: { ok: boolean; error?: string; duplicate?: boolean };
        try {
          outcome = await this.options.deliver(event);
        } catch (error) {
          outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (outcome.ok) {
          await client.query(`update workflow_outbox set status = 'delivered', sent_at = now(), locked_by = null, locked_at = null where id = $1`, [row.id]);
          delivered += 1;
          this.lastDelivered = delivered;
          this.options.log?.(`[wf-outbox] ${row.event_type} ${row.id} 已交付${outcome.duplicate ? "（hook 幂等去重）" : ""}`);
          continue;
        }
        const attempts = row.attempts;
        const message = outcome.error ?? "local delivery failed";
        this.lastError = message;
        if (attempts >= this.maxAttempts) {
          await client.query(`update workflow_outbox set status = 'dead', last_error = $2, locked_by = null, locked_at = null where id = $1`, [row.id, message]);
          this.options.log?.(`[wf-outbox] ${row.event_type} ${row.id} 达重试上限 → dead：${message}`);
        } else {
          const backoffMs = Math.min(2 ** attempts * 1_000, 60_000);
          await client.query(
            `update workflow_outbox set status = 'pending', last_error = $2, available_at = now() + ($3 || ' milliseconds')::interval, locked_by = null, locked_at = null where id = $1`,
            [row.id, message, String(backoffMs)],
          );
          this.options.log?.(`[wf-outbox] ${row.event_type} ${row.id} 投递失败（重试 ${attempts}/${this.maxAttempts}，退避 ${backoffMs}ms）：${message}`);
        }
      }
    } finally {
      await client.end().catch(() => undefined);
    }
    return delivered;
  }
}
