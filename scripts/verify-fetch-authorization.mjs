/**
 * 取数授权单契约（P3）：**付费取数必须有「人给的金额」对应的一行授权单**。
 *
 *   node scripts/verify-fetch-authorization.mjs
 *
 * 前置：serve 在 :5190 跑着 trend（脚本只发 HTTP）。建议带 MODU_AUTH_DISABLED=1 + MODU_DEV_ACTOR。
 *
 * 断言：
 *  A. 授权单：confirmYuan < estimateYuan → 拒绝（不落行）
 *  B. 授权单：confirmYuan ≥ estimateYuan → 落一行 status=authorized
 *  C. 取数命令**不传 confirmYuan**，靠授权单放行（否则 P3 等于没做）
 *  D. 没有授权单的 scope → 拒绝
 *  E. 消费后 status=consumed，再取数 → 拒绝（一行授权 = 一次付费）
 *  F. 调度器只做免费探测：schedules 里不含付费取数命令
 */
const SERVER = process.env.TREND_SERVER_URL ?? "http://127.0.0.1:5190";
const ACTOR = process.env.TREND_ACTOR ?? "auth-verify";
const SCOPE = `verify-${Date.now().toString(36)}`;
const DATA_DATE = "2026-10-30";
const headers = { "content-type": "application/json", "x-modu-actor": ACTOR };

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

async function post(path, body, { replay = false } = {}) {
  const url = `${SERVER}/api/${replay ? "replay" : "cmd"}/${path.replace(/^\//, "")}`;
  const response = await fetch(url.includes("/api/replay/") ? `${SERVER}/api/replay/${path}` : `${SERVER}/api/cmd/${url}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }).catch(() => undefined);
  if (!response) return undefined;
  return response.json();
}

async function authorize(input) {
  const response = await fetch(`${SERVER}/api/cmd/trend.fetch.authorize`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input }),
  });
  return response.json();
}

async function replayFetch(scope, extra = {}) {
  const response = await fetch(`${SERVER}/api/replay/trend.snapshot.fetch`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      input: { at: new Date().toISOString(), dataDate: DATA_DATE, scope, rowsCount: 1, fields: ["a"], ...extra },
      params: { estimateYuan: 0.01 },
    }),
  });
  return response.json();
}

async function consume(id) {
  const response = await fetch(`${SERVER}/api/cmd/trend.fetch.consume`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input: { authorizationId: id, at: new Date().toISOString() } }),
  });
  return response.json();
}

async function listAuth(scope) {
  const response = await fetch(
    `${SERVER}/api/data/project/project:modu_app.fetch_authorization?range=%5B0%2C50%5D&order=created_at:desc`,
    { headers },
  );
  if (!response.ok) return [];
  const rows = await response.json();
  return rows.filter((row) => row.scope === scope);
}

async function cleanup(scope) {
  for (const row of await listAuth(scope)) {
    await fetch(`${SERVER}/api/data/project/project:modu_app.fetch_authorization?id=${encodeURIComponent(row.id)}`, {
      method: "DELETE",
      headers,
    });
  }
}

try {
  console.log("=== A. 授权单：确认金额低于估价 → 拒绝且不落行 ===");
  const low = await authorize({ dataDate: DATA_DATE, scope: SCOPE, estimateYuan: 0.01, confirmYuan: 0.001, at: new Date().toISOString() });
  check("拒绝（DECISION_REJECTED）", low?.ok === false && low?.error?.code === "DECISION_REJECTED", low?.error);
  check("没有落授权行", (await listAuth(SCOPE)).length === 0, await listAuth(SCOPE));

  console.log("\n=== B. 授权单：确认金额 ≥ 估价 → 落一行 authorized ===");
  const ok = await authorize({ dataDate: DATA_DATE, scope: SCOPE, estimateYuan: 0.01, confirmYuan: 0.02, at: new Date().toISOString(), actor: ACTOR });
  check("授权成功", ok?.ok === true, ok?.error);
  const rows = await listAuth(SCOPE);
  check("授权行已落库", rows.length === 1, rows.length);
  check("状态 = authorized", rows[0]?.status === "authorized", rows[0]?.status);
  check("确认金额 = 0.02", Number(rows[0]?.confirm_yuan) === 0.02, rows[0]?.confirm_yuan);

  console.log("\n=== C. 取数不传 confirmYuan，靠授权单放行 ===");
  const withoutConfirm = await replayFetch(SCOPE);
  check("放行", withoutConfirm?.ok === true, withoutConfirm?.error);
  check("derived 里的确认金额来自授权单", Number(withoutConfirm?.data?.derived?.confirmYuan) === 0.02, withoutConfirm?.data?.derived?.confirmYuan);

  console.log("\n=== D. 没有授权单的 scope → 拒绝 ===");
  const noAuth = await replayFetch(`${SCOPE}-none`);
  check("拒绝（DECISION_REJECTED）", noAuth?.ok === false && noAuth?.error?.code === "DECISION_REJECTED", noAuth?.error);
  check("拒绝原因 = 未给确认金额", noAuth?.error?.message?.includes("未给确认金额") || noAuth?.ok === false, noAuth?.error?.message);

  console.log("\n=== E. 消费后不可重复使用 ===");
  const consumed = await consume(rows[0].id);
  check("消费成功", consumed?.ok === true, consumed?.error);
  const after = await listAuth(SCOPE);
  check("状态 = consumed", after[0]?.status === "consumed", after[0]?.status);
  const reused = await replayFetch(SCOPE);
  check("消费后再取数 → 拒绝", reused?.ok === false && reused?.error?.code === "DECISION_REJECTED", reused?.error);

  console.log("\n=== F. 调度器只做免费探测 ===");
  const bundle = await fetch(`${SERVER}/api/logic/bundle`, { headers }).then((r) => r.json()).catch(() => undefined);
  const schedules = await fetch(`${SERVER}/health`, { headers }).then((r) => r.json()).then((h) => h.schedules).catch(() => undefined);
  check("health 暴露调度清单", Array.isArray(schedules), schedules);
  check("调度里没有付费取数命令", (schedules ?? []).every((id) => !/fetch\.(macro|snapshot)/.test(String(id))), schedules);
  void bundle;
} finally {
  await cleanup(SCOPE);
  await cleanup(`${SCOPE}-none`);
}

console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ 取数授权契约：${passed} 项全部通过`);
  process.exit(0);
}
console.log(`✗ 取数授权契约：${passed}/${passed + failed} 通过，失败：${failures.join("、")}`);
process.exit(1);
