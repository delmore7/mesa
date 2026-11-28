/**
 * 金额闸门的**参数解析**（AGENTS 铁律 2：参数从 PGlite 读，不写死在配置里）。
 *
 * 两个数必须来自库，而不是请求体：
 *   - `spentTodayYuan`：今日已花 = `modu_app.cost_ledger` 里今天、同 scope、已授权的行，
 *     按 `coalesce(actual_yuan, estimate_yuan)` 求和（实费优先，还没账单就用估价，不猜 0）；
 *   - `dailyCapYuan`：日上限 = `modu_param` 的 `fetch.dailyCap.<scope>`，其次 `fetch.dailyCap`。
 *
 * 为什么必须服务端注入：
 *   ① 请求体可以伪造。闸门阈值如果能由调用方传，闸门就形同虚设（改个数字就能过）；
 *   ② 「今日已花」是聚合，MBEL 表达式在 compute 插槽里没有 I/O，算不出来。
 *
 * 纪律：这里**只做参数解析**，不含任何买卖/阈值判断——判定仍在 commands.json 的
 * validate/decide 表达式里（规则单一来源）。
 */
import type { ProjectDb } from "./projectDb.ts";

export interface GateParams {
  /** 今日已花（元）；无台账行时为 0 */
  spentTodayYuan?: number;
  /** 日上限（元）；参数表没配时不给，交由命令里的缺省兜底 */
  dailyCapYuan?: number;
}

/** 从输入/参数里取 scope（命令的 compute 也用同一优先序：input.scope > params.scope） */
function scopeOf(input: Record<string, unknown>, params: Record<string, unknown>): string {
  const fromInput = input?.scope;
  if (typeof fromInput === "string" && fromInput.trim() !== "") return fromInput.trim();
  const fromParams = params?.scope;
  if (typeof fromParams === "string" && fromParams.trim() !== "") return fromParams.trim();
  return "";
}

/**
 * 今日已花。
 *
 * `at` 是 ISO 文本（模型里刻意存文本，避免日期被渲染成 Date 对象），
 * 因此按 `at::date = current_date` 比较——**只认今天**，跨日自动归零。
 */
export async function resolveSpentToday(db: ProjectDb, scope: string): Promise<number> {
  const result = await db.query<{ spent: string | null }>(
    `select coalesce(sum(coalesce(actual_yuan, estimate_yuan)), 0)::text as spent
       from modu_app.cost_ledger
      where authorized = true
        and at::date = current_date
        and ($1 = '' or scope = $1)`,
    [scope],
  );
  const spent = Number(result.rows[0]?.spent ?? 0);
  return Number.isFinite(spent) ? spent : 0;
}

/**
 * 日上限：`fetch.dailyCap.<scope>` → `fetch.dailyCap` → undefined（命令自带缺省）。
 *
 * 为什么分 scope 再兜底全局：各段（宏观/股池/发现/跟榜）预算是独立的，
 * 但没单独配时应当有一个全局口径，而不是各段行为不一致。
 */
export async function resolveDailyCap(
  db: ProjectDb,
  scope: string,
  readParam: (key: string) => Promise<unknown>,
): Promise<number | undefined> {
  void db;
  const candidates = scope ? [`fetch.dailyCap.${scope}`, "fetch.dailyCap"] : ["fetch.dailyCap"];
  for (const key of candidates) {
    const value = await readParam(key);
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

export interface GateContext {
  db: ProjectDb;
  /** 读参数表（global 档即可；缺省实现见 ParamService.resolve） */
  readParam: (key: string) => Promise<unknown>;
}

/**
 * 解析闸门参数。返回的对象会**覆盖**调用方传入的同名 params
 * —— 阈值不允许被请求体改写。
 */
export async function resolveGateParams(
  ctx: GateContext,
  input: Record<string, unknown>,
  params: Record<string, unknown>,
): Promise<GateParams> {
  const scope = scopeOf(input, params);
  const out: GateParams = {};
  try {
    out.spentTodayYuan = await resolveSpentToday(ctx.db, scope);
  } catch {
    // 台账读不到就不给这个键：命令会退回缺省（0），并照常落台账——不能因为聚合失败就放行
  }
  const cap = await resolveDailyCap(ctx.db, scope, ctx.readParam).catch(() => undefined);
  if (cap !== undefined) out.dailyCapYuan = cap;
  return out;
}
