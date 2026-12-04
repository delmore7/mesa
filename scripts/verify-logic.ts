#!/usr/bin/env node
/**
 * L2 业务逻辑契约测试（零网络）—— business-logic.md §1.4 断言的机器化形态。
 *
 *   npm run verify:logic
 *
 * 覆盖 §1.4 断言 1–17（断言 18「workbench 产物不含 CommandHandler」在 verify:surfaces，
 * dev/preview 双模式 wasm 加载的浏览器侧由 verify:editor:browser / verify:browser 覆盖构建产物路径，
 * 此处静态断言 vite/hub 的 wasm 资产配置）。全部断言零外网：集成调用走计数 stub。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const coreSrc = `${root}/packages/core/src`;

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// Node 宿主必须先注入 wasm 字节（浏览器走 ?url 资产）
const kernelUrl = `${coreSrc}/mbel/kernel.ts`;
const kernel = await import(kernelUrl);
kernel.setWasmBytesLoader(() => readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const expr = await import(`${coreSrc}/spec/expr.ts`);
const catalog = await import(`${coreSrc}/spec/catalog.ts`);
const bridge = await import(`${coreSrc}/mbel/bridge.ts`);
const logicTypes = await import(`${coreSrc}/logic/types.ts`);
const merge = await import(`${coreSrc}/logic/merge.ts`);
const validate = await import(`${coreSrc}/logic/validate.ts`);
const evaluate = await import(`${coreSrc}/logic/evaluate.ts`);
const machine = await import(`${coreSrc}/logic/machine.ts`);
const logicCommand = await import(`${coreSrc}/logic/command.ts`);
const logicDiff = await import(`${coreSrc}/logic/diff.ts`);
const logicRefs = await import(`${coreSrc}/logic/refs.ts`);

await bridge.ensureMbel();

const mb = logicTypes.asMbelExpr;
const sr = logicTypes.asStepRef;

// ---------------------------------------------------------------- 1. 未知 $ 键
section("1. 未知 $ 键必须报错（断言 1；曾经的「拼错 $stat 恒为真」事故）");
const ctx1 = { get: () => undefined };
let threw = "";
try {
  expr.resolveValue({ $stat: "/cod" }, ctx1);
} catch (error) {
  threw = error instanceof Error ? error.message : String(error);
}
check("运行期：$stat 触发未知算子错误", threw.includes("未知的表达式算子"), threw);
check("错误列出受支持的算子", threw.includes("$expr") && threw.includes("$state"), threw);
const staticErrors = expr.exprKeyErrors({ props: { hidden: { $stat: "/x" } } }, "elements.a");
check("校验期：exprKeyErrors 捕获未知算子", staticErrors.length === 1, staticErrors);
check("校验期：已知算子不报错", expr.exprKeyErrors({ $state: "/a", $default: 1 }, "at").length === 0);
check("校验期：多算子报错", expr.exprKeyErrors({ $state: "/a", $cond: 1 }, "at").length === 1);

// ---------------------------------------------------------------- 2. $expr + 显式 env
section("2. $expr + 显式 env（断言 2）");
const ctx2 = {
  get: (p: string) => (p === "/row" ? { cod: 120, ph: 7 } : p === "/params" ? { cod: 50 } : undefined),
};
check(
  "$expr 求值：row.cod > params.cod",
  expr.resolveValue(
    { $expr: "row.cod > params.cod", env: { row: { $state: "/row" }, params: { $state: "/params" } } },
    ctx2,
  ) === true,
);
check(
  "$expr 三元：pH 判断",
  expr.resolveValue(
    { $expr: 'row.ph < 6 || row.ph > 9 ? "异常" : "正常"', env: { row: { $state: "/row" } } },
    ctx2,
  ) === "正常",
);
let envError = "";
try {
  expr.resolveValue({ $expr: "1 > 0" }, ctx2);
} catch (error) {
  envError = error instanceof Error ? error.message : String(error);
}
check("运行期：env 缺失报错", envError.includes("显式 env"), envError);
const envMissing = expr.exprKeyErrors({ $expr: "1 > 0" }, "at");
check("校验期：env 缺失报错", envMissing.length === 1 && envMissing[0]!.includes("env"), envMissing);

// ---------------------------------------------------------------- 3. 引用采集与 env 对齐
section("3. dump_ast 引用采集与 env/inputs 对齐（断言 3）");
check("比较+逻辑：refs = [params, row]", JSON.stringify(bridge.collectRefs("row.cod > params.cod && row.ph < 6")) === '["params","row"]');
check("裸标识符", JSON.stringify(bridge.collectRefs("flag")) === '["flag"]');
check("函数调用：第一个 id 是函数名，不采集", JSON.stringify(bridge.collectRefs("count(items)")) === '["items"]');
check("相对过滤：ptr 不采集", JSON.stringify(bridge.collectRefs("items[.price <= 2]")) === '["items"]');
const rule = {
  id: "r", kind: "judge" as const, inputs: ["row"],
  rules: [{ when: mb("ghost > 1"), then: null }],
};
const report3 = await validate.validateLogic({ rules: [rule], machines: [], commands: [], integrations: [] });
check("validateLogic：引用未声明的根 → EXPR_UNKNOWN_NAME（与 inputs 对齐）", report3.errors.some((e) => e.code === "EXPR_UNKNOWN_NAME"), report3.errors);
check("checkMbel：未知名字 → EXPR_UNKNOWN_NAME", bridge.checkMbel("ghost > 1", { row: null }).ok === false);
check("checkMbel：合法表达式 + 可信 env → bool", JSON.stringify(bridge.checkMbel("row.cod > 1", { row: { cod: 2 } })) === '{"ok":true,"type":"bool"}');

// ---------------------------------------------------------------- 4. engine 参数
section("4. engine 参数必须显式传（断言 4）");
{
  const bytes = readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`);
  const compile = WebAssembly.compile as unknown as (
    b: BufferSource,
    o: { builtins: string[]; importedStringConstants: string },
  ) => Promise<WebAssembly.Module>;
  const wasmModule = await compile(bytes, { builtins: ["js-string"], importedStringConstants: "_" });
  const instance = await WebAssembly.instantiate(wasmModule, {
    // v0.5.0 时钟 ABI：i64 毫秒（wasm 内部 ×1e6 转纳秒）。传纳秒会 Int64 溢出为负——
    // 这正是 L20 收口前的旧缺陷（0.3.7 是纳秒 ABI，升级时钩子未同步）。
    __moonbit_time_unstable: { now: () => BigInt(Date.now()) },
  });
  const exports = instance.exports as unknown as { eval_checked: (...args: unknown[]) => string };
  let trapped = false;
  try {
    exports.eval_checked("1 > 0", "{}");
  } catch (error) {
    trapped = error instanceof Error && error.message.includes("illegal cast");
  }
  check("上游行为确认：少传 engine → wasm trap（illegal cast）", trapped);
  check("封装层：evalChecked 固定三参（源码审计）", readFileSync(`${coreSrc}/mbel/kernel.ts`, "utf8").includes('eval_checked(source, envJson, "walk")'));
  // 时钟 ABI（v0.5.0，2026-11-07 双端统一）：宿主传 Unix 毫秒 BigInt，wasm 内部 ×1e6 转纳秒；
  // now() 与 date() 同为墙钟 epoch-ns 且可比较——0.3.7 时代「两者不同基、now() 不可信」的
  // 注记已撤销（L20：旧钩子传纳秒 → Int64 溢出为负，才是当时 now() 失常的根因）。
  const clockValue = bridge.evalMbelSync("now()", {});
  check("时钟 ABI：BigInt 毫秒注入生效（now() 返回有限整数）", typeof clockValue === "number" && Number.isFinite(clockValue) && Number.isInteger(clockValue), clockValue);
  check("now() 是墙钟 epoch-ns（与 Date.now() 同秒量级，不再是 uptime 形态负值）", typeof clockValue === "number" && clockValue > 1.7e18 && Math.abs(clockValue / 1_000_000 - Date.now()) < 60_000, clockValue);
  check("date() epoch 锚点：date(\"2024-01-01\") = 1704067200000000000", bridge.evalMbelSync('date("2024-01-01")', {}) === 1704067200000000000);
  check("now() > date(\"2024-01-01\") 为 true（v0.5.0 起同基可比，L20 收口实证）", bridge.evalMbelSync('now() > date("2024-01-01")', {}) === true);
}

// ---------------------------------------------------------------- 5. sha256 + 能力检测
section("5. wasm sha256 校验 + 能力检测（断言 5）");
{
  const realHash = await crypto.subtle.digest("SHA-256", readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));
  const hex = [...new Uint8Array(realHash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  check("vendor 产物哈希 = 可信基线", hex === kernel.MBEL_WASM_SHA256, hex);
  kernel.resetKernel();
  kernel.setWasmBytesLoader(() => new Uint8Array([0, 1, 2, 3]));
  let hashError = "";
  try {
    await kernel.loadKernel();
  } catch (error) {
    hashError = error instanceof Error ? error.message : String(error);
  }
  check("哈希不匹配 → 拒绝加载", hashError.includes("sha256 不匹配"), hashError);
  kernel.setWasmBytesLoader(() => new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  let loadError = "";
  try {
    await kernel.loadKernel();
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
  }
  check("坏产物 → 明确失败绝不回退 JS 求值", loadError.length > 0, loadError);
  check("能力错误信息含浏览器下限（直接验证错误模板）", new kernel.MbelCapabilityError("测试").message.includes("Chrome/Edge 130+"));
  check("能力错误信息声明不做 JS 降级", new kernel.MbelCapabilityError("测试").message.includes("不做 JS 降级"));
  // 恢复
  kernel.setWasmBytesLoader(() => readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));
  await bridge.ensureMbel();
}

// ---------------------------------------------------------------- 6. 方言锁定 standard
section("6. 方言锁定 standard（断言 6）");
{
  const typeCheck = bridge.checkMbel('1 + "a"', {});
  check('1 + "a" 报类型错误而非拼接', typeCheck.ok === false && typeCheck.code === "EXPR_TYPE_ERROR", typeCheck);
  const coreFiles = ["mbel/kernel.ts", "mbel/bridge.ts", "mbel/refs.ts", "logic/evaluate.ts"];
  const jexlReachable = coreFiles.filter((f) => readFileSync(`${coreSrc}/${f}`, "utf8").includes("eval_jexl"));
  check("classic 入口 eval_jexl 在 core 不可达", jexlReachable.length === 0, jexlReachable);
}

// ---------------------------------------------------------------- 7/8. 进水水质判断 + 两套阈值
section("7/8. RuleSpec：改阈值不改 spec；两套 override 各自正确（断言 7/8）");
const inletRule = {
  id: "inlet-exceed",
  kind: "judge" as const,
  resource: "inlet_water_record",
  inputs: ["row", "params"],
  rules: [
    { when: mb("row.cod > params.cod"), then: { conclusion: "COD 超标", level: "warn" } },
    { when: mb("row.nh3n > params.nh3n"), then: { conclusion: "氨氮超标", level: "warn" } },
    { when: mb("row.ph < 6 || row.ph > 9"), then: { conclusion: "pH 异常", level: "error" } },
  ],
  default: { conclusion: "达标", level: "ok" },
};
{
  const row = { cod: 120, nh3n: 3, ph: 7 };
  const strict = evaluate.evaluateJudge(inletRule, { row, params: { cod: 50, nh3n: 5 } });
  const loose = evaluate.evaluateJudge(inletRule, { row, params: { cod: 200, nh3n: 5 } });
  check("阈值 50 → COD 超标", JSON.stringify(strict.conclusion) === '{"conclusion":"COD 超标","level":"warn"}', strict.conclusion);
  check("阈值 200 → 达标（结论随参数变，spec 未动）", JSON.stringify(loose.conclusion) === '{"conclusion":"达标","level":"ok"}', loose.conclusion);

  const base = { rules: [inletRule], machines: [], commands: [], integrations: [] };
  const projectA = merge.resolveLogic(base, [{ layer: "project", kind: "rule", op: "merge", spec: { id: "inlet-exceed", note: "A 厂" } }]);
  const projectB = merge.resolveLogic(base, [
    { layer: "project", kind: "rule", op: "extend", spec: { id: "inlet-exceed", rules: { after: [{ when: mb("row.tn > params.tn"), then: { conclusion: "总氮超标" } }] } } },
  ]);
  check("项目 A：基线 3 分支", projectA.bundle.rules[0]!.rules?.length === 3);
  check("项目 B：extend 后 4 分支", projectB.bundle.rules[0]!.rules?.length === 4);
  const tnHit = evaluate.evaluateJudge(projectB.bundle.rules[0]!, {
    row: { tn: 30, cod: 0, nh3n: 0, ph: 7 },
    params: { tn: 20, cod: 50, nh3n: 5 },
  });
  check("项目 B 新分支生效", JSON.stringify(tnHit.conclusion) === '{"conclusion":"总氮超标"}', tnHit.conclusion);
}

// ---------------------------------------------------------------- 9/10. disable 与 sealed
section("9/10. disable 算子 + sealed 字段（断言 9/10）");
{
  const base = {
    rules: [inletRule],
    machines: [],
    commands: [{
      id: "cmd.use", permission: "p", idempotentBy: ["k"], slots: { validate: [{ rule: "inlet-exceed" }] }, persist: [],
    }],
    integrations: [],
  };
  const disabled = merge.resolveLogic(base, [{ layer: "project", kind: "rule", op: "disable", spec: { id: "inlet-exceed" } }]);
  check("disable 后 bundle 不含该规则", disabled.bundle.rules.length === 0 && disabled.disabled.has("inlet-exceed"));
  const report9 = await validate.validateLogic(disabled.bundle, { disabled: disabled.disabled });
  check("validateLogic：引用已 disable 规则 → RULE_REF_DISABLED", report9.errors.some((e) => e.code === "RULE_REF_DISABLED"), report9.errors);

  const sealedBase = { rules: [{ ...inletRule, sealed: ["inputs"] }], machines: [], commands: [], integrations: [] };
  const sealed = merge.resolveLogic(sealedBase, [{ layer: "project", kind: "rule", op: "merge", spec: { id: "inlet-exceed", inputs: ["row"] } }]);
  check("sealed 字段被改 → SEALED_VIOLATION", sealed.mismatches.some((m) => m.code === "SEALED_VIOLATION"), sealed.mismatches);
  check("sealed 字段保持 base 值", JSON.stringify(sealed.bundle.rules[0]!.inputs) === '["row","params"]', sealed.bundle.rules[0]!.inputs);

  const cmdSealed = merge.resolveLogic(
    { rules: [], machines: [], commands: base.commands, integrations: [] },
    [{ layer: "project", kind: "command", op: "merge", spec: { id: "cmd.use", permission: "p.hijack" } }],
  );
  check("命令 permission（默认 sealed）被改 → SEALED_VIOLATION（断言 11c）", cmdSealed.mismatches.some((m) => m.code === "SEALED_VIOLATION"), cmdSealed.mismatches);
  check("permission 保持 base 值", cmdSealed.bundle.commands[0]!.permission === "p", cmdSealed.bundle.commands[0]!.permission);
}

// ---------------------------------------------------------------- 11. 插槽管道
section("11. 命令执行器：固定骨架 + 六插槽（断言 11 系列）");
{
  let httpCalls = 0;
  const seenCtxKeys: string[][] = [];
  // 本节全程注入计数 runner（最后一个块会刻意撤掉验证零网络默认）
  logicCommand.setIntegrationRunner(async () => {
    httpCalls += 1;
    return { ok: true, status: "ok" as const, response: { data: { unitPrice: 100 } } };
  });
  logicCommand.registerLogicPlugin("special-metering", (ctx) => {
    seenCtxKeys.push(Object.keys(ctx).sort());
    return { patch: { derived: { amount: 1234.5 } } };
  });
  let dupThrew = "";
  try {
    logicCommand.registerLogicPlugin("special-metering", () => undefined);
  } catch (error) {
    dupThrew = error instanceof Error ? error.message : String(error);
  }
  check("断言 15：插件重复注册被拒（单一权威实现）", dupThrew.includes("重复注册"), dupThrew);

  const integrationRead = {
    id: "erp.contract-price", kind: "http" as const, method: "GET" as const,
    endpoint: "https://erp.example.com/api/items/{itemId}", effect: "read" as const,
    response: { unitPrice: "$.data.unitPrice" },
  };
  const integrationWrite = { ...integrationRead, id: "erp.push", effect: "write" as const };
  const measurementCommand = {
    id: "measurement.create",
    permission: "biz.measurement.create",
    idempotentBy: ["itemId", "period"],
    slots: {
      enrich: [
        { call: "erp.contract-price", with: { itemId: sr("$input.itemId") }, into: "item" },
        { from: "contract_item", by: sr("$input.itemId"), into: "row" },
      ],
      compute: [{ expr: mb("input.qty * item.unitPrice * (1 + params.taxRate)"), into: "derived.amount" }],
      validate: [{ rule: "measurement.over-qty" }],
      decide: mb('derived.amount > params.manualThreshold ? "manual" : "auto"'),
      afterCommit: [{ expr: mb("1 == 1"), into: "notified" }],
    },
    persist: [
      { kind: "insert" as const, resource: "measurement", values: { itemId: sr("$input.itemId"), qty: sr("$input.qty"), amount: sr("$derived.amount"), status: sr("$decision") } },
    ],
  };
  const overQtyRule = {
    id: "measurement.over-qty", kind: "judge" as const, inputs: ["derived", "params"],
    rules: [{ when: mb("derived.amount > params.manualThreshold * 100"), then: { conclusion: "超量" } }],
    default: { conclusion: "ok" },
  };
  const store = new logicCommand.MemoryCommandStore({ contract_item: [{ id: "c1", name: "混凝土" }] });
  type AuditEntry = {
    runId: string; command: string; status: string; source: string;
    slotTimings: Record<string, number[]>; calls: Array<Record<string, unknown>>;
    error?: { code: string; message: string }; retryable?: boolean;
  };
  const audits: AuditEntry[] = [];
  const executor = logicCommand.createCommandExecutor({
    commands: [measurementCommand],
    rules: [overQtyRule],
    integrations: [integrationRead, integrationWrite],
    store,
    uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
    audit: (entry) => audits.push(entry),
  });

  // 断言 11：未注册命令零副作用快速失败
  const notFound = await executor.invoke("no-such-command", { itemId: "c1" });
  check("断言 11：未注册命令零副作用快速失败", notFound.ok === false && notFound.error?.code === "COMMAND_NOT_FOUND");

  // 全链路：enrich（集成+受控读）→ compute → validate → decide → persist → afterCommit
  const run = await executor.invoke(
    "measurement.create",
    { itemId: "c1", qty: 6, period: "2026-10" },
    { source: "ui", actor: "op-1", params: { taxRate: 0.06, manualThreshold: 1000 } },
  );
  check("断言 11：插槽按序执行，金额 6×100×1.06=636", run.ok === true && run.data?.derived?.amount === 636, run.data?.derived);
  check("断言 11：persist 落库（含 $decision 解析为结论值）", JSON.stringify([...store.table("measurement").values()]) === '[{"id":"measurement-1","itemId":"c1","qty":6,"amount":636,"status":"auto"}]', [...store.table("measurement").values()]);
  check("断言 11：审计含各插槽耗时", Object.keys(audits.at(-1)?.slotTimings ?? {}).join("/") === "enrich/compute/validate/decide/afterCommit", audits.at(-1)?.slotTimings);
  check("断言 11j：调用快照落审计（integration_call_log 同形）", audits.at(-1)?.calls.length === 1 && audits.at(-1)!.calls[0]!.integrationId === "erp.contract-price" && typeof audits.at(-1)!.calls[0]!.durationMs === "number");

  // 断言 11o（G6）：persist 可选值缺位用 default，悬空仍报错
  const optionalStore = new logicCommand.MemoryCommandStore();
  const optionalCommand = {
    id: "optional.save", permission: "p", idempotentBy: ["k"], slots: {},
    persist: [{ kind: "insert" as const, resource: "optional_rows", values: { k: "$input.k", note: { $input: "note", default: null } } }],
  };
  const optionalReport = await validate.validateLogic({ rules: [], machines: [], commands: [optionalCommand] as never[], integrations: [] });
  check("G6：validateLogic 接受 { $input, default }", optionalReport.errors.length === 0, optionalReport.errors);
  const optionalExec = logicCommand.createCommandExecutor({
    commands: [optionalCommand] as never[], rules: [], integrations: [],
    store: optionalStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(optionalStore),
  });
  const optionalRun = await optionalExec.invoke("optional.save", { k: "opt-1" });
  check("G6：可选 input 缺位 → default 落库（null）", optionalRun.ok === true && [...optionalStore.table("optional_rows").values()][0]?.note === null, { optionalRun, rows: [...optionalStore.table("optional_rows").values()] });
  const danglingCommand = {
    id: "optional.dangling", permission: "p", idempotentBy: ["k"], slots: {},
    persist: [{ kind: "insert" as const, resource: "optional_rows", values: { k: "$input.k", note: { $input: "missing" } } }],
  };
  const danglingExec = logicCommand.createCommandExecutor({
    commands: [danglingCommand] as never[], rules: [], integrations: [],
    store: optionalStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(optionalStore),
  });
  const danglingRun = await danglingExec.invoke("optional.dangling", { k: "opt-2" });
  check("G6：可选值无 default 且悬空 → 仍拒绝", danglingRun.ok === false && String(danglingRun.error?.message ?? "").includes("undefined"), danglingRun.error);

  // 断言 11p：delete.Where 批量删除保留每行写前快照
  const bulkDeleteStore = new logicCommand.MemoryCommandStore({ bulk_rows: [{ id: "b1", grp: "x" }, { id: "b2", grp: "x" }, { id: "b3", grp: "y" }] });
  const bulkDeleteCommand = { id: "bulk.delete", permission: "p", idempotentBy: ["k"], slots: {}, persist: [{ kind: "delete" as const, resource: "bulk_rows", where: { grp: "x" } }] };
  const bulkDeleteExec = logicCommand.createCommandExecutor({ commands: [bulkDeleteCommand] as never[], rules: [], integrations: [], store: bulkDeleteStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(bulkDeleteStore) });
  const bulkDeleteRun = await bulkDeleteExec.invoke("bulk.delete", { k: "bulk-del" });
  const bulkPatches = bulkDeleteRun.data?.patches ?? [];
  check("G6/历史：delete.where 每行写前快照", bulkDeleteRun.ok === true && bulkPatches.length === 2 && bulkPatches.every((p) => p.before?.grp === "x"), { bulkPatches, rows: [...bulkDeleteStore.table("bulk_rows").keys()] });

  // 断言 11j：同参重放走幂等，零新请求
  const beforeReplay = httpCalls;
  httpCalls = 0;
  const replay = await executor.invoke("measurement.create", { itemId: "c1", qty: 6, period: "2026-10" }, { source: "api" });
  check("断言 11j：幂等重放返回首次结果", replay.ok === true && replay.runId === run.runId);
  check("断言 11j：重放零新请求", httpCalls === 0, httpCalls - beforeReplay);
  check("断言 11j：重放审计 status=replay", audits.at(-1)?.status === "replay");

  // G8 护栏：idempotentBy 引用 input 里不存在的键 → IDEMPOTENT_KEY_UNDEFINED（不静默共享空缓存键）
  {
    const danglingCmd = {
      id: "measurement.dangling-idem",
      permission: "p",
      idempotentBy: ["noSuchKey"],
      slots: {},
      persist: [{ kind: "insert" as const, resource: "items", values: { k: sr("$input.k") } }],
    };
    const danglingExecutor = logicCommand.createCommandExecutor({
      commands: [danglingCmd as never],
      rules: [],
      integrations: [],
      store: store,
      uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
      audit: () => {},
    });
    const dangling = await danglingExecutor.invoke("measurement.dangling-idem", { k: "x" }, { source: "api" });
    check("G8：幂等键缺位 → IDEMPOTENT_KEY_UNDEFINED（拒绝而非共享空键）", dangling.ok === false && dangling.error?.code === "IDEMPOTENT_KEY_UNDEFINED", dangling.error);
    const again = await danglingExecutor.invoke("measurement.dangling-idem", { k: "y" }, { source: "api" });
    check("G8：不同的 input 也被拒（不再返回第一次结果）", again.ok === false && again.error?.code === "IDEMPOTENT_KEY_UNDEFINED", again.error);
  }

  /*
   * N:M「提交时替换连接表」配方（P1）：同一事务里先按 from_key 删旧连接行，
   * 再 insertMany 写新集合。两件事必须同事务——分两次命令会在中间留下「一个负责人
   * 都没有」的窗口，页面/权限/审计读到的都是半成品。
   */
  {
    const relationCommand = {
      id: "task.set-assignees",
      permission: "p",
      idempotentBy: ["taskId"],
      slots: {},
      persist: [
        { kind: "delete" as const, resource: "task_assignees", where: { from_key: sr("$input.taskId") } },
        {
          kind: "insertMany" as const,
          resource: "task_assignees",
          rows: sr("$input.assigneeIds"),
          values: { from_key: sr("$input.taskId"), to_key: sr("$item") },
        },
      ],
    };
    const relStore = new logicCommand.MemoryCommandStore();
    relStore.table("task_assignees").set("old", { id: "old", from_key: "t1", to_key: "u-old" });
    const relExec = logicCommand.createCommandExecutor({
      commands: [relationCommand],
      rules: [],
      integrations: [],
      store: relStore,
      uowFactory: () => new logicCommand.MemoryUnitOfWork(relStore),
    });
    const relRun = await relExec.invoke("task.set-assignees", { taskId: "t1", assigneeIds: ["u1", "u2"] });
    const relRows = [...relStore.table("task_assignees").values()].filter((row) => row.from_key === "t1");
    check(
      "断言 11n：delete.where + insertMany 同事务替换连接表（旧行删除、新集合写入）",
      relRun.ok === true && relRows.length === 2 && !relRows.some((row) => row.to_key === "u-old"),
      { ok: relRun.ok, rows: relRows, error: relRun.error },
    );

    const badDelete = {
      id: "task.bad-delete", permission: "p", idempotentBy: ["k"], slots: {},
      persist: [{ kind: "delete" as const, resource: "task_assignees", where: {} }],
    };
    const badReport = await validate.validateLogic({ rules: [], machines: [], commands: [badDelete], integrations: [] });
    check("断言 11n：空 delete.where 在 check 期拒绝（不能等于清表）", badReport.errors.some((error) => error.code === "DELETE_WHERE_EMPTY"), badReport.errors);
  }

  {
    const bulkCommand = {
      id: "bulk.status", permission: "p", idempotentBy: ["k"], slots: {},
      persist: [{ kind: "updateMany" as const, resource: "bulk_rows", rows: "$input.rows", key: "id", values: { status: "$item.status", note: "$input.note" } }],
    };
    const bulkStore = new logicCommand.MemoryCommandStore();
    const seed = bulkStore.table("bulk_rows");
    seed.set("a", { id: "a", status: "open" });
    seed.set("b", { id: "b", status: "open" });
    const bulkExec = logicCommand.createCommandExecutor({
      commands: [bulkCommand], rules: [], integrations: [],
      store: bulkStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(bulkStore),
    });
    const bulkRun = await bulkExec.invoke("bulk.status", { k: "1", note: "批量", rows: [{ id: "a", status: "done" }, { id: "b", status: "done" }] });
    const rows = [...bulkStore.table("bulk_rows").values()];
    check(
      "断言 11p：updateMany 按数组逐行更新（同一事务）",
      bulkRun.ok === true && rows.every((row) => row.status === "done" && row.note === "批量"),
      { ok: bulkRun.ok, rows, error: bulkRun.error },
    );
    const badBulk = await bulkExec.invoke("bulk.status", { k: "2", rows: [{ status: "done" }] });
    check("断言 11p：updateMany 缺主键 → UPDATE_MANY_KEY", badBulk.error?.code === "UPDATE_MANY_KEY", badBulk.error);
  }

  /*
   * 日期格式化（P1）：MBEL 没有反向格式化算子；formatDate 步骤把 epoch-ns 变成
   * 甘特/提醒可直接落库的 `YYYY-MM-DD`。非法输入必须失败，不能静默给当天。
   */
  {
    const dateCommand = {
      id: "date.fmt", permission: "p", idempotentBy: ["k"], slots: {
        compute: [{ formatDate: { from: sr("$input.ns"), pattern: "YYYY-MM-DD", tz: "Asia/Shanghai" }, into: "derived.day" }],
      },
      persist: [{ kind: "insert" as const, resource: "date_out", values: { day: sr("$derived.day") } }],
    };
    const dateStore = new logicCommand.MemoryCommandStore();
    const dateExec = logicCommand.createCommandExecutor({
      commands: [dateCommand], rules: [], integrations: [],
      store: dateStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(dateStore),
    });
    const ns = Date.parse("2026-11-17T00:00:00+08:00") * 1_000_000;
    const dateRun = await dateExec.invoke("date.fmt", { k: "1", ns }, { today: "2026-11-17" });
    const dateRows = [...dateStore.table("date_out").values()];
    check(
      "断言 11o：formatDate 步骤把 epoch-ns 按 IANA 时区格式化为 YYYY-MM-DD",
      dateRun.ok === true && dateRows.length === 1 && dateRows[0]?.day === "2026-11-17",
      { ok: dateRun.ok, rows: dateRows, error: dateRun.error },
    );
    const badDate = await dateExec.invoke("date.fmt", { k: "2", ns: "not-a-date" });
    check("断言 11o：非法输入 → DATE_FORMAT_INVALID（不静默给当天）", badDate.error?.code === "DATE_FORMAT_INVALID", badDate.error);
  }

  // 断言 11i：同参集成调用只发一次
  httpCalls = 0;
  await executor.invoke("measurement.create", { itemId: "c1", qty: 1, period: "cache-1" }, { params: { taxRate: 0.06, manualThreshold: 1000 } });
  check("断言 11i：同一命令内同参调用只发一次", httpCalls === 1, httpCalls);

  // 断言 11f：事务内零网络调用
  {
    logicCommand.registerLogicPlugin("tx-caller", async (ctx) => {
      await ctx.call("erp.contract-price", { itemId: "c1" });
      return undefined;
    });
    const txCommand = {
      id: "tx.call", permission: "p", idempotentBy: ["k"],
      slots: { validate: [{ plugin: "tx-caller" }] }, persist: [],
    };
    const txStore = new logicCommand.MemoryCommandStore();
    const txExec = logicCommand.createCommandExecutor({
      commands: [txCommand], rules: [], integrations: [integrationRead],
      store: txStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(txStore),
    });
    const txResult = await txExec.invoke("tx.call", { k: "1" });
    check("断言 11f：事务内 ctx.call 被拒（CALL_IN_TRANSACTION）", txResult.error?.code === "CALL_IN_TRANSACTION", txResult.error);
  }

  // 断言 11a：插槽沙箱（ctx 只有只读数据 + call）
  {
    const sandboxCommand = {
      id: "sandbox", permission: "p", idempotentBy: ["k"],
      slots: { compute: [{ plugin: "special-metering" }] }, persist: [],
    };
    const sbStore = new logicCommand.MemoryCommandStore();
    const sbExec = logicCommand.createCommandExecutor({
      commands: [sandboxCommand], rules: [], integrations: [],
      store: sbStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(sbStore),
    });
    const sbResult = await sbExec.invoke("sandbox", { k: "1" });
    check("断言 11a：插件产出进 derived（1234.5）", sbResult.data?.derived?.amount === 1234.5, sbResult.data?.derived);
    check("断言 11a：SlotHandlerCtx 只有 input/params/derived/args/call（无 uow/fetch/emit）", JSON.stringify(seenCtxKeys.at(-1)) === '["args","call","derived","input","params"]', seenCtxKeys.at(-1));
  }

  // 断言 11p/11q/11r（L160）：插件契约的三个静默缺口修完的机器证据
  {
    let seenArgs: Record<string, unknown> | null = null;
    logicCommand.registerLogicPlugin("args-probe", (ctx) => {
      seenArgs = ctx.args;
      return { patch: { derived: { got: ctx.args.itemId ?? null } } };
    });
    logicCommand.registerLogicPlugin("decide-probe", () => ({ patch: { decision: { allow: true, value: "auto" } } }));
    const argsCommand = {
      id: "plugin.args",
      permission: "p",
      idempotentBy: ["k"],
      slots: {
        compute: [{ plugin: "args-probe", with: { itemId: sr("$input.k") } }],
        decide: [{ plugin: "decide-probe" }],
      },
      persist: [
        {
          kind: "insert" as const,
          resource: "plugin_rows",
          values: { k: sr("$input.k"), got: sr("$derived.got"), status: sr("$decision") },
        },
      ],
    };
    const argsStore = new logicCommand.MemoryCommandStore();
    const argsExec = logicCommand.createCommandExecutor({
      commands: [argsCommand] as never[],
      rules: [],
      integrations: [],
      store: argsStore,
      uowFactory: () => new logicCommand.MemoryUnitOfWork(argsStore),
    });
    const argsResult = await argsExec.invoke("plugin.args", { k: "c1" });
    const argsRow = [...argsStore.table("plugin_rows").values()][0] as Record<string, unknown> | undefined;
    check(
      "断言 11p：插件 with 解析后进 ctx.args（不再静默丢弃）",
      argsResult.ok === true && JSON.stringify(seenArgs) === '{"itemId":"c1"}',
      { seenArgs, result: argsResult },
    );
    check(
      "断言 11q：插件 patch.decision 同步进 $decision（persist 能落库）",
      argsRow?.status === "auto" && argsRow?.got === "c1",
      argsRow,
    );

    const withInto = {
      id: "plugin.into",
      permission: "p",
      idempotentBy: ["k"],
      slots: { compute: [{ plugin: "args-probe", into: "derived.x" }] },
      persist: [],
    };
    const intoReport = await validate.validateLogic({ rules: [], machines: [], commands: [withInto] as never[], integrations: [] });
    check(
      "断言 11r：插件步骤写 into → PLUGIN_INTO_UNSUPPORTED（不静默忽略）",
      intoReport.errors.some((issue) => issue.code === "PLUGIN_INTO_UNSUPPORTED"),
      intoReport.errors,
    );
  }

  // 断言 11b：rule / expr / plugin / call 同契约
  {
    const quadCommand = {
      id: "quad", permission: "p", idempotentBy: ["k"],
      slots: {
        beforeLoad: [{ call: "erp.contract-price", with: { itemId: sr("$input.k") }, into: "item" }],
        compute: [
          { expr: mb("item.unitPrice * 2"), into: "derived.viaExpr" },
          { rule: "quad.rule", into: "derived.viaRule" },
          { plugin: "special-metering" },
        ],
      },
      persist: [],
    };
    const quadRule = { id: "quad.rule", kind: "compute" as const, inputs: ["item"], expr: mb("item.unitPrice * 3") };
    const qStore = new logicCommand.MemoryCommandStore();
    const qExec = logicCommand.createCommandExecutor({
      commands: [quadCommand], rules: [quadRule], integrations: [integrationRead],
      store: qStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(qStore),
    });
    const qResult = await qExec.invoke("quad", { k: "c1" });
    check("断言 11b：expr=200 / rule=300 / plugin=1234.5 同一 derived", qResult.ok === true && qResult.data?.derived?.viaExpr === 200 && qResult.data?.derived?.viaRule === 300 && qResult.data?.derived?.amount === 1234.5, qResult.data?.derived);
  }

  // 断言 11d：afterCommit 抛错不回滚
  {
    logicCommand.registerLogicPlugin("boom", () => { throw new Error("外部系统挂了"); });
    const acCommand = {
      id: "ac.fail", permission: "p", idempotentBy: ["k"],
      slots: { afterCommit: [{ plugin: "boom" }] },
      persist: [{ kind: "insert" as const, resource: "t", values: { a: 1 } }],
    };
    const acStore = new logicCommand.MemoryCommandStore();
    const acExec = logicCommand.createCommandExecutor({
      commands: [acCommand], rules: [], integrations: [],
      store: acStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(acStore), audit: (e) => audits.push(e),
    });
    const acResult = await acExec.invoke("ac.fail", { k: "2" });
    check("断言 11d：事务已提交", acResult.ok === true && acStore.table("t").size === 1);
    check("断言 11d：失败审计可重试（retryable）", audits.at(-1)?.retryable === true && audits.at(-1)!.status === "failed", audits.at(-1));
  }

  // 断言 11e：四来源 PipelineCtx 与审计同形
  {
    for (const source of ["ui", "import", "api", "timer"] as const) {
      await executor.invoke("measurement.create", { itemId: "src", qty: 1, period: `p-${source}` }, { source, params: { taxRate: 0.06, manualThreshold: 1000 } });
    }
    const lastFour = audits.slice(-4);
    check("断言 11e：四来源全部 ok", lastFour.every((entry) => entry.status === "ok"));
    check("断言 11e：审计 source 字段齐全", JSON.stringify(lastFour.map((entry) => entry.source)) === '["ui","import","api","timer"]');
    check("断言 11e：审计同形（同字段集）", new Set(lastFour.map((entry) => Object.keys(entry).sort().join(","))).size === 1);
  }

  // 断言 11g：effect:"write" 出现在 enrich
  {
    const badCommand = {
      id: "bad.write", permission: "p", idempotentBy: ["k"],
      slots: { enrich: [{ call: "erp.push", with: { itemId: sr("$input.k") }, into: "r" }] }, persist: [],
    };
    const report11g = await validate.validateLogic(
      { rules: [], machines: [], commands: [badCommand], integrations: [integrationRead, integrationWrite] },
    );
    check("断言 11g：校验失败 INTEGRATION_EFFECT_MISMATCH", report11g.errors.some((e) => e.code === "INTEGRATION_EFFECT_MISMATCH"), report11g.errors);
    const wStore = new logicCommand.MemoryCommandStore();
    const wExec = logicCommand.createCommandExecutor({
      commands: [badCommand], rules: [], integrations: [integrationRead, integrationWrite],
      store: wStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(wStore),
    });
    const wResult = await wExec.invoke("bad.write", { k: "1" });
    check("断言 11g：运行期 CALL_EFFECT_MISMATCH 双保险", wResult.error?.code === "CALL_EFFECT_MISMATCH", wResult.error);
  }

  // 断言 11h：多步链 + when 跳过 + onError continue 无 default
  {
    const chainCommand = {
      id: "chain", permission: "p", idempotentBy: ["k"],
      slots: {
        enrich: [
          { call: "erp.contract-price", with: { itemId: sr("$input.k") }, into: "step1" },
          { call: "erp.contract-price", with: { itemId: sr("$input.k") }, into: "step2", when: mb("step1.unitPrice > 1000") },
          { expr: mb("step1.unitPrice * 2"), into: "derived.total" },
        ],
      },
      persist: [],
    };
    const report11h = await validate.validateLogic({ rules: [], machines: [], commands: [chainCommand], integrations: [integrationRead] });
    check("断言 11h：3 步链后步引用前步 → 校验通过", !report11h.errors.some((e) => e.code === "STEP_REF_DANGLING"), report11h.errors);
    const cStore = new logicCommand.MemoryCommandStore();
    const cExec = logicCommand.createCommandExecutor({
      commands: [chainCommand], rules: [], integrations: [integrationRead],
      store: cStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(cStore),
    });
    httpCalls = 0;
    const cResult = await cExec.invoke("chain", { k: "c1" });
    check("断言 11h：when 为假跳过且不发起调用（1 步实际调用）", cResult.ok === true && httpCalls === 1, { ok: cResult.ok, calls: httpCalls, total: cResult.data?.derived?.total });

    const noDefault = {
      id: "no.default", permission: "p", idempotentBy: ["k"],
      slots: { enrich: [{ call: "erp.contract-price", with: { itemId: sr("$input.k") }, into: "r", onError: "continue" as const }] }, persist: [],
    };
    const reportND = await validate.validateLogic({ rules: [], machines: [], commands: [noDefault], integrations: [integrationRead] });
    check("断言 11h：onError continue 无 default → 校验失败", reportND.errors.some((e) => e.code === "STEP_ON_ERROR_NO_DEFAULT"), reportND.errors);
  }

  // 断言 11i：预算（>8 步校验失败；超时映射 CALL_TIMEOUT）
  {
    const manyCalls = Array.from({ length: 9 }, (_, index) => ({
      call: "erp.contract-price", with: { itemId: sr("$input.k") }, into: `c${index}`,
    }));
    const budgetCommand = {
      id: "budget", permission: "p", idempotentBy: ["k"], slots: { enrich: manyCalls }, persist: [],
    };
    const reportBudget = await validate.validateLogic({ rules: [], machines: [], commands: [budgetCommand], integrations: [integrationRead] });
    check("断言 11i：9 步外部调用 → CALL_BUDGET_EXCEEDED", reportBudget.errors.some((e) => e.code === "CALL_BUDGET_EXCEEDED"), reportBudget.errors);

    // 链总耗时 > 10s（假时钟，让每次调用间隔 6s）
    let tick = 0;
    const tStore = new logicCommand.MemoryCommandStore();
    let chainExceeded = "";
    const tExec = logicCommand.createCommandExecutor({
      commands: [{ id: "t", permission: "p", idempotentBy: ["k"], slots: { enrich: [
        { call: "erp.contract-price", with: { itemId: sr("$input.k") }, into: "a" },
        { call: "erp.contract-price", with: { itemId: sr("$input.k") }, into: "b" },
      ] }, persist: [] }],
      rules: [], integrations: [integrationRead],
      store: tStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(tStore),
      now: () => { tick += 1; return Date.parse("2026-01-01T00:00:00Z") + tick * 6_000; },
      audit: (entry) => { chainExceeded = entry.error?.code ?? ""; },
    });
    await tExec.invoke("t", { k: "1" });
    check("断言 11i：链总耗时超 10s（假时钟）→ CHAIN_BUDGET_EXCEEDED", chainExceeded === "CHAIN_BUDGET_EXCEEDED", chainExceeded);

    // 单次调用超时 → CALL_TIMEOUT（runner 返回 timeout 状态）
    logicCommand.setIntegrationRunner(async () => ({ ok: false, status: "timeout", response: null }));
    const toStore = new logicCommand.MemoryCommandStore();
    const toExec = logicCommand.createCommandExecutor({
      commands: [{ id: "t3", permission: "p", idempotentBy: ["k"], slots: { enrich: [{ call: "erp.slow", with: {}, into: "a" }] }, persist: [] }],
      rules: [], integrations: [{ ...integrationRead, id: "erp.slow" }],
      store: toStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(toStore),
    });
    const toResult = await toExec.invoke("t3", { k: "1" });
    check("断言 11i：超时映射 CALL_TIMEOUT（快照已落）", toResult.error?.code === "CALL_TIMEOUT");
    logicCommand.setIntegrationRunner(async () => { httpCalls += 1; return { ok: true, status: "ok" as const, response: { data: { unitPrice: 100 } } }; });
  }

  // 断言 11k：不支持的形态被拒绝
  {
    const weird = {
      id: "weird", permission: "p", idempotentBy: ["k"],
      slots: { enrich: [{ call: "erp.contract-price", into: "a", forEach: true } as never] }, persist: [],
    };
    const reportK = await validate.validateLogic({ rules: [], machines: [], commands: [weird], integrations: [integrationRead] });
    check("断言 11k：forEach → SLOT_UNSUPPORTED_SHAPE + 替代建议", reportK.errors.some((e) => e.code === "SLOT_UNSUPPORTED_SHAPE" && e.message.includes("forEach")), reportK.errors);
  }

  // 默认无 runner：零网络快速失败
  {
    logicCommand.setIntegrationRunner(null);
    const nrStore = new logicCommand.MemoryCommandStore();
    const nrExec = logicCommand.createCommandExecutor({
      commands: [measurementCommand], rules: [overQtyRule], integrations: [integrationRead],
      store: nrStore, uowFactory: () => new logicCommand.MemoryUnitOfWork(nrStore),
    });
    const nrResult = await nrExec.invoke("measurement.create", { itemId: "c1", qty: 1, period: "no-runner" });
    check("默认无集成执行器 → 零网络快速失败（INTEGRATION_RUNNER_MISSING）", nrResult.error?.code === "INTEGRATION_RUNNER_MISSING", nrResult.error);
  }
}

