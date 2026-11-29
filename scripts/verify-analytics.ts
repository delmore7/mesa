/**
 * 分析执行器契约门禁（B3 / analytics.md §6）：`node --no-warnings scripts/verify-analytics.ts`
 *
 * 白盒直跑 CommandService（内存 PGlite，零网络）。断言：
 *  1. 三个真实指标闭环：count / sum+dimension / avg+filter 与手算一致（含 group by 与静态过滤）；
 *  2. 无权限泄露：tenant 与 self 两个 dataScope 的 actor 对同一指标返回不同行集（行级下推生效）；
 *     无权限 actor → ANALYTICS_FORBIDDEN；维度白名单外 → ANALYTICS_DIMENSION_INVALID；
 *  3. 下推失败显式降级：非本机 app 段指标 → ANALYTICS_PUSHDOWN_UNSUPPORTED；
 *  4. IR 校验：metrics/charts 结构/词表/跨文件引用（缺失 metric、x 不在 dimensions）→ 报错。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseChartsFile, parseMetricsFile } from "../packages/core/src/analytics/metrics.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
function expectCode(run: () => Promise<unknown>, code: string): Promise<{ matched: boolean; error?: string }> {
  return run()
    .then(() => ({ matched: false, error: "没有抛错" }))
    .catch((error: { code?: string; message?: string }) => ({ matched: error.code === code, error: `${error.code ?? "?"}: ${error.message ?? error}` }));
}

const tmp = mkdtempSync(path.join(tmpdir(), "modu-analytics-"));
const projectDir = path.join(tmp, "proj");
try {
  const modu = path.join(projectDir, ".modu");
  mkdirSync(modu, { recursive: true });
  writeFileSync(path.join(modu, "project.json"), JSON.stringify({ version: 1, id: "analytics-verify", title: "分析门禁", defaultRoute: "/" }));
  writeFileSync(
    path.join(modu, "models.json"),
    JSON.stringify([
      {
        version: 1,
        id: "orders",
        table: "orders",
        title: "订单",
        columns: [
          { name: "org_id", type: "string" },
          { name: "owner_id", type: "string" },
          { name: "amount", type: "number" },
          { name: "status", type: "string" },
          { name: "region", type: "string" },
        ],
      },
    ]),
  );
  writeFileSync(path.join(modu, "commands.json"), "[]");
  for (const file of ["integrations.json", "rules.json", "schedules.json", "menus.json"]) {
    writeFileSync(path.join(modu, file), "[]");
  }
  writeFileSync(
    path.join(modu, "iam.json"),
    JSON.stringify({
      version: 1,
      users: [
        { id: "u-mgr", username: "mgr", status: "active", orgId: "o-a" },
        { id: "u-self", username: "self", status: "active", orgId: "o-a" },
        { id: "u-none", username: "none", status: "active", orgId: "o-a" },
      ],
      roles: [
        { id: "r-mgr", code: "mgr", name: "看全量" },
        { id: "r-self", code: "self", name: "只看自己" },
      ],
      userRoles: [
        { userId: "u-mgr", roleId: "r-mgr" },
        { userId: "u-self", roleId: "r-self" },
        { userId: "u-none", roleId: "r-none-missing" },
      ],
      orgs: [
        { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 },
        { id: "o-a", parentId: "o-root", code: "a", name: "水厂A", orgType: "site", path: "/root/a/", status: "active", sort: 2 },
        { id: "o-b", parentId: "o-root", code: "b", name: "水厂B", orgType: "site", path: "/root/b/", status: "active", sort: 3 },
      ],
      rolePermissions: [
        { roleId: "r-mgr", permissionCode: "analytics.orders.read", dataScope: "tenant" },
        { roleId: "r-self", permissionCode: "analytics.orders.read", dataScope: "self" },
      ],
    }),
  );
  writeFileSync(
    path.join(modu, "metrics.json"),
    JSON.stringify([
      { version: 1, id: "metric.orders.count", title: "订单数", table: "modu_app.orders", measure: { agg: "count" }, permission: "analytics.orders.read" },
      { version: 1, id: "metric.orders.sum-region", title: "分区订单额", table: "modu_app.orders", measure: { agg: "sum", column: "amount" }, dimensions: ["region", "status"], permission: "analytics.orders.read" },
      { version: 1, id: "metric.orders.avg-paid", title: "已支付均价", table: "modu_app.orders", measure: { agg: "avg", column: "amount" }, filter: { status: "eq.paid" }, permission: "analytics.orders.read" },
    ]),
  );
  writeFileSync(
    path.join(modu, "charts.json"),
    JSON.stringify([{ version: 1, id: "chart.orders.region", title: "分区域", metric: "metric.orders.sum-region", chart: "bar", x: "region" }]),
  );

  const { CommandService } = await import(path.join(root, "modu-server/src/logicService.ts"));
  const service = await CommandService.create({ projectDir });
  try {
    // 种数据（白盒直写项目库真表）
    const { asSqlDatabase } = await import(path.join(root, "modu-server/src/projectDb.ts"));
    const db = asSqlDatabase(service.projectDb as never);
    const rows: Array<[string, string, number, string, string]> = [
      ["o-a", "u-self", 100, "paid", "A"],
      ["o-a", "u-mgr", 200, "paid", "B"],
      ["o-a", "u-mgr", 50, "draft", "A"],
      ["o-b", "u-mgr", 300, "paid", "B"],
    ];
    for (const [org, owner, amount, status, region] of rows) {
      await db.query(`insert into modu_app.orders (org_id, owner_id, amount, status, region) values ($1,$2,$3,$4,$5)`, [org, owner, amount, status, region]);
    }

    console.log("=== 1. 三个真实指标闭环 ===");
    const count = await service.runMetricQuery("u-mgr", { metric: "metric.orders.count" });
    check("count(*) 指标：tenant 视角 4 行、value=4", count.rows.length === 1 && Number(count.rows[0]!.value) === 4, count);
    const byRegion = await service.runMetricQuery("u-mgr", { metric: "metric.orders.sum-region" });
    const regionMap = Object.fromEntries(byRegion.rows.map((row) => [`${row.region}/${row.status}`, Number(row.value)]));
    check("sum+dimension：按 region/status 分组与手算一致", regionMap["A/paid"] === 100 && regionMap["B/paid"] === 500 && regionMap["A/draft"] === 50, regionMap);
    const avgPaid = await service.runMetricQuery("u-mgr", { metric: "metric.orders.avg-paid" });
    check("avg+静态 filter（status=paid）：(100+200+300)/3=200", avgPaid.rows.length === 1 && Number(avgPaid.rows[0]!.value) === 200, avgPaid);

    console.log("=== 2. 无权限泄露（行级下推）===");
    const selfCount = await service.runMetricQuery("u-self", { metric: "metric.orders.count" });
    check("self scope：只看到自己 1 行", selfCount.rows.length === 1 && Number(selfCount.rows[0]!.value) === 1, selfCount);
    const selfRegion = await service.runMetricQuery("u-self", { metric: "metric.orders.sum-region" });
    check("self scope 分组行集与 tenant 不同（下推生效）", selfRegion.rows.length === 1 && Number(selfRegion.rows[0]!.value) === 100, selfRegion.rows);
    const forbidden = await expectCode(() => service.runMetricQuery("u-none", { metric: "metric.orders.count" }), "ANALYTICS_FORBIDDEN");
    check("无权限 actor → ANALYTICS_FORBIDDEN", forbidden.matched, forbidden.error);
    const badDim = await expectCode(() => service.runMetricQuery("u-mgr", { metric: "metric.orders.count", dimensions: ["region"] }), "ANALYTICS_DIMENSION_INVALID");
    check("白名单外维度 → ANALYTICS_DIMENSION_INVALID（只能收窄）", badDim.matched, badDim.error);

    console.log("=== 3. 下推失败显式降级 ===");
    service.metrics.push({ version: 1, id: "metric.external", title: "外部表", table: "public.modu_param", measure: { agg: "count" }, permission: "analytics.orders.read" });
    const unsupported = await expectCode(() => service.runMetricQuery("u-mgr", { metric: "metric.external" }), "ANALYTICS_PUSHDOWN_UNSUPPORTED");
    check("非 modu_app 段指标 → ANALYTICS_PUSHDOWN_UNSUPPORTED", unsupported.matched, unsupported.error);

    console.log("=== 4. IR 校验（fail-closed）===");
    const badMetric = parseMetricsFile([{ version: 1, id: "x.bad", title: "坏", table: "orders", measure: { agg: "sum" }, permission: "p" }]);
    check("metrics 校验：表非 modu_app.* / sum 缺 column 均报错", badMetric.errors.length >= 2, badMetric.errors);
    const parsedMetrics = parseMetricsFile(JSON.parse(JSON.stringify(service.metrics.filter((item) => item.id !== "metric.external"))));
    const badChart = parseChartsFile([{ version: 1, id: "chart.missing", title: "缺引用", metric: "metric.ghost", chart: "bar", x: "region" }], parsedMetrics.metrics);
    check("charts 校验：引用不存在的 metric → 报错", badChart.errors.some((message) => message.includes("metric 引用不存在")), badChart.errors);
    const badX = parseChartsFile([{ version: 1, id: "chart.badx", title: "坏 x", metric: "metric.orders.count", chart: "bar", x: "region" }], parsedMetrics.metrics);
    check("charts 校验：x 不在 metric.dimensions → 报错", badX.errors.some((message) => message.includes("不在指标")), badX.errors);
  } finally {
    await service.close();
  }
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
  assert.ok(true);
}

console.log(`\n析执行器契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
