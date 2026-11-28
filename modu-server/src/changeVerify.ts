/**
 * `modu change verify` —— 给一份提案打机器判决（交付闭环 P1 的硬门前置）。
 *
 * 判决不是状态：它不改变 ChangeSet 的状态机，只是往信封里写一段 `verification`，
 * 应用器据此判断「这份内容被机器看过、且看完没再被改」。状态机仍只回答「人批不批」。
 *
 * 与 `apply` 的分工（刻意不对称）：
 *   - `verify` 可以在 submitted / approved / failed 上跑（批准前就该验，批准后改内容也不该悄悄过）；
 *   - `apply` 要求 approved + 有效判决，两条前置各管一件事。
 *
 * 门禁集合（2026-11-26 起，不只是结构校验）：
 *   ① `change-verify`：按 kind 的**结构校验**（与 apply 同一份 `validateChangeItems`）；
 *   ② `check`：把提案写进**派生的一次性环境**后跑 `modu check`（跨文件引用：菜单/调度/模型/逻辑）；
 *   ③ `dsl-test`：同一份派生环境里跑 `modu test`（仅当项目有 `.modu/tests/`，不硬造空门禁）。
 *
 * 为什么必须派生：判决要回答的是「**写入之后**的项目还成不成立」。拿当前目录跑等于验旧内容，
 * 把提案直接写进真实目标又违反「验不落盘」。派生语义直接复用 `envs.ts`（只复制配置，
 * 不带数据/提案/审计），跑完即删、不进 `envs.json`——与预览共用同一套「一次性环境」边界。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveTarget } from "@modu/core/proposal/target.ts";
import type { ChangeItem, ChangeSetVerification } from "@modu/core/proposal/changeSet.ts";

import { serialiseChangeItem, validateChangeItems } from "./changeApply.ts";
import { collectCheckSections } from "./check.ts";
import { runDslTests } from "./dslTestCli.ts";
import { registerServerFeatureDeclarations } from "./enterpriseSurface.ts";
import { createEnv, readEnvRegistry } from "./envs.ts";
import { appendProposalAudit, hashOfValue, readProposal, saveProposal } from "./proposalStore.ts";
import { stampWorkItem } from "./workItems.ts";

export interface VerifyInput {
  projectDir: string;
  id: string;
  /** 判决所针对的落点（prod 或已登记环境名；与 apply 同一套解析） */
  target: string;
  actor: string;
  /** 可选：把提案挂到某个工作项（挂载只从无到有，已挂到别的工作项则拒） */
  workItemId?: string;
  now?: () => Date;
}

export interface VerifyResult {
  ok: boolean;
  status: number;
  problems: string[];
  verification?: ChangeSetVerification;
}

const VERIFIABLE_STATUS = new Set(["submitted", "approved", "failed"]);

