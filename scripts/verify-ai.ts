/**
 * AI 生成链路契约（零网络，纯函数 + 内存配置源）。
 *
 *   node --no-warnings scripts/verify-ai.ts
 *
 * 为什么单独一个脚本：LLM 端点不可进 CI（网络依赖 + 密钥），
 * 因此只锁「模型输出之后」的全部环节 —— 提取、校验、diff、凭据、SSE、提示词构成。
 * 其中「内嵌示例 spec 必须 validateSpec 零错误」专门防提示词漂移：
 * 物料/属性改名时，这里会立刻红掉（AGENTS.md 铁律 4 的自动化形态之一）。
 */
import assert from "node:assert/strict";

// 物料契约先注册（catalogPrompt / validateSpec 需要；Node 可加载，无 JSX）
import "../packages/core/src/spec/contracts/index.ts";

import { diffSpecs } from "../packages/core/src/ai/diff.ts";
import { resolveAiApiKey } from "../packages/core/src/ai/env.ts";
import { extractSpec } from "../packages/core/src/ai/extract.ts";
import {
  EXAMPLE_SPEC,
  buildContextLines,
  buildRepairTurn,
  buildSystemPrompt,
} from "../packages/core/src/ai/prompt.ts";
import {
  SseSplitter,
  chatCompletionsUrl,
  contentFromSseLine,
  modelsUrl,
} from "../packages/core/src/ai/providers.ts";
import { aiStore } from "../packages/core/src/ai/store.ts";
import { runSpecLoop } from "../packages/core/src/ai/runner.ts";
import { resolveAiFuel } from "../packages/core/src/ai/fuel.ts";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { submitSpecProposal, validateSpecDraft, type SpecProposalIo } from "../packages/core/src/spec/proposal.ts";
import { BAD_SPEC_CASES } from "./fixtures/ai-bad-specs.ts";
import type { PageSpecV2 } from "../packages/core/src/spec/types.ts";
import { catalogPrompt, validateSpec } from "../packages/core/src/spec/catalog.ts";
import { initConfig, getConfigSource } from "../packages/core/src/config/configSource.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void | Promise<void>): void {
  const run = async (): Promise<void> => {
    try {
      await fn();
      passed += 1;
      console.log(`  ✓ ${name}`);
    } catch (error) {
      failed += 1;
      failures.push(name);
      const detail = error instanceof Error ? error.message : String(error);
      console.log(`  ✗ ${name} -> ${detail}`);
    }
  };
  queue.push(run);
}

const queue: Array<() => Promise<void>> = [];

console.log("AI 生成链路契约（零网络）");

// ---------------------------------------------------------------- URL 归一化

check("baseURL 无 /v1 → 补 /chat/completions", () => {
  assert.equal(chatCompletionsUrl("https://api.deepseek.com"), "https://api.deepseek.com/chat/completions");
});

check("baseURL 带 /v1 → /v1/chat/completions", () => {
  assert.equal(chatCompletionsUrl("https://api.deepseek.com/v1"), "https://api.deepseek.com/v1/chat/completions");
});

check("baseURL 尾部斜杠被归一化", () => {
  assert.equal(chatCompletionsUrl("https://x.example.com/v1/"), "https://x.example.com/v1/chat/completions");
});

check("已是完整端点 → 不重复拼接", () => {
  assert.equal(
    chatCompletionsUrl("https://x.example.com/v1/chat/completions"),
    "https://x.example.com/v1/chat/completions",
  );
});

