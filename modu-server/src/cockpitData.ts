/**
 * 驾驶舱六面的数据装配（N 卡 R2-B B2）。
 *
 * 这一层只做一件事：**把项目目录读成一个快照**。没有写、没有缓存、没有推断式补全。
 * 三条判据决定了具体写法：
 *
 *   1. **读不出来的东西要说话**：坏 JSON 进 `problems` 并把条目标 `broken`，
 *      而不是 `catch { return [] }`。空数组会让人得出「这个项目没有页面」的结论，
 *      而真相是「文件坏了」——两者要采取的下一步完全不同。
 *   2. **凭据不出门**：数据源只报 `hasCredential`（引用名在环境变量里存不存在），
 *      不返回引用名、更不返回值。驾驶舱是本机工具，但「本机」不等于「可以随便打印口令」。
 *   3. **判定复用而不是重写**：配置校验用 `modu check` 的同一批 section 函数，
 *      逻辑校验用 `logicFiles.validateBundle`。驾驶舱说「没问题」而 `modu check` 说「有错」，
 *      是这类工具最伤信誉的失败模式。
 *
 * 平台管理五页的处理（任务卡 §2.1 影响 4）：它们**不在页面树里**（没有 spec 文件，
 * 由骨架 React 实现），但**在权限矩阵里**，标 `orchestratable: false`。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { resourcePermission } from "@modu/core/iam/model.ts";
import type {
  CockpitCheck,
  CockpitData,
  CockpitDatasource,
  CockpitLogic,
  CockpitLogicEntry,
  CockpitModel,
  CockpitNextStep,
  CockpitPageDetail,
  CockpitPageEntry,
  CockpitPages,
  CockpitPermissions,
  CockpitProgressStage,
  CockpitSnapshot,
  CockpitTestEntry,
} from "@modu/core/cockpit/types.ts";

import { readEnvRegistry } from "./envs.ts";
import { openIamStorage } from "./iamStorage.ts";
import { listProposals } from "./proposalStore.ts";
import { readIamSourceConfig } from "./projectConfig.ts";
import { hashOfValue } from "./proposalStore.ts";
import { buildRelease } from "./cockpitRelease.ts";
import { buildMatrixRows, datasourceDescriptors, grantCode, resourceCandidates } from "./cockpitMatrix.ts";

type Json = Record<string, unknown>;

function moduFile(projectDir: string, relative: string): string {
  return path.join(projectDir, ".modu", relative);
}

interface ReadJson {
  value: unknown;
  problem?: string;
  exists: boolean;
}

function readJson(projectDir: string, relative: string): ReadJson {
  const file = moduFile(projectDir, relative);
  if (!existsSync(file)) return { value: undefined, exists: false };
  try {
    return { value: JSON.parse(readFileSync(file, "utf8")), exists: true };
  } catch (error) {
    return {
      value: undefined,
      exists: true,
      problem: `.modu/${relative} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function asArray(value: unknown): Json[] {
  return Array.isArray(value) ? (value.filter((item) => item && typeof item === "object") as Json[]) : [];
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** 只读语义摘要：把条件/动作对象压成一句可读短句（**不**做自然语言生成/编辑） */
function shortValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (!value || typeof value !== "object") return "?";
  const row = value as Json;
  const field = str(row.field ?? row.path ?? row.key ?? row.name);
  const op = str(row.op ?? row.operator ?? row.compare);
  const raw = row.value ?? row.expected ?? row.amount;
  const valueText = raw === undefined ? "" : shortValue(raw);
  if (field && op && valueText) return `${field} ${op} ${valueText}`;
  if (field && valueText) return `${field} = ${valueText}`;
  const id = str(row.id ?? row.command ?? row.action ?? row.type);
  if (id) return id;
  const text = JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function listOf(entry: Json, keys: string[]): string[] {
  for (const key of keys) {
    if (Array.isArray(entry[key])) return (entry[key] as unknown[]).map(shortValue).filter(Boolean).slice(0, 8);
  }
  return [];
}

