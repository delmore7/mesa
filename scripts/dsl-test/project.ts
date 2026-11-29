/**
 * DSL 项目装载（`.modu/` 项目模式；dsl-testing-and-formal.md §2.2）。
 *
 * 目录约定：
 *   <projectDir>/.modu/rules.json | machines.json | commands.json | integrations.json
 *   <projectDir>/.modu/logic/functions.json    （MBEL functions file v1，表达式函数集）
 *   <projectDir>/.modu/specs/ 下的 .json      （PageSpec v2；旧布局 pages/ 仍兼容，见下）
 *   <projectDir>/.modu/tests/ 下的 .test.json（测试工件，任意层级）
 *
 * 测试文件与 spec 一样是数据：先过完整性校验（target 必须存在），再执行。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import type { SlotHandler } from "@modu/core/logic/types.ts";
import { readKind } from "../../modu-server/src/logicFiles.ts";
import { resolveExtensionHost } from "../../modu-server/src/extensionHost.ts";
import type { TestFile } from "./types.ts";

export interface DslProject {
  dir: string;
  bundle: {
    rules: Array<Record<string, unknown>>;
    machines: Array<Record<string, unknown>>;
    commands: Array<Record<string, unknown>>;
    integrations: Array<Record<string, unknown>>;
    functions: Array<Record<string, unknown>>;
    /** 项目模型声明：batch 的 `model` 是模型 id，真表名在 `table` 里（两者不必同名） */
    models: Array<Record<string, unknown>>;
  };
  pages: Map<string, Record<string, unknown>>;
  tests: Array<{ file: string; raw: TestFile }>;
  /** 装载期错误（JSON 解析失败、插件加载失败等）——由 verify 门禁断言为空 */
  loadErrors: Array<{ file: string; error: string }>;
  /** 项目插件表（surface:"server"）；由 attachProjectPlugins 在跑用例前补上 */
  plugins?: Map<string, SlotHandler>;
}

const BUNDLE_FILES = ["rules", "machines", "commands", "integrations"] as const;

function readJson(file: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(file, "utf8")) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function listJsonFiles(dir: string): string[] {
  if (!statSync(dir).isDirectory()) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".json")) out.push(full);
    }
  };
  walk(dir);
  return out;
}