// ---------------------------------------------------------------- 11l. 声明式发事件（emit）
section("11l. 命令 emit：与 persist 同一条提交落 outbox（断言 11l；纯配置项目的事件出口）");
{
  const emitCommand = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    permission: "p",
    idempotentBy: ["k"],
    slots: { compute: [{ expr: mb("input.days * 2"), into: "derived.hours" }] },
    persist: [{ kind: "insert" as const, resource: "leave_request", values: { applicant: sr("$input.k"), hours: sr("$derived.hours") } }],
    emit: [
      { name: "leave.approved", payload: { applicant: sr("$input.k"), hours: sr("$derived.hours") } },
      { name: "leave.long", payload: { hours: sr("$derived.hours") }, when: mb("derived.hours > params.longHours") },
    ],
    ...extra,
  });
  const newExec = (command: Record<string, unknown>, seed?: Record<string, Record<string, unknown>[]>) => {
    const store = new logicCommand.MemoryCommandStore(seed);
    return {
      store,
      exec: logicCommand.createCommandExecutor({
        commands: [command], rules: [], integrations: [],
        store, uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
      }),
    };
  };

  // ① 事件与写库同批落 outbox；when 为假只跳过不发
  const ok = newExec(emitCommand("leave.ok"));
  const okResult = await ok.exec.invoke("leave.ok", { k: "emp-1", days: 3 }, { params: { longHours: 8 } });
  check("断言 11l：emit 落 outbox（payload 由 $引用 解析）", okResult.ok === true && JSON.stringify(ok.store.outboxLog) === '[{"name":"leave.approved","payload":{"applicant":"emp-1","hours":6}}]', ok.store.outboxLog);
  check("断言 11l：结果里带 events（与 outbox 同源）", JSON.stringify(okResult.data?.events) === '[{"name":"leave.approved","payload":{"applicant":"emp-1","hours":6}}]', okResult.data?.events);

  // ② when 为真 → 第二个事件也发（顺序 = 声明顺序）
  const both = newExec(emitCommand("leave.both"));
  await both.exec.invoke("leave.both", { k: "emp-2", days: 5 }, { params: { longHours: 8 } });
  check("断言 11l：when 为真即发，两个事件按声明顺序", JSON.stringify(both.store.outboxLog.map((e: { name: string }) => e.name)) === '["leave.approved","leave.long"]', both.store.outboxLog);

  // ③ 引用解析不到 → 整条命令回滚：业务表零行、outbox 零事件（不发半个事件）
  const dangling = newExec(emitCommand("leave.dangling", {
    emit: [{ name: "leave.approved", payload: { hours: sr("$derived.not_there") } }],
  }));
  const danglingResult = await dangling.exec.invoke("leave.dangling", { k: "emp-3", days: 1 });
  check("断言 11l：emit 的 $引用 解析不到 → STEP_REF_DANGLING", danglingResult.ok === false && danglingResult.error?.code === "STEP_REF_DANGLING", danglingResult.error);
  check("断言 11l：报错即回滚——业务表零行、outbox 零事件", dangling.store.table("leave_request").size === 0 && dangling.store.outboxLog.length === 0, [dangling.store.table("leave_request").size, dangling.store.outboxLog.length]);

  // ④ 决策拒绝 → 主事务回滚，事件不留痕（拒绝走 onReject，与发事件是两条口）
  const rejected = newExec(emitCommand("leave.reject", { slots: { decide: mb('"manual"') }, emit: [{ name: "leave.approved" }] }));
  const rejectResult = await rejected.exec.invoke("leave.reject", { k: "emp-4", days: 1 });
  check("断言 11l：decision 拒绝 → DECISION_REJECTED 且 outbox 零事件", rejectResult.error?.code === "DECISION_REJECTED" && rejected.store.outboxLog.length === 0, [rejectResult.error, rejected.store.outboxLog]);

  // ⑤ 重放（dryRun）：事件算出来给调用方看，但绝不落 outbox（重放零持久化）
  const dry = newExec(emitCommand("leave.dry"));
  const dryResult = await dry.exec.invoke("leave.dry", { k: "emp-5", days: 3 }, { params: { longHours: 8 }, dryRun: true });
  check("断言 11l：dryRun 返回 events 但不落 outbox", dryResult.dryRun === true && (dryResult.data?.events?.length ?? 0) === 1 && dry.store.outboxLog.length === 0 && dry.store.table("leave_request").size === 0, [dryResult.data?.events, dry.store.outboxLog.length]);

  // ⑥ 两条口（插件 patch.events 与 emit）汇入同一个 enqueue，顺序=插槽先后
  logicCommand.registerLogicPlugin("emit-from-plugin", () => ({ patch: { events: [{ name: "leave.from_plugin" }] } }));
  const twoPaths = newExec(emitCommand("leave.two", {
    slots: { compute: [{ plugin: "emit-from-plugin" }, { expr: mb("input.days * 2"), into: "derived.hours" }] },
    emit: [{ name: "leave.approved", payload: { applicant: sr("$input.k") } }],
  }));
  await twoPaths.exec.invoke("leave.two", { k: "emp-6", days: 1 });
  check("断言 11l：插件 patch.events 与命令 emit 同口落库（先插槽后固定段）", JSON.stringify(twoPaths.store.outboxLog.map((e: { name: string }) => e.name)) === '["leave.from_plugin","leave.approved"]', twoPaths.store.outboxLog);

  // ⑦ 校验器：发布/订阅双向对齐 + 形态与引用检查
  const subIntegration = {
    id: "notify.push", kind: "http" as const, method: "POST" as const,
    endpoint: "https://notify.example.com/hook", effect: "write" as const,
    events: ["leave.approved", "hr.never_emitted"],
  };
  const reportL = await validate.validateLogic({
    rules: [], machines: [],
    commands: [emitCommand("leave.check", { emit: [{ name: "leave.approved", payload: { x: sr("$derived.hours") } }, { name: "leave.long", payload: { y: sr("$nope.z") }, when: mb("derived.hours > params.longHours") }] })],
    integrations: [subIntegration],
  });
  check("断言 11l：无人订阅的事件 → EVENT_NO_SUBSCRIBER 告警", reportL.warnings.some((w: { code: string }) => w.code === "EVENT_NO_SUBSCRIBER" && w.message.includes("leave.long")), reportL.warnings);
  check("断言 11l：无人发布却被订阅的事件 → EVENT_NO_PRODUCER 告警", reportL.warnings.some((w: { code: string }) => w.code === "EVENT_NO_PRODUCER" && w.message.includes("hr.never_emitted")), reportL.warnings);
  check("断言 11l：订阅且发布（leave.approved）→ 两条对齐告警都不出现", !reportL.warnings.some((w: { code: string }) => w.code.startsWith("EVENT_NO") && w.message.includes("leave.approved")));
  check("断言 11l：emit 的 $引用 指向不可用绑定 → STEP_REF_DANGLING", reportL.errors.some((e: { code: string; message: string }) => e.code === "STEP_REF_DANGLING" && e.message.includes("$nope.z")), reportL.errors);
  const reportBad = await validate.validateLogic({
    rules: [], machines: [],
    commands: [emitCommand("leave.bad_shape", { emit: [{ name: "leave.approved", then: "push", payload: { a: sr("$input.k") } } as never] })],
    integrations: [subIntegration],
  });
  check("断言 11l：emit 出现未知键 → EMIT_UNSUPPORTED_KEY（配置写了不生效要说出口）", reportBad.errors.some((e: { code: string }) => e.code === "EMIT_UNSUPPORTED_KEY"), reportBad.errors);
}

