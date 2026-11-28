#!/usr/bin/env node
/**
 * 应用级 DSN 派生的契约测试（N 卡 R1）。
 *
 *   node --no-warnings scripts/verify-dsn.ts
 *
 * 为什么值得单独一个门禁：`modu_cmd_entity` 的主键是 `(resource, id)`、**没有 app 维度**，
 * `modu_audit_log` 也没有 app 列。多应用共用一个库不是「风格问题」，是**静默串数据**：
 * 两个应用撞上同名 resource 就互相覆盖，不报错，只是数字对不上。
 * 这条规则一旦回退，症状要到客户现场才看得见，所以用零依赖的纯函数测试钉住。
 */
import assert from "node:assert/strict";

const root = new URL("..", import.meta.url).pathname;
// 直接测纯函数模块：`apps.ts` 会连带加载 @modu/native（缺原生绑定时连测试都跑不起来）
const { dsnForApp, dsnProblems } = await import(`${root}modu-server/src/dsn.ts`);

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

console.log("应用级 DSN 派生（R1）");

const app = (id: string) => ({ id, dir: `/tmp/${id}` });

// ---- 1. 派生 ----
check("模板展开 {app}", dsnForApp("trend", { MODU_PG_DSN_TEMPLATE: "postgres://h/modu_{app}" }) === "postgres://h/modu_trend");
check(
  "模板优先于裸 DSN（同时存在时不会退回裸 DSN）",
  dsnForApp("shop", {
    MODU_PG_DSN: "postgres://h/modu_prod",
    MODU_PG_DSN_TEMPLATE: "postgres://h/modu_{app}",
  }) === "postgres://h/modu_shop",
);
check("无模板时用裸 DSN", dsnForApp("trend", { MODU_PG_DSN: "postgres://h/x" }) === "postgres://h/x");
check("两者都没有 → undefined（走 PGlite）", dsnForApp("trend", {}) === undefined);
check("空串视同未配置", dsnForApp("trend", { MODU_PG_DSN: "   " }) === undefined);

// ---- 2. 单应用：裸 DSN 合法 ----
check("单应用 + 裸 DSN：放行", dsnProblems([app("trend")], { MODU_PG_DSN: "postgres://h/modu" }).length === 0);
check("单应用 + 模板：放行", dsnProblems([app("trend")], { MODU_PG_DSN_TEMPLATE: "postgres://h/modu_{app}" }).length === 0);
check("单应用 + 无 DSN：放行（PGlite）", dsnProblems([app("trend")], {}).length === 0);

// ---- 3. 多应用：裸 DSN 必须拒绝 ----
{
  const problems = dsnProblems([app("trend"), app("shop")], { MODU_PG_DSN: "postgres://h/modu" });
  check("多应用 + 裸 DSN：拒绝启动", problems.length === 1, problems);
  check(
    "报错点名要改用 MODU_PG_DSN_TEMPLATE（可操作，不是「配置错误」）",
    problems[0]?.includes("MODU_PG_DSN_TEMPLATE") === true,
    problems[0],
  );
  check("报错说明后果（跨应用串号）", problems[0]?.includes("串号") === true, problems[0]);
}

// ---- 4. 多应用 + 模板：放行，但展开后必须互不相同 ----
check(
  "多应用 + 模板：放行",
  dsnProblems([app("trend"), app("shop")], { MODU_PG_DSN_TEMPLATE: "postgres://h/modu_{app}" }).length === 0,
);
{
  const problems = dsnProblems([app("trend"), app("shop")], { MODU_PG_DSN_TEMPLATE: "postgres://h/modu" });
  check("模板缺 {app}：拒绝（等于一个裸 DSN）", problems.length === 1, problems);
  check("模板缺 {app} 的报错点名占位符", problems[0]?.includes("{app}") === true, problems[0]);
}
{
  // {app} 只出现在 query 参数里：库名仍然相同 → 还是共库
  const problems = dsnProblems([app("trend"), app("shop")], {
    MODU_PG_DSN_TEMPLATE: "postgres://h/modu?application_name={app}",
  });
  check("模板里 {app} 不在库名段：拒绝（展开后撞车）", problems.length === 1, problems);
  check("撞车报错点名两个应用", /trend/.test(problems[0] ?? "") && /shop/.test(problems[0] ?? ""), problems[0]);
}

// ---- 5. 多应用 + 既无模板也无裸 DSN：各走各的 PGlite，合法 ----
check(
  "多应用 + 无 DSN：放行（PGlite 各自 dataDir）",
  dsnProblems([app("trend"), app("shop")], {}).length === 0,
);

// ---- 6. 边界：空应用列表不该炸 ----
assert.doesNotThrow(() => dsnProblems([], { MODU_PG_DSN: "postgres://h/modu" }));
check("空应用列表不抛错", true);

console.log("\n────────────────────────────────────────────────────────────");
if (failed === 0) {
  console.log(`✓ 应用级 DSN：${passed} 项全部通过`);
  process.exit(0);
}
console.log(`✗ 应用级 DSN：${passed} 通过 / ${failed} 失败：${failures.join("；")}`);
process.exit(1);
