/**
 * 闸门参数契约：**阈值与今日已花都从 PGlite 读**（AGENTS 铁律 2）。
 *
 *   node scripts/verify-gate-params.mjs
 *
 * 前置：serve 在 :5190 跑着 trend 项目（脚本只发 HTTP，不直连库）。
 *   MODU_PROJECT_DIR=<trend> VITE_PORT_SERVER=5190 MODU_AUTH_DISABLED=1 MODU_DEV_ACTOR=dev \
 *   MODU_CORS_ORIGINS=http://127.0.0.1:3305 node modu-server/src/cli.ts serve
 *
 * 断言（全程走 `/api/replay` = dryRun 全管道但强制回滚，因此**不产生任何台账行**）：
 *  A. 参数表把某 scope 的上限改成 1000 → 放行，且 derived.dailyCap = 1000（不是命令里的 0.05 兜底）
 *  B. 只把该 scope 上限改成 0.001 → 拒绝（DECISION_REJECTED）
 *  C. derived.spentToday = `cost_ledger` 今日已授权合计（服务端算的，不是请求体传的）
 *  D. 请求体伪造 dailyCapYuan 无效：库里的值覆盖请求体
 */
const SERVER = process.env.TREND_SERVER_URL ?? "http://127.0.0.1:5190";
const ACTOR = process.env.TREND_ACTOR ?? "gate-verify";
const SCOPE = "gate-verify";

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

const headers = { "content-type": "application/json", "x-modu-actor": ACTOR };

async function putParam(key, value) {
  const response = await fetch(`${SERVER}/api/params/global/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ value }),
  });
  return response.ok;
}

/** 删除参数（回到「未配置」而不是留一个测试值） */
async function deleteParam(key) {
  // DELETE 不带 content-type：空 JSON body 会被 Fastify 拒（服务端已放宽，这里也别无谓地声明类型）
  await fetch(`${SERVER}/api/params/global/${encodeURIComponent(key)}`, {
    method: "DELETE",
    headers: { "x-modu-actor": ACTOR },
  }).catch(() => undefined);
}

async function replay(input, params) {
  const response = await fetch(`${SERVER}/api/replay/trend.snapshot.fetch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input, params }),
  });
  return response.json();
}

/** 今日已授权台账合计；scope 给出时只算该段（闸门就是按段独立的） */
async function readLedgerSpentToday(scope) {
  const response = await fetch(
    `${SERVER}/api/data/project/project:modu_app.cost_ledger?range=%5B0%2C500%5D&order=at:desc`,
    { headers },
  );
  if (!response.ok) return undefined;
  const rows = await response.json();
  const today = new Date().toISOString().slice(0, 10);
  return rows
    .filter((row) => String(row.at ?? "").startsWith(today) && row.authorized === true)
    .filter((row) => (scope === undefined ? true : row.scope === scope))
    .reduce((sum, row) => sum + Number(row.actual_yuan ?? row.estimate_yuan ?? 0), 0);
}

// 开工前先清掉上次可能留下的测试参数，避免跨次运行互相干扰
await deleteParam(`fetch.dailyCap.${SCOPE}`);

const baseInput = {
  at: new Date().toISOString(),
  dataDate: "2026-10-30",
  scope: SCOPE,
  rowsCount: 1,
  fields: ["a"],
  confirmYuan: 0.02,
};
const baseParams = { estimateYuan: 0.01 };

console.log("=== A. 参数表设 1000 → 放行，且 derived 用的是库里的值 ===");
await putParam(`fetch.dailyCap.${SCOPE}`, 1000);
const allowA = await replay(baseInput, baseParams);
const derivedA = allowA?.data?.derived ?? {};
check("放行", allowA?.ok === true, allowA?.error);
check("derived.dailyCap = 1000（来自 modu_param，不是 0.05 兜底）", derivedA.dailyCap === 1000, derivedA.dailyCap);
check("derived.spentToday 有值（服务端从 cost_ledger 算的）", typeof derivedA.spentToday === "number", derivedA.spentToday);

console.log("\n=== B. 只改这一行 → 0.001 → 拒绝 ===");
await putParam(`fetch.dailyCap.${SCOPE}`, 0.001);
const rejectB = await replay(baseInput, baseParams);
check("拒绝（DECISION_REJECTED）", rejectB?.ok === false && rejectB?.error?.code === "DECISION_REJECTED", rejectB?.error);

console.log("\n=== C. spentToday = 该 scope 今日已授权台账合计（不串段）===");
const ledgerScope = await readLedgerSpentToday(SCOPE);
const ledgerAll = await readLedgerSpentToday(undefined);
check("台账可读", typeof ledgerScope === "number" && typeof ledgerAll === "number", { ledgerScope, ledgerAll });
await putParam(`fetch.dailyCap.${SCOPE}`, 1000);
const allowC = await replay(baseInput, baseParams);
const derivedC = allowC?.data?.derived ?? {};
check(
  `derived.spentToday(${SCOPE}) 等于该段台账合计`,
  Math.abs(Number(derivedC.spentToday) - Number(ledgerScope)) < 1e-9,
  { derived: derivedC.spentToday, scopeSum: ledgerScope },
);
if (ledgerAll > ledgerScope) {
  check(
    "其它段的已花不计入本段（闸门按段独立）",
    Number(derivedC.spentToday) < ledgerAll,
    { derived: derivedC.spentToday, allScopes: ledgerAll },
  );
}

console.log("\n=== D. 请求体伪造上限无效（库里的值优先）===");
await putParam(`fetch.dailyCap.${SCOPE}`, 0.001);
const spoof = await replay(baseInput, { ...baseParams, dailyCapYuan: 9999, spentTodayYuan: 0 });
check("伪造 dailyCapYuan=9999 仍然被拒", spoof?.ok === false && spoof?.error?.code === "DECISION_REJECTED", spoof?.error);

// 清理：测试参数不留痕（否则会污染项目的参数表）
await deleteParam(`fetch.dailyCap.${SCOPE}`);

console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ 闸门参数契约：${passed} 项全部通过`);
  process.exit(0);
}
console.log(`✗ 闸门参数契约：${passed}/${passed + failed} 通过，失败：${failures.join("、")}`);
process.exit(1);