/** 项目里有没有 DSL 测试工件（空目录/无目录都算没有）。 */
function hasTestWork(projectDir: string): boolean {
  const dir = path.join(projectDir, ".modu", "tests");
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

interface GateSuite {
  gates: ChangeSetVerification["gates"];
  problems: string[];
}

/**
 * 在派生的一次性环境里跑 `check` / `dsl-test`。
 *
 * DSN 环境变量在区间内摘除：派生目录只该有自己的 PGlite。否则「验证」会连到真实库，
 * 变成对生产数据的读写——而验证的全部承诺就是「只读、不碰真实目标」。
 */
async function runGateSuite(targetDir: string, items: ChangeItem[]): Promise<GateSuite> {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "modu-verify-"));
  const savedDsn = process.env.MODU_PG_DSN;
  const savedTemplate = process.env.MODU_PG_DSN_TEMPLATE;
  try {
    const derived = createEnv({ projectDir: targetDir, name: "verify", targetDir: scratch, scratch: true });
    if (!derived.ok || !derived.envDir) throw new Error(`派生验证环境失败：${derived.problems.join("；")}`);
    delete process.env.MODU_PG_DSN;
    delete process.env.MODU_PG_DSN_TEMPLATE;

    // 把提案写进派生的项目（与 apply 同一个序列化函数，避免「验的和写的不是同一份字节」）
    for (const item of items) {
      const absolute = path.join(scratch, item.target);
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, serialiseChangeItem(item), "utf8");
    }

    const gates: ChangeSetVerification["gates"] = [];
    const problems: string[] = [];

    /*
     * feature 声明必须已注册（cli.ts 在启动期做，但直调 verify 的载体不一定做过）。
     * 不注册时 `check` 会把 manifest 的默认 feature 报成 FEATURE_NOT_BUILT，判决假红。
     * 本函数幂等（hasFeature 守卫），重复调用安全。
     */
    await registerServerFeatureDeclarations();

    const sections = await collectCheckSections(scratch);
    const checkErrors = sections.flatMap((section) => section.errors);
    gates.push({ id: "check", status: checkErrors.length === 0 ? "passed" : "failed" });
    for (const message of checkErrors.slice(0, 20)) problems.push(`check：${message}`);

    if (hasTestWork(scratch)) {
      const tested = await runDslTests(scratch);
      gates.push({ id: "dsl-test", status: tested.ok ? "passed" : "failed" });
      if (!tested.ok) {
        for (const loadError of tested.project.loadErrors.slice(0, 10)) {
          problems.push(`dsl-test：${loadError.file} 装载失败：${loadError.error}`);
        }
        for (const file of tested.results) {
          for (const message of file.errors.slice(0, 5)) problems.push(`dsl-test：${file.file}：${message}`);
          for (const testCase of file.cases) {
            if (!testCase.pass) problems.push(`dsl-test：${file.file} 用例失败：${testCase.name}`);
          }
        }
      }
    }

    return { gates, problems };
  } finally {
    if (savedDsn === undefined) delete process.env.MODU_PG_DSN;
    else process.env.MODU_PG_DSN = savedDsn;
    if (savedTemplate === undefined) delete process.env.MODU_PG_DSN_TEMPLATE;
    else process.env.MODU_PG_DSN_TEMPLATE = savedTemplate;
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function verifyChangeSet(input: VerifyInput): Promise<VerifyResult> {
  const now = input.now ?? (() => new Date());
  const projectDir = path.resolve(input.projectDir);

  const read = readProposal(projectDir, input.id);
  if (!read.ok || !read.changeSet) return { ok: false, status: read.status, problems: read.problems };
  if (read.problems.length > 0) return { ok: false, status: 400, problems: read.problems };

  const changeSetDirect = read.changeSet;
  if (!VERIFIABLE_STATUS.has(changeSetDirect.status)) {
    return {
      ok: false,
      status: 409,
      problems: [
        `提案状态是 ${changeSetDirect.status}，只有 submitted / approved / failed 能验`,
        "    draft 先提交（驾驶舱 / MCP），applied 与 rolled_back 已经是历史",
      ],
    };
  }

  let changeSet = changeSetDirect;
  if (input.workItemId) {
    const stamped = stampWorkItem(projectDir, changeSet, input.workItemId);
    if (!stamped.ok || !stamped.changeSet) return { ok: false, status: 409, problems: stamped.problems };
    changeSet = stamped.changeSet;
  }

  const { registry, problems: registryProblems } = readEnvRegistry(projectDir);
  if (registryProblems.length > 0) return { ok: false, status: 400, problems: registryProblems };
  const resolution = resolveTarget({ target: input.target, projectDir, envs: registry.envs });
  if (!resolution.ok) return { ok: false, status: 400, problems: resolution.problems };
  const targetDir = resolution.dir;
  if (!existsSync(path.join(targetDir, ".modu"))) {
    return { ok: false, status: 404, problems: [`目标目录不是 modu 项目：${targetDir}`] };
  }

  const structuralProblems = validateChangeItems(changeSet.items, targetDir);
  const structuralStatus: "passed" | "failed" = structuralProblems.length === 0 ? "passed" : "failed";

  let gateProblems = structuralProblems;
  let gateResults: ChangeSetVerification["gates"] = [];
  if (structuralProblems.length === 0) {
    try {
      const outcome = await runGateSuite(targetDir, changeSet.items);
      gateResults = outcome.gates;
      gateProblems = outcome.problems;
    } catch (error) {
      // 门禁基础设施失败 ≠ 内容不合格：不写判决（否则会留一份「failed」冒充内容结论）
      return {
        ok: false,
        status: 500,
        problems: [`门禁执行失败（未写判决，提案保持原状）：${error instanceof Error ? error.message : String(error)}`],
      };
    }
  }

  const gates: ChangeSetVerification["gates"] = [{ id: "change-verify", status: structuralStatus }, ...gateResults];
  const status: "passed" | "failed" = gateProblems.length === 0 ? "passed" : "failed";
  const verification: ChangeSetVerification = {
    afterHash: hashOfValue(changeSet.items),
    status,
    gates,
    at: now().toISOString(),
    // 判决只能由本机载体产出：MCP 侧还没有 verify 工具（加了才有 "mcp"，见 changeSet.ts）
    by: "cli",
  };

  saveProposal(projectDir, { ...changeSet, verification });
  appendProposalAudit(projectDir, {
    ts: verification.at,
    action: "changes.verify",
    actor: input.actor,
    project: projectDir,
    entity: "proposal",
    entityId: changeSet.id,
    changeSetId: changeSet.id,
    from: changeSet.status,
    to: changeSet.status,
    summary: `机器判决 ${status}（${gateProblems.length} 项问题；门禁 ${gates.map((gate) => `${gate.id}:${gate.status}`).join("、")}；target=${resolution.name}）`,
    result: status === "passed" ? "ok" : "rejected",
    code: status === "passed" ? 200 : 400,
    ...(gateProblems.length > 0 ? { reason: gateProblems.slice(0, 10).join("；").slice(0, 300) } : {}),
  });

  return {
    ok: status === "passed",
    status: status === "passed" ? 200 : 400,
    problems: gateProblems.length > 0 ? gateProblems : [],
    verification,
  };
}
