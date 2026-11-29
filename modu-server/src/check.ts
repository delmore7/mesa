/**
 * `modu check --project <目录>`：交付态的项目自检（不启动服务、不连库）。
 *
 * 覆盖六块，任一块有 error 即退出码 1：
 *   1. `project.json`（manifest / auth 档位）
 *   2. `system.json`（形状 + 陈旧全量拷贝检测，`--fix` 可剥离；实现在 `checkSystem.ts`）
 *   3. `theme.json`（theming.md 的 validateTheme）
 *   4. `datasources.json`（描述符形状；凭据只允许引用名）
 *   5. **逻辑四键**（信封形态 + MBEL 语法/未知函数 + 引用完整性 + persist.resource）
 *   6. `menus.json` / `models.json` / `schedules.json`（形状与引用完整性）
 *
 * 校验实现全部走 `projectValidate.ts` 的纯函数 —— **提案落盘（`changeApply`）调的是同一份**。
 * 各写一套的症状是「check 说没事、应用器说不行」（或反过来），两条写入路径对一个文件
 * 给出两种结论，配置的「合法」就没有定义。
 *
 * 为什么进二进制：studio 删除后，应用侧要在交付态自证配置合法，不能依赖仓库里的 dev 脚本。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { parseManifest, validateManifest } from "@modu/core/apps/manifestFile.ts";
import { parseConnectorFile } from "@modu/core/datasources/connector.ts";
import { validateApiSpec } from "@modu/core/api/spec.ts";
import { loadProjectModels } from "./logicService.ts";
import { SHELL_LOCALES } from "@modu/core/apps/types.ts";
import { listFeatures } from "@modu/core/features/registry.ts";
import { resolveExtensionHost } from "./extensionHost.ts";

import { envsSection } from "./checkSystem.ts";
import { enterpriseCheckSection } from "./enterpriseSurface.ts";
import { IamStorageLockedError, IamStorageUnavailableError, openIamStorage } from "./iamStorage.ts";
import { validateIamAuth } from "./iamWrite.ts";
import { readIamSourceConfig } from "./projectConfig.ts";
import { readLogic, validateBundle } from "./logicFiles.ts";
import { LOGIC_OVERRIDES_FILE, readLogicOverridesFile } from "./logicService.ts";
import { resolveLogic } from "@modu/core/logic/merge.ts";
import {
  validateDatasourcesFile,
  validateMenuFile,
  validateModelsFile,
  validateSchedulesFile,
  validateThemeFile,
} from "./projectValidate.ts";
import { isValidTimeZone, parseCron } from "./runtime.ts";

export interface Section {
  name: string;
  errors: string[];
  warnings: string[];
}

function readJson(projectDir: string, file: string): unknown {
  const full = path.join(projectDir, ".modu", file);
  if (!existsSync(full)) return undefined;
  return JSON.parse(readFileSync(full, "utf8")) as unknown;
}

function manifestSection(projectDir: string): Section {
  const warnings: string[] = [];
  const raw = path.join(projectDir, ".modu", "project.json");
  if (!existsSync(raw)) return { name: "project.json", errors: [`缺少 ${raw}`], warnings };
  let text: string;
  try {
    text = readFileSync(raw, "utf8");
  } catch (error) {
    return { name: "project.json", errors: [String(error)], warnings };
  }
  let id: string | undefined;
  try {
    id = (JSON.parse(text) as { id?: unknown })?.id as string | undefined;
  } catch {
    return { name: "project.json", errors: ["不是合法 JSON"], warnings };
  }
  void id;
  const manifest = typeof id === "string" ? parseManifest(text, id) : undefined;
  if (!manifest) return { name: "project.json", errors: ["解析失败（缺 id 或 id 非法）"], warnings };
  const verdict = validateManifest(manifest);
  /*
   * locale 要拿**原始 JSON** 判：parseManifest 会把非法值归一成 zh-CN（脏字段不白屏），
   * 于是 validateManifest 永远看不到原值 —— 「写了 fr-FR 却静默变中文」这种事必须报出来，
   * 否则用户以为换了语言、其实界面还是中文。
   */
  try {
    const rawLocale = (JSON.parse(text) as { locale?: unknown }).locale;
    if (rawLocale !== undefined && !SHELL_LOCALES.includes(rawLocale as never)) {
      verdict.errors.push(`locale 非法：${String(rawLocale)}（允许 ${SHELL_LOCALES.join(" / ")}）`);
    }
  } catch {
    // 上面的 JSON.parse 已成功过，这里不会失败
  }
  return { name: "project.json", errors: verdict.errors, warnings: verdict.warnings };
}