// ---------------------------------------------------------------- 12. 状态机
section("12. 状态机（断言 12）");
{
  const machineSpec = {
    id: "work-order", resource: "work_order", stateField: "status",
    states: ["draft", "pending", "approved", "rejected"],
    initial: "draft",
    transitions: [
      { from: ["draft"], event: "submit", to: "pending", guard: mb("row.completeness == 100") },
      { from: ["pending"], event: "approve", to: "approved" },
      { from: ["pending"], event: "reject", to: "rejected" },
    ],
  };
  check("availableTransitions(draft) = submit", JSON.stringify(machine.transitionEvents(machineSpec, "draft")) === '["submit"]');
  let guardReject = "";
  try {
    machine.resolveTransition(machineSpec, "draft", "submit", { row: { completeness: 50 } });
  } catch (error) {
    guardReject = error instanceof Error ? error.message : String(error);
  }
  check("guard 未通过 → 拒绝", guardReject.includes("guard"), guardReject);
  check("guard 通过 → pending", machine.resolveTransition(machineSpec, "draft", "submit", { row: { completeness: 100 } }).to === "pending");
  let invalid = "";
  try {
    machine.resolveTransition(machineSpec, "approved", "submit", {});
  } catch (error) {
    invalid = error instanceof Error ? error.message : String(error);
  }
  check("from/event 不匹配 → 拒绝", invalid.includes("不允许"), invalid);

  const badMachine = {
    id: "bad-m", resource: "r", stateField: "s",
    states: ["a", "b", "c"], initial: "a",
    transitions: [{ from: ["a"], event: "go", to: "b" }],
  };
  const report12 = await validate.validateLogic({ rules: [], machines: [badMachine], commands: [], integrations: [] });
  check("不可达状态被报告", report12.errors.some((e) => e.code === "MACHINE_UNREACHABLE"), report12.errors);
  check("无出边状态被报告（warning）", report12.warnings.filter((w) => w.code === "MACHINE_NO_OUTGOING").length === 2, report12.warnings);
  const badFrom = {
    id: "bad-from", resource: "r", stateField: "s", states: ["a"], initial: "a",
    transitions: [{ from: ["zz"], event: "go", to: "a" }],
  };
  const reportFrom = await validate.validateLogic({ rules: [], machines: [badFrom], commands: [], integrations: [] });
  check("from 不在 states → MACHINE_TRANSITION_INVALID", reportFrom.errors.some((e) => e.code === "MACHINE_TRANSITION_INVALID"), reportFrom.errors);
}

