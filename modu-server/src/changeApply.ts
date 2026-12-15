/**
 * 应用器（N 卡 R2-B B4 / R3 C4 的前置）：把一份**已批准**的 ChangeSet 写到目标目录。
 *
 * 这是全仓库唯一「按提案写配置」的地方，语义逐条对齐 `studio-cockpit.md` §5.3：
 *
 *   1. **预检**：先做结构校验（kind:"page" 的 after 必须是 PageSpec v2，且 id 与目标文件名
 *      一致——2026-11-05 补，与 MCP spec_apply 同源；`isPageSpecV2` 来自白名单内的
 *      spec/types.ts）；再验每一项的 `beforeHash` 必须与目标目录里当前文件一致。任一不过就整批停止——
 *      这是并发保护，防的是「你审批之后有人手改了这个文件」，此时按旧提案覆盖等于静默丢改动。
 *   2. **备份**：每个目标文件先落 `.modu/.backup/<kind>/<时间戳>-<文件名>`（任务卡 B4 的落点）。
 *      之前只有 logic 有备份，spec / menu / datasource 没有，导致「应用完想回退，只能靠 git」。
 *   3. **顺序应用**：按 item 顺序写，任一项失败即停。
 *   4. **失败回滚**：已应用的项从备份恢复，状态落 `failed` 并保留现场（不假装成功）。
 *   5. **审计**：所有条目带同一个 `changeSetId`，落 `.modu/audit/admin.jsonl`。
 *   6. **不跨库事务**：文件级 best-effort。所以回滚记录（`.modu/proposals/.applied/`）
 *      要落盘——没有它，「回滚」只能靠人回忆哪几个文件被改过。
 *
 * 谁调用：`modu change apply/rollback`（CLI）与 R3 的 `modu env promote`。
 * **驾驶舱不调用**：它的提案端点只写 `proposals/` 与 `audit/`（§6.1 硬约束 2）。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { advance, type ChangeItem, type ChangeSet } from "@modu/core/proposal/changeSet.ts";
import { resolveTarget, describeTarget } from "@modu/core/proposal/target.ts";
import { isPageSpecV2 } from "@modu/core/spec/types.ts";
import { parseChartsFile, parseMetricsFile } from "@modu/core/analytics/metrics.ts";

import { readEnvRegistry } from "./envs.ts";
import { countSuperAdmins, validateIamAuth, type IamFile } from "./iamWrite.ts";
import { readIamSourceConfig } from "./projectConfig.ts";
import {
  LOGIC_FILES,
  validateDatasourcesFile,
  validateApiFile,
  validateChartsFile,
  validateLogicFile,
  validateMenuFile,
  validateMetricsFile,
  validateModelsFile,
  validateSchedulesFile,
  validateThemeFile,
  type FileVerdict,
} from "./projectValidate.ts";
import { appendProposalAudit, hashOfFile, hashOfValue, readProposal, saveProposal } from "./proposalStore.ts";
// 目录布局的读取只此一份：应用器要在写盘前看见「同一 id 是否已经落在兄弟模块文件里」
import { LOGIC_KINDS, readKind, type LogicKind } from "./logicFiles.ts";
import { loadProjectModels } from "./logicService.ts";

export interface ApplyInput {
  /** 提案所在项目目录（提案始终随项目走；`--target uat` 只是写入落点不同） */
  projectDir: string;
  id: string;
  /** `prod` 或已登记的环境名 */
  target: string;
  actor: string;
  channel: "cli" | "mcp";
  dryRun?: boolean;
  /**
   * 逃生口：无有效判决也应用（落审计标记 `unverified`，必须显式传，不给默认值）。
   * 它存在的唯一理由是存量提案迁移——不是"软门禁"，系统默认仍然拒绝。
   */
  allowUnverified?: boolean;
  now?: () => Date;
}

export interface AppliedFile {
  target: string;
  kind: ChangeItem["kind"];
  /** 应用前备份文件（相对项目目录；新增文件时为 null） */
  backup: string | null;
  /** 应用后的内容摘要（回滚时校验「中途没人再改过」） */
  afterHash: string;
  created: boolean;
}

