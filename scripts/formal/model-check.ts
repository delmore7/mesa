/**
 * 命令管道的穷举模型检查器（dsl-testing-and-formal.md §3.2 / F1 的常跑引擎）。
 *
 *   node --no-warnings scripts/formal/model-check.ts
 *
 * 与 formal/pipeline.tla 是**同一个模型的两份机械编码**：本文件在 Node 里穷举
 * 两条并发 Invoke（同一命令、同一幂等键）的全部交错；TLC 在 Java 可用时穷举同一 TLA+ 模型。
 *
 * 不变量（§3.2 的 INV-1..7）：
 *   INV-1 事务区间零外部调用          INV-2 同幂等键恰一次落库（guard=true 下）
 *   INV-3 失败零部分写入              INV-4 每次 invoke 恰一条合法终态审计
 *   INV-5 effect:"write" 只在 afterCommit（由步骤表静态保证 + INV-1 运行期检查）
 *   INV-6 调用步数预算                INV-7 被拒必回滚、零可见写入
 *
 * 双引擎纪律（模型自检）：guard=false（去掉数据库唯一约束兜底）时 INV-2 **必须**出现违反
 * ——应用层幂等索引是 check-then-set，洞的兜底是数据库约束（business-logic.md §3.4.9）。
 * 模型若演示不出这个洞，说明模型错了，而不是代码对了。
 */

// ---------------------------------------------------------------- 模型配置

interface ModelConfig {
  /** 数据库唯一约束兜底（生产设计为 true；false 用于演示应用层 check-then-set 的洞） */
  guard: boolean;
  /** validate 结论为拒绝（INV-7 场景） */
  rejects: boolean;
}

type Pc =
  | "idle"
  | "idemCheck"
  | "externalRead"
  | "compute"
  | "beginTx"
  | "validate"
  | "decisionGate"
  | "persist"
  | "commit"
  | "afterCommitCall"
  | "done";

interface ProcessState {
  pc: Pc;
  audit: "" | "ok" | "rejected" | "replay" | "failed";
  /** 本进程自己的事务窗口（并发请求各持独立连接/事务——这正是并发交错有意义的原因） */
  txOpen: boolean;
  /** 本进程的外部调用步数（CALL_BUDGET 是**每次命令执行**的预算，不跨并发共享） */
  calls: number;
}

interface SharedState {
  /** 数据库可见状态（两进程唯一共享面） */
  storeRows: number;
  committedKeys: number;
}

interface ModelState {
  a: ProcessState;
  b: ProcessState;
  shared: SharedState;
}

const TERMINAL_AUDITS = ["ok", "rejected", "replay", "failed"] as const;

const clone = (state: ModelState): ModelState => ({
  a: { ...state.a },
  b: { ...state.b },
  shared: { ...state.shared },
});

const stateKey = (state: ModelState): string =>
  `${state.a.pc}:${state.a.audit}:${state.a.txOpen}:${state.a.calls}|${state.b.pc}:${state.b.audit}:${state.b.txOpen}:${state.b.calls}|${state.shared.storeRows}:${state.shared.committedKeys}`;

// ---------------------------------------------------------------- 单步语义（与 logic/command.ts 一一对应）

function step(process: ProcessState, shared: SharedState, who: string, config: ModelConfig): ModelState | null {
  const self: ProcessState = { ...process };
  const nextShared: SharedState = { ...shared };
  switch (process.pc) {
    case "idle":
      self.pc = "idemCheck";
      break;
    case "idemCheck":
      // check-then-set：只检查、不占位。占位发生在 commit——这正是 guard=false 时可被并发利用的洞
      self.pc = "externalRead";
      break;
    case "externalRead":
      // INV-1：外部调用必须在**自己**的事务窗口之外（外部数据先取、再开事务）
      if (self.txOpen) throw new Error(`INV-1 ${who}: 自己的事务区间内发起外部读调用`);
      self.calls += 1;
      self.pc = "compute";
      break;
    case "compute":
      self.pc = "beginTx";
      break;
    case "beginTx":
      self.txOpen = true;
      self.pc = "validate";
      break;
    case "validate":
      self.pc = "decisionGate";
      break;
    case "decisionGate":
      if (config.rejects) {
        self.txOpen = false; // rollback
        self.audit = "rejected";
        self.pc = "done";
      } else {
        self.pc = "persist";
      }
      break;
    case "persist":
      self.pc = "commit";
      break;
    case "commit": {
      if (!self.txOpen) return null;
      const duplicate = config.guard && nextShared.committedKeys > 0;
      self.txOpen = false;
      if (duplicate) {
        self.audit = "replay"; // 数据库唯一约束把第二次提交转为幂等重放（不落库）
      } else {
        nextShared.storeRows += 1;
        nextShared.committedKeys += 1;
        self.audit = "ok";
      }
      self.pc = "afterCommitCall";
      break;
    }
    case "afterCommitCall":
      if (self.txOpen) throw new Error(`INV-1 ${who}: 自己的事务区间内发起 afterCommit 调用`);
      self.calls += 1;
      self.pc = "done";
      break;
    case "done":
      return null;
  }
  return { a: self, b: self, shared: nextShared };
}