// ---------------------------------------------------------------- 12b. 命令 transition
section("12b. 命令 transition：状态机权威流转接进命令管道（断言 11m）");
{
  const leaveMachine = {
    id: "leave-machine", resource: "leave_request", stateField: "status",
    states: ["pending", "approved", "rejected"],
    initial: "pending",
    transitions: [
      { from: ["pending"], event: "approve", to: "approved" },
      { from: ["pending"], event: "reject", to: "rejected" },
    ],
  };
  const approveCommand = {
    id: "leave.approve", permission: null, idempotentBy: ["id"],
    slots: {},
    persist: [{ kind: "update", resource: "leave_request", id: sr("$input.id"), values: { approver: sr("$input.approver") } }],
    transition: { machine: "leave-machine", event: "approve", id: sr("$input.id") },
  };
  const newTxExec = (command: Record<string, unknown>, machines: unknown[], seed?: Record<string, Record<string, unknown>[]>) => {
    const store = new logicCommand.MemoryCommandStore(seed);
    return {
      store,
      exec: logicCommand.createCommandExecutor({
        commands: [command] as never[], rules: [], integrations: [], machines: machines as never[],
        store, uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
      }),
    };
  };
  const seed = { leave_request: [{ id: "lv-1", applicant: "emp-1", days: 2, status: "pending" }] };

  // ① 合法流转：状态由流转写入（persist 没写 status），业务字段照常写、patches 可审计
  const good = newTxExec(approveCommand, [leaveMachine], seed);
  const goodResult = await good.exec.invoke("leave.approve", { id: "lv-1", approver: "boss" });
  const goodRow = good.store.table("leave_request").get("lv-1");
  check("断言 11m：合法流转 → 状态写成 approved", goodResult.ok === true && goodRow?.status === "approved", [goodResult.error, goodRow]);
  check("断言 11m：persist 的业务字段照常写入（approver）", goodRow?.approver === "boss", goodRow);
  check(
    "断言 11m：状态写入进 patches（审计可见，与业务写同一条提交）",
    Array.isArray(goodResult.data?.patches) && goodResult.data.patches.some((p: { resource: string; values?: Record<string, unknown> }) => p.resource === "leave_request" && p.values?.status === "approved"),
    goodResult.data?.patches,
  );

  const completedMachine = { ...leaveMachine, completedAt: { field: "completed_at", states: ["approved"] } };
  const completed = newTxExec(approveCommand, [completedMachine], seed);
  const completedResult = await completed.exec.invoke("leave.approve", { id: "lv-1", approver: "boss" });
  check("G9：流转进入完成态自动写 completed_at", completedResult.ok === true && typeof completed.store.table("leave_request").get("lv-1")?.completed_at === "string", completed.store.table("leave_request").get("lv-1"));

  // ② guard 不过 → TRANSITION_ILLEGAL，且校验在 persist 之前（业务值一个都没写）
  const guardMachine = {
    ...leaveMachine,
    transitions: [{ from: ["pending"], event: "approve", to: "approved", guard: mb("row.days <= 1") }, leaveMachine.transitions[1]!],
  };
  const guarded = newTxExec(approveCommand, [guardMachine], seed);
  const guardedResult = await guarded.exec.invoke("leave.approve", { id: "lv-1", approver: "boss" });
  check("断言 11m：guard 不过 → TRANSITION_ILLEGAL", guardedResult.ok === false && guardedResult.error?.code === "TRANSITION_ILLEGAL", guardedResult.error);
  check("断言 11m：guard 拒绝后 approver 也没写（fail-fast 在 persist 之前）", guarded.store.table("leave_request").get("lv-1")?.approver === undefined, guarded.store.table("leave_request").get("lv-1"));

  // ③ 终态再流转（from/event 不匹配）→ TRANSITION_ILLEGAL
  const done = { leave_request: [{ id: "lv-2", status: "approved", days: 2 }] };
  const again = newTxExec(approveCommand, [leaveMachine], done);
  const againResult = await again.exec.invoke("leave.approve", { id: "lv-2", approver: "boss" });
  check("断言 11m：终态再流转 → TRANSITION_ILLEGAL", againResult.ok === false && againResult.error?.code === "TRANSITION_ILLEGAL", againResult.error);

  // ④ 目标行不存在 / 状态机未注册
  const missing = newTxExec(approveCommand, [leaveMachine], seed);
  const missingResult = await missing.exec.invoke("leave.approve", { id: "nope", approver: "boss" });
  check("断言 11m：目标行不存在 → TRANSITION_ROW_MISSING", missingResult.ok === false && missingResult.error?.code === "TRANSITION_ROW_MISSING", missingResult.error);
  const unregistered = newTxExec(approveCommand, [], seed);
  const unregisteredResult = await unregistered.exec.invoke("leave.approve", { id: "lv-1", approver: "boss" });
  check("断言 11m：状态机未注册 → MACHINE_REF_MISSING", unregisteredResult.ok === false && unregisteredResult.error?.code === "MACHINE_REF_MISSING", unregisteredResult.error);

  // ⑤ 校验器：引用不对齐 / batch 互斥 / persist 写状态字段
  const reportT = await validate.validateLogic({
    rules: [],
    machines: [leaveMachine],
    commands: [
      { ...approveCommand, id: "c.bad-machine", transition: { machine: "no-such", event: "approve", id: sr("$input.id") } },
      { ...approveCommand, id: "c.bad-event", transition: { machine: "leave-machine", event: "nope", id: sr("$input.id") } },
      { ...approveCommand, id: "c.state-in-persist", persist: [{ kind: "update", resource: "leave_request", id: sr("$input.id"), values: { status: sr("$input.to") } }] },
      { ...approveCommand, id: "c.batch-transition", batch: { model: "leave_request", steps: [], persist: [] }, persist: [] },
    ] as never[],
    integrations: [],
  });
  check("断言 11m：transition.machine 不存在 → MACHINE_REF_MISSING", reportT.errors.some((e) => e.code === "MACHINE_REF_MISSING" && e.at.includes("c.bad-machine")), reportT.errors);
  check("断言 11m：transition.event 非法 → MACHINE_EVENT_ILLEGAL", reportT.errors.some((e) => e.code === "MACHINE_EVENT_ILLEGAL" && e.at.includes("c.bad-event")), reportT.errors);
  check("断言 11m：persist 写状态字段 → MACHINE_STATE_FIELD_IN_PERSIST", reportT.errors.some((e) => e.code === "MACHINE_STATE_FIELD_IN_PERSIST" && e.at.includes("c.state-in-persist")), reportT.errors);
  check("断言 11m：batch + transition → MACHINE_BATCH_UNSUPPORTED", reportT.errors.some((e) => e.code === "MACHINE_BATCH_UNSUPPORTED" && e.at.includes("c.batch-transition")), reportT.errors);
}

// ---------------------------------------------------------------- 13. 写门禁（沿用第 0 层）
section("13. 命令在未接入执行器时零副作用（断言 13 的命令侧）");
{
  const { createSpecRuntime } = await import(`${coreSrc}/spec/runtime.ts`);
  const { QueryClient } = await import("@tanstack/query-core");
  const stateChanges: string[] = [];
  const runtime = createSpecRuntime({
    spec: { version: 2, id: "t", title: "t", root: "a", elements: { a: { type: "div" } } },
    queryClient: new QueryClient(),
    runCommand: undefined,
  });
  const stateBefore = JSON.stringify(runtime.getState());
  await runtime.run([{ kind: "command.invoke", command: "measurement.create", input: { itemId: "x" }, into: "/result" }]);
  check("未注入 runCommand：状态不变（零副作用）", JSON.stringify(runtime.getState()) === stateBefore, runtime.getState());
  check("未注入 runCommand：日志记录拒绝原因", runtime.getLog().some((line) => line.includes("未接入命令执行器")), runtime.getLog());
  void stateChanges;
}

// ---------------------------------------------------------------- 13b. 反馈通道分界（business-logic.md §3.2.4）
section("13b. 运行时反馈通道：平台/规格层错误打标进 console，业务错误保持页面 toast");
{
  const { createSpecRuntime } = await import(`${coreSrc}/spec/runtime.ts`);
  const { isPlatformIssue } = await import(`${coreSrc}/errors/messages.ts`);
  const { QueryClient } = await import("@tanstack/query-core");

  // a) 写门禁拒绝（数据源不在可写名单）→ 平台层问题 → 打标（renderer 分流 console，不弹业务界面）
  const gateSeen: unknown[] = [];
  const gateRuntime = createSpecRuntime({
    spec: { version: 2, id: "t", title: "t", root: "a", elements: { a: { type: "div" } } },
    queryClient: new QueryClient(),
    isWritableDataSource: () => false,
    onError: (error) => gateSeen.push(error),
  });
  await gateRuntime.run([{ kind: "resource.create", dataSource: "pg", resource: "t", values: { a: 1 } }]);
  check("写门禁拒绝 → platformIssue 打标（页面不弹，console 排障）", gateSeen.length === 1 && isPlatformIssue(gateSeen[0]), gateSeen);

  // b) $expr/spec 形状错误 → 规格层问题 → 打标
  const exprSeen: unknown[] = [];
  const exprRuntime = createSpecRuntime({
    spec: { version: 2, id: "t", title: "t", root: "a", elements: { a: { type: "div" } } },
    queryClient: new QueryClient(),
    onError: (error) => exprSeen.push(error),
  });
  await exprRuntime.run([{ kind: "state.set", path: "x", value: { $expr: "" } }]);
  check("$expr 求值/spec 形状错误 → platformIssue 打标", exprSeen.length === 1 && isPlatformIssue(exprSeen[0]), exprSeen);

  // c) 命令业务拒绝 → 用户动作的结果 → 不打标（保持页面 toast，人话映射不变）
  const bizSeen: unknown[] = [];
  const bizRuntime = createSpecRuntime({
    spec: { version: 2, id: "t", title: "t", root: "a", elements: { a: { type: "div" } } },
    queryClient: new QueryClient(),
    runCommand: async () => ({ ok: false, error: { code: "BIZ_NO", message: "库存不足" } }),
    onError: (error) => bizSeen.push(error),
  });
  await bizRuntime.run([{ kind: "command.invoke", command: "stock.check", input: {} }]);
  check(
    "命令业务拒绝 → 不打标（保持页面 toast）",
    bizSeen.length === 1 && !isPlatformIssue(bizSeen[0]) && (bizSeen[0] as Error).message === "库存不足",
    bizSeen,
  );
}