/** 元素类型统计（只读预览；不把 props 搬进驾驶舱） */
function elementTypesOf(elements: Json): Array<{ type: string; count: number }> {
  const counts = new Map<string, number>();
  for (const value of Object.values(elements)) {
    const type = value && typeof value === "object" ? str((value as Json).type, "Unknown") : "Unknown";
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([type, count]) => ({ type, count }));
}

// ------------------------------------------------------------------ 页面树

/** PageSpec v2 的**结构**检查（不跑完整 validateSpec：那是 studio/serve 的闸门，需要物料目录） */
function specProblems(spec: Json): string[] {
  const problems: string[] = [];
  if (spec.version !== 2) problems.push(`version 不是 2（${JSON.stringify(spec.version)}）；v1 页面要先迁移`);
  if (typeof spec.id !== "string" || !spec.id) problems.push("缺 id");
  if (typeof spec.title !== "string" || !spec.title) problems.push("缺 title");
  const elements = spec.elements;
  if (!elements || typeof elements !== "object" || Array.isArray(elements)) problems.push("elements 必须是对象");
  else if (typeof spec.root !== "string" || !(spec.root in (elements as Json))) {
    problems.push(`root 指向不存在的元素：${JSON.stringify(spec.root)}`);
  }
  return problems;
}

function pagesSection(projectDir: string): CockpitPages {
  const dir = moduFile(projectDir, "specs");
  const problems: string[] = [];

  /*
   * 旧布局 `.modu/pages/`：早期项目与示例里有这个目录，但**现在的读写约定是 `.modu/specs/`**
   * （`spec/apply.ts:SPECS_SUBDIR`、MCP 的 `specsDir()`、serve 的读路径）。
   * 不把旧目录当页面读——那会让提案 target 指向一个没人读的文件，「应用成功但界面没变」。
   * 也不静默忽略——那会让「0 个页面」看起来像「项目是空的」。所以只报计数与迁移指引。
   */
  const legacy = moduFile(projectDir, "pages");
  if (existsSync(legacy)) {
    const count = readdirSync(legacy).filter((name) => name.endsWith(".json")).length;
    problems.push(
      `.modu/pages/ 是旧布局（${count} 个文件）：当前约定是 .modu/specs/，这些页面不会被读到也不会出现在页面树里；迁移后重试`,
    );
  }

  if (!existsSync(dir)) return { pages: [], problems, unlinked: [] };
  const menus = asArray(readJson(projectDir, "menus.json").value);
  const menuPaths = new Set(menus.map((item) => str(item.path)));
  const pages: CockpitPageEntry[] = [];

  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const relative = `specs/${name}`;
    const read = readJson(projectDir, relative);
    if (read.problem) {
      problems.push(read.problem);
      pages.push({
        id: name.slice(0, -5),
        title: name,
        route: `#/pages/${name.slice(0, -5)}`,
        elements: 0,
        menuAttached: false,
        target: `.modu/${relative}`,
        hash: null,
        problems: [read.problem],
      });
      continue;
    }
    const spec = (read.value ?? {}) as Json;
    const id = str(spec.id) || name.slice(0, -5);
    const pageProblems = specProblems(spec);
    if (pageProblems.length > 0) problems.push(...pageProblems.map((problem) => `${id}: ${problem}`));
    const elements = spec.elements && typeof spec.elements === "object" ? Object.keys(spec.elements as Json).length : 0;
    /*
     * hash 用**文件内容**算（而不是 spec 对象）：提案的 beforeHash 由应用器对同一个
     * 文件算，两处必须逐字节对得上，所以这里不重排字段，直接用解析后的值走同一个算法。
     */
    pages.push({
      id,
      title: str(spec.title, id),
      route: `#/pages/${id}`,
      group: str(spec.group) || undefined,
      elements,
      menuAttached: menuPaths.has(`/pages/${id}`) || menuPaths.has(`pages/${id}`),
      target: `.modu/${relative}`,
      hash: hashOfValue(read.value),
      problems: pageProblems,
      description: str(spec.description) || undefined,
      elementTypes: elementTypesOf(spec.elements && typeof spec.elements === "object" ? (spec.elements as Json) : {}),
    });
  }

  // 菜单挂了但页面不存在：工作台上点进去是 404，属于「交付前必须知道」的事
  for (const item of menus) {
    const pagePath = str(item.path);
    if (!pagePath.startsWith("/pages/") && !pagePath.startsWith("pages/")) continue;
    const pageId = pagePath.replace(/^\/?pages\//, "");
    if (!pages.some((page) => page.id === pageId)) problems.push(`菜单指向不存在的页面：${pageId}（menus.json 里叫「${str(item.label, item.id as string)}」）`);
  }

  const unlinked = pages.filter((page) => !page.menuAttached).map((page) => page.id);
  return { pages, problems, unlinked };
}