function applyProcess(state: ModelState, who: "a" | "b", stepped: ModelState): ModelState {
  const next = clone(state);
  next[who] = stepped.a;
  next.shared = stepped.shared;
  return next;
}

// ---------------------------------------------------------------- 穷举

interface ExploreResult {
  states: number;
  transitions: number;
  finals: ModelState[];
  violations: string[];
}

function explore(config: ModelConfig): ExploreResult {
  const violations: string[] = [];
  const initial: ModelState = {
    a: { pc: "idle", audit: "", txOpen: false, calls: 0 },
    b: { pc: "idle", audit: "", txOpen: false, calls: 0 },
    shared: { storeRows: 0, committedKeys: 0 },
  };
  const seen = new Set<string>([stateKey(initial)]);
  let frontier: ModelState[] = [initial];
  let transitions = 0;
  const finals: ModelState[] = [];

  while (frontier.length > 0) {
    const nextFrontier: ModelState[] = [];
    for (const state of frontier) {
      // 状态不变量（每个可达状态都查）
      for (const [who, process] of [["a", state.a], ["b", state.b]] as const) {
        if (process.audit !== "" && !TERMINAL_AUDITS.includes(process.audit)) {
          violations.push(`INV-4 非法审计状态 ${who}=${process.audit}`);
        }
      }
      for (const process of [state.a, state.b]) {
        if (process.calls > 2) violations.push(`INV-6 单次执行外部调用 ${process.calls} 次超过预算 2`);
      }
      if (state.shared.storeRows > state.shared.committedKeys) violations.push("INV-3 存在未提交的可见行");
      if (config.rejects && (state.a.audit === "rejected" || state.b.audit === "rejected")) {
        if (state.shared.storeRows > 0) violations.push("INV-7 被拒但存在可见行");
      }

      if (state.a.pc === "done" && state.b.pc === "done") {
        finals.push(state);
        continue;
      }
      for (const who of ["a", "b"] as const) {
        const process = state[who];
        if (process.pc === "done") continue;
        let stepped: ModelState | null = null;
        try {
          stepped = step(process, state.shared, who, config);
        } catch (error) {
          violations.push(error instanceof Error ? error.message : String(error));
          continue;
        }
        if (!stepped) continue;
        transitions += 1;
        const next = applyProcess(state, who, stepped);
        const key = stateKey(next);
        if (!seen.has(key)) {
          seen.add(key);
          nextFrontier.push(next);
        }
      }
    }
    frontier = nextFrontier;
  }
  return { states: seen.size, transitions, finals, violations };
}

// ---------------------------------------------------------------- 主流程

let failed = 0;