// ---------------------------------------------------------------- 14. 失配检测
section("14. base 升级后的 override 失配（断言 14）");
{
  const base = { rules: [inletRule], machines: [], commands: [], integrations: [] };
  const mismatch = merge.resolveLogic(base, [{ layer: "project", kind: "rule", op: "merge", spec: { id: "deleted-rule", note: "x" } }]);
  check("指向已删除 id → OVERRIDE_TARGET_MISSING", mismatch.mismatches.some((m) => m.code === "OVERRIDE_TARGET_MISSING"));
  const report14 = await validate.validateLogic(base, { mismatches: mismatch.mismatches });
  check("失配进入 validateLogic 报告", report14.errors.some((e) => e.code === "OVERRIDE_TARGET_MISSING"), report14.errors);
  check("diffLogic 能比较两份 bundle", logicDiff.diffLogic(base, { ...base, rules: [{ ...inletRule, note: "changed" }] }).length === 1);
}

// ---------------------------------------------------------------- 14b. 乐观锁 CAS（enterprise-hardening.md §2）
section("14b. 乐观锁 CAS：stale version 必拒（VERSION_CONFLICT）");
{
  // 幂等键用唯一 reqId：幂等语义不能吃掉 CAS 测试（同键第二次调用会走 replay）
  const casCommand = {
    id: "cas.update",
    permission: "biz.cas.update",
    idempotentBy: ["reqId"],
    slots: {},
    persist: [
      {
        kind: "update" as const,
        resource: "t",
        id: sr("$input.targetId"),
        values: { qty: sr("$input.qty") },
        ifVersion: sr("$input.expectedVersion"),
      },
    ],
  };
  const casStore = new logicCommand.MemoryCommandStore({ t: [{ id: "k1", qty: 1, label: "seed" }] });
  const casExecutor = logicCommand.createCommandExecutor({
    commands: [casCommand as never],
    rules: [],
    integrations: [],
    store: casStore,
    uowFactory: () => new logicCommand.MemoryUnitOfWork(casStore),
    audit: () => {},
  });
  const rowsOf = (): Array<Record<string, unknown>> => [...(casStore as unknown as { tables: Map<string, Map<string, Record<string, unknown>>> }).tables.get("t")!.values()];
  const versionsOf = (id: string): number =>
    (casStore as unknown as { versionOf: (r: string, i: string) => number }).versionOf("t", id);
  const invoke = (reqId: string, expectedVersion: number, qty: number) =>
    casExecutor.invoke("cas.update", { reqId, targetId: "k1", qty, expectedVersion }, { params: {} });

  // 成功路径：期望版本 1 === 当前 1 → 落库、版本 1→2
  const okRun = await invoke("r1", 1, 7);
  check("CAS 成功：版本 1→2、值落库", okRun.ok === true && versionsOf("k1") === 2 && rowsOf().find((row) => row.id === "k1")?.qty === 7, rowsOf());
  // load 合并 version（beforeLoad 受控读可引用）
  const loaded = await casStore.load("t", "k1");
  check("load 返回行携带 version 字段", loaded?.version === 2, loaded);

  // stale：期望版本 1，当前 2 → VERSION_CONFLICT、零写入、审计 failed
  const stale = await invoke("r2", 1, 99);
  check("stale version → VERSION_CONFLICT（可读错误码）", stale.ok === false && stale.error?.code === "VERSION_CONFLICT", stale.error);
  check("冲突零写入（值不变）", rowsOf().find((row) => row.id === "k1")?.qty === 7 && versionsOf("k1") === 2, rowsOf());

  // 正确版本再成功：2→3
  const retry = await invoke("r3", 2, 8);
  check("正确版本重试成功：版本 2→3", retry.ok === true && versionsOf("k1") === 3, versionsOf("k1"));

  // 冲突错误形状（isBiz 识别 → 结构化返回而非异常逃逸）
  check("VERSION_CONFLICT 是结构化 BizError", stale.error !== undefined && typeof stale.error.code === "string" && stale.error.message.includes("乐观锁"));

  // 无 ifVersion：行为不变（最后写胜出）
  const noCas = {
    ...casCommand,
    id: "cas.nocas",
    // G8 护栏落地后，idempotentBy 引用的键必须在 input 里可解析——本命令按业务键 k 幂等（k 在入参里）
    idempotentBy: ["k"],
    persist: [{ kind: "insert" as const, resource: "t2", values: { k: sr("$input.k"), qty: sr("$input.qty") } }],
  };
  const nocasStore = new logicCommand.MemoryCommandStore({});
  const nocasExecutor = logicCommand.createCommandExecutor({
    commands: [noCas as never],
    rules: [],
    integrations: [],
    store: nocasStore,
    uowFactory: () => new logicCommand.MemoryUnitOfWork(nocasStore),
    audit: () => {},
  });
  const r1 = await nocasExecutor.invoke("cas.nocas", { k: "a", qty: 1 }, { params: {} });
  check("无 ifVersion：行为不变（最后写胜出，不引入额外门禁）", r1.ok === true);
}

// ---------------------------------------------------------------- 15/16. 单例与同一 wasm
section("15/16. 单一权威执行位置 + 三端同一 wasm（断言 15/16）");
{
  check("断言 16：vendor wasm sha256 = 内核常量 = 加载后内核哈希", (await bridge.loadKernel()).sha256 === kernel.MBEL_WASM_SHA256);
  const dup = await import(`${coreSrc}/logic/command.ts`);
  let dupCmd = "";
  try {
    dup.registerLogicPlugin("boom", () => undefined);
  } catch (error) {
    dupCmd = error instanceof Error ? error.message : String(error);
  }
  check("断言 15：同一逻辑重复注册被拒", dupCmd.includes("重复注册"), dupCmd);
}

// ---------------------------------------------------------------- 17. core 依赖纪律
section("17. core 依赖纪律：R6a/R6b + wasm seam（断言 17）");
{
  const out = execFileSync(process.execPath, [`${root}/scripts/check-boundaries.mjs`, "--strict"], { encoding: "utf8" });
  check("check:boundaries --strict 全绿（含 R6a/R6b/wasm seam）", out.includes("合计违规：0 处"), out.split("\n").slice(-4));
  // headless 之后只剩 workbench 一个前端产物（studio 已删除）
  const viteWorkbench = readFileSync(`${root}/modu-workbench/vite.config.ts`, "utf8");
  check("workbench vite 显式 assetsInclude wasm（§12.2）", viteWorkbench.includes('"**/*.wasm"'));
  // MIME 表已抽到 staticFiles.ts（hub / serve 托管形态 A 共用）：断言查共享表本身，
  // 再查 hub 是否真的走 contentTypeOf —— 只查 hub.ts 字面量会在抽表后变成永远红的假闸门。
  const staticFiles = readFileSync(`${root}/modu-server/src/staticFiles.ts`, "utf8");
  const hub = readFileSync(`${root}/modu-server/src/hub.ts`, "utf8");
  check("hub 静态服务 .wasm → application/wasm（§12.2）", staticFiles.includes('".wasm": "application/wasm"') && hub.includes("contentTypeOf"));
}


// ---------------------------------------------------------------- 18. batch：从表读一批 → 逐行求值 → 写结果
section("18. batch 命令：读一批行、逐行求值、写结果（同事务）");
{
  const batchRule = {
    id: "gate", kind: "judge", inputs: ["row"], needs: ["asset"],
    rules: [
      { when: "row.flag == true", then: { level: "true" } },
      { when: "row.flag == false", then: { level: "false" } },
    ],
    default: { level: "UNKNOWN" },
  };
  const batchCommand = {
    id: "batch.compute", permission: "p", idempotentBy: [] as string[],
    slots: { decide: [{ expr: mb('"auto"'), into: "decision" }] },
    persist: [] as never[],
    batch: {
      model: "snap",
      filter: { data_date: "2026-10-30" },
      orderBy: "id",
      shape: { row: { flag: "$item.flag" }, freshness: { level: mb('"fresh"') } },
      header: [{ expr: mb("today"), into: "derived.today" }],
      steps: [{ rule: "gate", with: { row: "$row", freshness: "$freshness" }, into: "derived.gate" }],
      reset: { model: "verdict", filter: { data_date: "2026-10-30" } },
      persist: [
        { kind: "insert" as const, resource: "modu_app.verdict", values: {
          data_date: "$item.data_date", rule_id: "gate", level: "$derived.gate.level", today: "$derived.today",
        } },
      ],
    },
  };
  const report = await validate.validateLogic({ rules: [batchRule], machines: [], commands: [batchCommand as never], integrations: [] }, { models: new Set(["snap", "verdict"]) });
  check("batch：合法声明通过校验（含 model 存在性）", report.errors.length === 0, report.errors);
  const reportMissing = await validate.validateLogic({ rules: [batchRule], machines: [], commands: [batchCommand as never], integrations: [] }, { models: new Set(["verdict"]) });
  check("batch：model 不存在 → BATCH_MODEL_MISSING", reportMissing.errors.some((e) => e.code === "BATCH_MODEL_MISSING"), reportMissing.errors);
  const reportBoth = await validate.validateLogic({ rules: [batchRule], machines: [], commands: [{ ...batchCommand, persist: [{ kind: "insert", resource: "modu_app.verdict", values: {} }] } as never], integrations: [] }, { models: new Set(["snap", "verdict"]) });
  check("batch：同时声明 persist → BATCH_AND_PERSIST", reportBoth.errors.some((e) => e.code === "BATCH_AND_PERSIST"), reportBoth.errors);

  const store = new logicCommand.MemoryCommandStore();
  const seed = store.table("modu_app.snap");
  seed.set("1", { id: "1", data_date: "2026-10-30", flag: true });
  seed.set("2", { id: "2", data_date: "2026-10-30", flag: false });
  const verdict = store.table("modu_app.verdict");
  verdict.set("old", { id: "old", data_date: "2026-10-30", rule_id: "gate", level: "UNKNOWN" });
  const exec = logicCommand.createCommandExecutor({
    commands: [batchCommand as never], rules: [batchRule as never], integrations: [],
    store, uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
    batchReader: async ({ model, filter, limit }) => {
      const rows = [...(store.table(`modu_app.${model}`)?.values() ?? [])];
      const filtered = rows.filter((row) => Object.entries(filter).every(([key, value]) => value === "@latest" || row[key] === value));
      return filtered.slice(0, limit ?? 5000);
    },
  });
  const result = await exec.invoke("batch.compute", {}, { today: "2026-11-17" });
  check("batch：命令成功并报告处理行数", result.ok === true && (result.data as { batch?: { rows: number } })?.batch?.rows === 2, result);
  const written = [...store.table("modu_app.verdict").values()].filter((row) => row.id !== "old");
  check("batch header：$today 全批算一次并写入每行", written.length === 2 && written.every((row) => row.today === "2026-11-17"), written);
  check("batch：逐行写入 2 条结果", written.length === 2, written);
  check("batch：reset 删掉旧结果再写（不留脏行）", !store.table("modu_app.verdict").has("old"));
  check("batch：逐行求值结果正确（true/false）", written.map((row) => row.level).sort().join(",") === "false,true", written);

  // 空 idempotentBy（batch 允许）不能退化成常量幂等键：否则同进程第二次调用直接 replay，
  // 日调度第二天跑的还是上一数据日的结果、且什么都不写（页面永远停在第一天）。
  const rerun = await exec.invoke("batch.compute", {});
  const runStatuses = exec.runs().filter((entry) => entry.command === "batch.compute").map((entry) => entry.status);
  check("batch：空 idempotentBy 第二次调用仍真正执行（审计 ok,ok 而不是 ok,replay）", rerun.ok === true && runStatuses.join(",") === "ok,ok", runStatuses);
  check("batch：重跑后结果仍是 2 行（reset 先删再写，不留重复）", [...store.table("modu_app.verdict").values()].filter((row) => row.id !== "old").length === 2, [...store.table("modu_app.verdict").keys()]);
}

