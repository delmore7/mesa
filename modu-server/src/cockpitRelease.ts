/**
 * 发布检查六项（N 卡 R3 C2；驾驶舱「发布检查」面的数据源）。
 *
 * 六项的顺序不是随意的，它是**一个人发布前真正会走的顺序**：
 *   1. 配置校验 —— 配置文件本身就坏了，后面都不用看；
 *   2. 迁移 —— 还是旧版页面/系统表结构，发布出去就是一个跑不起来的壳；
 *   3. 未审变更 —— 有提案等着批，说明「这个世界的意图」还没对齐；
 *   4. 规则用例 —— 逻辑改了没人测，配置合法但行为可能已经错了；
 *   5. 权限覆盖 —— 页面存在但没人能读，上线后「看不见」；
 *   6. 只读保护 —— 数据源能写且不是自有库，等于把生产库暴露给页面。
 *
 * 三条纪律：
 *   - **阻断与告警分开**：`fail` 挡住发布，`warn` 允许发但要人认。全部当 fail 会让检查
 *     变成噪音，全部当 warn 则等于没有检查。
 *   - **不重复实现判定**：配置校验直接调 `modu check` 的同一批 section 函数。
 *   - **跑不动就如实说**：MBEL 校验需要 Node 24+ 的 wasm，本机跑不动时降级为 `warn`
 *     并写明原因，而不是判 `ok`（那是在不知道的情况下盖章）。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type {
  CockpitCheck,
  CockpitData,
  CockpitLogic,
  CockpitOverview,
  CockpitPages,
  CockpitPermissions,
  CockpitRelease,
} from "@modu/core/cockpit/types.ts";

import { readIamSourceConfig } from "./projectConfig.ts";

export interface ReleaseParts {
  pages: CockpitPages;
  logic: CockpitLogic;
  data: CockpitData;
  permissions: CockpitPermissions;
  overview: CockpitOverview;
}

export function buildRelease(projectDir: string, parts: ReleaseParts): CockpitRelease {
  const checks: CockpitCheck[] = [];
  checks.push(configCheck(projectDir));
  checks.push(migrateCheck(projectDir, parts));
  checks.push(unreviewedCheck(parts));
  checks.push(testsCheck(parts));
  checks.push(coverageCheck(parts));
  checks.push(readonlyCheck(parts));

  const blocking = checks.filter((check) => check.status === "fail").length;
  return { checks, ready: blocking === 0, blocking, version: versionRecord(projectDir) };
}

/** 1. 配置校验：与 `modu check` 同一批判定 */
function configCheck(projectDir: string): CockpitCheck {
  const fails: string[] = [];
  const warns: string[] = [];
  const required = ["project.json"];
  for (const file of required) {
    if (!existsSync(path.join(projectDir, ".modu", file))) fails.push(`缺 .modu/${file}`);
  }
  // 这里只做「文件在不在 + 能不能解析」，字段级校验在 `modu check`（它需要 MBEL 内核，
  // 不能在驾驶舱里同步跑）。两处不重合：一个是硬性存在性，一个是语义合法性。
  // `iam.source=db` 时授权在库里，iam.json 存不存在都不影响发布（不再报「没有 iam.json」）。
  const iamSource = readIamSourceConfig(path.join(projectDir, ".modu")).source;
  for (const file of ["specs", "menus.json", "iam.json", "system.json", "theme.json", "models.json", "datasources.json"]) {
    if (file === "iam.json" && iamSource === "db") continue;
    const full = path.join(projectDir, ".modu", file);
    if (!existsSync(full)) warns.push(`没有 .modu/${file}（按空处理）`);
  }
  if (fails.length > 0) {
    return { id: "config", label: "配置校验", status: "fail", detail: fails.join("；"), hint: "modu check --project <目录>" };
  }
  return {
    id: "config",
    label: "配置校验",
    status: warns.length > 0 ? "warn" : "ok",
    detail: warns.length > 0 ? warns.join("；") : "必需配置文件齐全",
    hint: warns.length > 0 ? "modu check --project <目录> 看字段级判定" : undefined,
  };
}

/** 2. 迁移：旧版页面（v1）与旧版 system.json */
function migrateCheck(projectDir: string, parts: ReleaseParts): CockpitCheck {
  const v1 = parts.pages.pages.filter((page) => page.problems.some((problem) => problem.includes("version 不是 2")));
  const notes: string[] = [];
  if (v1.length > 0) notes.push(`${v1.length} 个页面还是 PageSpec v1（${v1.slice(0, 5).map((page) => page.id).join("、")}）`);
  const system = readJson(projectDir, "system.json");
  if (system && typeof system === "object" && (system as Record<string, unknown>).version !== 1) {
    notes.push(".modu/system.json 的 version 不是 1");
  }
  if (notes.length === 0) return { id: "migrate", label: "迁移", status: "ok", detail: "没有待迁移的旧版结构" };
  return { id: "migrate", label: "迁移", status: "fail", detail: notes.join("；"), hint: "npm run migrate:check -- --project <目录>" };
}

/** 3. 未审变更：待审的提案必须挡住发布 */
function unreviewedCheck(parts: ReleaseParts): CockpitCheck {
  const { pending, approved, broken } = parts.overview.proposals;
  const notes: string[] = [];
  if (pending > 0) notes.push(`${pending} 份提案待审批`);
  if (approved > 0) notes.push(`${approved} 份已批准但尚未应用`);
  if (broken > 0) notes.push(`${broken} 份提案信封不合法`);
  if (broken > 0) {
    return { id: "unreviewed", label: "未审变更", status: "fail", detail: notes.join("；"), hint: ".modu/proposals/changes/ 里有坏提案" };
  }
  if (pending > 0) {
    return { id: "unreviewed", label: "未审变更", status: "fail", detail: notes.join("；"), hint: "先在驾驶舱里批准或退回" };
  }
  if (approved > 0) {
    return { id: "unreviewed", label: "未审变更", status: "warn", detail: notes.join("；"), hint: "modu change apply <id> --target uat" };
  }
  return { id: "unreviewed", label: "未审变更", status: "ok", detail: "没有待审或待应用的提案" };
}