export interface ApplyRecord {
  changeSetId: string;
  target: string;
  targetDir: string;
  appliedAt: string;
  actor: string;
  files: AppliedFile[];
}

export interface ApplyResult {
  ok: boolean;
  status: number;
  problems: string[];
  applied: AppliedFile[];
  /** 失败时已恢复的项数（信息性；0 也要报） */
  rolledBack?: number;
  record?: ApplyRecord;
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

function appliedRecordFile(projectDir: string, id: string): string {
  return path.join(projectDir, ".modu", "proposals", ".applied", `${id}.json`);
}

export function readApplyRecord(projectDir: string, id: string): ApplyRecord | undefined {
  const file = appliedRecordFile(projectDir, id);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ApplyRecord;
  } catch {
    return undefined;
  }
}

function writeApplyRecord(projectDir: string, record: ApplyRecord): void {
  const file = appliedRecordFile(projectDir, record.changeSetId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/** 备份文件名：`.modu/.backup/<kind>/<时间戳>-<文件名>`（B4 约定的落点） */
function backupTarget(targetDir: string, item: ChangeItem, now: Date): string {
  const relative = path.join(".modu", ".backup", item.kind, `${stamp(now)}-${path.basename(item.target)}`);
  mkdirSync(path.dirname(path.join(targetDir, relative)), { recursive: true });
  copyFileSync(path.join(targetDir, item.target), path.join(targetDir, relative));
  return relative.split(path.sep).join("/");
}

function writeAtomic(absolute: string, content: string): void {
  mkdirSync(path.dirname(absolute), { recursive: true });
  const temp = `${absolute}.tmp-${stamp(new Date())}`;
  writeFileSync(temp, content, "utf8");
  renameSync(temp, absolute);
}

export function serialiseChangeItem(item: ChangeItem): string {
  // 字符串 = 原文（.mbel 之类），其它一律 JSON；末尾换行与仓库里其它配置文件一致
  const text = typeof item.after === "string" ? item.after : `${JSON.stringify(item.after, null, 2)}`;
  return text.endsWith("\n") ? text : `${text}\n`;
}

function auditApply(projectDir: string, entry: { action: string; actor: string; changeSetId: string; summary: string; result: "ok" | "rejected"; code: number; reason?: string; target: string; from?: string; to?: string }, now: Date): void {
  appendProposalAudit(projectDir, {
    ts: now.toISOString(),
    action: entry.action,
    actor: entry.actor,
    project: projectDir,
    entity: "proposal",
    entityId: entry.changeSetId,
    changeSetId: entry.changeSetId,
    ...(entry.from ? { from: entry.from } : {}),
    ...(entry.to ? { to: entry.to } : {}),
    summary: `${entry.summary}（target=${entry.target}）`,
    result: entry.result,
    code: entry.code,
    ...(entry.reason ? { reason: entry.reason.slice(0, 300) } : {}),
  });
}

/**
 * 按 kind 校验一项变更的内容（除 page / iam）。
 *
 * 每个 kind 绑死一个 target：这不是形式主义 —— `kind:"theme"` 写到 `.modu/menus.json`
 * 会让「内容校验」与「落点语义」对不上（校验器验的是主题，写进去的是菜单文件），
 * 而回滚按 target 记账，事后没人能从文件反推它当初被当成什么。
 *
 * 校验器全部来自 `projectValidate.ts`（与 `modu check` 同一实现）。
 * `switch` 写全 + `never` 兜底：`CHANGE_ITEM_KINDS` 将来加一类，这里编译不过，
 * 而不是悄悄落到「无校验」。
 */
function validateByKind(item: ChangeItem, targetDir: string): FileVerdict {
  const single = (file: string, verdict: FileVerdict): FileVerdict => {
    if (item.target !== `.modu/${file}`) {
      return { errors: [`kind=${item.kind} 的 target 只能是 .modu/${file}，收到 ${item.target}`], warnings: [] };
    }
    return verdict;
  };
  switch (item.kind) {
    case "logic": {
      const mono = LOGIC_FILES.find((file) => item.target === `.modu/${file}`);
      /*
       * 目录布局：target 可以是 `.modu/rules/<module>.json`（2026-11-20）。
       * 单文件校验只看自己，看不出「同一 id 落在两个模块文件里」——那正是拆分后最容易出现的
       * 坏状态（`modu check` 会红，但提案已经写盘）。所以把候选条目并进兄弟文件再验一遍
       * id 唯一性：应用器的承诺是「批准后写进去的一定过 check」。
       */
      const dirTarget = /^\.modu\/(rules|commands|machines|integrations)\/([^/]+\.json)$/u.exec(item.target);
      if (!mono && !dirTarget) {
        return {
          errors: [
            `kind=logic 的 target 只能是 .modu/{${LOGIC_FILES.join(",")}} 或 .modu/<rules|commands|machines|integrations>/<module>.json，收到 ${item.target}`,
          ],
          warnings: [],
        };
      }
      const kindName = mono ? mono.replace(/\.json$/u, "") : dirTarget![1];
      // 布局本身已坏（单文件与目录并存）时拒绝任何逻辑写入：先让人把并存收拾掉，
      // 否则这一笔会写进一半、并存态继续留着，下一次 `modu check` 才红。
      const state = (LOGIC_KINDS as readonly string[]).includes(kindName) ? readKind(targetDir, kindName as LogicKind) : undefined;
      if (state && state.problems.length > 0) return { errors: state.problems, warnings: [] };
      if (mono) return validateLogicFile(mono, item.after);
      const fileName = dirTarget![2];
      const verdict = validateLogicFile(`${kindName}.json`, item.after);
      if (verdict.errors.length > 0) return verdict;
      const afterList = Array.isArray(item.after)
        ? item.after
        : ((item.after as Record<string, unknown> | null)?.[kindName] as unknown[] | undefined) ?? [];
      const siblings = (state?.placement ?? []).filter((part) => part.file !== fileName).flatMap((part) => part.entries);
      const crossFile = validateLogicFile(`${kindName}.json`, [...siblings, ...afterList]);
      return {
        errors: crossFile.errors.filter((message) => message.includes("id 重复")),
        warnings: verdict.warnings,
      };
    }
    case "menu":
      return single("menus.json", validateMenuFile(item.after));
    case "datasource":
      return single("datasources.json", validateDatasourcesFile(item.after));
    case "model":
      return single("models.json", validateModelsFile(item.after));
    case "metric": {
      const verdict = single("metrics.json", validateMetricsFile(item.after));
      if (verdict.errors.length > 0) return verdict;
      /*
       * 指标变更可能让既有 charts.json 的引用失效（删了指标/维度、改了 x）。
       * 应用前把「既有图表」也过一遍同一校验器：批准后写进去的一定过 check。
       */
      const chartsFile = path.join(targetDir, ".modu", "charts.json");
      if (existsSync(chartsFile)) {
        try {
          const metrics = parseMetricsFile(item.after).metrics;
          const charts = parseChartsFile(JSON.parse(readFileSync(chartsFile, "utf8")), metrics);
          if (charts.errors.length > 0) {
            return {
              errors: charts.errors.map((message) => `既有 charts.json 将失效：${message}`),
              warnings: verdict.warnings,
            };
          }
        } catch (error) {
          return { errors: [`既有 charts.json 无法读取：${error instanceof Error ? error.message : String(error)}`], warnings: verdict.warnings };
        }
      }
      return verdict;
    }
    case "chart": {
      const metricsFile = path.join(targetDir, ".modu", "metrics.json");
      let metrics: ReturnType<typeof parseMetricsFile>["metrics"] = [];
      if (existsSync(metricsFile)) {
        try {
          metrics = parseMetricsFile(JSON.parse(readFileSync(metricsFile, "utf8"))).metrics;
        } catch {
          metrics = [];
        }
      }
      return single("charts.json", validateChartsFile(item.after, metrics));
    }
    case "api":
      return single("api.json", validateApiFile(item.after, loadProjectModels(targetDir)));
    case "theme":
      return single("theme.json", validateThemeFile(item.after));
    case "schedule":
      return single("schedules.json", validateSchedulesFile(item.after));
    case "page":
    case "iam":
      // 调用点单独处理：page 还要核 id 与文件名一致、iam 还要核超管兜底
      return { errors: [], warnings: [] };
    default: {
      const never: never = item.kind;
      return { errors: [`未登记的 kind：${String(never)}（CHANGE_ITEM_KINDS 加了一类但这里没接线）`], warnings: [] };
    }
  }
}

/**
 * 按 kind 校验提案内容（应用器与 `modu change verify` 共用同一份判定）。
 *
 * 返回值是「目标文件: 原因」的人话清单，空数组 = 全过。抽出来不是为了复用而复用：
 * `verify` 与 `apply` 必须是**同一个判断**，否则会出现「验过但应用不过」或更糟的反向。
 */
export function validateChangeItems(items: ChangeItem[], targetDir: string): string[] {
  const problems: string[] = [];
  for (const item of items) {
    if (item.kind === "page") {
      if (!isPageSpecV2(item.after)) {
        problems.push(`${item.target}: kind=page 的 after 不是 PageSpec v2（缺 version/id/root/elements）`);
        continue;
      }
      if (item.target.startsWith(".modu/specs/") && item.after.id !== path.basename(item.target, ".json")) {
        problems.push(`${item.target}: after.id（${item.after.id}）与目标文件名（${path.basename(item.target, ".json")}）不一致`);
      }
      continue;
    }
    if (item.kind === "iam") {
      if (item.target !== ".modu/iam.json") {
        problems.push(`${item.target}: kind=iam 的 target 只能是 .modu/iam.json`);
        continue;
      }
      const iamProblems = validateIamAuth(item.after);
      if (iamProblems.length > 0) {
        problems.push(`${item.target}: IAM 校验失败（与 modu admin iam set 同一实现）：${iamProblems.slice(0, 5).join("；")}`);
        continue;
      }
      if (countSuperAdmins(item.after as IamFile) === 0) {
        problems.push(`${item.target}: 提案里没有任何 super_admin 用户（超管兜底：LAST_SUPER_ADMIN 不允许）`);
      }
      continue;
    }
    // ---- 其余六类：先对 target，再用共用的纯校验器验 after
    const verdict = validateByKind(item, targetDir);
    for (const message of verdict.errors) problems.push(`${item.target}: ${message}`);
  }
  return problems;
}

/**
 * 应用一份提案。
 *
 * 状态准入：只接受 `approved`（`failed` 允许重试，由 `advance` 的状态机决定）。
 * 未批准的提案在这里被拒——这是「评审」与「执行」之间唯一的一道门。
 */
export function applyChangeSet(input: ApplyInput): ApplyResult {
  const now = input.now ?? (() => new Date());
  const projectDir = path.resolve(input.projectDir);

  const read = readProposal(projectDir, input.id);
  if (!read.ok || !read.changeSet) {
    return { ok: false, status: read.status, problems: read.problems, applied: [] };
  }
  if (read.problems.length > 0) {
    return { ok: false, status: 400, problems: read.problems, applied: [] };
  }
  const changeSet = read.changeSet;
  if (changeSet.status !== "approved" && changeSet.status !== "failed") {
    return {
      ok: false,
      status: 409,
      problems: [`提案状态是 ${changeSet.status}，只有 approved 才能应用（failed 可重试）`],
      applied: [],
    };
  }

  const { registry, problems: registryProblems } = readEnvRegistry(projectDir);
  if (registryProblems.length > 0) return { ok: false, status: 400, problems: registryProblems, applied: [] };
  const resolution = resolveTarget({ target: input.target, projectDir, envs: registry.envs });
  if (!resolution.ok) return { ok: false, status: 400, problems: resolution.problems, applied: [] };
  const targetDir = resolution.dir;
  if (!existsSync(path.join(targetDir, ".modu"))) {
    return { ok: false, status: 404, problems: [`目标目录不是 modu 项目：${targetDir}`], applied: [] };
  }

  /*
   * 授权数据源=db 时禁用 ChangeSet 的 iam kind（docs/requirements/iam-dual-source.md §4 #3，
   * 拍板 B1）：db 模式的授权是**数据**（随数据卷存活），不是「配置进镜像」的回滚模型能表达的。
   * 变更走 CLI/端点（`modu admin iam set` / `PUT /api/system/iam`），两者都有校验+备份+审计。
   */
  if (changeSet.items.some((item) => item.kind === "iam")) {
    const iamConfig = readIamSourceConfig(path.join(targetDir, ".modu"));
    if (iamConfig.source === "db") {
      auditApply(
        projectDir,
        {
          action: "changes.apply.precheck-failed",
          actor: input.actor,
          changeSetId: changeSet.id,
          summary: "iam kind 在 db 模式禁用",
          result: "rejected",
          code: 409,
          reason: "project.json iam.source=db",
          target: resolution.name,
        },
        now(),
      );
      return {
        ok: false,
        status: 409,
        problems: [
          "授权数据源是库（project.json iam.source=db）：iam 变更走 CLI / 端点（modu admin iam set / PUT /api/system/iam）",
          "    ChangeSet 的 iam kind 在 db 模式禁用——授权随数据卷存活，不走「配置进镜像」的回滚模型",
        ],
        applied: [],
      };
    }
  }

  /*
   * ---- 硬门禁（2026-11-25，交付闭环 P1）----
   * 判决是应用的第二个前置条件（第一个是 approved）。三种拒法各自对应一种事故：
   *   缺判决       → 「没验就上线」
   *   status 非 passed → 「验了没过还上线」
   *   afterHash 不符   → 「验完偷换内容」
   * 逃生口只有显式 `--allow-unverified`，且落审计 `changes.apply.unverified`——
   * 系统的默认永不放弃，放弃必须由人签字。
   */
  const expectedAfterHash = hashOfValue(changeSet.items);
  const verification = changeSet.verification;
  const verificationProblem = !verification
    ? "没有机器判决（verification）：先跑 `modu change verify --project <目录> --id <cs-...>`"
    : verification.status !== "passed"
      ? `机器判决为 ${verification.status}：先修内容再重新 verify`
      : verification.afterHash !== expectedAfterHash
        ? "判决与当前提案内容不符（验完之后内容被改过）：重新 verify"
        : undefined;
  if (verificationProblem) {
    if (!input.allowUnverified) {
      return {
        ok: false,
        status: 409,
        problems: [verificationProblem, "    确需人工担责时加 --allow-unverified（会落审计标记 changes.apply.unverified）"],
        applied: [],
      };
    }
    auditApply(
      projectDir,
      {
        action: "changes.apply.unverified",
        actor: input.actor,
        changeSetId: changeSet.id,
        summary: "无有效判决仍应用（--allow-unverified 显式逃生）",
        result: "ok",
        code: 200,
        reason: verificationProblem,
        target: input.target,
      },
      now(),
    );
  }

  // ---- 预检 0（2026-11-05，硬伤 #1）：kind:"page" 的 after 至少得是 PageSpec v2。
  // 两条写通道必须同源：MCP spec_apply 全量校验，提案通道此前只校验信封——坏 spec 会
  // 「批准了就照写」落进 .modu/specs/，页面树事后才标 broken。isPageSpecV2 来自
  // spec/types.ts（CORE_SERVER_SAFE 白名单内、零第三方依赖），先挡住结构性坏 spec；
  // 物料级校验（未知物料/未知属性）仍只在编排层 `npm run modu -- validate` 与 MCP `spec_apply`。
  // ---- 预检 0b（v2.11 ①）：kind:"iam" 的 after 复用 iamWrite 的唯一校验实现——
  // 悬空 roleId、无超管兜底在应用器被拒（LAST_SUPER_ADMIN 语义在提案通道不缺席）。
  // ---- 预检 0c（2026-11-11，契约稳定 P0 止血）：**其余六类 kind 此前完全不校验**。
  // 枚举里写着 page / logic / menu / datasource / model / theme / iam / schedule，
  // 而应用器只核 page 与 iam —— 菜单填一个不存在的 parentId、主题填 `#GGG`、
  // 模型删掉被命令引用的字段，都能「批准了就照写」。现在每一类都过一遍
  // `projectValidate.ts`（与 `modu check` 同一实现）。
  //
  // page 的**物料级**校验（未知物料 / 未知属性）刻意不在这里：那需要 `spec/catalog.ts`
  // 的全量契约 + zod，而 R6a/R6b 的边界纪律要求服务端只复用零依赖的纯模块（服务端二进制
  // 不背前端物料表）。物料级校验的落点是 `npm run modu -- validate`（编排层 CLI，带着完整
  // catalog）与 MCP 的 `spec_apply`；应用器守住「结构上不是 PageSpec v2」与「id 与文件名
  // 不一致」两类，其余交给发布前的 check。
  const specProblems = validateChangeItems(changeSet.items, targetDir);
  if (specProblems.length > 0) {
    auditApply(
      projectDir,
      {
        action: "changes.apply.precheck-failed",
        actor: input.actor,
        changeSetId: changeSet.id,
        summary: `${specProblems.length} 项内容未通过按 kind 校验（logic·menu·datasource·model·theme·schedule 结构 / page 结构 / iam 授权完整性）`,
        result: "rejected",
        code: 400,
        reason: specProblems.join("；"),
        target: resolution.name,
      },
      now(),
    );
    return {
      ok: false,
      status: 400,
      problems: [
        "应用前校验失败：提案里有内容通不过按 kind 的校验（应用器与 `modu check` 用的是同一批实现）",
        ...specProblems,
        "    处理：回驾驶舱修草稿，重新提交（每条错误都带目标文件与原因）",
      ],
      applied: [],
    };
  }

  // ---- 预检：全部项先验 beforeHash，一个不对就一项都不写
  const mismatches: string[] = [];
  for (const item of changeSet.items) {
    const actual = hashOfFile(targetDir, item.target);
    if (actual !== item.beforeHash) {
      mismatches.push(
        `${item.target}：期望 ${item.beforeHash ?? "（文件不存在）"}，实际 ${actual ?? "（文件不存在）"}`,
      );
    }
  }
  if (mismatches.length > 0) {
    auditApply(
      projectDir,
      {
        action: "changes.apply.precheck-failed",
        actor: input.actor,
        changeSetId: changeSet.id,
        summary: `${mismatches.length} 项 beforeHash 不匹配`,
        result: "rejected",
        code: 409,
        reason: mismatches.join("；"),
        target: resolution.name,
      },
      now(),
    );
    return {
      ok: false,
      status: 409,
      problems: [
        "应用前校验失败：目标文件在审批之后被改过（或提案本身就是按旧内容生成的）",
        ...mismatches,
        "    处理：在驾驶舱按当前内容重新提交一份提案，不要强行覆盖",
      ],
      applied: [],
    };
  }

  if (input.dryRun) {
    return {
      ok: true,
      status: 200,
      problems: [],
      applied: changeSet.items.map((item) => ({
        target: item.target,
        kind: item.kind,
        backup: null,
        afterHash: item.beforeHash ?? "",
        created: item.beforeHash === null,
      })),
    };
  }

  // ---- 顺序应用（记得先备份，逐项记下来供回滚）
  const applied: AppliedFile[] = [];
  try {
    for (const item of changeSet.items) {
      const absolute = path.join(targetDir, item.target);
      const existed = existsSync(absolute);
      const backup = existed ? backupTarget(targetDir, item, now()) : null;
      writeAtomic(absolute, serialiseChangeItem(item));
      applied.push({
        target: item.target,
        kind: item.kind,
        backup,
        // 应用后的摘要按**写进去的内容**算，便于回滚时确认「中途没人再改」
        afterHash: hashOfFile(targetDir, item.target) ?? "",
        created: !existed,
      });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const restored = rollbackFiles(targetDir, applied);
    const outcome = advance(read.raw, {
      action: "fail",
      by: input.actor,
      at: now().toISOString(),
      channel: input.channel,
    });
    if (outcome.ok) saveProposal(projectDir, outcome.changeSet);
    auditApply(
      projectDir,
      {
        action: "changes.apply.failed",
        actor: input.actor,
        changeSetId: changeSet.id,
        summary: `写到 ${applied.length + 1} 项时失败，已恢复 ${restored}/${applied.length} 项`,
        result: "rejected",
        code: 500,
        reason,
        target: resolution.name,
        from: changeSet.status,
        to: "failed",
      },
      now(),
    );
    return { ok: false, status: 500, problems: [`应用失败：${reason}`, `已恢复 ${restored}/${applied.length} 项`], applied, rolledBack: restored };
  }

  const record: ApplyRecord = {
    changeSetId: changeSet.id,
    target: resolution.name,
    targetDir,
    appliedAt: now().toISOString(),
    actor: input.actor,
    files: applied,
  };
  writeApplyRecord(projectDir, record);

  const outcome = advance(read.raw, {
    action: "apply",
    by: input.actor,
    at: now().toISOString(),
    channel: input.channel,
  });
  if (outcome.ok) saveProposal(projectDir, outcome.changeSet);

  auditApply(
    projectDir,
    {
      action: "changes.apply",
      actor: input.actor,
      changeSetId: changeSet.id,
      summary: `${applied.length} 项已写入 ${describeTarget(resolution)}`,
      result: "ok",
      code: 200,
      target: resolution.name,
      from: changeSet.status,
      to: "applied",
    },
    now(),
  );
  return { ok: true, status: 200, problems: [], applied, record };
}

/** 从备份恢复（返回恢复成功的项数）。恢复失败的不假装成功 */
function rollbackFiles(targetDir: string, files: AppliedFile[]): number {
  let restored = 0;
  for (const file of [...files].reverse()) {
    try {
      const absolute = path.join(targetDir, file.target);
      if (file.created) rmSync(absolute, { force: true });
      else if (file.backup) copyFileSync(path.join(targetDir, file.backup), absolute);
      restored += 1;
    } catch {
      // 保留现场：不删、不覆盖，交给人工
    }
  }
  return restored;
}

export interface RollbackResult {
  ok: boolean;
  status: number;
  problems: string[];
  restored: number;
}

/**
 * 回滚一份**已应用**（或失败）的提案。
 *
 * 三道前置：提案状态允许回滚、有应用记录、目标文件内容仍等于「当初写进去的」。
 * 最后一条尤其重要：如果应用之后有人手改过这个文件，回滚会把他改的东西一起抹掉。
 */
export function rollbackChangeSet(input: { projectDir: string; id: string; actor: string; reason?: string; now?: () => Date }): RollbackResult {
  const now = input.now ?? (() => new Date());
  const projectDir = path.resolve(input.projectDir);
  const read = readProposal(projectDir, input.id);
  if (!read.ok || !read.changeSet) return { ok: false, status: read.status, problems: read.problems, restored: 0 };
  const changeSet = read.changeSet as ChangeSet;
  if (changeSet.status !== "applied" && changeSet.status !== "failed") {
    return { ok: false, status: 409, problems: [`提案状态是 ${changeSet.status}，只有 applied / failed 能回滚`], restored: 0 };
  }
  const record = readApplyRecord(projectDir, input.id);
  if (!record) {
    return {
      ok: false,
      status: 409,
      problems: ["没有应用记录（.modu/proposals/.applied/ 里找不到）：不知道当初写了哪几个文件、备份在哪", "    这种情况只能靠 git 或 .modu/.backup/ 人工恢复"],
      restored: 0,
    };
  }

  const targetDir = record.targetDir;
  const drift = record.files.filter((file) => hashOfFile(targetDir, file.target) !== file.afterHash);
  if (drift.length > 0) {
    return {
      ok: false,
      status: 409,
      problems: [
        "以下文件在应用之后被改过，回滚会连带抹掉那些改动：",
        ...drift.map((file) => file.target),
        "    确认要丢弃请先人工备份，再用 git 恢复",
      ],
      restored: 0,
    };
  }

  const restored = rollbackFiles(targetDir, record.files);
  const outcome = advance(read.raw, {
    action: "rollback",
    by: input.actor,
    at: now().toISOString(),
    note: input.reason ?? "回滚",
  });
  if (outcome.ok) saveProposal(projectDir, outcome.changeSet);
  auditApply(
    projectDir,
    {
      action: "changes.rollback",
      actor: input.actor,
      changeSetId: changeSet.id,
      summary: `从备份恢复 ${restored}/${record.files.length} 项（target=${record.target}）`,
      result: "ok",
      code: 200,
      target: record.target,
      from: changeSet.status,
      to: "rolled_back",
    },
    now(),
  );
  return { ok: true, status: 200, problems: [], restored };
}