// ---------------------------------------------------------------- 18b. batch.prev：上一份历史
section("18b. batch.prev：上一份历史 → $prev（一次读全、按键对齐、无历史给空对象）");
{
  /**
   * fixture：2026-10-29 有 A/B 两行；2026-10-30 有 A/B/C 三行。
   * A/B 的上一份历史在 10-29，C 是当日新增 → 无历史（不能补造，也不能折成 false）。
   */
  const prevRule = {
    id: "prev-gate", kind: "judge", inputs: ["row", "prev"],
    rules: [
      { when: '!(("tm") in (prev))', then: { level: "none" } },
      { when: '((prev)["tm"]) == ((row)["tm"])', then: { level: "match" } },
    ],
    default: { level: "mismatch" },
  };
  const makeBatchCommand = (overrides: Record<string, unknown> = {}) => ({
    id: "batch.prev",
    permission: "p",
    idempotentBy: [] as string[],
    slots: { decide: [{ expr: mb('"auto"'), into: "decision" }] },
    persist: [] as never[],
    batch: {
      model: "snap",
      filter: { data_date: "2026-10-30" },
      orderBy: "id",
      shape: { row: { tm: "$item.tm_id", flag: "$item.flag" } },
      prev: { matchBy: "tm_id", dateColumn: "data_date", shapeKey: "row" },
      steps: [{ rule: "prev-gate", with: { row: "$row", prev: "$prev" }, into: "derived.gate" }],
      persist: [
        { kind: "insert" as const, resource: "modu_app.out", values: { tm_id: "$item.tm_id", level: "$derived.gate.level" } },
      ],
      ...overrides,
    },
  });
  /** 与平台 batchReader 同口径的 stub：@latest = 该列最大值 */
  const readerOf = (store: InstanceType<typeof logicCommand.MemoryCommandStore>) =>
    async ({ model, filter, limit }: { model: string; filter: Record<string, unknown>; limit?: number }) => {
      let rows = [...(store.table(`modu_app.${model}`)?.values() ?? [])];
      for (const [key, value] of Object.entries(filter)) {
        if (value === "@latest") {
          const max = rows.map((row) => row[key]).sort().at(-1);
          rows = rows.filter((row) => row[key] === max);
        } else {
          rows = rows.filter((row) => row[key] === value);
        }
      }
      return rows.slice(0, limit ?? 5000);
    };
  /** 与 logicService.batchPrevReader 同语义的 stub：每个 matchBy 键各取严格早于 before 的最近一行 */
  const prevReaderOf = (
    store: InstanceType<typeof logicCommand.MemoryCommandStore>,
    counter: { calls: number; before?: unknown },
  ) =>
    async ({ model, matchBy, dateColumn, before, limit }: { model: string; matchBy: string; dateColumn: string; before: unknown; limit?: number }) => {
      counter.calls += 1;
      counter.before = before;
      const byKey = new Map<string, Record<string, unknown>>();
      for (const row of [...(store.table(`modu_app.${model}`)?.values() ?? [])]) {
        if (!(String(row[dateColumn]) < String(before))) continue;
        const key = String(row[matchBy]);
        const existing = byKey.get(key);
        if (!existing || String(row[dateColumn]) > String(existing[dateColumn])) byKey.set(key, row);
      }
      return [...byKey.values()].slice(0, limit ?? 5000);
    };
  const seedStore = (): InstanceType<typeof logicCommand.MemoryCommandStore> => {
    const store = new logicCommand.MemoryCommandStore();
    const table = store.table("modu_app.snap");
    table.set("a-0929", { id: "a-0929", data_date: "2026-10-29", tm_id: "A", flag: 1 });
    table.set("b-0929", { id: "b-0929", data_date: "2026-10-29", tm_id: "B", flag: 0 });
    table.set("a-1030", { id: "a-1030", data_date: "2026-10-30", tm_id: "A", flag: 1 });
    table.set("b-1030", { id: "b-1030", data_date: "2026-10-30", tm_id: "B", flag: 0 });
    table.set("c-1030", { id: "c-1030", data_date: "2026-10-30", tm_id: "C", flag: 1 });
    return store;
  };
  /** 原始行口径（不声明 shapeKey）用：直接查表列名在不在 prev 里 */
  const rawPresenceRule = {
    id: "prev-raw", kind: "judge", inputs: ["prev"],
    rules: [
      { when: '!(("tm_id") in (prev))', then: { level: "none" } },
      { when: '("tm_id") in (prev)', then: { level: "raw" } },
    ],
    default: { level: "none" },
  };
  const executorWith = (
    store: InstanceType<typeof logicCommand.MemoryCommandStore>,
    extra: Record<string, unknown>,
    commands: unknown[] = [makeBatchCommand()],
    rules: unknown[] = [prevRule],
  ) =>
    logicCommand.createCommandExecutor({
      commands: commands as never,
      rules: rules as never,
      integrations: [],
      store,
      uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
      batchReader: readerOf(store),
      ...extra,
    });

  // ① 有历史的行取到上一份，无历史的行给空对象
  const store = seedStore();
  const counter = { calls: 0, before: undefined as unknown };
  const result = await executorWith(store, { batchPrevReader: prevReaderOf(store, counter) }).invoke("batch.prev", {});
  const levelByTm: Record<string, unknown> = Object.fromEntries(
    [...store.table("modu_app.out").values()].map((row) => [String(row.tm_id), row.level]),
  );
  check("batch.prev：命令成功并写 3 行", result.ok === true && store.table("modu_app.out").size === 3, { ok: result.ok, error: result.error });
  check("batch.prev：A/B 取到 2026-10-29 的对应行（prev.tm == row.tm）", levelByTm.A === "match" && levelByTm.B === "match", levelByTm);
  check("batch.prev：C 当日新增、无历史 → $prev 为空对象（规则端 x in prev == false）", levelByTm.C === "none", levelByTm);
  check("batch.prev：读取器只被调用一次（一次读全，不逐行 N+1）", counter.calls === 1, counter.calls);
  check("batch.prev：before 取 filter 里的数据日（2026-10-30）", counter.before === "2026-10-30", counter.before);

  // ② 不声明 shapeKey：$prev 是原始行（列名保持表结构）
  {
    const rawStore = seedStore();
    const rawCounter = { calls: 0, before: undefined as unknown };
    const rawCommand = makeBatchCommand({
      prev: { matchBy: "tm_id", dateColumn: "data_date" },
      steps: [{ rule: "prev-raw", with: { prev: "$prev" }, into: "derived.gate" }],
      persist: [{ kind: "insert", resource: "modu_app.out2", values: { tm_id: "$item.tm_id", level: "$derived.gate.level" } }],
    });
    const rawResult = await executorWith(rawStore, { batchPrevReader: prevReaderOf(rawStore, rawCounter) }, [rawCommand], [rawPresenceRule]).invoke("batch.prev", {});
    const rawLevels = Object.fromEntries([...rawStore.table("modu_app.out2").values()].map((row) => [String(row.tm_id), row.level]));
    check(
      "batch.prev：未声明 shapeKey 时 $prev 是原始行（A/B 有 tm_id 列 → raw；C 无历史 → none）",
      rawResult.ok === true && rawLevels.A === "raw" && rawLevels.B === "raw" && rawLevels.C === "none",
      { ok: rawResult.ok, rawLevels, error: rawResult.error },
    );
  }

  // ③ 未注入 batchPrevReader → 结构化错误
  {
    const noReaderStore = seedStore();
    const noReader = await executorWith(noReaderStore, {}).invoke("batch.prev", {});
    check("batch.prev：未注入读取器 → BATCH_PREV_UNSUPPORTED", noReader.ok === false && noReader.error?.code === "BATCH_PREV_UNSUPPORTED", noReader.error);
  }

  // ④ 没有更早历史（第一天）→ 全部空 prev，不报错
  {
    const firstDayStore = new logicCommand.MemoryCommandStore();
    const table = firstDayStore.table("modu_app.snap");
    table.set("a", { id: "a", data_date: "2026-10-30", tm_id: "A", flag: 1 });
    table.set("b", { id: "b", data_date: "2026-10-30", tm_id: "B", flag: 0 });
    const firstCounter = { calls: 0, before: undefined as unknown };
    const firstResult = await executorWith(firstDayStore, { batchPrevReader: prevReaderOf(firstDayStore, firstCounter) }).invoke("batch.prev", {});
    const levels = [...firstDayStore.table("modu_app.out").values()].map((row) => row.level);
    check("batch.prev：第一天没有历史 → 全部空 prev（none），命令不报错", firstResult.ok === true && levels.join(",") === "none,none", { ok: firstResult.ok, levels, error: firstResult.error });
  }

  // ⑤ filter 用 @latest 时必须回落到首行日期（不能把 "@latest" 当日期传下去）
  {
    const latestStore = seedStore();
    const latestCounter = { calls: 0, before: undefined as unknown };
    const latestCommand = makeBatchCommand({ filter: { data_date: "@latest" } });
    const latestResult = await executorWith(latestStore, { batchPrevReader: prevReaderOf(latestStore, latestCounter) }, [latestCommand]).invoke("batch.prev", {});
    check("batch.prev：filter @latest → before 用首行日期（2026-10-30），不传哨兵", latestCounter.before === "2026-10-30", latestCounter.before);
    check("batch.prev：@latest 下仍能取到历史（A/B match、C none）", latestResult.ok === true && [...latestStore.table("modu_app.out").values()].map((row) => row.level).sort().join(",") === "match,match,none", latestResult.error);
  }

  // ⑥ 取不到基准日期 → BATCH_PREV_NO_DATE
  {
    const noDateStore = new logicCommand.MemoryCommandStore();
    noDateStore.table("modu_app.snap").set("x", { id: "x", tm_id: "A", flag: 1 });
    const noDateCommand = makeBatchCommand({ filter: {} });
    const noDateCounter = { calls: 0, before: undefined as unknown };
    const noDateResult = await executorWith(noDateStore, { batchPrevReader: prevReaderOf(noDateStore, noDateCounter) }, [noDateCommand]).invoke("batch.prev", {});
    check("batch.prev：行内没有数据日列且 filter 未指定 → BATCH_PREV_NO_DATE", noDateResult.ok === false && noDateResult.error?.code === "BATCH_PREV_NO_DATE", noDateResult.error);
    check("batch.prev：取不到日期时绝不调用读取器", noDateCounter.calls === 0, noDateCounter.calls);
  }

  // ⑦ 校验器：prev 写坏必须报错
  {
    const models = new Set(["snap", "out"]);
    const reportModel = await validate.validateLogic(
      { rules: [prevRule], machines: [], commands: [makeBatchCommand({ prev: { model: "ghost" } }) as never], integrations: [] },
      { models },
    );
    check("batch.prev：prev.model 不在 models → BATCH_PREV_MODEL_MISSING", reportModel.errors.some((e) => e.code === "BATCH_PREV_MODEL_MISSING"), reportModel.errors);
    const reportKey = await validate.validateLogic(
      { rules: [prevRule], machines: [], commands: [makeBatchCommand({ prev: { matchBy: "" } }) as never], integrations: [] },
      { models },
    );
    check("batch.prev：matchBy 空串 → BATCH_PREV_KEY", reportKey.errors.some((e) => e.code === "BATCH_PREV_KEY"), reportKey.errors);
    const reportShape = await validate.validateLogic(
      { rules: [prevRule], machines: [], commands: [makeBatchCommand({ prev: { shapeKey: "ghost" } }) as never], integrations: [] },
      { models },
    );
    check("batch.prev：shapeKey 指向不存在的 shape → BATCH_PREV_SHAPE_MISSING", reportShape.errors.some((e) => e.code === "BATCH_PREV_SHAPE_MISSING"), reportShape.errors);
    const reportOk = await validate.validateLogic(
      { rules: [prevRule], machines: [], commands: [makeBatchCommand() as never], integrations: [] },
      { models },
    );
    check("batch.prev：合法 prev 声明通过校验（零错误）", reportOk.errors.length === 0, reportOk.errors);
  }
}

// ---------------------------------------------------------------- 18c. 发号模板 token：mm / 本地时钟
section("18c. 发号模板 token：mm 渲染分钟、HH 取本地时钟、命令级与 batch 号面一致");
{
  const numbering = await import(`${coreSrc}/logic/numbering.ts`);
  // 1) mm 是 token，不是字面文本；周期仍由 HH 推导（mm 不额外分桶）
  const parsed = numbering.parseNumberFormat("YP-YYYYMMDDHHmm-###");
  check("numbering：mm 被识别为分钟 token（此前原样落进号面 YP-…00mm-001）", parsed.ok && parsed.format.hasMinute === true, parsed);
  check("numbering：含 mm 的模板周期仍是 hour（分钟不参与分桶）", parsed.ok && parsed.format.period === "hour", parsed.ok && parsed.format.period);
  const at = new Date(2026, 11, 3, 8, 5); // 本地 2026-12-03 08:05
  check(
    "numbering：渲染分钟与本地小时（08:05 → 0805，不是 UTC 的 0005）",
    numbering.renderNumber(parsed.format, at, 1) === "YP-202612030805-001",
    numbering.renderNumber(parsed.format, at, 1),
  );
  check("numbering：mm 没有 HH → 解析期拒绝（时间不完整）", (() => {
    const bad = numbering.parseNumberFormat("X-mm-###");
    return bad.ok === false && bad.error.includes("mm");
  })());
  check("numbering：numberSample 预览与发号同一渲染器（含 mm）", numbering.sampleNumber("YP-YYYYMMDDHHmm-###", at) === "YP-202612030805-001", numbering.sampleNumber("YP-YYYYMMDDHHmm-###", at));

  // 2) 命令级 sequence 与 batch sequence 对同一模板必须给出同一号面
  //    （两者共用 applyPersistSteps；这里钉住「不是两套渲染器」）
  const fmtInput = "YP-YYYYMMDDHHmm-###";
  const atInput = "2026-12-03T08:05:00"; // 无时区后缀 → 本地时刻，HH 不得按 UTC 掉 8 小时
  const single = {
    id: "seq.single",
    permission: "p",
    idempotentBy: [],
    slots: {},
    persist: [
      { kind: "sequence" as const, resource: "modu_app.lab_seq_counter", rule: "YPA", format: "$input.fmt", at: "$input.at", into: "derived.no" },
      { kind: "insert" as const, resource: "modu_app.orders", values: { no: "$derived.no.no", src: "single" } },
    ],
  };
  const batch = {
    id: "seq.batch",
    permission: "p",
    idempotentBy: [],
    slots: {},
    persist: [] as never[],
    batch: {
      model: "gen",
      filter: { status: "待生成" },
      persist: [
        { kind: "sequence" as const, resource: "modu_app.lab_seq_counter", rule: "YPB", format: "$item.fmt", at: "$item.gen_at", into: "derived.no" },
        { kind: "insert" as const, resource: "modu_app.orders", values: { no: "$derived.no.no", src: "$item.gen_key" } },
      ],
    },
  };
  const store = new logicCommand.MemoryCommandStore();
  store.table("modu_app.gen").set("1", { id: "1", gen_key: "CY-01|2026-12-03", fmt: fmtInput, gen_at: atInput, status: "待生成" });
  const exec = logicCommand.createCommandExecutor({
    commands: [single as never, batch as never],
    rules: [], integrations: [],
    store, uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
    batchReader: async ({ model, filter, limit }) => {
      const rows = [...(store.table(`modu_app.${model}`)?.values() ?? [])];
      return rows.filter((row) => Object.entries(filter).every(([key, value]) => value === "@latest" || row[key] === value)).slice(0, limit ?? 5000);
    },
  });
  const one = await exec.invoke("seq.single", { fmt: fmtInput, at: atInput }, { today: "2026-12-03" });
  const many = await exec.invoke("seq.batch", {}, { today: "2026-12-03" });
  // 号面从落库行取（sequence 步骤本身不进 patches，insert 才进）
  const singleNo = (one.ok ? (one.data as { patches?: Array<{ values?: { no?: string } }> })?.patches?.[0]?.values?.no : undefined);
  const batchNo = (many.ok ? (many.data as { patches?: Array<{ values?: { no?: string } }> })?.patches?.[0]?.values?.no : undefined);
  check("sequence：命令级 mm+HH 号面 = YP-202612030805-001", one.ok === true && singleNo === "YP-202612030805-001", { one, singleNo });
  check("sequence：batch 同模板号面与命令级逐字符相同（不是两套渲染器）", many.ok === true && batchNo === singleNo, { many, batchNo, singleNo });
  check("sequence：HH 取本地时钟（08:05 不进位成 UTC 00:05）", typeof batchNo === "string" && !batchNo.includes("0005") && batchNo.includes("0805"), batchNo);
}

