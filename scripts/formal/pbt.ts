/**
 * 性质测试套件（dsl-testing-and-formal.md §3.3 / F2）——「实现满足性质」的可执行形式。
 *
 *   node --no-warnings scripts/formal/pbt.ts
 *
 * P1 readPath∘writePath 往返 + writePath 不变异输入（不可变写是页面状态模型的根基）
 * P2 resolveValue 全性：随机值表达式要么求值、要么抛「已知类型」的错误（不允许任意异常逃逸）
 * P3 resolveLogic：确定性；sealed 字段在任何算子序列后保持 base 值；悬空 override 必报
 * P4 resolveTransition：至多一个转移且与声明一致；可用事件 ⊆ 声明事件
 * P5 命令执行器（随机参数）：失败零写入；同键二次调用结论稳定、库态不变；审计恰两条终态
 * P6 judge 确定性：同 env + 同 spec → 同结论（MBEL 纯函数语义锚点）
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";

const coreSrc = path.resolve(import.meta.dirname, "../../packages/core/src");
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
kernel.setWasmBytesLoader(() => readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const { readPath, writePath, resolveValue } = await import(`${coreSrc}/spec/expr.ts`);
const { evaluateJudge } = await import(`${coreSrc}/logic/evaluate.ts`);
const { resolveLogic } = await import(`${coreSrc}/logic/merge.ts`);
const machine = await import(`${coreSrc}/logic/machine.ts`);
const { MemoryCommandStore, MemoryUnitOfWork, createCommandExecutor, setIntegrationRunner } = await import(
  `${coreSrc}/logic/command.ts`
);
await (await import(`${coreSrc}/mbel/bridge.ts`)).ensureMbel();

let passed = 0;
let failed = 0;
const failures: string[] = [];

function property(name: string, run: () => Promise<void> | void): Promise<void> {
  return Promise.resolve()
    .then(run)
    .then(() => {
      passed += 1;
      console.log(`  ✓ ${name}`);
    })
    .catch((error: unknown) => {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${name}: ${message.split("\n")[0]?.slice(0, 200)}`);
      console.log(`  ✗ ${name}\n    ${message.split("\n").slice(0, 5).join("\n    ").slice(0, 700)}`);
    });
}

function expectEqual(actual: string, expected: string, label = "值"): void {
  if (actual !== expected) {
    throw new Error(`${label}不一致：期望 ${expected.slice(0, 120)}，实际 ${actual.slice(0, 120)}`);
  }
}

const canon = (value: unknown): string => JSON.stringify(value) ?? "undefined";

// ---------------------------------------------------------------- 生成器

const jsonScalar = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ max: 1000 }),
  fc.double({ maxExcluded: 1000 }),
  fc.string({ maxLength: 8 }),
);
const jsonObject = fc.dictionary(fc.string({ minLength: 1, maxLength: 5 }), jsonScalar, { maxKeys: 3 });
const stateTree = fc.dictionary(fc.constantFrom("a", "b", "c", "total", "n", "rows"), jsonScalar, { maxKeys: 4 });

/** 页面层值表达式（浅层；覆盖管道全算子 + $expr 小集） */
const valueExpr = fc.oneof(
  jsonScalar,
  fc.record({ $state: fc.constant("/a") }),
  fc.record({ $state: fc.constant("/missing-path"), $default: jsonScalar }),
  fc.record({ $template: fc.constant("共 ${/total} 条") }),
  fc.record({
    $cond: fc.constantFrom(true, false, "x"),
    $then: jsonScalar,
    $else: jsonScalar,
  }),
  fc.record({
    $computed: fc.constantFrom("count", "upper", "join", "pick"),
    args: fc.record({ value: fc.oneof(fc.constant([1, 2]), jsonScalar), separator: fc.constant("-") }, { requiredKeys: [] }),
  }),
  fc.record({
    $expr: fc.constantFrom("a > b", "a + b", "a == b ? 1 : 0", "-a", "len(c)"),
    env: fc.record({ a: fc.constant(1), b: fc.constant(0), c: fc.constant([1, 2]) }),
  }),
);

const KNOWN_ERROR_PATTERNS = [
  "未知的表达式算子",
  "不支持修饰键",
  "一个值表达式只能有一个算子",
  "必须携带显式 env",
  "必须是非空的 MBEL",
];

