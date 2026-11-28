#!/usr/bin/env node
/**
 * 交易流水「可新增 / 可编辑，买卖即更新持仓」契约。
 *
 *   node scripts/verify-trade-flow.mjs
 *
 * 前置：serve 在 :5190 跑着 trend（脚本走 HTTP 命令 + 数据读，跟页面同一入口）。
 *
 * 覆盖：
 *  1. 新增买入 → 自动建出持仓行（份额 / 净成本 / 均价），名称从 instrument 补齐
 *  2. 编辑流水（改份额/价格）→ 持仓按全部流水重算
 *  3. 新增卖出 → 份额减少、净成本按移动加权扣减、已实现收益入账
 *  4. 非法输入（方向错 / 份额 ≤ 0 / 价格 ≤ 0 / 缺日期）被拒（validate→decide 真的生效）
 *  5. 清理测试数据后回到基线（不污染真实流水）
 *
 * 注意：脚本自己造数据、自己删；用的 tmId 是测试专用（默认 999001，可用环境变量覆盖）。
 */
const SERVER = process.env.TREND_SERVER_URL ?? "http://127.0.0.1:5190";
const ACTOR = process.env.TREND_ACTOR ?? "trade-flow-verify";
const HEADERS = { "x-modu-actor": ACTOR, "content-type": "application/json" };
/*
 * 测试标的 id 必须每次不同：命令有 idempotentBy（tmId/tradeDate/side/quantity/price），
 * 同键重放会直接返回首次结果、不再落库——脚本若固定 tmId，第二次跑就会被当成重放。
 */
const TM = process.env.TREND_TRADE_TEST_TM ?? `9${String(Date.now()).slice(-6)}`;
const NAME = "流水契约测试标的";
const DATE = process.env.TREND_TRADE_TEST_DATE ?? "2026-10-31";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 260)}`}`);
  }
}

async function rows(table, query = "") {
  const out = [];
  for (let start = 0; start < 5000; start += 1000) {
    const response = await fetch(`${SERVER}/api/data/project/project:modu_app.${table}?range=%5B${start}%2C${start + 999}%5D${query}`, { headers: HEADERS });
    const part = await response.json();
    if (!Array.isArray(part) || part.length === 0) break;
    out.push(...part);
    if (part.length < 1000) break;
  }
  return out;
}
const cmd = (name, input) => fetch(`${SERVER}/api/cmd/${name}`, { method: "POST", headers: HEADERS, body: JSON.stringify({ input }) }).then((r) => r.json());
const del = (table, id) => fetch(`${SERVER}/api/data/project/project:modu_app.${table}?id=${id}`, { method: "DELETE", headers: HEADERS });
const holdingOf = async (tmId) => (await rows("holding_detail", `&tm_id=${tmId}`))[0];
const tradesOf = async (tmId) => rows("trade", `&tm_id=${tmId}`);

/** 清掉本脚本造的所有数据（按 tmId 精确删，不碰真实流水） */
async function cleanup() {
  for (const trade of await tradesOf(TM)) await del("trade", trade.id);
  const holding = await holdingOf(TM);
  if (holding) await del("holding_detail", holding.id);
}