// ---------------------------------------------------------------- 19. 表达式函数（UDF）
section("19. 表达式函数（UDF）：定义期体检 / 运行期求值 / 可达子集");
{
  const parsed = bridge.parseFunctionsFile({
    version: 1,
    functions: [
      { name: "tri_true", params: ["x"], body: "x == true" },
      { name: "tri_false", params: ["x"], body: "x == false" },
      { name: "alias_true", params: ["x"], body: "tri_true(x)" },
    ],
  });
  check("functions 文件解析通过（含 body 体检）", parsed.ok === true, parsed);
  if (parsed.ok) {
    const fns = parsed.functions;
    check("函数元数据：名称与 arity 可用", fns.names.has("alias_true") && fns.arities.get("alias_true") === 1 && fns.arities.get("tri_false") === 1, [...fns.arities]);

    const env = { row: { flag: true } };
    check("UDF 求值：完整函数集", bridge.evalMbelSync("tri_true(row.flag)", env, fns) === true);
    check("UDF 求值：函数间调用", bridge.evalMbelSync("alias_true(row.flag)", env, fns) === true);

    const subset = bridge.functionsForSource("alias_true(row.flag)", fns);
    check("可达子集：只注册传递调用的函数", subset !== null && subset.defs.length === 2, subset?.defs.map((def) => def.name));
    check("可达子集求值与全集一致", subset !== null && bridge.evalMbelSync("alias_true(row.flag)", env, subset) === true);
    check("不调用 UDF 的表达式不注册函数（走快路径）", bridge.functionsForSource("row.flag == true", fns) === null);

    check("定义期检查：合法调用通过", bridge.checkMbel("tri_true(row.flag)", { row: {} }, fns).ok === true);
    const arity = bridge.checkMbel("tri_true(row.flag, row.other)", { row: {} }, fns);
    check("定义期检查：arity 错被拒（EXPR_ARITY）", arity.ok === false && arity.code === "EXPR_ARITY", arity);
    check("定义期检查：未知函数被拒", bridge.checkMbel("no_such_fn(row.flag)", { row: {} }, fns).ok === false);

    const pageValue = expr.resolveValue(
      { $expr: "alias_true(row.flag)", env: { row: { $state: "/row" } } },
      { get: (path: string) => (path === "/row" ? { flag: true } : undefined), functions: fns },
    );
    check("页面 $expr 与规则共用同一函数集", pageValue === true, pageValue);
  }

  const badBody = bridge.parseFunctionsFile({ version: 1, functions: [{ name: "bad", params: ["x"], body: "x +" }] });
  check("body 语法错 → 解析失败", badBody.ok === false, badBody);
  const badArity = bridge.parseFunctionsFile({
    version: 1,
    functions: [
      { name: "a", params: ["x"], body: "b()" },
      { name: "b", params: ["x"], body: "x == true" },
    ],
  });
  check("body 内调用 arity 错 → 解析失败", badArity.ok === false && /argument|arity/i.test(badArity.message), badArity);

  /*
   * 保留名（改造计划 P1.5）：functions.json 不得占用 MBEL 语言保留名。
   * 实测背景：不拦的话定义 `upper → 42` 会遮蔽内置（upper('ab') 返回 42）；
   * `len` 走 standard 方言特判路径遮不掉——同一语言两种行为，所以注册前一律拒绝。
   */
  check("保留名清单规模（86 = 71 内置[含 10 聚合] + 11 关键字 + 3 字面量 + $env）", bridge.MBEL_RESERVED_NAMES.size === 86, bridge.MBEL_RESERVED_NAMES.size);
  const reserved = (name: string) =>
    bridge.parseFunctionsFile({ version: 1, functions: [{ name, params: ["s"], body: "42" }] });
  const reservedUpper = reserved("upper");
  check("内置 upper 被拒且错误码 FUNC_NAME_RESERVED", reservedUpper.ok === false && reservedUpper.code === "FUNC_NAME_RESERVED" && reservedUpper.message.includes("upper"), reservedUpper);
  const reservedLen = reserved("len");
  check("内置 len（特判路径遮不掉的那种）被拒", reservedLen.ok === false && reservedLen.code === "FUNC_NAME_RESERVED", reservedLen);
  const reservedEnv = reserved("$env");
  check("$env 被拒", reservedEnv.ok === false && reservedEnv.code === "FUNC_NAME_RESERVED", reservedEnv);
  const reservedAgg = reserved("sum");
  check("聚合 sum 被拒", reservedAgg.ok === false && reservedAgg.code === "FUNC_NAME_RESERVED", reservedAgg);
  const reservedKeyword = reserved("contains");
  check("关键字 contains 被拒", reservedKeyword.ok === false && reservedKeyword.code === "FUNC_NAME_RESERVED", reservedKeyword);
  const reservedNil = reserved("nil");
  check("字面量 nil 被拒（MBEL 空值字面量是 nil 不是 null）", reservedNil.ok === false && reservedNil.code === "FUNC_NAME_RESERVED", reservedNil);
  const normalName = bridge.parseFunctionsFile({
    version: 1,
    functions: [{ name: "biz_is_fresh", params: ["x"], body: "x == true" }],
  });
  check("正常自定义名通过", normalName.ok === true, normalName);
}

// ---------------------------------------------------------------- 20. 内联阈值探测器
section("20. INLINE_THRESHOLD：0 是量纲原点不算阈值，业务量纲才算（shop G12）");
{
  /*
   * 改这一条之前没有断言（探测器只被 shop 的 `modu check` 间接跑到）。
   * 事故形态：`qty <= 0`、`new_qty < 0` 这类「正整数/非负」的数学定义被报成
   * 「阈值应进参数表」，于是每个案例开局就挂几条永久提示；提示消不掉，人就学会
   * 无视它，连真正的 `row.cod > params.cod` 级别告警也一起无视。
   */
  const thresholdRule = (when: string) => ({
    id: "r_threshold",
    kind: "judge" as const,
    inputs: ["row"],
    rules: [{ when: mb(when), then: null }],
  });
  const scan = async (when: string, structuralConstants?: number[]) => {
    const report = await validate.validateLogic(
      { rules: [thresholdRule(when)], machines: [], commands: [], integrations: [] },
      structuralConstants === undefined ? {} : { structuralConstants },
    );
    return report.warnings.filter((item) => item.code === "INLINE_THRESHOLD");
  };

  check("`qty <= 0`（非负定义）不报", (await scan("row.qty <= 0")).length === 0);
  check("`new_qty < 0`（非负定义）不报", (await scan("row.new_qty < 0")).length === 0);
  check("`qty >= 0.0`（float 形态的 0）不报", (await scan("row.qty >= 0.0")).length === 0);
  check("`qty == 0`（判空才是真的拿 0 当基准）不报", (await scan("row.qty == 0")).length === 0);

  const cod = await scan("row.cod > 30");
  check("`cod > 30`（业务量纲）报 1 条", cod.length === 1, cod.map((item) => item.message));
  check("告警文案带上那个数字与改法", cod.length === 1 && cod[0]!.message.includes("30") && String(cod[0]!.hint ?? "").includes("params"), cod[0]);
  check("`margin <= 0.5`（非 0 小数）照报", (await scan("row.margin <= 0.5")).length === 1);
  check("`a > 0 && b > 30` 只报 30（0 不占位）", JSON.stringify((await scan("row.a > 0 && row.b > 30")).map((item) => item.message.match(/内联数字 ([\d.]+)/)?.[1])) === '["30"]');
  check("structuralConstants 豁免仍生效（30 进白名单后不报）", (await scan("row.cod > 30", [30])).length === 0);
  check("structuralConstants 只豁免自己那个数（豁免 30 不豁免 50）", (await scan("row.cod > 50", [30])).length === 1);
}

// ---------------------------------------------------------------- 21. $actor / $org
section("21. $actor / $org：操作者与组织由执行器盖章，不从请求体取（shop G4 收口）");
{
  /*
   * 补这两个根之前：`owner_id` 只能由人显式携带 —— 表单里多一个「属主账号」输入框，
   * 想填谁填谁，`self` 档数据范围因此建立在用户自报的字段上（shop README G4）。
   * 这里钉三件事：① 词表里有；② 校验器收；③ 运行时真的盖章、缺组织时失败闭合。
   */
  check(
    "引用词表含 actor / org（共 7 个根）",
    logicTypes.STEP_REF_ROOTS.join(",") === "input,entity,params,derived,decision,actor,org,today",
    logicTypes.STEP_REF_ROOTS,
  );
  check("`$actor` 裸用即 id（不是对象，避免落库成 [object Object]）", logicRefs.readRef("$actor", { actor: { id: "u-1" } }) === "u-1");
  check("`$actor.id` 与裸用同值", logicRefs.readRef("$actor.id", { actor: { id: "u-1" } }) === "u-1");
  check("`$actor.orgId` 取得到所属组织（页面展示用）", logicRefs.readRef("$actor.orgId", { actor: { id: "u-1", orgId: "o-1" } }) === "o-1");
  check("`$org` 裸用即组织 id", logicRefs.readRef("$org", { org: { id: "o-1" } }) === "o-1");
  check("没有盖章时 `$org` 解析为 undefined（不猜、不折成空串）", logicRefs.readRef("$org", {}) === undefined);

  const stampCommand = {
    id: "stamp.create", permission: "p", idempotentBy: ["title"],
    slots: { decide: [{ expr: mb('"auto"'), into: "decision" }] },
    persist: [
      { kind: "insert" as const, resource: "modu_app.tickets", values: { title: "$input.title", owner_id: "$actor", org_id: "$org" } },
    ],
  };
  const stampReport = await validate.validateLogic({ rules: [], machines: [], commands: [stampCommand as never], integrations: [] });
  check("校验器接受 `$actor` / `$org` 作为 persist 的引用", stampReport.errors.length === 0, stampReport.errors);

  const typoReport = await validate.validateLogic({
    rules: [], machines: [], integrations: [],
    commands: [{
      ...stampCommand,
      id: "stamp.typo",
      persist: [{ kind: "insert", resource: "modu_app.tickets", values: { owner_id: "$user" } }],
    } as never],
  });
  check("拼错根（`$user`）仍然报错——补词表不等于放宽校验", typoReport.errors.length > 0, typoReport.errors.map((item) => item.code));

  const store = new logicCommand.MemoryCommandStore();
  const exec = logicCommand.createCommandExecutor({
    commands: [stampCommand as never], rules: [], integrations: [],
    store, uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
  });

  // 请求体里故意塞一个冒充的 ownerId：落库必须只看执行器盖章的那个值
  const ok = await exec.invoke("stamp.create", { title: "t1", ownerId: "u-attacker" }, { actor: "u-sh1-manager", orgId: "o-sh1" });
  const rows = [...store.table("modu_app.tickets").values()];
  check(
    "执行器把 $actor / $org 盖在行上（请求体自报的 ownerId 连读都不读）",
    ok.ok === true && rows.length === 1 && rows[0]!.owner_id === "u-sh1-manager" && rows[0]!.org_id === "o-sh1",
    { ok, rows },
  );

  const noOrg = await exec.invoke("stamp.create", { title: "t2" }, { actor: "u-sh1-manager" });
  check("没有 orgId 时命令失败（STEP_REF_DANGLING），而不是写一个空组织", noOrg.ok === false && (noOrg as { error?: { code?: string } }).error?.code === "STEP_REF_DANGLING", noOrg);
  check("失败那次一行都没写（主事务回滚）", [...store.table("modu_app.tickets").values()].length === 1);

  const anonymous = await exec.invoke("stamp.create", { title: "t3" }, { orgId: "o-sh1" });
  const anonRows = [...store.table("modu_app.tickets").values()];
  check(
    "未传 actor（匿名执行）落 anonymous，而不是空字符串/undefined",
    anonymous.ok === true && anonRows.at(-1)!.owner_id === "anonymous",
    { anonymous, last: anonRows.at(-1) },
  );
}

// ---------------------------------------------------------------- 22. persist.update 按业务键
section("22. persist.update 的业务键形态（where）：无主键写入，命中 0 行即失败");
{
  /*
   * 缺口形态：`update` 只认 `id`。日快照回写、按单号改单据、扫描后改状态这些场景天然没有主键，
   * 于是要么先查一遍拿 id（多一次往返、与写不同快照），要么在配置里塞前端自报的 id（可伪造）。
   * 补 `where` 的同时必须堵住两件事：两个都写/都不写（语义含糊）与命中 0 行（静默假成功）。
   */
  const bizCommand = (persist: unknown) => ({
    id: "biz.update", permission: "p", idempotentBy: ["period"],
    slots: { decide: [{ expr: mb('"auto"'), into: "decision" }] },
    persist: [persist] as never[],
  });

  const both = await validate.validateLogic({
    rules: [], machines: [], integrations: [],
    commands: [bizCommand({ kind: "update", resource: "modu_app.snap", id: "$entity.id", where: { data_date: "$input.period" }, values: { level: "$input.level" } }) as never],
  });
  check("id 与 where 同时给 → UPDATE_TARGET_AMBIGUOUS", both.errors.some((item) => item.code === "UPDATE_TARGET_AMBIGUOUS"), both.errors.map((item) => item.code));

  const neither = await validate.validateLogic({
    rules: [], machines: [], integrations: [],
    commands: [bizCommand({ kind: "update", resource: "modu_app.snap", values: { level: "$input.level" } }) as never],
  });
  check("id 与 where 都不给 → UPDATE_TARGET_AMBIGUOUS（不能等运行时才发现没目标）", neither.errors.some((item) => item.code === "UPDATE_TARGET_AMBIGUOUS"), neither.errors.map((item) => item.code));

  const emptyWhere = await validate.validateLogic({
    rules: [], machines: [], integrations: [],
    commands: [bizCommand({ kind: "update", resource: "modu_app.snap", where: {}, values: { level: "$input.level" } }) as never],
  });
  check("where 是空对象 → UPDATE_WHERE_EMPTY（空条件等于全表改一遍）", emptyWhere.errors.some((item) => item.code === "UPDATE_WHERE_EMPTY"), emptyWhere.errors.map((item) => item.code));

  const okWhere = await validate.validateLogic({
    rules: [], machines: [], integrations: [],
    commands: [bizCommand({ kind: "update", resource: "modu_app.snap", where: { data_date: "$input.period" }, values: { level: "$input.level" } }) as never],
  });
  check("只给 where 的声明通过校验", okWhere.errors.length === 0, okWhere.errors);

  // 运行时：真跑一遍（内存事务），改到就该改的行，改不到就整条失败
  const store = new logicCommand.MemoryCommandStore();
  const snap = store.table("modu_app.snap");
  snap.set("1", { id: "1", data_date: "2026-11-10", level: "hot" });
  snap.set("2", { id: "2", data_date: "2026-11-10", level: "warm" });
  snap.set("3", { id: "3", data_date: "2026-11-09", level: "cold" });
  const command = bizCommand({ kind: "update", resource: "modu_app.snap", where: { data_date: "$input.period" }, values: { level: "$input.level" } });
  const exec = logicCommand.createCommandExecutor({
    commands: [command as never], rules: [], integrations: [],
    store, uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
  });

  const hit = await exec.invoke("biz.update", { period: "2026-11-10", level: "cold" });
  check("按业务键改到 2 行（同一天的所有行），没碰别的日期", hit.ok === true && snap.get("1")!.level === "cold" && snap.get("2")!.level === "cold" && snap.get("3")!.level === "cold", {
    ok: hit.ok,
    rows: [...snap.values()],
  });

  const miss = await exec.invoke("biz.update", { period: "2026-01-01", level: "hot" });
  check("条件没命中 → STEP_UPDATE_NO_MATCH（不是静默改 0 行）", miss.ok === false && (miss as { error?: { code?: string } }).error?.code === "STEP_UPDATE_NO_MATCH", miss);
  check("失败那次没有任何行被改（事务回滚）", [...snap.values()].every((row) => row.level === "cold"), [...snap.values()]);
}

// ---------------------------------------------------------------- 23. 数值 lint