async function themeSection(projectDir: string): Promise<Section | undefined> {
  if (!existsSync(path.join(projectDir, ".modu", "theme.json"))) return undefined;
  try {
    const verdict = validateThemeFile(readJson(projectDir, "theme.json"));
    return { name: "theme.json", errors: verdict.errors, warnings: verdict.warnings };
  } catch (error) {
    return { name: "theme.json", errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`], warnings: [] };
  }
}

function datasourcesSection(projectDir: string): Section | undefined {
  if (!existsSync(path.join(projectDir, ".modu", "datasources.json"))) return undefined;
  try {
    const verdict = validateDatasourcesFile(readJson(projectDir, "datasources.json"));
    return { name: "datasources.json", errors: verdict.errors, warnings: verdict.warnings };
  } catch (error) {
    return { name: "datasources.json", errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`], warnings: [] };
  }
}

function connectorsSection(projectDir: string): Section | undefined {
  const dir = path.join(projectDir, ".modu", "connectors");
  if (!existsSync(dir)) return undefined;
  const errors: string[] = [];
  const warnings: string[] = [];
  const ids = new Set<string>();
  let files: string[] = [];
  try { files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort(); }
  catch (error) { return { name: "connectors", errors: [String(error)], warnings }; }
  for (const file of files) {
    try {
      const parsed = parseConnectorFile(JSON.parse(readFileSync(path.join(dir, file), "utf8")));
      if (parsed.errors.length > 0) errors.push(`${file}: ${parsed.errors.join("；")}`);
      const id = parsed.connector?.id;
      if (id && ids.has(id)) errors.push(`${file}: id 重复：${id}`);
      if (id) ids.add(id);
    } catch (error) {
      errors.push(`${file}: JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (files.length === 0) warnings.push("connectors/ 为空：删除目录或放入连接器清单");
  return { name: "connectors", errors, warnings };
}

function connectorsCrossSection(projectDir: string): Section | undefined {
  const connectorDir = path.join(projectDir, ".modu", "connectors");
  const dataFile = path.join(projectDir, ".modu", "datasources.json");
  if (!existsSync(dataFile)) return undefined;
  const errors: string[] = [];
  const connectors = new Map<string, string>();
  if (existsSync(connectorDir)) {
    for (const file of readdirSync(connectorDir).filter((name) => name.endsWith(".json"))) {
      try {
        const parsed = parseConnectorFile(JSON.parse(readFileSync(path.join(connectorDir, file), "utf8")));
        if (parsed.connector) connectors.set(parsed.connector.id, parsed.connector.kind);
      } catch {
        // shape errors are reported by connectorsSection
      }
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(dataFile, "utf8"));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.datasources) ? parsed.datasources : [];
    for (const item of list) {
      if (!item || typeof item !== "object" || typeof item.connector !== "string") continue;
      if (!connectors.has(item.connector)) errors.push(`datasource ${String(item.id ?? "?")}: connector 不存在：${item.connector}`);
    }
  } catch {
    // datasourcesSection reports JSON errors
  }
  return errors.length > 0 ? { name: "connectors ↔ datasources", errors, warnings: [] } : undefined;
}

function menusSection(projectDir: string): Section | undefined {
  if (!existsSync(path.join(projectDir, ".modu", "menus.json"))) return undefined;
  try {
    const verdict = validateMenuFile(readJson(projectDir, "menus.json"));
    return { name: "menus.json", errors: verdict.errors, warnings: verdict.warnings };
  } catch (error) {
    return { name: "menus.json", errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`], warnings: [] };
  }
}

