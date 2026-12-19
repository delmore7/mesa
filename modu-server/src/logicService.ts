/**
 * 命令服务（P6）：加载 LogicBundle → 权威执行命令（business-logic.md §3.4 / §9）。
 *
 * 铁律 7：权限判定在服务端（casbin 判定 biz.xxx；P6 先以「命令级权限码存在性」占位，
 * 接 IAM 后换成 casbin enforce）。铁律 2：写库只发生在 modu 自有库（PGlite）。
 * 集成调用：唯一的真实外部 I/O 通道（§3.4.10），凭据只存引用名、由本进程 env 解析。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { appDataDirOf } from "./backup.ts";

import { callPeerCommand, loadPeerApps, resolvePeers, type PeerOutbound, type ResolvedPeers } from "./peerApps.ts";

import { primaryOrgOf, type IamState } from "@modu/core/iam/model.ts";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  createCommandExecutor,
  setIntegrationRunner,
  type CommandExecutor,
} from "@modu/core/logic/command.ts";
import { validateLogic } from "@modu/core/logic/validate.ts";
import { resolveLogic } from "@modu/core/logic/merge.ts";
import type { LogicOverrideEntry } from "@modu/core/logic/types.ts";
import { validatePassword } from "@modu/core/security/password.ts";
import { setWasmBytesLoader } from "@modu/core/mbel/kernel.ts";
import { ensureMbel, evalMbelSync, parseFunctionsFile } from "@modu/core/mbel/bridge.ts";
import { parseAutomationFile, type AutomationSpec } from "@modu/core/logic/automations.ts";
import { parseApprovalFile, type ApprovalDef, type ApprovalStepState } from "@modu/core/logic/approvals.ts";
import { expandRecurrenceInput, parseRecurrenceFile } from "@modu/core/logic/recurrences.ts";
import { activeDelegationFor, parseDelegationFile, type DelegationSpec } from "@modu/core/logic/delegations.ts";
import { validateBindingDeclarations } from "@modu/core/bindings/registry.ts";
import type { MbelFunctions } from "@modu/core/mbel/functions.ts";
import type {
  CommandSpec,
  CommandSource,
  IntegrationSpec,
  LogicBundle,
  RuleSpec,
  StateMachineSpec,
} from "@modu/core/logic/types.ts";

import { createAuthorizer, type Authorizer } from "./auth.ts";
import { createIamFileLoader, type IamFileLoader } from "./iamFile.ts";
import { createIamDbLoader } from "./iamDbLoader.ts";
import { dbIamStorage, fileIamStorage, prepareIamDbState, type IamStorage } from "./iamStorage.ts";
import { businessTodayOf, readIamSourceConfig, readProjectTimeZone } from "./projectConfig.ts";
// 四键的物理布局判定只有一份（单文件 / 目录），serve、`modu check`、MCP 写通道共用
import { LOGIC_KINDS, readKind } from "./logicFiles.ts";
import { resolveExtensionHost, type LoadedPlugin } from "./extensionHost.ts";
import { createIamAssigneeResolver } from "./wfResolvers.ts";
import { addComment, addSignatory, applyDataPatch, archiveInstances, approveTask, claimTask, createDraft, deleteDraft, getDefinition, getDefinitionRecord, getInstance, isHistoricalVersion, listAllTasks, listDefinitions, listEvents, listInstances, listPendingTasks, listTasks, migrateInstance, rejectTask, removeSignatory, requeueDeadLetter, resumeInstance, resumeMessage, runScheduleTriggers, runTimers, saveDefinition, setDefinitionStatus, startInstance, submitDraft, suspendInstance, terminateInstance, triggerWebhook, validateDefinition, visibleData, withdrawInstance, WfNativeError, WF_DEFINITION_STATUSES, type AssigneeResolver, type TimerRunResult, type WfDefinition, type WfDefinitionStatus } from "./wfNative.ts";
import { importEngineDefinition } from "./wfEngineImport.ts";
import type { OutboxMetrics } from "./metrics.ts";
import { formatDateValue } from "@modu/core/logic/dateFormat.ts";
import { AuthCredentialStore } from "./authStore.ts";
import { createPrintRunner } from "./printService.ts";
import { createJwtAuth, type JwtAuth } from "./jwtAuth.ts";
import { DataProxy } from "./dataProxy.ts";
import { loadReconcile, loadSchedules, OutboxWorker, ParamService, runImport, ReconcileWorker, Scheduler, type ScheduleEntry } from "./runtime.ts";
import { resolveLockTtlMs, resolveSchedulerLockPath, startSchedulerWithLock, type SchedulerLeaderHandle } from "./runLock.ts";
import { openRawDb, openServerDb, PgliteCommandStore, PgliteUnitOfWork, type ServerDbOptions, type SqlDatabase } from "./store.ts";
import { pgliteDateParsers } from "./sqlTypes.ts";
import { migrateEnterpriseSchema } from "./enterpriseSurface.ts";
import { migrateRtSchema } from "./rtSchema.ts";
import { PGlite } from "@electric-sql/pglite";
import { assertPgliteDataDirCompatible, pgliteMemoryExtensions } from "./pgliteExt.ts";
import { WfOutboxBridge, type WfOutboxEvent } from "./wfOutboxBridge.ts";
import { handleHookInbound, loadHooks, projectHookRowOps, type HookOutcome, type HookSpec } from "./hooks.ts";
import { signWorkflowPayload } from "./webhookSignature.ts";
import { buildTableIndex } from "./businessTables.ts";
import { parseModelsFile } from "@modu/core/models/modelFile.ts";
import type { ModelSpec } from "@modu/core/models/types.ts";
import { asSqlDatabase, assertModelIdentifiers, isPgProjectDb, migrateProjectTables, openProjectDb } from "./projectDb.ts";
import { applySeeds } from "./seedImport.ts";
import { createPluginDbHandle } from "./pluginDb.ts";
import { resolveGateParams } from "./gateParams.ts";
import { createSecretStore } from "./secretStore.ts";
import { flushLogSink } from "./logger.ts";
import { parseMetricsFile, parseChartsFile, type MetricSpec, type ChartSpec } from "@modu/core/analytics/metrics.ts";
import { AGGREGATES, scopeWhere } from "./pgliteQuery.ts";

/** Node 宿主注入 wasm 读取（同一份 vendor 产物、同一 sha256，§12.3「同一 wasm、两个宿主」） */
function injectMbelKernel(): void {
  // 源码态：借 @modu/core 的 exports（"./*": "./src/*"）定位 core 的 src 根下的 vendor wasm；
  // 产物态（dist 独立分发，无 node_modules）：build.mjs 把 vendor wasm 复制到 dist/mbel-vendor/，
  // 按 import.meta.url 相邻目录定位。注意 §12.3：禁止 new URL(*.wasm, import.meta.url) 字面量。
  const candidates: string[] = [];
  try {
    const require = createRequire(import.meta.url);
    const keysTs = require.resolve("@modu/core/config/keys.ts");
    candidates.push(path.join(path.dirname(path.dirname(keysTs)), "mbel", "vendor", "mbel-0.5.0.wasm"));
  } catch {
    // 产物态解析不到 @modu/core，走相邻目录候选
  }
  candidates.push(path.join(path.dirname(fileURLToPath(import.meta.url)), "mbel-vendor", "mbel-0.5.0.wasm"));
  // 二进制态（bun --compile 内嵌）：import attribute 把 vendor wasm 按原名嵌在虚拟根，
  // 与入口同目录（deployment.md 坑 1；内嵌机制见 build.binary.mjs）
  candidates.push(path.join(path.dirname(fileURLToPath(import.meta.url)), "mbel-0.5.0.wasm"));
  const wasmPath = candidates.find((candidate) => existsSync(candidate));
  if (!wasmPath) {
    throw new Error("找不到 MBEL vendor wasm（源码态需 node_modules/@modu/core；产物态需 dist/mbel-vendor/mbel-0.5.0.wasm）");
  }
  setWasmBytesLoader(() => readFileSync(wasmPath));
}

/** 表达式函数文件（MBEL functions file v1；只读，不是可覆盖逻辑键） */
const FUNCTIONS_FILE = "logic/functions.json";

/** 覆盖层文件（铁律 5：base 四键 → override 按 id 合并；缺省无此文件 = 无覆盖，行为不变） */
export const LOGIC_OVERRIDES_FILE = "logic/overrides.json";

/**
 * 读覆盖层文件（数组或 {overrides:[...]} 信封，与四键同口径）。
 * 形状校验在这里（kind/op/layer 白名单 + spec.id 必填）——merge 语义在 core 的 resolveLogic，
 * 文件形态是装载面的职责（坏形状 = 启动期硬失败，与坏四键同口径）。
 * check.ts 的 overridesSection 复用这一份解析（check 与 serve 同一口径，不许再抄）。
 */
export function readLogicOverridesFile(file: string): LogicOverrideEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`业务逻辑文件无法解析：${file} —— ${error instanceof Error ? error.message : String(error)}`);
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown> | null)?.overrides)
      ? ((parsed as Record<string, unknown>).overrides as unknown[])
      : undefined;
  if (!list) {
    throw new Error(`${file} 既不是数组，也没有 overrides 数组字段`);
  }
  const OPS = ["merge", "replace", "extend", "disable"];
  const KINDS = ["rule", "machine", "command", "integration"];
  const LAYERS = ["platform", "vertical", "project"];
  return list.map((item, index) => {
    const record = (item ?? {}) as Record<string, unknown>;
    const where = `${file}[${index}]`;
    if (!KINDS.includes(String(record.kind))) throw new Error(`${where}：kind 必须是 ${KINDS.join("/")}`);
    if (record.op !== undefined && !OPS.includes(String(record.op))) throw new Error(`${where}：op 必须是 ${OPS.join("/")}（缺省 merge）`);
    if (record.layer !== undefined && !LAYERS.includes(String(record.layer))) throw new Error(`${where}：layer 必须是 ${LAYERS.join("/")}`);
    const spec = record.spec as Record<string, unknown> | undefined;
    if (!spec || typeof spec !== "object" || Array.isArray(spec) || typeof spec.id !== "string" || !spec.id) {
      throw new Error(`${where}：spec 必须是含 id 的对象`);
    }
    return {
      layer: (record.layer ?? "project") as LogicOverrideEntry["layer"],
      kind: record.kind as LogicOverrideEntry["kind"],
      op: (record.op ?? "merge") as LogicOverrideEntry["op"],
      spec,
    };
  });
}

/**
 * SQL 版 batch 读取器（`batch` 步骤的 `@latest` 语义，服务端唯一实现）。
 *
 * 抽成模块级 factory 的原因（C8 对拍）：此前它是 CommandService.create 里的闭包，
 * 「@latest = 该列全表最大值（先对每列独立求 max，再拼 where）」这条口径只能靠
 * 与 core 的 memoryBatchReader 逐条注释对齐——现在 conformance 套件用同一份
 * 场景代码直接对拍两个实现（verify:runtime N 节），口径漂移即红。
 * `tableById`：模型 id → 真表名（batch.model 写模型 id）。
 */
export function createSqlBatchReader(
  projectSql: { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> },
  tableById: Map<string, string>,
) {
  const resolveLatest = async (table: string, column: string): Promise<unknown> => {
    const result = await projectSql.query<{ value: unknown }>(
      `select max("${column}") as value from modu_app."${table}"`,
    );
    return result.rows[0]?.value ?? null;
  };
  return async (query: {
    model: string;
    filter: Record<string, unknown>;
    orderBy?: string;
    limit?: number;
  }): Promise<Array<Record<string, unknown>>> => {
    const table = tableById.get(query.model);
    if (!table) throw new Error(`batch.model 未在 models.json 声明：${query.model}`);
    const conditions: string[] = [];
    const params: unknown[] = [];
    for (const [column, raw] of Object.entries(query.filter)) {
      const value = raw === "@latest" ? await resolveLatest(table, column) : raw;
      if (value === null || value === undefined) {
        conditions.push(`"${column}" is null`);
        continue;
      }
      params.push(value);
      conditions.push(`"${column}" = $${params.length}`);
    }
    const where = conditions.length > 0 ? ` where ${conditions.join(" and ")}` : "";
    const order = query.orderBy ? ` order by "${query.orderBy}"` : "";
    const limit = Math.min(Math.max(query.limit ?? 5000, 1), 20000);
    const result = await projectSql.query<Record<string, unknown>>(
      `select * from modu_app."${table}"${where}${order} limit ${limit}`,
      params,
    );
    return result.rows;
  };
}

export async function loadLogicBundle(
  projectDir: string | undefined,
): Promise<{ bundle: LogicBundle; sources: string[]; functions: MbelFunctions | null }> {
  const bundle: LogicBundle = { rules: [], machines: [], commands: [], integrations: [] };
  const sources: string[] = [];
  if (!projectDir) return { bundle, sources, functions: null };
  /*
   * 四键的两种物理布局（单文件 / 目录）由 logicFiles.readKind 统一判：
   * **读取实现只有一份**，否则 serve、`modu check`、MCP 写通道会在「目录形态怎么合并」
   * 上各说各话（历史教训：信封形态曾让「文件在、规则为空」静默通过）。
   * 这里只把 problems 转成启动期硬失败（与 bootstrap 的 loadIssues 同一口径）。
   */
  for (const kind of LOGIC_KINDS) {
    const read = readKind(projectDir, kind);
    if (read.problems.length > 0) {
      throw new Error(`业务逻辑文件无法解析：${read.problems.join("；")}`);
    }
    if (read.source === "none") continue;
    (bundle[kind] as unknown[]) = read.entries;
    for (const part of read.placement) sources.push(read.source === "dir" ? `${kind}/${part.file}` : part.file);
  }

  /*
   * 覆盖层（铁律 5「业务逻辑必须能按项目覆盖」的生产接线）：`.modu/logic/overrides.json`
   * 是可选的 override 条目数组（{layer, kind, op, spec}），经 **core 的 resolveLogic**
   * （唯一 merge 语义：merge/replace/extend/disable + sealed 执法 + 失配检测）合并进 bundle。
   * 此前 resolveLogic 只有测试在用、生产装载平读四键——机制存在而未生效。
   * 无此文件时 resolveLogic(base, []) ≈ 恒等（深拷贝），既有项目零行为变化。
   * 失配（override 指向已删 id / sealed 字段）不阻塞启动：resolveLogic 已按治理规则
   * 不应用违规字段，这里醒目打印让配置错误可见（与 check.ts 的 overridesSection 同一份判定）。
   */
  const overridesFile = path.join(projectDir, ".modu", LOGIC_OVERRIDES_FILE);
  if (existsSync(overridesFile)) {
    const overrides = readLogicOverridesFile(overridesFile);
    const resolved = resolveLogic(bundle, overrides);
    (bundle.rules = resolved.bundle.rules), (bundle.machines = resolved.bundle.machines), (bundle.commands = resolved.bundle.commands), (bundle.integrations = resolved.bundle.integrations);
    if (resolved.mismatches.length > 0) {
      console.warn(
        `[modu] 覆盖层失配（.modu/${LOGIC_OVERRIDES_FILE}，违规字段未应用）：` +
          resolved.mismatches.map((m) => `${m.code} ${m.kind}/${m.id}（${m.layer}）`).join("；"),
      );
    }
    sources.push(LOGIC_OVERRIDES_FILE);
  }

  /*
   * 表达式函数：表达式可以调用这些函数，所以装载期就必须校验。
   * 解析失败直接拒绝启动（与坏 rules.json 同一口径）——运行期才发现「函数没注册」
   * 只会表现为每条规则都 unknown function。
   */
  let functions: MbelFunctions | null = null;
  const functionsFile = path.join(projectDir, ".modu", FUNCTIONS_FILE);
  if (existsSync(functionsFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(functionsFile, "utf8")) as unknown;
    } catch (error) {
      throw new Error(`业务逻辑文件无法解析：.modu/${FUNCTIONS_FILE} —— ${error instanceof Error ? error.message : String(error)}`);
    }
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as Record<string, unknown>)?.functions)
        ? ((parsed as Record<string, unknown>).functions as unknown[])
        : undefined;
    if (!list) {
      throw new Error(
        `.modu/${FUNCTIONS_FILE} 既不是数组，也没有 \`functions\` 数组字段（形如 {"version":1,"functions":[...]}）`,
      );
    }
    bundle.functions = list as LogicBundle["functions"];
    const result = parseFunctionsFile({ version: 1, functions: list });
    if (!result.ok) {
      throw new Error(`表达式函数校验失败（.modu/${FUNCTIONS_FILE}）：${result.message}`);
    }
    functions = result.functions;
    sources.push(FUNCTIONS_FILE);
  }
  return { bundle, sources, functions };
}

/**
 * 读项目模型声明（`.modu/models.json`）。
 *
 * 形态解析走 `parseModelsFile` 单源（裸数组或 `{ version, models: [...] }` 信封，
 * 与 commands/rules 同一口径）——此前这里与 dataProxy/modelCli/seedImport 各有一份
 * 手抄且口径互相矛盾（serve 收信封、CLI 只收数组、种子遇信封静默当空）。
 */