// ------------------------------------------------------------------ 规则与测试

const LOGIC_FILES = [
  ["rules", "rule"],
  ["machines", "machine"],
  ["commands", "command"],
  ["integrations", "integration"],
] as const;

function logicDetail(kind: string, entry: Json): string {
  if (kind === "rule") {
    const when = Array.isArray(entry.when) ? entry.when.length : Array.isArray(entry.conditions) ? entry.conditions.length : 0;
    const then = Array.isArray(entry.then) ? entry.then.length : Array.isArray(entry.actions) ? entry.actions.length : 0;
    return `${when} 条件 → ${then} 动作`;
  }
  if (kind === "machine") {
    const states = entry.states && typeof entry.states === "object" ? Object.keys(entry.states as Json).length : 0;
    const transitions = Array.isArray(entry.transitions) ? entry.transitions.length : 0;
    return `${states} 状态 · ${transitions} 迁移`;
  }
  if (kind === "command") return `${Array.isArray(entry.actions) ? entry.actions.length : 0} 个动作`;
  return str(entry.kind) || "集成";
}

function logicSection(projectDir: string): CockpitLogic {
  const problems: string[] = [];
  const entries: CockpitLogicEntry[] = [];

  for (const [file, kind] of LOGIC_FILES) {
    const read = readJson(projectDir, `${file}.json`);
    if (read.problem) {
      problems.push(read.problem);
      continue;
    }
    if (!read.exists) continue;
    const list = asArray(read.value);
    if (!Array.isArray(read.value)) {
      problems.push(`.modu/${file}.json 必须是数组`);
      continue;
    }
    for (const entry of list) {
      const conditions = kind === "rule" ? listOf(entry, ["when", "conditions"]) : [];
      const actions = kind === "rule" || kind === "command" ? listOf(entry, ["then", "actions"]) : [];
      entries.push({
        id: str(entry.id, "?"),
        kind,
        name: str(entry.name ?? entry.title, str(entry.id, "?")),
        enabled: entry.enabled !== false,
        detail: logicDetail(kind, entry),
        problems: [],
        ...(conditions.length > 0 ? { conditions } : {}),
        ...(actions.length > 0 ? { actions } : {}),
      });
    }
  }

  const schedules = readJson(projectDir, "schedules.json");
  if (schedules.problem) problems.push(schedules.problem);
  for (const entry of asArray(schedules.value)) {
    entries.push({
      id: str(entry.id, "?"),
      kind: "schedule",
      name: str(entry.id, "?"),
      enabled: entry.enabled !== false,
      detail: `${str(entry.command)} · ${str(entry.cron) || `每 ${String(entry.everyMinutes ?? "?")} 分钟`}`,
      problems: [],
    });
  }

  // 测试工件：`.modu/tests/**/*.test.json`（布局见 spec/apply.ts 的 externalTestFiles）
  const testsDir = moduFile(projectDir, "tests");
  const tests: CockpitTestEntry[] = [];
  if (existsSync(testsDir)) {
    for (const file of walkJson(testsDir)) {
      const relative = path.relative(moduFile(projectDir, ""), file).split(path.sep).join("/");
      const read = readJson(projectDir, relative);
      const raw = (read.value ?? {}) as Json;
      const cases = Array.isArray(raw.cases) ? raw.cases.length : Array.isArray(raw.assertions) ? raw.assertions.length : 1;
      tests.push({
        file: relative,
        owner: ownerOfTest(relative, raw),
        cases,
      });
    }
  }

  /*
   * 运行记录是**可选**的：`modu test` 目前只打印不落盘，所以这里如实报 null，
   * 让页面显示「未记录」而不是伪造一个「通过」。
   */
  const runFile = readJson(projectDir, "reports/tests.json");
  const lastRun = runFile.value && typeof runFile.value === "object"
    ? (() => {
        const record = runFile.value as Json;
        return {
          at: str(record.at, new Date(0).toISOString()),
          passed: Number(record.passed ?? 0),
          failed: Number(record.failed ?? 0),
        };
      })()
    : undefined;
  if (lastRun) for (const test of tests) test.lastRun = lastRun;

  return { entries, tests, problems, testRunFile: runFile.exists ? ".modu/reports/tests.json" : null };
}