function schedulesSection(projectDir: string): Section | undefined {
  if (!existsSync(path.join(projectDir, ".modu", "schedules.json"))) return undefined;
  const { bundle, problems } = readLogic(projectDir);
  try {
    const verdict = validateSchedulesFile(readJson(projectDir, "schedules.json"), {
      commandIds: new Set(bundle.commands.map((command) => command.id)),
      parseCron,
      isValidTimeZone,
    });
    return { name: "schedules.json", errors: [...problems, ...verdict.errors], warnings: verdict.warnings };
  } catch (error) {
    return { name: "schedules.json", errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`], warnings: [] };
  }
}

async function modelsSection(projectDir: string): Promise<Section | undefined> {
  if (!existsSync(path.join(projectDir, ".modu", "models.json"))) return undefined;
  try {
    const verdict = validateModelsFile(readJson(projectDir, "models.json"));
    return { name: "models.json", errors: verdict.errors, warnings: verdict.warnings };
  } catch (error) {
    return { name: "models.json", errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`], warnings: [] };
  }
}

/**
 * `.modu/api.json`：对外接口形状（纯后端/含对外接口的项目才有）。
 *
 * 交叉校验必须做：字段改名后 api.json 引用悬空，服务端第一次请求才 500。
 * 这里在 `modu check` 就报出来（启动期拒绝比运行时 500 便宜得多）。
 */
