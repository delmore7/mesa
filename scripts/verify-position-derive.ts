/**
 * 持仓结转派生契约（零网络）：
 *
 *   node --no-warnings scripts/verify-position-derive.ts
 *
 * 覆盖：
 *   P1 缺省费率：两笔买入 → 份额 / 净成本 / 移动加权均价（10136.7 / 1.427704）
 *   P2 `holding.feeRate = 0`：免手续费（净成本 10131.7，不套最低 ¥5）
 *   P3 `holding.minFeeYuan = 0`：费率费用生效（fee = 毛金额 × 费率）
 *   P4 卖出：买入 800@2.305 后卖 400@2.5 → 已实现 70.5、剩余 400 份
 *   P5 参数解析：缺省/非法值逐键回落，参数值原样生效
 *   P6 派生表由流水推出：rebuild 幂等（重复重算不产生重复行）
 *
 * 库：PGlite `memory://` 隔离实例，按项目库同一 schema（`modu_app.trade` /
 * `modu_app.holding_detail`）自建最小表结构——不连真实项目，不读磁盘，零网络。
 */
import assert from "node:assert/strict";
import path from "node:path";

import { closeProjectDb, openProjectDb, type ProjectDb } from "../modu-server/src/projectDb.ts";

/*
 * 算法住址（L171 迁移后）：trend 项目插件 `.modu/scripts/holdings-rebuild.js`
 * （铁律 5/10：业务逻辑归项目，modu-server 不再持有 holdingsDerive）。
 * 本门禁按 MODU_TREND_DIR（缺省 ~/workspace/trend）加载插件导出的 carry /
 * feePolicyFrom / rebuildHoldingDetail / DEFAULT_FEE_POLICY 对拍同一组断言。
 * 目录不存在时显式报错——门禁已移出 verify:all（verify-all.mjs EXCLUDED），
 * 按 MODU_TREND_DIR 指认 trend 项目后按需跑。
 */
import { pathToFileURL } from "node:url";
import os from "node:os";

const TREND_DIR = process.env.MODU_TREND_DIR ?? path.join(os.homedir(), "workspace", "trend");
const PLUGIN_URL = pathToFileURL(path.join(TREND_DIR, ".modu", "scripts", "holdings-rebuild.js")).href;
const plugin = await import(PLUGIN_URL);
const { carry, DEFAULT_FEE_POLICY, rebuildHoldingDetail, feePolicyFrom } = plugin as {
  carry: (trades: Array<Record<string, unknown>>, policy: FeePolicy) => Map<string, CarryResultLike>;
  DEFAULT_FEE_POLICY: FeePolicy;
  rebuildHoldingDetail: (db: ProjectDb, policy: FeePolicy) => Promise<{ holdings: number; withTrades: number; withStalls: number; preserved: number }>;
  feePolicyFrom: (bag: Record<string, unknown> | undefined) => FeePolicy;
};
interface CarryResultLike {
  tmId: string;
  shares: number;
  avgNetCostYuan: number | null;
  realizedPnlYuan: number | null;
  complete: boolean;
  [key: string]: unknown;
}
interface FeePolicy {
  feeRate: number;
  minFeeYuan: number;
}
const resolveFeePolicy = async (readParam: (key: string) => Promise<unknown>): Promise<FeePolicy> =>
  feePolicyFrom({
    "holding.feeRate": await readParam("holding.feeRate"),
    "holding.minFeeYuan": await readParam("holding.minFeeYuan"),
  });
// path 与 assert 的既有 import 在下方保留（脚本其余部分不动）

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 金额/份额比较：结转内部按 4/6 位四舍五入，比较留一点浮点余量 */
function near(actual: unknown, expected: number, epsilon = 1e-9): void {
  const value = Number(actual);
  assert.ok(Number.isFinite(value), `期望数字，实际 ${String(actual)}`);
  assert.ok(
    Math.abs(value - expected) <= epsilon,
    `期望 ${expected}（±${epsilon}），实际 ${value}`,
  );
}

interface Flow {
  tm_id: string;
  name?: string;
  side: "BUY" | "SELL";
  trade_date: string;
  quantity: number;
  price: number;
}

const DDL = `
create schema if not exists modu_app;
create table if not exists modu_app.trade (
  id uuid primary key default gen_random_uuid(),
  tm_id text not null,
  name text,
  side text,
  trade_date text,
  quantity double precision,
  price double precision,
  fee_yuan double precision,
  note text
);
create table if not exists modu_app.holding_detail (
  id uuid primary key default gen_random_uuid(),
  data_date text,
  tm_id text,
  name text,
  symbol text,
  asset text,
  quantity double precision,
  cost_price double precision,
  gross_cost_yuan double precision,
  net_cost_yuan double precision,
  avg_net_cost_yuan double precision,
  status text,
  flow_count integer,
  flow_shares double precision,
  realized_pnl_yuan double precision
);
`;

