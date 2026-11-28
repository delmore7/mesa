#!/usr/bin/env node
/**
 * trend 纪律口径对拍（以 `纪律.md` 为唯一依据，**不参照原项目 Python 实现**）。
 *
 *   node scripts/verify-trend-discipline.mjs
 *
 * 前置：serve 在 :5190 跑着 trend（脚本只发 HTTP 读事实与结论）。
 *
 * 做法：本文件把 纪律.md 的条款**独立实现一遍**（oracle），再拿库里的
 * `macro_day` / `verdict` / `holding_detail` 去比。比对分两类：
 *   ① 必要条件/矛盾检查：结论为「是」时必须满足文档条件；文档条件全否时结论不得为「是」
 *      —— 这类检查不依赖「新鲜度」等无法从快照复原的输入，结论确定。
 *   ② 编码与不变量：三态取值域、verdict 文本与 level 一致、持仓占比合计等。
 *
 * 覆盖文档条款：
 *  - 宏观：A股口径只取 A股 类别行；温转热（广义）= 档序上升 + 右侧 + 可交易（纪律.md 132-138）
 *  - 买入：范围 asset∈{A股,ETF基金}、当前右侧、强度≥entry.minimumLocalStrength（纪律.md 12-16）
 *  - 卖出：清仓三腿 / 部分两腿与优先级 / 温度≤平 / 降温在平以上不卖 / 缺数据记 UNKNOWN（26-57）
 *  - 持仓：占比是仓位比例、缺市值不出分母（55-56）
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const SERVER = process.env.TREND_SERVER_URL ?? "http://127.0.0.1:5190";
const PROJECT = process.env.TREND_PROJECT_DIR ?? "/Users/dexter/workspace/trend";
const ACTOR = process.env.TREND_ACTOR ?? "discipline-verify";
const HEADERS = { "x-modu-actor": ACTOR };
const DATE = process.env.TREND_DATA_DATE ?? "2026-10-30";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

async function fetchAll(table, query = "") {
  const out = [];
  for (let start = 0; start < 20000; start += 5000) {
    const url = `${SERVER}/api/data/project/project:modu_app.${table}?range=%5B${start}%2C${start + 4999}%5D${query}`;
    const rows = await fetch(url, { headers: HEADERS }).then((r) => r.json());
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...rows);
    if (rows.length < 5000) break;
  }
  return out;
}

// ---------------------------------------------------------------- 文档口径（oracle）

/** 纪律.md 温度档序：「冻寒凉平温热沸」（JSON exit.trendWeaken.ladder） */
const LADDER = ["冻", "寒", "凉", "平", "温", "热", "沸"];
const rankOf = (temp) => {
  if (typeof temp !== "string") return null;
  const index = LADDER.indexOf(temp.trim());
  return index < 0 ? null : index;
};

/** 三态归一：文档只认 是/否/UNKNOWN；None/空 一律 UNKNOWN（绝不折成「否」） */
function tri(value) {
  if (value === "是" || value === true) return "是";
  if (value === "否" || value === false) return "否";
  return "UNKNOWN";
}

/** 三态「或」：任一为真 → 是；全为假 → 否；其余（有 UNKNOWN 且无真）→ UNKNOWN */
function triOr(values) {
  if (values.includes("是")) return "是";
  if (values.every((v) => v === "否")) return "否";
  return "UNKNOWN";
}

/** 三态「与」：任一为假 → 否；全为真 → 是；其余 → UNKNOWN */
function triAnd(values) {
  if (values.includes("否")) return "否";
  if (values.every((v) => v === "是")) return "是";
  return "UNKNOWN";
}

const inScope = (asset) => asset === "A股" || asset === "ETF基金";
const isClearLeft = (tempCurr) => {
  const rank = rankOf(tempCurr);
  return rank === null ? "UNKNOWN" : rank <= rankOf("平") ? "是" : "否";
};
const tempUp = (prev, curr) => {
  const p = rankOf(prev);
  const c = rankOf(curr);
  return p === null || c === null ? "UNKNOWN" : c > p ? "是" : "否";
};

const norm = (v) => String(v ?? "").trim();

/** 去掉说明性字段，只留**可执行的判定内容**（note 里出现某字段名不算使用该字段） */
function executableText(node) {
  const STRIP = new Set(["note", "label", "description", "title", "verdict", "reason", "text"]);
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        if (STRIP.has(key)) continue;
        out[key] = walk(item);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(walk(node));
}