function apiSection(projectDir: string): Section | undefined {
  const file = path.join(projectDir, ".modu", "api.json");
  if (!existsSync(file)) return undefined;
  const errors: string[] = [];
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { name: "api.json", errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`], warnings: [] };
  }
  const models = loadProjectModels(projectDir);
  const verdict = validateApiSpec(raw, models);
  errors.push(...verdict.errors);
  warnings.push(...verdict.warnings);
  // 声明了写表但当前版本不提供 /v1 写：说出来，别让人以为开了就等于能写
  for (const resource of ((raw as { resources?: Array<{ name?: string; write?: boolean }> }).resources ?? [])) {
    if (resource.write === true) warnings.push(`resources[${resource.name}].write=true：/v1 当前只提供读；业务写请暴露命令`);
  }
  return { name: "api.json", errors, warnings };
}

async function logicSection(projectDir: string): Promise<Section> {
  const { bundle, problems } = readLogic(projectDir);
  const errors = [...problems];
  const warnings: string[] = [];
  if (errors.length === 0) {
    const models = existsSync(path.join(projectDir, ".modu", "models.json")) ? readJson(projectDir, "models.json") : [];
    const modelIds = new Set(Array.isArray(models) ? models.map((model) => String((model as { id?: unknown })?.id)) : []);
    /*
     * 项目脚本插件（静态，不执行代码）：启用清单 / 缺文件 / 未声明 / api 期望不一致都走
     * 与 serve 启动同一个 `analyzeProjectPlugins`——「check 绿的包 serve 起不来」是同一类事故。
     */
    const pluginsStatic = (await resolveExtensionHost(projectDir)).analyzeProject(projectDir);
    for (const problem of pluginsStatic.problems) errors.push(`[${problem.code}] ${problem.message}`);
    const verdict = await validateBundle(bundle, {
      models: modelIds,
      plugins: pluginsStatic.plugins,
      pluginFiles: pluginsStatic.pluginFiles,
      pluginDisabled: pluginsStatic.disabled,
    });
    errors.push(...verdict.errors);
    warnings.push(...verdict.warnings);
  }
  /*
   * 覆盖层（铁律 5 生产接线）：overrides.json 存在时，用 core 的 resolveLogic 对 base 四键
   * 试解析——失配（指向已删 id / sealed 字段 / 未知字段）在 check 就报出来，与 serve 装载
   * 的同一份判定（readLogicOverridesFile + resolveLogic 单源），不允许「check 说没事、
   * serve 启动时警告」的两个口径。
   */
  const overridesPath = path.join(projectDir, ".modu", LOGIC_OVERRIDES_FILE);
  if (errors.length === 0 && existsSync(overridesPath)) {
    try {
      const overrides = readLogicOverridesFile(overridesPath);
      const resolved = resolveLogic(bundle, overrides);
      for (const mismatch of resolved.mismatches) {
        errors.push(`[override:${mismatch.code}] ${mismatch.kind}/${mismatch.id}（${mismatch.layer}）：${mismatch.message}`);
      }
      const overridden = new Set(overrides.map((entry) => `${entry.kind}/${String((entry.spec as { id?: unknown }).id ?? "?")}`));
      warnings.push(`覆盖层生效：${overrides.length} 条（${[...overridden].join("、")}）；合并后 rules ${resolved.bundle.rules.length} · commands ${resolved.bundle.commands.length}`);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  const counts = `rules ${bundle.rules.length} · commands ${bundle.commands.length} · machines ${bundle.machines.length} · integrations ${bundle.integrations.length}` +
    `${bundle.functions ? ` · functions ${bundle.functions.length}` : ""}`;
  return { name: `逻辑（${counts}）`, errors, warnings };
}

/**
 * IAM 授权的取数（source 路由，docs/requirements/iam-dual-source.md §4 #2）。
 *
 * file 模式：读 `.modu/iam.json` 并做结构校验（写路径的同一把尺 `validateIamAuth`）；
 * db 模式：查授权库做同两项校验，并对「iam.json 存在但运行期没被使用」发出警告——
 * 两份并存时只认 source 声明的那份，不存在合并语义。
 *
 * db 模式的诚实边界：本地 dataDir 被活着的 serve 占着时，`modu check` 不去抢库
 * （PGlite 单写者，硬开会坏库），只给一条「无法直读」的提示而不是假红。
 */
interface IamCheckData {
  source: "file" | "db";
  /** 可用的授权原文（没有/读不出时 undefined） */
  value?: unknown;
  errors: string[];
  warnings: string[];
  /** 这一块是否应该出现在 check 输出里（file 模式无 iam.json 时不出现） */
  present: boolean;
}

async function loadIamForCheck(projectDir: string): Promise<IamCheckData> {
  const config = readIamSourceConfig(path.join(projectDir, ".modu"));
  const errors: string[] = [];
  const warnings: string[] = [];
  if (config.problem) errors.push(config.problem);
  const iamPath = path.join(projectDir, ".modu", "iam.json");

  if (config.source === "file") {
    if (!existsSync(iamPath)) return { source: "file", errors, warnings, present: errors.length > 0 };
    try {
      const value = readJson(projectDir, "iam.json");
      errors.push(...validateIamAuth(value).map((problem) => `iam.json：${problem}`));
      return { source: "file", value, errors, warnings, present: true };
    } catch (error) {
      errors.push(`iam.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
      return { source: "file", errors, warnings, present: true };
    }
  }

  if (existsSync(iamPath)) {
    warnings.push(
      "iam.json 存在但 project.json 声明 iam.source=db：运行期不读这个文件（避免误改产生假象；要切回文件模式请改 source）",
    );
  }
  try {
    const opened = await openIamStorage(projectDir, { readOnly: true });
    try {
      const read = await opened.storage.read();
      if (!read.ok) {
        errors.push(...read.problems.map((problem) => `IAM（库）：${problem}`));
      } else if (!read.iam) {
        warnings.push("IAM 授权库还没有授权（未引导）：modu admin iam set / modu admin iam migrate --into db 引导");
      } else {
        errors.push(...read.problems.map((problem) => `IAM（库）：${problem}`));
        return { source: "db", value: read.iam, errors, warnings, present: true };
      }
    } finally {
      await opened.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof IamStorageUnavailableError) {
      warnings.push("IAM 授权库尚未初始化（db 模式未引导）");
    } else if (error instanceof IamStorageLockedError) {
      warnings.push(`modu check 无法直读授权库：${message}（不影响运行期判定，停 serve 后可完整体检）`);
    } else {
      errors.push(`IAM（库）：${message}`);
    }
  }
  return { source: "db", errors, warnings, present: true };
}

function iamSection(data: IamCheckData): Section | undefined {
  if (!data.present) return undefined;
  return {
    name: data.source === "db" ? "iam（source=db）" : "iam.json",
    errors: data.errors,
    warnings: data.warnings,
  };
}

/**
 * org 档数据范围 × org_id 列的跨文件校验（approval G7）：
 * own_org/own_org_subtree 的行级条件按 org_id 过滤——模型没这一列时条件静默匹配空集，
 * 表现为「有权限却看不到任何行」。这里把「授权口径」与「模型形状」对上，缺列直接报错。
 */
