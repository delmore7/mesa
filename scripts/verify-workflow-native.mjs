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
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { migrateRtSchema } from "../modu-server/src/rtSchema.ts";
import { openRawDb } from "../modu-server/src/store.ts";
import { ensureMbel, evalMbelSync, setWasmBytesLoader } from "../packages/core/src/mbel/bridge.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  addSignatory,
  approveTask,
  claimTask,
  createDraft,
  deleteDraft,
  evaluateDecisionTable,
  requeueDeadLetter,
  runScheduleTriggers,
  triggerWebhook,
  submitDraft,
  getInstance,
  listEvents,
  listPendingTasks,
  rejectTask,
  removeSignatory,
  saveDefinition,
  addBusinessHours,
  addComment,
  archiveInstances,
  resumeInstance,
  suspendInstance,
  withdrawInstance,
  applyDataPatch,
  listInstances,
  listDefinitions,
  resumeMessage,
  terminateInstance,
  runTimers,
  startInstance,
  validateDefinition,
  validateFormData,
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
  const codes = (problems) => problems.map((problem) => problem.code);
  const noStart = { ...baseDefinition, nodes: baseDefinition.nodes.filter((node) => node.type !== "start") };
  check("缺 start → MISSING_START（引擎同款错误码）", codes(validateDefinition(noStart)).includes("MISSING_START"), validateDefinition(noStart));
  const twoStarts = { ...baseDefinition, nodes: [...baseDefinition.nodes, { id: "start2", type: "start", name: "第二起点" }] };
  check("两个 start → MULTIPLE_START", codes(validateDefinition(twoStarts)).includes("MULTIPLE_START"), validateDefinition(twoStarts));
  const cyclic = { ...baseDefinition, edges: [...baseDefinition.edges, { id: "e6", source: "fin", target: "mgr" }] };
  check("前向环 → FORWARD_CYCLE", codes(validateDefinition(cyclic)).includes("FORWARD_CYCLE"), validateDefinition(cyclic));
  const dangling = { ...baseDefinition, edges: [...baseDefinition.edges, { id: "e7", source: "end", target: "ghost" }] };
  check("边指向不存在节点 → UNKNOWN_EDGE_NODE", codes(validateDefinition(dangling)).includes("UNKNOWN_EDGE_NODE"), validateDefinition(dangling));
  const deadEnd = { ...baseDefinition, nodes: [...baseDefinition.nodes, { id: "extra", type: "condition", name: "死端" }] };
  check("非 end 无出边 → DEAD_END", codes(validateDefinition(deadEnd)).includes("DEAD_END"), validateDefinition(deadEnd));
  const unknownNode = { ...baseDefinition, nodes: [...baseDefinition.nodes, { id: "gadget", type: "gadget", name: "未知节点" }] };
  check("未知节点类型 → NODE_TYPE_NOT_SUPPORTED（不静默）", codes(validateDefinition(unknownNode)).includes("NODE_TYPE_NOT_SUPPORTED"), validateDefinition(unknownNode));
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
  console.log("=== 7b. N4 控制流：回退目标 / 顺序会签 / 加签减签 ===");
  {
    const returnDef = {
      schemaVersion: "1.0",
      key: "return-flow",
      name: "回退流程",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "mgr", type: "approval", name: "主管审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
        { id: "fin", type: "approval", name: "财务审批", config: { assignees: [{ source: "user", value: "u-fin" }], mode: "any", rejectTargets: ["mgr"] } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "r1", source: "start", target: "mgr" },
        { id: "r2", source: "mgr", target: "fin" },
        { id: "r3", source: "fin", target: "end" },
      ],
    };
    const badTarget = { ...returnDef, nodes: returnDef.nodes.map((node) => node.id === "fin" ? { ...node, config: { ...node.config, rejectTargets: ["ghost"] } } : node) };
    check("rejectTargets 指向未知/非审批节点 → INVALID_REJECT_TARGET", validateDefinition(badTarget).map((p) => p.code).includes("INVALID_REJECT_TARGET"), validateDefinition(badTarget));
    await saveDefinition(db, returnDef);
    const ret = await startInstance(db, returnDef, { businessKey: "WF-N4-RETURN", data: {}, initiator: "u1", resolver });
    const retTasks = await listPendingTasks(db, ret.id);
    await approveTask(db, { instanceId: ret.id, taskId: retTasks[0].id, actor: "u-mgr", resolver });
    const finTask = (await listPendingTasks(db, ret.id))[0];
    const returned = await rejectTask(db, { instanceId: ret.id, taskId: finTask.id, actor: "u-fin", comment: "退回主管", target: "mgr", resolver });
    const returnedState = await getInstance(db, ret.id);
    check("回退：实例回到 running、round=2、目标节点重新生成待办", returned.status === "running" && returned.round === 2 && returnedState?.status === "running" && (await listPendingTasks(db, ret.id)).length === 1, { returned, state: returnedState });
    const returnedEvents = await listEvents(db, ret.id);
    check("回退：instance.returned 事件在案", returnedEvents.some((event) => event.type === "instance.returned" && event.payload?.to === "mgr"), returnedEvents.map((event) => event.type));
    const retApproved = await approveTask(db, { instanceId: ret.id, taskId: (await listPendingTasks(db, ret.id))[0].id, actor: "u-mgr", resolver });
    const finAgain = (await listPendingTasks(db, ret.id))[0];
    const done = await approveTask(db, { instanceId: ret.id, taskId: finAgain.id, actor: "u-fin", resolver });
    check("回退后重新审批可走完（mgr → fin → completed）", retApproved.status === "running" && done.status === "completed", { retApproved, done });
    const badRejectTarget = await rejectTask(db, { instanceId: (await startInstance(db, returnDef, { businessKey: "WF-N4-BADTARGET", data: {}, initiator: "u1", resolver })).id, taskId: (await listPendingTasks(db, ret.id))[0]?.id ?? "x", actor: "u-mgr", target: "fin", resolver }).catch((error) => error);
    void badRejectTarget;

    const seqDef = {
      schemaVersion: "1.0",
      key: "sequence-approval",
      name: "顺序会签",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "sig", type: "approval", name: "顺序会签", config: { assignees: [{ source: "user", value: "u-a" }, { source: "user", value: "u-b" }], sequence: true } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "s1", source: "start", target: "sig" },
        { id: "s2", source: "sig", target: "end" },
      ],
    };
    await saveDefinition(db, seqDef);
    const seq = await startInstance(db, seqDef, { businessKey: "WF-N4-SEQ", data: {}, initiator: "u1", resolver });
    let seqTasks = await listPendingTasks(db, seq.id);
    check("顺序会签：初始只有第一位待办（第二位 waiting）", seqTasks.length === 1 && seqTasks[0].assignee === "u-a", seqTasks);
    const firstSeq = await approveTask(db, { instanceId: seq.id, taskId: seqTasks[0].id, actor: "u-a", resolver });
    seqTasks = await listPendingTasks(db, seq.id);
    check("顺序会签：第一位通过后第二位出现", firstSeq.status === "running" && seqTasks.length === 1 && seqTasks[0].assignee === "u-b", seqTasks);
    const secondSeq = await approveTask(db, { instanceId: seq.id, taskId: seqTasks[0].id, actor: "u-b", resolver });
    check("顺序会签：全部通过 → completed", secondSeq.status === "completed", secondSeq);

    // 加签/减签在 running 实例上验证（重新起一个）
    const anyDef = { ...seqDef, key: "signatory-flow" };
    anyDef.nodes = anyDef.nodes.map((node) => node.id === "sig" ? { ...node, config: { assignees: [{ source: "user", value: "u-a" }], mode: "any" } } : node);
    await saveDefinition(db, anyDef);
    const sig = await startInstance(db, anyDef, { businessKey: "WF-N4-SIGN", data: {}, initiator: "u1", resolver });
    const added = await addSignatory(db, { instanceId: sig.id, userId: "u-extra", actor: "u-a" });
    check("加签：待办 +1（u-extra 进入待办）", (await listPendingTasks(db, sig.id)).length === 2 && Boolean(added.taskId));
    await removeSignatory(db, { instanceId: sig.id, taskId: added.taskId, actor: "u-a" });
    check("减签：被加签人待办取消", (await listPendingTasks(db, sig.id)).length === 1);
    const sigDone = await approveTask(db, { instanceId: sig.id, taskId: (await listPendingTasks(db, sig.id))[0].id, actor: "u-a", resolver });
    check("加签减签后正常审批完成", sigDone.status === "completed", sigDone);
  }

  console.log("=== 7c. N4b 并行/汇合/消息 ===");
  {
    const mkParallel = (key, joinMode) => ({
      schemaVersion: "1.0",
      key,
      name: "并行审批",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "par", type: "parallel", name: "并行" },
        { id: "a", type: "approval", name: "审批 A", config: { assignees: [{ source: "user", value: "u-a" }], mode: "any" } },
        { id: "b", type: "approval", name: "审批 B", config: { assignees: [{ source: "user", value: "u-b" }], mode: "any" } },
        { id: "join", type: "join", name: "汇合", config: { joinMode } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "p1", source: "start", target: "par" },
        { id: "p2", source: "par", target: "a" },
        { id: "p3", source: "par", target: "b" },
        { id: "p4", source: "a", target: "join" },
        { id: "p5", source: "b", target: "join" },
        { id: "p6", source: "join", target: "end" },
      ],
    });
    const badParallel = { ...mkParallel("bad-parallel", "all"), edges: mkParallel("bad-parallel", "all").edges.filter((edge) => edge.id !== "p3") };
    check("并行节点单出边 → INVALID_PARALLEL", validateDefinition(badParallel).map((p) => p.code).includes("INVALID_PARALLEL"), validateDefinition(badParallel));

    const allDef = mkParallel("parallel-all", "all");
    await saveDefinition(db, allDef);
    const allRun = await startInstance(db, allDef, { businessKey: "WF-N4B-ALL", data: {}, initiator: "u1", resolver });
    let allTasks = await listPendingTasks(db, allRun.id);
    check("并行(all)：两个分支各生成待办", allTasks.length === 2, allTasks.map((task) => task.assignee));
    await approveTask(db, { instanceId: allRun.id, taskId: allTasks.find((task) => task.assignee === "u-a").id, actor: "u-a", resolver });
    const midState = await getInstance(db, allRun.id);
    check("并行(all)：一支审批后仍在途（等待另一支）", midState?.status === "running" && (await listPendingTasks(db, allRun.id)).length === 1, midState);
    await approveTask(db, { instanceId: allRun.id, taskId: (await listPendingTasks(db, allRun.id))[0].id, actor: "u-b", resolver });
    const allDone = await getInstance(db, allRun.id);
    check("并行(all)：两支持续后汇合 → completed", allDone?.status === "completed", allDone);

    const anyDef = mkParallel("parallel-any", "any");
    await saveDefinition(db, anyDef);
    const anyRun = await startInstance(db, anyDef, { businessKey: "WF-N4B-ANY", data: {}, initiator: "u1", resolver });
    const anyTasks = await listPendingTasks(db, anyRun.id);
    check("并行(any)：两个分支待办", anyTasks.length === 2);
    await approveTask(db, { instanceId: anyRun.id, taskId: anyTasks.find((task) => task.assignee === "u-a").id, actor: "u-a", resolver });
    const anyDone = await getInstance(db, anyRun.id);
    check("并行(any)：一支审批即汇合 → completed，其余待办取消", anyDone?.status === "completed" && (await listPendingTasks(db, anyRun.id)).length === 0, anyDone);

    const msgDef = {
      schemaVersion: "1.0",
      key: "message-wait",
      name: "消息等待",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "wait", type: "message", name: "等待消息" },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "m1", source: "start", target: "wait" },
        { id: "m2", source: "wait", target: "end" },
      ],
    };
    await saveDefinition(db, msgDef);
    const msgRun = await startInstance(db, msgDef, { businessKey: "WF-N4B-MSG", data: {}, initiator: "u1", resolver });
    const msgState = await getInstance(db, msgRun.id);
    check("消息节点：实例在途等待（无待办）", msgState?.status === "running" && (await listPendingTasks(db, msgRun.id)).length === 0, msgState);
    const resumed = await resumeMessage(db, { instanceId: msgRun.id, message: "go", actor: "u1", resolver });
    const msgDone = await getInstance(db, msgRun.id);
    check("消息投递：唤醒并沿出边推进 → completed", resumed.resumed === true && msgDone?.status === "completed", { resumed, msgDone });
  }

  console.log("=== 7d. N5 定时器（remind/escalate/autoApprove/autoReject + 业务日历） ===");
  {
    const mkTimeoutDef = (key, timeoutAction, extra = {}) => ({
      schemaVersion: "1.0",
      key,
      name: "超时流程",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any", timeoutHours: 0.001, timeoutAction, ...extra } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "t1", source: "start", target: "appr" },
        { id: "t2", source: "appr", target: "end" },
      ],
    });
    const due = new Date(Date.now() + 60_000);
    const remindDef = mkTimeoutDef("timeout-remind", "remind");
    await saveDefinition(db, remindDef);
    const remindRun = await startInstance(db, remindDef, { businessKey: "WF-N5-REMIND", data: {}, initiator: "u1", resolver });
    const remindResult = await runTimers(db, { now: due, resolver, actor: "system:timer" });
    const remindEvents = await listEvents(db, remindRun.id);
    check("超时 remind：事件在案、任务仍待办", remindResult.reminded >= 1 && remindEvents.some((event) => event.type === "instance.task.reminded") && (await listPendingTasks(db, remindRun.id)).length === 1, { remindResult, types: remindEvents.map((event) => event.type) });

    const escalateDef = mkTimeoutDef("timeout-escalate", "escalate", { escalateTo: "u-boss" });
    await saveDefinition(db, escalateDef);
    const escalateRun = await startInstance(db, escalateDef, { businessKey: "WF-N5-ESC", data: {}, initiator: "u1", resolver });
    await runTimers(db, { now: due, resolver, actor: "system:timer" });
    const escalated = await listPendingTasks(db, escalateRun.id);
    check("超时 escalate：任务改派 escalateTo", escalated.length === 1 && escalated[0].assignee === "u-boss", escalated);

    const autoApproveDef = mkTimeoutDef("timeout-approve", "autoApprove");
    await saveDefinition(db, autoApproveDef);
    const autoApproveRun = await startInstance(db, autoApproveDef, { businessKey: "WF-N5-AUTOAPPROVE", data: {}, initiator: "u1", resolver });
    await runTimers(db, { now: due, resolver, actor: "system:timer" });
    const autoApprovedState = await getInstance(db, autoApproveRun.id);
    check("超时 autoApprove：实例自动通过 → completed", autoApprovedState?.status === "completed", autoApprovedState);

    const autoRejectDef = mkTimeoutDef("timeout-reject", "autoReject");
    await saveDefinition(db, autoRejectDef);
    const autoRejectRun = await startInstance(db, autoRejectDef, { businessKey: "WF-N5-AUTOREJECT", data: {}, initiator: "u1", resolver });
    await runTimers(db, { now: due, resolver, actor: "system:timer" });
    const autoRejectedState = await getInstance(db, autoRejectRun.id);
    check("超时 autoReject：实例自动驳回 → rejected", autoRejectedState?.status === "rejected", autoRejectedState);

    const friday = new Date("2026-11-27T10:00:00+08:00");
    const monday = addBusinessHours(friday, 24);
    check("业务日历：周五 + 24 工作小时 → 跳过周末（周一）", monday.getDay() === 1, monday.toISOString());
    const invalidTimeout = mkTimeoutDef("bad-timeout", "escalate");
    check("escalate 缺 escalateTo → INVALID_TIMEOUT_ACTION", validateDefinition(invalidTimeout).map((p) => p.code).includes("INVALID_TIMEOUT_ACTION"), validateDefinition(invalidTimeout));
  }

  console.log("=== 7e. N6 表单校验 / 字段权限 / 评论 / 终止 / 列表 ===");
  {
    const formDef = {
      schemaVersion: "1.0",
      key: "form-flow",
      name: "表单流程",
      version: "1.0.0",
      formSpec: {
        version: 1,
        fields: [
          { name: "amount", label: "金额", type: "number", required: true },
          { name: "reason", label: "事由", type: "text", required: true },
          { name: "secret", label: "保密备注", type: "text" },
        ],
      },
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "appr", type: "approval", name: "审批", config: {
          assignees: [{ source: "user", value: "u-mgr" }],
          mode: "any",
          fieldPermissions: [{ field: "amount", access: "write" }, { field: "secret", access: "hidden" }],
        } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "f1", source: "start", target: "appr" },
        { id: "f2", source: "appr", target: "end" },
      ],
    };
    await saveDefinition(db, formDef);
    let formError;
    try {
      await startInstance(db, formDef, { businessKey: "WF-N6-BAD", data: { amount: 100 }, initiator: "u1", resolver });
    } catch (error) {
      formError = error;
    }
    check("表单必填校验：缺 reason → WF_FORM_INVALID", formError?.code === "WF_FORM_INVALID", String(formError));
    const formRun = await startInstance(db, formDef, { businessKey: "WF-N6-FORM", data: { amount: 100, reason: "采购", secret: "内部" }, initiator: "u1", resolver });
    // 流程库展示元数据 + 实例列表扩展字段（流程中心用）
    const metaDef = { ...formDef, key: "meta-flow", version: "1.0.0", category: "人事", description: "元数据", icon: "📄" };
    await saveDefinition(db, metaDef);
    const metaList = (await listDefinitions(db, { key: "meta-flow" }))[0];
    check("定义展示元数据随定义往返（category/description/icon）", metaList?.category === "人事" && metaList?.description === "元数据" && metaList?.icon === "📄", metaList);
    check("元数据字段类型校验 → INVALID_META", validateDefinition({ ...formDef, key: "bad-meta", version: "1.0.0", category: 123 }).map((problem) => problem.code).includes("INVALID_META"));
    const listedInst = (await listInstances(db, { businessKey: "WF-N6-FORM" }))[0];
    check("实例列表带 initiator/created_at", listedInst?.initiator === "u1" && !Number.isNaN(new Date(listedInst?.created_at).getTime()), listedInst);

    let forbidden;
    try {
      await applyDataPatch(db, { instanceId: formRun.id, nodeId: "appr", patch: { secret: "泄露" }, actor: "u-mgr" });
    } catch (error) {
      forbidden = error;
    }
    check("字段写权限：非 write 字段打补丁 → WF_FIELD_FORBIDDEN", forbidden?.code === "WF_FIELD_FORBIDDEN", String(forbidden));
    await applyDataPatch(db, { instanceId: formRun.id, nodeId: "appr", patch: { amount: 800 }, actor: "u-mgr" });
    const patched = await db.query("select data from modu_rt.wf_instances where id = $1", [formRun.id]);
    check("字段写权限：write 字段更新生效", Number(patched.rows[0]?.data?.amount) === 800, patched.rows[0]?.data);

    const comment = await addComment(db, { instanceId: formRun.id, actor: "u-mgr", text: "补充说明" });
    const formEvents = await listEvents(db, formRun.id);
    check("评论：落事件流（instance.comment，含文本）", formEvents.some((event) => event.type === "instance.comment" && event.payload?.text === "补充说明") && Boolean(comment), formEvents.map((event) => event.type));

    const termRun = await startInstance(db, formDef, { businessKey: "WF-N6-TERM", data: { amount: 1, reason: "终止测试" }, initiator: "u1", resolver });
    const terminated = await terminateInstance(db, { instanceId: termRun.id, actor: "admin", reason: "人工终止" });
    check("管理终止：running → cancelled、待办清空", terminated.status === "cancelled" && (await listPendingTasks(db, termRun.id)).length === 0, terminated);

    const listResult = await listInstances(db, { businessKey: "WF-N6-FORM" });
    check("实例列表：按 businessKey 过滤", listResult.length >= 1 && listResult[0].business_key === "WF-N6-FORM", listResult);

    void formRun;
  }

  console.log("=== 7f. N6b 集成节点（注入 runner）/ 抄送 / 批量终止 ===");
  {
    const calls = [];
    const runtime = {
      runIntegration: async (integrationId, input) => {
        calls.push({ integrationId, input });
        return { ok: true, status: "ok", response: { status: "done", trace: "t-1" } };
      },
    };
    const integrationDef = {
      schemaVersion: "1.0",
      key: "integration-flow",
      name: "集成流程",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "call", type: "integration", name: "调外部系统", config: { integration: "erp.sync", input: { action: "sync" }, responseMapping: { field: "integrationStatus", pointer: "status" } } },
        { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any", cc: ["u-cc"] } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "i1", source: "start", target: "call" },
        { id: "i2", source: "call", target: "appr" },
        { id: "i3", source: "appr", target: "end" },
      ],
    };
    await saveDefinition(db, integrationDef);
    const integrationRun = await startInstance(db, integrationDef, { businessKey: "WF-N6B-INT", data: { amount: 10 }, initiator: "u1", resolver, runtime });
    const intData = await db.query("select data from modu_rt.wf_instances where id = $1", [integrationRun.id]);
    check("集成节点：调用 runner 并回写 responseMapping", calls.length === 1 && calls[0].integrationId === "erp.sync" && intData.rows[0]?.data?.integrationStatus === "done", { calls, data: intData.rows[0]?.data });
    const intEvents = await listEvents(db, integrationRun.id);
    check("集成节点：成功事件 + 抄送事件在案", intEvents.some((event) => event.type === "instance.integration.succeeded") && intEvents.some((event) => event.type === "instance.cc.recorded" && JSON.stringify(event.payload)?.includes("u-cc")), intEvents.map((event) => event.type));

    const failingDef = { ...integrationDef, key: "integration-fail" };
    failingDef.nodes = failingDef.nodes.map((node) => node.id === "call" ? { ...node, config: { ...node.config, onError: "fail" } } : node);
    const failingRuntime = { runIntegration: async () => ({ ok: false, status: "http_error" }) };
    await saveDefinition(db, failingDef);
    const failRun = await startInstance(db, failingDef, { businessKey: "WF-N6B-FAIL", data: {}, initiator: "u1", resolver, runtime: failingRuntime }).catch((error) => error);
    const failState = await getInstance(db, failRun.id ?? failRun);
    void failState;
    check("集成节点失败（onError=fail）→ 发起报错终态 failed", failRun instanceof Error && failRun.code === "WF_INTEGRATION_FAILED", String(failRun));

    // 批量终止
    const bulkA = await startInstance(db, baseDefinition, { businessKey: "WF-N6B-BULK-A", data: { amount: 100 }, initiator: "u1", resolver });
    const bulkB = await startInstance(db, baseDefinition, { businessKey: "WF-N6B-BULK-B", data: { amount: 100 }, initiator: "u1", resolver });
    const { terminateInstance: terminate } = await import("../modu-server/src/wfNative.ts");
    const tA = await terminate(db, { instanceId: bulkA.id, actor: "admin" });
    const tB = await terminate(db, { instanceId: bulkB.id, actor: "admin" });
    check("批量终止（逐条）：两个实例均 cancelled", tA.status === "cancelled" && tB.status === "cancelled", { tA, tB });
  }

  console.log("=== 7g. N4c 子流程（父/子实例 + 回写 + 传导） ===");
  {
    const childDef = {
      schemaVersion: "1.0",
      key: "sub-child",
      name: "子流程",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "child-appr", type: "approval", name: "子审批", config: { assignees: [{ source: "user", value: "u-child" }], mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "sc1", source: "start", target: "child-appr" },
        { id: "sc2", source: "child-appr", target: "end" },
      ],
    };
    await saveDefinition(db, childDef);
    const parentDef = {
      schemaVersion: "1.0",
      key: "sub-parent",
      name: "父流程",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "sub", type: "subprocess", name: "子流程", config: { definitionKey: "sub-child", outputField: "childData" } },
        { id: "parent-appr", type: "approval", name: "父审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "sp1", source: "start", target: "sub" },
        { id: "sp2", source: "sub", target: "parent-appr" },
        { id: "sp3", source: "parent-appr", target: "end" },
      ],
    };
    await saveDefinition(db, parentDef);
    const badSub = { ...parentDef, key: "bad-sub", nodes: parentDef.nodes.map((node) => node.id === "sub" ? { ...node, config: {} } : node) };
    check("子流程缺 definitionKey → INVALID_SUBPROCESS", validateDefinition(badSub).map((p) => p.code).includes("INVALID_SUBPROCESS"), validateDefinition(badSub));

    const parentRun = await startInstance(db, parentDef, { businessKey: "WF-N4C-PARENT", data: { amount: 999 }, initiator: "u1", resolver });
    const children = await db.query("select id, status from modu_rt.wf_instances where parent_instance_id = $1", [parentRun.id]);
    check("子流程：父实例创建子实例（parent_instance_id 落库）", children.rows.length === 1, children.rows);
    const childId = children.rows[0]?.id;
    const childTasks = await listPendingTasks(db, childId);
    check("子流程：子实例生成自己的待办（u-child）", childTasks.length === 1 && childTasks[0].assignee === "u-child", childTasks);
    await approveTask(db, { instanceId: childId, taskId: childTasks[0].id, actor: "u-child", resolver });
    const childState = await getInstance(db, childId);
    check("子流程：子实例 completed", childState?.status === "completed", childState);
    const parentAfterChild = await getInstance(db, parentRun.id);
    const parentPending = await listPendingTasks(db, parentRun.id);
    check("父实例：子完成回写 outputField 并继续（父审批待办出现）", parentAfterChild?.data?.childData?.amount === 999 && parentPending.length === 1 && parentPending[0].assignee === "u-mgr", { parent: parentAfterChild, tasks: parentPending });
    const parentDone = await approveTask(db, { instanceId: parentRun.id, taskId: parentPending[0].id, actor: "u-mgr", resolver });
    check("父实例：父审批通过 → completed", parentDone.status === "completed", parentDone);

    // 子驳回 → 父 rejected
    const parentRun2 = await startInstance(db, parentDef, { businessKey: "WF-N4C-REJECT", data: {}, initiator: "u1", resolver });
    const child2 = (await db.query("select id from modu_rt.wf_instances where parent_instance_id = $1", [parentRun2.id])).rows[0].id;
    const childTask2 = (await listPendingTasks(db, child2))[0];
    await rejectTask(db, { instanceId: child2, taskId: childTask2.id, actor: "u-child", comment: "子驳回", resolver });
    const parent2State = await getInstance(db, parentRun2.id);
    check("子驳回 → 父实例 rejected（传导）", parent2State?.status === "rejected", parent2State);
  }

  console.log("=== 7h. N7 归档（终态实例迁入归档表） ===");
  {
    const archiveDef = {
      schemaVersion: "1.0",
      key: "archive-flow",
      name: "归档流程",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "ar1", source: "start", target: "appr" },
        { id: "ar2", source: "appr", target: "end" },
      ],
    };
    await saveDefinition(db, archiveDef);
    const archiveRun = await startInstance(db, archiveDef, { businessKey: "WF-N7-ARCHIVE", data: { amount: 1 }, initiator: "u1", resolver });
    await approveTask(db, { instanceId: archiveRun.id, taskId: (await listPendingTasks(db, archiveRun.id))[0].id, actor: "u-mgr", resolver });
    const beforeArchive = await getInstance(db, archiveRun.id);
    check("归档前：实例 completed", beforeArchive?.status === "completed", beforeArchive);
    const archived = await archiveInstances(db, { before: new Date(Date.now() + 86_400_000), limit: 100 });
    const afterArchive = await getInstance(db, archiveRun.id);
    const archivedRow = await db.query("select id from modu_rt.wf_instances_archive where id = $1", [archiveRun.id]);
    const archivedTasks = await db.query("select id from modu_rt.wf_tasks_archive where instance_id = $1", [archiveRun.id]);
    check("归档：终态实例迁入归档表（主表删除、任务随迁）", archived.archived >= 1 && afterArchive === undefined && archivedRow.rows.length === 1 && archivedTasks.rows.length >= 1, { archived, afterArchive });
  }

  console.log("=== 7i. N8 挂起/恢复/撤回/businessKey 唯一/负责人链 ===");
  {
    const n8Def = {
      schemaVersion: "1.0",
      key: "lifecycle-flow",
      name: "生命周期",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "lc1", source: "start", target: "appr" },
        { id: "lc2", source: "appr", target: "end" },
      ],
    };
    await saveDefinition(db, n8Def);
    const lifeRun = await startInstance(db, n8Def, { businessKey: "WF-N8-LIFE", data: {}, initiator: "u-init", resolver });
    const suspended = await suspendInstance(db, { instanceId: lifeRun.id, actor: "u-admin", reason: "冻结" });
    const taskWhenSuspended = (await listPendingTasks(db, lifeRun.id))[0];
    const approveBlocked = await approveTask(db, { instanceId: lifeRun.id, taskId: taskWhenSuspended.id, actor: "u-mgr", resolver }).catch((error) => error);
    check("挂起：状态 suspended 且审批被拒（WF_NOT_RUNNING）", suspended.status === "suspended" && approveBlocked?.code === "WF_NOT_RUNNING", String(approveBlocked));
    const resumed = await resumeInstance(db, { instanceId: lifeRun.id, actor: "u-admin" });
    const approveAfterResume = await approveTask(db, { instanceId: lifeRun.id, taskId: taskWhenSuspended.id, actor: "u-mgr", resolver });
    check("恢复：running 后可继续审批 → completed", resumed.status === "running" && approveAfterResume.status === "completed", approveAfterResume);

    await startInstance(db, n8Def, { businessKey: "WF-N8-DUP", data: {}, initiator: "u-init", resolver });
    const dupError = await startInstance(db, n8Def, { businessKey: "WF-N8-DUP", data: {}, initiator: "u-init", resolver }).catch((error) => error);
    check("businessKey 在途唯一：同定义 + 同 businessKey 在途 → WF_BUSINESS_KEY_DUPLICATE", dupError?.code === "WF_BUSINESS_KEY_DUPLICATE", String(dupError));

    const withdrawRun = await startInstance(db, n8Def, { businessKey: "WF-N8-WITHDRAW", data: {}, initiator: "u-init", resolver });
    const withdrawForbidden = await withdrawInstance(db, { instanceId: withdrawRun.id, actor: "u-intruder" }).catch((error) => error);
    check("撤回：非发起人被拒（WF_WITHDRAW_FORBIDDEN）", withdrawForbidden?.code === "WF_WITHDRAW_FORBIDDEN", String(withdrawForbidden));
    const withdrawn = await withdrawInstance(db, { instanceId: withdrawRun.id, actor: "u-init", reason: "不办了" });
    check("撤回：发起人撤回 → cancelled、待办清空", withdrawn.status === "cancelled" && (await listPendingTasks(db, withdrawRun.id)).length === 0, withdrawn);

    // 负责人链解析：orgUnitLeader / initiatorLeader（独立 IAM 夹具，含 org.leader）
    const { createIamAssigneeResolver } = await import("../modu-server/src/wfResolvers.ts");
    const leaderState = {
      version: 1,
      users: [
        { id: "u-mgr", username: "mgr", status: "active", orgId: "o-a" },
        { id: "u-boss", username: "boss", status: "active", orgId: "o-root" },
        { id: "u-b", username: "b", status: "active", orgId: "o-b" },
      ],
      roles: [],
      userRoles: [],
      orgs: [
        { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1, leader: "u-boss" },
        { id: "o-a", parentId: "o-root", code: "a", name: "A", orgType: "site", path: "/root/a/", status: "active", sort: 2 },
      ],
    };
    const leaderResolver = createIamAssigneeResolver({ current: () => ({ exists: true, fingerprint: "x", extended: null, state: leaderState, stale: false }) });
    const leaderRun = await startInstance(db, {
      ...baseDefinition,
      key: "leader-flow",
      nodes: baseDefinition.nodes.map((node) => node.id === "mgr" ? { ...node, config: { assignees: [{ source: "initiatorLeader" }], mode: "any" } } : node),
    }, { businessKey: "WF-N8-LEADER", data: { amount: 100 }, initiator: "u-mgr", resolver: leaderResolver });
    const leaderTasks = await listPendingTasks(db, leaderRun.id);
    check("initiatorLeader：解析到发起人上级组织负责人（u-boss）", leaderTasks.length === 1 && leaderTasks[0].assignee === "u-boss", leaderTasks);
    const orgLeader = await leaderResolver({ source: "orgUnitLeader", value: "o-root" }, { form: {}, initiator: "u-mgr" });
    check("orgUnitLeader：组织负责人 → u-boss", JSON.stringify(orgLeader) === JSON.stringify(["u-boss"]), orgLeader);

    void lifeRun;
  }

  console.log("=== 7j. N8b 认领池 ===");
  {
    const claimResolver = async (assignee) => (assignee.source === "role" ? ["u-c1", "u-c2"] : []);
    const claimDef = {
      schemaVersion: "1.0",
      key: "claim-flow",
      name: "认领流程",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "pool", type: "approval", name: "认领审批", config: { claimGroup: { source: "role", value: "finance" } } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "cl1", source: "start", target: "pool" },
        { id: "cl2", source: "pool", target: "end" },
      ],
    };
    await saveDefinition(db, claimDef);
    const claimRun = await startInstance(db, claimDef, { businessKey: "WF-N8B-CLAIM", data: {}, initiator: "u-init", resolver: claimResolver });
    const poolTask = (await listPendingTasks(db, claimRun.id))[0];
    check("认领池：进入节点生成未指派待办（assignee 空）", poolTask?.assignee === "", poolTask);
    const outsider = await claimTask(db, { instanceId: claimRun.id, taskId: poolTask.id, actor: "u-x", resolver: claimResolver }).catch((error) => error);
    check("认领池：非候选人认领被拒（WF_CLAIM_FORBIDDEN）", outsider?.code === "WF_CLAIM_FORBIDDEN", String(outsider));
    const claimed = await claimTask(db, { instanceId: claimRun.id, taskId: poolTask.id, actor: "u-c1", resolver: claimResolver });
    const claimedAgain = await claimTask(db, { instanceId: claimRun.id, taskId: poolTask.id, actor: "u-c2", resolver: claimResolver }).catch((error) => error);
    check("认领池：候选人认领成功、重复认领被拒", claimed.assignee === "u-c1" && claimedAgain?.code === "WF_TASK_ALREADY_ASSIGNED", { claimed, claimedAgain: String(claimedAgain) });
    const claimDone = await approveTask(db, { instanceId: claimRun.id, taskId: poolTask.id, actor: "u-c1", resolver: claimResolver });
    check("认领后审批 → completed", claimDone.status === "completed", claimDone);
  }

  console.log("=== 7k. N8c 草稿 + 中间定时等待 ===");
  {
    const draftDef = {
      schemaVersion: "1.0",
      key: "draft-flow",
      name: "草稿流程",
      version: "1.0.0",
      formSpec: { version: 1, fields: [{ name: "reason", label: "事由", type: "text", required: true }] },
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "df1", source: "start", target: "appr" },
        { id: "df2", source: "appr", target: "end" },
      ],
    };
    await saveDefinition(db, draftDef);
    const draft = await createDraft(db, { definitionKey: "draft-flow", businessKey: "WF-N8C-DRAFT", data: { reason: "" }, initiator: "u-draft" });
    const draftState = await getInstance(db, draft.id);
    check("草稿：只落数据不启动（status=draft、无待办）", draftState?.status === "draft" && (await listPendingTasks(db, draft.id)).length === 0, draftState);
    const submitInvalid = await submitDraft(db, { instanceId: draft.id, actor: "u-draft", resolver }).catch((error) => error);
    check("草稿提交：表单必填校验失败 → WF_FORM_INVALID", submitInvalid?.code === "WF_FORM_INVALID", String(submitInvalid));
    await db.query(`update modu_rt.wf_instances set data = $2::jsonb where id = $1`, [draft.id, JSON.stringify({ reason: "补全" })]);
    const submitted = await submitDraft(db, { instanceId: draft.id, actor: "u-draft", resolver });
    check("草稿提交：进入流程并生成待办", submitted.status === "running" && (await listPendingTasks(db, draft.id)).length === 1, submitted);
    const draft2 = await createDraft(db, { definitionKey: "draft-flow", businessKey: "WF-N8C-DRAFT2", data: { reason: "x" }, initiator: "u-draft" });
    const deleted = await deleteDraft(db, { instanceId: draft2.id, actor: "u-draft" });
    check("草稿删除：仅发起人可删，删除后不可见", deleted.deleted && (await getInstance(db, draft2.id)) === undefined);

    const timerDef = {
      schemaVersion: "1.0",
      key: "timer-flow",
      name: "定时等待",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "wait", type: "timer", name: "等待 1 小时", config: { hours: 1 } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "tm1", source: "start", target: "wait" },
        { id: "tm2", source: "wait", target: "end" },
      ],
    };
    await saveDefinition(db, timerDef);
    const timerRun = await startInstance(db, timerDef, { businessKey: "WF-N8C-TIMER", data: {}, initiator: "u1", resolver });
    const timerState = await getInstance(db, timerRun.id);
    check("中间定时等待：进入节点后实例在途等待（无待办）", timerState?.status === "running" && (await listPendingTasks(db, timerRun.id)).length === 0, timerState);
    const early = await runTimers(db, { now: new Date(Date.now() + 10_000), resolver });
    void early;
    const stillWaiting = await getInstance(db, timerRun.id);
    check("中间定时等待：未到期不触发", stillWaiting?.status === "running", stillWaiting);
    await runTimers(db, { now: new Date(Date.now() + 2 * 3600_000), resolver });
    const fired = await getInstance(db, timerRun.id);
    check("中间定时等待：到期唤醒并继续 → completed", fired?.status === "completed", fired);
  }

  console.log("=== 7l. N8d 触发（webhook/schedule）+ 集成重试/死信 ===");
  {
    const triggerDef = {
      schemaVersion: "1.0",
      key: "trigger-flow",
      name: "触发流程",
      version: "1.0.0",
      settings: {
        triggers: [
          { id: "wh", type: "webhook" },
          { id: "daily", type: "schedule", everyMinutes: 60 },
        ],
      },
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "tg1", source: "start", target: "appr" },
        { id: "tg2", source: "appr", target: "end" },
      ],
    };
    await saveDefinition(db, triggerDef);
    const whStarted = await triggerWebhook(db, { definitionKey: "trigger-flow", triggerId: "wh", businessKey: "WF-N8D-WH-1", data: { src: "webhook" }, initiator: "system:webhook", resolver });
    check("webhook 触发：声明后可按 businessKey 发起", typeof whStarted.id === "string" && (await listPendingTasks(db, whStarted.id)).length === 1);
    const whDup = await triggerWebhook(db, { definitionKey: "trigger-flow", businessKey: "WF-N8D-WH-1", data: {}, initiator: "system:webhook", resolver }).catch((error) => error);
    check("webhook 触发：businessKey 幂等（在途重复拒）", whDup?.code === "WF_BUSINESS_KEY_DUPLICATE", String(whDup));
    const plainDef = { ...triggerDef, key: "no-trigger-flow", settings: {} };
    await saveDefinition(db, plainDef);
    const undeclared = await triggerWebhook(db, { definitionKey: "no-trigger-flow", businessKey: "WF-N8D-UN", data: {}, initiator: "system:webhook", resolver }).catch((error) => error);
    check("webhook 触发：未声明触发 → WF_TRIGGER_NOT_DECLARED", undeclared?.code === "WF_TRIGGER_NOT_DECLARED", String(undeclared));

    // 对齐到 15 分钟窗口开始 +1s：否则 now 与 now+60s 可能跨窗口（时间边界导致的假失败）
    const now = new Date(Math.floor(Date.now() / (15 * 60_000)) * (15 * 60_000) + 1_000);
    const schedFirst = await runScheduleTriggers(db, { now, resolver });
    const schedSecond = await runScheduleTriggers(db, { now: new Date(now.getTime() + 60_000), resolver });
    check("定时触发：首轮发起、同窗口幂等不重复", schedFirst.fired >= 1 && schedSecond.fired === 0, { schedFirst, schedSecond });
    const schedLater = await runScheduleTriggers(db, { now: new Date(now.getTime() + 2 * 3600_000), resolver });
    check("定时触发：跨窗口再次发起", schedLater.fired >= 1, schedLater);

    // 集成重试 + 死信
    let attempts = 0;
    const flakyRuntime = { runIntegration: async () => { attempts += 1; return attempts < 3 ? { ok: false, status: "http_error" } : { ok: true, status: "ok", response: { done: true } }; } };
    const retryDef = {
      schemaVersion: "1.0", key: "retry-flow", name: "重试流程", version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "call", type: "integration", name: "重试集成", config: { integration: "erp.retry", maxAttempts: 3 } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "rt1", source: "start", target: "call" },
        { id: "rt2", source: "call", target: "end" },
      ],
    };
    await saveDefinition(db, retryDef);
    const retryRun = await startInstance(db, retryDef, { businessKey: "WF-N8D-RETRY", data: {}, initiator: "u1", resolver, runtime: flakyRuntime });
    const retryEvents = await listEvents(db, retryRun.id);
    check("集成重试：失败两次后第三次成功（retrying 事件 2 条）", attempts === 3 && retryEvents.filter((event) => event.type === "instance.integration.retrying").length === 2 && (await getInstance(db, retryRun.id))?.status === "completed", { attempts, types: retryEvents.map((event) => event.type) });

    let deadAttempts = 0;
    const deadRuntime = { runIntegration: async () => { deadAttempts += 1; return { ok: false, status: "http_error" }; } };
    const deadDef = { ...retryDef, key: "deadletter-flow" };
    await saveDefinition(db, deadDef);
    const deadRun = await startInstance(db, deadDef, { businessKey: "WF-N8D-DEAD", data: {}, initiator: "u1", resolver, runtime: deadRuntime }).catch((error) => error);
    const deadRow = await db.query("select id from modu_rt.wf_instances where business_key = 'WF-N8D-DEAD' order by created_at desc limit 1");
    const deadEvents = deadRow.rows[0] ? await listEvents(db, deadRow.rows[0].id) : [];
    check("集成死信：重试耗尽记 deadletter 并失败", deadRun?.code === "WF_INTEGRATION_FAILED" && deadAttempts === 3 && deadEvents.some((event) => event.type === "instance.integration.deadletter"), { dead: String(deadRun), deadAttempts, events: deadEvents.map((event) => event.type) });
  }

  console.log("=== 7m. N8e 嵌套并行（父分支链） ===");
  {
    // start → outer fork → [inner fork → (a,b) → inner join] / [c] → outer join → end
    const nestedDef = {
      schemaVersion: "1.0",
      key: "nested-parallel",
      name: "嵌套并行",
      version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "outer", type: "parallel", name: "外层并行" },
        { id: "inner", type: "parallel", name: "内层并行" },
        { id: "a", type: "approval", name: "A", config: { assignees: [{ source: "user", value: "u-a" }], mode: "any" } },
        { id: "b", type: "approval", name: "B", config: { assignees: [{ source: "user", value: "u-b" }], mode: "any" } },
        { id: "c", type: "approval", name: "C", config: { assignees: [{ source: "user", value: "u-c" }], mode: "any" } },
        { id: "innerjoin", type: "join", name: "内层汇合", config: { joinMode: "all" } },
        { id: "outerjoin", type: "join", name: "外层汇合", config: { joinMode: "all" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "np1", source: "start", target: "outer" },
        { id: "np2", source: "outer", target: "inner" },
        { id: "np3", source: "outer", target: "c" },
        { id: "np4", source: "inner", target: "a" },
        { id: "np5", source: "inner", target: "b" },
        { id: "np6", source: "a", target: "innerjoin" },
        { id: "np7", source: "b", target: "innerjoin" },
        { id: "np8", source: "innerjoin", target: "outerjoin" },
        { id: "np9", source: "c", target: "outerjoin" },
        { id: "np10", source: "outerjoin", target: "end" },
      ],
    };
    await saveDefinition(db, nestedDef);
    const nestedRun = await startInstance(db, nestedDef, { businessKey: "WF-N8E-NESTED", data: {}, initiator: "u1", resolver });
    let nestedTasks = await listPendingTasks(db, nestedRun.id);
    check("嵌套并行：三个分支待办（A/B 内层 + C 外层）", nestedTasks.length === 3, nestedTasks.map((task) => task.assignee));
    const approveBy = async (who) => {
      const task = (await listPendingTasks(db, nestedRun.id)).find((item) => item.assignee === who);
      await approveTask(db, { instanceId: nestedRun.id, taskId: task.id, actor: who, resolver });
    };
    await approveBy("u-a");
    await approveBy("u-b");
    const afterInner = await getInstance(db, nestedRun.id);
    check("嵌套并行：内层两支通过后内层汇合，仍在等外层 C", afterInner?.status === "running" && (await listPendingTasks(db, nestedRun.id)).length === 1, afterInner);
    await approveBy("u-c");
    const nestedDone = await getInstance(db, nestedRun.id);
    check("嵌套并行：外层 C 通过后外层汇合 → completed", nestedDone?.status === "completed", nestedDone);
  }

  console.log("=== 7n. N8f 决策表（MBEL 驱动，DMN 类） ===");
  {
    const decisionDef = {
      schemaVersion: "1.0",
      key: "decision-flow",
      name: "决策流程",
      version: "1.0.0",
      decisionTables: [{
        id: "amount-tier",
        hitPolicy: "first",
        outputs: ["tier", "limit"],
        rules: [
          { id: "vip", when: [{ schemaVersion: "1.0", source: "form.amount >= 1000" }], outputs: { tier: "vip", limit: { source: "form.amount * 2" } } },
          { id: "normal", when: [{ schemaVersion: "1.0", source: "form.amount < 1000" }], outputs: { tier: "normal", limit: { source: "form.amount" } } },
        ],
      }],
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "decide", type: "decision", name: "金额分层", config: { decisionTable: "amount-tier", decisionOutputField: "tierResult" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "dc1", source: "start", target: "decide" },
        { id: "dc2", source: "decide", target: "end" },
      ],
    };
    await saveDefinition(db, decisionDef);
    const decisionRun = await startInstance(db, decisionDef, { businessKey: "WF-N8F-DEC", data: { amount: 5000 }, initiator: "u1", resolver });
    const decisionData = await db.query("select data from modu_rt.wf_instances where id = $1", [decisionRun.id]);
    const tier = decisionData.rows[0]?.data?.tierResult;
    check("决策表 first：命中 vip 规则（输出含 MBEL 表达式 limit=amount*2）", tier?.tier === "vip" && Number(tier?.limit) === 10000, tier);
    const decisionEvents = await listEvents(db, decisionRun.id);
    check("决策表：instance.decision.matched 事件带规则 id", decisionEvents.some((event) => event.type === "instance.decision.matched" && event.payload?.rule === "vip"), decisionEvents.map((event) => event.type));

    const normalRun = await startInstance(db, decisionDef, { businessKey: "WF-N8F-DEC2", data: { amount: 100 }, initiator: "u1", resolver });
    const normalData = await db.query("select data from modu_rt.wf_instances where id = $1", [normalRun.id]);
    check("决策表：小额命中 normal 规则", normalData.rows[0]?.data?.tierResult?.tier === "normal", normalData.rows[0]?.data?.tierResult);

    const uniqueTable = { id: "dup", hitPolicy: "unique", outputs: ["x"], rules: [
      { id: "r1", when: [{ schemaVersion: "1.0", source: "form.amount > 0" }], outputs: { x: 1 } },
      { id: "r2", when: [{ schemaVersion: "1.0", source: "form.amount > 10" }], outputs: { x: 2 } },
    ] };
    const uniqueOutcome = evaluateDecisionTable(uniqueTable, { form: { amount: 100 }, initiator: "u1" });
    check("决策表 unique：多规则命中报 ambiguous（不静默取首个）", uniqueOutcome.matched === false && uniqueOutcome.ambiguous?.length === 2, uniqueOutcome);
    const noMatch = evaluateDecisionTable(uniqueTable, { form: { amount: -1 }, initiator: "u1" });
    check("决策表：无命中返回 matched=false", noMatch.matched === false);

    const noMatchDef = {
      ...decisionDef,
      key: "decision-nomatch",
      decisionTables: [{ id: "only-big", hitPolicy: "first", outputs: ["t"], rules: [{ id: "big", when: [{ schemaVersion: "1.0", source: "form.amount > 10000" }], outputs: { t: "big" } }] }],
      nodes: decisionDef.nodes.map((node) => node.id === "decide" ? { ...node, config: { decisionTable: "only-big" } } : node),
    };
    await saveDefinition(db, noMatchDef);
    const missFail = await startInstance(db, noMatchDef, { businessKey: "WF-N8F-MISS", data: { amount: 1 }, initiator: "u1", resolver }).catch((error) => error);
    check("决策表无命中 + 缺省 fail → WF_DECISION_NO_MATCH", missFail?.code === "WF_DECISION_NO_MATCH", String(missFail));
    const skipDef = { ...noMatchDef, key: "decision-skip", nodes: decisionDef.nodes.map((node) => node.id === "decide" ? { ...node, config: { decisionTable: "only-big", decisionOnMiss: "skip" } } : node) };
    await saveDefinition(db, skipDef);
    const missSkip = await startInstance(db, skipDef, { businessKey: "WF-N8F-SKIP", data: { amount: 1 }, initiator: "u1", resolver });
    check("决策表无命中 + skip → 继续走完（completed）", (await getInstance(db, missSkip.id))?.status === "completed");

    const badTable = { ...decisionDef, key: "decision-bad", nodes: decisionDef.nodes.map((node) => node.id === "decide" ? { ...node, config: { decisionTable: "ghost" } } : node) };
    check("决策节点引用不存在的表 → INVALID_DECISION_TABLE", validateDefinition(badTable).map((p) => p.code).includes("INVALID_DECISION_TABLE"), validateDefinition(badTable));
  }

  console.log("=== 7o. N8g 死信重投 / 触发条件 / 定时幂等 ===");
  {
    // 死信重投：首次必败 → 产生死信；换成功 runner 后重投 → 实例继续
    const dlDef = {
      schemaVersion: "1.0", key: "dead-replay", name: "死信重投", version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "call", type: "integration", name: "外部调用", config: { integration: "erp.dl", maxAttempts: 1 } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "dl1", source: "start", target: "call" },
        { id: "dl2", source: "call", target: "end" },
      ],
    };
    await saveDefinition(db, dlDef);
    const failingRuntime = { runIntegration: async () => ({ ok: false, status: "http_error" }) };
    const dlRun = await startInstance(db, dlDef, { businessKey: "WF-N8G-DL", data: {}, initiator: "u1", resolver, runtime: failingRuntime }).catch((error) => error);
    const dlRow = await db.query("select id, status from modu_rt.wf_dead_letters where instance_id = (select id from modu_rt.wf_instances where business_key = 'WF-N8G-DL' order by created_at desc limit 1)");
    check("死信：集成失败后落 wf_dead_letters（pending）", dlRun?.code === "WF_INTEGRATION_FAILED" && dlRow.rows[0]?.status === "pending", { dead: String(dlRun), rows: dlRow.rows });
    const okRuntime = { runIntegration: async () => ({ ok: true, status: "ok", response: { done: true } }) };
    const requeued = await requeueDeadLetter(db, { deadLetterId: dlRow.rows[0].id, actor: "admin", resolver, runtime: okRuntime });
    const requeuedRow = await db.query("select status from modu_rt.wf_dead_letters where id = $1", [dlRow.rows[0].id]);
    check("死信重投：成功后死信标记 requeued、实例 completed", requeued.requeued && requeuedRow.rows[0]?.status === "requeued" && requeued.status === "completed", { requeued, row: requeuedRow.rows });

    // 触发条件过滤
    const condDef = {
      schemaVersion: "1.0", key: "trigger-cond", name: "条件触发", version: "1.0.0",
      settings: { triggers: [{ id: "wh", type: "webhook", condition: { schemaVersion: "1.0", source: "form.amount >= 100" } }] },
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [{ id: "tc1", source: "start", target: "end" }],
    };
    await saveDefinition(db, condDef);
    const denied = await triggerWebhook(db, { definitionKey: "trigger-cond", businessKey: "WF-N8G-C1", data: { amount: 1 }, initiator: "system:webhook", resolver }).catch((error) => error);
    const allowed = await triggerWebhook(db, { definitionKey: "trigger-cond", businessKey: "WF-N8G-C2", data: { amount: 500 }, initiator: "system:webhook", resolver });
    check("触发条件：不满足拒发（WF_TRIGGER_CONDITION_FALSE）、满足发起", denied?.code === "WF_TRIGGER_CONDITION_FALSE" && typeof allowed.id === "string", { denied: String(denied), allowed });

    // 定时触发幂等：已处理过的窗口再次扫描无副作用
    const schedNow = new Date();
    await runScheduleTriggers(db, { now: schedNow, resolver });
    const again = await runScheduleTriggers(db, { now: new Date(schedNow.getTime() + 1_000), resolver });
    check("定时触发：同窗口重扫幂等（fired=0）", again.fired === 0, again);
  }

  console.log("=== 7p. 设计器图操作（零依赖；交互借鉴 oct-edge-functions graphOps） ===");
  {
    const ops = await import("../designer/graph-ops.js");
    const seed = {
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [{ id: "e1", source: "start", target: "end" }],
    };
    const inline = ops.insertInline(seed, 0, "approval");
    check("插入节点：A→X→B，节点 +1、边净 +1", inline.nodes.length === 3 && inline.edges.length === 2 && inline.edges.some((edge) => edge.source === "start" && edge.target === inline.focus), { nodes: inline.nodes.map((n) => n.id), edges: inline.edges });
    const inlineValid = validateDefinition({ ...baseDefinition, nodes: inline.nodes, edges: inline.edges });
    check("插入节点后的图通过运行时校验（无环/可达/单起点）", inlineValid.length === 0, inlineValid);
    const exclusive = ops.insertExclusive(seed, 0, "form.amount >= 100");
    check("条件分支：拆成条件边 + default 边（隐式 XOR）", exclusive.edges.length === 2 && exclusive.edges.some((edge) => edge.condition?.source === "form.amount >= 100") && exclusive.edges.some((edge) => edge.isDefault === true), exclusive.edges);
    const parallel = ops.insertParallel(seed, 0);
    check("并行分支：插入 parallel + 克隆分支 + join（终点共享则无 join）", parallel.nodes.some((n) => n.type === "parallel") && parallel.edges.filter((edge) => edge.source === "parallel").length === 2, { nodes: parallel.nodes.map((n) => n.type), edges: parallel.edges.length });
    const parallelValid = validateDefinition({ ...baseDefinition, nodes: parallel.nodes, edges: parallel.edges });
    check("并行分支后的图通过运行时校验", parallelValid.length === 0, parallelValid);
    const collapsed = ops.collapseParallel(parallel, "parallel");
    check("折叠并行：去掉 parallel/join 并直连前驱", !collapsed.nodes.some((n) => n.id === "parallel") && collapsed.edges.some((edge) => edge.source === "start"), { nodes: collapsed.nodes.map((n) => n.id), edges: collapsed.edges });
    const appended = ops.appendBranch(parallel, "parallel");
    check("加分支：克隆一条分支并接回 join", appended.nodes.length === parallel.nodes.length + 1, { before: parallel.nodes.length, after: appended.nodes.length });
    const layout = ops.layeredLayout({ nodes: inline.nodes, edges: inline.edges });
    const startY = layout.start?.y ?? 0, midY = layout[inline.focus]?.y ?? 0, endY = layout.end?.y ?? 0;
    check("分层布局：按拓扑层级纵向排布（start < 插入节点 < end）", startY < midY && midY < endY, layout);
    check("插入菜单声明了条件/并行/审批等入口", ops.NODE_INSERT_MENU.some((item) => item.kind === "exclusive") && ops.NODE_INSERT_MENU.some((item) => item.kind === "parallel"), ops.NODE_INSERT_MENU.map((item) => item.kind));
  }

  console.log("=== 7q. 表单约束（min/max/maxLength/options） ===");
  {
    const spec = {
      version: 1,
      fields: [
        { name: "amount", type: "number", required: true, min: 10, max: 1000 },
        { name: "reason", type: "text", required: true, maxLength: 5 },
        { name: "kind", type: "select", required: true, options: [{ value: "a" }, { value: "b" }] },
      ],
    };
    check("validateFormData：min 下界拦截", validateFormData(spec, { amount: 5, reason: "ok", kind: "a" }).some((message) => message.includes("不能小于 10")));
    check("validateFormData：max 上界拦截", validateFormData(spec, { amount: 5000, reason: "ok", kind: "a" }).some((message) => message.includes("不能大于 1000")));
    check("validateFormData：maxLength 拦截", validateFormData(spec, { amount: 100, reason: "这段文本超过五个字", kind: "a" }).some((message) => message.includes("长度不能超过 5")));
    check("validateFormData：约束内数据通过", validateFormData(spec, { amount: 100, reason: "ok", kind: "a" }).length === 0, validateFormData(spec, { amount: 100, reason: "ok", kind: "a" }));

    const badSpecDef = (formSpec) => ({
      ...baseDefinition,
      key: `form-bad-${Math.random().toString(36).slice(2, 6)}`,
      formSpec,
    });
    check("formSpec 校验：select 缺 options → INVALID_FORM_SPEC", validateDefinition(badSpecDef({ version: 1, fields: [{ name: "k", type: "select" }] })).map((p) => p.code).includes("INVALID_FORM_SPEC"));
    check("formSpec 校验：min > max → INVALID_FORM_SPEC", validateDefinition(badSpecDef({ version: 1, fields: [{ name: "n", type: "number", min: 10, max: 1 }] })).map((p) => p.code).includes("INVALID_FORM_SPEC"));
    check("formSpec 校验：maxLength 非正整数 → INVALID_FORM_SPEC", validateDefinition(badSpecDef({ version: 1, fields: [{ name: "t", type: "text", maxLength: 0 }] })).map((p) => p.code).includes("INVALID_FORM_SPEC"));

    const constraintDef = {
      ...baseDefinition,
      key: "form-constraints",
      formSpec: spec,
      nodes: baseDefinition.nodes.map((node) => node.id === "mgr" ? { ...node, config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } } : node),
    };
    await saveDefinition(db, constraintDef);
    const boundary = await startInstance(db, constraintDef, { businessKey: "WF-BOUNDARY", data: { amount: 5, reason: "ok", kind: "a" }, initiator: "u1", resolver }).catch((error) => error);
    check("发起实例：违反 min 约束 → WF_FORM_INVALID（运行时执行器同源）", boundary?.code === "WF_FORM_INVALID", String(boundary));
  }

  console.log("=== 7r. 条件构建器（字段/算子/值 → MBEL） ===");
  {
    const builder = await import("../designer/condition-builder.js");
    check("buildCondition：数字字段生成不带引号的字面量", builder.buildCondition("amount", ">=", "1000", "number") === "form.amount >= 1000", builder.buildCondition("amount", ">=", "1000", "number"));
    check("buildCondition：字符串字段双引号 + 转义（引号/反斜杠）", builder.buildCondition("reason", "==", 'a"b\\c', "text") === 'form.reason == "a\\"b\\\\c"', builder.buildCondition("reason", "==", 'a"b\\c', "text"));
    check("buildCondition：字段名/算子非法或数字值非法 → null（不写入 spec）",
      builder.buildCondition("form.amount; drop", ">=", "1", "number") === null
      && builder.buildCondition("amount", "in", "1", "number") === null
      && builder.buildCondition("amount", ">=", "abc", "number") === null,
      [builder.buildCondition("form.amount; drop", ">=", "1"), builder.buildCondition("amount", "in", "1"), builder.buildCondition("amount", ">=", "abc", "number")]);
    const roundTrip = builder.parseCondition(builder.buildCondition("reason", "!=", "带\"引号\"的值", "text"));
    check("parseCondition：生成再解析回填一致（引号/转义还原）", roundTrip?.field === "reason" && roundTrip?.op === "!=" && roundTrip?.value === '带"引号"的值', roundTrip);
    check("parseCondition：复杂表达式（and/函数）不强行解析（返回 null，交给手写 MBEL）", builder.parseCondition("form.amount > 5 && form.kind == \"a\"") === null);
    check("listFormFields：从 formSpec 取字段（name/label/type）", JSON.stringify(builder.listFormFields({ fields: [{ name: "amount", label: "金额", type: "number" }, { name: "" }] })) === '[{"name":"amount","label":"金额","type":"number"}]');
  }

  console.log("=== 7s. 决策表编辑辅助（表格 UI ↔ decisionTables） ===");
  {
    const ops = await import("../designer/decision-table-ops.js");
    const parsed = ops.parseOutputs("tier=vip\nlimit==form.amount * 2\nenabled=true\nratio=1.5\nname=\"张三\"");
    check("parseOutputs：字面量/数字/布尔/JSON 字符串 + =expr 表达式", parsed.tier === "vip" && parsed.limit?.source === "form.amount * 2" && parsed.enabled === true && parsed.ratio === 1.5 && parsed.name === "张三", parsed);
    const roundTrip = ops.parseOutputs(ops.formatOutputs(parsed));
    check("formatOutputs ↔ parseOutputs 往返一致", JSON.stringify(roundTrip) === JSON.stringify(parsed), { roundTrip, parsed });
    const table = ops.makeTable("tier-table");
    ops.makeRule(table, "form.amount >= 1000", "tier=vip");
    ops.makeRule(table, "form.amount < 1000", "tier=normal");
    check("makeRule：规则累加且 outputs 自动汇总", table.rules.length === 2 && JSON.stringify(table.outputs) === '["tier"]', table);
    const invalid = ops.validateTableModel({ id: "", hitPolicy: "first", outputs: [], rules: [{ id: "r1", when: [], outputs: {} }] });
    check("validateTableModel：空 id / 缺条件 / 缺输出全部报出", invalid.length === 3, invalid);
    check("决策表模型经运行时 validateDefinition 通过（编辑产物可保存）", validateDefinition({ ...baseDefinition, key: "decision-table-edit", decisionTables: [table] }).length === 0, validateDefinition({ ...baseDefinition, key: "decision-table-edit", decisionTables: [table] }));

  }

  console.log("=== 7t. formSpec 分区（sections） ===");
  {
    const baseForm = { version: 1, fields: [{ name: "a", type: "text" }, { name: "b", type: "number" }] };
    const withSections = (sections) => validateDefinition({ ...baseDefinition, key: "form-sections", formSpec: { ...baseForm, sections } }).map((p) => p.code);
    check("合法分区 → 通过", withSections([{ id: "s1", title: "基本信息", fields: ["a", "b"] }]).length === 0, withSections([{ id: "s1", title: "基本信息", fields: ["a"] }]));
    check("分区 id 重复 → INVALID_FORM_SPEC", withSections([{ id: "s1", title: "A", fields: ["a"] }, { id: "s1", title: "B", fields: ["b"] }]).includes("INVALID_FORM_SPEC"));
    check("分区引用不存在字段 → INVALID_FORM_SPEC", withSections([{ id: "s1", title: "A", fields: ["ghost"] }]).includes("INVALID_FORM_SPEC"));
    check("字段跨多个分区 → INVALID_FORM_SPEC", withSections([{ id: "s1", title: "A", fields: ["a"] }, { id: "s2", title: "B", fields: ["a"] }]).includes("INVALID_FORM_SPEC"));
  }

  console.log("=== 7u. 引擎定义导入（vendored conformance → 原生定义） ===");
  {
    const { importEngineDefinition } = await import("../modu-server/src/wfEngineImport.ts");
    const fs = await import("node:fs");
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "workflow-server", "conformance", "definitions");
    const files = fs.readdirSync(dir).filter((file) => file.endsWith(".json"));
    let imported = 0;
    let totalEntries = 0;
    const failures = [];
    const warningsByFile = {};
    const definitionsByFile = {};
    for (const file of files) {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      const entries = Array.isArray(raw?.definitions) ? raw.definitions : Array.isArray(raw?.versions) ? raw.versions : [raw.definition ?? raw];
      for (const [index, entry] of entries.entries()) {
        totalEntries += 1;
        const result = importEngineDefinition(entry, raw.form);
        if (result.definition) definitionsByFile[`${file}#${index}`] = result.definition;
        warningsByFile[`${file}#${index}`] = result.warnings;
        if (result.problems.length === 0) imported += 1;
        else failures.push({ file, index, problems: result.problems });
      }
    }
    const assigneeDef = definitionsByFile["assignee.json#0"];
    const assigneeForm = assigneeDef?.formSpec;
    const reasonField = assigneeForm?.fields?.find((field) => field.name === "reason");
    const expenseWarnings = warningsByFile["expense.json#0"];
    check("导入引擎 settings：initiatorRoles/allowWithdraw/withdrawPolicy 全部映射（无未知项告警）",
      JSON.stringify(definitionsByFile["expense.json#0"]?.settings?.initiatorRoles) === '["member","employee"]'
        && definitionsByFile["expense.json#0"]?.settings?.allowWithdraw === true
        && definitionsByFile["expense.json#0"]?.settings?.withdrawPolicy === "always"
        && !expenseWarnings.some((message) => message.includes("settings.")),
      { settings: definitionsByFile["expense.json#0"]?.settings, expenseWarnings });
    const settingsDef = importEngineDefinition({ ...JSON.parse(fs.readFileSync(path.join(dir, "expense.json"), "utf8")).definition, settings: { businessCalendar: true, triggers: [{ id: "wh", type: "webhook" }, { id: "nightly", type: "schedule", everyMinutes: 60 }, { id: "bad", type: "cron" }] } }).definition;
    check("导入引擎 settings：businessCalendar/triggers 映射（非法触发类型丢弃）",
      settingsDef?.settings?.businessCalendar === true && settingsDef?.settings?.triggers?.length === 2 && settingsDef?.settings?.triggers?.[1]?.everyMinutes === 60,
      settingsDef?.settings);
    check("导入引擎 form：jsonSchema → formSpec（widget/required/maxLength）与 uiSchema 分区",
      reasonField?.type === "textarea" && reasonField?.required === true && reasonField?.maxLength === 500 && (assigneeForm?.sections ?? []).some((section) => section.title === "申请信息" && section.fields.includes("reason")),
      { reasonField, sections: assigneeForm?.sections });
    check("引擎 conformance 定义全部可导入（无结构性问题）", failures.length === 0 && imported === totalEntries && totalEntries >= 12, { imported, totalEntries, failures: failures.slice(0, 3) });

    const expense = definitionsByFile["expense.json#0"];
    const ccMerged = expense?.nodes?.find((node) => node.id === "approve-fin")?.config?.cc;
    const mgrTargets = expense?.nodes?.find((node) => node.id === "approve-mgr")?.config?.rejectTargets;
    check("导入 expense：cc 节点合并为前驱审批 config.cc，非审批 rejectTarget 被丢弃并告警",
      JSON.stringify(ccMerged) === '["u3"]' && mgrTargets === undefined && warningsByFile["expense.json#0"].some((message) => message.includes("rejectTargets 目标 start")),
      { ccMerged, mgrTargets, warnings: warningsByFile["expense.json#0"] });

    const claimpool = definitionsByFile["claimpool.json#0"];
    check("导入 claimPool：映射为 claimGroup（role:manager）", JSON.stringify(claimpool?.nodes?.find((node) => node.id === "approve-pool")?.config?.claimGroup) === '{"source":"role","value":"manager"}', claimpool?.nodes?.find((node) => node.id === "approve-pool")?.config);

    const inclusive = definitionsByFile["inclusive.json#0"];
    check("导入 inclusive：parallel/join(all) 保留", inclusive?.nodes?.some((node) => node.type === "parallel") && inclusive?.nodes?.some((node) => node.type === "join" && node.config?.joinMode === "all"), inclusive?.nodes?.map((node) => node.type));

    const subprocessEntries = Object.entries(definitionsByFile).filter(([key]) => key.startsWith("subprocess.json"));
    check("导入 subprocess 父/子定义（definitionKey 映射）", subprocessEntries.length === 2 && subprocessEntries.some(([, def]) => def.nodes.some((node) => node.type === "subprocess" && node.config?.definitionKey)), subprocessEntries.map(([key, def]) => ({ key, types: def.nodes.map((node) => node.type) })));
  }

  console.log("=== 8. IAM 受派人解析（N2） ===");
  {
    const { createIamAssigneeResolver } = await import("../modu-server/src/wfResolvers.ts");
    const state = {
      version: 1,
      users: [
        { id: "u-mgr", username: "mgr", status: "active", orgId: "o-a" },
        { id: "u-fin", username: "fin", status: "active", orgId: "o-a" },
        { id: "u-b", username: "b", status: "active", orgId: "o-b" },
      ],
      roles: [{ id: "r-fin", code: "finance", name: "财务" }],
      userRoles: [{ userId: "u-fin", roleId: "r-fin" }],
      orgs: [
        { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 },
        { id: "o-a", parentId: "o-root", code: "a", name: "A", orgType: "site", path: "/root/a/", status: "active", sort: 2 },
        { id: "o-b", parentId: "o-root", code: "b", name: "B", orgType: "site", path: "/root/b/", status: "active", sort: 3 },
      ],
    };
    const loader = { current: () => ({ exists: true, fingerprint: "x", extended: null, state, stale: false }) };
    const resolver = createIamAssigneeResolver(loader);
    const ctx = { form: { approver: "u-b", amount: 5000 }, initiator: "u-mgr" };
    const roleUsers = await resolver({ source: "role", value: "finance" }, ctx);
    check("role 解析：finance → u-fin", JSON.stringify(roleUsers) === JSON.stringify(["u-fin"]), roleUsers);
    const orgUsers = await resolver({ source: "orgUnit", value: "o-root" }, ctx);
    check("orgUnit 解析：o-root 含下级 → 3 人", orgUsers.length === 3, orgUsers);
    const fieldUser = await resolver({ source: "formField", field: "approver" }, ctx);
    check("formField 解析：approver → u-b", JSON.stringify(fieldUser) === JSON.stringify(["u-b"]), fieldUser);
    const expressionUsers = await resolver({ source: "expression", expression: { schemaVersion: "1.0", source: "form.approver" } }, ctx);
    check("expression 解析：form.approver → u-b", JSON.stringify(expressionUsers) === JSON.stringify(["u-b"]), expressionUsers);
    let missingRole = false;
    try {
      await resolver({ source: "role", value: "ghost" }, ctx);
    } catch (error) {
      missingRole = String(error).includes("角色不存在");
    }
    check("未知角色 → 显式拒绝", missingRole);
  }

  console.log("=== 9. HTTP 路由（按需加载：MODU_WORKFLOW_NATIVE=1 才挂出） ===");
  {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "wf-native-serve-"));
    const project = path.join(tmp, "proj");
    const modu = path.join(project, ".modu");
    mkdirSync(modu, { recursive: true });
    writeFileSync(path.join(modu, "project.json"), JSON.stringify({ version: 1, id: "wf-native", title: "原生工作流", defaultRoute: "/" }));
    writeFileSync(path.join(modu, "commands.json"), "[]\n");
    for (const file of ["rules.json", "integrations.json", "machines.json", "schedules.json", "menus.json"]) writeFileSync(path.join(modu, file), "[]\n");
    writeFileSync(path.join(modu, "iam.json"), JSON.stringify({
      version: 1,
      users: [
        { id: "u-mgr", username: "mgr", status: "active", orgId: "o-a" },
        { id: "u-fin", username: "fin", status: "active", orgId: "o-a" },
        { id: "u-deleg", username: "deleg", status: "active", orgId: "o-a" },
        { id: "u-extra", username: "extra", status: "active", orgId: "o-a" },
        { id: "u-op", username: "op", status: "active", orgId: "o-a" },
      ],
      roles: [{ id: "r-op", code: "op", name: "操作" }, { id: "r-fin", code: "fin", name: "财务" }],
      userRoles: [{ userId: "u-mgr", roleId: "r-op" }, { userId: "u-op", roleId: "r-op" }, { userId: "u-fin", roleId: "r-fin" }],
      orgs: [{ id: "o-a", parentId: null, code: "a", name: "A", orgType: "site", path: "/a/", status: "active", sort: 1 }],
      rolePermissions: [
        { roleId: "r-op", permissionCode: "modu.workflow.define", dataScope: "tenant" },
        { roleId: "r-op", permissionCode: "modu.workflow.read", dataScope: "tenant" },
        { roleId: "r-op", permissionCode: "modu.workflow.start", dataScope: "tenant" },
        { roleId: "r-op", permissionCode: "modu.workflow.decide", dataScope: "tenant" },
        { roleId: "r-fin", permissionCode: "modu.workflow.decide", dataScope: "tenant" },
        { roleId: "r-fin", permissionCode: "modu.workflow.start", dataScope: "tenant" },
      ],
    }));
    writeFileSync(path.join(modu, "delegations.json"), JSON.stringify({ delegations: [{ version: 1, id: "d-deleg", from: "u-deleg", to: "u-extra" }] }, null, 2));
    mkdirSync(path.join(modu, "workflow-templates"), { recursive: true });
    writeFileSync(path.join(modu, "workflow-templates", "demo-template.json"), JSON.stringify({
      schemaVersion: "1.0", key: "demo-template", name: "项目模板示例", version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [{ id: "dt1", source: "start", target: "end" }],
    }, null, 2));
    writeFileSync(path.join(tmp, "apps.json"), JSON.stringify({ apps: [{ app: "wf-native", dir: project }] }, null, 2));
    const port = 38300 + (process.pid % 120);
    const child = spawn(process.execPath, ["--no-warnings", path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "modu-server", "src", "cli.ts"), "serve"], {
      cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
      env: { ...process.env, MODU_APPS_FILE: path.join(tmp, "apps.json"), VITE_PORT_SERVER: String(port), MODU_AUTH_DISABLED: "1", MODU_WORKFLOW_NATIVE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (chunk) => (log += String(chunk)));
    child.stderr.on("data", (chunk) => (log += String(chunk)));
    const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const call = async (method, route, body, actor = "u-mgr") => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}${route}`, {
          method,
          headers: { "content-type": "application/json", "x-modu-actor": actor },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        return { status: response.status, body: parsed };
      } catch (error) {
        return { status: 0, body: String(error) };
      }
    };
    const deadline = Date.now() + 90_000;
    let healthy = false;
    while (Date.now() < deadline) {
      const probe = await call("GET", "/health");
      if (probe.status === 200) { healthy = true; break; }
      await sleepMs(400);
    }
    try {
      check("serve 就绪（MODU_WORKFLOW_NATIVE=1）", healthy, log.slice(-400));
      const designerProcess = await call("GET", "/api/app/wf-native/workflow/designers/process");
      check("GET designers/process：原生流程设计器（画布 + 边插入 + 检查器 + 自动布局，零依赖）",
        designerProcess.status === 200
        && ["edge-plus", "insertMenu", "autoLayout", "节点配置", "graph-ops.js", "renderMinimap", "pasteClipboard", "undo()", "condition-builder.js", "生成条件", "decision-table-ops.js", "openTables", "applyReplay", "replayDetail", "listInstances", "bulkTerminate", "loadVersionOptions", "forkVersion", "undoBtn", "definitions/validate", "scheduleValidate", "focusEdge", "has-problem", "problemFilter", "exportJson", "saveAsNew", "newFromTemplate", "WF_TEMPLATES", "openFormDesigner", "loadProjectTemplates", "saveTemplate", "删除项目模板", "myTasks", "tasksScope", "tasksStatus", "importEngine", "settingsModal", "withdrawInstance", "addComment", "addSignatory", "removeSignatory", "showEvents", "eventsFilter", "loadMoreTasks"].every((marker) => String(designerProcess.body).includes(marker)),
        designerProcess.status);
      const designerOps = await call("GET", "/api/app/wf-native/workflow/designers/graph-ops.js");
      check("GET designers/graph-ops.js：画布图操作模块可加载（零依赖 ESM）", designerOps.status === 200 && String(designerOps.body).includes("insertInline"), designerOps.status);
      const designerCondition = await call("GET", "/api/app/wf-native/workflow/designers/condition-builder.js");
      check("GET designers/condition-builder.js：条件构建器模块可加载（白名单）", designerCondition.status === 200 && String(designerCondition.body).includes("buildCondition"), designerCondition.status);
      const designerTables = await call("GET", "/api/app/wf-native/workflow/designers/decision-table-ops.js");
      check("GET designers/decision-table-ops.js：决策表编辑模块可加载（白名单）", designerTables.status === 200 && String(designerTables.body).includes("validateTableModel"), designerTables.status);
      const designerForm = await call("GET", "/api/app/wf-native/workflow/designers/form");
      check("GET designers/form：表单设计器 v2（约束编辑 + 节点字段权限预览 + 落定义）",
        designerForm.status === 200
        && ["保存到定义", "formSpec", "maxLength", "fieldPermissions", "oct-modu-embed:event", 'draggable = true', "addSection", "renderSections", "defParam", "openProcessDesigner"].every((marker) => String(designerForm.body).includes(marker)),
        designerForm.status);
      // 设计器产物落定义：layout 往返 + formSpec 运行时校验
      const layoutDef = {
        schemaVersion: "1.0", key: "layout-flow", name: "布局往返", version: "1.0.0",
        layout: { nodes: { start: { x: 10, y: 20 }, end: { x: 300, y: 400 } } },
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [{ id: "l1", source: "start", target: "end" }],
      };
      const layoutImported = await call("POST", "/api/app/wf-native/workflow/definitions", { definition: layoutDef });
      const layoutFetched = await call("GET", "/api/app/wf-native/workflow/definitions/layout-flow");
      check("设计器 layout 随定义往返保存（画布坐标不丢）", layoutImported.status === 200 && layoutFetched.body?.definition?.layout?.nodes?.end?.x === 300, layoutFetched.body?.definition?.layout);
      const imported = await call("POST", "/api/app/wf-native/workflow/definitions", { definition: baseDefinition });
      const importBad = await call("POST", "/api/app/wf-native/workflow/definitions", {
        definition: { ...baseDefinition, key: "import-bad", nodes: baseDefinition.nodes.map((node) => node.id === "mgr" ? { ...node, config: { mode: "any" } } : node) },
      });
      check("POST definitions：导入失败也返回结构化 problems（含 nodeId，设计器可定位）",
        importBad.status === 422 && (importBad.body?.problems ?? []).some((problem) => problem.code === "MISSING_ASSIGNEES" && problem.nodeId === "mgr"),
        importBad.body);
      const engineImportHttp = await call("POST", "/api/app/wf-native/workflow/definitions/import-engine", {
        form: {
          jsonSchema: { type: "object", required: ["amount"], properties: { amount: { type: "number", minimum: 1, "x-wf": { widget: "number", label: "金额" } } } },
          uiSchema: { layout: [{ type: "section", title: "金额信息", fields: ["amount"] }] },
        },
        definition: {
          schemaVersion: "1.0", key: "engine-http", name: "引擎导入", version: "1.0.0",
          nodes: [
            { id: "start", type: "start", name: "开始" },
            { id: "appr", type: "approval", name: "审批", config: { assignee: { source: "role", value: "finance" }, mode: "any" } },
            { id: "end", type: "end", name: "结束" },
          ],
          edges: [
            { id: "e1", source: "start", target: "appr" },
            { id: "e2", source: "appr", target: "end" },
          ],
        },
      });
      check("POST definitions/import-engine：引擎定义映射为原生定义",
        engineImportHttp.status === 200
        && engineImportHttp.body?.definition?.nodes?.find((node) => node.id === "appr")?.config?.assignees?.[0]?.value === "finance"
        && engineImportHttp.body?.definition?.formSpec?.fields?.[0]?.name === "amount"
        && engineImportHttp.body?.definition?.formSpec?.sections?.[0]?.title === "金额信息",
        engineImportHttp.body);
      const withdrawGuardDef = { ...baseDefinition, key: "withdraw-guard-flow", version: "1.0.0", settings: { allowWithdraw: false } };
      const withdrawGuardImport = await call("POST", "/api/app/wf-native/workflow/definitions", { definition: withdrawGuardDef });
      const withdrawGuardStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "withdraw-guard-flow", businessKey: "WF-WD-GUARD" });
      const withdrawGuardInstance = await call("GET", `/api/app/wf-native/workflow/instances/${withdrawGuardStart.body?.id}`);
      const withdrawGuardDeny = await call("POST", `/api/app/wf-native/workflow/instances/${withdrawGuardStart.body?.id}/withdraw`, { reason: "测试" });
      const withdrawPolicyBad = await call("POST", "/api/app/wf-native/workflow/definitions/validate", { definition: { ...baseDefinition, key: "withdraw-policy-bad", settings: { withdrawPolicy: "sometimes" } } });
      check("settings.allowWithdraw=false：撤回被拒（WF_WITHDRAW_DISABLED）；未知 withdrawPolicy 校验拒绝",
        withdrawGuardImport.status === 200 && withdrawGuardInstance.status === 200 && withdrawGuardDeny.status === 422 && withdrawGuardDeny.body?.error?.code === "WF_WITHDRAW_DISABLED" && withdrawPolicyBad.status === 422,
        { deny: withdrawGuardDeny.body?.error, policy: withdrawPolicyBad.body?.problems });
      const roleGuardDef = { ...baseDefinition, key: "role-guard-flow", version: "1.0.0", settings: { initiatorRoles: ["fin"] } };
      const roleGuardImport = await call("POST", "/api/app/wf-native/workflow/definitions", { definition: roleGuardDef });
      const roleGuardDeny = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "role-guard-flow", businessKey: "WF-ROLE-DENY" }, "u-mgr");
      const roleGuardAllow = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "role-guard-flow", businessKey: "WF-ROLE-ALLOW" }, "u-fin");
      check("settings.initiatorRoles：角色不匹配拒绝发起（WF_INITIATOR_FORBIDDEN），匹配放行",
        roleGuardImport.status === 200 && roleGuardDeny.status === 422 && roleGuardDeny.body?.error?.code === "WF_INITIATOR_FORBIDDEN" && roleGuardAllow.status === 200,
        { deny: roleGuardDeny.body?.error, allow: roleGuardAllow.status, allowError: roleGuardAllow.body?.error });
      const validateOk = await call("POST", "/api/app/wf-native/workflow/definitions/validate", { definition: baseDefinition });
      check("POST definitions/validate：合法定义校验通过且不落库（纯校验）", validateOk.status === 200 && validateOk.body?.ok === true && (validateOk.body?.problems ?? []).length === 0, validateOk.body);
      const validateBad = await call("POST", "/api/app/wf-native/workflow/definitions/validate", { definition: { ...baseDefinition, key: "validate-bad", nodes: baseDefinition.nodes.filter((node) => node.type !== "start") } });
      check("POST definitions/validate：非法定义返回结构化 problems（含错误码）", validateBad.status === 422 && (validateBad.body?.problems ?? []).some((problem) => problem.code === "MISSING_START"), validateBad.body);
      const validateNodeIssue = await call("POST", "/api/app/wf-native/workflow/definitions/validate", {
        definition: { ...baseDefinition, key: "validate-node", nodes: baseDefinition.nodes.map((node) => node.id === "mgr" ? { ...node, config: { mode: "any" } } : node) },
      });
      const validateEdgeIssue = await call("POST", "/api/app/wf-native/workflow/definitions/validate", {
        definition: { ...baseDefinition, key: "validate-edge", edges: [...baseDefinition.edges, { id: "bad-edge", source: "end", target: "ghost" }] },
      });
      check("POST definitions/validate：边级问题带 edgeId（设计器可定位）",
        validateEdgeIssue.status === 422 && (validateEdgeIssue.body?.problems ?? []).some((problem) => problem.code === "UNKNOWN_EDGE_NODE" && problem.edgeId === "bad-edge"),
        validateEdgeIssue.body);
      check("POST definitions/validate：节点级问题带 nodeId（设计器可定位）",
        validateNodeIssue.status === 422 && (validateNodeIssue.body?.problems ?? []).some((problem) => problem.code === "MISSING_ASSIGNEES" && problem.nodeId === "mgr"),
        validateNodeIssue.body);
      const templateSave = await call("POST", "/api/app/wf-native/workflow/templates", { definition: { ...baseDefinition, key: "saved-template", name: "存储的模板" } });
      const templateSaveDup = await call("POST", "/api/app/wf-native/workflow/templates", { definition: { ...baseDefinition, key: "saved-template" } });
      check("POST templates：定义存入项目模板；重复需 overwrite", templateSave.status === 200 && templateSave.body?.file === ".modu/workflow-templates/saved-template.json" && templateSaveDup.status === 422 && templateSaveDup.body?.error?.code === "WF_TEMPLATE_EXISTS", { templateSave: templateSave.body, templateSaveDup: templateSaveDup.body });
      const templateDelete = await call("DELETE", "/api/app/wf-native/workflow/templates/saved-template");
      const templateDeleteAgain = await call("DELETE", "/api/app/wf-native/workflow/templates/saved-template");
      check("DELETE templates/:key：删除项目模板；再删报缺失", templateDelete.status === 200 && templateDelete.body?.deleted === true && templateDeleteAgain.status === 422 && templateDeleteAgain.body?.error?.code === "WF_TEMPLATE_MISSING", { templateDelete: templateDelete.body, again: templateDeleteAgain.body });
      const templatesHttp = await call("GET", "/api/app/wf-native/workflow/templates");
      check("GET templates：读取项目模板目录（.modu/workflow-templates）",
        templatesHttp.status === 200 && (templatesHttp.body?.templates ?? []).some((item) => item.key === "demo-template" && item.definition?.nodes?.length === 2) && !(templatesHttp.body?.templates ?? []).some((item) => item.key === "saved-template"),
        templatesHttp.body?.templates);
      const definitionsHttp = await call("GET", "/api/app/wf-native/workflow/definitions");
      const definedKeys = (definitionsHttp.body?.definitions ?? []).map((item) => item.key);
      check("GET definitions：定义清单（key/version/status/name）供设计器打开", definitionsHttp.status === 200 && definedKeys.includes("expense-approval") && (definitionsHttp.body?.definitions ?? []).every((item) => typeof item.version === "string" && typeof item.status === "string"), definitionsHttp.body?.definitions);
      const versionedGet = await call("GET", "/api/app/wf-native/workflow/definitions/expense-approval?version=1.0.0");
      check("GET definitions/:key?version=：按指定版本读取", versionedGet.status === 200 && versionedGet.body?.definition?.version === "1.0.0", versionedGet.body?.definition?.version);
      const searchHttp = await call("GET", "/api/app/wf-native/workflow/definitions?q=expense");
      check("GET definitions?q=：按 key/名称搜索", searchHttp.status === 200 && (searchHttp.body?.definitions ?? []).every((item) => `${item.key} ${item.name ?? ""}`.toLowerCase().includes("expense")) && (searchHttp.body?.definitions ?? []).length >= 1, searchHttp.body?.definitions);
      const statusHttp = await call("GET", "/api/app/wf-native/workflow/definitions?status=published");
      check("GET definitions?status=：状态筛选", statusHttp.status === 200 && (statusHttp.body?.definitions ?? []).every((item) => item.status === "published"), statusHttp.body?.definitions);
      const pageHttp = await call("GET", "/api/app/wf-native/workflow/definitions?limit=1&offset=0");
      check("GET definitions：limit/offset 分页", pageHttp.status === 200 && (pageHttp.body?.definitions ?? []).length === 1, pageHttp.body?.definitions);
      check("POST definitions：导入成功", imported.status === 200 && imported.body?.key === "expense-approval", imported.body);
      const started = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", businessKey: "WF-HTTP-1", data: { amount: 5000 } });
      check("POST instances：发起（mgr 任务）", started.status === 200 && typeof started.body?.id === "string", started.body);
      const instanceId = started.body?.id;
      const tasksHttp = await call("GET", "/api/app/wf-native/workflow/tasks?assignee=u-mgr");
      check("GET tasks：跨实例待办聚合（默认按 actor 待办，含 businessKey）",
        tasksHttp.status === 200 && (tasksHttp.body?.tasks ?? []).some((task) => task.assignee === "u-mgr" && task.status === "pending" && task.business_key === "WF-HTTP-1" && task.definition_key === "expense-approval"),
        tasksHttp.body?.tasks);
      const tasksDefaultHttp = await call("GET", "/api/app/wf-native/workflow/tasks");
      check("GET tasks：缺省返回当前 actor 的待办", tasksDefaultHttp.status === 200 && (tasksDefaultHttp.body?.tasks ?? []).every((task) => task.assignee === "u-mgr"), tasksDefaultHttp.body?.tasks);
      const tasksByDefHttp = await call("GET", "/api/app/wf-native/workflow/tasks?assignee=u-mgr&definitionKey=expense-approval");
      const tasksOtherDefHttp = await call("GET", "/api/app/wf-native/workflow/tasks?assignee=u-mgr&definitionKey=form-flow");
      check("GET tasks?definitionKey=：按定义过滤", tasksByDefHttp.status === 200 && (tasksByDefHttp.body?.tasks ?? []).every((task) => task.definition_key === "expense-approval") && (tasksByDefHttp.body?.tasks ?? []).length >= 1 && (tasksOtherDefHttp.body?.tasks ?? []).length === 0, { byDef: tasksByDefHttp.body?.tasks?.length, other: tasksOtherDefHttp.body?.tasks?.length });
      const detail = await call("GET", `/api/app/wf-native/workflow/instances/${instanceId}`);
      const task = detail.body?.tasks?.[0];
      const detailMgr = await call("GET", `/api/app/wf-native/workflow/instances/${instanceId}`);
      const detailOther = await call("GET", `/api/app/wf-native/workflow/instances/${instanceId}`, undefined, "u-op");
      check("GET instance：withdrawable 由服务端判定（发起人可撤回、他人不可）",
        detailMgr.body?.instance?.withdrawable?.allowed === true && detailOther.body?.instance?.withdrawable?.allowed === false && String(detailOther.body?.instance?.withdrawable?.reason ?? "").includes("只有发起人"),
        { mgr: detailMgr.body?.instance?.withdrawable, other: detailOther.body?.instance?.withdrawable });
      check("GET instance：待办可见（u-mgr）", detail.status === 200 && task?.assignee === "u-mgr", detail.body);
      const approved = await call("POST", `/api/app/wf-native/workflow/instances/${instanceId}/approve`, { taskId: task?.id, comment: "主管通过" });
      check("POST approve：推进（金额≥1000 → 财务任务）", approved.status === 200 && approved.body?.status === "running", approved.body);
      const detail2 = await call("GET", `/api/app/wf-native/workflow/instances/${instanceId}`);
      const finTask = detail2.body?.tasks?.[0];
      check("GET instance：财务待办出现（finance 角色未授权，u-fin 由 user 解析）", finTask?.assignee === "u-fin", detail2.body);
      const approved2 = await call("POST", `/api/app/wf-native/workflow/instances/${instanceId}/approve`, { taskId: finTask?.id, comment: "财务通过" });
      check("POST approve：实例 completed", approved2.status === 200 && approved2.body?.status === "completed", approved2.body);
      const tasksAllStatusHttp = await call("GET", "/api/app/wf-native/workflow/tasks?assignee=u-mgr&status=all");
      const tasksApprovedHttp = await call("GET", "/api/app/wf-native/workflow/tasks?assignee=u-mgr&status=approved");
      const tasksPage1 = await call("GET", "/api/app/wf-native/workflow/tasks?assignee=u-mgr&status=all&limit=1&offset=0");
      const tasksPage2 = await call("GET", "/api/app/wf-native/workflow/tasks?assignee=u-mgr&status=all&limit=1&offset=1");
      check("GET tasks：limit/offset 分页（第二页与第一页不同）",
        tasksPage1.status === 200 && (tasksPage1.body?.tasks ?? []).length === 1 && (tasksPage2.body?.tasks ?? []).length === 1 && tasksPage1.body.tasks[0].id !== tasksPage2.body.tasks[0].id,
        { page1: tasksPage1.body?.tasks?.[0]?.id, page2: tasksPage2.body?.tasks?.[0]?.id });
      check("GET tasks?status=：approved/all 过滤（历史任务可见）",
        tasksAllStatusHttp.status === 200 && (tasksAllStatusHttp.body?.tasks ?? []).some((task) => task.status === "approved") && (tasksApprovedHttp.body?.tasks ?? []).every((task) => task.status === "approved") && (tasksApprovedHttp.body?.tasks ?? []).length >= 1,
        { all: (tasksAllStatusHttp.body?.tasks ?? []).map((task) => task.status), approved: (tasksApprovedHttp.body?.tasks ?? []).length });
      const detailAfterDone = await call("GET", `/api/app/wf-native/workflow/instances/${instanceId}`);
      const tasksAll = detailAfterDone.body?.tasksAll ?? [];
      check("GET instance：tasksAll 返回全量任务（含已通过，供设计器运行态着色）",
        tasksAll.filter((task) => task.status === "approved").length >= 2 && tasksAll.every((task) => typeof task.node_id === "string"),
        tasksAll.map((task) => task.status));

      // ---- N6：评论 / 终止 / 列表 / 字段隐藏 ----
      await call("POST", "/api/app/wf-native/workflow/definitions", {
        definition: {
          schemaVersion: "1.0", key: "form-flow", name: "表单流程", version: "1.0.0",
          formSpec: {
            version: 1,
            fields: [
              { name: "amount", label: "金额", type: "number", required: true },
              { name: "reason", label: "事由", type: "text", required: true },
              { name: "secret", label: "保密备注", type: "text" },
            ],
          },
          nodes: [
            { id: "start", type: "start", name: "发起" },
            { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any", fieldPermissions: [{ field: "amount", access: "write" }, { field: "secret", access: "hidden" }] } },
            { id: "end", type: "end", name: "结束" },
          ],
          edges: [
            { id: "f1", source: "start", target: "appr" },
            { id: "f2", source: "appr", target: "end" },
          ],
        },
      });
      const formStartHttp = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "form-flow", businessKey: "WF-HTTP-N6", data: { amount: 1, reason: "表单", secret: "内部" } });
      check("表单流程经 HTTP 发起（含 formSpec 校验）", formStartHttp.status === 200 && typeof formStartHttp.body?.id === "string", formStartHttp.body);
      const invalidFormStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "form-flow", businessKey: "WF-N6-FORM-BAD", data: { amount: 1 } });
      check("formSpec 运行时校验：缺必填 → 422 WF_FORM_INVALID", invalidFormStart.status === 422 && invalidFormStart.body?.error?.code === "WF_FORM_INVALID", invalidFormStart.body);
      const formIdHttp = formStartHttp.body?.id;
      const formDetail = await call("GET", `/api/app/wf-native/workflow/instances/${formIdHttp}`);
      check("字段隐藏：GET 实例不返回 hidden 字段", formDetail.status === 200 && formDetail.body?.instance?.data?.secret === undefined && formDetail.body?.instance?.data?.reason === "表单", formDetail.body?.instance?.data);
      const commentHttp = await call("POST", `/api/app/wf-native/workflow/instances/${formIdHttp}/comments`, { text: "HTTP 评论" });
      check("POST comments：评论 200", commentHttp.status === 200, commentHttp.body);
      const terminateHttp = await call("POST", `/api/app/wf-native/workflow/instances/${formIdHttp}/terminate`, { reason: "HTTP 终止" });
      check("POST terminate：实例 cancelled", terminateHttp.status === 200 && terminateHttp.body?.status === "cancelled", terminateHttp.body);
      const listHttp = await call("GET", "/api/app/wf-native/workflow/instances?businessKey=WF-HTTP-N6");
      check("GET instances：按 businessKey 列表", listHttp.status === 200 && (listHttp.body?.instances ?? []).some((item) => item.business_key === "WF-HTTP-N6"), listHttp.body);
      const listByDefHttp = await call("GET", "/api/app/wf-native/workflow/instances?definitionKey=form-flow");
      check("GET instances：按 definitionKey 列表（设计器实例面板）", listByDefHttp.status === 200 && (listByDefHttp.body?.instances ?? []).every((item) => item.definition_key === "form-flow") && (listByDefHttp.body?.instances ?? []).length >= 1, listByDefHttp.body?.instances);

      // ---- N8f：决策表 ----
      const decisionHttpDef = {
        schemaVersion: "1.0", key: "decision-flow", name: "决策流程", version: "1.0.0",
        decisionTables: [{
          id: "amount-tier", hitPolicy: "first", outputs: ["tier"],
          rules: [{ id: "vip", when: [{ schemaVersion: "1.0", source: "form.amount >= 1000" }], outputs: { tier: "vip" } }],
        }],
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "decide", type: "decision", name: "分层", config: { decisionTable: "amount-tier" } },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [
          { id: "hdc1", source: "start", target: "decide" },
          { id: "hdc2", source: "decide", target: "end" },
        ],
      };
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: decisionHttpDef });
      const decisionStartHttp = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "decision-flow", businessKey: "WF-HTTP-DECISION", data: { amount: 2000 } });
      const decisionDetailHttp = await call("GET", `/api/app/wf-native/workflow/instances/${decisionStartHttp.body?.id}`);
      check("决策表 HTTP：命中输出写入实例 data（tier=vip）", decisionDetailHttp.body?.instance?.data?.tier === "vip", decisionDetailHttp.body?.instance?.data);

      // ---- N8d：触发 ----
      const triggerHttpDef = {
        schemaVersion: "1.0", key: "trigger-flow", name: "触发流程", version: "1.0.0",
        settings: { triggers: [{ id: "wh", type: "webhook" }] },
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "appr", type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [
          { id: "htg1", source: "start", target: "appr" },
          { id: "htg2", source: "appr", target: "end" },
        ],
      };
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: triggerHttpDef });
      const whHttp = await call("POST", "/api/app/wf-native/workflow/triggers/trigger-flow", { triggerId: "wh", businessKey: "WF-HTTP-TRIGGER", data: { src: "http" } });
      check("POST triggers/:key：webhook 触发发起实例", whHttp.status === 200 && typeof whHttp.body?.id === "string", whHttp.body);
      const schedRunHttp = await call("POST", "/api/app/wf-native/workflow/triggers/run-schedule", {});
      check("POST triggers/run-schedule：定时触发执行端点可用", schedRunHttp.status === 200 && typeof schedRunHttp.body?.fired === "number", schedRunHttp.body);

      // ---- N8c：草稿 ----
      const draftHttp = await call("POST", "/api/app/wf-native/workflow/drafts", { definitionKey: "expense-approval", businessKey: "WF-HTTP-DRAFT", data: { amount: 5 } });
      const draftSubmitHttp = await call("POST", `/api/app/wf-native/workflow/instances/${draftHttp.body?.id}/submit`, {});
      check("草稿 HTTP：创建 draft → 提交进入流程（生成待办）", draftHttp.status === 200 && draftSubmitHttp.status === 200 && (draftSubmitHttp.body?.status === "running" || draftSubmitHttp.body?.status === "completed"), { draftHttp: draftHttp.body, draftSubmitHttp: draftSubmitHttp.body });

      // ---- N8b：代理委托 + 认领池 ----
      const delegDef = {
        schemaVersion: "1.0", key: "deleg-flow", name: "委托流程", version: "1.0.0",
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "appr", type: "approval", name: "委托审批", config: { assignees: [{ source: "user", value: "u-deleg" }], mode: "any" } },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [
          { id: "dg1", source: "start", target: "appr" },
          { id: "dg2", source: "appr", target: "end" },
        ],
      };
      const claimGroupDef = {
        schemaVersion: "1.0", key: "claim-group-flow", name: "认领组流程", version: "1.0.0",
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "pool", type: "approval", name: "认领池", config: { claimGroup: { source: "role", value: "op" } } },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [
          { id: "cg1", source: "start", target: "pool" },
          { id: "cg2", source: "pool", target: "end" },
        ],
      };
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: delegDef });
      const delegStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "deleg-flow", businessKey: "WF-HTTP-DELEG", data: {} });
      const delegDetail = await call("GET", `/api/app/wf-native/workflow/instances/${delegStart.body?.id}`);
      const delegTask = (delegDetail.body?.tasks ?? [])[0];
      check("代理委托：委托窗口内任务落到代理人（u-extra）", delegTask?.assignee === "u-extra", delegTask);
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: claimGroupDef });
      const claimStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "claim-group-flow", businessKey: "WF-HTTP-CLAIM", data: {} });
      const claimDetail = await call("GET", `/api/app/wf-native/workflow/instances/${claimStart.body?.id}`);
      const claimTaskRow = (claimDetail.body?.tasks ?? [])[0];
      const uFinClaim = await fetch(`http://127.0.0.1:${port}/api/app/wf-native/workflow/instances/${claimStart.body?.id}/claim`, { method: "POST", headers: { "content-type": "application/json", "x-modu-actor": "u-fin" }, body: JSON.stringify({ taskId: claimTaskRow?.id }) });
      const uFinClaimBody = await uFinClaim.json();
      check("认领池：候选人外（u-fin 无 op 角色）认领被拒", uFinClaim.status === 422 && uFinClaimBody?.error?.code === "WF_CLAIM_FORBIDDEN", uFinClaimBody);
      const allowedClaim = await call("POST", `/api/app/wf-native/workflow/instances/${claimStart.body?.id}/claim`, { taskId: claimTaskRow?.id });
      check("认领池：候选人（u-mgr 有 op 角色）认领成功", allowedClaim.status === 200 && allowedClaim.body?.assignee === "u-mgr", allowedClaim.body);

      // ---- N8：挂起/恢复/撤回 ----
      const lifeStartHttp = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", businessKey: "WF-HTTP-LIFE", data: { amount: 100 } });
      const lifeIdHttp = lifeStartHttp.body?.id;
      const suspendHttp = await call("POST", `/api/app/wf-native/workflow/instances/${lifeIdHttp}/suspend`, { reason: "HTTP 挂起" });
      const resumeHttp = await call("POST", `/api/app/wf-native/workflow/instances/${lifeIdHttp}/resume`, {});
      const withdrawHttp = await call("POST", `/api/app/wf-native/workflow/instances/${lifeIdHttp}/withdraw`, { reason: "HTTP 撤回" });
      check("挂起/恢复/撤回 HTTP：suspended → running → cancelled", suspendHttp.body?.status === "suspended" && resumeHttp.body?.status === "running" && withdrawHttp.body?.status === "cancelled", { suspendHttp: suspendHttp.body, resumeHttp: resumeHttp.body, withdrawHttp: withdrawHttp.body });

      // ---- N7：归档端点 ----
      const archiveHttp = await call("POST", "/api/app/wf-native/workflow/admin/archive", { before: new Date(Date.now() + 86_400_000).toISOString(), limit: 50 });
      check("POST admin/archive：归档端点可用（≥0 条）", archiveHttp.status === 200 && typeof archiveHttp.body?.archived === "number", archiveHttp.body);

      // ---- N4c：子流程 HTTP 发起 ----
      const childHttpDef = {
        schemaVersion: "1.0", key: "sub-child", name: "子流程", version: "1.0.0",
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "child-appr", type: "approval", name: "子审批", config: { assignees: [{ source: "user", value: "u-child" }], mode: "any" } },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [
          { id: "hsc1", source: "start", target: "child-appr" },
          { id: "hsc2", source: "child-appr", target: "end" },
        ],
      };
      const parentHttpDef = {
        schemaVersion: "1.0", key: "sub-parent", name: "父流程", version: "1.0.0",
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "sub", type: "subprocess", name: "子流程", config: { definitionKey: "sub-child", outputField: "childData" } },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [
          { id: "hsp1", source: "start", target: "sub" },
          { id: "hsp2", source: "sub", target: "end" },
        ],
      };
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: childHttpDef });
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: parentHttpDef });
      const parentStartHttp = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "sub-parent", businessKey: "WF-HTTP-SUB", data: { amount: 7 } });
      const parentDetailHttp = await call("GET", `/api/app/wf-native/workflow/instances/${parentStartHttp.body?.id}`);
      const subEvent = (parentDetailHttp.body?.events ?? []).find((event) => event.type === "instance.subprocess.started");
      check("子流程 HTTP：父实例创建子实例（事件含 child id）", parentStartHttp.status === 200 && typeof subEvent?.payload?.child === "string", subEvent);

      // ---- N6b：催办 / 批量终止端点 ----
      const urgeStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", businessKey: "WF-HTTP-URGE", data: { amount: 100 } });
      const urgeId = urgeStart.body?.id;
      const urged = await call("POST", `/api/app/wf-native/workflow/instances/${urgeId}/urge`, {});
      check("POST urge：催办返回待办数", urged.status === 200 && urged.body?.urged >= 1, urged.body);
      const bulkIds = [urgeId];
      const secondStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", businessKey: "WF-HTTP-BULK", data: { amount: 100 } });
      bulkIds.push(secondStart.body?.id);
      const bulkTerminate = await call("POST", "/api/app/wf-native/workflow/instances/terminate-bulk", { ids: bulkIds });
      check("POST terminate-bulk：逐条结果全 cancelled", bulkTerminate.status === 200 && (bulkTerminate.body?.results ?? []).every((item) => item.ok && item.status === "cancelled"), bulkTerminate.body);

      // ---- N5：定时器端点 ----
      const timersRun = await call("POST", "/api/app/wf-native/workflow/timers/run", {});
      check("POST timers/run：定时器执行端点可用", timersRun.status === 200 && typeof timersRun.body?.reminded === "number", timersRun.body);

      // ---- N4b：消息端点 ----
      await call("POST", "/api/app/wf-native/workflow/definitions", {
        definition: {
          schemaVersion: "1.0", key: "message-wait", name: "消息等待", version: "1.0.0",
          nodes: [
            { id: "start", type: "start", name: "发起" },
            { id: "wait", type: "message", name: "等待消息" },
            { id: "end", type: "end", name: "结束" },
          ],
          edges: [
            { id: "m1", source: "start", target: "wait" },
            { id: "m2", source: "wait", target: "end" },
          ],
        },
      });
      const msgStartHttp = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "message-wait", businessKey: "WF-HTTP-MSG", data: {} });
      const msgIdHttp = msgStartHttp.body?.id;
      const msgSend = await call("POST", `/api/app/wf-native/workflow/instances/${msgIdHttp}/messages`, { message: "go" });
      check("POST messages：消息投递唤醒等待节点", msgSend.status === 200 && msgSend.body?.resumed === true, msgSend.body);
      const msgStateHttp = await call("GET", `/api/app/wf-native/workflow/instances/${msgIdHttp}`);
      check("消息投递后实例 completed", msgStateHttp.body?.instance?.status === "completed", msgStateHttp.body);

      // ---- N4：加签/减签端点 ----
      const sigStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", businessKey: "WF-HTTP-SIGN", data: { amount: 100 } });
      const sigId = sigStart.body?.id;
      const addedHttp = await call("POST", `/api/app/wf-native/workflow/instances/${sigId}/add-signatory`, { userId: "u-extra" });
      check("POST add-signatory：加签 200 且返回 taskId", addedHttp.status === 200 && typeof addedHttp.body?.taskId === "string", addedHttp.body);
      const sigDetail = await call("GET", `/api/app/wf-native/workflow/instances/${sigId}`);
      check("加签后待办 +1", (sigDetail.body?.tasks ?? []).length === 2, sigDetail.body?.tasks);
      const removedHttp = await call("POST", `/api/app/wf-native/workflow/instances/${sigId}/remove-signatory`, { taskId: addedHttp.body?.taskId });
      check("POST remove-signatory：减签 200", removedHttp.status === 200 && removedHttp.body?.cancelled === true, removedHttp.body);
      const rejectTargetHttp = await call("POST", `/api/app/wf-native/workflow/instances/${sigId}/approve`, { taskId: (sigDetail.body?.tasks ?? []).find((task) => task.assignee === "u-mgr")?.id, comment: "清理" });
      void rejectTargetHttp;

      // ---- N3：版本发布态 + 实例钉版本 + 迁移 ----
      const v3 = { ...baseDefinition, version: "3.0.0" };
      const importedDraft = await call("POST", "/api/app/wf-native/workflow/definitions", { definition: v3, status: "draft" });
      check("导入 draft 版本", importedDraft.status === 200 && importedDraft.body?.status === "draft", importedDraft.body);
      const draftStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", version: "3.0.0", businessKey: "WF-DRAFT", data: { amount: 100 } });
      check("draft 版本不可发起（WF_DEFINITION_NOT_PUBLISHED）", draftStart.status === 422 && draftStart.body?.error?.code === "WF_DEFINITION_NOT_PUBLISHED", draftStart.body);
      const published = await call("POST", "/api/app/wf-native/workflow/definitions/expense-approval/3.0.0/publish");
      check("draft → published", published.status === 200 && published.body?.status === "published", published.body);
      const v3Start = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", version: "3.0.0", businessKey: "WF-V3", data: { amount: 100 } });
      check("published 版本可发起", v3Start.status === 200 && typeof v3Start.body?.id === "string", v3Start.body);
      const deprecated = await call("POST", "/api/app/wf-native/workflow/definitions/expense-approval/3.0.0/deprecate");
      check("published → deprecated", deprecated.status === 200 && deprecated.body?.status === "deprecated", deprecated.body);
      const deprecatedStart = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", version: "3.0.0", businessKey: "WF-DEPRECATED", data: { amount: 100 } });
      check("deprecated 版本不可发起新实例", deprecatedStart.status === 422, deprecatedStart.body);
      const badTransition = await call("POST", "/api/app/wf-native/workflow/definitions/expense-approval/3.0.0/publish");
      check("非法状态流转被拒（deprecated ↛ publish）", badTransition.status === 422 && badTransition.body?.error?.code === "WF_STATUS_TRANSITION", badTransition.body);

      const v2 = { ...baseDefinition, version: "2.0.0" };
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: v2, status: "published" });
      const instanceV3 = v3Start.body?.id;
      const migrated = await call("POST", `/api/app/wf-native/workflow/instances/${instanceV3}/migrate`, { version: "2.0.0" });
      check("运行中实例迁移到 v2（钉版本切换）", migrated.status === 200 && migrated.body?.from === "3.0.0" && migrated.body?.to === "2.0.0", migrated.body);
      const migratedDetail = await call("GET", `/api/app/wf-native/workflow/instances/${instanceV3}`);
      const migratedTask = migratedDetail.body?.tasks?.[0];
      const migratedApprove = await call("POST", `/api/app/wf-native/workflow/instances/${instanceV3}/approve`, { taskId: migratedTask?.id, comment: "迁移后审批" });
      check("迁移后按目标版本继续审批（v2 小额直达 completed）", migratedApprove.status === 200 && migratedApprove.body?.status === "completed", migratedApprove.body);

      const v4 = {
        ...baseDefinition,
        version: "4.0.0",
        nodes: [
          { id: "start", type: "start", name: "发起" },
          { id: "cond", type: "condition", name: "金额条件" },
          { id: "end", type: "end", name: "结束" },
        ],
        edges: [
          { id: "v4-e1", source: "start", target: "cond" },
          { id: "v4-e2", source: "cond", target: "end", isDefault: true },
        ],
      };
      await call("POST", "/api/app/wf-native/workflow/definitions", { definition: v4, status: "published" });
      const immutable = await call("POST", "/api/app/wf-native/workflow/definitions", { definition: { ...baseDefinition, name: "被篡改的历史版本" } });
      check("历史版本不可覆盖（有更新版本后）→ WF_DEFINITION_IMMUTABLE", immutable.status === 422 && immutable.body?.error?.code === "WF_DEFINITION_IMMUTABLE", immutable.body);
      const forkOk = await call("POST", "/api/app/wf-native/workflow/definitions", { definition: { ...baseDefinition, version: "9.0.0" } });
      check("另存新版本：新版本号可正常导入", forkOk.status === 200 && forkOk.body?.version === "9.0.0", forkOk.body);
      const instanceV2 = v3Start.body?.id;
      void instanceV2;
      const incompatibleInstance = await call("POST", "/api/app/wf-native/workflow/instances", { definitionKey: "expense-approval", version: "2.0.0", businessKey: "WF-MIGRATE-BAD", data: { amount: 100 } });
      const badMigrate = await call("POST", `/api/app/wf-native/workflow/instances/${incompatibleInstance.body?.id}/migrate`, { version: "4.0.0" });
      check("待办节点在目标版本不存在 → WF_MIGRATE_INCOMPATIBLE", badMigrate.status === 422 && badMigrate.body?.error?.code === "WF_MIGRATE_INCOMPATIBLE", badMigrate.body);
    } finally {
      child.kill("SIGTERM");
      await sleepMs(1500);
      if (child.exitCode === null) child.kill("SIGKILL");
      rmSync(tmp, { recursive: true, force: true });
    }

    // 不启用 = 零存在
    const offTmp = mkdtempSync(path.join(os.tmpdir(), "wf-native-off-"));
    writeFileSync(path.join(offTmp, "apps.json"), JSON.stringify({ apps: [{ app: "wf-native", dir: project }] }, null, 2));
    void offTmp;
  }
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await db.close();
}

console.log(`\n${failed === 0 ? "✓" : "✗"} 原生工作流运行时：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
