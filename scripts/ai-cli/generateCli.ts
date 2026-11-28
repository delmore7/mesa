/**
 * `modu generate` —— 领域循环的 CLI 入口（ai-harness.md §5.1；动词定名见 §3.2）。
 *
 * 只做载体的事：解析参数 → 读 `.modu/ai.json` → 解析燃料（core/ai/fuel.ts）→ 解析密钥引用 →
 * 调 `runSpecLoop`（core/ai/runner.ts）→ 用 `submitSpecProposal`（core/spec/proposal.ts）落提案。
 * 循环与闸门都在 core，这里不复制任何判定。
 *
 * 边界（铁律 4 / 窄例外 2）：
 *  - 只产出**提案**（`.modu/proposals/<id>.json`），不写配置、不应用；应用仍归人审 + ChangeSet；
 *  - 出网只有一条：显式配置的 OpenAI 兼容 endpoint（`chat()` 是唯一非 GET 出网点）；
 *  - `--dry-run` 不发网络、不写文件，只回报解析结果与提示词规模——门禁与排障都用它。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

// 物料契约注册（副作用 import）：少了它，validateSpec 会报「未知物料（可用：）」——
// 这是 2026-11-26 实测踩到的坑：eval/generate 全挂在同一个空物料表上，看起来像模型不会干活。
import "@modu/core/spec/contracts/index.ts";
import "@modu/core/pages/materials/refineContracts.ts";
import { createA2aGenerate, fetchA2aCard } from "@modu/core/ai/a2a.ts";
import { createOpencodeGenerate } from "./opencodeFuel.ts";
import { createPiGenerate } from "./piFuel.ts";
import { resolveAiFuel, resolveKeyRefValue, type AiFuelConfig } from "@modu/core/ai/fuel.ts";
import { chat } from "@modu/core/ai/providers.ts";
import { runSpecLoop } from "@modu/core/ai/runner.ts";
import type { PageSpecV2 } from "@modu/core/spec/types.ts";
import { submitSpecProposal, type SpecProposalIo } from "@modu/core/spec/proposal.ts";

import { acquireWorkLease, heartbeatWorkLease, releaseWorkLease } from "../../modu-server/src/workLease.ts";

const USAGE = [
  "用法：modu generate --project <目录> --prompt <需求一句话> [--rounds 6]",
  "                    [--target <pageId>] [--model <id>] [--base-url <url>]",
  "                    [--api-key-ref <ENV名>] [--api-key-file <路径>] [--dry-run] [--json]",
  "",
  "燃料解析顺序：flag → env(MODU_AI_BASE_URL/MODU_AI_MODEL/MODU_AI_KEY_FILE) → .modu/ai.json → 报错",
  "输出：提案落 .modu/proposals/<id>.json（只产提案，应用仍走人审 + ChangeSet）。",
].join("\n");

interface ParsedArgs {
  values: Map<string, string>;
  switches: Set<string>;
}

function parseArgs(args: string[]): ParsedArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg?.startsWith("--")) continue;
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq > 0) {
      values.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(body, next);
      index += 1;
    } else {
      switches.add(body);
    }
  }
  return { values, switches };
}

/** 提案目录 io（Node fs；与 MCP 服务里那份同形，两个载体各自持有，core 不碰 node:path） */
const nodeProposalIo: SpecProposalIo = {
  ensureDir: (dir) => mkdirSync(dir, { recursive: true }),
  writeFile: (dir, name, content) => writeFileSync(path.join(dir, name), content),
  list: (dir) =>
    readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, mtimeMs: statSync(path.join(dir, name)).mtimeMs })),
  remove: (dir, name) => rmSync(path.join(dir, name)),
};

