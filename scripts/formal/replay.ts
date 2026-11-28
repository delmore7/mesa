/**
 * 模型 → 实现回放（dsl-testing-and-formal.md §3.4 / F3）。
 *
 *   node --no-warnings scripts/formal/replay.ts
 *
 * 两种回放，把「模型被证明」连到「代码与模型一致」：
 *   1. 顺序轨迹：抽象轨迹（模型词汇表的状态投影）→ 真实执行器逐步执行 → 比对每步后的投影
 *      （store 行数、审计状态序列、外部调用数）。
 *   2. 并发断言：模型场景 1 预言「双并发同键 → 恰一行 + {ok, replay}」。真实执行器用
 *      Promise.all 真并发跑——这条断言在执行器补并发守卫之前是**红**的（洞真实存在过）。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const coreSrc = path.resolve(import.meta.dirname, "../../packages/core/src");
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
kernel.setWasmBytesLoader(() => readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const { MemoryCommandStore, MemoryUnitOfWork, createCommandExecutor, setIntegrationRunner } = await import(
  `${coreSrc}/logic/command.ts`
);
await (await import(`${coreSrc}/mbel/bridge.ts`)).ensureMbel();

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 220)}`}`);
  }
}

// 与模型/性质测试同一命令形态（小常数版 measurement）
const command = {
  id: "replay.create",
  permission: "biz.replay",
  idempotentBy: ["k"],
  slots: {
    enrich: [{ call: "stub.price", with: { k: "$input.k" }, into: "src" }],
    compute: [{ into: "derived.amount", expr: "input.qty * src.unit" }],
    validate: [{ rule: "replay.over", into: "decision" }],
  },
  persist: [
    { kind: "insert", resource: "t", values: { k: "$input.k", qty: "$input.qty", amount: "$derived.amount", status: "$decision" } },
  ],
};
const rule = {
  id: "replay.over",
  kind: "judge",
  inputs: ["input", "params"],
  rules: [{ when: "input.qty > params.cap", then: { allow: false, reason: "over" } }],
  default: "auto",
};
const integration = [{ id: "stub.price", kind: "http", method: "GET", endpoint: "https://stub.example/x", effect: "read" }];

interface AbstractStep {
  invoke: { k: string; qty: number };
  /** 模型词汇表的期望投影（本步之后） */
  expect: { storeRows: number; terminal: string; calls: number };
}

interface AbstractTrace {
  name: string;
  cap: number;
  steps: AbstractStep[];
}

/** 手工轨迹 = TLC 可产出轨迹的具体化形态（TLC 可用时由 dump 转换，机制相同） */
const TRACES: AbstractTrace[] = [
  {
    name: "轨迹 A · 成功路径（enrich→compute→validate→persist→commit→afterCommit）",
    cap: 100,
    steps: [{ invoke: { k: "k1", qty: 6 }, expect: { storeRows: 1, terminal: "ok", calls: 2 } }],
  },
  {
    name: "轨迹 B · 校验拒绝（DECISION_REJECTED，零可见写入）",
    cap: 5,
    steps: [{ invoke: { k: "k2", qty: 6 }, expect: { storeRows: 0, terminal: "rejected", calls: 1 } }],
  },
  {
    name: "轨迹 C · 成功后同键重试（幂等重放，零新调用）",
    cap: 100,
    steps: [
      { invoke: { k: "k3", qty: 2 }, expect: { storeRows: 1, terminal: "ok", calls: 2 } },
      { invoke: { k: "k3", qty: 2 }, expect: { storeRows: 1, terminal: "replay", calls: 2 } },
    ],
  },
  {
    name: "轨迹 D · 拒绝后换键成功（失败不占幂等键，可重试）",
    cap: 5,
    steps: [
      { invoke: { k: "k4", qty: 9 }, expect: { storeRows: 0, terminal: "rejected", calls: 1 } },
      { invoke: { k: "k4", qty: 3 }, expect: { storeRows: 1, terminal: "ok", calls: 3 } },
    ],
  },
];

function buildExecutor(cap: number) {
  setIntegrationRunner(async () => ({ ok: true, status: "ok" as const, response: { unit: 1 } }));
  const store = new MemoryCommandStore({});
  const terminals: string[] = [];
  let calls = 0;
  const executor = createCommandExecutor({
    commands: [structuredClone(command) as never],
    rules: [structuredClone(rule) as never],
    integrations: structuredClone(integration) as never[],
    store,
    uowFactory: () => new MemoryUnitOfWork(store),
    now: () => 1_700_000_000_000,
    audit: (entry: { status: string }) => {
      if (["ok", "rejected", "failed", "replay"].includes(entry.status)) terminals.push(entry.status);
    },
  });
  const rowsInStore = (): number => (store as unknown as { tables: Map<string, Map<string, unknown>> }).tables.get("t")?.size ?? 0;
  const callCounter = { inc: () => { calls += 1; } };
  return { executor, rowsInStore, terminals, calls: () => calls, callCounter };
}