function ownerOfTest(relative: string, raw: Json): string | undefined {
  const target = raw.target;
  if (target && typeof target === "object" && typeof (target as Json).id === "string") return String((target as Json).id);
  const match = relative.match(/external\/([^.]+)\./);
  return match?.[1];
}

function walkJson(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkJson(full));
    else if (entry.endsWith(".json")) out.push(full);
  }
  return out;
}

// ------------------------------------------------------------------ 数据与模型

function dataSection(projectDir: string): CockpitData {
  const problems: string[] = [];
  const datasources: CockpitDatasource[] = [];
  const ds = readJson(projectDir, "datasources.json");
  if (ds.problem) problems.push(ds.problem);
  for (const entry of asArray(ds.value)) {
    const dsProblems: string[] = [];
    if (typeof entry.id !== "string" || !entry.id) dsProblems.push("缺 id");
    if (typeof entry.kind !== "string" || !entry.kind) dsProblems.push("缺 kind");
    for (const key of ["apiKey", "token", "password", "secret"]) {
      if (key in entry) dsProblems.push(`出现明文凭据字段 ${key}（只允许引用名）`);
    }
    datasources.push({
      id: str(entry.id, "?"),
      kind: str(entry.kind, "?"),
      label: str(entry.label) || undefined,
      readOnly: entry.readOnly !== false,
      enabled: entry.enabled !== false,
      hasCredential: Boolean(process.env[str(entry.apiKeyRef)] || process.env[str(entry.authRef)] || entry.apiKeyRef === "vault"),
      problems: dsProblems,
    });
  }

  const models: CockpitModel[] = [];
  const modelRead = readJson(projectDir, "models.json");
  if (modelRead.problem) problems.push(modelRead.problem);
  for (const entry of asArray(modelRead.value)) {
    // `columns` 是项目模型 DSL 的字段声明；`fields` 是早期/人工 overlay 的别名。
    const fields = asArray(entry.columns ?? entry.fields);
    const relations = asArray(entry.relations);
    models.push({
      id: str(entry.id, "?"),
      table: str(entry.table, str(entry.id, "?")),
      fields: fields.length,
      relations: relations.length,
      fieldNames: fields.map((field) => str(field.name ?? field.id, "?")),
      fieldDetails: fields.map((field) => ({
        name: str(field.name ?? field.id, "?"),
        type: str(field.type) || undefined,
        required: field.required === true,
        note: str(field.note) || undefined,
      })),
      relationDetails: relations.map((relation) => ({
        name: str(relation.name) || undefined,
        to: str(relation.to ?? relation.target ?? relation.model ?? relation.ref) || undefined,
        kind: str(relation.kind ?? relation.type) || undefined,
      })),
      problems: [],
    });
  }

  return { datasources, models, problems };
}

// ------------------------------------------------------------------ 权限矩阵

/** 驾驶舱取到的 IAM 输入（db 模式由 loadCockpitIam 预读；file 模式不传，保持原有读文件行为） */
export interface CockpitIamInput {
  source?: "file" | "db";
  value?: unknown;
  problem?: string;
}

/**
 * 驾驶舱的 IAM 取数（docs/requirements/iam-dual-source.md §4 #1）。
 *
 * db 模式不能读 iam.json（运行期根本没用它）：DSN 形态直连只读查询；本地 dataDir
 * 形态在 serve 停着时直接查库，serve 运行中则明确报「无法直读」（PGlite 单写者，
 * 不抢库）——矩阵宁可显示一条可解释的提示，也不拿一份过期的文件当授权视图。
 */