{
  section("23. 数值 lint（mbel-numeric-review-feedback §3.1）：除零守卫 / 浮点相等 / 列值域");
  const lint = await import(`${coreSrc}/logic/lint.ts`);

  const lintBundle = (when: string) =>
    ({
      rules: [{ id: "r.claim", kind: "judge", inputs: ["entity", "params"], rules: [{ when, then: "hit" }] }],
      machines: [],
      integrations: [],
      commands: [],
    }) as never;
  const codesOf = (findings: Array<{ code: string }>): string[] => findings.map((finding) => finding.code);
  const lintCodes = (when: string, options?: { columnTypes?: Record<string, string>; entityTable?: string }): string[] =>
    codesOf(lint.lintLogic(lintBundle(when), options));

  // ---- ① 除法与幂必须带零守卫（过渡件：0.4 把除零转 error 后退役）----
  check("分母没有零守卫 → LINT_DIV_UNGUARDED", lintCodes("entity.total / entity.qty > 0.5").includes("LINT_DIV_UNGUARDED"));
  check("同一表达式里有 qty != 0 守卫 → 不报", !lintCodes("entity.qty != 0 && entity.total / entity.qty > 0.5").includes("LINT_DIV_UNGUARDED"));
  check("守卫写成 0 < qty 也认（比较方向不影响语义）", !lintCodes("0 < entity.qty && entity.total / entity.qty > 0.5").includes("LINT_DIV_UNGUARDED"));
  check("守卫的是别的字段 → 仍报（守卫必须覆盖分母）", lintCodes("params.rate != 0 && entity.total / entity.qty > 0.5").includes("LINT_DIV_UNGUARDED"));
  check("幂运算同样要守卫（** 的指数也要非零）", lintCodes("entity.qty ** entity.ratio > 1").includes("LINT_DIV_UNGUARDED"));
  check("常量分母 1 / 0 不报：当前语义（+Inf）已由语料钉住，lint 不重复喊", !lintCodes("1 / 0 > 0.5").includes("LINT_DIV_UNGUARDED"));

  // ---- ②③ 列型感知（只读本地快照，零网络）----
  const columnTypes = {
    "modu_app.expense.total": "numeric(12,2)",
    "modu_app.expense.fen": "numeric(15,0)",
    "modu_app.expense.qty": "int8",
    "modu_app.expense.ratio": "double precision",
  };
  const typed = (when: string): string[] => lintCodes(when, { columnTypes, entityTable: "modu_app.expense" });

  check("小数列（numeric(12,2)）进表达式 → LINT_DECIMAL_IN_EXPRESSION", typed("entity.total > 0").includes("LINT_DECIMAL_IN_EXPRESSION"));
  check("bigint 列进表达式 → LINT_BIGINT_IN_EXPRESSION", typed("entity.qty > 0").includes("LINT_BIGINT_IN_EXPRESSION"));
  check(
    "整数分列 numeric(15,0) 不报：10^15−1 < 2^53，符合「最小整数单位」纪律",
    !typed("entity.fen > 0").includes("LINT_DECIMAL_IN_EXPRESSION"),
  );
  check(
    "但 numeric(16,0) 要报：10^16−1 已越 2^53−1（值域越界的整数列同样不安全）",
    lintCodes("entity.fen > 0", { columnTypes: { "modu_app.expense.fen": "numeric(16,0)" }, entityTable: "modu_app.expense" }).includes("LINT_DECIMAL_IN_EXPRESSION"),
  );
  check("浮点列参与 == → LINT_FLOAT_EQUALITY", typed("entity.ratio == 0.5").includes("LINT_FLOAT_EQUALITY"));
  check("浮点列只做区间比较 → 不报", !typed("entity.ratio > 0.5").includes("LINT_FLOAT_EQUALITY"));
  check("列型未知时不报（宁缺勿滥，不假装检查过）", lintCodes("entity.whatever > 0").length === 0);
  check(
    "params / input 根不当表列检查（参数包里的 rate 不是某个 numeric 列）",
    lintCodes("params.rate > 0.5", { columnTypes: { "modu_app.expense.rate": "numeric(5,4)" } }).length === 0,
  );
  check(
    "一条表达式多处风险会分别报（不合并成一句话丢掉定位）",
    ["LINT_DECIMAL_IN_EXPRESSION", "LINT_BIGINT_IN_EXPRESSION"].every((code) => typed("entity.total / entity.qty > 0.5").includes(code)),
  );

  // ---- ②b decimal 列直接参与排序比较 → LINT_DECIMAL_ORDERING（approval G13，error 级）----
  check("decimal 列直接 > 比较数字 → LINT_DECIMAL_ORDERING", typed("input.x > entity.total").includes("LINT_DECIMAL_ORDERING"));
  check("decimal 列 < 直接比较 → 同报", typed("entity.total < input.x").includes("LINT_DECIMAL_ORDERING"));
  check("float() 显式换边 → 不报（测试与生产同构）", !typed("input.x > float(entity.total)").includes("LINT_DECIMAL_ORDERING"));
  check("int() 换边同样认", !typed("input.x > int(entity.fen)").includes("LINT_DECIMAL_ORDERING"));
  check("等值判定不在此列（已由 LINT_DECIMAL_IN_EXPRESSION/浮点等值覆盖）", !typed("entity.total == input.x").includes("LINT_DECIMAL_ORDERING"));

  // ---- ④ 编译错误消息归一（§1 ④）：caret block 不带进 modu check / logic_apply ----
  const caretMessage = "unexpected token (1:8)\n | a && \n |        ^";
  check("caret block 剥掉后只留带 (L:C) 的第一行", bridge.stripCaretBlock(caretMessage) === "unexpected token (1:8)", bridge.stripCaretBlock(caretMessage));
  check("本来就是单行的消息原样保留（不误剥）", bridge.stripCaretBlock("bad name: foo") === "bad name: foo");
  check(
    "错误码映射仍用原文（剥离只作用于展示消息）",
    readFileSync(`${coreSrc}/mbel/bridge.ts`, "utf8").includes("codeFromMessage(shape.$error)"),
  );

  // ---- 通道：与三处定义期闸门同源（都走 validateLogic）----
  const lintReport = await validate.validateLogic(lintBundle("entity.qty != 0 && entity.total / entity.qty > 0.5"), {
    columnTypes,
    entityTable: "modu_app.expense",
  });
  check(
    "validateLogic 把 lint 发现折进 warnings（severity=warning，§5-1 拍板）；G13 排序比较是唯一 error 级（运行时必炸，approval 案例）",
    lintReport.warnings.some((item) => item.code === "LINT_DIV_UNGUARDED" || item.code === "LINT_DECIMAL_IN_EXPRESSION") &&
      lintReport.errors.length === 1 &&
      lintReport.errors[0]?.code === "LINT_DECIMAL_ORDERING",
    { warnings: lintReport.warnings.map((item) => item.code), errors: lintReport.errors.map((item) => item.code) },
  );
  check(
    "lint 的定位指到具体表达式（能直接跳到 rules.r.claim.rules[0].when）",
    lint.lintLogic(lintBundle("entity.total > 0"), { columnTypes, entityTable: "modu_app.expense" }).every((finding) =>
      finding.at === "rules[0].rules[0].when",
    ),
    lint.lintLogic(lintBundle("entity.total > 0"), { columnTypes, entityTable: "modu_app.expense" }).map((finding) => finding.at),
  );
}

{
  section("24. 头 + N 行明细同事务（S1 报销单的核心断言：不是「先写头再补行」）");
  /*
   * relations-aggregation-forms-roadmap.md §8.1 ② 的原话是「多表同事务『头 + 20 行明细
   * 一次提交、失败全回滚』至今没有任何页面或门禁证明过」。页面级组装还没落，但这半条
   * 语义可以先钉死：insert + insertMany 在**同一个事务**里，第二步失败第一步必须消失。
   */
  const store = new logicCommand.MemoryCommandStore();
  const headers = store.table("modu_app.expense");
  const lines = store.table("modu_app.expense_line");
  const command = {
    id: "expense.create",
    permission: "p",
    idempotentBy: ["docNo"],
    slots: { decide: [{ expr: mb('"auto"'), into: "decision" }] },
    persist: [
      // into 绑定写入行（含生成的主键）：子行用 $header.id 做外键，业务键照旧带上（双保险）
      { kind: "insert", resource: "modu_app.expense", into: "header", values: { doc_no: "$input.docNo", amount: "$input.amount" } },
      {
        kind: "insertMany",
        resource: "modu_app.expense_line",
        rows: "$input.lines",
        values: { header_id: "$header.id", doc_no: "$input.docNo", qty: "$item.qty", amount: "$item.amount" },
      },
    ] as never[],
  };
  const exec = logicCommand.createCommandExecutor({
    commands: [command as never],
    rules: [],
    integrations: [],
    store,
    uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
  });

  const good = await exec.invoke("expense.create", {
    docNo: "BX-001",
    amount: 300,
    lines: [
      { qty: 2, amount: 100 },
      { qty: 1, amount: 100 },
      { qty: 1, amount: 100 },
    ],
  });
  check(
    "一次调用写入 1 张头 + 3 行明细（insert 与 insertMany 同一个事务）",
    good.ok === true && headers.size === 1 && lines.size === 3,
    good.ok ? { headers: headers.size, lines: lines.size } : good,
  );
  check(
    "明细行带上头的业务键（doc_no 由 $input 绑定，不靠应用侧回填）",
    [...lines.values()].every((row) => (row as { doc_no?: string }).doc_no === "BX-001"),
    [...lines.values()],
  );
  const headerRow = [...headers.values()][0] as { id?: string } | undefined;
  check(
    "insert 的 into 回传生成的主键，子行 header_id 全部等于它（父写子不再依赖业务键）",
    Boolean(headerRow?.id) &&
      [...lines.values()].every((row) => (row as { header_id?: string }).header_id === headerRow?.id),
    { header: headerRow, lines: [...lines.values()] },
  );

  const bad = await exec.invoke("expense.create", { docNo: "BX-002", amount: 999, lines: "not-an-array" });
  check("明细不是数组 → 整条命令失败（不静默写半条单）", bad.ok === false, bad);
  check(
    "失败那次连头都没写进去（回滚，不留孤儿单）",
    headers.size === 1 && lines.size === 3 && ![...headers.values()].some((row) => (row as { doc_no?: string }).doc_no === "BX-002"),
    { headers: headers.size, lines: lines.size },
  );
}

// ---------------------------------------------------------------- 22b. 受控读 many + print data 装配
section("22b. 受控读 many 多行绑定 + print 步骤 data 装配（打印链路：模板 {{#each}} 要数组）");
{
  const seed = {
    sales_orders: [{ id: "o1", order_no: "SO-001", customer: "老王" }],
    sales_order_items: [
      { id: "i1", order_no: "SO-001", sku: "SKU-A", qty: 2, unit_price: 3 },
      { id: "i2", order_no: "SO-001", sku: "SKU-B", qty: 1, unit_price: 5 },
      { id: "i3", order_no: "SO-999", sku: "SKU-C", qty: 9, unit_price: 1 },
    ],
  };
  const store = new logicCommand.MemoryCommandStore(seed);

  // 假打印执行器（记录请求；真实现是 printService → 渲染服务 → 附件）
  const printCalls: Array<{ template: string; data: Record<string, unknown> }> = [];

  const printCommand = {
    id: "order.print",
    permission: "p",
    idempotentBy: [] as string[],
    slots: {
      beforeLoad: [
        { from: "sales_orders", by: { order_no: sr("$input.orderNo") }, into: "entity" },
        { from: "sales_order_items", by: { order_no: sr("$entity.order_no") }, into: "items", many: true },
      ],
      afterCommit: [
        { print: { template: "order-print", data: { order: sr("$entity"), items: sr("$items") } }, into: "printed" },
      ],
    },
    persist: [],
  } as never;

  const exec = logicCommand.createCommandExecutor({
    commands: [printCommand],
    rules: [],
    integrations: [],
    store,
    uowFactory: () => new logicCommand.MemoryUnitOfWork(store),
    print: async (request) => {
      printCalls.push({ template: request.template, data: request.data });
      return { attachmentId: "att-1", filename: "order-print.pdf", mime: "application/pdf", size: 1 };
    },
  } as never);
  const result = await exec.invoke("order.print", { orderNo: "SO-001" });

  check("many 读：beforeLoad 把全部命中行绑进数组（3 行里命中 SO-001 的 2 行）", result.ok === true, result);
  const printed = printCalls[0];
  check(
    "print 步骤：模板 id 与 data 装配（order 单行 + items 数组）",
    printed?.template === "order-print"
      && (printed?.data.order as Record<string, unknown> | undefined)?.order_no === "SO-001"
      && Array.isArray(printed?.data.items)
      && (printed?.data.items as unknown[]).length === 2,
    printed,
  );
  check(
    "print 产物回带给调用方（result.data.printed[0].attachmentId）",
    (result.data as Record<string, unknown>).printed !== undefined
      && ((result.data as { printed: Array<{ attachmentId: string }> }).printed[0]?.attachmentId === "att-1"),
    result.data,
  );

  // 未配 print 执行器 → afterCommit 失败：命令本体已提交（ok），失败进审计并回带空 printed
  const noPrintStore = new logicCommand.MemoryCommandStore(seed);
  let noPrintAudit = "";
  const noPrintExec = logicCommand.createCommandExecutor({
    commands: [printCommand],
    rules: [],
    integrations: [],
    store: noPrintStore,
    uowFactory: () => new logicCommand.MemoryUnitOfWork(noPrintStore),
    audit: (entry) => {
      noPrintAudit = entry.error?.code ?? "";
    },
  });
  const noPrint = await noPrintExec.invoke("order.print", { orderNo: "SO-001" });
  check(
    "未配置打印执行器 → PRINT_UNAVAILABLE 落审计（命令本体不回滚、printed 缺席，绝不假装成功）",
    noPrint.ok === true && noPrintAudit === "PRINT_UNAVAILABLE" && (noPrint.data as Record<string, unknown>).printed === undefined,
    { ok: noPrint.ok, audit: noPrintAudit, data: noPrint.data },
  );

  // 校验期负例：many+entity / many+by-id
  const manyBad = {
    id: "many.bad",
    permission: "p",
    idempotentBy: [],
    slots: { beforeLoad: [{ from: "sales_orders", by: sr("$input.id"), into: "entity", many: true }] },
    persist: [],
  } as never;
  const reportMany = await validate.validateLogic({ rules: [], machines: [], commands: [manyBad], integrations: [] });
  check(
    "校验：many+into:entity 与 many+by-id 都被拒（STEP_MANY_ENTITY / STEP_MANY_BY_ID）",
    reportMany.errors.some((e) => e.code === "STEP_MANY_ENTITY") && reportMany.errors.some((e) => e.code === "STEP_MANY_BY_ID"),
    reportMany.errors,
  );

  // 运行期兜底：绕过校验直接执行 many+entity → STEP_MANY_ENTITY
  const runtimeStore = new logicCommand.MemoryCommandStore(seed);
  const runtimeExec = logicCommand.createCommandExecutor({
    commands: [{
      id: "many.runtime", permission: "p", idempotentBy: [],
      slots: { beforeLoad: [{ from: "sales_orders", by: { order_no: sr("$input.orderNo") }, into: "entity", many: true }] },
      persist: [],
    } as never],
    rules: [],
    integrations: [],
    store: runtimeStore,
    uowFactory: () => new logicCommand.MemoryUnitOfWork(runtimeStore),
  });
  const runtimeMany = await runtimeExec.invoke("many.runtime", { orderNo: "SO-001" });
  check("运行期兜底：many+entity → STEP_MANY_ENTITY", runtimeMany.error?.code === "STEP_MANY_ENTITY", runtimeMany.error);
}

// ---------------------------------------------------------------- 22c. dump_ast 解析器：对象/数组字面量
section("22c. dump_ast 解析器：map{} / arr[] 节点（对象字面量不再让命令校验崩）");
{
  const mbelRefs = await import(`${coreSrc}/mbel/refs.ts`);
  const rowRefs = mbelRefs.collectRefs('input.items == nil ? [] : map(input.items, {sku: (.sku == nil ? "" : .sku), line_no: (.line_no == nil ? 0 : .line_no)})');
  check("对象字面量：collectRefs 只收变量引用（键 sku/line_no 不误报）", JSON.stringify(rowRefs) === JSON.stringify(["input"]), rowRefs);
  const nestedRefs = mbelRefs.collectRefs("flatten([items, [{sku: picked.sku, line_no: len(items) + 1}]])");
  check("数组+嵌套对象字面量：引用采集正确", JSON.stringify(nestedRefs) === JSON.stringify(["items", "picked"]), nestedRefs);
  const legacyRefs = mbelRefs.collectRefs("row.cod > params.cod && row.ph < 6");
  check("既有形态回归：member/id 叶子引用不变", JSON.stringify(legacyRefs) === JSON.stringify(["params", "row"]), legacyRefs);
  const mapCommand = {
    id: "map.literal",
    permission: "p",
    idempotentBy: ["k"],
    slots: { compute: [{ expr: 'input.rows == nil ? [] : map(input.rows, {sku: (.sku == nil ? "" : .sku), amount: (.qty == nil ? 0 : .qty) * 2})', into: "derived.rows" }] },
    persist: [],
  } as never;
  const reportMap = await validate.validateLogic({ rules: [], machines: [], commands: [mapCommand], integrations: [] });
  check("带对象字面量的命令过 validateLogic（不再 EXPR_SYNTAX）", reportMap.errors.length === 0, reportMap.errors);
}

// ---------------------------------------------------------------- 汇总
console.log("\n────────────────────────────────────────────────────────────");
if (failed === 0) {
  console.log(`✓ 业务逻辑契约：${passed} 项全部通过`);
} else {
  console.log(`✗ ${failed} 项失败（${passed} 项通过）：`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