export function loadProject(projectDir: string): DslProject {
  const moduDir = path.join(projectDir, ".modu");
  const loadErrors: Array<{ file: string; error: string }> = [];
  const bundle: DslProject["bundle"] = { rules: [], machines: [], commands: [], integrations: [], functions: [], models: [] };

  for (const name of BUNDLE_FILES) {
    /*
     * 与 serve / check / MCP 写通道**同一份读取实现**（logicFiles.readKind）：
     * 单文件与 `.modu/<kind>/<module>.json` 目录两种布局语义等价（logic-write-and-check.md §1b）。
     * 装载器若继续只认单文件，目录化项目的测试工件会集体变成「target 不存在」——
     * 拆分本身是显式动作，但测试链不能因此静默失去覆盖。
     */
    const read = readKind(projectDir, name);
    for (const problem of read.problems) loadErrors.push({ file: `.modu/${name}`, error: problem });
    bundle[name] = read.entries as Array<Record<string, unknown>>;
  }

  // 项目模型：batch 命令要靠它把「模型 id」解析成真表名（服务端走 models.json 的 tableById）。
  // 缺文件不是错误——只有 batch 命令需要，纯规则/页面项目不声明模型也合法。
  const modelsFile = path.join(moduDir, "models.json");
  try {
    statSync(modelsFile);
    const parsed = readJson(modelsFile);
    if (!parsed.ok) {
      loadErrors.push({ file: path.relative(projectDir, modelsFile), error: parsed.error });
    } else if (!Array.isArray(parsed.value)) {
      loadErrors.push({ file: path.relative(projectDir, modelsFile), error: "models.json 顶层必须是数组" });
    } else {
      bundle.models = parsed.value as Array<Record<string, unknown>>;
    }
  } catch {
    // 没有 models.json：保持空数组
  }

  // 表达式函数集：与生产同一位置（.modu/logic/functions.json），信封与裸数组都收
  const functionsFile = path.join(moduDir, "logic", "functions.json");
  let functionsExists = false;
  try {
    statSync(functionsFile);
    functionsExists = true;
  } catch {
    functionsExists = false;
  }
  if (functionsExists) {
    const parsed = readJson(functionsFile);
    if (!parsed.ok) {
      loadErrors.push({ file: path.relative(projectDir, functionsFile), error: parsed.error });
    } else {
      const value = parsed.value;
      const list = Array.isArray(value)
        ? value
        : Array.isArray((value as Record<string, unknown>)?.functions)
          ? ((value as Record<string, unknown>).functions as unknown[])
          : undefined;
      if (!list) {
        loadErrors.push({
          file: path.relative(projectDir, functionsFile),
          error: "functions.json 既不是数组，也没有 functions 数组字段（形如 {\"version\":1,\"functions\":[...]}）",
        });
      } else {
        bundle.functions = list as Array<Record<string, unknown>>;
      }
    }
  }

  const pages = new Map<string, Record<string, unknown>>();
  // 现行落点是 .modu/specs/（hub/cockpit/发布都读这里，见 projectConfig.ts、cockpitData.ts）；
  // .modu/pages/ 是旧布局，只有本装载器认识——只读 specs 会让老项目的页面用例集体失效，
  // 只读 pages 会让按现行约定摆的项目在应用里能跑、在测试里「没有页面」。两个都读，specs 优先。
  const pageFiles: string[] = [];
  for (const dir of ["specs", "pages"]) {
    try {
      pageFiles.push(...listJsonFiles(path.join(moduDir, dir)));
    } catch {
      /* 目录不存在 = 该布局没用，不是错误 */
    }
  }
  for (const file of pageFiles) {
    const parsed = readJson(file);
    if (!parsed.ok) {
      loadErrors.push({ file: path.relative(projectDir, file), error: parsed.error });
      continue;
    }
    const spec = parsed.value as Record<string, unknown>;
    const id = typeof spec.id === "string" ? spec.id : path.basename(file, ".json");
    pages.set(id, spec);
  }

  const tests: Array<{ file: string; raw: TestFile }> = [];
  const testsDir = path.join(moduDir, "tests");
  let testFiles: string[] = [];
  try {
    testFiles = listJsonFiles(testsDir);
  } catch {
    testFiles = [];
  }
  for (const file of testFiles) {
    if (!file.endsWith(".test.json")) continue;
    const parsed = readJson(file);
    if (!parsed.ok) {
      loadErrors.push({ file: path.relative(projectDir, file), error: parsed.error });
      continue;
    }
    tests.push({ file: path.relative(projectDir, file), raw: parsed.value as TestFile });
  }

  return { dir: projectDir, bundle, pages, tests, loadErrors };
}

/**
 * 给项目补上插件表（L160）：`modu test` 与 serve 共用同一个加载器（pluginFiles.ts），
 * 否则含 `{plugin}` 步骤的命令用例永远 PLUGIN_NOT_FOUND——定制逻辑恰好是测试覆盖最薄的地方。
 *
 * 加载失败**收进 loadErrors** 而不是直接抛/退出：CLI 的 --json 契约要求 stdout 始终是
 * 合法 JSON（verify:dsl 会 parse），坏插件也应表现为「这条项目测试红」，不是解析崩溃。
 */
export async function attachProjectPlugins(project: DslProject): Promise<DslProject> {
  try {
    const loaded = await (await resolveExtensionHost(project.dir)).loadProject(project.dir);
    project.plugins = loaded.handlers;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : String(error);
    project.loadErrors.push({
      file: ".modu/scripts",
      error: `插件加载失败${code ? `（${code}）` : ""}：${message}`,
    });
  }
  return project;
}