interface HoldingRow {
  tm_id: string;
  quantity: number | null;
  flow_shares: number | null;
  flow_count: number | null;
  gross_cost_yuan: number | null;
  net_cost_yuan: number | null;
  avg_net_cost_yuan: number | null;
  realized_pnl_yuan: number | null;
  status: string | null;
}

/** 清空并铺入流水（每次场景从干净状态起步） */
async function seed(db: ProjectDb, flows: Flow[]): Promise<void> {
  await db.exec("delete from modu_app.trade");
  await db.exec("delete from modu_app.holding_detail");
  for (const flow of flows) {
    await db.query(
      `insert into modu_app.trade (tm_id, name, side, trade_date, quantity, price, fee_yuan)
       values ($1, $2, $3, $4, $5, $6, null)`,
      [flow.tm_id, flow.name ?? null, flow.side, flow.trade_date, flow.quantity, flow.price],
    );
  }
}

/** 重算一次并读回 holding_detail */
async function rebuild(
  db: ProjectDb,
  policy: FeePolicy,
): Promise<HoldingRow[]> {
  await rebuildHoldingDetail(db, policy);
  const result = await db.query<HoldingRow>(
    `select tm_id, quantity, flow_shares, flow_count, gross_cost_yuan, net_cost_yuan,
            avg_net_cost_yuan, realized_pnl_yuan, status
       from modu_app.holding_detail
      order by tm_id`,
  );
  return result.rows;
}

function findRow(rows: HoldingRow[], tmId: string): HoldingRow {
  const row = rows.find((item) => item.tm_id === tmId);
  assert.ok(row, `holding_detail 里没有 tm_id=${tmId} 的行（实际 ${rows.map((r) => r.tm_id).join(",")}）`);
  return row;
}