function fail(message: string, json: boolean, extra?: Record<string, unknown>): number {
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message, ...extra }, null, 2)}\n`);
  else console.error(message);
  return 2;
}

export async function runGenerateCli(args: string[]): Promise<number> {
  const { values, switches } = parseArgs(args);
  const json = switches.has("json");
  const dryRun = switches.has("dry-run");

  const projectDir = path.resolve(values.get("project") ?? process.env.MODU_PROJECT_DIR ?? process.cwd());
  if (!existsSync(path.join(projectDir, ".modu", "project.json"))) {
    return fail(`不是 modu 项目目录（缺 ${path.join(projectDir, ".modu", "project.json")}）`, json);
  }

  // 项目级燃料配置（只存引用名；坏 JSON 直接报，不静默降级到 env——否则排障时看到的是「假生效」）
  const projectFuelFile = path.join(projectDir, ".modu", "ai.json");
  let projectFuel: AiFuelConfig | undefined;
  if (existsSync(projectFuelFile)) {
    try {
      projectFuel = JSON.parse(readFileSync(projectFuelFile, "utf8")) as AiFuelConfig;
    } catch (error) {
      return fail(`.modu/ai.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, json);
    }
  }

  const prompt = values.get("prompt")?.trim() ?? "";
  const roundsRaw = values.get("rounds");
  const maxRounds = roundsRaw === undefined ? undefined : Number(roundsRaw);
  if (roundsRaw !== undefined && !Number.isFinite(maxRounds)) return fail(`--rounds 必须是整数：${roundsRaw}`, json);

  const apiKeyFile = values.get("api-key-file");
  let resolution = resolveAiFuel({
    flags: {
      baseURL: values.get("base-url"),
      model: values.get("model"),
      apiKeyRef: apiKeyFile ? `file:${path.resolve(apiKeyFile)}` : values.get("api-key-ref"),
    },
    env: process.env,
    project: projectFuel,
  });

  /*
   * A2A 借进程（ai-harness §4.2 实验路径）：给了 --a2a 就把「一次 LLM 回合」委托给外部 agent，
   * 不需要模型与密钥。循环仍旧在 modu（extract → validate → repair 全走既有实现），
   * 只是燃料换成了对端 agent；对端返回的文本与模型输出同等对待（同样要过校验）。
   */
  const a2aUrl = values.get("a2a") ?? process.env.MODU_AI_A2A_URL;
  if (a2aUrl) {
    const card = await fetchA2aCard(a2aUrl);
    if (!card.ok) return fail(`A2A 端点不可用：${card.problem}`, json);
    if (!json) console.error(`A2A 代理：${card.card?.name ?? a2aUrl}（借进程：循环在 modu，模型在对端）`);
    resolution = {
      ok: true,
      fuel: { baseURL: a2aUrl, model: "a2a", sources: { baseURL: "flag", model: "flag" } },
    } as typeof resolution;
  }

  // opencode 借进程：--opencode <model|default>；凭据由 opencode 自己管，modu 不碰密钥
  const opencodeArg = values.get("opencode") ?? process.env.MODU_AI_OPENCODE;
  const useOpencode = Boolean(opencodeArg);
  const opencodeModel = opencodeArg && opencodeArg !== "default" ? opencodeArg : undefined;
  if (useOpencode && !a2aUrl) {
    if (!json) console.error(`opencode 代理：${opencodeModel ?? "（默认模型）"}`);
    resolution = {
      ok: true,
      fuel: { baseURL: "opencode", model: opencodeModel ?? "opencode:default", sources: { baseURL: "flag", model: "flag" } },
    } as typeof resolution;
  }

  // pi 借进程：--pi <model|default>（实测免费路线 freeflow/kilo-auto/free，cost=0）
  const piArg = values.get("pi") ?? process.env.MODU_AI_PI;
  const usePi = Boolean(piArg) && !a2aUrl && !useOpencode;
  const piModel = piArg && piArg !== "default" ? piArg : undefined;
  if (usePi) {
    if (!json) console.error(`pi 代理：${piModel ?? "（默认模型）"}`);
    resolution = {
      ok: true,
      fuel: { baseURL: "pi", model: piModel ?? "pi:default", sources: { baseURL: "flag", model: "flag" } },
    } as typeof resolution;
  }

  if (!resolution.ok) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, problems: resolution.problems, hint: resolution.hint }, null, 2)}\n`);
    } else {
      console.error("燃料未解析：");
      for (const problem of resolution.problems) console.error(`  - ${problem}`);
      console.error(resolution.hint);
    }
    return 2;
  }

  const { fuel } = resolution;
  const resolvedKey = resolveKeyRefValue(fuel.keyRef, {
    env: process.env,
    readFile: (file) => (existsSync(file) ? readFileSync(file, "utf8") : (() => { throw new Error("missing"); })()),
  });
  // dry-run 只校验形状：不发请求就不需要真实密钥值（CI 可在无凭据环境做配置 lint）。
  // 真跑仍必须 fail-closed——密钥缺失不能靠「匿名重试」蒙混。
  const keyProblems = resolvedKey.problem ? [resolvedKey.problem] : [];
  if (keyProblems.length > 0 && !dryRun) return fail(resolvedKey.problem as string, json);

  // 迭代目标页（可选）：在既有 spec 上改，而不是重写
  let targetSpec: PageSpecV2 | undefined;
  const targetId = values.get("target")?.trim();
  if (targetId) {
    const targetFile = path.join(projectDir, ".modu", "specs", `${targetId}.json`);
    if (!existsSync(targetFile)) return fail(`找不到目标页：${targetFile}`, json);
    try {
      targetSpec = JSON.parse(readFileSync(targetFile, "utf8")) as PageSpecV2;
    } catch (error) {
      return fail(`目标页不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, json);
    }
  }

  if (dryRun) {
    const report = {
      ok: true,
      dryRun: true,
      project: projectDir,
      fuel: {
        baseURL: fuel.baseURL,
        model: fuel.model,
        keyRef: fuel.keyRef ?? null,
        hasKey: Boolean(resolvedKey.key),
        keyNote: resolvedKey.note,
        sources: fuel.sources,
      },
      mode: a2aUrl ? "a2a" : useOpencode ? "opencode" : usePi ? "pi" : "direct",
      promptChars: prompt.length,
      target: targetId ?? null,
      rounds: maxRounds ?? null,
      warnings: keyProblems,
    };
    if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      console.log(`项目：${projectDir}`);
      console.log(`燃料：${fuel.baseURL} · ${fuel.model}（baseURL=${fuel.sources.baseURL} model=${fuel.sources.model} key=${fuel.sources.keyRef ?? "无"}）`);
      console.log(`凭据：${report.fuel.keyNote}`);
      for (const problem of keyProblems) console.log(`  ! ${problem}`);
      console.log(`提示词：${prompt.length} 字符${prompt ? "" : "（--dry-run 可省略）"}；目标页：${targetId ?? "（新建）"}`);
      console.log("（--dry-run：未发网络、未写文件）");
    }
    return 0;
  }

  if (!prompt) return fail("缺 --prompt（一句需求）；只想检查配置请加 --dry-run", json);

  const provider = {
    id: "generate-cli",
    label: "modu generate",
    baseURL: fuel.baseURL,
    model: fuel.model,
    apiKeyRef: fuel.keyRef,
    temperature: fuel.temperature,
  };

  // 并发准入（P3）：同一项目默认两个槽位；满了就排队，别等两边都干完才发现冲突
  const lease = acquireWorkLease(projectDir, { kind: "generate" });
  if (!lease.ok) {
    const message = `项目正在被 ${lease.position} 个任务占用（上限 ${2}）：请等前一个完成，或稍后重试`;
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, queued: true, position: lease.position, error: message }, null, 2)}\n`);
    else console.error(message);
    return 3;
  }
  const heartbeat = setInterval(() => {
    if (lease.id) heartbeatWorkLease(projectDir, lease.id);
  }, 60_000);
  if (!json) console.error(`燃料：${fuel.baseURL} · ${fuel.model}；凭据：${resolvedKey.note}`);
  try {
    const loop = await runSpecLoop({
      prompt,
      generate: a2aUrl
      ? createA2aGenerate({ baseUrl: a2aUrl })
      : useOpencode
        ? createOpencodeGenerate({ model: opencodeModel })
        : usePi
          ? createPiGenerate({ model: piModel, timeoutMs: Number(process.env.MODU_AI_PI_TIMEOUT_MS) || 240000 })
          : (turns, onDelta) => chat(provider, resolvedKey.key, { turns, onDelta }),
      targetSpec,
      maxRounds,
      onRound: (trace) => {
        if (json) return;
        const state = trace.errors.length === 0 ? "零错误" : `${trace.errors.length} 个错误`;
        console.error(`[第 ${trace.round} 轮] ${state}`);
      },
    });

    if (!loop.ok || !loop.spec) {
      if (json) {
        process.stdout.write(
          `${JSON.stringify({ ok: false, rounds: loop.rounds, firstErrors: loop.firstErrors, lastErrors: loop.lastErrors }, null, 2)}\n`,
        );
      } else {
        console.error(`未收敛（${loop.rounds} 轮）。最后一轮错误：`);
        for (const error of loop.lastErrors) console.error(`  - ${error}`);
        console.error("可调大 --rounds，或把错误清单交回宿主会话继续修（MCP repair_turn）。");
      }
      return 1;
    }

    const submitted = submitSpecProposal({
      proposalDir: path.join(projectDir, ".modu", "proposals"),
      spec: loop.spec,
      io: nodeProposalIo,
      meta: { source: "cli", rounds: loop.rounds, firstErrors: loop.firstErrors },
    });

    if (!submitted.accepted) {
      if (json) process.stdout.write(`${JSON.stringify({ ...submitted, ok: false }, null, 2)}\n`);
      else {
        console.error("生成成功但提案被拒（不该发生——说明校验与提交闸门分叉了）：");
        for (const error of submitted.errors) console.error(`  - ${error}`);
      }
      return 1;
    }

    const proposalPath = path.join(".modu", "proposals", submitted.file ?? `${submitted.proposalId}.json`);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, accepted: true, proposalId: submitted.proposalId, path: proposalPath, rounds: loop.rounds, firstErrors: loop.firstErrors }, null, 2)}\n`,
      );
    } else {
      console.log(`提案已写入 ${proposalPath}（${loop.rounds} 轮收敛）`);
      console.log("下一步：人工过目 diff → 走 ChangeSet / spec_apply（本命令不应用、不写配置）。");
    }
  } finally {
    clearInterval(heartbeat);
    if (lease.id) releaseWorkLease(projectDir, lease.id);
  }

  return 0;
}

export { USAGE as GENERATE_USAGE };