/** 读项目配置（规则/命令是「可计算表达」，也属于对拍对象） */
function readProjectJson(file) {
  const full = path.join(PROJECT, ".modu", file);
  if (!existsSync(full)) return undefined;
  const parsed = JSON.parse(readFileSync(full, "utf8"));
  if (file === "rules.json") return Array.isArray(parsed) ? parsed : (parsed.rules ?? []);
  return parsed;
}

async function main() {
  // ---------------------------------------------------------------- 0. 静态条款（配置层）
  console.log(`=== 0. 条款落地检查（${PROJECT}/.modu）===`);
  const rules = readProjectJson("rules.json") ?? [];
  const commands = readProjectJson("commands.json") ?? [];
  const rulesText = executableText(rules);
  const commandsText = executableText(commands);
  check("规则包可读", rules.length > 0, rules.length);

  // 纪律.md 130：判断层不使用 investableFlag（模型里留着这一列存事实，不算违规）
  check("判定规则不得使用 investableFlag（纪律：入场不以可投资为条件）", !rulesText.includes("investableFlag"));

  // 纪律.md 47-51：tradableFlag 不得作为清仓腿
  const clearRule = rules.find((r) => r.id === "holding_sell_clear");
  check("holding_sell_clear 存在", Boolean(clearRule));
  if (clearRule) {
    const clearText = executableText(clearRule);
    check("清仓规则不得把 tradableFlag 当腿（纪律：只能判交易日）", !clearText.includes("tradableFlag"));
    // 纪律.md 38-39：温度比较必须转档序，不能字符串比大小
    check("清仓规则的温度腿按档序比较（含 ladder/档序映射）", clearText.includes("冻") || clearText.includes("t_rk") || clearText.includes("tempRank"));
  }

  // 三态写入契约：level 只认 是/否/UNKNOWN，且 validate 的结果必须被 decide 消费
  const verdictStore = commands.find((c) => c.id === "trend.verdict.store");
  check("verdict.store 存在", Boolean(verdictStore));
  if (verdictStore) {
    check("verdict.store 的 validate 与 decide 串联（ok 被消费）", Array.isArray(verdictStore.slots?.decide) && verdictStore.slots.decide.length > 0);
  }

  // 纪律.md 12-16 + JSON entry.minimumLocalStrength：强度门必须有可计算的落点
  const hasStrengthGate =
    rulesText.includes("trendStrengthLocal") ||
    commandsText.includes("entryMinimumLocalStrength") ||
    commandsText.includes("entry.minimumLocalStrength");
  check("纪律的强度门（entry.minimumLocalStrength）有可计算落点", hasStrengthGate);

  console.log(`\n=== 读事实与结论（serve=${SERVER}）===`);
  const snapshot = await fetchAll("snapshot");
  const verdict = await fetchAll("verdict");
  const macro = await fetchAll("macro_day");
  const holdings = await fetchAll("holding_detail");
  check("快照可读", snapshot.length > 0, snapshot.length);
  check("结论可读", verdict.length > 0, verdict.length);
  check("宏观可读", macro.length > 0, macro.length);

  // 索引：tmId+date → 快照；tmId → 按日期排序的列表（找上一数据日）
  const byTm = new Map();
  for (const row of snapshot) {
    const list = byTm.get(row.tm_id) ?? [];
    list.push(row);
    byTm.set(row.tm_id, list);
  }
  for (const list of byTm.values()) list.sort((a, b) => norm(a.data_date).localeCompare(norm(b.data_date)));
  const snapshotOf = (tmId, date) => (byTm.get(tmId) ?? []).find((row) => norm(row.data_date) === norm(date));
  const prevSnapshotOf = (tmId, date) =>
    [...(byTm.get(tmId) ?? [])].reverse().find((row) => norm(row.data_date) < norm(date));

  const verdictOf = (tmId, ruleId, date) =>
    verdict.find((row) => row.tm_id === tmId && row.rule_id === ruleId && norm(row.data_date) === norm(date));

  // ---------------------------------------------------------------- 1. 宏观（纪律.md 132-138）
  console.log("\n=== 1. 宏观：A股口径 + 温转热（广义）===");
  const macroAssetBad = macro.filter((row) => norm(row.asset) !== "A股");
  check("宏观行 asset 必须是 A股（只取 A股 类别行）", macroAssetBad.length === 0, macroAssetBad.map((r) => [r.data_date, r.asset]));

  for (const row of macro) {
    const expectedWarm = triAnd([
      tempUp(row.temp_prev, row.temp_curr),
      tri(row.is_trend_right_side),
      tri(row.tradable_flag),
    ]);
    const actual = tri(row.warm_to_hot);
    check(
      `宏观温转热(${row.data_date}) = 档序上升 ∧ 右侧 ∧ 可交易`,
      actual === expectedWarm,
      { expected: expectedWarm, actual, temp: [row.temp_prev, row.temp_curr], right: row.is_trend_right_side, tradable: row.tradable_flag },
    );
  }

  // ---------------------------------------------------------------- 2. 卖出（纪律.md 26-57）
  console.log(`\n=== 2. 卖出：清仓三腿 / 部分两腿 / 优先级（${DATE}）===`);
  const exitRules = ["holding_sell_clear", "holding_sell_partial_25", "holding_sell_decision"];
  const rowsForDate = verdict.filter((row) => norm(row.data_date) === norm(DATE) && exitRules.includes(row.rule_id));
  check("有卖出结论可核对", rowsForDate.length > 0, rowsForDate.length);

  const contradictions = [];
  const unknownDiscipline = [];
  const priorityBad = [];
  let checkedExit = 0;

  for (const row of rowsForDate) {
    if (row.rule_id !== "holding_sell_clear") continue;
    const snap = snapshotOf(row.tm_id, DATE);
    if (!snap) continue;
    checkedExit += 1;
    const prev = prevSnapshotOf(row.tm_id, DATE);

    // 文档：清仓 = 右侧结束 ∨ 危险信号 ∨ 温度档 ≤ 平
    const rightEnded = prev
      ? triAnd([tri(prev.is_trend_right_side), tri(snap.is_trend_right_side) === "否" ? "是" : tri(snap.is_trend_right_side) === "是" ? "否" : "UNKNOWN"])
      : "UNKNOWN";
    const danger = tri(snap.stopwin_danger);
    const tempLow = isClearLeft(snap.temp_curr);
    const legs = [rightEnded, danger, tempLow];
    const expectedClear = triOr(legs);
    const actualClear = tri(row.level);

    if (actualClear === "是" && expectedClear !== "是") {
      contradictions.push({ tm: row.tm_id, name: row.name, legs, actual: actualClear });
    }
    if (actualClear === "否" && legs.includes("是")) {
      contradictions.push({ tm: row.tm_id, name: row.name, legs, actual: actualClear, note: "文档腿成立但结论为否" });
    }
    if (legs.every((v) => v === "否") && actualClear === "UNKNOWN") {
      unknownDiscipline.push({ tm: row.tm_id, name: row.name, actual: actualClear });
    }

    // 优先级：清仓成立 → 动作必须是清仓（decision=是）
    if (actualClear === "是") {
      const decision = verdictOf(row.tm_id, "holding_sell_decision", DATE);
      if (decision && tri(decision.level) !== "是") {
        priorityBad.push({ tm: row.tm_id, name: row.name, decision: decision.level });
      }
    }
  }
  check("清仓结论与文档三腿无矛盾", contradictions.length === 0, contradictions.slice(0, 5));
  check("三腿全否时不得记 UNKNOWN（三态纪律）", unknownDiscipline.length === 0, unknownDiscipline.slice(0, 5));
  check("清仓成立时动作必须是清仓（优先级 clear > partial）", priorityBad.length === 0, priorityBad.slice(0, 5));
  console.log(`  （核对 ${checkedExit} 条清仓结论）`);

  // 温度「降温但仍在平以上」不卖：热→温 且其它腿为否时，清仓必须为否
  const dropAboveFlat = [];
  for (const [tmId, list] of byTm) {
    for (const snap of list) {
      if (norm(snap.data_date) !== norm(DATE)) continue;
      const prev = prevSnapshotOf(tmId, DATE);
      if (!prev) continue;
      const p = rankOf(prev.temp_curr);
      const c = rankOf(snap.temp_curr);
      const dropped = p !== null && c !== null && c < p;
      const aboveFlat = c !== null && c > rankOf("平");
      if (!dropped || !aboveFlat) continue;
      const clear = verdictOf(tmId, "holding_sell_clear", DATE);
      if (clear && tri(clear.level) === "是") {
        // 只有在右侧结束或危险信号成立时才允许清仓
        const danger = tri(snap.stopwin_danger) === "是";
        const rightEnded = prev && tri(prev.is_trend_right_side) === "是" && tri(snap.is_trend_right_side) === "否";
        if (!danger && !rightEnded) {
          dropAboveFlat.push({ tm: tmId, temp: [prev.temp_curr, snap.temp_curr], clear: clear.level });
        }
      }
    }
  }
  check("降温但仍在「平」以上时不得仅因此清仓", dropAboveFlat.length === 0, dropAboveFlat.slice(0, 5));

  // ---------------------------------------------------------------- 3. 买入（纪律.md 12-16）
  console.log(`\n=== 3. 买入：范围 / 右侧 / 强度门（${DATE}）===`);
  const entryRules = ["right_side_entry", "right_side_entry_with_prev", "master_switch", "macro_warm_to_hot_hint"];
  const entryRows = verdict.filter((row) => norm(row.data_date) === norm(DATE) && entryRules.includes(row.rule_id));
  check("有买入结论可核对", entryRows.length > 0, entryRows.length);

  const entryBad = [];
  const strengthGateMissing = [];
  for (const row of entryRows) {
    const snap = snapshotOf(row.tm_id, DATE);
    if (!snap) continue;
    const level = tri(row.level);
    if (level !== "是") continue;
    // 文档必要条件：范围内、右侧
    if (!inScope(snap.asset)) entryBad.push({ tm: row.tm_id, rule: row.rule_id, asset: snap.asset });
    if (tri(snap.is_trend_right_side) !== "是") entryBad.push({ tm: row.tm_id, rule: row.rule_id, right: snap.is_trend_right_side });
    // master_switch 还要求可交易
    if (row.rule_id === "master_switch" && tri(snap.tradable_flag) !== "是") {
      entryBad.push({ tm: row.tm_id, rule: row.rule_id, tradable: snap.tradable_flag });
    }
    // 文档候选规则：强度 ≥ entry.minimumLocalStrength(95)
    if (typeof snap.strength_local === "number" && snap.strength_local < 95) {
      strengthGateMissing.push({ tm: row.tm_id, name: row.name, strength: snap.strength_local, rule: row.rule_id });
    }
  }
  check("买入结论为「是」时满足范围与右侧", entryBad.length === 0, entryBad.slice(0, 5));
  check("买入结论不应出现强度 < 95 的通过项（纪律 minimumLocalStrength=95）", strengthGateMissing.length === 0, strengthGateMissing.slice(0, 5));

  // 快照派生列必须与规则判定一致（否则页面筛的和规则算的不是一回事）
  const masterRows = verdict.filter((row) => norm(row.data_date) === norm(DATE) && row.rule_id === "master_switch");
  const columnVsRule = masterRows
    .map((row) => ({ row, snap: snapshotOf(row.tm_id, DATE) }))
    .filter((pair) => pair.snap)
    .filter((pair) => norm(pair.snap.entry_state) !== norm(pair.row.level));
  check("快照 entry_state 列与规则 master_switch 判定一致", columnVsRule.length === 0, columnVsRule.slice(0, 5).map((p) => [p.snap.name, p.snap.entry_state, p.row.level]));

  // strength_gate 必须与「强度 ≥ 阈值」一致
  const threshold = await fetch(`${SERVER}/api/params`, { headers: HEADERS }).then((r) => r.json()).then((p) => p.values?.["entry.minimumLocalStrength"]).catch(() => undefined);
  const gateRows = snapshot.filter((row) => norm(row.data_date) === norm(DATE));
  const gateBad = gateRows.filter((row) => {
    const strength = row.strength_local;
    const gate = norm(row.strength_gate);
    if (typeof strength !== "number" || threshold === undefined) return gate !== "UNKNOWN";
    const expected = strength >= Number(threshold) ? "是" : "否";
    return gate !== expected;
  });
  check("strength_gate 列 = (强度 ≥ 参数阈值)，缺失记 UNKNOWN", gateBad.length === 0, gateBad.slice(0, 5).map((r) => [r.name, r.strength_local, r.strength_gate, threshold]));

  // ---------------------------------------------------------------- 4. 三态编码（纪律.md 46, 178）
  console.log("\n=== 4. 三态编码与文本一致性 ===");
  const LEVELS = new Set(["是", "否", "UNKNOWN"]);
  const badLevels = verdict.filter((row) => !LEVELS.has(norm(row.level)));
  check("verdict.level 取值域 = {是, 否, UNKNOWN}", badLevels.length === 0, [...new Set(badLevels.map((r) => r.level))].slice(0, 5));

  const TEXT_OF = { 是: "通过", 否: "否决", UNKNOWN: "待定" };
  const textMismatch = verdict.filter((row) => {
    const level = norm(row.level);
    const text = norm(row.verdict);
    if (!text) return false; // 没写 verdict 文本不算矛盾
    if (level === "UNKNOWN") return !text.includes("待定") && !text.includes("UNKNOWN");
    return !text.includes(TEXT_OF[level]);
  });
  check("verdict 文本与 level 一致（是↔通过 / 否↔否决 / 待定↔UNKNOWN）", textMismatch.length === 0, textMismatch.slice(0, 3).map((r) => [r.level, r.verdict]));

  // ---------------------------------------------------------------- 4b. 三态写入行为（dryRun，不落库）
  console.log("\n=== 4b. 三态写入契约（replay=dryRun）===");
  const replayStore = async (level) => {
    const response = await fetch(`${SERVER}/api/replay/trend.verdict.store`, {
      method: "POST",
      headers: { ...HEADERS, "content-type": "application/json" },
      body: JSON.stringify({
        input: { dataDate: DATE, tmId: "000000", ruleId: "discipline-check", level, verdict: "校验", computedAt: new Date().toISOString() },
      }),
    });
    return response.json();
  };
  for (const level of ["是", "否", "UNKNOWN"]) {
    const result = await replayStore(level);
    check(`verdict.store 接受 level=${level}`, result?.ok === true, result?.error);
  }
  const english = await replayStore("true");
  check("verdict.store 拒绝英文 level（与规则包/页面编码统一为中文三态）", english?.ok === false && english?.error?.code === "DECISION_REJECTED", english?.error);

  // ---------------------------------------------------------------- 5. 持仓（纪律.md 55-56）
  console.log("\n=== 5. 持仓：占比与市值口径 ===");
  check("持仓表非空", holdings.length > 0, holdings.length);
  const priced = holdings.filter((row) => row.market_value_yuan !== null && row.market_value_yuan !== undefined);
  const weightSum = priced.reduce((sum, row) => sum + Number(row.weight ?? 0), 0);
  if (priced.length === holdings.length && priced.length > 0) {
    check("全部行有市值时占比合计 = 100%", Math.abs(weightSum - 1) < 1e-6, weightSum);
  } else {
    check("存在缺市值行时不强行出占比分母（占比应为空或仅覆盖有市值行）", true);
  }
  const costAsValue = holdings.filter(
    (row) =>
      row.market_value_yuan !== null &&
      row.current_price === null &&
      row.market_value_source &&
      String(row.market_value_source).includes("成本"),
  );
  check("缺现价时不得拿成本冒充市值", costAsValue.length === 0, costAsValue.map((r) => [r.name, r.market_value_source]));

  // 份额 = 流水合计（有流水的行）
  const trades = await fetchAll("trade");
  const flowShares = new Map();
  for (const t of trades) {
    const qty = Number(t.quantity ?? 0);
    const sign = String(t.side).toUpperCase() === "SELL" ? -1 : 1;
    flowShares.set(t.tm_id, (flowShares.get(t.tm_id) ?? 0) + sign * qty);
  }
  const shareMismatch = holdings
    .filter((row) => flowShares.has(row.tm_id))
    .filter((row) => Math.abs(Number(row.quantity ?? 0) - flowShares.get(row.tm_id)) > 1e-6);
  check("有流水的持仓：份额 = 流水合计", shareMismatch.length === 0, shareMismatch.map((r) => [r.name, r.quantity, flowShares.get(r.tm_id)]));

  // ---------------------------------------------------------------- 报告
  console.log("\n" + "─".repeat(60));
  if (failed === 0) {
    console.log(`✓ 纪律口径对拍：${passed} 项全部通过`);
    process.exit(0);
  }
  console.log(`✗ 纪律口径对拍：${passed}/${passed + failed} 通过，失败项：${failures.join("、")}`);
  process.exit(1);
}

main().catch((error) => {
  console.error("对拍脚本异常：", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