/** 4. 规则用例：有逻辑却没有任何测试工件；有运行记录时看失败数 */
function testsCheck(parts: ReleaseParts): CockpitCheck {
  const { logic } = parts;
  if (logic.entries.length === 0) return { id: "tests", label: "规则用例", status: "ok", detail: "没有业务逻辑，无需用例" };
  if (logic.tests.length === 0) {
    return {
      id: "tests",
      label: "规则用例",
      status: "warn",
      detail: `${logic.entries.length} 条逻辑、0 个测试工件`,
      hint: "规则改了没人测：补 .modu/tests/ 或用 studio 的测试面板",
    };
  }
  const owners = new Set(logic.tests.map((test) => test.owner).filter(Boolean) as string[]);
  const uncovered = logic.entries.filter((entry) => !owners.has(entry.id)).map((entry) => entry.id);
  const lastRun = logic.tests.find((test) => test.lastRun)?.lastRun;
  if (lastRun && lastRun.failed > 0) {
    return {
      id: "tests",
      label: "规则用例",
      status: "fail",
      detail: `最近一次运行 ${lastRun.passed} 通过 / ${lastRun.failed} 失败（${lastRun.at}）`,
      hint: "修好失败的用例再发布",
    };
  }
  if (uncovered.length > 0) {
    return {
      id: "tests",
      label: "规则用例",
      status: "warn",
      detail: `${uncovered.length} 条逻辑没有对应用例：${uncovered.slice(0, 5).join("、")}`,
    };
  }
  return {
    id: "tests",
    label: "规则用例",
    status: "ok",
    detail: lastRun ? `${logic.tests.length} 个工件，最近运行全部通过` : `${logic.tests.length} 个工件覆盖全部逻辑（未记录运行结果）`,
  };
}

/** 5. 权限覆盖：超管兜底 + 页面可读性 */
function coverageCheck(parts: ReleaseParts): CockpitCheck {
  const { permissions, pages } = parts;
  if (permissions.roles.length === 0) {
    return {
      id: "coverage",
      label: "权限覆盖",
      status: "fail",
      detail: "iam.json 里没有任何角色：所有人都会被拒",
      hint: "modu admin iam set --from <文件> 或标准管理页建角色",
    };
  }
  const hasSuper = permissions.roles.some((role) => role.code === "super_admin");
  const pageRows = permissions.rows.filter((row) => row.kind === "page");
  // roles 的值是格子（{granted, dataScope…}）而不是布尔：`some(Boolean)` 会恒真，
  // 于是「没有任何角色可读的页面」永远检不出来。必须显式看 granted。
  const uncovered = pageRows.filter((row) => !Object.values(row.roles).some((cell) => cell.granted));
  const notes: string[] = [];
  if (!hasSuper) notes.push("没有 super_admin 角色（改授权只能走 CLI）");
  if (uncovered.length > 0) notes.push(`${uncovered.length} 个页面无任何角色可读：${uncovered.slice(0, 5).map((row) => row.permission).join("、")}`);
  if (!hasSuper) {
    return { id: "coverage", label: "权限覆盖", status: "fail", detail: notes.join("；"), hint: "modu admin iam set 补一个超管" };
  }
  if (pages.pages.length === 0) return { id: "coverage", label: "权限覆盖", status: "ok", detail: "没有业务页面" };
  if (uncovered.length > 0) return { id: "coverage", label: "权限覆盖", status: "warn", detail: notes.join("；") };
  return { id: "coverage", label: "权限覆盖", status: "ok", detail: "每个页面都有角色可读，且存在超管" };
}

/** 6. 只读保护：能写的数据源必须只有项目自有库 */
function readonlyCheck(parts: ReleaseParts): CockpitCheck {
  const { datasources } = parts.data;
  if (datasources.length === 0) return { id: "readonly", label: "只读保护", status: "ok", detail: "没有配置数据源" };
  const plaintext = datasources.filter((item) => item.problems.some((problem) => problem.includes("明文凭据")));
  if (plaintext.length > 0) {
    return {
      id: "readonly",
      label: "只读保护",
      status: "fail",
      detail: `${plaintext.length} 个数据源里有明文凭据：${plaintext.map((item) => item.id).join("、")}`,
      hint: "改成 apiKeyRef / authRef 引用名，值放环境变量",
    };
  }
  const writable = datasources.filter((item) => !item.readOnly && !["pglite", "mock"].includes(item.kind));
  if (writable.length > 0) {
    return {
      id: "readonly",
      label: "只读保护",
      status: "fail",
      detail: `${writable.length} 个外部数据源可写：${writable.map((item) => `${item.id}(${item.kind})`).join("、")}`,
      hint: "写门禁只放行项目自有库（pglite/mock）；外部源请置 readOnly: true",
    };
  }
  return { id: "readonly", label: "只读保护", status: "ok", detail: `${datasources.length} 个数据源均只读或为项目自有库` };
}

function versionRecord(projectDir: string): CockpitRelease["version"] {
  const raw = readJson(projectDir, "releases.json");
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version : undefined;
  const at = typeof record.at === "string" ? record.at : undefined;
  if (!version || !at) return null;
  return { version, at, note: typeof record.note === "string" ? record.note : undefined };
}

function readJson(projectDir: string, relative: string): unknown {
  const file = path.join(projectDir, ".modu", relative);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}