export async function loadCockpitIam(projectDir: string): Promise<CockpitIamInput> {
  const config = readIamSourceConfig(path.join(projectDir, ".modu"));
  if (config.problem) return { source: config.source, problem: `IAM 数据源配置无效：${config.problem}` };
  if (config.source === "file") {
    // 文件模式沿用原读取路径（存在性/解析问题原样进 problems，不在这里另造一套判定）
    const iam = readJson(projectDir, "iam.json");
    return {
      source: "file",
      ...(iam.exists && iam.value && typeof iam.value === "object" ? { value: iam.value } : {}),
      ...(iam.problem ? { problem: iam.problem } : {}),
    };
  }
  try {
    const opened = await openIamStorage(projectDir, { readOnly: true });
    try {
      const read = await opened.storage.read();
      if (!read.ok) return { source: "db", problem: `IAM 授权库读不出来：${read.problems.join("；")}` };
      if (!read.iam) return { source: "db" };
      if (read.problems.length > 0) {
        return { source: "db", value: read.iam, problem: `IAM 授权库校验不通过：${read.problems.slice(0, 5).join("；")}` };
      }
      return { source: "db", value: read.iam };
    } finally {
      await opened.close();
    }
  } catch (error) {
    return {
      source: "db",
      problem:
        `驾驶舱无法直读 IAM 授权库：${error instanceof Error ? error.message : String(error)}` +
        "（db 模式 + serve 运行中属预期——先停 serve，或把 iam.dsnRef 指向外部库）",
    };
  }
}

function permissionsSection(projectDir: string, pages: CockpitPages, iamInput?: CockpitIamInput): CockpitPermissions {
  const problems: string[] = [];
  const warnings: string[] = [];
  let file: Json;
  let hasValue = false;
  let label = "iam.json";
  if (iamInput) {
    if (iamInput.problem) problems.push(iamInput.problem);
    hasValue = iamInput.value !== undefined && iamInput.value !== null && typeof iamInput.value === "object";
    file = (iamInput.value ?? {}) as Json;
    if (iamInput.source === "db") {
      label = "IAM 授权库";
      if (!hasValue && !iamInput.problem) warnings.push("IAM 数据源是库（source=db）且尚未引导：矩阵为空");
    }
  } else {
    const iam = readJson(projectDir, "iam.json");
    if (iam.problem) problems.push(iam.problem);
    hasValue = iam.exists && iam.value !== undefined && iam.value !== null && typeof iam.value === "object";
    file = (iam.value ?? {}) as Json;
  }
  const roles = asArray(file.roles).map((role) => ({
    id: str(role.id, "?"),
    code: str(role.code, "?"),
    name: str(role.name, str(role.code, "?")),
    permissions: 0,
  }));
  const grants = asArray(file.rolePermissions);
  const users = asArray(file.users).map((user) => ({
    id: str(user.id, "?"),
    username: str(user.username, "?"),
    nickname: str(user.nickname) || undefined,
    roles: [] as string[],
  }));
  const userRoles = asArray(file.userRoles);
  for (const link of userRoles) {
    const user = users.find((item) => item.id === str(link.userId));
    const role = roles.find((item) => item.id === str(link.roleId));
    if (user && role) user.roles.push(role.code);
  }
  for (const role of roles) role.permissions = grants.filter((grant) => str(grant.roleId) === role.id).length;
  // custom 档的组织候选：矩阵只投影 iam.json 的 orgs，不自造一份组织树（窄例外 5③）
  const orgs = asArray(file.orgs).map((org) => ({
    id: str(org.id, "?"),
    name: str(org.name, str(org.code, str(org.id, "?"))),
    code: str(org.code) || undefined,
    parentId: org.parentId === null || org.parentId === undefined ? null : str(org.parentId),
  }));

  if (roles.length === 0) warnings.push(`${label} 里没有任何角色：所有权限判定都会落到「拒绝」`);
  if (!roles.some((role) => role.code === "super_admin")) warnings.push("没有 super_admin 角色：改授权只能走 CLI");

  const granted = new Set(grants.map((grant) => grantCode(grant)));
  const manifest = (readJson(projectDir, "project.json").value ?? {}) as Json;
  const authMode = str(manifest.auth, "org");
  /*
   * auth 三档决定数据范围是否有效（studio-cockpit.md §4.4）：
   * `password` 无组织语义（强制全量）、`none` 全放行——这时范围选择器只能禁用，
   * 摆一个不会生效的档位选择器比不摆更糟（人会以为收窄了范围）。
   */
  const authNote =
    authMode === "password"
      ? "项目 auth=password：无组织语义，数据范围恒为「全部（租户内）」——范围档位不落地下推"
      : authMode === "none"
        ? "项目 auth=none：不设权限体系，所有判定恒放行——范围档位不生效"
        : undefined;

  const resources = resourceCandidates({
    resources: readJson(projectDir, "resources.json").value,
    models: readJson(projectDir, "models.json").value,
  });
  const datasources = datasourceDescriptors(readJson(projectDir, "datasources.json").value);

  const rows = buildMatrixRows({
    pages: pages.pages.map((page) => ({ id: page.id, title: page.title })),
    roleIds: roles.map((role) => role.id),
    grants,
    resources,
    datasources,
  });

  for (const row of rows) {
    if (row.kind !== "page") continue;
    if (!granted.has(row.permission) && !granted.has("*")) {
      warnings.push(`页面「${row.label}」没有任何角色授予 ${row.permission}`);
    }
  }

  const unreadResources = resources.filter(
    (resource) => !granted.has(resourcePermission(resource.id, "read")) && !granted.has("*"),
  );
  if (unreadResources.length > 0 && unreadResources.length === resources.length) {
    warnings.push(`${resources.length} 个可授权资源没有任何角色可读：工作台表格对所有人都将是空的`);
  }
  const notWritable = rows.filter((row) => row.kind === "resource" && row.action === "update" && row.writable === false);
  if (notWritable.length > 0) {
    warnings.push(`${notWritable.length} 个资源的「编辑」格当前不可勾（写通道未开：${notWritable[0]?.writeHint ?? ""}）`);
  }

  const uncovered = rows.filter((row) => row.kind === "page" && !Object.values(row.roles).some((cell) => cell.granted));
  if (uncovered.length > 0) warnings.push(`${uncovered.length} 个页面无任何角色可读：上线后本人以外都看不见`);

  return {
    roles,
    users,
    rows,
    problems,
    warnings,
    orgs,
    authMode,
    ...(authNote ? { authNote } : {}),
    iam: hasValue ? (file as Record<string, unknown>) : null,
    iamHash: hasValue ? hashOfValue(file) : null,
  };
}