async function main(): Promise<void> {
  // 零网络：任何 fetch 立刻失败（本脚本本就不该发请求）
  let networkCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => {
    networkCalls += 1;
    throw new Error(`verify:position-derive 期间发生了网络请求：${String(args[0])}`);
  }) as typeof fetch;

  const key = `verify-position-derive-${Date.now()}`;
  const db = await openProjectDb(key, `memory://${key}`);

  try {
    await db.exec(DDL);

    console.log("P1 缺省费率（rate=0.00015 / minFee=5）");
    await check("两笔买入：份额 1200、净成本 2793.2、均价 2.327667", async () => {
      await seed(db, [
        { tm_id: "691571", name: "南方原油 LOF", side: "BUY", trade_date: "2026-10-26", quantity: 800, price: 2.305 },
        { tm_id: "691571", name: "南方原油 LOF", side: "BUY", trade_date: "2026-10-28", quantity: 400, price: 2.348 },
      ]);
      const rows = await rebuild(db, DEFAULT_FEE_POLICY);
      const row = findRow(rows, "691571");
      near(row.quantity, 1200);
      near(row.gross_cost_yuan, 2783.2);
      near(row.net_cost_yuan, 2793.2);
      near(row.avg_net_cost_yuan, 2.327667, 1e-6);
      assert.equal(row.flow_count, 2);
      assert.equal(row.flow_shares, 1200);
      assert.equal(row.status, "ok");
    });

    await check("单笔买入：净成本 10136.7、均价 1.427704", async () => {
      await seed(db, [
        { tm_id: "328933", name: "银行ETF易方达", side: "BUY", trade_date: "2026-10-16", quantity: 7100, price: 1.427 },
      ]);
      const rows = await rebuild(db, DEFAULT_FEE_POLICY);
      const row = findRow(rows, "328933");
      near(row.quantity, 7100);
      near(row.gross_cost_yuan, 10131.7);
      near(row.net_cost_yuan, 10136.7);
      near(row.avg_net_cost_yuan, 1.427704, 1e-6);
      assert.equal(row.status, "ok");
    });

    console.log("P2 holding.feeRate=0（免手续费）");
    await check("手续费 0：净成本 10131.7、均价 1.427", async () => {
      await seed(db, [
        { tm_id: "328933", name: "银行ETF易方达", side: "BUY", trade_date: "2026-10-16", quantity: 7100, price: 1.427 },
      ]);
      const policy = await resolveFeePolicy(async (paramKey) =>
        paramKey === "holding.feeRate" ? 0 : undefined,
      );
      assert.deepEqual(policy, { feeRate: 0, minFeeYuan: 5 });
      const rows = await rebuild(db, policy);
      const row = findRow(rows, "328933");
      near(row.gross_cost_yuan, 10131.7);
      near(row.net_cost_yuan, 10131.7);
      near(row.avg_net_cost_yuan, 1.427, 1e-6);
    });

    console.log("P3 holding.minFeeYuan=0（费率费用不再被最低值托底）");
    await check("fee = 10131.7 × 0.00015 = 1.5198，净成本 10133.2198", async () => {
      await seed(db, [
        { tm_id: "328933", name: "银行ETF易方达", side: "BUY", trade_date: "2026-10-16", quantity: 7100, price: 1.427 },
      ]);
      const policy = await resolveFeePolicy(async (paramKey) =>
        paramKey === "holding.minFeeYuan" ? 0 : undefined,
      );
      assert.deepEqual(policy, { feeRate: 0.00015, minFeeYuan: 0 });
      const rows = await rebuild(db, policy);
      const row = findRow(rows, "328933");
      near(row.net_cost_yuan, 10133.2198, 1e-6);
      near(row.avg_net_cost_yuan, 10133.2198 / 7100, 1e-6);
      // 纯函数口径：boughtNet − boughtGross 就是这笔手续费
      const carried = carry(
        [{ tm_id: "328933", side: "BUY", trade_date: "2026-10-16", quantity: 7100, price: 1.427 }],
        policy,
      ).get("328933")!;
      near(carried.boughtNetYuan - carried.boughtGrossYuan, 1.5198, 1e-6);
    });

    console.log("P4 部分卖出（移动加权平均结转）");
    await check("买 800@2.305 后卖 400@2.5：已实现 70.5、剩余 400 份 / 924.5 元", async () => {
      await seed(db, [
        { tm_id: "691571", name: "南方原油 LOF", side: "BUY", trade_date: "2026-10-26", quantity: 800, price: 2.305 },
        { tm_id: "691571", name: "南方原油 LOF", side: "SELL", trade_date: "2026-10-27", quantity: 400, price: 2.5 },
      ]);
      const rows = await rebuild(db, DEFAULT_FEE_POLICY);
      const row = findRow(rows, "691571");
      // 买入净成本 1844 + 5 = 1849（均价 2.31125）；卖出净额 1000 − 5 = 995；
      // 结转成本 400 × 2.31125 = 924.5；已实现 995 − 924.5 = 70.5
      near(row.realized_pnl_yuan, 70.5, 1e-6);
      near(row.quantity, 400);
      near(row.flow_shares, 400);
      near(row.net_cost_yuan, 924.5, 1e-6);
      near(row.avg_net_cost_yuan, 2.31125, 1e-6);
      assert.equal(row.flow_count, 2);
      assert.equal(row.status, "ok");

      const carried = carry(
        [
          { tm_id: "691571", side: "BUY", trade_date: "2026-10-26", quantity: 800, price: 2.305 },
          { tm_id: "691571", side: "SELL", trade_date: "2026-10-27", quantity: 400, price: 2.5 },
        ],
        DEFAULT_FEE_POLICY,
      ).get("691571")!;
      assert.equal(carried.complete, true);
      assert.equal(carried.sellCount, 1);
      near(carried.soldNetYuan, 995);
    });

    console.log("P5 参数解析（缺省 / 非法值逐键回落）");
    await check("参数缺失 → 缺省 0.00015 / 5", async () => {
      assert.deepEqual(await resolveFeePolicy(async () => undefined), {
        feeRate: 0.00015,
        minFeeYuan: 5,
      });
    });
    await check("非法值（负数 / 非数字 / 空串）→ 缺省", async () => {
      assert.deepEqual(
        await resolveFeePolicy(async (paramKey) =>
          paramKey === "holding.feeRate" ? -0.1 : "abc",
        ),
        { feeRate: 0.00015, minFeeYuan: 5 },
      );
      assert.deepEqual(await resolveFeePolicy(async () => ""), {
        feeRate: 0.00015,
        minFeeYuan: 5,
      });
    });
    await check("字符串数字生效（参数经 HTTP 写入时可能以文本到达）", async () => {
      assert.deepEqual(
        await resolveFeePolicy(async (paramKey) =>
          paramKey === "holding.feeRate" ? "0.0002" : "0",
        ),
        { feeRate: 0.0002, minFeeYuan: 0 },
      );
    });

    console.log("P6 重算幂等（派生态不重复建行）");
    await check("同一批流水重算两次：行数与数值不变", async () => {
      await seed(db, [
        { tm_id: "328933", name: "银行ETF易方达", side: "BUY", trade_date: "2026-10-16", quantity: 7100, price: 1.427 },
      ]);
      const first = await rebuild(db, DEFAULT_FEE_POLICY);
      const second = await rebuild(db, DEFAULT_FEE_POLICY);
      assert.equal(first.length, 1);
      assert.deepEqual(second, first);
    });
  } finally {
    globalThis.fetch = originalFetch;
    await closeProjectDb(key);
  }

  assert.equal(networkCalls, 0, "脚本不应该发起任何网络请求");

  console.log("\n────────────────────────────────────────────────────────────");
  if (failures.length === 0) {
    console.log(`✓ 持仓结转派生契约：${passed} 项全部通过`);
    return;
  }
  console.log(`✗ ${failures.length} 项失败（${passed} 项通过）：`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exitCode = 1;
}

await main();
