/**
 * `modu check` 的 `system.json` 分节（N 卡 R0）。
 *
 * 单独成模块的理由：它是**纯文件面**检查（不连库、不启 MBEL），
 * 因此可以在任何运行时下被 `verify:system-diff` 直接调用——
 * 混在 `check.ts` 里就得连带加载命令管道，Node 版本不够时整段测不了。
 *
 * 检查三件事：
 *  1. 形状：文件必须是对象、`version` 必须是 1；
 *  2. 生效配置合法：校验 `mergeSystemSpec(raw)`（出厂只有 `{"version":1}` 是合法状态）；
 *  3. 漂移：识别「与平台 base 逐字段全等」的陈旧拷贝，`--fix` 剥离为纯差异。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { stableEqual, stripBaseEntries } from "@modu/core/system/diff.ts";
import { mergeSystemSpec, validateSystemSpec } from "@modu/core/system/spec.ts";

export interface CheckSection {
  name: string;
  errors: string[];
  warnings: string[];
}

/**
 * `--fix` 的硬约束：剥离前后**合并结果必须完全一致**。
 * 不一致说明这些条目不是纯拷贝，剥离会改变行为——此时拒绝写文件，绝不「修一下看看」。
 */
export function systemSection(projectDir: string, fix: boolean): CheckSection | undefined {
  const file = path.join(projectDir, ".modu", "system.json");
  if (!existsSync(file)) return undefined;
  const errors: string[] = [];
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    return {
      name: "system.json",
      errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`],
      warnings,
    };
  }

  /*
   * `mergeSystemSpec` 会把 version 强制写回 1，所以校验合并结果看不出「文件里写了 version 2」。
   * 版本号是升级信号，写错必须报出来，不能被合并悄悄吞掉。
   */
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push('必须是一个对象（可以直接是 {"version": 1}）');
    return { name: "system.json", errors, warnings };
  }
  if ((raw as { version?: unknown }).version !== 1) {
    errors.push(`version 必须为 1，实际 ${String((raw as { version?: unknown }).version)}`);
  }

  const merged = mergeSystemSpec(raw);
  const verdict = validateSystemSpec(merged);
  errors.push(...verdict.errors);
  warnings.push(...verdict.warnings);

  const { spec: strippedSpec, stripped } = stripBaseEntries(raw);
  if (stripped.length === 0) {
    if (fix) warnings.push("system.json 已是纯差异，无需收敛");
    return { name: "system.json", errors, warnings };
  }

  if (!fix) {
    warnings.push(
      `含 ${stripped.length} 条陈旧全量拷贝：${stripped.join("、")}——平台对这些字段的修复不会生效；\`modu check --fix\` 可剥离`,
    );
    return { name: "system.json", errors, warnings };
  }

  const after = mergeSystemSpec(strippedSpec);
  if (!stableEqual(merged, after)) {
    errors.push("剥离全等条目会改变生效配置（判定有误），已放弃 --fix，请人工核对");
    return { name: "system.json", errors, warnings };
  }
  try {
    writeFileSync(file, `${JSON.stringify(strippedSpec, null, 2)}\n`, "utf8");
    warnings.push(`已剥离 ${stripped.length} 条陈旧全量拷贝，已收敛为纯差异：${stripped.join("、")}`);
  } catch (error) {
    errors.push(`写回失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return { name: "system.json", errors, warnings };
}

/**
 * `modu check` 的 `envs.json` 分节（N 卡 R1.6）。
 *
 * 为什么环境登记也要查：登记表是**跨目录**的引用（每条指向一个兄弟目录），
 * 而目录会被人手工删、被 `git clean` 清掉、被换机器后不存在。三种失配的症状都不报错：
 *   ① 目录没了 → `modu apps status` 里那个应用起不来，但看不出是因为环境被删；
 *   ② 环境里 `project.json` 的 id 被改回父项目 id → `MODU_PG_DSN_TEMPLATE` 展开出**同一个库**，
 *      于是「环境隔离」只剩目录隔离，两边数据互相覆盖（这条是 error，不是 warning）；
 *   ③ 登记的 appId 与目录里的 id 不一致 → `env list` 显示的库名是假的。
 */
export function envsSection(projectDir: string): CheckSection | undefined {
  const file = path.join(projectDir, ".modu", "envs.json");
  if (!existsSync(file)) return undefined;
  const errors: string[] = [];
  const warnings: string[] = [];

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    return { name: "envs.json", errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`], warnings };
  }
  const envs = (raw as { envs?: unknown }).envs;
  if (!Array.isArray(envs)) return { name: "envs.json", errors: ["缺少 envs 数组"], warnings };

  const parentId = (() => {
    try {
      const manifest = JSON.parse(readFileSync(path.join(projectDir, ".modu", "project.json"), "utf8")) as { id?: unknown };
      return typeof manifest.id === "string" ? manifest.id : undefined;
    } catch {
      return undefined;
    }
  })();

  const seen = new Set<string>();
  for (const entry of envs as Array<Record<string, unknown>>) {
    const name = typeof entry.name === "string" ? entry.name : "";
    const dir = typeof entry.dir === "string" ? entry.dir : "";
    const appId = typeof entry.appId === "string" ? entry.appId : "";
    if (!name || !dir) {
      errors.push("有环境条目缺 name 或 dir");
      continue;
    }
    if (seen.has(name)) errors.push(`环境名重复：${name}`);
    seen.add(name);

    const envManifestFile = path.join(dir, ".modu", "project.json");
    if (!existsSync(envManifestFile)) {
      warnings.push(`环境 ${name} 的目录不存在（${dir}）——目录被删了？从 envs.json 去掉这一条或重建`);
      continue;
    }
    try {
      const envManifest = JSON.parse(readFileSync(envManifestFile, "utf8")) as { id?: unknown };
      const envId = typeof envManifest.id === "string" ? envManifest.id : undefined;
      if (parentId && envId === parentId) {
        errors.push(
          `环境 ${name} 的 project.json id 与父项目相同（${parentId}）：MODU_PG_DSN_TEMPLATE 会展开出同一个库，数据会串`,
        );
      } else if (appId && envId !== appId) {
        warnings.push(`环境 ${name} 登记的 appId 是 ${appId}，但目录里是 ${String(envId)}——env list 显示的库名会是假的`);
      }
    } catch (error) {
      warnings.push(`环境 ${name} 的 project.json 读不出来：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { name: "envs.json", errors, warnings };
}