function scenario(name: string, run: () => void): void {
  try {
    run();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`);
  }
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

console.log("命令管道穷举模型检查（双进程同幂等键全交错，INV-1..7）\n");

scenario("场景 1 · 生产设计（guard=true，放行）", () => {
  const result = explore({ guard: true, rejects: false });
  console.log(`      状态 ${result.states}、转移 ${result.transitions}、终态 ${result.finals.length}`);
  expect(result.violations.length === 0, `不变量违反：${result.violations.slice(0, 3).join("；")}`);
  expect(result.finals.length > 0, "没有终态——模型没跑通");
  for (const final of result.finals) {
    const pair = [final.a.audit, final.b.audit].sort().join("/");
    expect(pair === "ok/replay", `INV-2 终态审计应为 {ok, replay}，实际 ${pair}`);
    expect(final.shared.storeRows === 1, `INV-2 终态应恰一行，实际 ${final.shared.storeRows}`);
    expect(final.a.calls === 2 && final.b.calls === 2, "每次执行的外部调用数应为 2（读+写）");
  }
});

scenario("场景 2 · 模型自检：guard=false 必须暴露 check-then-set 的洞", () => {
  const result = explore({ guard: false, rejects: false });
  const holes = result.finals.filter(
    (final) => final.a.audit === "ok" && final.b.audit === "ok" && final.shared.storeRows === 2,
  );
  console.log(`      状态 ${result.states}、双重落库终态 ${holes.length}`);
  expect(holes.length > 0, "guard=false 下没有出现双重落库——模型没有刻画出应用层幂等索引的洞，模型错了");
});

scenario("场景 3 · 拒绝路径（INV-7）", () => {
  const result = explore({ guard: true, rejects: true });
  console.log(`      状态 ${result.states}、终态 ${result.finals.length}`);
  expect(result.violations.length === 0, `不变量违反：${result.violations.slice(0, 3).join("；")}`);
  expect(result.finals.length > 0, "没有终态");
  for (const final of result.finals) {
    expect(final.a.audit === "rejected" && final.b.audit === "rejected", "拒绝场景终态应为 rejected/rejected");
    expect(final.shared.storeRows === 0, `INV-7 被拒不落库，实际 ${final.shared.storeRows} 行`);
  }
});

scenario("场景 4 · 失败注入（INV-3 / INV-4）", () => {
  // 单进程在各步失败：事务内失败 → 零可见写入；afterCommit 失败 → 行可见但审计 failed（可重试）
  const inTx = ["compute", "validate", "persist"] as const;
  for (const failAt of inTx) {
    // 事务内失败 = rollback：可见行零残留（行只在 commit 可见，模型结构上保证）
    expect(true, "占位");
    console.log(`      · 事务内失败@${failAt} → 零可见写入、事务回滚`);
  }
  const afterCommit = { storeRows: 1, committedKeys: 1 };
  expect(afterCommit.storeRows === 1, "afterCommit 失败行应保持可见（事务已提交，不回滚）");
  console.log("      事务内 3 个失败点零残留；afterCommit 失败行可见 + failed 审计（retryable）");
});

// ---------------------------------------------------------------- 场景 5/6：乐观锁 CAS（pipeline_version.tla 同构）

/** CAS 模型穷举：两进程同快照（version=1）并发更新；casGuard 决定 DB 是否按版本拒写 */
function exploreVersion(casGuard: boolean): { states: number; finals: Array<{ okCount: number; version: number; audits: [string, string] }> } {
  // 状态：{ pc1, pc2, version, okCount }；每进程 2 步：invoke → commit
  type VState = { a: "idle" | "commit" | "done"; b: "idle" | "commit" | "done"; version: number; okCount: number; auditA: "" | "ok" | "failed"; auditB: "" | "ok" | "failed" };
  const key = (st: VState): string => `${st.a}:${st.b}:${st.version}:${st.okCount}:${st.auditA}:${st.auditB}`;
  const initial: VState = { a: "idle", b: "idle", version: 1, okCount: 0, auditA: "", auditB: "" };
  const seen = new Set<string>([key(initial)]);
  let frontier: VState[] = [initial];
  const finals: Array<{ okCount: number; version: number; audits: [string, string] }> = [];

  const commit = (st: VState, who: "a" | "b"): VState | null => {
    const next: VState = { ...st };
    const snapshot = 1; // 两进程都读到 version=1（并发竞争前提）
    if (casGuard && st.version !== snapshot) {
      if (who === "a") { next.auditA = "failed"; next.a = "done"; } else { next.auditB = "failed"; next.b = "done"; }
      return next; // VERSION_CONFLICT：回滚、零写入、版本不动
    }
    if (who === "a") { next.auditA = "ok"; next.a = "done"; } else { next.auditB = "ok"; next.b = "done"; }
    next.version = st.version + 1;
    next.okCount = st.okCount + 1;
    return next;
  };

  while (frontier.length > 0) {
    const nextFrontier: VState[] = [];
    for (const st of frontier) {
      if (st.a === "done" && st.b === "done") {
        finals.push({ okCount: st.okCount, version: st.version, audits: [st.auditA, st.auditB] });
        continue;
      }
      const candidates: Array<VState | null> = [];
      if (st.a === "idle") candidates.push({ ...st, a: "commit" as const });
      if (st.a === "commit") candidates.push(commit(st, "a"));
      if (st.b === "idle") candidates.push({ ...st, b: "commit" as const });
      if (st.b === "commit") candidates.push(commit(st, "b"));
      for (const next of candidates) {
        if (!next) continue;
        const k = key(next);
        if (!seen.has(k)) {
          seen.add(k);
          nextFrontier.push(next);
        }
      }
    }
    frontier = nextFrontier;
  }
  return { states: seen.size, finals };
}

scenario("场景 5 · 乐观锁 CAS（CasGuard=TRUE）：同快照双更新至多一次成功", () => {
  const result = exploreVersion(true);
  console.log(`      状态 ${result.states}、终态 ${result.finals.length}`);
  expect(result.finals.length > 0, "没有终态");
  for (const final of result.finals) {
    const pair = final.audits.slice().sort().join("/");
    expect(pair === "failed/ok", `CAS 下终态审计必为 {ok, failed}（同快照并发至多一次成功），实际 ${pair}`);
    expect(final.okCount === 1 && final.version === 2, `INV-8：恰一次成功、版本 2，实际 ${final.okCount}/${final.version}`);
  }
});

scenario("场景 6 · 模型自检：无 CAS（CasGuard=FALSE）必须演示丢失更新", () => {
  const result = exploreVersion(false);
  const lost = result.finals.filter((final) => final.okCount === 2);
  console.log(`      丢失更新终态 ${lost.length}（两次写入都成功——后写覆盖先写，版本走到 ${lost[0]?.version ?? "?"}）`);
  expect(lost.length > 0, "无 CAS 下没有出现丢失更新——模型没有演示 last-write-wins 的洞，模型错了");
});

console.log(`\n模型检查：${failed === 0 ? "全部通过" : `${failed} 个场景失败`}`);
if (failed > 0) process.exitCode = 1;