function isKnownError(error: unknown): boolean {
  if (error && typeof error === "object" && typeof (error as { code?: string }).code === "string") {
    return (error as { code?: string }).code!.startsWith("EXPR_");
  }
  const message = error instanceof Error ? error.message : String(error);
  return KNOWN_ERROR_PATTERNS.some((pattern) => message.includes(pattern));
}

// ---------------------------------------------------------------- P1

await property("P1 readPath∘writePath 往返 + writePath 不变异输入", () => {
  const tree = fc.record({ a: fc.oneof(jsonScalar, jsonObject), b: jsonObject }, { requiredKeys: ["a"] });
  fc.assert(
    fc.property(tree, jsonScalar, (root, value) => {
      const before = canon(root);
      const written = writePath(root as Record<string, unknown>, "/a", value);
      expectEqual(canon(readPath(written, "/a")), canon(value), "readPath 应读回写入值");
      expectEqual(canon(root), before, "writePath 不得变异输入（页面状态不可变写）");
    }),
    { numRuns: 1000 },
  );
});

await property("P1b writePath 深路径（两层）往返 + 不变异", () => {
  fc.assert(
    fc.property(jsonObject, jsonScalar, (inner, value) => {
      const root: Record<string, unknown> = { deep: structuredClone(inner) };
      const before = canon(root);
      const written = writePath(root, "/deep/x", value);
      expectEqual(canon(readPath(written, "/deep/x")), canon(value));
      expectEqual(canon(root), before);
    }),
    { numRuns: 1000 },
  );
});

// ---------------------------------------------------------------- P2