export function loadProjectModels(projectDir: string | undefined): ModelSpec[] {
  if (!projectDir) return [];
  const file = path.join(projectDir, ".modu", "models.json");
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  try {
    return parseModelsFile(parsed, ".modu/models.json");
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}：${file}`);
  }
}

/**
 * 配置监视清单（v2.11 ①「配置热生效」）：改这些 `.modu/` 文件就该重建 logic bundle。
 *
 * **不含 iam.json**：授权热生效走 `iamFile.ts` 统一加载器（判定层每次现读快照），
 * 不需要重启应用句柄；把 iam.json 放进这个清单会让「改一个权限码」演变成
 * 「整个应用重启」，那是过度反应，也会打断在途事务。
 * `datasources.json`/`models.json` 同理不在列（连接与表结构变更属于运维动作，需重启）。
 */
export const CONFIG_WATCH_FILES: string[] = [
  "commands.json",
  "rules.json",
  "machines.json",
  "integrations.json",
  FUNCTIONS_FILE,
  LOGIC_OVERRIDES_FILE,
];

/**
 * 配置指纹：逐文件 `name=mtimeMs:size`（文件缺失记 `name=-`，覆盖「新增/删除配置文件」）。
 *
 * 目录形态（`.modu/rules/` 等）改记 `name=files:maxMtimeMs:totalSize`：热重载只关心
 * 「有没有变」，逐文件拼接会让指纹无限变长；增删文件会同时改变文件数，不会漏判。
 *
 * 与 `apps.ts` 的 manifestFingerprint 同一取舍：同 mtime 同 size 而内容变了理论上有漏判，
 * 靠重新保存一次即可触发（编辑器的原子保存会换 inode → mtime 必变）。
 */
export function configFingerprint(projectDir: string | undefined): string {
  if (!projectDir) return "";
  return CONFIG_WATCH_FILES.map((name) => {
    const full = path.join(projectDir, ".modu", name);
    try {
      if (existsSync(full)) {
        const stat = statSync(full);
        return `${name}=${stat.mtimeMs}:${stat.size}`;
      }
      // 目录形态：`rules.json` 缺位时看 `rules/`（两者互斥，readKind 会拒收并存）
      const dir = path.join(projectDir, ".modu", name.replace(/\.json$/u, ""));
      if (!existsSync(dir)) return `${name}=-`;
      const files = readdirSync(dir).filter((entry) => entry.endsWith(".json"));
      let maxMtime = 0;
      let totalSize = 0;
      for (const file of files) {
        const stat = statSync(path.join(dir, file));
        maxMtime = Math.max(maxMtime, stat.mtimeMs);
        totalSize += stat.size;
      }
      return `${name}=${files.length}:${maxMtime}:${totalSize}`;
    } catch {
      return `${name}=-`;
    }
  }).join("|");
}

/**
 * **不连库**的束预检（v2.11 ①「坏配置拒收」）：装载 + 校验，返回问题清单（空 = 可用）。
 *
 * 为什么必须「先验再换」：热重建走的是应用句柄「先关旧再起新」，如果坏配置等到起新时
 * 才暴露，旧实例已经被关掉——服务中断。预检刻意**不碰数据库**（同 dataDir 再开一个
 * PGlite 会直接失败，也绝不能开），只跑 `loadLogicBundle` + `validateLogic`
 * （与 `CommandService.create` 同一校验口径），于是坏配置在进关闭流程之前就被拒收，
 * 旧配置继续服务。覆盖面=装载期能看见的问题（JSON 形态、spec 校验、引用完整性），
 * 不承诺捕获运行期才暴露的问题——那由「起新失败仍保留旧实例」的兜底负责。
 */
export async function precheckLogicBundle(projectDir: string | undefined): Promise<string[]> {
  try {
    injectMbelKernel();
    await ensureMbel();
    const { bundle, functions } = await loadLogicBundle(projectDir);
    const models = loadProjectModels(projectDir);
    // 与 check/serve 同一份静态插件判定：热重载时引用到未声明/被关/缺文件的插件也要拒收
    const extensionHost = projectDir ? await resolveExtensionHost(projectDir) : undefined;
    const pluginsStatic = projectDir && extensionHost
      ? extensionHost.analyzeProject(projectDir)
      : { plugins: new Set<string>(), pluginFiles: new Set<string>(), disabled: new Set<string>() };
    const report = await validateLogic(bundle, {
      models: new Set(models.map((model) => model.id)),
      functions,
      plugins: pluginsStatic.plugins,
      pluginFiles: pluginsStatic.pluginFiles,
      pluginDisabled: pluginsStatic.disabled,
    });
    return report.errors.map((issue) => `[${issue.code}] ${issue.message}`);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

/**
 * HTTP 集成执行器（服务端唯一外联通道）：超时 + {var} 模板 + 凭据引用名解析。
 *
 * `env` 必须是**该应用自己的环境**（多应用时每个应用可能有不同的 tokenRef 值）。
 * 缺省回落到 process.env，保持单应用宿主的既有行为。
 *
 * 凭据解析统一走 `secretStore`（S.secrets P2）：默认 env 后端与旧行为逐字一致；
 * 配了 `MODU_SECRET_BACKEND=http:<baseUrl>` 时从 Vault/KMS 兼容端点取值（带短 TTL 缓存）。
 * 解析失败只把**结构化错误信息**（含 ref 名，不含值）带回命令结果，绝不发空凭据出去。
 */
export function createHttpRunner(
  env: NodeJS.ProcessEnv = process.env,
  peers?: Map<string, PeerOutbound>,
): NonNullable<Parameters<typeof setIntegrationRunner>[0]> {
  // 每个 runner（= 每个应用）一个 store：缓存与后端配置按应用环境隔离
  const secrets = createSecretStore(env);
  return async (spec: IntegrationSpec, args: Record<string, unknown>, timeoutMs: number) => {
    // 应用间调用（kind:"app"）：POST 对端 /api/cmd/<command>，服务身份 + traceId
    // 出站令牌与集成 tokenRef 走**同一份**凭据后端（env/file/http + 缓存）
    if (spec.kind === "app") return callPeerCommand(peers, spec, args, timeoutMs, secrets);
    const endpoint = (spec.endpoint ?? "").replace(/\{(\w+)\}/g, (_match, key: string) => String(args[key] ?? ""));
    const headers: Record<string, string> = { accept: "application/json" };
    if (spec.auth?.type === "bearer" && spec.auth.tokenRef) {
      const resolved = await secrets.resolve(spec.auth.tokenRef);
      if (!resolved.ok) return { ok: false, status: "error", response: { message: resolved.error.message } };
      headers.authorization = `Bearer ${resolved.value}`;
    } else if (spec.auth?.type === "apiKey" && spec.auth.tokenRef) {
      // 与 bearer 分支一致：解析不到就报错，绝不发一个空 key 出去（那只会得到难查的 401）
      const resolved = await secrets.resolve(spec.auth.tokenRef);
      if (!resolved.ok) return { ok: false, status: "error", response: { message: resolved.error.message } };
      headers[spec.auth.headerName ?? "x-api-key"] = resolved.value;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(endpoint, {
        method: spec.method,
        headers,
        body: spec.method === "GET" ? undefined : JSON.stringify(args),
        signal: controller.signal,
      });
      const text = await response.text();
      let payload: unknown = text;
      try {
        payload = JSON.parse(text);
      } catch {
        /* 非 JSON 原样返回 */
      }
      return { ok: response.ok, status: response.ok ? ("ok" as const) : ("http_error" as const), response: payload };
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      // 底层错误必须留痕：response: null 会把 cause（DNS/连接/证书）一起丢掉，外层只剩「error」两个字
      console.error(
        `[modu-integration] ${spec.id ?? spec.endpoint} 出站失败：${error instanceof Error ? error.message : String(error)}` +
          (error instanceof Error && (error as NodeJS.ErrnoException).code ? `（code=${(error as NodeJS.ErrnoException).code}）` : ""),
      );
      return { ok: false, status: aborted ? ("timeout" as const) : ("error" as const), response: null };
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface CommandServiceOptions extends ServerDbOptions {
  /** 项目目录（读 .modu/*.json；缺省无逻辑） */
  projectDir?: string;
  /** JWT 密钥（缺省进程内随机——启动日志会提示令牌不跨重启） */
  jwtSecret?: string;
  /**
   * 本应用的环境（多应用隔离）：集成凭据从这里解析，而不是 process.env。
   * 缺省 process.env，保持单应用宿主既有行为。
   */
  env?: NodeJS.ProcessEnv;
  /** 应用 id（多应用路由与日志用；缺省取 project.json 的 id） */
  appId?: string;
  /**
   * 预加载的项目插件表（按应用，多应用隔离）。缺省时若给了 `projectDir`，由
   * `loadProjectPlugins` 在启动期加载（fail-closed）；显式传空 Map = 明确无插件。
   */
  plugins?: Map<string, import("@modu/core/logic/types.ts").SlotHandler>;
  /** 项目库（modu_app）的数据目录；缺省 `<projectDir>/.modu/.data/app`（与 serve/backup 同源） */
  projectDataDir?: string;
  /**
   * outbox 投递间隔（毫秒；缺省 `MODU_OUTBOX_INTERVAL_MS` 或 30s，server-runtime.md §6）。
   * 显式传 0 或 `MODU_OUTBOX_DISABLED=1` → **不启动**投递器（只落事件不投递，测试/离线排查用）。
   */
  outboxIntervalMs?: number;
}

/** 正整数环境值（空串/非法 → undefined，绝不把「写坏了」当成 0 掐掉投递） */
function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/**
 * 解析「上次停机时刻」（调度补跑基准，P1）。
 *
 * 非法值返回 `null` = 不补跑。为什么不是「解析失败就用 now() 兜底」：
 * 那等于把「停机期间什么都没错过」当成事实，欺骗自己；宁可不补，也不补错。
 */
function parseDownAt(raw: string | undefined): Date | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * 投递间隔解析（server-runtime.md §6）：返回 `null` = 明确不启动投递器。
 *
 * 顺序：`options.outboxIntervalMs` > `MODU_OUTBOX_INTERVAL_MS` > 30s 缺省。
 * 只有**显式写 0** 或 `MODU_OUTBOX_DISABLED=1` 才关——环境变量写坏（空串/非数字）
 * 一律回落缺省，绝不让一个笔误把事件投递悄悄关掉。
 */
function resolveOutboxIntervalMs(
  options: CommandServiceOptions,
  env: NodeJS.ProcessEnv,
): number | null {
  if (env.MODU_OUTBOX_DISABLED === "1") return null;
  if (options.outboxIntervalMs !== undefined) {
    if (options.outboxIntervalMs === 0) return null;
    if (Number.isFinite(options.outboxIntervalMs) && options.outboxIntervalMs > 0) {
      return Math.floor(options.outboxIntervalMs);
    }
  }
  const fromEnv = positiveInt(env.MODU_OUTBOX_INTERVAL_MS);
  return fromEnv ?? 30_000;
}

export interface LoginOutcome {
  ok: boolean;
  reason?: string;
  statusCode?: number;
  token?: string;
  userId?: string;
  /**
   * 登录成功后**仍要求改口令**（管理员刚重置过）。登录本身不因此失败 ——
   * 「引导改密」不该把用户锁在门外，否则他连改口令的页面都进不去。
   */
  mustChangePassword?: boolean;
}

/**
 * 分析执行器错误（B3 / analytics.md §3.3）：显式错误码 + 人话修法；
 * routes 层按码映射 HTTP 状态（FORBIDDEN→403，其余→422），绝不静默。
 */
export class AnalyticsError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AnalyticsError";
    this.code = code;
  }
}

export class CommandService {
  readonly db: Awaited<ReturnType<typeof openServerDb>>;
  readonly store: PgliteCommandStore;
  readonly executor: CommandExecutor;
  readonly bundle: LogicBundle;
  readonly authorizer: Authorizer;
  readonly jwt: JwtAuth;
  readonly credentials: AuthCredentialStore;
  readonly params: ParamService;
  /** 已加载的项目插件（/health 与排障用；名字+api+scope，不含绝对路径） */
  plugins: LoadedPlugin[] = [];
  /** 启用清单形态：manifest（.modu/extensions/ 存在、权威）或 legacy（加载全部 server 脚本） */
  pluginMode: "manifest" | "legacy" = "legacy";
  readonly proxy: DataProxy;
  readonly scheduler: Scheduler;
  readonly schedules: ScheduleEntry[];
  /** 手动自动化（P3 v1）：.modu/automations.json；create 后赋值 */
  automations: AutomationSpec[] = [];
  /** 审批定义（P3 v1）：.modu/approvals.json；create 后赋值 */
  approvals: ApprovalDef[] = [];
  /** 审批代理（P3 v1）：.modu/delegations.json；create 后赋值 */
  delegations: DelegationSpec[] = [];
  /** 分析执行器（B3）：.modu/metrics.json 装载的指标（create 后赋值） */
  metrics: MetricSpec[] = [];
  /** 分析执行器（B3）：.modu/charts.json 装载的图表引用（create 后赋值） */
  charts: ChartSpec[] = [];
  /** 扩展宿主标识（S11 接缝：builtin / pro / none；基础版 = none） */
  extensionHostId = "builtin";
  /** 项目目录（工作流模板等工程文件读取用；无项目库时 undefined） */
  projectDir: string | undefined = undefined;
  /**
   * 业务时区（project.json#timeZone；undefined = 进程本地，存量项目行为不变）。
   * `$today` 的唯一来源：命令入口按它取「今天」，调度条目缺省继承它。
   */
  businessTimeZone: string | undefined = undefined;

  /** 角色码查询（N9：settings.initiatorRoles 校验；由 create() 注入 IAM 快照） */
  roleCodesFor: (actor: string) => string[] = () => [];

  /** 原生工作流集成执行器（N6b；与命令插槽同一 HTTP runner） */
  private wfIntegrationRunner: ((spec: never, args: Record<string, unknown>, timeoutMs: number) => Promise<{ ok: boolean; status?: string; response?: unknown }>) | null = null;

  /** 原生工作流定时器 worker（MODU_WORKFLOW_NATIVE=1 时启动；close 停） */
  private wfTimerWorker: ReturnType<typeof setInterval> | null = null;
  /** 流程引擎面（contribution-face §6）：清单 contributes 声明；未声明 = null（零存在） */
  flowEngine: { kind: string; title?: string; endpoint: string; capabilities: string[]; manifestId: string } | null = null;
  /** 设计器面（kind 插件声明；N2）：流程/表单设计器端点，未声明 = 空 */
  workflowDesigners: Array<{ kind: string; title?: string; endpoint: string; capabilities: string[]; manifestId: string }> = [];
  /** 站内通知模板（P3）：.modu/notification-templates.json；create 后赋值 */
  notificationTemplates: Array<{ id: string; title: string; body?: string; link?: string }> = [];
  /** 审批 SLA 扫描定时器（仅 leader；无 timeoutHours 时不启动） */
  private approvalSlaTimer: ReturnType<typeof setInterval> | null = null;
  /** M3.1 回调省一跳：引擎 outbox 进程内消费桥（MODU_WF_OUTBOX_DSN 配置时启动；close 先停） */
  wfOutboxBridge?: WfOutboxBridge;
  /** outbox 投递器（server-runtime.md §6）：命令产生的事件由它异步投递 */
  readonly outbox: OutboxWorker;
  /**
   * 对账 worker（M2③/L17，workflow-binding.md §10.1-C）：webhook 是叫醒铃，权威状态
   * 由它轮询引擎收敛。无 `.modu/reconcile.json` 条目时为空转对象（entries=[]，tick 无操作）。
   */
  readonly reconcile: ReconcileWorker;
  /**
   * `.modu/iam.json`（file 模式）或 `modu_iam_state`（db 模式）的**唯一读取实现**：
   * 授权判定、登录身份、超管判定共用它，不许再出现第二份读取。
   * file 模式按 (mtime/size) 指纹现读；db 模式是内存快照 + 轮询/写透失效
   * （docs/requirements/iam-dual-source.md §3.3）。
   */
  readonly iam: IamFileLoader;
  /** IAM 存储端口（端点 / 工具共用；落点由 project.json#iam.source 决定） */
  readonly iamStoragePort: IamStorage;
  /** db 模式的授权库句柄（本地 dataDir 时就是骨架库；dsnRef 时是独立连接） */
  private readonly iamStateDb: SqlDatabase | undefined;
  /** 该句柄是否归本实例关闭（本地骨架库随 this.db 一起关，不重复关） */
  private readonly iamStateDbOwned: boolean;
  readonly validationErrors: Awaited<ReturnType<typeof validateLogic>>["errors"];
  /** 项目库（modu_app.*）；无项目模型时为 undefined */
  readonly projectDb: Awaited<ReturnType<typeof openProjectDb>> | undefined;
  /** 应用间通讯的对端清单（出站令牌 / 入站令牌与允许命令）；无声明时为空 */
  readonly peers: ResolvedPeers;
  /**
   * 调度单活锁句柄（多实例运行件 P0，见 `runLock.ts`）：
   * `MODU_SCHEDULER_LOCK=off` 时恒 leader；否则只有拿到锁的实例才 `scheduler.start()`。
   * Scheduler 类本身不含锁逻辑（保持纯调度），锁在这里的装配层。
   */
  private readonly schedulerLeaderHandle: SchedulerLeaderHandle;

  private constructor(
    db: Awaited<ReturnType<typeof openServerDb>>,
    store: PgliteCommandStore,
    executor: CommandExecutor,
    bundle: LogicBundle,
    authorizer: Authorizer,
    jwt: JwtAuth,
    credentials: AuthCredentialStore,
    params: ParamService,
    proxy: DataProxy,
    scheduler: Scheduler,
    schedules: ScheduleEntry[],
    outbox: OutboxWorker,
    reconcile: ReconcileWorker,
    iam: IamFileLoader,
    iamStoragePort: IamStorage,
    iamStateDb: SqlDatabase | undefined,
    iamStateDbOwned: boolean,
    validationErrors: Awaited<ReturnType<typeof validateLogic>>["errors"],
    peers: ResolvedPeers,
    /** 项目库（modu_app.*）；无项目模型时 undefined。闸门参数与页面数据都读它 */
    projectDb: Awaited<ReturnType<typeof openProjectDb>> | undefined,
    schedulerLeaderHandle: SchedulerLeaderHandle,
  ) {
    this.db = db;
    this.store = store;
    this.executor = executor;
    this.bundle = bundle;
    this.authorizer = authorizer;
    this.jwt = jwt;
    this.credentials = credentials;
    this.params = params;
    this.proxy = proxy;
    this.scheduler = scheduler;
    this.schedules = schedules;
    this.outbox = outbox;
    this.reconcile = reconcile;
    this.iam = iam;
    this.iamStoragePort = iamStoragePort;
    this.iamStateDb = iamStateDb;
    this.iamStateDbOwned = iamStateDbOwned;
    this.validationErrors = validationErrors;
    this.peers = peers;
    this.projectDb = projectDb;
    this.schedulerLeaderHandle = schedulerLeaderHandle;
  }

  /**
   * 本实例当前是否持有调度单活锁（`/health.observability.schedulerLeader`）。
   *
   * **动态值**：失锁后变 false（此时调度已被装配层停掉）。`MODU_SCHEDULER_LOCK=off`
   * 恒 true——那是一个显式的「我确认只有一个实例」声明，不是「我拿到了锁」。
   */
  get schedulerLeader(): boolean {
    return this.schedulerLeaderHandle.leader;
  }

  /** 调度单活锁文件路径（`off` 模式为 null；诊断用，不暴露给 /health） */
  get schedulerLockPath(): string | null {
    return this.schedulerLeaderHandle.lockPath;
  }

  /**
   * 当前 IAM 投影（**每次现读**统一加载器的快照，v2.11 ② 热生效）。
   *
   * 保留 `iamState` 这个名字是为了调用点（登录、参数解析、闸门）语义不变：
   * 它们读到的永远是「此刻文件里的授权」，而不是启动时的那一份。
   */
  get iamState(): IamState | null {
    return this.iam.current().state;
  }

  /** 超管判定（与 CLI/管理端点同一条口径：username 或 id 命中都算；数据来自同一快照） */
  isSuperAdmin(actor: string | undefined): boolean {
    return this.iam.isSuperAdmin(actor);
  }

  /** IAM 数据源形态（project.json#iam.source；缺省 file）；端点据此选同步/异步写路径 */
  get iamSourceKind(): "file" | "db" {
    return this.iamStoragePort.kind;
  }

  /** 端点在用的 IAM 存储端口（与授权判定共用同一个加载器/写透失效） */
  iamStorage(): IamStorage {
    return this.iamStoragePort;
  }

  /**
   * 按 actor（id）找用户（登录续期、身份装配用）。IAM 投影的形状属于统一加载器——
   * 此前装配层两处直接 `service.iamState?.users.find(...)` 伸进快照数组。
   */
  findUser(actor: string): IamState["users"][number] | undefined {
    return this.iamState?.users.find((item) => item.id === actor);
  }

  /** 参数表解析（site→org→global；快照在服务内部取，调用方不再搬运 iamState） */
  resolveParams(actor: string) {
    return this.params.resolve(actor, this.iamState);
  }

  // ---------------------------------------------------------------- 可观测面（intention-revealing，吸收 main.ts 的状态 reach-in）

  /**
   * outbox 积压指标（`/health.observability.outbox` 与 metrics 的同一份口径）。
   *
   * 为什么搬进来：modu_outbox 是 outbox worker 的表，积压的**列语义**（什么算 pending、
   * 什么算死信、skipped_no_consumer 与 dead_letter 的关系）是投递器的不变式——
   * 旧实现在 main.ts 里对 `service.db` 裸跑这条 SQL，装配层直接知道了表的形状。
   */
  async outboxStats(): Promise<OutboxMetrics | null> {
    try {
      const result = await this.db.query<{
        pending: string;
        dead_lettered: string;
        skipped_no_consumer: string;
        oldest_pending: string | null;
      }>(
        `select
           (select count(*) from modu_outbox where dispatched = 0 and dead_letter = false
              and (delivery_status is null or delivery_status in ('pending','skipped_no_consumer')))::text as pending,
           (select count(*) from modu_outbox where dead_letter = true or delivery_status = 'dead_letter')::text as dead_lettered,
           (select count(*) from modu_outbox where dispatched = 0 and dead_letter = false
              and delivery_status = 'skipped_no_consumer')::text as skipped_no_consumer,
           (select min(created_at) from modu_outbox where dispatched = 0 and dead_letter = false)::text as oldest_pending`,
      );
      const row = result.rows[0];
      if (!row) return null;
      // 时间解析失败不能拖垮调用方：年龄降级为 null，积压条数照报
      const oldest = row.oldest_pending === null ? Number.NaN : new Date(row.oldest_pending).getTime();
      return {
        pending: Number(row.pending ?? 0),
        deadLettered: Number(row.dead_lettered ?? 0),
        skippedNoConsumer: Number(row.skipped_no_consumer ?? 0),
        oldestPendingAgeSeconds: Number.isFinite(oldest) ? Math.max(0, Math.round((Date.now() - oldest) / 1000)) : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * JWT 配置自省（`/health` 的 auth 段与启动警告的同一份口径）：
   * 算法 / 签发者 / TTL / 临时密钥标记 / JWKS 是否暴露。此前装配层逐字段伸进
   * `service.jwt` 读五次——这些字段的口径属于令牌组件。
   */
  jwtIntrospection(): { ephemeralSecret: boolean; algorithm: string; jwtIssuer: string | null; jwksExposed: boolean; ttlSeconds: number } {
    return {
      ephemeralSecret: this.jwt.ephemeralSecret,
      algorithm: this.jwt.algorithm,
      jwtIssuer: this.jwt.jwtIssuer,
      jwksExposed: this.jwt.algorithm === "RS256",
      ttlSeconds: this.jwt.ttlSeconds,
    };
  }

  /**
   * 逻辑面概要（`/health` 的 commands/logic 段）：命令 id 清单 + 四键计数。
   * 此前两处各自伸进 `executor.commands()` / `bundle.rules.length`——「装了哪些命令、
   * 各键多少条」的口径在这里，宿主只要问一次。
   * 字段名 `commands`（清单）与 `logic.commands`（计数）沿用 /health 既有形状，门禁对拍依赖。
   */
  logicSummary(): { commandList: string[]; rules: number; commands: number; integrations: number } {
    return {
      commandList: this.executor.commands(),
      rules: this.bundle.rules.length,
      commands: this.bundle.commands.length,
      integrations: this.bundle.integrations.length,
    };
  }

  /**
   * 单应用运维概要（`/api/apps` 的每应用段）：命令 / 调度 / 逻辑计数 / 插件 / outbox 状态。
   * `id / projectId / version / configReload` 由宿主补（那是装配层的状态，不是服务的）。
   */
  appSummary(): {
    commands: string[];
    schedules: string[];
    rules: number;
    integrations: number;
    plugins: LoadedPlugin[];
    pluginMode: string;
    outboxDelivering: boolean;
    wfOutbox: { started: boolean; lastTickAt: string | null; lastClaimed: number; lastDelivered: number; lastError: string | null } | null;
    /** 流程引擎面（contributes 声明）：未声明 = null（按需加载的存在性面） */
    flowEngine: { kind: string; title?: string; endpoint: string; capabilities: string[]; manifestId: string } | null;
    /** 设计器面（kind 插件声明；N2） */
    workflowDesigners: Array<{ kind: string; title?: string; endpoint: string; capabilities: string[]; manifestId: string }>;
  } {
    return {
      commands: this.executor.commands(),
      schedules: this.scheduler.ids,
      rules: this.bundle.rules.length,
      integrations: this.bundle.integrations.length,
      plugins: this.plugins,
      pluginMode: this.pluginMode,
      outboxDelivering: this.outbox.started,
      wfOutbox: this.wfOutboxBridge ? this.wfOutboxBridge.stats() : null,
      flowEngine: this.flowEngine,
      workflowDesigners: this.workflowDesigners,
    };
  }

  /**
   * 原生工作流（N2，workflow-native.md）：定义导入/发起/待办/审批——状态落 `modu_rt.wf_*`（rt 段），
   * 受派人解析与平台 IAM 同源（createIamAssigneeResolver）。零外部依赖。
   */
  /** 项目级流程模板（N9：.modu/workflow-templates/*.json；团队共享，只读） */
  async wfListTemplates(): Promise<Array<{ file: string; key?: string; name?: string; version?: string; definition?: unknown; error?: string }>> {
    if (!this.projectDir) return [];
    const dir = path.join(this.projectDir, ".modu", "workflow-templates");
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort().slice(0, 50);
    const out: Array<{ file: string; key?: string; name?: string; version?: string; definition?: unknown; error?: string }> = [];
    for (const file of files) {
      try {
        const definition = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as { key?: string; name?: string; version?: string };
        out.push({ file, key: definition.key, name: definition.name, version: definition.version, definition });
      } catch (error) {
        out.push({ file, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return out;
  }

  /** 保存项目模板（N9：把当前定义快照写入 .modu/workflow-templates/<key>.json；已存在需 overwrite） */
  async wfSaveTemplate(definition: unknown, options: { overwrite?: boolean } = {}): Promise<{ file: string }> {
    if (!this.projectDir) throw new WfNativeError("WF_PROJECT_MISSING", "当前服务没有项目目录，无法保存模板");
    const problems = validateDefinition(definition as WfDefinition);
    if (problems.length > 0) {
      throw new WfNativeError("WF_DEFINITION_INVALID", problems.map((problem) => `[${problem.code}] ${problem.message}`).join("；"), problems);
    }
    const def = definition as WfDefinition;
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(def.key)) throw new WfNativeError("WF_INPUT_INVALID", `定义 key 不能用作模板文件名：${def.key}`);
    const dir = path.join(this.projectDir, ".modu", "workflow-templates");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${def.key}.json`);
    if (existsSync(file) && !options.overwrite) {
      throw new WfNativeError("WF_TEMPLATE_EXISTS", `模板已存在：${def.key}.json（覆盖请传 overwrite=true）`);
    }
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(def, null, 2)}
`);
    renameSync(tmp, file);
    return { file: `.modu/workflow-templates/${def.key}.json` };
  }

  /** 删除项目模板（N9：仅项目模板目录内、key 白名单） */
  async wfDeleteTemplate(key: string): Promise<{ deleted: boolean }> {
    if (!this.projectDir) throw new WfNativeError("WF_PROJECT_MISSING", "当前服务没有项目目录，无法删除模板");
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(key)) throw new WfNativeError("WF_INPUT_INVALID", `模板 key 非法：${key}`);
    const file = path.join(this.projectDir, ".modu", "workflow-templates", `${key}.json`);
    if (!existsSync(file)) throw new WfNativeError("WF_TEMPLATE_MISSING", `模板不存在：${key}.json`);
    unlinkSync(file);
    return { deleted: true };
  }

  /** 引擎定义导入（N9：映射为原生定义，不落库；返回 warnings/problems） */
  async wfImportEngineDefinition(definition: unknown, form?: unknown): Promise<{ definition: unknown; warnings: string[]; problems: Array<{ code: string; message: string; nodeId?: string }> }> {
    const result = importEngineDefinition(definition, form);
    return { definition: result.definition, warnings: result.warnings, problems: result.problems as never };
  }

  /** 纯校验（N9：POST definitions/validate，不落库；CI/工具链/设计器「验证」共用） */
  async wfValidateDefinition(definition: unknown): Promise<{ ok: boolean; problems: Array<{ code: string; message: string }> }> {
    const problems = validateDefinition(definition as WfDefinition);
    return { ok: problems.length === 0, problems };
  }

  async wfImportDefinition(definition: unknown, status?: WfDefinitionStatus): Promise<{ key: string; version: string; status: WfDefinitionStatus }> {
    const problems = validateDefinition(definition as WfDefinition);
    if (problems.length > 0) {
      throw new WfNativeError("WF_DEFINITION_INVALID", problems.map((problem) => `[${problem.code}] ${problem.message}`).join("；"), problems);
    }
    const def = definition as WfDefinition;
    if ((status ?? "published") !== "draft" && await isHistoricalVersion(this.db, def.key, def.version)) {
      const existing = await getDefinitionRecord(this.db, def.key, def.version);
      if (existing && existing.status !== "draft") {
        throw new WfNativeError("WF_DEFINITION_IMMUTABLE", `历史版本不可覆盖：${def.key}@${def.version}（请以新版本号另存）`);
      }
    }
    const targetStatus: WfDefinitionStatus = status ?? "published";
    if (!WF_DEFINITION_STATUSES.includes(targetStatus)) throw new WfNativeError("WF_STATUS_INVALID", `未知定义状态：${String(status)}`);
    await saveDefinition(this.db, def, targetStatus);
    return { key: def.key, version: def.version, status: targetStatus };
  }

  async wfGetDefinition(key: string, version?: string): Promise<WfDefinition | undefined> {
    return getDefinition(this.db, key, version);
  }

  async wfListDefinitions(options: { key?: string; q?: string; status?: string; limit?: number; offset?: number } = {}): Promise<Array<Record<string, unknown>>> {
    return listDefinitions(this.db, options);
  }

  async wfSetDefinitionStatus(key: string, version: string, next: WfDefinitionStatus): Promise<{ status: WfDefinitionStatus }> {
    return setDefinitionStatus(this.db, key, version, next);
  }

  async wfStart(actor: string, input: { definitionKey: string; version?: string; businessKey: string; data?: Record<string, unknown> }): Promise<{ id: string }> {
    const record = await getDefinitionRecord(this.db, input.definitionKey, input.version);
    if (!record) throw new WfNativeError("WF_DEFINITION_MISSING", `定义不存在：${input.definitionKey}${input.version ? `@${input.version}` : ""}`);
    if (record.status !== "published") {
      throw new WfNativeError("WF_DEFINITION_NOT_PUBLISHED", `定义 ${input.definitionKey}@${record.version} 状态为 ${record.status}，只有 published 版本可发起`);
    }
    const allowedRoles = record.definition.settings?.initiatorRoles ?? [];
    if (allowedRoles.length > 0 && !actor.startsWith("system:")) {
      const roles = this.roleCodesFor(actor);
      if (!roles.some((role) => allowedRoles.includes(role))) {
        throw new WfNativeError(
          "WF_INITIATOR_FORBIDDEN",
          `发起人 ${actor} 的角色不在允许集合内（需要 ${allowedRoles.join("/")}；当前 ${roles.join("/") || "无角色"}）`,
        );
      }
    }
    return startInstance(this.db, record.definition, {
      businessKey: input.businessKey,
      data: input.data ?? {},
      initiator: actor,
      resolver: this.wfResolver(),
      runtime: this.wfRuntime(),
    });
  }

  async wfMigrate(instanceId: string, toVersion: string): Promise<{ from: string; to: string }> {
    return migrateInstance(this.db, { instanceId, toVersion });
  }

  async wfComment(actor: string, input: { instanceId: string; text: string }): Promise<{ id: string }> {
    return addComment(this.db, { ...input, actor });
  }

  async wfTerminate(actor: string, input: { instanceId: string; reason?: string }): Promise<{ status: string }> {
    return terminateInstance(this.db, { ...input, actor });
  }

  async wfTasks(options: { assignee?: string; status?: string; definitionKey?: string; limit?: number; offset?: number } = {}): Promise<Array<Record<string, unknown>>> {
    return listTasks(this.db, options);
  }

  async wfList(options: { businessKey?: string; status?: string; definitionKey?: string; limit?: number } = {}): Promise<Array<Record<string, unknown>>> {
    return listInstances(this.db, options);
  }

  async wfTriggerWebhook(actor: string, input: { definitionKey: string; triggerId?: string; businessKey: string; data?: Record<string, unknown> }): Promise<{ id: string }> {
    return triggerWebhook(this.db, { ...input, initiator: actor, resolver: this.wfResolver(), runtime: this.wfRuntime() });
  }

  async wfRequeueDeadLetter(actor: string, deadLetterId: string): Promise<{ requeued: boolean; status?: string }> {
    return requeueDeadLetter(this.db, { deadLetterId, actor, resolver: this.wfResolver(), runtime: this.wfRuntime() });
  }

  async wfRunScheduleTriggers(actor = "system:scheduler"): Promise<{ fired: number; errors: string[] }> {
    return runScheduleTriggers(this.db, { resolver: this.wfResolver(), runtime: this.wfRuntime(), actor });
  }

  async wfCreateDraft(actor: string, input: { definitionKey: string; version?: string; businessKey: string; data?: Record<string, unknown> }): Promise<{ id: string }> {
    return createDraft(this.db, { ...input, initiator: actor });
  }

  async wfSubmitDraft(actor: string, instanceId: string): Promise<{ status: string }> {
    return submitDraft(this.db, { instanceId, actor, resolver: this.wfResolver(), runtime: this.wfRuntime() });
  }

  async wfDeleteDraft(actor: string, instanceId: string): Promise<{ deleted: boolean }> {
    return deleteDraft(this.db, { instanceId, actor });
  }

  async wfClaim(actor: string, input: { instanceId: string; taskId: string }): Promise<{ assignee: string; taskId: string }> {
    return claimTask(this.db, { ...input, actor, resolver: this.wfResolver() });
  }

  async wfSuspend(actor: string, input: { instanceId: string; reason?: string }): Promise<{ status: string }> {
    return suspendInstance(this.db, { ...input, actor });
  }

  async wfResume(actor: string, input: { instanceId: string }): Promise<{ status: string }> {
    return resumeInstance(this.db, { ...input, actor });
  }

  async wfWithdraw(actor: string, input: { instanceId: string; reason?: string }): Promise<{ status: string }> {
    return withdrawInstance(this.db, { ...input, actor });
  }

  /** 归档（N7）：终态实例连同任务/事件迁入归档表 */
  async wfArchive(options: { before?: string; limit?: number } = {}): Promise<{ archived: number }> {
    const before = options.before ? new Date(options.before) : undefined;
    if (before && Number.isNaN(before.getTime())) throw new WfNativeError("WF_INPUT_INVALID", "before 必须是 RFC3339 时间");
    return archiveInstances(this.db, { before, limit: options.limit });
  }

  /** 催办（N6b）：记录事件并站内通知当前待办人 */
  async wfUrge(actor: string, instanceId: string): Promise<{ urged: number }> {
    const tasks = await listPendingTasks(this.db, instanceId);
    if (tasks.length === 0) throw new WfNativeError("WF_TASK_MISSING", "实例没有待办，无需催办");
    for (const task of tasks) {
      await this.db.query(`insert into modu_rt.wf_events (instance_id, type, payload) values ($1,'instance.urged',$2::jsonb)`, [instanceId, JSON.stringify({ task: task.id, node: task.node_id, assignee: task.assignee, actor })]);
      await this.notify({ actor: task.assignee, title: "审批催办", body: `请尽快处理：${task.name}`, link: "#/workflow" });
    }
    return { urged: tasks.length };
  }

  /** 批量终止（N6b，≤100）：逐条结果，不因单条失败中断 */
  async wfTerminateBulk(actor: string, ids: string[], reason?: string): Promise<Array<{ id: string; ok: boolean; status?: string; error?: string }>> {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw new WfNativeError("WF_INPUT_INVALID", "ids 必须是 1..100 个实例 id");
    const results: Array<{ id: string; ok: boolean; status?: string; error?: string }> = [];
    for (const id of ids) {
      try {
        const result = await terminateInstance(this.db, { instanceId: id, actor, reason });
        results.push({ id, ok: true, status: result.status });
      } catch (error) {
        results.push({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }

  async wfMessage(actor: string, input: { instanceId: string; message?: string }): Promise<{ resumed: boolean; node?: string }> {
    return resumeMessage(this.db, { ...input, actor, resolver: this.wfResolver(), runtime: this.wfRuntime() });
  }

  /** N5 定时器：扫描到期待办并按 timeoutAction 处理（HTTP / 内部 worker 共用） */
  async wfRunTimers(actor = "system:timer"): Promise<TimerRunResult> {
    return runTimers(this.db, { resolver: this.wfResolver(), actor, runtime: this.wfRuntime() });
  }

  /** 原生工作流受派人解析（N8b：叠加代理委托——委托窗口内由代理人接单） */
  private wfResolver(): AssigneeResolver {
    const base = createIamAssigneeResolver(this.iam);
    return async (assignee, ctx) => {
      const users = await base(assignee, ctx);
      const now = Date.now();
      return users.map((userId) => {
        // 代理委托：from 在窗口内的任务改派给 to（activeDelegationFor 用于「我是谁的代表」，这里按 from 查）
        const delegation = this.delegations.find((item) => {
          if (item.from !== userId) return false;
          const starts = item.startsAt ? Date.parse(item.startsAt) : Number.NEGATIVE_INFINITY;
          const ends = item.endsAt ? Date.parse(item.endsAt) : Number.POSITIVE_INFINITY;
          return starts <= now && now <= ends;
        });
        return delegation ? delegation.to : userId;
      });
    };
  }

  /** 原生工作流的运行时注入（集成执行：按 integrations.json 的 id 取 spec → 同一 HTTP runner） */
  private wfRuntime(): { runIntegration: (integrationId: string, input: Record<string, unknown>) => Promise<{ ok: boolean; status?: string; response?: unknown }> } {
    return {
      runIntegration: async (integrationId, input) => {
        const spec = (this.bundle.integrations as Array<{ id: string }>).find((item) => item.id === integrationId);
        if (!spec) return { ok: false, status: "unknown-integration", response: { message: `集成不存在：${integrationId}` } };
        if (!this.wfIntegrationRunner) return { ok: false, status: "runner-missing", response: { message: "集成执行器未配置" } };
        return this.wfIntegrationRunner(spec as never, input, 15_000);
      },
    };
  }

  async wfInstance(instanceId: string, actor?: string): Promise<{ instance: Awaited<ReturnType<typeof getInstance>> & { withdrawable?: { allowed: boolean; reason?: string } }; tasks: Awaited<ReturnType<typeof listPendingTasks>>; tasksAll: Awaited<ReturnType<typeof listAllTasks>>; events: Awaited<ReturnType<typeof listEvents>> }> {
    const instance = await getInstance(this.db, instanceId);
    if (!instance) throw new WfNativeError("WF_INSTANCE_MISSING", `实例不存在：${instanceId}`);
    const [tasks, tasksAll, events] = await Promise.all([listPendingTasks(this.db, instanceId), listAllTasks(this.db, instanceId), listEvents(this.db, instanceId)]);
    // N6：当前节点字段权限的 hidden 字段不出现在返回里
    const definitionKey = instance.definition_key ?? (await this.wfInstanceDefinitionKey(instanceId));
    const record = definitionKey ? await getDefinitionRecord(this.db, definitionKey, instance.definition_version) : undefined;
    const def = record?.definition;
    const visible = def ? visibleData(def, instance.current_node, instance.data) : instance.data;
    // N9：撤回可用性由服务端判定（设计器不复制一套规则）
    const active = instance.status === "running" || instance.status === "suspended";
    const allowWithdraw = def?.settings?.allowWithdraw !== false;
    const isInitiator = actor !== undefined && actor === (instance.initiator ?? "");
    const withdrawable = !allowWithdraw
      ? { allowed: false, reason: "定义禁止撤回（settings.allowWithdraw=false）" }
      : !isInitiator
        ? { allowed: false, reason: "只有发起人可以撤回" }
        : !active
          ? { allowed: false, reason: `实例状态 ${instance.status}，不可撤回` }
          : { allowed: true };
    return { instance: { ...instance, data: visible, withdrawable }, tasks, tasksAll, events };
  }

  private async wfInstanceDefinitionKey(instanceId: string): Promise<string> {
    const row = await this.db.query<{ definition_key: string }>(`select definition_key from modu_rt.wf_instances where id = $1`, [instanceId]);
    return row.rows[0]?.definition_key ?? "";
  }

  async wfAddSignatory(actor: string, input: { instanceId: string; userId: string }): Promise<{ taskId: string }> {
    return addSignatory(this.db, { ...input, actor });
  }

  async wfRemoveSignatory(actor: string, input: { instanceId: string; taskId: string }): Promise<{ cancelled: boolean }> {
    return removeSignatory(this.db, { ...input, actor });
  }

  async wfDecide(actor: string, action: "approve" | "reject", input: { instanceId: string; taskId: string; comment?: string; target?: string; dataPatch?: Record<string, unknown> }): Promise<{ status: string; target?: string; round?: number }> {
    const resolver = this.wfResolver();
    if (input.dataPatch && Object.keys(input.dataPatch).length > 0) {
      const task = await this.db.query<{ node_id: string }>(`select node_id from modu_rt.wf_tasks where id = $1 and instance_id = $2`, [input.taskId, input.instanceId]);
      const nodeId = task.rows[0]?.node_id;
      if (!nodeId) throw new WfNativeError("WF_TASK_MISSING", `任务不存在：${input.taskId}`);
      await applyDataPatch(this.db, { instanceId: input.instanceId, nodeId, patch: input.dataPatch, actor });
    }
    return action === "approve"
      ? approveTask(this.db, { ...input, actor, resolver, runtime: this.wfRuntime() })
      : rejectTask(this.db, { ...input, actor, resolver, runtime: this.wfRuntime() });
  }

  /**
   * 分析执行器（B3，analytics.md §3）：权限 → 数据范围 → 聚合下推。
   *
   * - 权限判定与数据代理单一路线（authorizer.allow + scopeConditions）；
   * - 行级范围用**同一 filter builder**（scopeWhere，铁律 7）；memberOf 等不可下推条件
   *   显式降级 ANALYTICS_SCOPE_UNSUPPORTED，绝不静默放大数据面；
   * - 聚合只对本机 app 段下推（非 modu_app.* → ANALYTICS_PUSHDOWN_UNSUPPORTED）；
   * - 请求期维度/过滤只能**收窄**（白名单子集），引入新列即拒。
   */
  async runMetricQuery(
    actor: string,
    request: {
      metric: string;
      dimensions?: string[];
      filter?: Record<string, string>;
      granularity?: string;
      order?: string;
      limit?: number;
    },
  ): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
    if (!request || typeof request.metric !== "string" || request.metric.trim() === "") {
      throw new AnalyticsError("ANALYTICS_METRIC_MISSING", "缺 metric（先 GET /api/analytics/metrics 看可用指标）");
    }
    const metric = this.metrics.find((item) => item.id === request.metric);
    if (!metric) throw new AnalyticsError("ANALYTICS_METRIC_MISSING", `指标不存在：${request.metric}`);
    if (!(await this.authorizer.allow(metric.permission, actor))) {
      throw new AnalyticsError("ANALYTICS_FORBIDDEN", `缺少权限码：${metric.permission}`);
    }
    if (!metric.table.startsWith("modu_app.")) {
      throw new AnalyticsError(
        "ANALYTICS_PUSHDOWN_UNSUPPORTED",
        `指标 ${metric.id} 的表不在本机 app 段（v1 只支持下推 modu_app.*；外部数据源聚合待扩展）`,
      );
    }
    if (!this.projectDb) {
      throw new AnalyticsError("ANALYTICS_NO_PROJECT_DB", "项目库未就绪（项目无 models 或未迁移）");
    }
    // 时间粒度：仅当指标声明了 timeField；桶由服务端生成（date_trunc），请求只能选档位
    const granularity = request.granularity;
    if (granularity !== undefined) {
      if (granularity !== "day" && granularity !== "week" && granularity !== "month") {
        throw new AnalyticsError("ANALYTICS_GRANULARITY_INVALID", `granularity 只能是 day/week/month，收到：${String(granularity)}`);
      }
      if (!metric.timeField) {
        throw new AnalyticsError("ANALYTICS_GRANULARITY_INVALID", `指标 ${metric.id} 未声明 timeField，不能做时间分桶`);
      }
    }
    // 维度：只能取指标的 dimensions 子集（防临时拼维度绕列策略）；声明了 timeField 的指标允许按它分组
    const requested = (request.dimensions ?? metric.dimensions ?? []).slice();
    for (const dim of requested) {
      if (!(metric.dimensions ?? []).includes(dim) && dim !== metric.timeField) {
        throw new AnalyticsError("ANALYTICS_DIMENSION_INVALID", `维度 ${dim} 不在指标 ${metric.id} 的 dimensions 白名单（请求只能收窄）`);
      }
    }
    // 带粒度时把 timeField 放进分组（若未请求）；时间列放最前（图表默认 xField 取第一个维度）
    const dims = requested;
    if (granularity && metric.timeField && !dims.includes(metric.timeField)) dims.unshift(metric.timeField);
    // 静态过滤：请求只能覆盖既有键（收窄），不能引入新列
    const mergedFilter: Record<string, string> = { ...(metric.filter ?? {}) };
    const allowedFilterKeys = new Set([...Object.keys(metric.filter ?? {}), ...(metric.filterable ?? [])]);
    for (const [key, value] of Object.entries(request.filter ?? {})) {
      if (!allowedFilterKeys.has(key)) {
        throw new AnalyticsError(
          "ANALYTICS_FILTER_INVALID",
          `过滤列 ${key} 不在指标 ${metric.id} 的 filter/ filterable 白名单里（请求只能收窄）`,
        );
      }
      mergedFilter[key] = String(value);
    }
    if (request.order !== undefined && request.order !== "value-asc" && request.order !== "value-desc") {
      throw new AnalyticsError("ANALYTICS_QUERY_INVALID", `order 只能是 value-asc/value-desc，收到：${String(request.order)}`);
    }
    if (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 1000)) {
      throw new AnalyticsError("ANALYTICS_QUERY_INVALID", "limit 必须是 1..1000 的整数");
    }
    // 行级数据范围：同一 filter builder（scopeWhere）；不可下推条件显式降级
    const params: unknown[] = [];
    let scope: { clauses: string[]; impossible: boolean };
    try {
      scope = scopeWhere(this.authorizer.scopeConditions(metric.permission, actor, {}), params);
    } catch {
      throw new AnalyticsError(
        "ANALYTICS_SCOPE_UNSUPPORTED",
        "当前 actor 的数据范围无法下推为聚合前 WHERE（含未解析的成员关系条件）——换角色或改指标定义",
      );
    }
    const columns = [...dims, "value"];
    if (scope.impossible) return { columns, rows: [] };
    const where: string[] = [...scope.clauses];
    for (const [column, expression] of Object.entries(mergedFilter)) {
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(column)) {
        throw new AnalyticsError("ANALYTICS_FILTER_INVALID", `过滤列名非法：${column}`);
      }
      const dot = expression.indexOf(".");
      const op = dot >= 0 ? expression.slice(0, dot) : "";
      const value = expression.slice(dot + 1);
      if (op === "eq") {
        params.push(value);
        where.push(`"${column}" = $${params.length}`);
      } else if (op === "neq") {
        params.push(value);
        where.push(`"${column}" <> $${params.length}`);
      } else if (op === "in") {
        params.push(value.split(",").map((item) => item.trim()).filter((item) => item !== ""));
        where.push(`"${column}" = any($${params.length}::text[])`);
      } else {
        throw new AnalyticsError("ANALYTICS_FILTER_INVALID", `过滤算子非法：${expression}`);
      }
    }
    const agg = metric.measure.agg;
    if (!Object.hasOwn(AGGREGATES, agg)) {
      throw new AnalyticsError("ANALYTICS_METRIC_MISSING", `指标的聚合函数不在白名单：${agg}`);
    }
    const [schema, table] = metric.table.split(".");
    const aggregate = agg === "count" && !metric.measure.column
      ? "count(*)"
      : `${AGGREGATES[agg]}("${metric.measure.column}")`;
    const timeField = metric.timeField;
    const timeBucket = granularity && timeField ? `date_trunc('${granularity}', "${timeField}")::date` : undefined;
    const selectDims = dims.map((dim) => (timeBucket && dim === timeField ? `${timeBucket} as "${dim}"` : `"${dim}"`));
    const groupDims = dims.map((dim) => (timeBucket && dim === timeField ? timeBucket : `"${dim}"`));
    const groupBy = dims.length > 0 ? ` group by ${groupDims.join(", ")}` : "";
    const orderBy =
      request.order !== undefined
        ? ` order by value ${request.order === "value-desc" ? "desc" : "asc"}`
        : dims.length > 0
          ? ` order by ${groupDims.join(", ")}`
          : "";
    const limitSql = request.limit !== undefined ? ` limit ${request.limit}` : "";
    const whereSql = where.length > 0 ? ` where ${where.join(" and ")}` : "";
    const selectList = `${selectDims.join(", ")}${selectDims.length > 0 ? ", " : ""}${aggregate} as value`;
    const sql = `select ${selectList} from "${schema}"."${table}"${whereSql}${groupBy}${orderBy}${limitSql}`;
    const db = asSqlDatabase(this.projectDb as never);
    const result = await db.query<Record<string, unknown>>(sql, params);
    return { columns, rows: result.rows };
  }

  static async create(options: CommandServiceOptions = {}): Promise<CommandService> {
    injectMbelKernel();
    await ensureMbel();
    /*
     * DSN 模式（真 PG，P2）：骨架库与项目库**同库同池**。
     * 池先按 projectDb.ts 的预算建好（每应用 max + 进程级总量上限，metrics 从同一份
     * 注册表读），骨架适配器只是借用（close 是 noop，池的生命周期归 projectDb）。
     * 由此命令的事务合并回**单事务**：业务表（modu_app.*）、骨架表（modu_cmd_*）与
     * outbox 在同一条连接上 BEGIN..COMMIT（multi-app-and-real-tables-evaluation.md §3.6
     * 的「合并回单事务」验收项）。
     * PGlite 模式（开发态）保持双实例适配，行为不变。
     */
    const dsn = options.dsn ?? process.env.MODU_PG_DSN;
    const sharedPgDb = dsn
      ? await openProjectDb(options.appId ?? options.projectDir ?? options.dataDir ?? "default", "", { dsn })
      : undefined;
    /*
     * B1 存储逻辑化（rollout-plan「B1 设计定案」）：`MODU_STORAGE_LAYOUT=single` = 一个 PGlite 实例、
     * 三段逻辑 schema（`modu_sys` 前缀表 / `modu_rt` / `modu_app`）。镜像上面的 DSN 先例：骨架适配器与
     * 项目库共享同一实例 → projectSql = db，UoW 回单事务；`modu_rt` 段迁移器在建库块内立段。
     * 缺省 dual = 双实例双目录，行为不变（回滚期保留一个版本；搬移工具随 B1 搬移批次）。
     */
    const singleLayout = !dsn && process.env.MODU_STORAGE_LAYOUT === "single" && !!(options.projectDataDir ?? options.dataDir);
    const storageRoot = singleLayout
      ? path.resolve(options.projectDataDir ?? path.dirname(options.dataDir!))
      : undefined;
    if (storageRoot) mkdirSync(storageRoot, { recursive: true });
    if (storageRoot) assertPgliteDataDirCompatible(storageRoot);
    const sharedPglite = storageRoot ? await PGlite.create(storageRoot, { parsers: pgliteDateParsers, extensions: pgliteMemoryExtensions() }) : undefined;
    if (sharedPglite) {
      // 段位落定（B1 single）：modu_app schema 先立（DSN bootstrap 同款先例）——必须在
      // migrateRtSchema 之前，RT v1 的跨段只读视图建视图时 modu_app 要已在场
      await sharedPglite.query("create schema if not exists modu_app");
    }
    const db = await openServerDb(
      sharedPglite ? { ...options, dataDir: undefined, pglite: sharedPglite } : options,
      sharedPgDb && isPgProjectDb(sharedPgDb) ? sharedPgDb.pool : undefined,
    );
    /*
     * 系统管理骨架表（`modu_sys_*`）在**服务端**建/升级——走 enterpriseSurface seam
     * （docs/requirements/editions.md §4）：企业版建表/升级并打日志；社区版 stub 返回
     * 空数组（不建表、无日志），systemSchema.ts 物理不进社区产物。
     */
    await migrateEnterpriseSchema(db);
    // B1：`modu_rt` 运行态段立段（dual 布局也跑——`modu_rt` schema 先进骨架库，表搬移随搬移批次）
    await migrateRtSchema(db);
    const store = new PgliteCommandStore(db);
    /*
     * 项目脚本插件（project-extension-contract.md §C2，L160）：每个应用一份，注入该应用的
     * 命令执行器——不是进程级全局表。多应用共进程时，A 的命令解析不到 B 的插件；
     * 坏插件/坏清单在启动期拒绝（fail-closed），不等第一次调度。
     */
    let plugins = options.plugins;
    let loadedPlugins: LoadedPlugin[] = [];
    let pluginMode: "manifest" | "legacy" = "legacy";
    const extensionHost = await resolveExtensionHost(options.projectDir);
    if (!plugins && options.projectDir) {
      const loaded = await extensionHost.loadProject(options.projectDir);
      plugins = loaded.handlers;
      loadedPlugins = loaded.plugins;
      pluginMode = loaded.mode;
    }
    /*
     * 参数服务（骨架库 modu_param）在**建项目库之前**就构造：启动时的持仓重算发生在
     * 建库块内，而费率参数必须现读参数表。它只依赖骨架库 `db`，提前构造没有副作用。
     */
    const params = new ParamService(db);
    /*
     * 项目库（modu_app.*）：命令写业务数据的落点，与页面读的是同一批表。
     * 先跑一次模型迁移（幂等），再把 resource→表结构 建成索引交给 UoW。
     * `options.projectDir` 缺省（纯命令服务/无项目）时跳过——老行为不变。
     */
    const models = loadProjectModels(options.projectDir);
    let tables: ReturnType<typeof buildTableIndex> | undefined;
    let projectSql: ReturnType<typeof asSqlDatabase> | undefined;
    let projectDbHandle: Awaited<ReturnType<typeof openProjectDb>> | undefined;
    if (options.projectDir && models.length > 0) {
      assertModelIdentifiers(models).forEach((problem) => {
        throw new Error(`模型标识符不安全，拒绝建表：${problem}`);
      });
      /*
       * 缺省目录**必须**和 `apps.ts`（serve 的装配）以及 `backup.ts` 的 `appDataDirOf`
       * 同源。此前的缺省是父目录 `.modu/.data`，于是同一个项目会有两座业务库：进程内
       * 宿主写 `.modu/.data`，serve 写 `.modu/.data/app` 并读到空表；而 `modu backup`
       * 只快照 `system`/`app` 两级——父目录里的业务表**不进备份**，恢复后直接消失。
       * PGlite 不会自建父目录（见 apps.ts 的注释），这里补上 mkdir。
       */
      const projectDataDir = options.projectDataDir ?? appDataDirOf(options.projectDir);
      /*
       * 三态：双实例（PGlite dual）vs 同库同池（DSN）vs 同实例三段（B1 single）：
       *   - PGlite dual：骨架库与项目库是两个实例 → asSqlDatabase 适配，UoW 走两段式 commitSplit；
       *   - DSN：项目库就是骨架库（同池）→ projectSql 直接用骨架适配器，UoW **不传**
       *     projectDb——commit 回到单事务（业务表/骨架表/outbox 同连接同 BEGIN..COMMIT）。
       *   - B1 single：一实例三段逻辑 schema，与 DSN 同构 → projectSql = db，单事务；
       *     项目库包装器共享同一 PGlite（close 只逐出缓存）。
       */
      if (sharedPgDb) {
        projectSql = db;
        projectDbHandle = sharedPgDb;
      } else if (sharedPglite) {
        // modu_app 段位已在 create() 开头落定（先于 migrateRtSchema）
        projectDbHandle = await openProjectDb(options.appId ?? storageRoot!, storageRoot!, { pglite: sharedPglite });
        projectSql = db;
      } else {
        mkdirSync(projectDataDir, { recursive: true });
        const projectDb = await openProjectDb(options.appId ?? projectDataDir, projectDataDir);
        projectSql = asSqlDatabase(projectDb);
        projectDbHandle = projectDb;
      }
      const migrated = await migrateProjectTables(projectDbHandle, models, {
        projectDir: options.projectDir,
        dsn: dsn || undefined,
      });
      tables = buildTableIndex(models);
      // 让命令的 `from` 步骤（beforeLoad/validate 受控读）能读真实业务表
      store.attachProject(tables, projectSql);
      if (migrated.backup) console.log(`[modu-server] 迁移前已自动备份 → ${migrated.backup}`);
      for (const warning of migrated.warnings) console.warn(`[modu-server] 模型迁移提示：${warning}`);
      for (const sql of migrated.manual) console.warn(`[modu-server] 需人工确认的破坏性变更（未执行）：${sql}`);
      if (migrated.blocked) console.warn(`[modu-server] 本次结构变更未应用，服务继续使用旧结构：${migrated.blocked}`);
      if (migrated.applied > 0) console.log(`[modu-server] 项目库${sharedPgDb ? "（DSN）" : sharedPglite ? "（single）" : ` ${projectDataDir}`} 已应用 ${migrated.applied} 条模型迁移`);
      if (migrated.comments > 0) console.log(`[modu-server] 表/字段说明已同步到数据库注释：${migrated.comments} 条`);
      /*
       * 种子铺底：把 .modu/seeds/*.json 灌进服务端项目库。
       * 这是「数据只有一个真相」的关键一步——页面经 DataProxy 读的就是这里写进去的行，
       * 不再有「浏览器副本 vs 服务端真表」两套数据。
       */
      const seeds = await applySeeds(projectDbHandle, models, options.projectDir);
      if (seeds.applied > 0) console.log(`[modu-server] 种子已铺底 ${seeds.applied} 行（${seeds.outcomes.filter((item) => item.applied).length} 张表）`);
      for (const outcome of seeds.outcomes) {
        if (outcome.skipped) console.log(`[modu-server] 种子跳过 ${outcome.table}：${outcome.skipped}`);
      }
    }
    /*
     * DSN 模式：无模型也持有共享池句柄——close() 关池走它（db.close 是借用方的
     * noop，池的生命周期归 projectDb），metrics/预算也从同一份注册表结算。
     * 闸门参数在表缺失时已被 resolveGateParams 吞掉，页面代理若真查无表会得到
     * 诚实报错，与 PGlite 模式的「项目库未接入」同属启动期可发现问题。
     */
    if (sharedPgDb && !projectDbHandle) projectDbHandle = sharedPgDb;
    const { bundle, sources, functions } = await loadLogicBundle(options.projectDir);
    /**
     * 集成执行器按应用实例化（多应用隔离）：凭据从本应用的 env 解析。
     * **不再走 setIntegrationRunner 这个进程级单例**——那会让后启动的应用覆盖前一个的解析环境。
     */
    const appEnv = options.env ?? process.env;
    // 应用间通讯：对端清单与凭据在本应用环境里解析（缺文件 = 无对端，不是错误）
    const peers = resolvePeers(loadPeerApps(options.projectDir), appEnv);
    /*
     * IAM 策略数据的**唯一读取入口**（docs/requirements/iam-dual-source.md §3）：
     * 一个项目目录一个加载器，授权判定（authorizer）、登录身份（login）、超管判定
     * （isSuperAdmin）共用同一个实例——不许出现两份 iam 读取实现。
     *
     * 数据源由 project.json#iam.source 二选一：
     *   - file（缺省）：`.modu/iam.json`，行为与今天完全一致（零迁移）；
     *   - db：骨架库 `modu_iam_state`（或 dsnRef 指向的外部库），同步快照 + 轮询/写透失效。
     * 两种形态对消费方是同一个 `IamFileLoader` 接口，判定层零改动。
     */
    const iamLog = (message: string): void =>
      console.warn(`[modu-server]${options.appId ? ` ${options.appId}` : ""} ${message}`);
    const iamSourceConfig = options.projectDir
      ? readIamSourceConfig(path.join(options.projectDir, ".modu"), appEnv)
      : undefined;
    if (iamSourceConfig?.problem) {
      throw new Error(`IAM 数据源配置无效（project.json#iam）：${iamSourceConfig.problem}`);
    }
    /*
     * 业务时区（project.json#timeZone）：`$today` 的**唯一**来源，决定发号日期、台账
     * found_at、规则里的「今天」。容器常以 UTC 跑而业务日是中国时区自然日，靠机器 TZ
     * 或每条调度各写一遍都漏配。非法值 fail-closed：回进程本地正是这条配置要消灭的病。
     */
    const projectTimeZone = options.projectDir
      ? readProjectTimeZone(path.join(options.projectDir, ".modu"))
      : {};
    if (projectTimeZone.problem) {
      throw new Error(`业务时区配置无效（project.json#timeZone）：${projectTimeZone.problem}`);
    }
    const businessTimeZone = projectTimeZone.timeZone;
    let iamLoader: IamFileLoader;
    let iamStoragePort: IamStorage;
    let iamStateDb: SqlDatabase | undefined;
    let iamStateDbOwned = false;
    if (options.projectDir && iamSourceConfig?.source === "db") {
      let stateDb: SqlDatabase = db;
      let label: string;
      if (iamSourceConfig.dsnRef) {
        const dsn = appEnv[iamSourceConfig.dsnRef]?.trim();
        if (!dsn) {
          throw new Error(
            `project.json 声明 iam.source=db、iam.dsnRef=${iamSourceConfig.dsnRef}，但环境变量 ${iamSourceConfig.dsnRef} 未设置/为空——` +
              "DSN 只写引用名，值从环境注入（project.json 进 git 不带密钥）",
          );
        }
        stateDb = await openRawDb({ dsn });
        iamStateDbOwned = true;
        label = `db:${iamSourceConfig.dsnRef}`;
      } else {
        label = `db:${path.relative(options.projectDir, path.join(options.projectDir, ".modu", ".data", "system"))}`;
      }
      iamStateDb = stateDb;
      // 首启：表不存在且 iam.json 存在 → 导入种子（rev=1）；表存在但为空一律不自动导入（§8.5）
      const prepared = await prepareIamDbState({ projectDir: options.projectDir, db: stateDb, log: iamLog });
      if (prepared.created && !prepared.seeded) {
        console.log(
          `[modu-server] IAM 数据源=db：授权库已就绪但未引导（首次引导走 modu admin iam set / modu admin iam migrate --into db）`,
        );
      }
      if (!prepared.seeded && existsSync(path.join(options.projectDir, ".modu", "iam.json"))) {
        iamLog("⚠ .modu/iam.json 存在但 project.json 声明 iam.source=db：运行期不读这个文件（避免误改产生假象）");
      }
      iamLoader = await createIamDbLoader(stateDb, {
        source: label,
        pollMs: iamSourceConfig.pollMs,
        log: iamLog,
      });
      iamStoragePort = dbIamStorage({
        projectDir: options.projectDir,
        db: stateDb,
        source: label,
        invalidate: () => iamLoader.invalidate!(),
      });
      console.log(
        `[modu-server] IAM 数据源：${label}（快照轮询 ${iamSourceConfig.pollMs}ms；` +
          "跨进程 CLI 写库的生效窗口 = 轮询间隔，同进程端点写入即时生效）",
      );
    } else {
      iamLoader = createIamFileLoader(options.projectDir, iamLog);
      iamStoragePort = fileIamStorage(options.projectDir ?? "");
    }
    const modelIds = new Set(models.map((model) => model.id));
    const report = await validateLogic(bundle, { models: modelIds, functions });
    if (report.errors.length > 0) {
      // 校验失败的逻辑拒收（铁律 4：校验 → diff → 应用；服务端不执行非法 spec）
      throw new Error(
        `业务逻辑校验失败（${report.errors.length} 处）：\n` +
          report.errors.map((issue) => `  - [${issue.code}] ${issue.message}`).join("\n"),
      );
    }
    // 铁律 7 / enterprise-hardening.md §1：功能权限在服务端判定（IAM 策略数据 =
    // 前端 casbin 的同一数据源；认证落地后仅 actor 解析换 token，判定函数不变）
    // 授权器复用同一个 iam 加载器（v2.11 ②：不许出现两份 iam 读取实现）
    const authorizer = await createAuthorizer(options.projectDir, iamLoader);
    /** 模型 id → 业务表名（batch.model 用） */
    const tableById = new Map(models.map((model) => [model.id, model.table ?? model.id]));
    /** 把 "@latest" 解析成该表该列的最大值（按数据日重跑用） */
    // batch 读取器：实现在模块级 createSqlBatchReader（C8 conformance 直接对拍它）
    const batchReader = projectSql ? createSqlBatchReader(projectSql, tableById) : async (): Promise<Array<Record<string, unknown>>> => {
      throw new Error("batch 需要项目库（项目未声明 models）");
    };
    /**
     * 上一份历史读取器（batch.prev → `$prev`）。
     *
     * 语义：**按每个 matchBy 键各自找最近一条**——`where date < before` 之后用
     * `row_number() partition by matchBy order by date desc` 取 rn=1。一次查询拿回全部键
     * （命令端只调一次，防 N+1），并且「某个标的在上一数据号缺行」时继续往前找它自己的
     * 上一份历史，而不是给空——与纪律里「上一份有效状态」的原意一致。
     *
     * 没有历史（第一天）→ `[]`，不是错误：规则端按 `x in prev == false` 得 UNKNOWN/否，
     * 这正是「首次运行只建立基线」的诚实结果。
     */
    const batchPrevReader = async (query: {
      model: string;
      matchBy: string;
      dateColumn: string;
      before: unknown;
      limit?: number;
    }): Promise<Array<Record<string, unknown>>> => {
      const table = tableById.get(query.model);
      if (!table) throw new Error(`batch.prev.model 未在 models.json 声明：${query.model}`);
      if (!projectSql) throw new Error("batch.prev 需要项目库（项目未声明 models）");
      // 列名来自配置，直接拼进 SQL 前先限定为安全标识符（与 assertModelIdentifiers 同一口径）
      for (const identifier of [query.matchBy, query.dateColumn]) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
          throw new Error(`batch.prev 列名不安全：${identifier}`);
        }
      }
      const limit = Math.min(Math.max(query.limit ?? 5000, 1), 20000);
      const result = await projectSql.query<Record<string, unknown>>(
        `select * from (
           select *, row_number() over (partition by "${query.matchBy}" order by "${query.dateColumn}" desc) as "__modu_rn"
           from modu_app."${table}" where "${query.dateColumn}" < $1
         ) t where t."__modu_rn" = 1 limit ${limit}`,
        [query.before],
      );
      // 窗口序号是实现细节，不能漏进规则端可见的 `$prev` 对象
      return result.rows.map((row) => {
        const rest = { ...row };
        delete rest["__modu_rn"];
        return rest;
      });
    };
    /** batch.reset 的 "$latest" 也要在写事务前解析 */
    const makeUow = (): PgliteUnitOfWork => {
      // DSN 模式不传 projectDb：业务表/骨架表/outbox 合并在骨架库自己的单事务里
      //（同库同池，无需两段式）；PGlite 双实例模式保留 commitSplit，行为不变。
      const uow = new PgliteUnitOfWork(db, store, tables, dsn ? undefined : projectSql);
      if (projectSql) {
        // batch.reset 的 deleteWhere 也吃 @latest（先于删除解析成该列当前最大值）
        const resolveLatest = async (table: string, column: string): Promise<unknown> => {
          const result = await projectSql.query<{ value: unknown }>(
            `select max("${column}") as value from modu_app."${table}"`,
          );
          return result.rows[0]?.value ?? null;
        };
        const original = uow.deleteWhere.bind(uow);
        uow.deleteWhere = async (resource: string, filter: Record<string, unknown>): Promise<void> => {
          const resolved: Record<string, unknown> = { ...filter };
          const rawTable = resource.startsWith("modu_app.") ? resource.slice("modu_app.".length) : resource;
          const table = tableById.get(rawTable) ?? rawTable;
          for (const [column, value] of Object.entries(resolved)) {
            if (value === "@latest") resolved[column] = await resolveLatest(table, column);
          }
          return original(resource, resolved);
        };
      }
      return uow;
    };
    // N6b：原生工作流的集成执行器（与命令 ctx.call 同一 HTTP runner/凭据后端）
    const workflowIntegrationRunner = createHttpRunner(appEnv, peers.outbound);
    const executor = createCommandExecutor({
      commands: bundle.commands as CommandSpec[],
      rules: bundle.rules as RuleSpec[],
      integrations: bundle.integrations as IntegrationSpec[],
      machines: bundle.machines as StateMachineSpec[],
      store,
      ...(plugins ? { plugins } : {}),
      // afterCommit 插槽的受控项目库（M7）：post 且有项目库才注入护栏句柄（modu_app.*
      // 白名单/单语句/其它 schema 拒绝）；事务内插槽拿 undefined（fail-closed，
      // 插件写库不参与命令事务）。无项目库宿主（纯命令服务）恒 undefined。
      pluginDb: (phase) => (phase === "post" && projectSql ? createPluginDbHandle(projectSql) : undefined),
      uowFactory: makeUow,
      batchReader,
      batchPrevReader,
      functions,
      // 命令幂等台账（L154 引擎发现 #6）：内存查不到回源骨架库 modu_idempotency，
      // 命中按重放返回首次结果——配置热重建 / 重启后同 ticket 不再重复执行业务。
      idempotencyStore: {
        get: async (key) => (await store.getIdempotency(key)) as never,
        set: async (key, result) => {
          await store.setIdempotency(key, result as unknown as Record<string, unknown>, result.runId);
        },
      },
      integrationRunner: workflowIntegrationRunner,

      // 打印渲染（print-templates.md A 类）：模板在项目里，PDF 由外部服务出，产物落附件
      ...(options.projectDir ? { print: createPrintRunner({ projectDir: options.projectDir, db }) } : {}),
      /*
       * 服务身份（应用间调用）已由路由层按 `.modu/apps.json` 的 allowCommands 逐条授权，
       * 这里不再走 IAM（service:<peer> 不是 IAM 用户）。前缀只由 cmdPost 在令牌命中时写入，
       * 用户 JWT 的 sub 不参与该判定。
       */
      checkPermission: (command, _input, actor) => {
        const who = typeof actor === "string" ? actor : "";
        if (who.startsWith("service:")) return true; // 服务身份已由路由层按 allowCommands 逐条授权
        /*
         * 命令权限缺省拒绝（AGENTS.md 铁律 2 v2.11 ④）：未声明 permission 的命令**拒绝执行**，
         * 显式 `permission: null` 才豁免为「任何 actor 可执行」——漏配权限码不再等于公开写端点
         * （服务端命令管道是唯一写控制器，这条豁免必须显式声明，不能靠"忘了配"）。
         */
        if (command.permission === undefined) {
          // 专用错误码（AGENTS.md v2.11 ④）：与「有权限码但不够」区分开——
          // 前者是配置漏配（要补 permission 或显式 null），后者是授权不足（要找管理员）。
          return { code: "COMMAND_PERMISSION_REQUIRED", message: `命令 ${command.id} 未声明 permission（缺省拒绝）：补权限码或显式写 permission: null 声明为公开命令` };
        }
        if (command.permission === null) return true; // 显式豁免：公开命令（任何 actor 可执行）
        return authorizer.allow(command.permission, who);
      },
      audit: async (entry) => {
        await store.writeAudit(entry);
        await store.writeCallLogs(entry.runId, entry.calls);
      },
    });
    // TTL 可配（v2.11 ③）：缺省 8h，`MODU_JWT_TTL_SECONDS` 覆盖（由 refresh 滑动续期）
    // RS256（M1/L16，workflow-binding.md §10.1-A）：密钥只从 `*_FILE` 注入（值不进 env/配置/日志——
    // 与凭据纪律同源）。成对提供即切 RS256 + JWKS 端点（modu 以 IdP 身份给外部工作流引擎供身份）；
    // 缺省仍 HS256，二进制部署零迁移。半套配置在 createJwtAuth 内直接抛错（fail fast）。
    const readKeyFile = (ref: string, envName: string): string | undefined => {
      const file = appEnv[envName]?.trim();
      if (!file) return undefined;
      try {
        const pem = readFileSync(file, "utf8").trim();
        if (!pem) throw new Error("文件内容为空");
        return pem;
      } catch (error) {
        throw new Error(`${envName} 指向的文件读不出来（${ref}）：${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const jwt = createJwtAuth({
      secret: options.jwtSecret ?? appEnv.MODU_JWT_SECRET,
      ttlSeconds: positiveInt(appEnv.MODU_JWT_TTL_SECONDS) ?? undefined,
      oidcIssuer: appEnv.MODU_OIDC_ISSUER,
      privateKeyPem: readKeyFile("RS256 私钥", "MODU_JWT_PRIVATE_KEY_FILE"),
      publicKeyPem: readKeyFile("RS256 公钥", "MODU_JWT_PUBLIC_KEY_FILE"),
      keyId: appEnv.MODU_JWT_KEY_ID?.trim() || undefined,
      issuer: appEnv.MODU_JWT_ISSUER?.trim() || undefined,
    });
    if (jwt.algorithm === "RS256") {
      console.log(
        `[modu-server] JWT 签发 = RS256（iss=${jwt.jwtIssuer ?? "<未配 MODU_JWT_ISSUER>"}），JWKS 端点 /.well-known/jwks.json 已启用`,
      );
    }
    // 外部 kind 表（contribution-face.md S2）：已启用清单的 contributes → 本应用的 kind→端点表。
    // fail-closed：清单结构问题或跨清单重复 kind 直接拒绝启动（与插件装载同一口径）。
    const externalKindTable = extensionHost.contributions(options.projectDir ?? "");
    if (externalKindTable.problems.length > 0) {
      throw new Error(`外部 kind 装载失败（contributes）：\n- ${externalKindTable.problems.join("\n- ")}`);
    }
    const credentials = new AuthCredentialStore(db);
    const proxy = new DataProxy({
      projectDir: options.projectDir,
      authorizer,
      store,
      tenantId: appEnv.MODU_TENANT_ID,
      env: appEnv,
      // pglite kind 数据源直查项目库：页面读的就是命令写的同一批表
      projectDb: projectDbHandle,
      // IAM 只读目录（modu_iam.user / modu_iam.org）：页面 Picker 与命令解析审批人共用
      iam: iamLoader,
      // 模型 computed 列与命令规则共用同一份 MBEL 函数集
      mbelFunctions: functions,
      // 外部 kind 表（contributes 登记）：kind → 端点（数据源 baseUrl 兜底 + 只读上游判定）
      externalKinds: externalKindTable.kinds,
    });
    const schedules = loadSchedules(options.projectDir);
    if (options.projectDir) {
      const recurrenceFile = path.join(options.projectDir, ".modu", "recurrences.json");
      if (existsSync(recurrenceFile)) {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(recurrenceFile, "utf8"));
        } catch (error) {
          throw new Error(`recurrences.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
        const parsed = parseRecurrenceFile(raw, new Set((bundle.commands as Array<{ id?: string }>).map((item) => item.id ?? "")));
        if (parsed.errors.length > 0) throw new Error(`recurrences.json 校验失败：\n- ${parsed.errors.join("\n- ")}`);
        for (const recurrence of parsed.recurrences) {
          if (recurrence.enabled === false) continue;
          schedules.push({
            id: `recurrence.${recurrence.id}`,
            ...(recurrence.cron ? { cron: recurrence.cron } : {}),
            ...(recurrence.everyMinutes ? { everyMinutes: recurrence.everyMinutes } : {}),
            ...(recurrence.timeZone ? { timeZone: recurrence.timeZone } : {}),
            command: recurrence.command,
            input: recurrence.input,
            actor: recurrence.actor ?? "system",
            ...(recurrence.catchUp !== undefined ? { catchUp: recurrence.catchUp } : {}),
            ...(recurrence.catchUpMax !== undefined ? { catchUpMax: recurrence.catchUpMax } : {}),
          });
        }
      }
    }
    /*
     * 项目业务时区是**排期的默认时区**：条目自己写了 `timeZone` 就用它（单条排期可以有
     * 自己的时区），没写才继承 project.json——否则「全局业务时区」只对页面上点按钮生效，
     * 定时任务照旧按容器时区跑，00:00 那批发号仍然错日。
     */
    const effectiveSchedules = businessTimeZone === undefined
      ? schedules
      : schedules.map((entry) => (entry.timeZone ? entry : { ...entry, timeZone: businessTimeZone }));
    const scheduler = new Scheduler(effectiveSchedules, async (entry) => {
      const state = iamLoader.current().state;
      await executor.invoke(entry.command, expandRecurrenceInput(entry.input, {
        today: (entry.timeZone ? formatDateValue({ from: Date.now(), tz: entry.timeZone }) : formatDateValue({ from: Date.now() })) ?? "",
        iso: new Date().toISOString(),
      }), {
        actor: entry.actor,
        // 定时任务的「操作者」是配置里写死的账号，组织同样只从 IAM 读（$org 才有真值）
        orgId: primaryOrgOf(state, entry.actor),
        source: "timer",
        // 每次现读统一加载器：改完 iam.json，下一次调度就按新授权解析参数档位
        params: (await params.resolve(entry.actor, state)).values,
        // `$today` 按**该条调度自己的时区**取，而不是服务器本地时区：
        // 跨时区部署时「今天」是排期口径，不是机器口径。
        ...(entry.timeZone
          ? { today: formatDateValue({ from: Date.now(), tz: entry.timeZone }) }
          : {}),
      });
    }, {
      /*
       * 外部告警（P1）：调度在后台失败时没人看 stdout，日志是「查得到」，
       * webhook 才是「主动告诉你」。未配 `MODU_ALERT_WEBHOOK` 时行为不变（只打日志）。
       */
      alertWebhook: appEnv.MODU_ALERT_WEBHOOK,
      /*
       * 补跑基准（P1）：进程重启后才知道「停机期间错过了什么」。
       * 由运维在启动脚本里写「上次停机时刻」，或用外部编排器注入；
       * 都没有 → 不补跑（宁可不补，也不猜一个时间）。
       */
      lastDownAt: parseDownAt(appEnv.MODU_SCHEDULE_LAST_DOWN_AT),
    });
    /*
     * outbox 投递器（server-runtime.md §6 / SEMANTICS §5.7）：命令产生的事件写在
     * modu_outbox（与业务写同一事务），**必须有东西去投递**——没有它，事件永远停在表里。
     *
     * 消费者有两条，优先级从显式到兜底：
     *   ① 集成定义里声明了 `events: [...]` 的 effect:"write" 集成（项目自己订阅，投 endpoint）；
     *   ② `MODU_OUTBOX_WEBHOOK` 环境变量（运维级全局消费者，POST 该 URL 的 JSON）。
     * 一条都没有的事件标 `delivery_status='skipped_no_consumer'` 并记日志——
     * 「没有消费者」是配置事实，**不是投递失败**：不进 attempts、不进死信。
     *
     * 构造放在调度锁之前：下面的启动判定要用 `schedulerLeaderHandle.leader`，
     * 失锁回调也要能停掉它（先有对象才谈得上停）。
     */
    const outboxIntervalMs = resolveOutboxIntervalMs(options, appEnv);
    const outboxWorker = new OutboxWorker({
      db,
      integrations: bundle.integrations as IntegrationSpec[],
      webhookUrl: appEnv.MODU_OUTBOX_WEBHOOK,
      intervalMs: outboxIntervalMs ?? 30_000,
      maxAttempts: positiveInt(appEnv.MODU_OUTBOX_MAX_ATTEMPTS) ?? 8,
      /*
       * 出向凭据（M2②/L17）：集成声明了 `auth`（bearer/apiKey/hmac）时，投递前按 SecretStore
       * 解析引用值并带头（出站是异步路径，env/file/http 三后端都适用——与 ctx.call 出站同源）。
       * 解析失败 = 该次投递失败（attempts 照常累计，下一轮重试），不是崩溃。
       */
      secrets: createSecretStore(appEnv),
      /*
       * 认领方言（v2.11 ④）：DSN 模式是真 PG（多实例共库）→ `for update skip locked`
       * 认领，库层面拦住双投；PGlite 开发态单实例 → 保持原有整表扫描语义。
       */
      dialect: dsn ? "postgres" : "pglite",
      /*
       * 死信告警（P0 收口）：事件重试到上限 = 上游持续不可用、事件已放弃投递，
       * 必须有人去对账。与 Scheduler 共用 `MODU_ALERT_WEBHOOK`（运维只配一个地方）；
       * 推送失败不影响投递与死信标记。
       */
      alertWebhook: appEnv.MODU_ALERT_WEBHOOK,
      log: (message) => console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} ${message}`),
    });

    /*
     * 对账 worker（M2③/L17，workflow-binding.md §10.1-C）：webhook 只是叫醒铃，
     * 权威状态靠轮询收敛。条目来自 .modu/reconcile.json；落点必须是 models.json 真表
     * （列白名单二次收敛在 worker 内再做一遍）。配置校验失败**不拦启动**（与 hooks 同口径）：
     * 坏条目记 warn + 进 /health 的 reconcile.status 可见，好条目照常跑。
     */
    const reconcileLoaded = loadReconcile(options.projectDir);
    if (reconcileLoaded.errors.length > 0) {
      console.warn(`[modu-server]${options.appId ? ` ${options.appId}` : ""} reconcile.json 校验失败（坏条目不生效）：\n  ${reconcileLoaded.errors.join("\n  ")}`);
    }
    const reconcileWorker = new ReconcileWorker({
      db: projectSql,
      entries: reconcileLoaded.entries,
      integrations: bundle.integrations as IntegrationSpec[],
      declaredTables: tables ?? new Map(),
      secrets: createSecretStore(appEnv),
      log: (message) => console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} ${message}`),
    });
    if (reconcileLoaded.entries.length > 0 && !projectSql) {
      console.warn(`[modu-server]${options.appId ? ` ${options.appId}` : ""} reconcile.json 有 ${reconcileLoaded.entries.length} 条但项目库未打开（无模型），对账不可用`);
    }

    /*
     * 调度单活（多实例运行件 P0，server-runtime.md §11）：同一项目目录被两个 serve
     * 拉起时，只有拿到文件锁的实例可以启动调度——否则调度**双跑**（重复写库、重复付费探测），
     * 而进程内的单飞标记（Scheduler.running）互相看不见，拦不住。
     *
     * 锁路径：`MODU_SCHEDULER_LOCK=off` 不加锁（显式声明单实例）；未设置 → `<项目>/.modu/scheduler.lock`；
     * 其他值当路径。失败/拿不到锁**不拦启动**：本实例照常服务 HTTP，只是不跑调度。
     *
     * **outbox 跟随同一把锁**（v2.11 ④「单活」）：投递器不是「只读扫描」，它会真发 HTTP、
     * 会写 dispatched——两个实例同时投递就是双份外部副作用（重复通知、重复扣费）。
     * 所以只要启用了单活锁（`MODU_SCHEDULER_LOCK` ≠ `off`），只有 leader 实例起投递器，
     * 失锁时随调度一起停；`off`（显式声明单实例）时照常无条件起，行为与改造前一致。
     * DSN 模式下另有 `for update skip locked` 兜底（两层防线：锁拦住「不该扫」，
     * 认领拦住「同时扫到」）。
     */
    const schedulerLeaderHandle = await startSchedulerWithLock(scheduler, {
      lockPath: resolveSchedulerLockPath(options.projectDir, appEnv.MODU_SCHEDULER_LOCK),
      ttlMs: resolveLockTtlMs(appEnv),
      log: (message) => console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} ${message}`),
      // 失锁 = 本实例不再是唯一跑后台件的实例：调度停了，投递器/对账也必须停（否则双投/双轮询）
      onLost: () => {
        outboxWorker.stop();
        reconcileWorker.stop();
      },
    });
    if (outboxIntervalMs === null) {
      console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} outbox 投递器未启动（事件只落表不投递）`);
    } else if (!schedulerLeaderHandle.leader) {
      console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} 非 leader：outbox 投递器不启动（跟随调度单活锁，避免双投）`);
    } else {
      // 先把「此前无消费者」的事件重新排队，再开定时器：接线失败只告警，绝不拦住服务启动
      await outboxWorker.rearmSkipped().catch((error: unknown) => {
        console.warn(`[modu-server] outbox 重新排队失败（不影响启动）：${error instanceof Error ? error.message : String(error)}`);
      });
      outboxWorker.start();
    }
    // 对账 worker 同门（跟随调度单活锁）：只有 leader 轮询引擎；无条目时零开销不起定时器
    if (reconcileLoaded.entries.length > 0 && projectSql) {
      if (!schedulerLeaderHandle.leader) {
        console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} 非 leader：对账 worker 不启动（跟随调度单活锁）`);
      } else {
        reconcileWorker.start();
        console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} 对账 worker 已启动（${reconcileLoaded.entries.length} 条目）`);
      }
    }
    void sources;
    let automations: AutomationSpec[] = [];
    let notificationTemplates: Array<{ id: string; title: string; body?: string; link?: string }> = [];
    let approvals: ApprovalDef[] = [];
    let delegations: DelegationSpec[] = [];
    let loadedMetrics: MetricSpec[] = [];
    let loadedCharts: ChartSpec[] = [];
    if (options.projectDir) {
      const delegationFile = path.join(options.projectDir, ".modu", "delegations.json");
      if (existsSync(delegationFile)) {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(delegationFile, "utf8"));
        } catch (error) {
          throw new Error(`delegations.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
        const parsed = parseDelegationFile(raw);
        if (parsed.errors.length > 0) throw new Error(`delegations.json 校验失败：\n- ${parsed.errors.join("\n- ")}`);
        delegations = parsed.delegations;
      }
      const approvalFile = path.join(options.projectDir, ".modu", "approvals.json");
      if (existsSync(approvalFile)) {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(approvalFile, "utf8"));
        } catch (error) {
          throw new Error(`approvals.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
        const parsed = parseApprovalFile(raw, new Set(executor.commands()));
        if (parsed.errors.length > 0) throw new Error(`approvals.json 校验失败：\n- ${parsed.errors.join("\n- ")}`);
        approvals = parsed.approvals;
      }
      // 分析执行器（B3 / analytics.md）：metrics/charts 同口径 fail-closed 装载
      const metricsFile = path.join(options.projectDir, ".modu", "metrics.json");
      if (existsSync(metricsFile)) {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(metricsFile, "utf8"));
        } catch (error) {
          throw new Error(`metrics.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
        const parsed = parseMetricsFile(raw);
        if (parsed.errors.length > 0) throw new Error(`metrics.json 校验失败：\n- ${parsed.errors.join("\n- ")}`);
        loadedMetrics = parsed.metrics;
      }
      const chartsFile = path.join(options.projectDir, ".modu", "charts.json");
      if (existsSync(chartsFile)) {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(chartsFile, "utf8"));
        } catch (error) {
          throw new Error(`charts.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
        const parsed = parseChartsFile(raw, loadedMetrics);
        if (parsed.errors.length > 0) throw new Error(`charts.json 校验失败：\n- ${parsed.errors.join("\n- ")}`);
        loadedCharts = parsed.charts;
      }
    }
    if (options.projectDir) {
      const templateFile = path.join(options.projectDir, ".modu", "notification-templates.json");
      if (existsSync(templateFile)) {
        try {
          const parsed = JSON.parse(readFileSync(templateFile, "utf8")) as unknown;
          const list = Array.isArray(parsed) ? parsed : [];
          notificationTemplates = list.filter((item): item is { id: string; title: string; body?: string; link?: string } => {
            if (!item || typeof item !== "object") return false;
            const record = item as Record<string, unknown>;
            return typeof record.id === "string" && record.id !== "" && typeof record.title === "string" && record.title !== "";
          });
        } catch (error) {
          throw new Error(`notification-templates.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (options.projectDir) {
      const file = path.join(options.projectDir, ".modu", "automations.json");
      if (existsSync(file)) {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(file, "utf8"));
        } catch (error) {
          throw new Error(`automations.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
        const parsed = parseAutomationFile(raw, new Set(executor.commands()));
        if (parsed.errors.length > 0) throw new Error(`automations.json 校验失败：\n- ${parsed.errors.join("\n- ")}`);
        automations = parsed.automations;
      }
    }
    if (options.projectDir) {
      const lockFile = path.join(options.projectDir, ".modu", "packs.lock.json");
      if (existsSync(lockFile)) {
        let lock: { packs?: Record<string, { kind?: string; bindings?: unknown }> } = {};
        try {
          lock = JSON.parse(readFileSync(lockFile, "utf8")) as typeof lock;
        } catch (error) {
          throw new Error(`packs.lock.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
        }
        for (const [packId, entry] of Object.entries(lock.packs ?? {})) {
          if (entry?.kind !== "binding") continue;
          const bindingErrors = validateBindingDeclarations(entry.bindings);
          if (bindingErrors.length > 0) {
            throw new Error(`PACK_BINDING_NOT_BUILT：已安装 binding pack ${packId} 与当前二进制不匹配：${bindingErrors.join("；")}`);
          }
        }
      }
    }
    const service = new CommandService(
      db,
      store,
      executor,
      bundle,
      authorizer,
      jwt,
      credentials,
      params,
      proxy,
      scheduler,
      effectiveSchedules,
      outboxWorker,
      reconcileWorker,
      iamLoader,
      iamStoragePort,
      iamStateDb,
      iamStateDbOwned,
      report.errors,
      peers,
      projectDbHandle,
      schedulerLeaderHandle,
    );
    service.plugins = loadedPlugins;
    service.pluginMode = pluginMode;
    service.automations = automations;
    service.notificationTemplates = notificationTemplates;
    service.approvals = approvals;
    service.metrics = loadedMetrics;
    service.charts = loadedCharts;
    service.flowEngine = externalKindTable.flowEngine ?? null;
    service.workflowDesigners = externalKindTable.designers ?? [];
    service.extensionHostId = extensionHost.id;
    service.projectDir = options.projectDir;
    service.businessTimeZone = businessTimeZone;
    service.roleCodesFor = (actor: string) => {
      const state = iamLoader.current().state;
      if (!state) return [];
      const user = state.users.find((item) => item.id === actor || item.username === actor);
      if (!user) return [];
      const roleIds = new Set(state.userRoles.filter((item) => item.userId === user.id).map((item) => item.roleId));
      const disabled = new Set(state.roles.filter((role) => (role as { status?: string }).status === "disabled").map((role) => role.id));
      return state.roles.filter((role) => roleIds.has(role.id) && !disabled.has(role.id)).map((role) => role.code);
    };
    service.wfIntegrationRunner = workflowIntegrationRunner as never;
    // 单活：定时器/触发 worker 跟随平台调度 leader（与 outbox/对账同门，多实例部署不重复处理）
    if (process.env.MODU_WORKFLOW_NATIVE === "1" && options.projectDir && schedulerLeaderHandle?.leader) {
      service.wfTimerWorker = setInterval(() => {
        void service.wfRunScheduleTriggers().catch(() => undefined);
        void service.wfRunTimers().catch((error: unknown) => {
          console.log(`[modu-server] 原生工作流定时器轮询失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }, Number(process.env.MODU_WORKFLOW_TIMER_INTERVAL_MS) || 30_000);
      (service.wfTimerWorker as { unref?: () => void }).unref?.();
    }
    proxy.setWriteObserver((events) => service.runRecordAutomations(events));
    service.delegations = delegations;
    outboxWorker.setLocalHandler(async (event) => {
      if (event.name !== "approval.callback") return { handled: false };
      const payload = (event.payload ?? {}) as { command?: unknown; actor?: unknown; input?: unknown };
      if (typeof payload.command !== "string" || payload.command === "") {
        return { handled: true, ok: false, error: "approval.callback 缺少 command" };
      }
      const result = await service.invoke(payload.command, (payload.input ?? {}) as Record<string, unknown>, {
        actor: typeof payload.actor === "string" ? payload.actor : "approval",
        source: "approval-callback",
      });
      return { handled: true, ok: result.ok, error: result.ok ? undefined : result.error?.message ?? "审批回调命令失败" };
    });
    /*
     * M3.1 回调省一跳（workflow-internalization.md M3.1 / 拍板记录 #2）：同机部署时直连引擎库
     * 轮询 `workflow_outbox`，进程内走 hook 管线（同一映射 / dedupeBy+upsert 幂等 / 审计），
     * engine→modu 的 HTTP 一跳省掉；引擎自带 HTTP 回调降级为回退路径，双跑并行比对
     * （skip locked 不重复认领 + hook dedupe 恰好一次落库）。缺省不启（跨机 M2 形态不受影响）。
     */
    const wfDsn = appEnv.MODU_WF_OUTBOX_DSN ?? process.env.MODU_WF_OUTBOX_DSN;
    const wfHookId = appEnv.MODU_WF_OUTBOX_HOOK_ID ?? process.env.MODU_WF_OUTBOX_HOOK_ID;
    if (wfDsn && wfHookId && options.projectDir) {
      service.wfOutboxBridge = new WfOutboxBridge({
        dsn: wfDsn,
        hookId: wfHookId,
        deliver: (event) => deliverEngineEvent(service, options.projectDir!, wfHookId, event),
        log: (message) => console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} ${message}`),
        intervalMs: positiveInt(process.env.MODU_WF_OUTBOX_INTERVAL_MS) ?? 2_000,
      });
      service.wfOutboxBridge.start();
      console.log(`[modu-server]${options.appId ? ` ${options.appId}` : ""} [wf-outbox] 桥已启动（引擎库 DSN 已配；hook: ${wfHookId}）`);
    }
    if (schedulerLeaderHandle.leader && approvals.some((approval) => approval.steps.some((step) => step.timeoutHours))) {
      service.approvalSlaTimer = setInterval(() => {
        void service.runApprovalSla().catch((error: unknown) => {
          console.warn(`[modu-server] 审批 SLA 扫描失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }, 60_000);
      (service.approvalSlaTimer as { unref?: () => void }).unref?.();
    }
    return service;
  }

  /** 站内通知（P3 v1）：所有通知统一落 modu_notification，按 actor 隔离。 */
  async notify(input: { actor: string; title: string; body?: string; link?: string; kind?: string }): Promise<{ id: string; createdAt: string; skipped?: boolean; attempts?: number }> {
    /*
     * 站内投递重试：落库是唯一投递动作，失败通常是瞬时（PGlite busy/WAL）。
     * 三次短退避后仍失败就抛出——不假装发出去；DB 都写不进去时也没有第二个
     * 持久队列可落（那会变成「通知队列也丢了」的更隐蔽故障）。
     */
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const created = await this.store.createNotification(input);
        return { ...created, attempts: attempt };
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 25));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** 自动化通知：template 优先，vars 支持 `$input.x` / `$event.x` 浅解析；缺省回退 title/body/link */
  private async notifyFromAutomation(
    automation: AutomationSpec,
    scope: Record<string, unknown>,
    fallbackActor: string,
  ): Promise<void> {
    const spec = automation.notify;
    if (!spec) return;
    const template = spec.template ? this.notificationTemplates.find((item) => item.id === spec.template) : undefined;
    const pick = (ref: string | undefined, context: Record<string, unknown>): string | undefined => {
      if (ref === undefined) return undefined;
      if (!ref.startsWith("$")) return ref;
      const segments = ref.slice(1).split(".").filter(Boolean);
      let current: unknown = context;
      for (const segment of segments) {
        if (current === null || typeof current !== "object") return undefined;
        current = (current as Record<string, unknown>)[segment];
      }
      return current === undefined || current === null ? "" : String(current);
    };
    const resolvedVars = Object.fromEntries(Object.entries(spec.vars ?? {}).map(([key, value]) => [key, pick(value, scope) ?? ""]));
    const context = { ...scope, vars: resolvedVars };
    const render = (text: string | undefined): string | undefined => {
      if (text === undefined) return undefined;
      return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match, key: string) => pick(`$${key}`, context) ?? "");
    };
    const title = render((template?.title ?? spec.title) as string);
    if (!title) return; // 校验已保证 title/template 至少一个；模板缺失时不发半条
    await this.notify({
      actor: spec.to ?? automation.actor ?? fallbackActor,
      title,
      ...(render(template?.body ?? spec.body) !== undefined ? { body: render(template?.body ?? spec.body) } : {}),
      ...(render(template?.link ?? spec.link) !== undefined ? { link: render(template?.link ?? spec.link) } : {}),
      kind: spec.kind ?? spec.template ?? automation.id,
    });
  }

  private approvalSteps(instance: Record<string, unknown>): ApprovalStepState[] {
    const raw = instance.steps;
    if (Array.isArray(raw)) return raw as ApprovalStepState[];
    if (typeof raw === "string") {
      try { return JSON.parse(raw) as ApprovalStepState[]; } catch { return []; }
    }
    return [];
  }

  private resolveApprovers(step: { approver?: string; role?: string; orgId?: string; approvers?: string[] }): string[] {
    if (step.approvers && step.approvers.length > 0) return [...new Set(step.approvers)];
    if (step.approver) return [step.approver];
    const state = this.iamState;
    if (!state) return [];
    let candidates = state.users.filter((user) => user.status === "active");
    if (step.role) {
      const role = state.roles.find((item) => item.code === step.role || item.id === step.role);
      if (!role) return [];
      const userIds = new Set(state.userRoles.filter((item) => item.roleId === role.id).map((item) => item.userId));
      candidates = candidates.filter((user) => userIds.has(user.id));
    }
    if (step.orgId) {
      const target = state.orgs.find((item) => item.id === step.orgId || item.code === step.orgId);
      if (!target) return [];
      candidates = candidates.filter((user) => {
        if (!user.orgId) return false;
        const org = state.orgs.find((item) => item.id === user.orgId);
        return Boolean(org && (org.id === target.id || org.path.startsWith(target.path)));
      });
    }
    return [...new Set(candidates.map((user) => user.id))];
  }

  /**
   * F2-5 宿主端口用的公开投影：角色/组织解析、MBEL 条件、代理查询。
   * 借同一个私有实现，不复制规则（宿主的引擎只做状态机）。
   */
  /** F2-5 宿主端口用：审批回调（入 outbox 后立即 tick，与 base 的 onApprove/onReject 同路径）。 */
  async runApprovalCallback(
    commandId: string,
    entry: { instanceId: string; definitionId: string; title?: string; resourceId?: string; payload?: unknown; createdBy: string; event: "approve" | "reject"; comment?: string; voter: string; at: string },
  ): Promise<void> {
    const row = {
      id: entry.instanceId,
      approval_id: entry.definitionId,
      title: entry.title,
      resource_id: entry.resourceId,
      payload: entry.payload,
      created_by: entry.createdBy,
    };
    await this.enqueueApprovalCallback(commandId, entry.createdBy, row, entry.event, entry.comment, entry.voter, entry.at);
    await this.outbox.tick().catch((error: unknown) => {
      console.warn(`[modu-server] 审批回调立即投递失败（留待重试）：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** F2-5 宿主端口用：审批通知（借 base 的 notify，行为与 base 引擎一致）。 */
  async notifyApproval(entry: { actor: string; title: string; body?: string; link?: string }): Promise<void> {
    await this.notify(entry);
  }

  /** F2-5 宿主端口用：审批审计（借 base 的 auditApproval，动作名映射到 approval.*）。 */
  async recordApprovalAudit(entry: { appId: string; instanceId: string; action: string; actor: string; at: string; detail?: Record<string, unknown> }): Promise<void> {
    await this.auditApproval(`approval.${entry.action}`, entry.actor, "ok", { instanceId: entry.instanceId, ...(entry.detail ?? {}) });
  }

  approvalAudience(step: { approver?: string; role?: string; orgId?: string; approvers?: string[] }): string[] {
    return this.resolveApprovers(step);
  }

  approvalCondition(expression: string, env: { payload?: unknown; resource?: unknown }): boolean {
    return evalMbelSync(expression, env, this.automationFunctions()) === true;
  }

  approvalDelegation(actor: string): ReturnType<typeof activeDelegationFor> {
    return activeDelegationFor(this.delegations, actor);
  }

  approvalDelegations(actor: string): Array<{ from: string; to: string; startAt?: string; endAt?: string }> {
    return this.delegations.filter((item) => item.from === actor || item.to === actor);
  }

  private armApprovalDeadline(step: ApprovalStepState): void {
    if (step.timeoutHours !== undefined && step.timeoutHours > 0) {
      step.deadlineAt = new Date(Date.now() + step.timeoutHours * 3_600_000).toISOString();
    }
  }

  async submitApproval(actor: string, approvalId: string, resourceId: string, payload?: Record<string, unknown>): Promise<{ ok: boolean; id?: string; error?: { code: string; message: string } }> {
    const def = this.approvals.find((item) => item.id === approvalId);
    if (!def) return { ok: false, error: { code: "APPROVAL_NOT_FOUND", message: `审批定义不存在：${approvalId}` } };
    if (def.submitPermission && !(await this.authorizer.allow(def.submitPermission, actor))) {
      return { ok: false, error: { code: "APPROVAL_FORBIDDEN", message: `缺少提交权限：${def.submitPermission}` } };
    }
    /*
     * 发起闸门（approval G2/G3）：同一定义 + 同一资源进行中实例去重；resourceStateWhen 对
     * 受控读的资源行求值；步骤 when 的 env 带 resource 行快照——条件分支改读真行而不是提交人自报 payload。
     */
    let resourceRow: Record<string, unknown> | null = null;
    if (resourceId) {
      // 去重不要求 def.resource：resourceId 是调用方给的业务对象标识，同键进行中实例一律拒绝
      const active = await this.store.findActiveApproval(def.id, resourceId);
      if (active) {
        return { ok: false, error: { code: "APPROVAL_DUPLICATE_ACTIVE", message: `该业务对象已有进行中的审批实例（${String(active.id)}），等它结束或先撤回再发起` } };
      }
      if (def.resource) {
        // resourceId 是调用方给的字符串：类型不合法（如非 uuid）按「读不到行」处理，
        // 交给 resourceStateWhen/业务闸门给 422 人话拒绝，而不是 500 数据库错误
        try {
          resourceRow = (await this.store.load(def.resource, resourceId)) ?? null;
        } catch {
          resourceRow = null;
        }
      }
    }
    if (def.resourceStateWhen) {
      let pass = false;
      try {
        pass = evalMbelSync(def.resourceStateWhen, { resource: resourceRow }, this.automationFunctions()) === true;
      } catch (error) {
        return { ok: false, error: { code: "APPROVAL_RESOURCE_STATE_INVALID", message: `resourceStateWhen 求值失败：${error instanceof Error ? error.message : String(error)}` } };
      }
      if (!pass) {
        return { ok: false, error: { code: "APPROVAL_RESOURCE_STATE", message: "业务对象当前状态不满足发起审批的条件（resourceStateWhen）" } };
      }
    }
    const steps: ApprovalStepState[] = [];
    const functions = this.automationFunctions();
    for (const step of def.steps) {
      if (step.when) {
        let pass = false;
        try {
          pass = evalMbelSync(step.when, { payload: payload ?? {}, resource: resourceRow }, functions) === true;
        } catch (error) {
          return { ok: false, error: { code: "APPROVAL_WHEN_INVALID", message: `步骤「${step.title}」条件求值失败：${error instanceof Error ? error.message : String(error)}` } };
        }
        if (!pass) continue;
      }
      const approvers = this.resolveApprovers(step);
      if (approvers.length === 0) {
        return { ok: false, error: { code: "APPROVAL_NO_APPROVER", message: `步骤「${step.title}」没有可用审批人（检查 role/orgId/approver）` } };
      }
      steps.push({ ...step, approvers, decisions: {}, status: "pending" });
    }
    if (steps.length === 0) return { ok: false, error: { code: "APPROVAL_NO_STEPS", message: "条件过滤后没有可执行步骤" } };
    this.armApprovalDeadline(steps[0]!);
    const created = await this.store.createApproval({
      approvalId: def.id, title: def.title, resource: def.resource, resourceId,
      steps, payload, createdBy: actor,
    });
    await this.auditApproval("approval.submit", actor, "ok", { approvalId: def.id, instanceId: created.id, resourceId });
    const first = steps[0];
    for (const target of first?.approvers ?? []) {
      await this.notify({ actor: target, title: `待审批：${def.title}`, body: first!.title, link: "#/approvals" });
    }
    return { ok: true, id: created.id };
  }

  async listApprovals(actor: string): Promise<Array<Record<string, unknown>>> {
    const all = await this.store.listApprovals(200);
    return all.filter((item) => {
      const steps = this.approvalSteps(item);
      const current = Number(item.current_step ?? 0);
      const currentStep = steps[current];
      const delegation = activeDelegationFor(this.delegations, actor);
      const delegatedSource = delegation && currentStep?.approvers?.includes(delegation.from) ? delegation.from : undefined;
      const pendingForMe = item.status === "pending"
        && (currentStep?.approvers?.includes(actor) === true || currentStep?.approver === actor || delegatedSource !== undefined)
        && currentStep?.decisions?.[actor] === undefined
        && currentStep?.decisions?.[delegatedSource ?? ""] === undefined;
      return item.created_by === actor || pendingForMe;
    });
  }

  private approvalPayload(instance: Record<string, unknown>): unknown {
    const raw = instance.payload;
    if (typeof raw !== "string") return raw ?? null;
    try { return JSON.parse(raw) as unknown; } catch { return raw; }
  }

  private async auditApproval(command: string, actor: string, status: "ok" | "rejected", summary: Record<string, unknown>): Promise<void> {
    await this.store.writeAudit({
      runId: `approval:${globalThis.crypto.randomUUID()}`,
      command,
      actor,
      source: "api",
      at: new Date().toISOString(),
      status,
      inputSummary: JSON.stringify(summary).slice(0, 500),
      slotTimings: {},
      calls: [],
    });
  }

  private enqueueApprovalCallback(
    command: string,
    actor: string,
    instance: Record<string, unknown>,
    decision: "approve" | "reject",
    comment?: string,
    decidedBy?: string,
    decidedAt?: string,
  ): Promise<void> {
    return this.store.enqueueOutbox([{
      name: "approval.callback",
      payload: {
        command,
        actor,
        input: {
          instanceId: instance.id,
          resourceId: instance.resource_id,
          payload: this.approvalPayload(instance),
          decision,
          comment: comment ?? null,
          // 审批人真章（approval G4）：谁批的、什么时候批的，随回调下发
          decidedBy: decidedBy ?? actor,
          decidedAt: decidedAt ?? new Date().toISOString(),
        },
      },
    }]);
  }

  async decideApproval(actor: string, id: string, decision: "approve" | "reject", comment?: string): Promise<{ ok: boolean; status?: string; error?: { code: string; message: string } }> {
    const instance = await this.store.getApproval(id);
    if (!instance) return { ok: false, error: { code: "APPROVAL_INSTANCE_NOT_FOUND", message: `审批实例不存在：${id}` } };
    if (instance.status !== "pending") return { ok: false, error: { code: "APPROVAL_FINISHED", message: `审批已结束：${String(instance.status)}` } };
    const steps = this.approvalSteps(instance);
    const currentIndex = Number(instance.current_step ?? 0);
    const current = steps[currentIndex];
    if (!current) return { ok: false, error: { code: "APPROVAL_STEP_MISSING", message: "当前审批步骤不存在" } };
    const delegation = activeDelegationFor(this.delegations, actor);
    const delegatedSource = delegation && current.approvers?.includes(delegation.from) ? delegation.from : undefined;
    const voter = current.approvers?.includes(actor) === true || current.approver === actor ? actor : delegatedSource;
    if (!voter) {
      return { ok: false, error: { code: "APPROVAL_FORBIDDEN", message: "当前用户不是本步审批人" } };
    }
    const at = new Date().toISOString();
    const decisions = { ...(current.decisions ?? {}) };
    if (decisions[voter] !== undefined) {
      return { ok: false, error: { code: "APPROVAL_ALREADY_DECIDED", message: "当前用户（或其被代理人）已对这一步投过票" } };
    }
    decisions[voter] = decision === "approve" ? "approved" : "rejected";
    current.decisions = decisions;
    current.decidedBy = actor;
    if (voter !== actor) current.delegatedFrom = voter;
    current.decidedAt = at;
    if (comment) current.comment = comment;
    const definition = this.approvals.find((item) => item.id === instance.approval_id);
    const creator = String(instance.created_by ?? "");
    if (decision === "reject") {
      current.status = "rejected";
      const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "rejected", steps });
      if (!advanced) return { ok: false, error: { code: "APPROVAL_CONFLICT", message: "审批已被其他人处理，请刷新" } };
      await this.notify({ actor: creator, title: `审批被拒：${String(instance.title)}`, body: comment ?? "", link: "#/approvals" });
      if (definition?.onReject) {
        await this.enqueueApprovalCallback(definition.onReject, creator, instance, "reject", comment, voter, at);
        await this.outbox.tick().catch((error: unknown) => {
          console.warn(`[modu-server] 审批回调立即投递失败（留待重试）：${error instanceof Error ? error.message : String(error)}`);
        });
      }
      await this.auditApproval("approval.reject", actor, "ok", { instanceId: id, decision, comment });
      return { ok: true, status: "rejected" };
    }
    if ((current.mode ?? "any") === "all") {
      const pendingApprovers = (current.approvers ?? []).filter((target) => decisions[target] !== "approved");
      if (pendingApprovers.length > 0) {
        current.status = "pending";
        const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "pending", steps });
        if (!advanced) return { ok: false, error: { code: "APPROVAL_CONFLICT", message: "审批已被其他人处理，请刷新" } };
        for (const target of pendingApprovers) {
          await this.notify({ actor: target, title: `待会签：${String(instance.title)}`, body: current.title, link: "#/approvals" });
        }
        await this.auditApproval("approval.approve", actor, "ok", { instanceId: id, decision, step: currentIndex, pending: pendingApprovers.length });
        return { ok: true, status: "pending" };
      }
    }
    current.status = "approved";
    const nextIndex = currentIndex + 1;
    if (nextIndex >= steps.length) {
      const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "approved", steps });
      if (!advanced) return { ok: false, error: { code: "APPROVAL_CONFLICT", message: "审批已被其他人处理，请刷新" } };
      await this.notify({ actor: creator, title: `审批通过：${String(instance.title)}`, link: "#/approvals" });
      if (definition?.onApprove) {
        await this.enqueueApprovalCallback(definition.onApprove, creator, instance, "approve", comment, voter, at);
        await this.outbox.tick().catch((error: unknown) => {
          console.warn(`[modu-server] 审批回调立即投递失败（留待重试）：${error instanceof Error ? error.message : String(error)}`);
        });
      }
      await this.auditApproval("approval.approve", actor, "ok", { instanceId: id, decision, comment });
      return { ok: true, status: "approved" };
    }
    this.armApprovalDeadline(steps[nextIndex]!);
    const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "pending", currentStep: nextIndex, steps });
    if (!advanced) return { ok: false, error: { code: "APPROVAL_CONFLICT", message: "审批已被其他人处理，请刷新" } };
    for (const target of steps[nextIndex]!.approvers ?? []) {
      await this.notify({ actor: target, title: `待审批：${String(instance.title)}`, body: steps[nextIndex]!.title, link: "#/approvals" });
    }
    await this.auditApproval("approval.approve", actor, "ok", { instanceId: id, decision, nextStep: nextIndex });
    return { ok: true, status: "pending" };
  }

  async addApprovalSigner(actor: string, id: string, to: string): Promise<{ ok: boolean; status?: string; error?: { code: string; message: string } }> {
    if (!to) return { ok: false, error: { code: "APPROVAL_ADDSIGN_INVALID", message: "加签目标不能为空" } };
    const instance = await this.store.getApproval(id);
    if (!instance) return { ok: false, error: { code: "APPROVAL_INSTANCE_NOT_FOUND", message: `审批实例不存在：${id}` } };
    if (instance.status !== "pending") return { ok: false, error: { code: "APPROVAL_FINISHED", message: `审批已结束：${String(instance.status)}` } };
    const steps = this.approvalSteps(instance);
    const currentIndex = Number(instance.current_step ?? 0);
    const current = steps[currentIndex];
    if (!current) return { ok: false, error: { code: "APPROVAL_STEP_MISSING", message: "当前审批步骤不存在" } };
    if (!(current.approvers?.includes(actor) === true || current.approver === actor)) {
      return { ok: false, error: { code: "APPROVAL_FORBIDDEN", message: "只有当前审批人可以加签" } };
    }
    if (current.approvers?.includes(to)) return { ok: true, status: "pending" };
    current.approvers = [...new Set([...(current.approvers ?? []), to])];
    const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "pending", steps });
    if (!advanced) return { ok: false, error: { code: "APPROVAL_CONFLICT", message: "审批状态已变化，请刷新" } };
    await this.notify({ actor: to, title: `审批加签：${String(instance.title)}`, body: current.title, link: "#/approvals" });
    await this.auditApproval("approval.add-sign", actor, "ok", { instanceId: id, to, step: currentIndex });
    return { ok: true, status: "pending" };
  }

  async transferApproval(actor: string, id: string, to: string): Promise<{ ok: boolean; status?: string; error?: { code: string; message: string } }> {
    if (!to || to === actor) return { ok: false, error: { code: "APPROVAL_TRANSFER_INVALID", message: "转交目标不能为空或自己" } };
    const instance = await this.store.getApproval(id);
    if (!instance) return { ok: false, error: { code: "APPROVAL_INSTANCE_NOT_FOUND", message: `审批实例不存在：${id}` } };
    if (instance.status !== "pending") return { ok: false, error: { code: "APPROVAL_FINISHED", message: `审批已结束：${String(instance.status)}` } };
    const steps = this.approvalSteps(instance);
    const currentIndex = Number(instance.current_step ?? 0);
    const current = steps[currentIndex];
    if (!current) return { ok: false, error: { code: "APPROVAL_STEP_MISSING", message: "当前审批步骤不存在" } };
    if (!current.approvers?.includes(actor)) return { ok: false, error: { code: "APPROVAL_FORBIDDEN", message: "只有当前审批人可以转交" } };
    if (current.decisions?.[actor] !== undefined) return { ok: false, error: { code: "APPROVAL_ALREADY_DECIDED", message: "已投票后不能再转交" } };
    if (current.decisions?.[to] !== undefined) {
      return { ok: false, error: { code: "APPROVAL_TARGET_ALREADY_DECIDED", message: "转交目标已在本审批步骤投过票，换一个审批人" } };
    }
    current.approvers = [...new Set([...current.approvers.filter((item) => item !== actor), to])];
    delete current.approver;
    current.transferredFrom = [...(current.transferredFrom ?? []), actor];
    const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "pending", steps });
    if (!advanced) return { ok: false, error: { code: "APPROVAL_CONFLICT", message: "审批状态已变化，请刷新" } };
    await this.notify({ actor: to, title: `审批转交：${String(instance.title)}`, body: current.title, link: "#/approvals" });
    await this.auditApproval("approval.transfer", actor, "ok", { instanceId: id, to, step: currentIndex });
    return { ok: true, status: "pending" };
  }

  /** SLA 扫描：只处理 pending 且当前步 deadlineAt 已过的实例；返回处理数。 */
  async runApprovalSla(now = Date.now()): Promise<number> {
    const all = await this.store.listApprovals(200);
    let processed = 0;
    for (const instance of all) {
      if (instance.status !== "pending") continue;
      const steps = this.approvalSteps(instance);
      const currentIndex = Number(instance.current_step ?? 0);
      const current = steps[currentIndex];
      if (!current?.deadlineAt) continue;
      if (new Date(current.deadlineAt).getTime() > now) continue;
      const id = String(instance.id);
      const action = current.timeoutAction ?? "notify";
      const creator = String(instance.created_by ?? "");
      const definition = this.approvals.find((item) => item.id === instance.approval_id);
      delete current.deadlineAt;
      if (action === "notify") {
        const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "pending", steps });
        if (!advanced) continue;
        for (const target of current.approvers ?? []) {
          await this.notify({ actor: target, title: `审批超时提醒：${String(instance.title)}`, body: current.title, link: "#/approvals" });
        }
        await this.auditApproval("approval.sla.notify", "system", "ok", { instanceId: id, step: currentIndex });
        processed += 1;
        continue;
      }
      if (action === "reject") {
        current.status = "rejected";
        current.comment = "SLA 超时自动驳回";
        const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "rejected", steps });
        if (!advanced) continue;
        await this.notify({ actor: creator, title: `审批超时驳回：${String(instance.title)}`, link: "#/approvals" });
        if (definition?.onReject) {
          await this.enqueueApprovalCallback(definition.onReject, creator, instance, "reject", current.comment);
          await this.outbox.tick().catch(() => undefined);
        }
        await this.auditApproval("approval.sla.reject", "system", "ok", { instanceId: id, step: currentIndex });
        processed += 1;
        continue;
      }
      if (action === "escalate") {
        const target = current.escalateTo;
        if (!target) continue;
        current.approvers = [target];
        delete current.decidedBy;
        delete current.decidedAt;
        this.armApprovalDeadline(current);
        const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "pending", steps });
        if (!advanced) continue;
        await this.notify({ actor: target, title: `审批超时升级：${String(instance.title)}`, body: current.title, link: "#/approvals" });
        await this.auditApproval("approval.sla.escalate", "system", "ok", { instanceId: id, step: currentIndex, to: target });
        processed += 1;
        continue;
      }
      current.status = "approved";
      current.decisions = { ...(current.decisions ?? {}), sla: "approved" };
      const nextIndex = currentIndex + 1;
      if (nextIndex >= steps.length) {
        const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "approved", steps });
        if (!advanced) continue;
        await this.notify({ actor: creator, title: `审批超时自动通过：${String(instance.title)}`, link: "#/approvals" });
        if (definition?.onApprove) {
          await this.enqueueApprovalCallback(definition.onApprove, creator, instance, "approve", "SLA 超时自动通过");
          await this.outbox.tick().catch(() => undefined);
        }
        await this.auditApproval("approval.sla.approve", "system", "ok", { instanceId: id, step: currentIndex });
        processed += 1;
        continue;
      }
      this.armApprovalDeadline(steps[nextIndex]!);
      const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "pending", currentStep: nextIndex, steps });
      if (!advanced) continue;
      for (const target of steps[nextIndex]!.approvers ?? []) {
        await this.notify({ actor: target, title: `待审批：${String(instance.title)}`, body: steps[nextIndex]!.title, link: "#/approvals" });
      }
      await this.auditApproval("approval.sla.approve", "system", "ok", { instanceId: id, step: currentIndex, nextStep: nextIndex });
      processed += 1;
    }
    return processed;
  }

  async withdrawApproval(actor: string, id: string): Promise<{ ok: boolean; status?: string; error?: { code: string; message: string } }> {
    const instance = await this.store.getApproval(id);
    if (!instance) return { ok: false, error: { code: "APPROVAL_INSTANCE_NOT_FOUND", message: `审批实例不存在：${id}` } };
    if (instance.created_by !== actor) return { ok: false, error: { code: "APPROVAL_FORBIDDEN", message: "只有发起人可以撤回" } };
    if (instance.status !== "pending") return { ok: false, error: { code: "APPROVAL_FINISHED", message: `审批已结束：${String(instance.status)}` } };
    const steps = this.approvalSteps(instance);
    const currentIndex = Number(instance.current_step ?? 0);
    const advanced = await this.store.updateApprovalIfPending(id, currentIndex, { status: "cancelled", steps });
    if (!advanced) return { ok: false, error: { code: "APPROVAL_CONFLICT", message: "审批状态已变化，请刷新" } };
    await this.notify({ actor: String(instance.created_by ?? actor), title: `审批已撤回：${String(instance.title)}`, link: "#/approvals" });
    await this.auditApproval("approval.withdraw", actor, "ok", { instanceId: id });
    return { ok: true, status: "cancelled" };
  }

  /** 数据代理写成功后合成 record 事件；与命令 patch 共用 event automation 管道 */
  async runRecordAutomations(events: Array<{ resource: string; rowId: string; action: "created" | "updated" | "deleted"; values: Record<string, unknown>; actor: string }>): Promise<void> {
    await this.runEventAutomations(events.map((event) => ({
      name: `record.${event.action}`,
      payload: { resource: event.resource, rowId: event.rowId, values: event.values, actor: event.actor },
    })), 1);
  }

  /**
   * 入向 webhook 触发 automation：hook 成功后调用；env 固定 `{ event: { name, payload } }`。
   * 与 event/record 共用 when/input/notify/command 语义，但由 hook 入口显式调用（不扫 outbox）。
   */
  async runWebhookAutomations(hookId: string, body: unknown): Promise<void> {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).payload ?? {} : {};
    const eventCtx = { name: `hook.${hookId}`, payload };
    const functions = this.automationFunctions();
    for (const automation of this.automations) {
      if (automation.enabled === false || automation.trigger.type !== "webhook" || automation.trigger.hook !== hookId) continue;
      if (automation.when) {
        let pass = false;
        try { pass = evalMbelSync(automation.when, { event: eventCtx }, functions) === true; } catch { continue; }
        if (!pass) continue;
      }
      if (automation.notify) await this.notifyFromAutomation(automation, { input: {}, event: eventCtx }, "automation");
      await this.invoke(automation.command, this.automationInput(automation.input, eventCtx), {
        actor: automation.actor ?? "automation",
        source: "automation",
      });
    }
  }

  /** 事件自动化的 MBEL 函数集 */
  private automationFunctions() {
    try {
      if (!this.bundle.functions || this.bundle.functions.length === 0) return null;
      const parsed = parseFunctionsFile({ version: 1, functions: this.bundle.functions });
      return parsed.ok ? parsed.functions : null;
    } catch {
      return null;
    }
  }

  private pickEvent(event: Record<string, unknown>, path: string): unknown {
    const parts = path.split(".").filter(Boolean);
    let current: unknown = event;
    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== "object") return undefined;
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  private automationInput(map: Record<string, unknown> | undefined, event: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(map ?? {})) {
      if (typeof value === "string" && value === "$event") out[key] = event;
      else if (typeof value === "string" && value.startsWith("$event.")) out[key] = this.pickEvent(event, value.slice("$event.".length));
      else out[key] = value;
    }
    return out;
  }

  private async runEventAutomations(events: Array<{ name: string; payload?: unknown }>, depth: number): Promise<void> {
    if (depth > 5) return;
    const functions = this.automationFunctions();
    for (const event of events) {
      for (const automation of this.automations) {
        const trigger = automation.trigger;
        const matches = automation.enabled !== false && (
          (trigger.type === "event" && trigger.event === event.name) ||
          (trigger.type === "record" && event.name === `record.${trigger.event}` && (!trigger.resource || (event.payload as { resource?: unknown } | undefined)?.resource === trigger.resource))
        );
        if (!matches) continue;
        const eventCtx = { name: event.name, payload: event.payload ?? {} };
        if (automation.when) {
          let pass = false;
          try {
            pass = evalMbelSync(automation.when, { event: eventCtx }, functions) === true;
          } catch {
            continue;
          }
          if (!pass) continue;
        }
        if (automation.notify) await this.notifyFromAutomation(automation, { input: {}, event: eventCtx }, "automation");
        await this.invoke(automation.command, this.automationInput(automation.input, eventCtx), {
          actor: automation.actor ?? "automation",
          source: "automation",
          automationDepth: depth,
        });
      }
    }
  }

  private async recordHistory(result: { runId?: string; data?: { patches?: Array<{ resource: string; id?: string; values: Record<string, unknown>; before?: Record<string, unknown> | null }> } }, actor: string, command: string): Promise<void> {
    const patches = result.data?.patches ?? [];
    const seen = new Set<string>();
    for (const patch of patches) {
      if (patch.resource.startsWith("modu_") && !patch.resource.startsWith("modu_app.")) continue;
      const id = patch.id ?? (typeof patch.values.id === "string" ? patch.values.id : undefined);
      if (!id) continue;
      const key = `${patch.resource}#${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = await this.store.load(patch.resource, id).catch(() => undefined);
      const hasBefore = Object.prototype.hasOwnProperty.call(patch, "before");
      await this.store.writeHistory({
        resource: patch.resource,
        rowId: id,
        action: hasBefore ? "delete" : row ? "update" : "delete",
        actor,
        command,
        runId: result.runId ?? "",
        snapshot: hasBefore ? patch.before ?? null : row ?? null,
      });
    }
  }

  private async afterInvoke<T extends { ok: boolean; runId?: string; data?: { events?: Array<{ name: string; payload?: unknown }>; patches?: Array<{ resource: string; id?: string; values: Record<string, unknown> }> } }>(result: T, options: { dryRun?: boolean; automationDepth?: number; actor?: string }, command: string): Promise<T> {
    if (result.ok && !options.dryRun) {
      await this.recordHistory(result, options.actor ?? "system", command).catch((error: unknown) => {
        console.warn(`[modu-server] 变更历史写入失败（不阻塞命令）：${error instanceof Error ? error.message : String(error)}`);
      });
      if (result.data?.events && result.data.events.length > 0) {
        await this.runEventAutomations(result.data.events, (options.automationDepth ?? 0) + 1);
      }
      const recordEvents: Array<{ name: string; payload?: unknown }> = [];
      for (const patch of result.data?.patches ?? []) {
        if (patch.resource.startsWith("modu_") && !patch.resource.startsWith("modu_app.")) continue;
        const id = patch.id ?? (typeof patch.values.id === "string" ? patch.values.id : undefined);
        if (!id) continue;
        const row = await this.store.load(patch.resource, id).catch(() => undefined);
        const action = row ? "updated" : "deleted";
        recordEvents.push({ name: `record.${action}`, payload: { resource: patch.resource, rowId: id, values: row ?? patch.values } });
      }
      if (recordEvents.length > 0) await this.runEventAutomations(recordEvents, (options.automationDepth ?? 0) + 1);
    }
    return result;
  }

  /**
   * 手动执行一个 automation：条件为真则调命令，否则 skipped（不是失败）。
   * 条件 env 固定 `{ input }`；命令权限/事务/审计仍按 invoke 的 actor 判定。
   */
  async runAutomation(id: string, input: Record<string, unknown>, actor: string): Promise<{ ok: boolean; skipped?: boolean; data?: unknown; error?: { code: string; message: string } }> {
    const automation = this.automations.find((item) => item.id === id);
    if (!automation) return { ok: false, error: { code: "AUTOMATION_NOT_FOUND", message: `自动化不存在：${id}` } };
    if (automation.enabled === false) return { ok: false, error: { code: "AUTOMATION_DISABLED", message: `自动化已停用：${id}` } };
    if (automation.when) {
      let functions = null;
      try {
        const parsed = this.bundle.functions && this.bundle.functions.length > 0
          ? parseFunctionsFile({ version: 1, functions: this.bundle.functions })
          : null;
        functions = parsed?.ok ? parsed.functions : null;
      } catch {
        functions = null;
      }
      let pass = false;
      try {
        pass = evalMbelSync(automation.when, { input }, functions) === true;
      } catch (error) {
        return { ok: false, error: { code: "AUTOMATION_WHEN_INVALID", message: `when 求值失败：${error instanceof Error ? error.message : String(error)}` } };
      }
      if (!pass) return { ok: true, skipped: true, data: { skipped: true } };
    }
    if (automation.notify) await this.notifyFromAutomation(automation, { input }, actor);
    const merged = { ...(automation.input ?? {}), ...input };
    return this.invoke(automation.command, merged, { actor, source: "api" });
  }

  /**
   * 操作者的主组织 —— `$org` 的唯一来源。
   *
   * 只从 IAM 读，**不从请求体读**：组织是授权事实（`own_org` / `own_org_subtree` 数据范围
   * 就建在它上面），让调用方自报等于把行级范围交给自己声明。
   * 查不到就返回 undefined，引用 `$org` 的写步骤会以 STEP_REF_DANGLING 失败——失败比猜好。
   */
  orgOf(actor: string | undefined): string | undefined {
    return primaryOrgOf(this.iamState, actor);
  }

  async invoke(
    command: string,
    input: Record<string, unknown>,
    options: { actor?: string; orgId?: string; source?: CommandSource; params?: Record<string, unknown>; dryRun?: boolean; traceId?: string; automationDepth?: number; today?: string } = {},
  ) {
    /*
     * `$org` 盖章（2026-11-11）：调用方没显式给 orgId 就按 actor 从 IAM 解析。
     * 放在这里而不是每个调用点，是因为「漏传一个调用点」的症状很隐蔽——
     * 那个入口的命令会安静地写进 null 组织，而不是报错。
     */
    /*
     * `$today` 按**项目业务时区**取，而不是进程本地日期（容器多为 UTC，上海 00:00–08:00
     * 会把「今天」算成前一天：发号错日、台账错日、按今天判超期假超期）。显式传入的
     * `today`（调度补跑/测试回放）优先——那是「这一轮的业务日」的唯一事实。
     */
    const withToday = options.today === undefined
      ? { ...options, today: businessTodayOf(this.businessTimeZone) }
      : options;
    const withOrg = withToday.orgId === undefined ? { ...withToday, orgId: this.orgOf(withToday.actor) } : withToday;
    /*
     * 审批回调命令只认引擎路径（AGENTS 铁律 2 v2.12②，approval G1）：
     * 被 approvals.json 的 onApprove/onReject 引用的命令是「回调命令」——非引擎入口
     * （/api/cmd、automation、其它命令）直接调用一律拒绝，只有 outbox 的 approval.callback
     * 事件（source: "approval-callback"）能执行。否则提交人可用自己持有的权限码直呼
     * 回调命令伪造「已批」状态。DSL 测试走 executor.invoke（不经本层），不受影响。
     */
    if (options.source !== "approval-callback" && this.approvals.some((item) => item.onApprove === command || item.onReject === command)) {
      return {
        ok: false as const,
        error: { code: "APPROVAL_CALLBACK_SYSTEM_ONLY", message: "审批回调命令只能由审批引擎执行（approvals.json onApprove/onReject）" },
      };
    }
    /*
     * 闸门参数服务端注入（铁律 2「参数从 PGlite 读」）：
     * 今日已花、日上限**以库为准**，覆盖请求体里的同名值——否则改个 body 就能绕过闸门。
     * 只在有项目库时注入；无项目（纯命令服务）时保持原行为。
     */
    if (!this.projectDb) return this.afterInvoke(await this.executor.invoke(command, input, withOrg), withOrg, command);
    const baseParams = withOrg.params ?? {};
    // 参数表只解析一次（阈值是项目级口径，按 global 档读，不随请求人变）
    const resolvedParams = await this.params.resolve("", this.iamState).catch(() => ({ values: {} as Record<string, unknown> }));
    const gate = await resolveGateParams(
      { db: this.projectDb, readParam: async (key) => resolvedParams.values[key] },
      input,
      baseParams,
    );
    /*
     * 参数口径统一（与 cmdPost 同一形态）：参数表全量解析值**覆盖**调用方 params
     * （AGENTS v2.12① 表值优先），闸门派生值最后落（服务端算出的最权威）。
     * 此前内部 invoke（调度/automation/重放）只有闸门参数——插件拿不到
     * holding.feeRate 这类表值，与 HTTP 入口的 ctx.params 形成分叉。
     */
    const merged = { ...baseParams, ...(resolvedParams.values as Record<string, unknown>), ...gate };
    return this.afterInvoke(await this.executor.invoke(command, input, { ...withOrg, params: merged }), withOrg, command);
  }

  /** 登录（server-runtime.md §1）：IAM active 用户 + 自有凭据表验证 → JWT */
  async login(username: string, password: string): Promise<LoginOutcome> {
    if (!this.iamState) return { ok: false, reason: "未提供项目 IAM（MODU_PROJECT_DIR）" };
    const user = this.iamState.users.find((item) => item.username === username);
    if (!user || user.status !== "active") return { ok: false, reason: "用户不存在或已停用" };
    const matched = await this.credentials.verify(user.id, password);
    if (!matched) return { ok: false, reason: "口令不匹配" };
    return {
      ok: true,
      token: await this.jwt.sign({ id: user.id, username }),
      userId: user.id,
      // 首登/重置引导（P2 接线）：标记不清就带出去，前端据此请他改口令。
      // 这里**不阻断登录**：阻断会让「忘了新口令的人」连改口令的入口都到不了。
      mustChangePassword: await this.credentials.mustChange(user.id),
    };
  }

  /**
   * 用户自助改口令（P2 接线，`PUT /api/auth/password`）。
   *
   * 三条纪律，缺一条这个功能就是安全隐患：
   *  1. **必验旧口令**：只凭有效 token 就能改密 = token 泄露即账号丢失；
   *  2. **强度走 core 的同一把尺**（`validatePassword`）：服务端另写一份就是两份真相；
   *  3. **写新口令与清「必须改」标记是同一条 update**（见 `AuthCredentialStore.setPassword`）——
   *     分两步写会出现「口令改了、标记还在」的中间态，用户下次登录又被要求改一次。
   */
  async changePassword(
    actor: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ ok: boolean; code?: string; reason?: string }> {
    const user = this.iamState?.users.find((item) => item.id === actor);
    if (!user) return { ok: false, code: "USER_NOT_FOUND", reason: "当前账号不在 IAM 里" };
    const matched = await this.credentials.verify(user.id, currentPassword);
    if (!matched) return { ok: false, code: "PASSWORD_MISMATCH", reason: "当前口令不正确" };
    const invalid = validatePassword(newPassword);
    if (invalid) return { ok: false, code: "PASSWORD_TOO_WEAK", reason: invalid };
    if (newPassword === currentPassword) {
      return { ok: false, code: "PASSWORD_UNCHANGED", reason: "新口令与当前口令相同" };
    }
    await this.credentials.setPassword(user.id, newPassword, { forceChange: false });
    return { ok: true };
  }

  /** SSO（server-runtime.md §1 OIDC）：id_token 验签 → 按 username provisioning 检查 */
  async loginOidc(idToken: string): Promise<LoginOutcome> {
    let identity: { sub: string; username?: string };
    try {
      const verified = await this.jwt.verifyOidc(idToken);
      if (!verified) return { ok: false, statusCode: 404, reason: "OIDC 未配置（MODU_OIDC_ISSUER）" };
      identity = verified;
    } catch (error) {
      return { ok: false, statusCode: 401, reason: `id_token 验签失败：${error instanceof Error ? error.message : String(error)}` };
    }
    if (!this.iamState) return { ok: false, statusCode: 404, reason: "未提供项目 IAM" };
    const user = this.iamState.users.find(
      (item) => item.id === identity.sub || (identity.username !== undefined && item.username === identity.username),
    );
    if (!user || user.status !== "active") return { ok: false, statusCode: 403, reason: "用户未 provisioning（IAM 中无此身份）" };
    return { ok: true, token: await this.jwt.sign({ id: user.id, username: user.username }), userId: user.id };
  }

  /** 批量导入（server-runtime.md §7）：JSON 行 / CSV 文本 → 逐行调同一命令 */
  async importRows(command: string, actor: string, contentType: string, body: unknown): Promise<ReturnType<typeof runImport>> {
    let rows: Array<Record<string, unknown>>;
    if (contentType.includes("text/csv") || typeof body === "string") {
      rows = (await import("./runtime.ts")).parseCsv(typeof body === "string" ? body : "");
    } else {
      const parsed = body as { rows?: unknown; columnMap?: unknown } | undefined;
      if (!parsed || !Array.isArray(parsed.rows)) throw new Error("body.rows 必须是数组（或 text/csv 文本）");
      rows = parsed.rows as Array<Record<string, unknown>>;
      if (parsed.columnMap !== undefined) {
        if (!parsed.columnMap || typeof parsed.columnMap !== "object" || Array.isArray(parsed.columnMap)) throw new Error("body.columnMap 必须是对象");
        const map = parsed.columnMap as Record<string, unknown>;
        for (const [header, field] of Object.entries(map)) {
          if (typeof field !== "string" || field === "") throw new Error(`body.columnMap.${header} 必须是非空字段名`);
        }
        rows = rows.map((row) => Object.fromEntries(Object.entries(map).map(([header, field]) => [field as string, row[header]])));
      }
    }
    return runImport(rows, async (row) => {
      const result = await this.executor.invoke(command, row, {
        actor,
        orgId: primaryOrgOf(this.iamState, actor),
        source: "import",
        // 导入与页面入口同一业务日口径（不走 this.invoke：这里逐行、参数已解析）
        today: businessTodayOf(this.businessTimeZone),
        params: (await this.params.resolve(actor, this.iamState)).values,
      });
      return { ok: result.ok, error: result.error };
    });
  }

  /** 调度手动触发（server-runtime.md §7） */
  async runSchedule(id: string): Promise<boolean> {
    if (!this.scheduler.ids.includes(id)) return false;
    const entry = this.schedules.find((item) => item.id === id);
    if (!entry) return false;
    await this.scheduler.runNow(entry);
    return true;
  }

  async close(): Promise<void> {
    // 先停投递器再关库：反过来的话，正在飞的一轮会撞上已关闭的 PGlite
    this.wfOutboxBridge?.stop();
    if (this.wfTimerWorker) {
      clearInterval(this.wfTimerWorker);
      this.wfTimerWorker = null;
    }
    this.outbox.stop();
    // 调度：**先停再放锁**——反过来的话，下一个实例会立刻接手，而我们还在跑最后几轮
    this.scheduler.stop();
    if (this.approvalSlaTimer) clearInterval(this.approvalSlaTimer);
    this.approvalSlaTimer = null;
    await this.schedulerLeaderHandle.release();
    // db 模式的 IAM 轮询器先停：否则它可能在下面的 db.close 之后还去查库
    this.iam.close?.();
    await this.db.close();
    // dsnRef 指向的外部授权库是本实例自己开的连接，必须自己关（本地骨架库不重复关）
    if (this.iamStateDbOwned) await this.iamStateDb?.close();
    /*
     * 项目库也要一起关（F2 的端到端断言抓到这件事）：只关系统库的话，进程退出时
     * `modu_app` 那份 PGlite 停在「没干净收尾」的状态，下一次启动只能靠 WAL 崩溃恢复。
     * 单个进程内没人察觉，但门禁之外是真的：`modu serve` 重启后第一次读业务表
     * 会先做一次恢复——而 PGlite 是**单写者**，两个进程同时开同一 dataDir 时
     * 第二个看到的是旧检查点，表现为「表在、行没了」。
     */
    await this.projectDb?.close();
    /*
     * 外部日志 sink（O.logs P2）：关服前把队列尽量发完，最多等 `MODU_LOG_SINK_FLUSH_MS`。
     * 放在最后且吞掉异常：flush 超时/端点挂掉都不能让「关服」变成一个错误。
     */
    await flushLogSink().catch(() => undefined);
  }
}

/**
 * M3.1：引擎 outbox 事件经 hook 管线进程内交付——与 routes.hookPost 同一依赖面
 * （command hook → invoke；table hook → projectHookRowOps），HMAC 按 §10.1-B 用 hook 的
 * 同一 secret 签名（验签管线零特判），成功且非重复时跑 webhook automations。
 */
async function deliverEngineEvent(
  service: CommandService,
  projectDir: string,
  hookId: string,
  event: WfOutboxEvent,
): Promise<{ ok: boolean; error?: string; duplicate?: boolean }> {
  const { hooks } = loadHooks(projectDir);
  const hook = hooks.find((item) => item.id === hookId);
  if (!hook) {
    return { ok: false, error: `hook "${hookId}" 不存在（检查 MODU_WF_OUTBOX_HOOK_ID 与 hooks.json）` };
  }
  const body = {
    id: event.id,
    tenantId: event.tenantId,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    payload: event.payload,
    occurredAt: event.occurredAt,
  };
  const rawBody = JSON.stringify(body);
  const headers = buildBridgeHeaders(hook, rawBody);
  const models = loadProjectModels(projectDir);
  const tableIndex = models.length > 0 ? buildTableIndex(models) : new Map<string, { schema: string; table: string; columns: Set<string> }>();
  let outcome: HookOutcome;
  if ("command" in hook) {
    outcome = await handleHookInbound(hook, undefined, body, {
      envResolver: (ref) => process.env[ref],
      headers,
      rawBody,
      invokeCommand: async (command, input, actor) =>
        service.invoke(command, input, { actor, source: "wf-outbox-bridge" }),
    });
  } else if (!service.projectDb || !tableIndex.get(hook.into)) {
    outcome = await handleHookInbound(hook, undefined, body, {
      declaredTables: new Set(tableIndex.keys()),
      envResolver: (ref) => process.env[ref],
      headers,
      rawBody,
    });
  } else {
    const projectSql = asSqlDatabase(service.projectDb as never);
    const meta = tableIndex.get(hook.into)!;
    outcome = await handleHookInbound(hook, undefined, body, {
      declaredTables: new Set(tableIndex.keys()),
      envResolver: (ref) => process.env[ref],
      headers,
      rawBody,
      ...projectHookRowOps(projectSql, meta),
    });
  }
  if (outcome.status !== 200) {
    const message = (outcome.body as { error?: { message?: string } } | undefined)?.error?.message;
    return { ok: false, error: `hook ${hook.id} → ${outcome.status}${message ? `：${message}` : ""}` };
  }
  const duplicate = Boolean((outcome.body as { duplicate?: unknown } | undefined)?.duplicate);
  if (!duplicate) {
    await service.runWebhookAutomations(hook.id, body).catch((error: unknown) => {
      console.warn(`[modu-server] webhook automation 执行失败（hook 已落库）：${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return { ok: true, duplicate };
}

/** M3.1：按 hook 的 secret 构造 §10.1-B 签名头（与引擎 HTTP 路径同一格式；secret 双侧同源） */
function buildBridgeHeaders(hook: HookSpec, rawBody: string): Record<string, unknown> {
  if (!("signature" in hook) || !hook.signature) return {};
  const secret = process.env[hook.signature.secretRef];
  if (!secret) return {};
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    [hook.signature.timestampHeader ?? "x-workflow-timestamp"]: timestamp,
    [hook.signature.signatureHeader ?? "x-workflow-signature"]: signWorkflowPayload(secret, timestamp, rawBody),
    "x-workflow-envelope-version": "1",
  };
}