// ------------------------------------------------------------------ 总览

function overviewSection(
  projectDir: string,
  parts: { pages: CockpitPages; logic: CockpitLogic; data: CockpitData; permissions: CockpitPermissions },
): CockpitSnapshot["overview"] {
  const manifestRead = readJson(projectDir, "project.json");
  const manifest = (manifestRead.value ?? {}) as Json;
  const proposals = listProposals(projectDir).entries;
  const envs = readEnvRegistry(projectDir).registry.envs;
  const menus = asArray(readJson(projectDir, "menus.json").value);

  const health: CockpitCheck[] = [];
  if (manifestRead.problem) health.push({ id: "manifest", label: "project.json", status: "fail", detail: manifestRead.problem });
  else if (!manifestRead.exists) health.push({ id: "manifest", label: "project.json", status: "fail", detail: "缺 .modu/project.json：这不是一个 modu 项目" });
  if (parts.pages.problems.length > 0) health.push({ id: "pages", label: "页面", status: "fail", detail: `${parts.pages.problems.length} 处问题` });
  if (parts.logic.problems.length > 0) health.push({ id: "logic", label: "业务逻辑", status: "fail", detail: `${parts.logic.problems.length} 处问题` });
  if (parts.data.problems.length > 0) health.push({ id: "data", label: "数据", status: "warn", detail: `${parts.data.problems.length} 处问题` });
  if (parts.permissions.warnings.length > 0) health.push({ id: "permissions", label: "权限", status: "warn", detail: `${parts.permissions.warnings.length} 条告警` });
  if (health.length === 0) health.push({ id: "ok", label: "配置", status: "ok", detail: "四个面都没读到问题" });

  const nextSteps: CockpitNextStep[] = [];
  const pending = proposals.filter((entry) => entry.status === "submitted");
  const approved = proposals.filter((entry) => entry.status === "approved");
  if (pending.length > 0) {
    nextSteps.push({
      text: `有 ${pending.length} 份提案等你审批（最新：${pending[0]?.title ?? "-"}）`,
      section: "changes",
      severity: "warn",
    });
  }
  if (approved.length > 0) {
    nextSteps.push({
      text: `有 ${approved.length} 份已批准但未应用`,
      command: "modu change apply <id> --target uat",
      severity: "warn",
    });
  }
  if (parts.pages.unlinked.length > 0) {
    nextSteps.push({
      text: `${parts.pages.unlinked.length} 个页面没挂菜单：工作台上没有入口`,
      section: "pages",
      severity: "info",
    });
  }
  if (parts.logic.tests.length === 0 && parts.logic.entries.length > 0) {
    nextSteps.push({ text: "有业务逻辑但没有任何测试工件", section: "logic", severity: "info" });
  }
  if (envs.length === 0) {
    nextSteps.push({
      text: "还没有 UAT 环境（改完先看再晋升）",
      command: "modu env create uat",
      severity: "info",
    });
  }
  if (nextSteps.length === 0) {
    nextSteps.push({ text: "没有待办：改动请走提案（驾驶舱只评审，不写配置）", section: "changes", severity: "ok" });
  }

  return {
    project: {
      id: str(manifest.id, "?"),
      name: str(manifest.name) || undefined,
      title: str(manifest.title) || undefined,
      auth: str(manifest.auth) || undefined,
      shell: str(manifest.shell) || undefined,
      features: Array.isArray(manifest.features) ? manifest.features.map((item) => String(item)) : undefined,
      dir: projectDir,
    },
    counts: {
      pages: parts.pages.pages.length,
      menus: menus.length,
      datasources: parts.data.datasources.length,
      models: parts.data.models.length,
      rules: parts.logic.entries.filter((entry) => entry.kind === "rule").length,
      machines: parts.logic.entries.filter((entry) => entry.kind === "machine").length,
      commands: parts.logic.entries.filter((entry) => entry.kind === "command").length,
      integrations: parts.logic.entries.filter((entry) => entry.kind === "integration").length,
      tests: parts.logic.tests.length,
      proposals: proposals.length,
    },
    proposals: {
      total: proposals.length,
      pending: pending.length,
      approved: approved.length,
      applied: proposals.filter((entry) => entry.status === "applied").length,
      broken: proposals.filter((entry) => entry.broken).length,
    },
    nextSteps,
    progress: [],
    health,
    recent: recentAudit(projectDir),
    envs: envs.map((entry) => ({
      name: entry.name,
      dir: entry.dir,
      appId: entry.appId,
      exists: existsSync(path.join(entry.dir, ".modu", "project.json")),
    })),
  };
}