async function main() {
  console.log(`=== 前置：清理上次残留（tm=${TM}）===`);
  await cleanup();
  check("起始状态无测试流水", (await tradesOf(TM)).length === 0);
  check("起始状态无测试持仓", !(await holdingOf(TM)));

  // ---------------------------------------------------------- 1. 新增买入
  console.log("\n=== 1. 新增买入 100 @ 1.5，手续费 5 ===");
  const buy = await cmd("trend.trade.register", { tmId: TM, side: "BUY", tradeDate: DATE, quantity: 100, price: 1.5, feeYuan: 5 });
  check("买入命令成功", buy.ok === true, buy.error);
  const trades1 = await tradesOf(TM);
  check("流水已落库（1 笔）", trades1.length === 1, trades1.length);
  const holding1 = await holdingOf(TM);
  check("持仓自动建行", Boolean(holding1), holding1);
  check("份额 = 100", Number(holding1?.quantity) === 100, holding1?.quantity);
  check("净成本 = 100×1.5+5 = 155", Math.abs(Number(holding1?.net_cost_yuan) - 155) < 1e-6, holding1?.net_cost_yuan);
  check("均价 = 1.55", Math.abs(Number(holding1?.avg_net_cost_yuan) - 1.55) < 1e-6, holding1?.avg_net_cost_yuan);

  // ---------------------------------------------------------- 2. 编辑流水
  console.log("\n=== 2. 编辑为 200 @ 1.6 ===");
  const edited = await cmd("trend.trade.update", { id: trades1[0].id, tmId: TM, name: NAME, side: "BUY", tradeDate: DATE, quantity: 200, price: 1.6, feeYuan: 5 });
  check("编辑命令成功", edited.ok === true, edited.error);
  check("流水仍 1 笔（是改不是新增）", (await tradesOf(TM)).length === 1);
  const holding2 = await holdingOf(TM);
  check("份额按编辑后 = 200", Number(holding2?.quantity) === 200, holding2?.quantity);
  check("净成本 = 200×1.6+5 = 325", Math.abs(Number(holding2?.net_cost_yuan) - 325) < 1e-6, holding2?.net_cost_yuan);
  check("均价 = 1.625", Math.abs(Number(holding2?.avg_net_cost_yuan) - 1.625) < 1e-6, holding2?.avg_net_cost_yuan);

  // ---------------------------------------------------------- 3. 卖出
  console.log("\n=== 3. 卖出 50 @ 2.0，手续费 5 ===");
  const sell = await cmd("trend.trade.register", { tmId: TM, side: "SELL", tradeDate: "2026-11-01", quantity: 50, price: 2.0, feeYuan: 5 });
  check("卖出命令成功", sell.ok === true, sell.error);
  const holding3 = await holdingOf(TM);
  check("份额 = 200−50 = 150", Number(holding3?.quantity) === 150, holding3?.quantity);
  check("净成本 = 325 − 50×1.625 = 243.75", Math.abs(Number(holding3?.net_cost_yuan) - 243.75) < 1e-6, holding3?.net_cost_yuan);
  check("已实现 = (50×2−5) − 50×1.625 = 13.75", Math.abs(Number(holding3?.realized_pnl_yuan) - 13.75) < 1e-6, holding3?.realized_pnl_yuan);

  // ---------------------------------------------------------- 4. 非法输入被拒
  console.log("\n=== 4. 非法输入必须被拒 ===");
  const badSide = await cmd("trend.trade.register", { tmId: TM, side: "HOLD", tradeDate: DATE, quantity: 1, price: 1 });
  check("方向非法 → 拒绝", badSide.ok === false && badSide.error?.code === "DECISION_REJECTED", badSide.error);
  const badQty = await cmd("trend.trade.register", { tmId: TM, side: "BUY", tradeDate: DATE, quantity: 0, price: 1 });
  check("份额 ≤ 0 → 拒绝", badQty.ok === false && badQty.error?.code === "DECISION_REJECTED", badQty.error);
  const badPrice = await cmd("trend.trade.register", { tmId: TM, side: "BUY", tradeDate: DATE, quantity: 1, price: 0 });
  check("价格 ≤ 0 → 拒绝", badPrice.ok === false && badPrice.error?.code === "DECISION_REJECTED", badPrice.error);
    const badDate = await cmd("trend.trade.register", { tmId: TM, side: "BUY", quantity: 1, price: 1 });
  /*
   * G8 幂等键加固（00b6900）后，缺日期在进 validate 之前就被
   * IDEMPOTENT_KEY_UNDEFINED 拒下（idempotentBy 引用 input.tradeDate，undefined
   * 共享空缓存键是事故）——两种码都是「拒绝」，断言接受这两态。
   */
  check(
    "缺日期 → 拒绝",
    badDate.ok === false &&
      (badDate.error?.code === "IDEMPOTENT_KEY_UNDEFINED" || badDate.error?.code === "DECISION_REJECTED"),
    badDate.error,
  );
  const noSuchTrade = await cmd("trend.trade.update", { id: "00000000-0000-0000-0000-000000000000", tmId: TM, side: "BUY", tradeDate: DATE, quantity: 1, price: 1 });
  check("编辑不存在的流水 → 拒绝", noSuchTrade.ok === false, noSuchTrade.error);
  check("被拒的请求没有落库（流水仍 2 笔）", (await tradesOf(TM)).length === 2);

  // ---------------------------------------------------------- 5. 清理
  console.log("\n=== 5. 清理测试数据 ===");
  await cleanup();
  check("测试流水已清空", (await tradesOf(TM)).length === 0);
  check("测试持仓行已清空", !(await holdingOf(TM)));

  console.log("\n" + "─".repeat(60));
  if (failed === 0) {
    console.log(`✓ 流水可新增/编辑、买卖更新持仓：${passed} 项全部通过`);
    process.exit(0);
  }
  console.log(`✗ 流水契约：${passed}/${passed + failed} 通过，失败：${failures.join("、")}`);
  process.exit(1);
}

main().catch((error) => {
  console.error("契约脚本异常：", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