function scopeOrgColumnSection(projectDir: string, iam: unknown | undefined): Section | undefined {
  const modelsPath = path.join(projectDir, ".modu", "models.json");
  if (iam === undefined || !existsSync(modelsPath)) return undefined;
  let models: unknown;
  try {
    models = readJson(projectDir, "models.json");
  } catch {
    return undefined; // 形状错误由各自的 section 报，这里不重复
  }
  const orgScopes = new Set(["own_org", "own_org_subtree"]);
  const rolePermissions = (iam as { rolePermissions?: unknown }).rolePermissions;
  const grants = (Array.isArray(rolePermissions) ? (rolePermissions as Array<{ permissionCode?: unknown; dataScope?: unknown }>) : []).filter(
    (grant) => orgScopes.has(String(grant.dataScope)) && String(grant.permissionCode ?? "").startsWith("modu.resource."),
  );
  if (grants.length === 0) return undefined;
  const columnsByTable = new Map<string, Set<string>>();
  for (const model of Array.isArray(models) ? models : []) {
    const table = String((model as { table?: unknown })?.table ?? "");
    if (!table) continue;
    const rawColumns = (model as { columns?: unknown }).columns;
    const columns = new Set<string>(
      (Array.isArray(rawColumns) ? (rawColumns as Array<{ name?: unknown }>) : []).map((column) => String(column?.name ?? "")),
    );
    columnsByTable.set(table, columns);
  }
  const errors: string[] = [];
  for (const grant of grants) {
    const matched = /^modu\.resource\.(.+)\.(read|update)$/.exec(String(grant.permissionCode));
    if (!matched) continue;
    const qualified = matched[1] ?? "";
    const table = qualified.startsWith("modu_app.") ? qualified.slice("modu_app.".length) : qualified;
    const columns = columnsByTable.get(table);
    if (columns && !columns.has("org_id")) {
      errors.push(
        `授权 ${String(grant.permissionCode)} 使用 ${String(grant.dataScope)} 数据范围，但模型表 ${table} 没有 org_id 列：` +
          `own_org/own_org_subtree 按 org_id 过滤，缺列会静默匹配空集（有权限却看不到任何行）`,
      );
    }
  }
  return { name: "数据范围（org 档 × org_id 列）", errors, warnings: [] };
}

/**
 * self 档 × 属主列的跨文件校验（L154 引擎发现 #8；G7 的 self 版）：
 * dataScope=self 的行级条件按 ownerField（grant.scopeField ?? "owner_id"）过滤——
 * 模型没这一列时数据代理的 SQL 直接报 `column owner_id does not exist`（HTTP 500），
 * 表现为「有权限却一条都读不出来还带着难懂的错」。这里把授权口径与模型形状对上。
 */
function scopeSelfOwnerColumnSection(projectDir: string, iam: unknown | undefined): Section | undefined {
  const modelsPath = path.join(projectDir, ".modu", "models.json");
  if (iam === undefined || !existsSync(modelsPath)) return undefined;
  let models: unknown;
  try {
    models = readJson(projectDir, "models.json");
  } catch {
    return undefined; // 形状错误由各自的 section 报，这里不重复
  }
  const rolePermissions = (iam as { rolePermissions?: unknown }).rolePermissions;
  const grants = (Array.isArray(rolePermissions) ? (rolePermissions as Array<{ permissionCode?: unknown; dataScope?: unknown; scopeField?: unknown }>) : []).filter(
    (grant) => String(grant.dataScope) === "self" && String(grant.permissionCode ?? "").startsWith("modu.resource."),
  );
  if (grants.length === 0) return undefined;
  const columnsByTable = new Map<string, Set<string>>();
  for (const model of Array.isArray(models) ? models : []) {
    const table = String((model as { table?: unknown })?.table ?? "");
    if (!table) continue;
    const rawColumns = (model as { columns?: unknown }).columns;
    const columns = new Set<string>(
      (Array.isArray(rawColumns) ? (rawColumns as Array<{ name?: unknown }>) : []).map((column) => String(column?.name ?? "")),
    );
    columnsByTable.set(table, columns);
  }
  const errors: string[] = [];
  for (const grant of grants) {
    const matched = /^modu\.resource\.(.+)\.(read|update)$/.exec(String(grant.permissionCode));
    if (!matched) continue;
    const qualified = matched[1] ?? "";
    const table = qualified.startsWith("modu_app.") ? qualified.slice("modu_app.".length) : qualified;
    const ownerField = typeof grant.scopeField === "string" && grant.scopeField !== "" ? grant.scopeField : "owner_id";
    const columns = columnsByTable.get(table);
    if (columns && !columns.has(ownerField)) {
      errors.push(
        `授权 ${String(grant.permissionCode)} 使用 self 数据范围，但模型表 ${table} 没有 ${ownerField} 列：` +
          `self 按 ${ownerField} 过滤，缺列会让数据代理直接抛 SQL 错（有权限却一条都读不出来）——` +
          `给模型补属主列、或把该授权改成 tenant / own_org_subtree（基础数据用 tenant）`,
      );
    }
  }
  return { name: "数据范围（self 档 × 属主列）", errors, warnings: [] };
}