function recentAudit(projectDir: string, limit = 20): Array<{ ts: string; action: string; actor: string; summary: string }> {
  const dir = moduFile(projectDir, "audit");
  if (!existsSync(dir)) return [];
  const rows: Array<{ ts: string; action: string; actor: string; summary: string }> = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    for (const line of readFileSync(path.join(dir, name), "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as Json;
        rows.push({
          ts: str(entry.ts, new Date(0).toISOString()),
          action: str(entry.action ?? entry.tool, "?"),
          actor: str(entry.actor, "?"),
          summary: str(entry.summary ?? entry.error ?? entry.result, ""),
        });
      } catch {
        // 坏行跳过：一条坏审计不该让「最近变更」整块消失
      }
    }
  }
  return rows.sort((left, right) => (left.ts < right.ts ? 1 : left.ts > right.ts ? -1 : 0)).slice(0, limit);
}

// ------------------------------------------------------------------ 快照

/** 四阶段进度：由已有的只读事实推导，不引入第二套状态存储 */
function progressOf(
  overview: CockpitSnapshot["overview"],
  parts: { pages: CockpitPages; logic: CockpitLogic; data: CockpitData },
  release: CockpitSnapshot["release"],
): CockpitProgressStage[] {
  const dataDone = overview.counts.datasources > 0 || overview.counts.models > 0;
  const pagesDone = overview.counts.pages > 0;
  const logicCount = overview.counts.rules + overview.counts.machines + overview.counts.commands;
  const logicDone = logicCount > 0 && overview.counts.tests > 0;
  const logicActive = logicCount > 0 || pagesDone;
  const releaseBlocked = release.blocking > 0;

  return [
    {
      id: "data",
      label: "接入数据",
      status: dataDone ? "done" : "active",
      detail: dataDone
        ? `${overview.counts.datasources} 个数据源 · ${overview.counts.models} 个模型`
        : "还没有数据源或模型",
    },
    {
      id: "pages",
      label: "生成页面",
      status: pagesDone ? "done" : dataDone ? "active" : "todo",
      detail: pagesDone
        ? `${overview.counts.pages} 个页面 · ${parts.pages.unlinked.length} 个未挂菜单`
        : "还没有页面",
    },
    {
      id: "logic",
      label: "配置规则",
      status: logicDone ? "done" : logicActive ? "active" : "todo",
      detail: logicCount > 0 ? `${logicCount} 条逻辑 · ${overview.counts.tests} 个测试工件` : "还没有规则/命令",
    },
    {
      id: "release",
      label: "权限与发布",
      status: releaseBlocked ? "blocked" : release.ready ? "done" : "active",
      detail: releaseBlocked ? `${release.blocking} 项阻断` : release.ready ? "发布检查通过" : "待完成发布检查",
    },
  ];
}

