/**
 * 项目配置文件的**纯校验器**（按文件一份实现，两个调用方共用）。
 *
 * 为什么要有这个模块（2026-11-11，契约稳定 P0 止血）：
 * 同一批 `.modu/*.json` 有两条写入路径 —— `modu check`（人/CI 自查）与提案落盘
 * （`applyChangeSet`，驾驶舱勾选后 `modu change apply`）。此前只有前者有校验，
 * 应用器只核 `page` 与 `iam` 两类，**其余 kind 是「批准了就照写」**：菜单里填一个
 * 不存在的 `parentId`、主题里填 `#GGG`、模型里删掉一个被命令引用的字段，都能落进
 * 项目目录，事后才由 `modu check` 或运行时发现。
 *
 * 两条路径各写一套校验器同样是隐患（「check 说没事、应用器说不行」），所以：
 * 这里只放**与项目目录无关的纯函数**（输入是文件内容，输出 errors/warnings），
 * `check.ts` 负责读盘后调用，`changeApply.ts` 拿提案里的 `after` 直接调用。
 *
 * 纪律：**这里不读盘、不查跨文件引用**（如 schedules 的 command 是否存在、模型的
 * 字段是否被规则引用）——那些需要整个项目上下文，属于 `check.ts` 的装配职责；
 * 应用器只挡「这份文件自己就不成立」的坏内容。宁可在这里少报，也不要让两边口径分叉。
 */
import { validateMenuItems } from "@modu/core/lowcode/menuSchema.ts";
import { parseModelsFile } from "@modu/core/models/modelFile.ts";
import { validateModelSpec } from "@modu/core/models/types.ts";
import { validateTheme } from "@modu/core/theme/spec.ts";
import { parseChartsFile, parseMetricsFile, type MetricSpec } from "@modu/core/analytics/metrics.ts";
import { validateApiSpec } from "@modu/core/api/spec.ts";
import type { ModelSpec } from "@modu/core/models/types.ts";

/** 校验结果（与 check.ts 的 Section 语义一致：errors 阻塞、warnings 只提示） */
export interface FileVerdict {
  errors: string[];
  warnings: string[];
}

function asArray(raw: unknown, name: string): { list?: unknown[]; errors: string[] } {
  if (!Array.isArray(raw)) return { errors: [`${name} 顶层必须是数组`] };
  return { list: raw, errors: [] };
}

// ---------------------------------------------------------------- theme.json

/**
 * 主题（外观）。真正的规则在 `@modu/core/theme/spec.ts` 的 `validateTheme`——
 * 这里只是给两条写入路径一个共同的入口，**不在本模块重写色值规则**。
 *
 * 同步（不是 async）：`applyChangeSet` 本身是同步函数，提案落盘不可能 await。
 * 两个依赖文件都保证「Node 可 import、无 React」，静态导入不会把 JSX 拉进服务端。
 */
export function validateThemeFile(raw: unknown): FileVerdict {
  const verdict = validateTheme(raw);
  return { errors: verdict.errors, warnings: verdict.warnings };
}

// ---------------------------------------------------------------- datasources.json

/** 明文凭据字段：只允许 `authRef` / `apiKeyRef` 这类引用名（铁律 1） */
const PLAINTEXT_CREDENTIAL_KEYS = ["apiKey", "token", "password", "secret"];

export function validateDatasourcesFile(raw: unknown): FileVerdict {
  const { list, errors } = asArray(raw, "datasources.json");
  if (!list) return { errors, warnings: [] };
  const seen = new Set<string>();
  list.forEach((item, index) => {
    const record = (item ?? {}) as Record<string, unknown>;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      errors.push(`[${index}] 必须是对象`);
      return;
    }
    if (typeof record.id !== "string" || !record.id) errors.push(`[${index}] 缺 id`);
    else if (seen.has(record.id)) errors.push(`[${index}] id 重复：${record.id}`);
    else seen.add(record.id);
    if (typeof record.kind !== "string" || !record.kind) errors.push(`[${index}] 缺 kind`);
    if (record.connector !== undefined && (typeof record.connector !== "string" || record.connector === "")) errors.push(`[${index}] connector 必须是非空 manifest id`);
    for (const key of PLAINTEXT_CREDENTIAL_KEYS) {
      if (key in record) errors.push(`[${index}] 出现明文凭据字段 ${key}（只允许 authRef/apiKeyRef 引用名）`);
    }
  });
  return { errors, warnings: [] };
}

// ---------------------------------------------------------------- models.json

