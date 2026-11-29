#!/usr/bin/env node
/**
 * 原生工作流运行时门禁（N1，workflow-native.md）：`node scripts/verify-workflow-native.mjs`
 *
 * 白盒 PGlite 内存库（零网络）。断言：
 *  1. 定义校验：非法定义（缺 start / 环 / 边悬空）拒绝；
 *  2. 条件边：amount<1000 走 default 直达 end（不建财务任务）；amount≥1000 建财务任务；
 *  3. any 审批：任一审批人通过即推进，同节点其余待办取消；
 *  4. all 审批（会签）：全部通过才推进；
 *  5. 驳回：实例 rejected、待办取消、事件在案；
 *  6. 事件与行核验：实例/任务/事件落 `modu_rt.wf_*`（平台自有库，零外部依赖）。
 */
import { PGlite } from "@electric-sql/pglite";

import { migrateRtSchema } from "../modu-server/src/rtSchema.ts";
import { openRawDb } from "../modu-server/src/store.ts";
import { ensureMbel, evalMbelSync, setWasmBytesLoader } from "../packages/core/src/mbel/bridge.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  approveTask,
  getInstance,
  listEvents,
  listPendingTasks,
  rejectTask,
  saveDefinition,
  startInstance,
  validateDefinition,
} from "../modu-server/src/wfNative.ts";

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

const baseDefinition = {
  schemaVersion: "1.0",
  key: "expense-approval",
  name: "费用审批",
  version: "1.0.0",
  nodes: [
    { id: "start", type: "start", name: "发起" },
    { id: "mgr", type: "approval", name: "主管审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
    { id: "cond", type: "condition", name: "金额条件" },
    { id: "fin", type: "approval", name: "财务审批", config: { assignees: [{ source: "user", value: "u-fin" }], mode: "any" } },
    { id: "end", type: "end", name: "结束" },
  ],
  edges: [
    { id: "e1", source: "start", target: "mgr" },
    { id: "e2", source: "mgr", target: "cond" },
    { id: "e3", source: "cond", target: "fin", condition: { schemaVersion: "1.0", dialect: "standard", source: "form.amount >= 1000" } },
    { id: "e4", source: "cond", target: "end", isDefault: true },
    { id: "e5", source: "fin", target: "end" },
  ],
};

const resolver = async (assignee, ctx) => {
  if (assignee.source === "user" || assignee.source === "role") return [assignee.value];
  if (assignee.source === "formField") {
    const value = ctx.form?.[assignee.field];
    return value === undefined ? [] : [String(value)];
  }
  if (assignee.source === "initiator") return [ctx.initiator];
  if (assignee.source === "expression") {
    const value = evalMbelSync(assignee.expression.source, { form: ctx.form, initiator: ctx.initiator });
    return Array.isArray(value) ? value.map(String) : [String(value)];
  }
  return [];
};

// Node 宿主注入 wasm 读取（与 modu-server 的 injectMbelKernel 同一份 vendor 产物）
const wasmUrl = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "packages/core/src/mbel/vendor/mbel-0.5.0.wasm");
setWasmBytesLoader(() => readFileSync(wasmUrl));