await property("P2 resolveValue 全性：要么求值、要么抛已知类型的错误", () => {
  fc.assert(
    fc.property(valueExpr, stateTree, (expr, state) => {
      const ctx = { get: (path: string) => readPath(state, path) };
      try {
        resolveValue(expr, ctx);
      } catch (error) {
        if (!isKnownError(error)) {
          throw new Error(`未知类型错误：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }),
    { numRuns: 1000 },
  );
});

// ---------------------------------------------------------------- P3

const baseRules = [
  { id: "r1", kind: "judge", note: "base-note-1", inputs: ["row", "params"], rules: [{ when: "row.v > params.t", then: "over" }], default: "ok" },
  { id: "r2", kind: "compute", note: "base-note-2", inputs: ["row"], expr: "row.v * 2" },
];

type OverrideEntry = { layer: string; kind: string; op: string; spec: Record<string, unknown> };

const overrideEntry: fc.Arbitrary<OverrideEntry> = fc.oneof(
  fc.constant({ layer: "project", kind: "rule", op: "merge", spec: { id: "r1", resource: "t1" } }),
  fc.constant({ layer: "project", kind: "rule", op: "replace", spec: { id: "r1", kind: "compute", note: "x", inputs: ["row"], expr: "row.v" } }),
  fc.constant({ layer: "project", kind: "rule", op: "extend", spec: { id: "r1", rules: { after: [{ when: "row.v > 999", then: "edge" }] } } }),
  fc.constant({ layer: "project", kind: "rule", op: "disable", spec: { id: "r2" } }),
  fc.constant({ layer: "project", kind: "rule", op: "merge", spec: { id: "ghost", note: "x" } }),
);

await property("P3 resolveLogic：确定性 + sealed 保持 + 悬空 override 必报", () => {
  fc.assert(
    fc.property(fc.array(overrideEntry, { maxLength: 4 }), (overrides) => {
      const base = { rules: structuredClone(baseRules), machines: [], commands: [], integrations: [] };
      const first = resolveLogic(base as never, overrides as never[]);
      const second = resolveLogic(base as never, overrides as never[]);
      expectEqual(canon(first.bundle), canon(second.bundle), "resolveLogic 必须确定性");
      expectEqual(canon(first.disabled), canon(second.disabled), "disabled 集合必须一致");
      for (const rule of first.bundle.rules as Array<{ id: string; note?: string }>) {
        const baseRule = baseRules.find((item) => item.id === rule.id);
        // note 是 sealed 字段：除非显式 override 成 "x"（replace 用例），否则必须保持 base 值
        if (baseRule && rule.note !== "x") {
          expectEqual(String(rule.note), baseRule.note, `sealed 字段 note 被覆盖：${rule.id}`);
        }
      }
      const hasGhost = overrides.some((entry) => entry.spec.id === "ghost");
      if (hasGhost && !first.mismatches.some((item: { code: string }) => item.code === "OVERRIDE_TARGET_MISSING")) {
        throw new Error("指向不存在 id 的 override 未报告 OVERRIDE_TARGET_MISSING");
      }
    }),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------- P4

const STATES = ["draft", "pending", "done"] as const;
const EVENTS = ["submit", "approve", "reject", "void"] as const;

let seed = 42;
function fastRandomInt(max: number): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor((seed / 2147483648) * max);
}

const machineArb: fc.Arbitrary<Record<string, unknown>> = fc
  .tuple(fc.array(fc.constantFrom(...EVENTS), { minLength: 1, maxLength: 4 }), fc.integer({ min: 0, max: 999 }))
  .map(([events, salt]) => {
    const pick = (): string => {
      seed = (seed + salt) % 2147483647;
      return STATES[fastRandomInt(STATES.length)]!;
    };
    return {
      id: "m",
      resource: "t",
      stateField: "status",
      states: [...STATES],
      initial: "draft",
      transitions: events.map((event) => ({ from: [pick()], event, to: pick() })),
    };
  });

await property("P4 resolveTransition：结果与声明一致；可用事件 ⊆ 声明事件", () => {
  fc.assert(
    fc.property(machineArb, fc.constantFrom(...STATES), fc.constantFrom(...EVENTS), (spec, from, event) => {
      try {
        const resolved = machine.resolveTransition(spec as never, from, event, {}) as {
          to: string;
          transition: { from: string[]; event: string };
        };
        if (!spec.states.includes(resolved.to)) throw new Error(`转移目标不是已声明状态：${resolved.to}`);
        if (!resolved.transition.from.includes(from) || resolved.transition.event !== event) {
          throw new Error("resolveTransition 返回了不匹配的转移");
        }
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("不允许从")) throw error;
      }
      const available = (machine.availableTransitions(spec as never, from, {}) as Array<{ event: string }>).map(
        (transition) => transition.event,
      );
      const declared = machine.transitionEvents(spec as never, from) as string[];
      for (const name of available) {
        if (!declared.includes(name)) throw new Error(`availableTransitions 事件越界：${name}`);
      }
    }),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------- P5

const commandTemplate = {
  id: "pbt.create",
  permission: "biz.pbt",
  idempotentBy: ["k"],
  slots: {
    enrich: [{ call: "stub.src", with: { k: "$input.k" }, into: "src" }],
    compute: [{ into: "derived.amount", expr: "input.qty * src.unit" }],
    validate: [{ rule: "pbt.over", into: "decision" }],
  },
  persist: [
    { kind: "insert", resource: "t", values: { k: "$input.k", qty: "$input.qty", amount: "$derived.amount", status: "$decision" } },
  ],
};
const ruleTemplate = {
  id: "pbt.over",
  kind: "judge",
  inputs: ["input", "src", "params"],
  rules: [{ when: "input.qty > params.cap", then: { allow: false, reason: "over" } }],
  default: "auto",
};

await property("P5 命令执行器（随机参数）：失败零写入 / 同键二次调用稳定 / 审计恰两终态", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 20 }), async (qty, cap) => {
      setIntegrationRunner(async () => ({ ok: true, status: "ok" as const, response: { unit: 7 } }));
      const store = new MemoryCommandStore({});
      let terminal = 0;
      const executor = createCommandExecutor({
        commands: [structuredClone(commandTemplate) as never],
        rules: [structuredClone(ruleTemplate) as never],
        integrations: [{ id: "stub.src", kind: "http", method: "GET", endpoint: "https://stub.example/x", effect: "read" } as never],
        store,
        uowFactory: () => new MemoryUnitOfWork(store),
        now: () => 1_700_000_000_000,
        audit: (entry: { status: string }) => {
          if (["ok", "rejected", "failed", "replay"].includes(entry.status)) terminal += 1;
        },
      });
      const input = { k: "same-key", qty };
      const rowsInStore = (): number => (store as unknown as { tables: Map<string, Map<string, unknown>> }).tables.get("t")?.size ?? 0;

      const first = await executor.invoke("pbt.create", input, { params: { cap } });
      const rowsAfterFirst = rowsInStore();
      if (first.ok && rowsAfterFirst !== 1) throw new Error(`成功执行后应有恰好一行，实际 ${rowsAfterFirst}`);
      if (!first.ok && rowsAfterFirst !== 0) throw new Error(`失败执行后不应有写入，实际 ${rowsAfterFirst} 行`);

      const second = await executor.invoke("pbt.create", input, { params: { cap } });
      if (second.ok !== first.ok) throw new Error("同键第二次调用结论翻转");
      if (rowsInStore() !== rowsAfterFirst) throw new Error("第二次调用改变了库态");
      if (terminal !== 2) throw new Error(`两次调用应有恰两条终态审计，实际 ${terminal}`);
    }),
    { numRuns: 120 },
  );
  setIntegrationRunner(null);
});

// ---------------------------------------------------------------- P6

const judgeRule = {
  id: "pbt.judge",
  kind: "judge",
  inputs: ["row", "params"],
  rules: [
    { when: "row.v > params.t", then: "over" },
    { when: "row.v == params.t", then: "edge" },
  ],
  default: "ok",
};

await property("P6 judge 确定性：同 env + 同 spec → 同结论", () => {
  fc.assert(
    fc.property(fc.integer({ min: -50, max: 50 }), fc.integer({ min: 0, max: 20 }), (v, t) => {
      const env = { row: { v }, params: { t } };
      const first = evaluateJudge(judgeRule as never, env);
      const second = evaluateJudge(judgeRule as never, env);
      expectEqual(canon(first), canon(second), "judge 两次求值必须一致");
      const expected = v > t ? "over" : v === t ? "edge" : "ok";
      expectEqual(String(first.conclusion), expected, "judge 语义锚点");
    }),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------- P7 乐观锁 CAS

const casCommandUpdate = {
  id: "pbt.cas",
  permission: "biz.pbt.cas",
  idempotentBy: ["reqId"],
  slots: {},
  persist: [
    { kind: "update", resource: "t", id: "$input.targetId", values: { qty: "$input.qty" }, ifVersion: "$input.expectedVersion" },
  ],
};

await property("P7 乐观锁 CAS（随机并发）：同快照双更新恰一次成功一次 VERSION_CONFLICT", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 9 }), async (seedVersion) => {
      const store = new MemoryCommandStore({ t: [{ id: "row", qty: 0 }] });
      // 预置到 seedVersion（连续成功更新）
      const warm = createCommandExecutor({
        commands: [structuredClone(casCommandUpdate) as never],
        rules: [],
        integrations: [],
        store,
        uowFactory: () => new MemoryUnitOfWork(store),
        now: () => 1_700_000_000_000,
        audit: () => {},
      });
      for (let index = 1; index < seedVersion; index += 1) {
        await warm.invoke("pbt.cas", { reqId: `warm-${index}`, targetId: "row", qty: index, expectedVersion: index }, { params: {} });
      }
      const executor = createCommandExecutor({
        commands: [structuredClone(casCommandUpdate) as never],
        rules: [],
        integrations: [],
        store,
        uowFactory: () => new MemoryUnitOfWork(store),
        now: () => 1_700_000_000_000,
        audit: () => {},
      });
      // 双并发、同一快照 expectedVersion=seedVersion
      const [first, second] = await Promise.all([
        executor.invoke("pbt.cas", { reqId: "race-a", targetId: "row", qty: 100, expectedVersion: seedVersion }, { params: {} }),
        executor.invoke("pbt.cas", { reqId: "race-b", targetId: "row", qty: 200, expectedVersion: seedVersion }, { params: {} }),
      ]);
      const outcomes = [first, second];
      const oks = outcomes.filter((item) => item.ok);
      const conflicts = outcomes.filter((item) => !item.ok && item.error?.code === "VERSION_CONFLICT");
      if (oks.length !== 1) throw new Error(`同快照双更新应恰一次成功，实际 ${oks.length}`);
      if (conflicts.length !== 1) throw new Error(`另一个必须 VERSION_CONFLICT，实际 ${JSON.stringify(outcomes.map((item) => item.error?.code))}`);
      const versionNow = (store as unknown as { versionOf: (r: string, i: string) => number }).versionOf("t", "row");
      if (versionNow !== seedVersion + 1) throw new Error(`版本应恰前进 1（${seedVersion}→${seedVersion + 1}），实际 ${versionNow}`);
    }),
    { numRuns: 60 },
  );
});

// ---------------------------------------------------------------- 汇总

console.log(`\n性质测试：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((item) => `  - ${item}`).join("\n"));
  process.exitCode = 1;
}