export function validateModelsFile(raw: unknown): FileVerdict {
  // 形态解析走 parseModelsFile 单源：裸数组或 { models: [...] } 信封都收（与 serve 装载同一口径，
  // 旧实现在这里只收数组——「serve 认、check 不认」正是要消灭的分叉）。
  let list: unknown[];
  try {
    list = parseModelsFile(raw, "models.json");
  } catch (error) {
    return { errors: [error instanceof Error ? error.message : String(error)], warnings: [] };
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  list.forEach((model, index) => {
    const id = (model as { id?: unknown })?.id;
    const verdict = validateModelSpec(model);
    if (!verdict.ok) errors.push(`[${index}] ${String(id ?? "?")}: ${verdict.errors[0] ?? "非法模型"}`);
    if (typeof id === "string" && id) {
      if (seen.has(id)) errors.push(`[${index}] 模型 id 重复：${id}`);
      seen.add(id);
    }
  });
  return { errors, warnings: [] };
}

// ---------------------------------------------------------------- metrics.json / charts.json / api.json

/** 指标清单（.modu/metrics.json）：与分析执行器装载同一份 parseMetricsFile（fail-closed） */
export function validateMetricsFile(raw: unknown): FileVerdict {
  const parsed = parseMetricsFile(raw);
  return { errors: parsed.errors, warnings: [] };
}

/**
 * 图表清单（.modu/charts.json）：引用校验需要当前/候选指标清单，由调用方传入。
 * 不做磁盘读取——与上面的纯函数纪律一致（跨文件由 apply/check 装配）。
 */
export function validateChartsFile(raw: unknown, metrics: readonly MetricSpec[]): FileVerdict {
  const parsed = parseChartsFile(raw, metrics);
  return { errors: parsed.errors, warnings: [] };
}

/** 对外接口声明（.modu/api.json）：字段引用校验需要项目模型，由调用方传入 */
export function validateApiFile(raw: unknown, models: readonly ModelSpec[]): FileVerdict {
  const verdict = validateApiSpec(raw, models);
  return { errors: verdict.errors, warnings: verdict.warnings };
}

// ---------------------------------------------------------------- menus.json

/**
 * 菜单（`.modu/menus.json` 是**扁平数组**，树由 `parentId` 拼）。
 *
 * 此前 `modu check` 连菜单都不看，而菜单是最容易被提案改坏的一份：删掉一个 `group`
 * 会让它的子项全部变成孤儿（侧栏里静默消失），填错 `path` 则挂出一个打不开的入口。
 *
 * **规则本身不在这里**：`@modu/core/lowcode/menuSchema.ts` 的 `validateMenuItems`
 * 已经是菜单的唯一实现（配置台菜单管理与 MCP `menu_replace` 共用），且它是纯函数
 * （只有 `import type`，不拉 React/store）。这里只做转接 + 一条 warning 级提醒——
 * 如果再照抄一份 id/kind/parentId 规则，就是第三套口径（连环检测都会抄漏）。
 */
export function validateMenuFile(raw: unknown): FileVerdict {
  const verdict = validateMenuItems(raw);
  const warnings: string[] = [];
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { menus?: unknown })?.menus)
      ? ((raw as { menus: unknown[] }).menus)
      : [];
  list.forEach((item, index) => {
    const record = (item ?? {}) as Record<string, unknown>;
    if (record.kind === "group" && typeof record.path === "string" && record.path.trim() !== "") {
      warnings.push(`menus[${index}] kind=group 的 path 不会被使用（分组只做容器）：${record.path}`);
    }
  });
  return { errors: [...verdict.errors], warnings };
}

// ---------------------------------------------------------------- schedules.json

export interface ScheduleFileOptions {
  /** 命令 id 集合：给了就校验 `command` 存在（check.ts 有全量 bundle；应用器没有） */
  commandIds?: Set<string>;
  /** cron 解析（runtime.ts 的同一实现）；不给则只做「cron 与 everyMinutes 二选一」的结构检查 */
  parseCron?: (text: string) => unknown;
  isValidTimeZone?: (zone: string) => boolean;
}