check("modelsUrl：/v1 结尾补 /models（S3 模型列表）", () => {
  assert.equal(modelsUrl("http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/v1/models");
});

check("modelsUrl：尾部斜杠归一化", () => {
  assert.equal(modelsUrl("http://x.example.com/v1/"), "http://x.example.com/v1/models");
});

check("modelsUrl：已是 /models 不重复拼接", () => {
  assert.equal(modelsUrl("http://x.example.com/v1/models"), "http://x.example.com/v1/models");
});

check("modelsUrl：从 chat/completions 反推 models", () => {
  assert.equal(modelsUrl("http://x.example.com/v1/chat/completions"), "http://x.example.com/v1/models");
});

// ---------------------------------------------------------------- spec 提取

const good = EXAMPLE_SPEC;

check("围栏代码块提取", () => {
  const result = extractSpec("```json\n" + JSON.stringify(good) + "\n```");
  assert.ok(result.spec, result.error);
  assert.equal(result.spec?.id, good.id);
});

check("裸 JSON（无围栏）提取", () => {
  const result = extractSpec(JSON.stringify(good));
  assert.ok(result.spec, result.error);
});

check("带解说文字 + 围栏提取", () => {
  const result = extractSpec("好的，这是你要的页面：\n```json\n" + JSON.stringify(good) + "\n```\n请查收。");
  assert.ok(result.spec, result.error);
});

check("多个围栏块 → 取最后一个合法的", () => {
  const wrong = { ...good, id: "first-draft" };
  const text = "```json\n" + JSON.stringify(wrong) + "\n```\n修正版：\n```json\n" + JSON.stringify(good) + "\n```";
  const result = extractSpec(text);
  assert.ok(result.spec, result.error);
  assert.equal(result.spec?.id, good.id);
});

check("坏 JSON → 报错不炸", () => {
  const result = extractSpec("```json\n{ 不是 json\n```");
  assert.equal(result.spec, undefined);
  assert.match(result.error ?? "", /JSON/);
});

check("合法 JSON 但不是 PageSpec v2 → 报错", () => {
  const result = extractSpec("```json\n{\"a\":1}\n```");
  assert.equal(result.spec, undefined);
  assert.match(result.error ?? "", /PageSpec v2/);
});

// ---------------------------------------------------------------- 凭据解析

check("凭据：运行时注入优先于构建期 env", () => {
  const result = resolveAiApiKey("VITE_AI_KEY", {
    runtime: { VITE_AI_KEY: "runtime-key" },
    env: { VITE_AI_KEY: "env-key" },
  });
  assert.equal(result.resolved, true);
  assert.equal(result.value, "runtime-key");
});

check("凭据：运行时缺失回退构建期 env", () => {
  const result = resolveAiApiKey("VITE_AI_KEY", { env: { VITE_AI_KEY: "env-key" } });
  assert.equal(result.resolved, true);
  assert.equal(result.value, "env-key");
});

check("凭据：引用未找到 → 不伪造密钥", () => {
  const result = resolveAiApiKey("VITE_AI_KEY", {});
  assert.equal(result.resolved, false);
  assert.equal(result.value, undefined);
  assert.match(result.note ?? "", /VITE_AI_KEY/);
});

check("凭据：空引用名 → 匿名（不报错）", () => {
  const result = resolveAiApiKey("  ");
  assert.equal(result.resolved, false);
  assert.match(result.note ?? "", /匿名/);
});

check("凭据：空字符串值不算有效密钥", () => {
  const result = resolveAiApiKey("VITE_AI_KEY", { runtime: { VITE_AI_KEY: "" }, env: { VITE_AI_KEY: "" } });
  assert.equal(result.resolved, false);
});

check("凭据：默认来源读 window.__MODU_ENV__（globalThis 注入）", () => {
  const g = globalThis as { __MODU_ENV__?: Record<string, string | undefined> };
  g.__MODU_ENV__ = { VITE_AI_KEY: "injected" };
  try {
    const result = resolveAiApiKey("VITE_AI_KEY");
    assert.equal(result.resolved, true);
    assert.equal(result.value, "injected");
  } finally {
    delete g.__MODU_ENV__;
  }
});

// ---------------------------------------------------------------- 提示词构成

check("系统提示词必含 catalogPrompt() 全文（提示词与物料永不漂移）", () => {
  const prompt = buildSystemPrompt();
  assert.ok(prompt.includes(catalogPrompt()), "缺 catalogPrompt 全文");
});

check("系统提示词含输出契约与骨架", () => {
  const prompt = buildSystemPrompt();
  assert.match(prompt, /只输出/);
  assert.match(prompt, /```json/);
  assert.match(prompt, /"version": 2/);
  assert.match(prompt, /扁平 map/);
});

check("系统提示词含默认交互配方（IF-1..IF-6；authoring-recipes.md）", () => {
  const prompt = buildSystemPrompt();
  assert.match(prompt, /默认交互配方/);
  assert.match(prompt, /"refresh": true/);
  assert.match(prompt, /initialValues/);
  assert.match(prompt, /参考实现/);
});

check("内嵌示例 spec 必须 validateSpec 零错误（提示词漂移即门禁红）", () => {
  const validation = validateSpec(EXAMPLE_SPEC);
  assert.deepEqual(validation.errors, []);
});

check("上下文：资源 schema 注入（含字段名）", () => {
  const lines = buildContextLines(
    [{ resource: "demo.orders", description: "订单", columns: [{ name: "amount", kind: "number" }] }],
    undefined,
  );
  const text = lines.join("\n");
  assert.match(text, /demo\.orders/);
  assert.match(text, /amount\(number\)/);
});

check("上下文：目标页 spec 注入", () => {
  const lines = buildContextLines([], good);
  assert.match(lines.join("\n"), /ai-example-orders/);
});

check("修复回传：错误清单 + 完整重出要求", () => {
  const text = buildRepairTurn(["elements.a: 未知物料", "props 缺失"]);
  assert.match(text, /elements\.a: 未知物料/);
  assert.match(text, /```json/);
});

// ---------------------------------------------------------------- SSE 解析

check("SSE：跨 chunk 断行安全", () => {
  const splitter = new SseSplitter();
  const first = splitter.push('data: {"choices":[{"delta":{"content":"he');
  assert.deepEqual(first, []); // 尾行不完整，暂存
  const second = splitter.push('llo"}}]}\n\n');
  const deltas = second.map(contentFromSseLine).filter((value) => value !== undefined);
  assert.deepEqual(deltas, ["hello"]);
});

check("SSE：[DONE] 与非 data 行返回 undefined", () => {
  assert.equal(contentFromSseLine("data: [DONE]"), undefined);
  assert.equal(contentFromSseLine("event: ping"), undefined);
  assert.equal(contentFromSseLine(": keep-alive"), undefined);
});

check("SSE：坏 JSON 行跳过不炸", () => {
  assert.equal(contentFromSseLine("data: {半包"), undefined);
});

// ---------------------------------------------------------------- diff

check("diff：标题 / 新增 / 删除元素 / 属性变更", () => {
  const before: PageSpecV2 = {
    ...good,
    title: "旧标题",
    elements: {
      ...good.elements,
      gone: { type: "Text", props: { text: "被删" } },
      table: { type: "DataTable", props: { pageSize: 10 } },
    },
  };
  const after: PageSpecV2 = {
    ...good,
    title: "新标题",
    elements: {
      ...good.elements,
      extra: { type: "Text", props: { text: "新来的" } },
      table: { type: "DataTable", props: { pageSize: 50 } },
    },
  };
  const lines = diffSpecs(before, after);
  const paths = lines.map((line) => line.path);
  assert.ok(paths.includes("title"));
  assert.ok(paths.includes("elements.extra"));
  assert.ok(paths.includes("elements.gone"));
  assert.ok(paths.includes("elements.table.props.pageSize"));
});

check("diff：无变化 → 空列表", () => {
  assert.deepEqual(diffSpecs(good, JSON.parse(JSON.stringify(good)) as PageSpecV2), []);
});

// ---------------------------------------------------------------- 应用闸门

check("闸门：坏物料的提案提取成功但校验必报错（不能进预览/应用）", () => {
  const bad = { ...good, elements: { ...good.elements, rogue: { type: "NotAMaterial", props: {} } } };
  const extracted = extractSpec("```json\n" + JSON.stringify(bad) + "\n```");
  assert.ok(extracted.spec, "结构合法应能提取");
  const validation = validateSpec(extracted.spec as PageSpecV2);
  assert.ok(validation.errors.length > 0, "未知物料必须报错");
});

// ---------------------------------------------------------------- aiStore 往返（内存配置源）

check("aiStore：供应商增删改 + 活动供应商", async () => {
  await initConfig();
  aiStore.upsertProvider({ id: "p1", label: "DeepSeek", baseURL: "https://api.deepseek.com/v1", model: "deepseek-chat" });
  aiStore.setActiveProvider("p1");
  assert.equal(aiStore.getSnapshot().activeProviderId, "p1");
  aiStore.upsertProvider({ id: "p1", label: "DeepSeek2", baseURL: "https://api.deepseek.com/v1", model: "deepseek-chat" });
  assert.equal(aiStore.getSnapshot().providers[0]?.label, "DeepSeek2");
  aiStore.removeProvider("p1");
  assert.equal(aiStore.getSnapshot().providers.length, 0);
  assert.equal(aiStore.getSnapshot().activeProviderId, undefined);
});

check("aiStore：会话 + 消息往返，并落库到 ai 键", async () => {
  await initConfig();
  const session = aiStore.createSession({ resources: ["demo.orders"] });
  aiStore.appendMessage(session.id, {
    id: "m1",
    role: "user",
    content: "帮我做一个订单页",
    createdAt: new Date().toISOString(),
  });
  aiStore.updateMessage(session.id, "m1", { content: "帮我做一个订单页（改）" });
  const stored = aiStore.getSnapshot().sessions.find((item) => item.id === session.id);
  assert.equal(stored?.messages[0]?.content, "帮我做一个订单页（改）");
  assert.equal(stored?.context.resources[0], "demo.orders");
  const persisted = getConfigSource().read<{ sessions: Array<{ id: string }> }>("ai");
  assert.ok(persisted?.sessions.some((item) => item.id === session.id), "必须写入 oct-modu:<appId>:ai:v1");
  aiStore.removeSession(session.id);
  assert.equal(aiStore.getSnapshot().sessions.length, 0);
});

check("aiStore：空会话首条用户消息成为会话标题", async () => {
  await initConfig();
  const session = aiStore.createSession();
  aiStore.appendMessage(session.id, {
    id: "m1",
    role: "user",
    content: "做一个客户看板，越简洁越好",
    createdAt: new Date().toISOString(),
  });
  const stored = aiStore.getSnapshot().sessions.find((item) => item.id === session.id);
  assert.equal(stored?.title, "做一个客户看板，越简洁越好".slice(0, 24));
  aiStore.removeSession(session.id);
});

check("连通性测试：本地 stub 端点 → testProvider 绿（零外网）", async () => {
  // 立刻回包、不读请求体：先 resume 再挂 end 会漏事件，fetch 会一直等
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify({ choices: [{ message: { content: "pong" } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const port = (server.address() as AddressInfo).port;
    const { testProvider } = await import("../packages/core/src/ai/providers.ts");
    const result = await testProvider(
      { id: "stub", label: "stub", baseURL: `http://127.0.0.1:${port}/v1`, model: "stub-model" },
      undefined,
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(typeof result.latencyMs === "number");
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

check("坏 spec 语料：每条都按预期失败，且失败理由不变（语料即行为快照）", async () => {
  assert.ok(BAD_SPEC_CASES.length >= 5, `语料太少：${BAD_SPEC_CASES.length}`);
  assert.equal(new Set(BAD_SPEC_CASES.map((item) => item.id)).size, BAD_SPEC_CASES.length, "语料 id 必须唯一");
  for (const item of BAD_SPEC_CASES) {
    const verdict = validateSpecDraft(item.spec);
    assert.equal(verdict.ok, false, `${item.id} 竟然通过了（校验器放宽了？更新语料前先确认这是有意的）`);
    assert.ok(
      verdict.errors.some((error) => error.includes(item.expect)),
      `${item.id} 期望错误里含「${item.expect}」，实际：${verdict.errors.slice(0, 3).join("；")}`,
    );
  }
});

check("基准评估：打分器（通过/缺物料/超轮次/未收敛）+ runBenchmark 串联", async () => {
  const { scoreTask, runBenchmark } = await import("../packages/core/src/ai/benchmark.ts");
  const base = { ok: true, spec: EXAMPLE_SPEC, rounds: 1 };
  assert.equal(scoreTask({ id: "t", prompt: "x", expect: { rootType: "Stack", maxRounds: 2 } }, base).ok, true);
  assert.equal(scoreTask({ id: "t", prompt: "x", expect: { materials: ["NotThere"] } }, base).ok, false);
  assert.equal(scoreTask({ id: "t", prompt: "x", expect: { maxRounds: 1 } }, { ...base, rounds: 3 }).ok, false);
  assert.equal(scoreTask({ id: "t", prompt: "x", expect: {} }, { ok: false, rounds: 6 }).ok, false);

  const run = await runBenchmark({
    tasks: [{ id: "one", prompt: "做一个页面", expect: { rootType: "Stack" } }],
    generate: async () => fenced(EXAMPLE_SPEC),
  });
  assert.equal(run.passRate, 1);
  assert.equal(run.firstPassRate, 1);
  assert.equal(run.averageRounds, 1);
});

check("基准任务集：形状合法（id 唯一、prompt 非空、每条都有结构期望）", async () => {
  const { BENCHMARK_TASKS } = await import("../packages/core/src/ai/benchmarkTasks.ts");
  assert.ok(BENCHMARK_TASKS.length >= 4, `任务太少：${BENCHMARK_TASKS.length}`);
  assert.equal(new Set(BENCHMARK_TASKS.map((task) => task.id)).size, BENCHMARK_TASKS.length);
  for (const task of BENCHMARK_TASKS) {
    assert.ok(task.prompt.trim().length > 0, task.id);
    assert.ok((task.expect.materials?.length ?? 0) + (task.expect.rootType ? 1 : 0) > 0, `${task.id} 没有任何结构期望`);
  }
});

check("基准任务集：期望里的物料必须真实存在（防编造期望/物料改名）", async () => {
  const { BENCHMARK_TASKS } = await import("../packages/core/src/ai/benchmarkTasks.ts");
  for (const task of BENCHMARK_TASKS) {
    for (const material of task.expect.materials ?? []) {
      const probe = { ...EXAMPLE_SPEC, elements: { ...EXAMPLE_SPEC.elements, probeOnly: { type: material } } };
      const verdict = validateSpecDraft(probe);
      assert.ok(
        !verdict.errors.some((error) => error.includes("未知物料")),
        `任务 ${task.id} 的期望物料 ${material} 不在物料表里：${verdict.errors.slice(0, 2).join("；")}`,
      );
    }
  }
});

check("CLI eval：--tasks 外挂任务集（合法可用；坏文件退出 2）", async () => {
  const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "modu-eval-tasks-"));
  try {
    const tasksPath = nodePath.join(tmp, "tasks.json");
    writeFileSync(tasksPath, JSON.stringify([{ id: "ledger-1", prompt: "做一个请假申请列表", expect: { materials: ["DataTable"] } }]));
    const cli = ["--no-warnings", "scripts/modu.mjs", "eval", "--dry-run", "--json", "--tasks", tasksPath];
    const out = execFileSync(process.execPath, cli, {
      encoding: "utf8",
      env: { ...process.env, MODU_AI_BASE_URL: "", MODU_AI_MODEL: "", MODU_AI_KEY_FILE: "" },
    });
    const report = JSON.parse(out);
    assert.deepEqual(report.tasks.map((task: { id: string }) => task.id), ["ledger-1"]);

    const badPath = nodePath.join(tmp, "bad.json");
    writeFileSync(badPath, JSON.stringify({ not: "an array" }));
    let status = 0;
    let stderr = "";
    try {
      execFileSync(process.execPath, ["--no-warnings", "scripts/modu.mjs", "eval", "--dry-run", "--tasks", badPath], {
        encoding: "utf8",
        env: { ...process.env, MODU_AI_BASE_URL: "", MODU_AI_MODEL: "", MODU_AI_KEY_FILE: "" },
      });
    } catch (error) {
      status = (error as { status?: number }).status ?? -1;
      stderr = String((error as { stderr?: string }).stderr ?? "");
    }
    assert.equal(status, 2);
    assert.ok(stderr.includes("任务集文件不可用"), stderr.slice(0, 120));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

check("案例台账任务集（12 条）：形状合法 + 期望物料真实存在", async () => {
  const ledger = JSON.parse(readFileSync(new URL("../scripts/fixtures/benchmark-ledger.json", import.meta.url), "utf8")) as Array<{
    id: string;
    prompt: string;
    expect: { materials?: string[] };
  }>;
  assert.ok(ledger.length >= 12, `台账任务太少：${ledger.length}`);
  // 期望只允许「核心数据面」物料：防止有人把参考实现的全集又塞回来（那测的是猜排版）
  const CORE = new Set(["DataTable", "DataForm", "DataDetail", "EditableTable", "Chart", "Gantt", "Kanban", "Tree", "Calendar", "Timeline", "Stat", "DataStat", "Transfer"]);
  for (const task of ledger) {
    for (const material of task.expect.materials ?? []) {
      assert.ok(CORE.has(material), `任务 ${task.id} 的期望物料 ${material} 不在核心集里（期望应只锁核心数据面）`);
    }
  }
  assert.equal(new Set(ledger.map((task) => task.id)).size, ledger.length, "任务 id 必须唯一");
  for (const task of ledger) {
    assert.ok(task.prompt.trim().length > 0, task.id);
    assert.ok((task.expect.materials?.length ?? 0) > 0, `${task.id} 没有物料期望（案例 spec 里应能派生）`);
    for (const material of task.expect.materials ?? []) {
      const probe = { ...EXAMPLE_SPEC, elements: { ...EXAMPLE_SPEC.elements, probeOnly: { type: material } } };
      const verdict = validateSpecDraft(probe);
      assert.ok(
        !verdict.errors.some((error) => error.includes("未知物料")),
        `任务 ${task.id} 的期望物料 ${material} 不在物料表里`,
      );
    }
  }
});

check("上下文记忆：remember/get + 预算截断 + why/kind 闸门（.modu/mcp/context/）", async () => {
  const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "modu-ctx-"));
  try {
    mkdirSync(nodePath.join(tmp, ".modu"), { recursive: true });
    writeFileSync(nodePath.join(tmp, ".modu", "project.json"), JSON.stringify({ id: "ctx", title: "ctx" }));
    const { bootstrapContext, lintContext, rememberContext, reviewContext, getContextSummary } = await import("../scripts/context-memory.mjs");
    const first = rememberContext(tmp, { kind: "convention", title: "权限码命名", body: "统一 modu.page.<id>.read。why：keyMatch2 需要固定前缀。" });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    assert.ok(first.entry?.file?.startsWith(".modu/mcp/context/"), String(first.entry?.file));
    assert.equal(rememberContext(tmp, { kind: "convention", title: "无理由", body: "就是要这样" }).ok, false);
    assert.equal(rememberContext(tmp, { kind: "note", title: "x", body: "why: x" }).ok, false);
    assert.equal(rememberContext(tmp, { kind: "decision", title: "长正文", body: `why：${"x".repeat(2100)}` }).ok, false);

    // bootstrap：从 project.json 派生身份草稿（不写盘）
    const drafts = bootstrapContext(tmp);
    assert.ok(drafts.length >= 1 && drafts[0].kind === "profile" && drafts[0].body.includes("why"), JSON.stringify(drafts));
    assert.equal(getContextSummary(tmp, {}).text.includes("应用身份"), false, "bootstrap 默认不写盘");

    const summary = getContextSummary(tmp, {});
    assert.equal(summary.ok, true);
    assert.ok(summary.text.includes("权限码命名"));
    assert.equal(summary.truncated, false);
    // 再加一条长条目，让两条合计超过预算（预算下限被夹到 200，单条短条目不会截断）
    const profileBody = `why：内网部署、单机运行、实施人员三人。${"背景".repeat(120)}`;
    assert.equal(rememberContext(tmp, { kind: "profile", title: "应用画像", body: profileBody }).ok, true);
    // lint：好条目零问题；手改坏的（缺 why / 超长 / 悬空 workItem / 坏 kind）逐条报
    const cleanLint = lintContext(tmp);
    assert.equal(cleanLint.ok, true, JSON.stringify(cleanLint.problems));
    const contextDir = nodePath.join(tmp, ".modu", "mcp", "context");
    const badFile = (name: string, meta: string, body: string) => writeFileSync(nodePath.join(contextDir, name), `---\n${meta}\n---\n\n${body}\n`);
    badFile("ctx-bad1.md", "id: ctx-bad1\nkind: convention\ntitle: 缺理由\nrevision: sha256:x", "就是要这样");
    badFile("ctx-bad2.md", "id: ctx-bad2\nkind: note\ntitle: 坏kind\nworkItem: wi-20200101-99", `why：${"x".repeat(2200)}`);
    const badLint = lintContext(tmp);
    const codes = new Set(badLint.problems.map((item: { code: string }) => item.code));
    assert.equal(badLint.ok, false);
    for (const code of ["LINT_NO_WHY", "LINT_BAD_KIND", "LINT_BODY_TOO_LONG", "LINT_DANGLING_WORKITEM"]) {
      assert.ok(codes.has(code), `缺 ${code}：${[...codes].join(",")}`);
    }

    // context_review（A 形态）：约定带 forbid 断言 → 命中即违规；干净 spec 零违规
    assert.equal(
      rememberContext(tmp, {
        kind: "convention",
        title: "禁止空持久化",
        body: "页面里禁止出现 persist.resource 为空。why：空持久化会在运行期静默丢写。",
        checkForbid: [String.raw`"persist":\s*\{\s*\}`],
      }).ok,
      true,
    );
    const dirty = { version: 2, id: "p", root: "root", elements: { root: { type: "Stack", persist: {} } } };
    const reviewDirty = reviewContext(tmp, dirty);
    assert.equal(reviewDirty.ok, false, JSON.stringify(reviewDirty));
    assert.equal(reviewDirty.violations.length, 1);
    assert.ok(reviewDirty.violations[0].title === "禁止空持久化", JSON.stringify(reviewDirty.violations));
    const reviewClean = reviewContext(tmp, { version: 2, id: "p", root: "root", elements: { root: { type: "Stack" } } });
    assert.equal(reviewClean.violations.length, 0);

    const tight = getContextSummary(tmp, { budgetChars: 250 });
    assert.equal(tight.truncated, true, "预算不足必须标 truncated，不许静默丢");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

check("CLI generate 端到端：真起 CLI + 本地 stub 模型 → 落提案（抓「测试注册了契约、CLI 没注册」这类接线 bug）", async () => {
  // 这个测试的存在理由：2026-11-26 发现 generate 从不注册物料契约，所有 spec 被判「未知物料」，
  // 而三个门禁全绿——因为 verify-ai.ts 自己 import 了 contracts。端到端必须换进程。
  const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "modu-gen-e2e-"));
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(
      JSON.stringify({
        choices: [{ message: { content: "```json\n" + JSON.stringify({ ...EXAMPLE_SPEC, id: "verify-e2e-page" }) + "\n```" } }],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const port = (server.address() as AddressInfo).port;
    mkdirSync(nodePath.join(tmp, ".modu"), { recursive: true });
    writeFileSync(nodePath.join(tmp, ".modu", "project.json"), JSON.stringify({ id: "e2e", title: "端到端" }));
    // 必须异步 spawn：execFileSync 会阻塞父进程事件循环，父进程里的 stub server 就接不到请求（死锁）
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--no-warnings",
          "scripts/modu.mjs",
          "generate",
          "--project",
          tmp,
          "--prompt",
          "做一个订单列表页",
          "--base-url",
          `http://127.0.0.1:${port}/v1`,
          "--model",
          "stub-model",
          "--json",
        ],
        { encoding: "utf8", env: { ...process.env, MODU_AI_MODEL: "", MODU_AI_BASE_URL: "" } },
        (error, stdout, stderr) => {
          if (error) reject(new Error(`${error.message}\n${String(stderr).slice(0, 400)}`));
          else resolve(String(stdout));
        },
      );
    });
    const report = JSON.parse(out);
    assert.equal(report.ok, true, JSON.stringify(report).slice(0, 300));
    assert.equal(report.proposalId, "verify-e2e-page");
    assert.equal(report.rounds, 1);
    const record = JSON.parse(readFileSync(nodePath.join(tmp, ".modu", "proposals", "verify-e2e-page.json"), "utf8"));
    assert.equal(record.spec.id, "verify-e2e-page");
    assert.equal(record.meta?.source, "cli", "提案必须带 meta.source（零埋点遥测）");
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

check("A2A 借进程：本地 stub agent（agent-card + message/send）→ CLI 生成提案", async () => {
  const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "modu-a2a-"));
  const spec = { ...EXAMPLE_SPEC, id: "verify-a2a-page" };
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/.well-known/agent-card.json") {
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(JSON.stringify({ name: "stub-a2a-agent", description: "本地 stub", skills: [] }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      assert.equal(parsed.method, "message/send", "必须按 A2A v0.3 的 message/send 调用");
      const calledText = parsed.params?.message?.parts?.[0]?.text ?? "";
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: {
            kind: "task",
            status: { state: "completed" },
            artifacts: [{ parts: [{ kind: "text", text: "```json\n" + JSON.stringify(spec) + "\n```" }] }],
          },
        }),
      );
      // 对端必须看到完整 transcript（system + user 都在），否则借进程等于丢上下文
      assert.ok(calledText.includes("## system") && calledText.includes("## user"), "A2A 消息必须带完整 transcript");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const port = (server.address() as AddressInfo).port;
    mkdirSync(nodePath.join(tmp, ".modu"), { recursive: true });
    writeFileSync(nodePath.join(tmp, ".modu", "project.json"), JSON.stringify({ id: "a2a", title: "A2A" }));
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        ["--no-warnings", "scripts/modu.mjs", "generate", "--project", tmp, "--prompt", "做一个订单列表页", "--a2a", `http://127.0.0.1:${port}`, "--json"],
        { encoding: "utf8", env: { ...process.env, MODU_AI_A2A_URL: "", MODU_AI_BASE_URL: "", MODU_AI_MODEL: "" } },
        (error, stdout, stderr) => {
          if (error) reject(new Error(`${error.message}\n${String(stderr).slice(0, 400)}`));
          else resolve(String(stdout));
        },
      );
    });
    const report = JSON.parse(out);
    assert.equal(report.ok, true, JSON.stringify(report).slice(0, 300));
    assert.equal(report.proposalId, "verify-a2a-page");
    assert.ok(existsSync(nodePath.join(tmp, ".modu", "proposals", "verify-a2a-page.json")));
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

check("opencode 借进程：NDJSON 解析 + 假二进制端到端（超时/失败语义）", async () => {
  const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "modu-oc-"));
  try {
    const { createOpencodeGenerate, textFromOpencodeEvents } = await import("../scripts/ai-cli/opencodeFuel.ts");
    const events = [
      JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
      JSON.stringify({ type: "text", part: { type: "text", text: "pong" } }),
      JSON.stringify({ type: "step_finish", part: { type: "step-finish", cost: 0.001, tokens: { input: 10, output: 2 } } }),
      "不是 JSON 的行（应被跳过）",
    ].join("\n");
    const parsed = textFromOpencodeEvents(events);
    assert.equal(parsed.text, "pong");
    assert.equal(parsed.cost, 0.001);
    assert.equal(parsed.tokens, 12);

    const fake = nodePath.join(tmp, "opencode");
    writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${events}\nEOF\n`, { mode: 0o755 });
    assert.equal(await createOpencodeGenerate({ binary: fake })([{ role: "user", content: "ping" }]), "pong");

    const bad = nodePath.join(tmp, "bad-opencode");
    writeFileSync(bad, "#!/bin/sh\necho boom >&2\nexit 3\n", { mode: 0o755 });
    await assert.rejects(() => createOpencodeGenerate({ binary: bad })([{ role: "user", content: "ping" }]), /退出码 3/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

check("pi 借进程：事件解析 + 必须摘 NODE_OPTIONS（WorkBuddy 沙箱 shim 会崩 pi）", async () => {
  const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "modu-pi-"));
  try {
    const { createPiGenerate, textFromPiEvents } = await import("../scripts/ai-cli/piFuel.ts");
    const events = [
      JSON.stringify({ type: "session", version: 3 }),
      JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
      JSON.stringify({
        type: "agent_end",
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "pong" }], usage: { cost: { total: 0 } } },
        ],
      }),
    ].join("\n");
    const parsed = textFromPiEvents(events);
    assert.equal(parsed.text, "pong");
    assert.equal(parsed.stopReason, "stop");
    assert.equal(parsed.costTotal, 0);

    // 假二进制把 NODE_OPTIONS 的内容回显进正文：适配器必须已经摘掉它
    const fake = nodePath.join(tmp, "pi");
    writeFileSync(
      fake,
      `#!${process.execPath}\nconst out={type:"agent_end",messages:[{role:"assistant",stopReason:"stop",content:[{type:"text",text:String(process.env.NODE_OPTIONS)}]}]};console.log(JSON.stringify(out));\n`,
      { mode: 0o755 },
    );
    const text = await createPiGenerate({ binary: fake })([{ role: "user", content: "ping" }]);
    assert.equal(text, "undefined", "NODE_OPTIONS 必须被摘掉，实际仍带着：" + text);

    // 失败事件流（stopReason=error、正文空）必须抛错，不能当空串继续
    const failing = nodePath.join(tmp, "pi-fail");
    writeFileSync(
      failing,
      `#!${process.execPath}\nconsole.log(JSON.stringify({type:"agent_end",messages:[{role:"assistant",stopReason:"error",content:[]}]}));\n`,
      { mode: 0o755 },
    );
    await assert.rejects(() => createPiGenerate({ binary: failing })([{ role: "user", content: "ping" }]), /stopReason=error/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 燃料解析（ai-harness §4.3）

check("燃料：flag → env → 项目 三级优先级与来源标注", async () => {
  const fromFlags = resolveAiFuel({
    flags: { baseURL: "http://flag.local/v1", model: "flag-model" },
    env: { MODU_AI_BASE_URL: "http://env.local/v1", MODU_AI_MODEL: "env-model" },
    project: { baseURL: "http://proj.local/v1", model: "proj-model" },
  });
  assert.equal(fromFlags.ok, true);
  if (fromFlags.ok) {
    assert.equal(fromFlags.fuel.baseURL, "http://flag.local/v1");
    assert.deepEqual(fromFlags.fuel.sources, { baseURL: "flag", model: "flag", keyRef: undefined });
  }

  const fromEnv = resolveAiFuel({
    flags: {},
    env: { MODU_AI_BASE_URL: "http://env.local/v1", MODU_AI_MODEL: "env-model" },
    project: { baseURL: "http://proj.local/v1", model: "proj-model" },
  });
  assert.equal(fromEnv.ok && fromEnv.fuel.sources.baseURL, "env");

  const fromProject = resolveAiFuel({ flags: {}, env: {}, project: { baseURL: "http://proj.local/v1", model: "proj-model" } });
  assert.equal(fromProject.ok && fromProject.fuel.sources.model, "project");
});

check("燃料：缺配置显式报错，不猜地址（hint 给两条路）", async () => {
  const missing = resolveAiFuel({ flags: {}, env: {}, project: {} });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.ok(missing.problems.some((item) => item.includes("baseURL")));
    assert.ok(missing.problems.some((item) => item.includes("model")));
    assert.ok(missing.hint.includes("借宿主") && missing.hint.includes("11434"), missing.hint);
  }
  const badURL = resolveAiFuel({ flags: { baseURL: "127.0.0.1:11434" }, env: {}, project: { model: "m" } });
  assert.equal(badURL.ok, false);
  if (!badURL.ok) assert.ok(badURL.problems.some((item) => item.includes("http(s)")));
});

check("燃料：MODU_AI_KEY_FILE 归一成 file: 引用，项目 apiKeyRef 只存引用名", async () => {
  const viaEnv = resolveAiFuel({
    env: { MODU_AI_BASE_URL: "http://x/v1", MODU_AI_MODEL: "m", MODU_AI_KEY_FILE: "/run/secrets/ai.key" },
  });
  assert.equal(viaEnv.ok && viaEnv.fuel.keyRef, "file:/run/secrets/ai.key");
  assert.equal(viaEnv.ok && viaEnv.fuel.sources.keyRef, "env");

  const viaProject = resolveAiFuel({
    project: { baseURL: "http://x/v1", model: "m", apiKeyRef: "MODU_AI_KEY" },
  });
  assert.equal(viaProject.ok && viaProject.fuel.keyRef, "MODU_AI_KEY");
  assert.equal(viaProject.ok && viaProject.fuel.sources.keyRef, "project");
});

check("CLI generate：--dry-run 零网络回报解析结果；缺燃料非零退出", async () => {
  const tmp = mkdtempSync(nodePath.join(os.tmpdir(), "modu-gen-"));
  try {
    mkdirSync(nodePath.join(tmp, ".modu"), { recursive: true });
    writeFileSync(nodePath.join(tmp, ".modu", "project.json"), JSON.stringify({ id: "gen-test", title: "生成测试" }));
    const cli = ["--no-warnings", "scripts/modu.mjs", "generate", "--project", tmp, "--dry-run", "--json"];
    const out = execFileSync(process.execPath, cli, {
      encoding: "utf8",
      env: { ...process.env, MODU_AI_BASE_URL: "http://127.0.0.1:9/v1", MODU_AI_MODEL: "stub-model", MODU_AI_KEY_FILE: "" },
    });
    // --json 时 stdout 是纯 JSON（进度走 stderr），整段解析即可
    const report = JSON.parse(out);
    assert.equal(report.ok, true);
    assert.equal(report.dryRun, true);
    assert.equal(report.fuel?.model, "stub-model");
    assert.equal(report.fuel?.sources?.baseURL, "env");

    let failedStatus = 0;
    let failureBody = "{}";
    try {
      execFileSync(process.execPath, cli, {
        encoding: "utf8",
        env: { ...process.env, MODU_AI_BASE_URL: "", MODU_AI_MODEL: "", MODU_AI_KEY_FILE: "" },
      });
    } catch (error) {
      failedStatus = (error as { status?: number }).status ?? -1;
      failureBody = String((error as { stdout?: string }).stdout ?? "{}");
    }
    assert.equal(failedStatus, 2);
    // dry-run 容错：引用存在但环境里没有值 → 仍 ok，只给 warning（CI 无凭据可做配置 lint）
    writeFileSync(
      nodePath.join(tmp, ".modu", "ai.json"),
      JSON.stringify({ baseURL: "http://127.0.0.1:9/v1", model: "stub-model", apiKeyRef: "MODU_AI_NOT_SET" }),
    );
    const warned = JSON.parse(
      execFileSync(process.execPath, [...cli, "--dry-run"], { encoding: "utf8", env: { ...process.env, MODU_AI_NOT_SET: "" } }),
    );
    assert.equal(warned.ok, true);
    assert.ok(Array.isArray(warned.warnings) && warned.warnings.length === 1, JSON.stringify(warned.warnings));

    const failure = JSON.parse(failureBody);
    assert.equal(failure.ok, false);
    assert.ok(Array.isArray(failure.problems) && failure.problems.length === 2, failureBody.slice(0, 200));
    assert.ok(String(failure.hint).includes("借宿主"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

check("未知属性：写在 props 下 → error 并列出可用属性（2026-11-26 纠正：之前「能过」是探针写错）", async () => {
  // 契约要求未知属性放在 element.props 里。写成元素顶层键（bogusProp: 1）不是属性，
  // 校验器当然不管——我曾据此误判「validateSpec 不拦未知属性」，并在文档里留了错记录。
  for (const type of ["DataTable", "Stack"]) {
    const root = EXAMPLE_SPEC.elements[EXAMPLE_SPEC.root];
    const probe = {
      ...EXAMPLE_SPEC,
      elements: {
        ...EXAMPLE_SPEC.elements,
        [EXAMPLE_SPEC.root]: { ...root, children: [...(root.children ?? []), "probeOnly"] },
        probeOnly: { type, props: { bogusProp: 1 } },
      },
    };
    const verdict = validateSpecDraft(probe);
    assert.equal(verdict.ok, false, `${type} 的未知属性必须报错`);
    assert.ok(
      verdict.errors.some((error) => error.includes("bogusProp") && error.includes("无此属性")),
      `${type} 错误里要点名并给可用清单：${verdict.errors.slice(0, 2).join("；")}`,
    );
  }
});

// ---------------------------------------------------------------- 领域循环（ai-harness H2）

const fenced = (value: unknown): string => `好的，这是结果：\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n如需调整告诉我。`;
const badExample = {
  ...EXAMPLE_SPEC,
  elements: { ...EXAMPLE_SPEC.elements, rogue: { type: "NotAMaterial", props: {} } },
} as PageSpecV2;

check("领域循环：首轮坏 spec → 修复回传 → 次轮收敛（rounds=2）", async () => {
  const seenRoles: string[][] = [];
  const generate = async (turns: Array<{ role: string; content: string }>) => {
    seenRoles.push(turns.map((turn) => turn.role));
    return seenRoles.length === 1 ? fenced(badExample) : fenced(EXAMPLE_SPEC);
  };
  const loop = await runSpecLoop({ prompt: "做一个订单页", generate });
  assert.equal(loop.ok, true);
  assert.equal(loop.rounds, 2);
  assert.ok(loop.firstErrors.length > 0, "首轮错误必须被记录（meta.firstErrors 的来源）");
  assert.deepEqual(loop.lastErrors, []);
  assert.equal(loop.transcript.length, 2);
  assert.equal(loop.transcript[0]?.errors.length, loop.firstErrors.length);
  // 第二轮必须带上「助手上一版 + 修复指令」两条消息（闭环的证据）
  assert.deepEqual(seenRoles[1], ["system", "user", "assistant", "user"]);
});

check("领域循环：轮数用尽即失败（不追加无界重试）", async () => {
  let calls = 0;
  const generate = async () => {
    calls += 1;
    return fenced(badExample);
  };
  const loop = await runSpecLoop({ prompt: "做一个订单页", generate, maxRounds: 3 });
  assert.equal(loop.ok, false);
  assert.equal(loop.rounds, 3);
  assert.equal(calls, 3);
  assert.ok(loop.lastErrors.length > 0);
});

check("领域循环：纯文本输出被提取器拒收（错误可回传）", async () => {
  const loop = await runSpecLoop({ prompt: "做一个订单页", generate: async () => "我建议你先想清楚需求。", maxRounds: 1 });
  assert.equal(loop.ok, false);
  assert.ok(loop.firstErrors[0]?.includes("没有找到 JSON"), String(loop.firstErrors[0]));
});

check("提案 meta：source/rounds/firstErrors 落进提案文件（零埋点遥测）", async () => {
  const files = new Map<string, string>();
  const io: SpecProposalIo = {
    ensureDir: () => {},
    writeFile: (_dir, name, content) => void files.set(name, content),
    list: () => [...files.keys()].map((name) => ({ name, mtimeMs: 0 })),
    remove: (_dir, name) => void files.delete(name),
  };
  const submitted = submitSpecProposal({
    proposalDir: "/mem/proposals",
    spec: EXAMPLE_SPEC,
    io,
    now: "2026-01-01T00:00:00.000Z",
    meta: { source: "cli", rounds: 2, firstErrors: ["未知物料 NotAMaterial"] },
  });
  assert.equal(submitted.accepted, true);
  const record = JSON.parse(files.get(`${EXAMPLE_SPEC.id}.json`) ?? "{}");
  assert.equal(record.submittedAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(record.meta, { source: "cli", rounds: 2, firstErrors: ["未知物料 NotAMaterial"] });
});

// ---------------------------------------------------------------- 汇总

for (const run of queue) await run();

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ AI 生成链路：${passed} 项全部通过`);
} else {
  console.log(`✗ AI 生成链路：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
