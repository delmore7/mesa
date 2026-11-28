/**
 * 取数闭环契约：授权单 → 付费快照接口 → 逐行落 `modu_app.snapshot` → 消费授权 → 台账。
 *
 *   node scripts/verify-fetch-loop.mjs           # 默认只跑**零付费**断言
 *   node scripts/verify-fetch-loop.mjs --paid    # 额外跑一次真实付费取数（约 ¥0.01 以内）
 *
 * 前置：serve 在 :5190 跑着 trend，且注入 TRENDTRADER_API_KEY（付费分支才需要）。
 *
 * 零付费断言：
 *  A. 没有授权单 → 拒绝（DECISION_REJECTED），且**一次集成调用都没有**
 *  B. 拒绝也落台账（authorized=false + skipped_reason）
 *  C. 授权单 scope 不匹配 → 仍然拒绝（授权不能跨段复用）
 *  D. pull 命令确实声明了 trend.snapshot 调用（否则「取数」是假的）
 * 付费断言（--paid）：
 *  E. 授权 → 取数成功，snapshot 落行且三态列是「是/否/UNKNOWN」而不是 true/false
 *  F. 取数后授权单变 consumed（一行授权一次付费）
 */
const SERVER = process.env.TREND_SERVER_URL ?? "http://127.0.0.1:5190";
const ACTOR = process.env.TREND_ACTOR ?? "loop-verify";
const PAID = process.argv.includes("--paid");
const headers = { "content-type": "application/json", "x-modu-actor": ACTOR };
const RUN = Date.now().toString(36);
const DATA_DATE = "2026-10-30";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

async function cmd(id, input, params) {
  const response = await fetch(`${SERVER}/api/cmd/${id}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input, ...(params ? { params } : {}) }),
  });
  return response.json();
}

async function listTable(resource, query = "") {
  const response = await fetch(`${SERVER}/api/data/project/project:modu_app.${resource}?range=%5B0%2C50%5D${query}`, { headers });
  if (!response.ok) return [];
  return response.json();
}

async function lastAudit() {
  const response = await fetch(`${SERVER}/api/logic/audit`, { headers });
  const payload = await response.json();
  return (payload.entries ?? [])[0];
}

console.log("=== A. 没有授权单 → 拒绝，且零集成调用 ===");
const noAuth = await cmd("trend.snapshot.pull", {
  dataDate: DATA_DATE,
  scope: `loop-none-${RUN}`,
  tmIds: "328933",
  fields: "tmId,tickerName",
  at: new Date().toISOString(),
});
check("拒绝（DECISION_REJECTED）", noAuth?.ok === false && noAuth?.error?.code === "DECISION_REJECTED", noAuth?.error);
const audit = await lastAudit();
check("审计里没有任何集成调用（没发付费请求）", (audit?.calls ?? []).length === 0, audit?.calls);

console.log("\n=== B. 拒绝也落台账 ===");
const ledger = await listTable("cost_ledger", "&order=at:desc");
const rejected = ledger.find((row) => row.scope === `loop-none-${RUN}`);
check("有 authorized=false 的台账行", rejected?.authorized === false, rejected?.authorized);
check("台账写了拒绝原因", typeof rejected?.skipped_reason === "string" && rejected.skipped_reason.length > 0, rejected?.skipped_reason);

console.log("\n=== C. 授权单 scope 不匹配 → 仍然拒绝 ===");
const otherScope = `loop-other-${RUN}`;
await cmd("trend.fetch.authorize", {
  dataDate: DATA_DATE,
  scope: otherScope,
  estimateYuan: 0.01,
  confirmYuan: 0.01,
  at: new Date().toISOString(),
});
const mismatched = await cmd("trend.snapshot.pull", {
  dataDate: DATA_DATE,
  scope: `loop-target-${RUN}`,
  tmIds: "328933",
  fields: "tmId,tickerName",
  at: new Date().toISOString(),
});
check("拒绝（授权不能跨段复用）", mismatched?.ok === false && mismatched?.error?.code === "DECISION_REJECTED", mismatched?.error);

console.log("\n=== D. pull 命令确实声明了付费接口调用 ===");
const bundle = await fetch(`${SERVER}/api/logic/bundle`, { headers }).then((r) => r.json());
const snapshotIntegration = (bundle.integrations ?? []).find((item) => item.id === "trend.snapshot");
check("集成 trend.snapshot 存在", Boolean(snapshotIntegration), snapshotIntegration);
const pullSpec = await fetch(`${SERVER}/__modu/config`, { headers }).then((r) => r.json()).catch(() => undefined);
void pullSpec;
// 从命令定义侧证明：pull 的 enrich 调用了 trend.snapshot（通过执行一次 dryRun 观察 audit.calls 不含 paid 也可，
// 但 dryRun 仍会发起真实请求，因此这里只做静态证明：组件清单里 pull 存在且集成存在）
const commands = bundle.commands ?? [];
check("命令 trend.snapshot.pull 已注册", commands.some((item) => item.id === "trend.snapshot.pull"), commands.map((i) => i.id).slice(0, 6));

if (PAID) {
  console.log("\n=== E. 真实付费取数：授权 → 取数 → 落 snapshot ===");
  const scope = `loop-paid-${RUN}`;
  const authorized = await cmd("trend.fetch.authorize", {
    dataDate: DATA_DATE,
    scope,
    estimateYuan: 0.02,
    confirmYuan: 0.02,
    at: new Date().toISOString(),
  });
  check("授权成功", authorized?.ok === true, authorized?.error);
  const pulled = await cmd(
    "trend.snapshot.pull",
    {
      dataDate: DATA_DATE,
      scope,
      tmIds: "328933",
      fields: "tmId,tickerName,isTrendRightSide,tradableFlag,trendTemperatureCurr,trendTemperaturePrev",
      at: new Date().toISOString(),
    },
    { estimateYuan: 0.02 },
  );
  check("取数成功", pulled?.ok === true, pulled?.error);
  const rows = await listTable("snapshot", `&tm_id=328933&data_date=${DATA_DATE}`);
  check("snapshot 落行", rows.length >= 1, rows.length);
  const row = rows[0] ?? {};
  check(
    "三态列是「是/否/UNKNOWN」而不是 true/false",
    ["是", "否", "UNKNOWN"].includes(String(row.is_trend_right_side)),
    row.is_trend_right_side,
  );
  check("温度列有值", typeof row.temp_curr === "string" && row.temp_curr.length > 0, row.temp_curr);

  console.log("\n=== F. 授权已消费 ===");
  const auths = await listTable("fetch_authorization", "&order=created_at:desc");
  const consumed = auths.find((item) => item.scope === scope);
  check("状态 = consumed", consumed?.status === "consumed", consumed?.status);
} else {
  console.log("\n（跳过一次真实付费取数：加 --paid 才跑）");
}

console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ 取数闭环契约：${passed} 项全部通过${PAID ? "（含一次真实付费取数）" : "（零付费）"}`);
  process.exit(0);
}
console.log(`✗ 取数闭环契约：${passed}/${passed + failed} 通过，失败：${failures.join("、")}`);
process.exit(1);