export function validateSchedulesFile(raw: unknown, options: ScheduleFileOptions = {}): FileVerdict {
  const { list, errors } = asArray(raw, "schedules.json");
  const warnings: string[] = [];
  if (!list) return { errors, warnings };
  const seen = new Set<string>();
  list.forEach((entry, index) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      errors.push(`[${index}] 必须是对象`);
      return;
    }
    if (typeof record.id !== "string" || !record.id) errors.push(`[${index}] 缺 id`);
    else if (seen.has(record.id)) errors.push(`[${index}] 调度 id 重复：${record.id}`);
    else seen.add(record.id);
    if (typeof record.command !== "string" || !record.command) {
      errors.push(`[${index}] 缺 command`);
    } else if (options.commandIds && !options.commandIds.has(record.command)) {
      errors.push(`[${index}] command 不存在：${record.command}`);
    }
    const cronText = typeof record.cron === "string" ? record.cron.trim() : "";
    const hasEvery = Number.isFinite(record.everyMinutes) && (record.everyMinutes as number) > 0;
    if (cronText === "") {
      if (!hasEvery) errors.push(`[${index}] 需要 everyMinutes（正数）或 cron（5 段表达式）`);
    } else {
      if (options.parseCron && !options.parseCron(cronText)) errors.push(`[${index}] cron 表达式非法：${cronText}`);
      if (
        record.timeZone !== undefined &&
        (typeof record.timeZone !== "string" || (options.isValidTimeZone ? !options.isValidTimeZone(record.timeZone) : false))
      ) {
        errors.push(`[${index}] timeZone 非法：${String(record.timeZone)}`);
      }
      if (hasEvery) warnings.push(`[${index}] 同时给了 cron 与 everyMinutes：运行期以 cron 为准`);
    }
    if (record.after !== undefined) {
      if (typeof record.after !== "string" || record.after === "") errors.push(`[${index}] after 必须是调度 id`);
      else if (record.after === record.id) errors.push(`[${index}] after 不能指向自己`);
    }
  });
  const ids = new Set(list.map((entry) => (entry as { id?: unknown })?.id).filter((id): id is string => typeof id === "string"));
  for (const [index, entry] of list.entries()) {
    const record = (entry ?? {}) as Record<string, unknown>;
    if (typeof record.after === "string" && record.after !== "" && !ids.has(record.after)) errors.push(`[${index}] after 指向不存在的调度：${record.after}`);
  }
  // 环检测：after 链上有环会让两条调度永远互相等待
  const afterOf = new Map<string, string>();
  for (const entry of list) {
    const record = (entry ?? {}) as Record<string, unknown>;
    if (typeof record.id === "string" && typeof record.after === "string") afterOf.set(record.id, record.after);
  }
  for (const start of afterOf.keys()) {
    const seen = new Set<string>();
    let cursor: string | undefined = start;
    while (cursor !== undefined) {
      if (seen.has(cursor)) { errors.push(`after 存在环：${start}`); break; }
      seen.add(cursor);
      cursor = afterOf.get(cursor);
    }
  }
  return { errors, warnings };
}

// ---------------------------------------------------------------- 逻辑五件（rules/commands/machines/integrations/functions）

/** 逻辑文件白名单：名字 → 顶层形状 */
export const LOGIC_FILES = ["rules.json", "commands.json", "machines.json", "integrations.json", "functions.json"] as const;

/**
 * 逻辑文件的**结构**校验（不跑 MBEL）。
 *
 * 完整的 `validateLogic` 要加载 wasm 内核、且需要 models 上下文，属于 `modu check`
 * 与 `modu lintLogic` 的活。应用器这一层只挡最贵的错误：文件不是数组、条目没有 id、
 * id 重复——这三类一旦落盘，`modu check` 全红且页面无法回滚到「上次能跑」的状态。
 * `functions.json` 是对象（`{version, functions:[...]}`），单独分支。
 */
export function validateLogicFile(fileName: string, raw: unknown): FileVerdict {
  if (!(LOGIC_FILES as readonly string[]).includes(fileName)) {
    return { errors: [`不认识的逻辑文件：${fileName}（只接受 ${LOGIC_FILES.join(" / ")}）`], warnings: [] };
  }
  if (fileName === "functions.json") {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["functions.json 顶层必须是对象 {version, functions}"], warnings: [] };
    const fn = (raw as Record<string, unknown>).functions;
    if (!Array.isArray(fn)) return { errors: ["functions.json 缺 functions 数组"], warnings: [] };
    const errors: string[] = [];
    const seen = new Set<string>();
    fn.forEach((item, index) => {
      const name = (item as { name?: unknown })?.name;
      if (typeof name !== "string" || !name) errors.push(`functions[${index}] 缺 name`);
      else if (seen.has(name)) errors.push(`functions[${index}] 函数名重复：${name}`);
      else seen.add(name);
    });
    return { errors, warnings: [] };
  }
  const { list, errors } = asArray(raw, fileName);
  if (!list) return { errors, warnings: [] };
  const seen = new Set<string>();
  list.forEach((entry, index) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      errors.push(`[${index}] 必须是对象`);
      return;
    }
    if (typeof record.id !== "string" || !record.id) errors.push(`[${index}] 缺 id`);
    else if (seen.has(record.id)) errors.push(`[${index}] id 重复：${record.id}`);
    else seen.add(record.id);
  });
  return { errors, warnings: [] };
}