/**
 * 收集 check 的全部小节（只读，不改盘；`fix` 只影响 system 分节）。
 *
 * 单独导出是给 `change verify` 用的：判决要在**派生的一次性环境**里跑同一套检查，
 * 不能另写一份「差不多」的校验（那正是「验过但应用不过」的来源）。
 */
export async function collectCheckSections(projectDir: string, options: { fix?: boolean } = {}): Promise<Section[]> {
  const fix = options.fix === true;
  const iamCheck = await loadIamForCheck(projectDir);
  const sections: Section[] = [manifestSection(projectDir)];
  const iam = iamSection(iamCheck);
  if (iam) sections.push(iam);
  // system 分节走 enterpriseSurface seam（editions.md §3.2）：社区版 stub 返回 undefined，
  // checkSystem.ts 物理不进社区产物——社区项目本不该有 system.json
  const system = enterpriseCheckSection(projectDir, fix);
  if (system) sections.push(system);
  const envs = envsSection(projectDir);
  if (envs) sections.push(envs);
  const theme = await themeSection(projectDir);
  if (theme) sections.push(theme);
  const datasources = datasourcesSection(projectDir);
  if (datasources) sections.push(datasources);
  const connectors = connectorsSection(projectDir);
  if (connectors) sections.push(connectors);
  const connectorRefs = connectorsCrossSection(projectDir);
  if (connectorRefs) sections.push(connectorRefs);
  const menus = menusSection(projectDir);
  if (menus) sections.push(menus);
  const api = apiSection(projectDir);
  if (api) sections.push(api);
  sections.push(await logicSection(projectDir));
  const models = await modelsSection(projectDir);
  if (models) sections.push(models);
  const schedules = schedulesSection(projectDir);
  if (schedules) sections.push(schedules);
  const scopeOrg = scopeOrgColumnSection(projectDir, iamCheck.value);
  if (scopeOrg) sections.push(scopeOrg);
  const scopeSelf = scopeSelfOwnerColumnSection(projectDir, iamCheck.value);
  if (scopeSelf) sections.push(scopeSelf);
  return sections;
}

/** 返回退出码：0 全绿 / 1 有 error */
export async function runCheck(argv: string[]): Promise<number> {
  const projectFlag = argv.indexOf("--project");
  const projectDir = projectFlag >= 0 ? path.resolve(argv[projectFlag + 1] ?? "") : "";
  if (!projectDir || !existsSync(path.join(projectDir, ".modu"))) {
    console.error("用法：modu check --project <项目目录> [--fix]（目录里要有 .modu/）");
    return 1;
  }

  const sections = await collectCheckSections(projectDir, { fix: argv.includes("--fix") });

  let errorCount = 0;
  for (const section of sections) {
    const icon = section.errors.length === 0 ? "✓" : "✗";
    console.log(`${icon} ${section.name}：${section.errors.length} 错误 · ${section.warnings.length} 提示`);
    for (const message of section.errors) console.log(`    ✗ ${message}`);
    for (const message of section.warnings) console.log(`    · ${message}`);
    errorCount += section.errors.length;
  }
  // 已编入的 feature 清单（platform-feature-modules.md：没有 doctor 之前，check 就是运维的清单入口）
  const built = listFeatures();
  console.log(`已编入 feature（${built.length}）：${built.map((feature) => feature.id).join("、")}`);
  console.log(errorCount === 0 ? `\n✓ modu check：全部通过（${sections.length} 块）` : `\n✗ modu check：${errorCount} 处错误`);
  return errorCount === 0 ? 0 : 1;
}