const db = await openRawDb({ pglite: new PGlite() });
try {
  await ensureMbel();
  await migrateRtSchema(db);

  console.log("=== 1. 定义校验 ===");
  const noStart = { ...baseDefinition, nodes: baseDefinition.nodes.filter((node) => node.type !== "start") };
  check("缺 start → 拒绝", validateDefinition(noStart).some((message) => message.includes("start")), validateDefinition(noStart));
  const cyclic = {
    ...baseDefinition,
    edges: [...baseDefinition.edges, { id: "e6", source: "fin", target: "mgr" }],
  };
  check("前向环 → 拒绝", validateDefinition(cyclic).some((message) => message.includes("前向环")), validateDefinition(cyclic));
  const dangling = { ...baseDefinition, edges: [...baseDefinition.edges, { id: "e7", source: "end", target: "ghost" }] };
  check("边指向不存在节点 → 拒绝", validateDefinition(dangling).some((message) => message.includes("不存在")), validateDefinition(dangling));
  await saveDefinition(db, baseDefinition);

  console.log("=== 2. 条件边（金额小额直达 end） ===");
  const small = await startInstance(db, baseDefinition, { businessKey: "WF-NATIVE-SMALL", data: { amount: 100 }, initiator: "u1", resolver });
  const smallTasks = await listPendingTasks(db, small.id);
  check("小额：主管任务已创建", smallTasks.length === 1 && smallTasks[0].assignee === "u-mgr", smallTasks);
  const smallApproved = await approveTask(db, { instanceId: small.id, taskId: smallTasks[0].id, actor: "u-mgr", comment: "小额通过", resolver });
  check("小额：主管通过后直达 completed（无财务任务）", smallApproved.status === "completed" && (await listPendingTasks(db, small.id)).length === 0, smallApproved);
  const smallEvents = await listEvents(db, small.id);
  check(
    "小额：事件链 started → node.entered → tasks.created → task.approved → completed",
    ["instance.started", "instance.node.entered", "instance.tasks.created", "instance.task.approved", "instance.completed"].every((type) => smallEvents.some((event) => event.type === type)),
    smallEvents.map((event) => event.type),
  );

  console.log("=== 3. 条件边（大额经财务）+ any 审批 ===");
  const big = await startInstance(db, baseDefinition, { businessKey: "WF-NATIVE-BIG", data: { amount: 5000 }, initiator: "u1", resolver });
  let tasks = await listPendingTasks(db, big.id);
  await approveTask(db, { instanceId: big.id, taskId: tasks[0].id, actor: "u-mgr", comment: "主管通过", resolver });
  tasks = await listPendingTasks(db, big.id);
  check("大额：主管通过后出现财务任务", tasks.length === 1 && tasks[0].assignee === "u-fin", tasks);
  const bigDone = await approveTask(db, { instanceId: big.id, taskId: tasks[0].id, actor: "u-fin", comment: "财务通过", resolver });
  check("大额：财务通过后 completed", bigDone.status === "completed", bigDone);

  console.log("=== 4. any 多审批人：任一通过即推进、其余取消 ===");
  const anyDef = {
    ...baseDefinition,
    key: "any-approval",
    nodes: [
      { id: "start", type: "start", name: "发起" },
      { id: "any", type: "approval", name: "任一人审批", config: { assignees: [{ source: "user", value: "u-a" }, { source: "user", value: "u-b" }], mode: "any" } },
      { id: "end", type: "end", name: "结束" },
    ],
    edges: [
      { id: "a1", source: "start", target: "any" },
      { id: "a2", source: "any", target: "end" },
    ],
  };
  await saveDefinition(db, anyDef);
  const any = await startInstance(db, anyDef, { businessKey: "WF-NATIVE-ANY", data: {}, initiator: "u1", resolver });
  const anyTasks = await listPendingTasks(db, any.id);
  check("any：两人任务都创建", anyTasks.length === 2, anyTasks);
  const anyResult = await approveTask(db, { instanceId: any.id, taskId: anyTasks[0].id, actor: "u-a", resolver });
  check("any：一人通过 → completed 且另一人待办取消", anyResult.status === "completed" && (await listPendingTasks(db, any.id)).length === 0, anyResult);

  console.log("=== 5. all 会签：全部通过才推进 ===");
  const allDef = { ...anyDef, key: "all-approval" };
  allDef.nodes = allDef.nodes.map((node) => (node.id === "any" ? { ...node, name: "会签", config: { ...node.config, mode: "all" } } : node));
  await saveDefinition(db, allDef);
  const all = await startInstance(db, allDef, { businessKey: "WF-NATIVE-ALL", data: {}, initiator: "u1", resolver });
  let allTasks = await listPendingTasks(db, all.id);
  const first = await approveTask(db, { instanceId: all.id, taskId: allTasks[0].id, actor: "u-a", resolver });
  allTasks = await listPendingTasks(db, all.id);
  check("all：第一票后仍在途、剩一票", first.status === "running" && allTasks.length === 1, { first, allTasks });
  const second = await approveTask(db, { instanceId: all.id, taskId: allTasks[0].id, actor: "u-b", resolver });
  check("all：第二票后 completed", second.status === "completed", second);

  console.log("=== 6. 驳回 ===");
  const rejectRun = await startInstance(db, baseDefinition, { businessKey: "WF-NATIVE-REJECT", data: { amount: 5000 }, initiator: "u1", resolver });
  const rejectTasks = await listPendingTasks(db, rejectRun.id);
  const rejected = await rejectTask(db, { instanceId: rejectRun.id, taskId: rejectTasks[0].id, actor: "u-mgr", comment: "驳回", resolver });
  const rejectedState = await getInstance(db, rejectRun.id);
  check("驳回：实例 rejected、待办清空", rejected.status === "rejected" && (await listPendingTasks(db, rejectRun.id)).length === 0 && rejectedState?.status === "rejected", rejectedState);
  const rejectEvents = await listEvents(db, rejectRun.id);
  check("驳回：instance.rejected 事件在案", rejectEvents.some((event) => event.type === "instance.rejected"), rejectEvents.map((event) => event.type));

  console.log("=== 7. 持久化（rt 段自有表，零外部依赖） ===");
  const counts = await db.query("select (select count(*)::int from modu_rt.wf_definitions) as defs, (select count(*)::int from modu_rt.wf_instances) as instances, (select count(*)::int from modu_rt.wf_tasks) as tasks, (select count(*)::int from modu_rt.wf_events) as events");
  const row = counts.rows[0];
  check("rt 表落库：定义/实例/任务/事件均 > 0", row.defs >= 3 && row.instances >= 4 && row.tasks >= 4 && row.events >= 10, row);
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await db.close();
}

console.log(`\n${failed === 0 ? "✓" : "✗"} 原生工作流运行时：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
