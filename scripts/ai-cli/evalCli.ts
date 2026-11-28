/**
 * `modu eval` —— 基准评估的离线运行器（ai-harness.md §7.6；**不进 CI**）。
 *
 * 与 `modu generate` 的分工：generate 是「做一件事」，eval 是「量一遍模型在这套循环上的水平」。
 * 两者共用同一份燃料解析（core/ai/fuel.ts）、同一个循环（core/ai/runner.ts）与打分器
 * （core/ai/benchmark.ts）——评估量的是真实产品路径，不是另写一套玩具。
 *
 * 为什么必须离线：真模型有网络、有成本、有波动。门禁层只跑 mock 回放（verify:ai），
 * 这里的结果按「案例复盘」口径归档（ai-harness §6.5 诚实边界）。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// 物料契约注册（副作用 import）：少了它，validateSpec 会报「未知物料（可用：）」——
// 这是 2026-11-26 实测踩到的坑：eval/generate 全挂在同一个空物料表上，看起来像模型不会干活。
import "@modu/core/spec/contracts/index.ts";
import "@modu/core/pages/materials/refineContracts.ts";
import { runBenchmark } from "@modu/core/ai/benchmark.ts";
import { BENCHMARK_TASKS } from "@modu/core/ai/benchmarkTasks.ts";
import { createA2aGenerate, fetchA2aCard } from "@modu/core/ai/a2a.ts";
import { createOpencodeGenerate } from "./opencodeFuel.ts";
import { createPiGenerate } from "./piFuel.ts";
import { resolveAiFuel, resolveKeyRefValue, type AiFuelConfig } from "@modu/core/ai/fuel.ts";
import { chat } from "@modu/core/ai/providers.ts";

const USAGE = `用法：
  modu eval [--project <目录>] [--rounds 6] [--model <id>] [--base-url <url>]
            [--tasks <file.json>] [--api-key-ref <ENV名>] [--api-key-file <路径>] [--dry-run] [--json]

燃料解析同 modu generate（flag → env → .modu/ai.json → 报错）。
--dry-run 只列任务与解析结果（零网络）；真跑结果按离线评估归档，不进 CI。`;

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function runEvalCli(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const json = argv.includes("--json");
  const dryRun = argv.includes("--dry-run");

  /*
   * --tasks <file>：外挂任务集（JSON 数组）。真实任务集要从案例需求台账长出来，
   * 在它稳定之前不该硬塞进 core——外挂让「抽任务」和「跑评估」解耦。
   * 形状校验放在这里而不是只靠类型：坏文件要当场说清，而不是跑到第 3 条才炸。
   */
  let tasks = BENCHMARK_TASKS;
  const tasksFile = arg(argv, "tasks");
  if (tasksFile) {
    try {
      const parsed = JSON.parse(readFileSync(path.resolve(tasksFile), "utf8")) as unknown;
      if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("任务集必须是非空数组");
      const ids = new Set<string>();
      for (const [index, raw] of parsed.entries()) {
        const task = raw as { id?: unknown; prompt?: unknown; expect?: unknown };
        if (typeof task.id !== "string" || task.id.trim() === "") throw new Error(`tasks[${index}] 缺 id`);
        if (ids.has(task.id)) throw new Error(`tasks[${index}] id 重复：${task.id}`);
        ids.add(task.id);
        if (typeof task.prompt !== "string" || task.prompt.trim() === "") throw new Error(`tasks[${index}]（${task.id}）缺 prompt`);
        if (!task.expect || typeof task.expect !== "object") throw new Error(`tasks[${index}]（${task.id}）缺 expect`);
      }
      tasks = parsed as typeof BENCHMARK_TASKS;
    } catch (error) {
      console.error(`任务集文件不可用：${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  const projectDir = path.resolve(arg(argv, "project") ?? process.env.MODU_PROJECT_DIR ?? process.cwd());

  // 项目燃料可选（eval 不要求项目存在；有项目就读 .modu/ai.json）
  let projectFuel: AiFuelConfig | undefined;
  const fuelFile = path.join(projectDir, ".modu", "ai.json");
  if (existsSync(fuelFile)) {
    try {
      projectFuel = JSON.parse(readFileSync(fuelFile, "utf8")) as AiFuelConfig;
    } catch (error) {
      console.error(`.modu/ai.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }

  const apiKeyFile = arg(argv, "api-key-file");
  let resolution = resolveAiFuel({
    flags: {
      baseURL: arg(argv, "base-url"),
      model: arg(argv, "model"),
      apiKeyRef: apiKeyFile ? `file:${path.resolve(apiKeyFile)}` : arg(argv, "api-key-ref"),
    },
    env: process.env,
    project: projectFuel,
  });

  // A2A 借进程：把每轮委托给外部 agent（评估的是「对端 agent + modu 循环」这个组合，不是裸模型）
  const a2aUrl = argv.includes("--a2a") ? argv[argv.indexOf("--a2a") + 1] ?? process.env.MODU_AI_A2A_URL : process.env.MODU_AI_A2A_URL;
  if (a2aUrl) {
    const card = await fetchA2aCard(a2aUrl);
    if (!card.ok) {
      console.error(`A2A 端点不可用：${card.problem}`);
      return 2;
    }
    resolution = { ok: true, fuel: { baseURL: a2aUrl, model: `a2a:${card.card?.name ?? "agent"}`, sources: { baseURL: "flag", model: "flag" } } } as typeof resolution;
  }
  // opencode 借进程：--opencode <model|default>；model 记成 opencode:<model> 便于门槛表分栏
  const opencodeIdx = argv.indexOf("--opencode");
  const opencodeArg = opencodeIdx >= 0 ? argv[opencodeIdx + 1] : process.env.MODU_AI_OPENCODE;
  const opencodeModel = opencodeArg && opencodeArg !== "default" ? opencodeArg : undefined;
  const useOpencode = Boolean(opencodeArg) && !a2aUrl;
  const piIdx = argv.indexOf("--pi");
  const piArg = piIdx >= 0 ? argv[piIdx + 1] : process.env.MODU_AI_PI;
  const usePi = Boolean(piArg) && !a2aUrl && !useOpencode;
  const piModel = piArg && piArg !== "default" ? piArg : undefined;
  if (usePi) {
    resolution = { ok: true, fuel: { baseURL: "pi", model: `pi:${piModel ?? "default"}`, sources: { baseURL: "flag", model: "flag" } } } as typeof resolution;
  }
  if (useOpencode) {
    resolution = { ok: true, fuel: { baseURL: "opencode", model: `opencode:${opencodeModel ?? "default"}`, sources: { baseURL: "flag", model: "flag" } } } as typeof resolution;
  }

  if (dryRun) {
    const report = {
      ok: resolution.ok,
      dryRun: true,
      tasks: tasks.map((task) => ({ id: task.id, prompt: task.prompt, expect: task.expect })),
      fuel: resolution.ok ? { baseURL: resolution.fuel.baseURL, model: resolution.fuel.model, sources: resolution.fuel.sources } : null,
      problems: resolution.ok ? [] : resolution.problems,
    };
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`任务 ${tasks.length} 条：`);
      for (const task of tasks) console.log(`  · ${task.id}  ${task.prompt}`);
      console.log(resolution.ok ? `燃料：${resolution.fuel.baseURL} · ${resolution.fuel.model}` : "燃料未解析（真跑需要；--dry-run 不需要）");
      if (!resolution.ok) for (const problem of resolution.problems) console.log(`  ! ${problem}`);
    }
    return resolution.ok || !json ? 0 : 0;
  }

  if (!resolution.ok) {
    if (json) console.log(JSON.stringify({ ok: false, problems: resolution.problems, hint: resolution.hint }, null, 2));
    else {
      console.error("燃料未解析：");
      for (const problem of resolution.problems) console.error(`  - ${problem}`);
      console.error(resolution.hint);
    }
    return 2;
  }

  const key = resolveKeyRefValue(resolution.fuel.keyRef, {
    env: process.env,
    readFile: (file) => (existsSync(file) ? readFileSync(file, "utf8") : (() => { throw new Error("missing"); })()),
  });
  if (key.problem) {
    console.error(key.problem);
    return 2;
  }

  const roundsRaw = Number(arg(argv, "rounds") ?? "6");
  const maxRounds = Number.isFinite(roundsRaw) ? roundsRaw : 6;
  const provider = {
    id: "eval-cli",
    label: "modu eval",
    baseURL: resolution.fuel.baseURL,
    model: resolution.fuel.model,
    apiKeyRef: resolution.fuel.keyRef,
    temperature: resolution.fuel.temperature,
  };
  if (!json) console.error(`燃料：${provider.baseURL} · ${provider.model}；任务 ${tasks.length} 条，轮数上限 ${maxRounds}`);

  const run = await runBenchmark({
    tasks,
    maxRounds,
    generate: a2aUrl
      ? createA2aGenerate({ baseUrl: a2aUrl })
      : useOpencode
        ? createOpencodeGenerate({ model: opencodeModel })
        : usePi
          ? createPiGenerate({ model: piModel, timeoutMs: Number(process.env.MODU_AI_PI_TIMEOUT_MS) || 240000 })
          : (turns, onDelta) => chat(provider, key.key, { turns, onDelta }),
    onTask: (score) => {
      if (json) return;
      const mark = score.ok ? "✓" : "✗";
      console.error(`${mark} ${score.id}（${score.rounds} 轮）${score.problems.length > 0 ? ` —— ${score.problems.join("；")}` : ""}`);
    },
  });

  if (json) {
    console.log(JSON.stringify({ ok: true, model: provider.model, rounds: maxRounds, ...run }, null, 2));
    return 0;
  }
  console.log(`\n通过率 ${(run.passRate * 100).toFixed(0)}% · 首轮通过 ${(run.firstPassRate * 100).toFixed(0)}% · 平均 ${run.averageRounds.toFixed(1)} 轮`);
  return 0;
}