console.log("模型 → 实现回放\n");

for (const trace of TRACES) {
  const harness = buildExecutor(trace.cap);
  let ok = true;
  const details: string[] = [];
  for (const [index, step] of trace.steps.entries()) {
    const callsBefore = harness.calls();
    const result = await harness.executor.invoke("replay.create", step.invoke, { params: { cap: trace.cap } });
    const terminal = harness.terminals.at(-1) ?? "(无)";
    const rows = harness.rowsInStore();
    const deltaCalls = harness.calls() - callsBefore;
    const stepOk = rows === step.expect.storeRows && terminal === step.expect.terminal;
    if (!stepOk) details.push(`steps[${index}] 行数 ${rows}≠${step.expect.storeRows} 或终态 ${terminal}≠${step.expect.terminal}`);
    if (trace.name.includes("重放")) {
      // 重放步必须零新调用
      if (terminal === "replay" && deltaCalls !== 0) details.push(`steps[${index}] 重放不应发起新调用（${deltaCalls}）`);
    }
    ok = ok && stepOk;
    void result;
  }
  check(`轨迹回放：${trace.name}`, ok, details.join("；"));
}
setIntegrationRunner(null);

// 并发断言（模型场景 1 的实现侧预言）
// ---------------------------------------------------------------- CAS 轨迹（模型场景 5/6 的实现侧回放）

const casCommand = {
  id: "replay.cas",
  permission: "biz.replay.cas",
  idempotentBy: ["reqId"],
  slots: {},
  persist: [
    { kind: "update", resource: "t", id: "$input.targetId", values: { qty: "$input.qty" }, ifVersion: "$input.expectedVersion" },
  ],
};

function buildCasExecutor() {
  setIntegrationRunner(async () => ({ ok: true, status: "ok" as const, response: null }));
  const store = new MemoryCommandStore({ t: [{ id: "row", qty: 0 }] });
  const terminals: string[] = [];
  const executor = createCommandExecutor({
    commands: [structuredClone(casCommand) as never],
    rules: [],
    integrations: [],
    store,
    uowFactory: () => new MemoryUnitOfWork(store),
    now: () => 1_700_000_000_000,
    audit: (entry: { status: string }) => terminals.push(entry.status),
  });
  const versionOf = (id: string): number =>
    (store as unknown as { versionOf: (r: string, i: string) => number }).versionOf("t", id);
  const qtyOf = (id: string): unknown =>
    (store as unknown as { tables: Map<string, Map<string, Record<string, unknown>>> }).tables.get("t")?.get(id)?.qty;
  return { executor, terminals, versionOf, qtyOf };
}

console.log("\nCAS 轨迹回放（模型场景 5/6 → 实现）");
{
  // 轨迹 E：CAS 成功（版本 1→2）
  const harness = buildCasExecutor();
  const okRun = await harness.executor.invoke("replay.cas", { reqId: "e1", targetId: "row", qty: 5, expectedVersion: 1 }, { params: {} });
  check("轨迹 E：CAS 成功（版本 1→2、audit ok）", okRun.ok === true && harness.versionOf("row") === 2 && harness.terminals.at(-1) === "ok", harness.versionOf("row"));

  // 轨迹 F：stale → VERSION_CONFLICT（零写入、audit failed）
  const stale = await harness.executor.invoke("replay.cas", { reqId: "e2", targetId: "row", qty: 99, expectedVersion: 1 }, { params: {} });
  check("轨迹 F：stale → VERSION_CONFLICT、零写入", stale.ok === false && stale.error?.code === "VERSION_CONFLICT" && harness.versionOf("row") === 2 && harness.qtyOf("row") === 5, stale.error);
  check("轨迹 F：审计 failed（事务回滚但失败可见）", harness.terminals.at(-1) === "failed", harness.terminals);
  setIntegrationRunner(null);
}

console.log("\n并发断言（模型场景 1 → 实现）");
{
  const harness = buildExecutor(100);
  // 真并发：两个同键 invoke 同时启动，让事件循环真实交错
  const [first, second] = await Promise.all([
    harness.executor.invoke("replay.create", { k: "race", qty: 4 }, { params: { cap: 100 } }),
    harness.executor.invoke("replay.create", { k: "race", qty: 4 }, { params: { cap: 100 } }),
  ]);
  check("双并发同键：恰一行落库（并发守卫生效）", harness.rowsInStore() === 1, harness.rowsInStore());
  check("双并发同键：两条都成功返回首次结果", first.ok === true && second.ok === true, [first.ok, second.ok]);
  const pair = harness.terminals.slice().sort().join("/");
  check(`审计恰为 {ok, replay}（实际 ${pair}）`, pair === "ok/replay", harness.terminals);
}

console.log(`\n回放：${passed} 项通过、${failed} 项失败`);
if (failed > 0) process.exitCode = 1;