/**
 * 读单页 spec（设计器用；只读，不落盘）。
 *
 * `pageId` 只允许安全字符；目标固定 `.modu/specs/<id>.json`，解析后必须仍在项目内。
 * 坏 JSON 与缺文件分开报：前者是「文件在但读不懂」，后者是「没有这一页」。
 */
export function readPageDetail(
  projectDir: string,
  pageId: string,
): { ok: true; detail: CockpitPageDetail } | { ok: false; status: number; problems: string[] } {
  if (!/^[A-Za-z0-9._-]+$/.test(pageId) || pageId === "." || pageId === "..") {
    return { ok: false, status: 400, problems: [`非法页面 id：${pageId}`] };
  }
  const relative = `specs/${pageId}.json`;
  const root = path.resolve(projectDir);
  const file = path.resolve(root, ".modu", relative);
  const expected = path.resolve(root, ".modu", "specs", `${pageId}.json`);
  if (file !== expected) return { ok: false, status: 400, problems: ["页面路径越界"] };
  if (!existsSync(file)) return { ok: false, status: 404, problems: [`页面不存在：.modu/${relative}`] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return {
      ok: false,
      status: 422,
      problems: [`.modu/${relative} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const spec = (parsed ?? {}) as Json;
  const problems = specProblems(spec);
  return {
    ok: true,
    detail: {
      id: str(spec.id) || pageId,
      title: str(spec.title) || pageId,
      target: `.modu/${relative}`,
      hash: hashOfValue(parsed),
      spec: spec as Record<string, unknown>,
      problems,
    },
  };
}

export function buildSnapshot(
  projectDir: string,
  options: { now?: () => Date; workbenchUrl?: string; iam?: CockpitIamInput } = {},
): CockpitSnapshot {
  const root = path.resolve(projectDir);
  const problems: string[] = [];
  if (!existsSync(path.join(root, ".modu"))) {
    problems.push(`不是项目目录（缺 ${path.join(root, ".modu")}）`);
  }
  const pages = pagesSection(root);
  const logic = logicSection(root);
  const data = dataSection(root);
  const permissions = permissionsSection(root, pages, options.iam);
  const overview = overviewSection(root, { pages, logic, data, permissions });
  const release = buildRelease(root, { pages, logic, data, permissions, overview });
  overview.progress = progressOf(overview, { pages, logic, data }, release);
  if (options.workbenchUrl) overview.project.workbenchUrl = options.workbenchUrl;

  problems.push(
    ...pages.problems.map((problem) => `页面：${problem}`),
    ...logic.problems.map((problem) => `逻辑：${problem}`),
    ...data.problems.map((problem) => `数据：${problem}`),
    ...permissions.problems.map((problem) => `权限：${problem}`),
  );

  return {
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    overview,
    pages,
    logic,
    data,
    permissions,
    release,
    problems,
  };
}
