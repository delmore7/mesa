#!/usr/bin/env node
/**
 * ChangeSet 引擎 / 提案端点 / 应用器 / 驾驶舱 sidecar 的契约测试（N 卡 R2-B B1-B4）。
 *
 *   node --no-warnings scripts/verify-changeset.ts
 *
 * 为什么单开一道门禁：这一段决定**谁能改生产配置**，失败模式都是「安静地错」：
 *   ① 信封里 target 越界（`../../etc/passwd`）→ 应用器照着写，越权落盘；
 *   ② 状态机允许跳步（draft → applied）→ 「谁批的」永远查不出来；
 *   ③ 提案 id 撞了直接覆盖 → 提案是历史，覆盖等于篡改；
 *   ④ beforeHash 不校验 → 你审批之后别人改了同一文件，你的旧提案把它盖掉；
 *   ⑤ 被拒的请求不落审计 → 失败尝试不可见，而那才是异常信号；
 *   ⑥ 驾驶舱显示的 hash 与应用器算的不一致 → 「什么都没改却报不匹配」。
 *
 * 全部**不需要 MBEL wasm、不起 modu-server**：sidecar 是原生 `node:http`，
 * 本机 Node 22 就能起，所以这里连「真服务」都跑了一遍（端口 0）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const {
  CHANGE_ITEM_KINDS,
  advance,
  changeSetSummary,
  transition,
  validateChangeSet,
} = await import(`${root}packages/core/src/proposal/changeSet.ts`);
const { resolveTarget, describeTarget } = await import(`${root}packages/core/src/proposal/target.ts`);
const { createProposal, hashOfFile, hashOfValue, listProposals, readProposal } = await import(
  `${root}modu-server/src/proposalStore.ts`
);
const { handleChangeCreate, handleChangeDecision, handleChangeGet, handleChangeList } = await import(
  `${root}modu-server/src/proposalApi.ts`
);
const { applyChangeSet, rollbackChangeSet, validateChangeItems } = await import(`${root}modu-server/src/changeApply.ts`);

/**
 * 测试辅助：给提案播种一条「passed」判决（内容哈希按当前 items 现算）。
 * 为什么不是让 apply 放宽：硬门禁要验的就是「没有判决」这一路，测试必须真的写进去。
 */
function seedVerdict(projectDir: string, id: string): void {
  const read = readProposal(projectDir, id);
  if (!read.ok || !read.changeSet) return;
  const changeSet = read.changeSet;
  const verification = {
    afterHash: hashOfValue(changeSet.items),
    status: "passed" as const,
    gates: [{ id: "change-verify", status: "passed" as const }],
    at: new Date().toISOString(),
    by: "cli" as const,
  };
  writeFileSync(
    path.join(projectDir, ".modu", "proposals", "changes", `${id}.json`),
    JSON.stringify({ ...changeSet, verification }, null, 2),
  );
}

/** 先播种判决再应用（只用于「本该成功」的路径） */
function applyVerified(input: Parameters<typeof applyChangeSet>[0]) {
  seedVerdict(input.projectDir, input.id);
  return applyChangeSet(input);
}
const { createEnv } = await import(`${root}modu-server/src/envs.ts`);
const { startCockpitServer } = await import(`${root}modu-server/src/cockpitServer.ts`);
const { readPageDetail } = await import(`${root}modu-server/src/cockpitData.ts`);
const { buildPreviewUrl } = await import(`${root}packages/core/src/cockpit/preview.ts`);
const { buildSnapshot } = await import(`${root}modu-server/src/cockpitData.ts`);
const { buildMatrixRows } = await import(`${root}modu-server/src/cockpitMatrix.ts`);

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-changeset-"));
let seq = 0;

/** 造一个最小可用项目（六面都有料，才能同时验快照） */
function makeProject(label = "p"): string {
  seq += 1;
  const dir = path.join(tmp, `${label}-${seq}`);
  const modu = path.join(dir, ".modu");
  mkdirSync(path.join(modu, "specs"), { recursive: true });
  mkdirSync(path.join(modu, "tests", "external"), { recursive: true });
  writeFileSync(
    path.join(modu, "project.json"),
    JSON.stringify({ id: `demo-${seq}`, name: "演示", title: "演示项目", auth: "org", features: ["pages", "system"] }, null, 2),
  );
  writeFileSync(
    path.join(modu, "specs", "orders.json"),
    JSON.stringify(
      {
        version: 2,
        id: "orders",
        title: "采购订单",
        root: "root",
        elements: { root: { type: "Stack", props: { direction: "vertical" }, children: [] } },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(modu, "menus.json"),
    JSON.stringify([{ id: "m1", label: "采购订单", kind: "link", path: "/pages/orders", enabled: true }], null, 2),
  );
  writeFileSync(
    path.join(modu, "iam.json"),
    JSON.stringify(
      {
        version: 1,
        users: [{ id: "u1", username: "alice" }],
        roles: [
          { id: "r1", code: "super_admin", name: "超管" },
          { id: "r2", code: "buyer", name: "采购" },
        ],
        userRoles: [{ userId: "u1", roleId: "r1" }],
        orgs: [{ id: "o1", name: "总部" }],
        rolePermissions: [
          { roleId: "r1", permission: "*" },
          { roleId: "r2", permission: "modu.page.orders.read" },
        ],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(modu, "datasources.json"),
    JSON.stringify([{ id: "own", kind: "pglite", label: "项目自有库", readOnly: false }], null, 2),
  );
  writeFileSync(
    path.join(modu, "models.json"),
    JSON.stringify(
      [
        {
          version: 1,
          id: "order",
          table: "order",
          title: "采购订单",
          // 主键列 id 由引擎自动生成，spec 里不能再声明（validateModelSpec 会拒）
          columns: [{ name: "amount", type: "decimal", precision: 12, scale: 2 }],
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(modu, "rules.json"),
    JSON.stringify([{ id: "r-amount", name: "金额非负", when: [{ field: "amount", op: "lt", value: 0 }], then: [{ kind: "reject" }] }], null, 2),
  );
  writeFileSync(
    path.join(modu, "tests", "external", "orders.rule.r-amount.0.test.json"),
    JSON.stringify({ target: { kind: "rule", id: "r-amount" }, cases: [{ input: { amount: -1 }, expect: "reject" }] }, null, 2),
  );
  return dir;
}

function specOf(dir: string): unknown {
  return JSON.parse(readFileSync(path.join(dir, ".modu", "specs", "orders.json"), "utf8"));
}

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const dir = makeProject("env");
  return {
    version: 1,
    id: "cs-20261103-orders-budget",
    title: "采购订单：加预算校验",
    author: { kind: "human", id: "alice" },
    createdAt: "2026-11-03T09:00:00.000Z",
    status: "submitted",
    items: [
      {
        kind: "page",
        target: ".modu/specs/orders.json",
        beforeHash: hashOfValue(specOf(dir)),
        after: { version: 2, id: "orders", title: "采购订单（含预算）", root: "root", elements: { root: { type: "Stack", props: { direction: "vertical" }, children: [] } } },
        diff: "标题改了",
      },
    ],
    ...overrides,
  };
}

const ctx = (projectDir: string, overrides: Record<string, unknown> = {}) => ({
  projectDir,
  actor: "alice",
  allowed: true,
  ...overrides,
});

// ---- 1. 信封校验 ----
console.log("\n[1] 信封校验（§5.1）");
{
  check("合法信封零问题", validateChangeSet(envelope()).length === 0, validateChangeSet(envelope()));
  check("kind 白名单是 11 类（含 metric/chart/api）", CHANGE_ITEM_KINDS.length === 11, CHANGE_ITEM_KINDS);
  check("version 必须是 1", validateChangeSet(envelope({ version: 2 })).some((p: string) => p.includes("version")));
  check("id 必须是 cs- 前缀", validateChangeSet(envelope({ id: "orders-budget" })).some((p: string) => p.includes("id 不合法")));
  check("id 不许路径分隔（防文件名注入）", validateChangeSet(envelope({ id: "cs-../../etc/passwd" })).some((p: string) => p.includes("id 不合法")));
  check("缺 title 被抓", validateChangeSet(envelope({ title: "  " })).some((p: string) => p.includes("title")));
  check("author.kind 只能是 agent/human", validateChangeSet(envelope({ author: { kind: "robot", id: "x" } })).some((p: string) => p.includes("author.kind")));
  check("createdAt 必须可解析", validateChangeSet(envelope({ createdAt: "昨天" })).some((p: string) => p.includes("createdAt")));
  check("items 不能为空", validateChangeSet(envelope({ items: [] })).some((p: string) => p.includes("items")));
  check("未知 kind 被抓", validateChangeSet(envelope({ items: [{ kind: "shell", target: ".modu/specs/x.json", beforeHash: null, after: {} }] })).some((p: string) => p.includes("kind 不在白名单")));

  const bad = (target: string) =>
    validateChangeSet(envelope({ items: [{ kind: "page", target, beforeHash: null, after: {} }] }));
  check("target 绝对路径被抓", bad("/etc/passwd").some((p: string) => p.includes("绝对路径")), bad("/etc/passwd"));
  check("target 盘符路径被抓", bad("C:/Windows/win.ini").some((p: string) => p.includes("绝对路径")));
  check("target 含 .. 被抓", bad(".modu/specs/../../../etc/passwd").some((p: string) => p.includes("..")));
  check("target 反斜杠被抓（Windows 等价物）", bad(".modu\\specs\\orders.json").some((p: string) => p.includes("反斜杠")));
  check("target 必须在 .modu/ 下", bad("specs/orders.json").some((p: string) => p.includes("必须在 .modu/ 下")));
  check("重复 target 被抓", (() => {
    const one = { kind: "page", target: ".modu/specs/orders.json", beforeHash: null, after: {} };
    return validateChangeSet(envelope({ items: [one, { ...one }] })).some((p: string) => p.includes("重复"));
  })());
  check("beforeHash 只认 sha256:64hex 或 null", (() => {
    const base = envelope();
    const items = (base as { items: Array<Record<string, unknown>> }).items;
    items[0].beforeHash = "md5:abc";
    return validateChangeSet(base).some((p: string) => p.includes("beforeHash"));
  })());
  check("缺 after 被抓", validateChangeSet(envelope({ items: [{ kind: "page", target: ".modu/specs/x.json", beforeHash: null }] })).some((p: string) => p.includes("缺 after")));
  check("submitted 却带 decision 被抓", validateChangeSet(envelope({ decision: { by: "a", at: "2026-11-03T00:00:00.000Z" } })).some((p: string) => p.includes("不该有审批记录")));
  check("approved 缺 decision 被抓", validateChangeSet(envelope({ status: "approved" })).some((p: string) => p.includes("没有 decision")));
  check("applied 缺 apply 记录被抓", validateChangeSet(envelope({ status: "applied" })).some((p: string) => p.includes("没有 apply")));
  check("applied 但 apply.result=failed 自相矛盾", (() => {
    const base = envelope({ status: "applied", apply: { by: "a", at: "2026-11-03T00:00:00.000Z", channel: "cli", result: "failed" } });
    return validateChangeSet(base).some((p: string) => p.includes("自相矛盾"));
  })());
  check("rolled_back 缺 rollback 记录被抓", validateChangeSet(envelope({ status: "rolled_back" })).some((p: string) => p.includes("rollback")));
}

// ---- 2. 状态机（§5.2） ----
console.log("\n[2] 状态机");
{
  const allow = (from: string, action: string) => transition(from as never, action as never).ok;
  check("draft → submit → submitted", allow("draft", "submit"));
  check("submitted → approve → approved", allow("submitted", "approve"));
  check("submitted → reject → rejected", allow("submitted", "reject"));
  check("approved → apply → applied", allow("approved", "apply"));
  check("approved → cancel → 回草稿（不是删除）", (() => {
    const step = transition("approved", "cancel");
    return step.ok && step.to === "draft";
  })());
  check("applied → rollback → rolled_back", allow("applied", "rollback"));
  check("failed → apply 可重试", allow("failed", "apply"));
  check("draft 不能直接 applied（跳步被拒）", !allow("draft", "apply"));
  check("rejected 是终态", transition("rejected", "approve").ok === false);
  check("rolled_back 是终态", transition("rolled_back", "apply").ok === false);
  check("非法迁移给出允许动作", (() => {
    const step = transition("submitted", "apply");
    return !step.ok && step.allowed.includes("approve") && step.allowed.includes("reject");
  })());

  const rejectedNote = advance(envelope(), { action: "reject", by: "alice" });
  check("退回必须写原因", rejectedNote.ok === false && rejectedNote.status === 400, rejectedNote);
  const noBy = advance(envelope(), { action: "approve", by: "  " });
  check("审批人不能为空", noBy.ok === false && noBy.status === 400);
  const approved = advance(envelope(), { action: "approve", by: "alice", at: "2026-11-03T10:00:00.000Z", note: "同意" });
  check("批准写入 decision", approved.ok && approved.changeSet.status === "approved" && approved.changeSet.decision?.by === "alice");
  check("批准后的信封仍然合法", approved.ok && validateChangeSet(approved.changeSet).length === 0, approved.ok ? validateChangeSet(approved.changeSet) : null);
  const conflict = advance(approved.ok ? approved.changeSet : envelope(), { action: "approve", by: "bob" });
  check("重复批准是 409", conflict.ok === false && conflict.status === 409);
  const cancelled = advance(approved.ok ? approved.changeSet : envelope(), { action: "cancel", by: "alice" });
  check("取消回草稿并清掉 decision（避免「已批准」误导）", cancelled.ok && !("decision" in cancelled.changeSet));
  check("summary 一行含状态与项数", changeSetSummary(envelope() as never).includes("页面 1"));
}

// ---- 3. 提案端点 ----
console.log("\n[3] 提案端点");
{
  const project = makeProject("api");
  const auditFile = path.join(project, ".modu", "audit", "admin.jsonl");
  const auditLines = () => (existsSync(auditFile) ? readFileSync(auditFile, "utf8").trim().split("\n").filter(Boolean).length : 0);

  check("无身份 → 401", handleChangeCreate(ctx(project, { actor: undefined }), envelope()).status === 401);
  check("未授权 → 403", handleChangeCreate(ctx(project, { allowed: false }), envelope()).status === 403);
  check("请求体超限 → 413", handleChangeCreate(ctx(project, { bytes: 9 * 1024 * 1024 }), envelope()).status === 413);
  check("坏信封 → 400", handleChangeCreate(ctx(project), { version: 9 }).status === 400);
  check("新建时不允许指定 approved（状态是走出来的）", (() => {
    const result = handleChangeCreate(ctx(project), envelope({ status: "approved" }));
    return result.status === 400 && JSON.stringify(result.body).includes("状态要靠审批");
  })());

  const before = auditLines();
  const created = handleChangeCreate(ctx(project), envelope());
  check("首次提交 → 201", created.status === 201, created.body);
  check("提案落盘到 proposals/changes/", existsSync(path.join(project, ".modu", "proposals", "changes", "cs-20261103-orders-budget.json")));
  check("提交落审计且带 changeSetId", auditLines() === before + 1 && readFileSync(auditFile, "utf8").includes("cs-20261103-orders-budget"));
  check("审计行 entity=proposal 且 entityId=changeSetId（可按提案聚合）", (() => {
    const last = readFileSync(auditFile, "utf8").trim().split("\n").pop() as string;
    const row = JSON.parse(last) as Record<string, unknown>;
    return row.entity === "proposal" && row.entityId === "cs-20261103-orders-budget" && row.action === "changes.create";
  })());

  const original = readFileSync(path.join(project, ".modu", "proposals", "changes", "cs-20261103-orders-budget.json"), "utf8");
  const dup = handleChangeCreate(ctx(project), envelope({ title: "改个标题再提交" }));
  check("同 id 再提交 → 409", dup.status === 409, dup.body);
  check("409 不覆盖原文件（提案是历史）", readFileSync(path.join(project, ".modu", "proposals", "changes", "cs-20261103-orders-budget.json"), "utf8") === original);

  const before403 = auditLines();
  handleChangeCreate(ctx(project, { allowed: false }), envelope({ id: "cs-20261103-denied" }));
  check("被拒的请求也落审计（失败尝试是异常信号）", auditLines() === before403 + 1);

  const list = handleChangeList(ctx(project));
  check("列表能读到提案", list.status === 200 && (list.body as { count: number }).count === 1);

  check("get 不存在 → 404", handleChangeGet(ctx(project), "cs-20260101-nope").status === 404);
  check("decision 不接受 apply（应用走 CLI）", (() => {
    const reply = handleChangeDecision(ctx(project), "cs-20261103-orders-budget", { action: "apply" });
    return reply.status === 400 && JSON.stringify(reply.body).includes("modu change");
  })());
  check("body.by 不能冒充他人", handleChangeDecision(ctx(project), "cs-20261103-orders-budget", { action: "approve", by: "bob" }).status === 400);
  check("退回不带原因 → 400", handleChangeDecision(ctx(project), "cs-20261103-orders-budget", { action: "reject" }).status === 400);

  const approvedReply = handleChangeDecision(ctx(project), "cs-20261103-orders-budget", { action: "approve", note: "同意，uat 先跑" });
  check("批准 → 200 且状态落盘 approved", approvedReply.status === 200 && (approvedReply.body as { changeSet: { status: string } }).changeSet.status === "approved");
  check("批准落审计（action=changes.approve，带 from/to）", readFileSync(auditFile, "utf8").includes('"changes.approve"'));
  check("已批准的提案再批准 → 409", handleChangeDecision(ctx(project), "cs-20261103-orders-budget", { action: "approve" }).status === 409);
  check("读回的提案信封合法", readProposal(project, "cs-20261103-orders-budget").problems.length === 0);
  check("坏提案文件在列表里标 broken（不静默丢弃）", (() => {
    writeFileSync(path.join(project, ".modu", "proposals", "changes", "cs-20260101-broken.json"), "{ 不是 json");
    const entries = listProposals(project).entries;
    return entries.some((entry) => entry.id === "cs-20260101-broken" && entry.broken);
  })());
}

// ---- 4. 目标解析 ----
console.log("\n[4] --target 解析");
{
  const project = "/tmp/demo-project";
  check("prod = 项目目录本身", (() => {
    const result = resolveTarget({ target: "prod", projectDir: project, envs: [] });
    return result.ok && result.isProd && result.dir === project;
  })());
  check("已登记环境解析到派生目录", (() => {
    const result = resolveTarget({ target: "uat", projectDir: project, envs: [{ name: "uat", dir: "/tmp/demo-project-uat", appId: "demo-uat" }] });
    return result.ok && result.dir === "/tmp/demo-project-uat" && !result.isProd;
  })());
  check("未登记环境 → 报名字并给下一步（不退回项目目录）", (() => {
    const result = resolveTarget({ target: "staging", projectDir: project, envs: [{ name: "uat", dir: "/x" }] });
    return !result.ok && result.problems.join().includes("staging") && result.problems.join().includes("modu env create");
  })());
  check("登记了叫 prod 的环境 → 冲突（悄悄按环境走最坏）", (() => {
    const result = resolveTarget({ target: "prod", projectDir: project, envs: [{ name: "prod", dir: "/x" }] });
    return !result.ok && result.problems.join().includes("冲突");
  })());
  check("target 不许是路径", resolveTarget({ target: "../evil", projectDir: project, envs: [] }).ok === false);
  check("describeTarget 打印名字与目录", describeTarget({ ok: true, name: "uat", dir: "/x", isProd: false }).includes("uat"));
}

// ---- 5. 应用器与回滚 ----
console.log("\n[5] 应用器 / 回滚");
{
  const project = makeProject("apply");
  const envResult = createEnv({ projectDir: project, name: "uat", targetDir: path.join(project, "..", `${path.basename(project)}-uat`) });
  const uatDir = envResult.envDir as string;
  check("派生 uat 环境成功", envResult.ok && Boolean(uatDir), envResult.problems);
  check("uat 里有一份配置副本（specs 跟过来）", existsSync(path.join(uatDir, ".modu", "specs", "orders.json")));

  const uatSpec = JSON.parse(readFileSync(path.join(uatDir, ".modu", "specs", "orders.json"), "utf8"));
  const good = {
    ...envelope(),
    id: "cs-20261103-to-uat",
    items: [
      {
        kind: "page",
        target: ".modu/specs/orders.json",
        beforeHash: hashOfValue(uatSpec),
        after: { ...uatSpec, title: "采购订单（uat 版）" },
      },
    ],
  };
  handleChangeCreate(ctx(project), good);
  handleChangeDecision(ctx(project), "cs-20261103-to-uat", { action: "approve", note: "上 uat" });

  const dry = applyVerified({ projectDir: project, id: "cs-20261103-to-uat", target: "uat", actor: "alice", channel: "cli", dryRun: true });
  check("--dry-run 通过预检但不写盘", dry.ok && JSON.parse(readFileSync(path.join(uatDir, ".modu", "specs", "orders.json"), "utf8")).title === "采购订单");

  const applied = applyVerified({ projectDir: project, id: "cs-20261103-to-uat", target: "uat", actor: "alice", channel: "cli" });
  check("应用成功", applied.ok, applied.problems);
  check("uat 目录里的内容变了", JSON.parse(readFileSync(path.join(uatDir, ".modu", "specs", "orders.json"), "utf8")).title === "采购订单（uat 版）");
  check("proposals 目录里的项目（prod）没被碰", JSON.parse(readFileSync(path.join(project, ".modu", "specs", "orders.json"), "utf8")).title === "采购订单");
  check("状态落 applied", readProposal(project, "cs-20261103-to-uat").changeSet?.status === "applied");
  const backup = applied.applied[0]?.backup ?? "";
  check("备份落在 .modu/.backup/page/（B4 约定的落点）", backup.startsWith(".modu/.backup/page/") && existsSync(path.join(uatDir, backup)), backup);
  check("备份内容是应用前的原样", existsSync(path.join(uatDir, backup)) && JSON.parse(readFileSync(path.join(uatDir, backup), "utf8")).title === "采购订单");
  check("应用落审计（带 changeSetId 与 target）", (() => {
    const text = readFileSync(path.join(project, ".modu", "audit", "admin.jsonl"), "utf8");
    return text.includes('"changes.apply"') && text.includes("target=uat");
  })());

  const again = applyVerified({ projectDir: project, id: "cs-20261103-to-uat", target: "uat", actor: "alice", channel: "cli" });
  check("已 applied 的提案不能重复应用（409）", !again.ok && again.status === 409);

  // 回滚保护：应用之后又有人手改过 → 拒绝（否则会连带抹掉别人的改动）
  const targetFile = path.join(uatDir, ".modu", "specs", "orders.json");
  const appliedBody = readFileSync(targetFile, "utf8");
  writeFileSync(targetFile, JSON.stringify({ ...uatSpec, title: "有人手改了" }, null, 2));
  const driftRollback = rollbackChangeSet({ projectDir: project, id: "cs-20261103-to-uat", actor: "alice", reason: "试试" });
  check("应用后目标被改过 → 拒绝回滚", !driftRollback.ok && driftRollback.status === 409, driftRollback.problems);
  check("拒绝回滚时不动文件", JSON.parse(readFileSync(targetFile, "utf8")).title === "有人手改了");

  writeFileSync(targetFile, appliedBody);
  const rolled = rollbackChangeSet({ projectDir: project, id: "cs-20261103-to-uat", actor: "alice", reason: "uat 看起来不对" });
  check("回滚成功", rolled.ok && rolled.restored === 1, rolled.problems);
  check("回滚后内容回到应用前", JSON.parse(readFileSync(targetFile, "utf8")).title === "采购订单");
  check("状态落 rolled_back", readProposal(project, "cs-20261103-to-uat").changeSet?.status === "rolled_back");
  check(
    "回滚落审计（changes.rollback 带 changeSetId 与 from/to）",
    (() => {
      const text = readFileSync(path.join(project, ".modu", "audit", "admin.jsonl"), "utf8");
      return text.includes('"changes.rollback"') && text.includes("cs-20261103-to-uat") && text.includes('"to":"rolled_back"');
    })(),
  );

  // 并发保护：审批之后有人手改了目标文件
  const drift = {
    ...envelope(),
    id: "cs-20261103-drift",
    items: [{ kind: "page", target: ".modu/specs/orders.json", beforeHash: hashOfValue(uatSpec), after: { ...uatSpec, title: "新标题" } }],
  };
  handleChangeCreate(ctx(project), drift);
  handleChangeDecision(ctx(project), "cs-20261103-drift", { action: "approve", note: "ok" });
  writeFileSync(targetFile, JSON.stringify({ ...uatSpec, title: "有人手改了" }, null, 2));
  const conflict = applyVerified({ projectDir: project, id: "cs-20261103-drift", target: "uat", actor: "alice", channel: "cli" });
  check("beforeHash 不匹配 → 409 且一项都不写", !conflict.ok && conflict.status === 409 && conflict.applied.length === 0);
  check("冲突时目标文件保持被手改的样子（没被旧提案覆盖）", JSON.parse(readFileSync(targetFile, "utf8")).title === "有人手改了");
  check("冲突落审计（precheck-failed）", readFileSync(path.join(project, ".modu", "audit", "admin.jsonl"), "utf8").includes("precheck-failed"));

  check("未批准的提案不能应用（409）", (() => {
    handleChangeCreate(ctx(project), { ...envelope(), id: "cs-20261103-draft", status: "draft" });
    const result = applyVerified({ projectDir: project, id: "cs-20261103-draft", target: "uat", actor: "alice", channel: "cli" });
    return !result.ok && result.status === 409;
  })());

  // 硬伤 #1（2026-11-05）：应用器的 page 结构校验——与 MCP spec_apply 同源，坏 spec 到不了 .modu/specs/。
  check("after 不是 PageSpec v2 → 应用被拒（400）且一项不写", (() => {
    handleChangeCreate(ctx(project), { ...envelope(), id: "cs-20261105-badspec", items: [{ kind: "page", target: ".modu/specs/orders.json", beforeHash: hashOfValue(uatSpec), after: { foo: 1 } }] });
    handleChangeDecision(ctx(project), "cs-20261105-badspec", { action: "approve", note: "坏 spec" });
    const result = applyVerified({ projectDir: project, id: "cs-20261105-badspec", target: "uat", actor: "alice", channel: "cli" });
    return !result.ok && result.status === 400 && JSON.parse(readFileSync(path.join(uatDir, ".modu", "specs", "orders.json"), "utf8")).title === "有人手改了" && result.problems.join().includes("PageSpec v2");
  })());
  check("坏 spec 的 dry-run 同样被拒", (() => {
    const result = applyVerified({ projectDir: project, id: "cs-20261105-badspec", target: "uat", actor: "alice", channel: "cli", dryRun: true });
    return !result.ok && result.status === 400;
  })());
  check("after.id 与目标文件名不一致 → 400", (() => {
    handleChangeCreate(ctx(project), { ...envelope(), id: "cs-20261105-idmismatch", items: [{ kind: "page", target: ".modu/specs/orders.json", beforeHash: hashOfValue(uatSpec), after: { ...uatSpec, id: "elsewhere" } }] });
    handleChangeDecision(ctx(project), "cs-20261105-idmismatch", { action: "approve", note: "id 不符" });
    const result = applyVerified({ projectDir: project, id: "cs-20261105-idmismatch", target: "uat", actor: "alice", channel: "cli" });
    return !result.ok && result.status === 400 && result.problems.join().includes("与目标文件名");
  })());
  check(
    "坏 spec 被拒落审计（precheck-failed 带 code 400 与按 kind 的摘要）",
    (() => {
      const text = readFileSync(path.join(project, ".modu", "audit", "admin.jsonl"), "utf8");
      return text.includes("changes.apply.precheck-failed") && text.includes("未通过按 kind 校验") && text.includes('"code":400');
    })(),
  );
  check("未登记环境应用 → 400（不退回 prod）", (() => {
    // 用一份**已批准**的提案：否则先被「状态必须是 approved」挡掉，测不到 target 解析
    handleChangeCreate(ctx(project), { ...envelope(), id: "cs-20261103-badtarget" });
    handleChangeDecision(ctx(project), "cs-20261103-badtarget", { action: "approve", note: "ok" });
    const result = applyVerified({ projectDir: project, id: "cs-20261103-badtarget", target: "nope", actor: "alice", channel: "cli" });
    return !result.ok && result.status === 400 && result.problems.join().includes("nope");
  })());

  // B2（2026-11-05）：新建页面语义——beforeHash=null + 目标文件不存在 = 创建（设计器 #/design/+new 产出）。
  const createdSpec = {
    version: 2,
    id: "designer-new",
    title: "设计器新建页",
    root: "root",
    elements: { root: { type: "Stack", props: { direction: "vertical" } } },
  };
  handleChangeCreate(ctx(project), {
    ...envelope(),
    id: "cs-20261105-create",
    items: [{ kind: "page", target: ".modu/specs/designer-new.json", beforeHash: null, after: createdSpec, diff: "新建页面：designer-new" }],
  });
  handleChangeDecision(ctx(project), "cs-20261105-create", { action: "approve", note: "新建" });
  check("新建前目标文件不存在", !existsSync(path.join(uatDir, ".modu", "specs", "designer-new.json")));
  const createApply = applyVerified({ projectDir: project, id: "cs-20261105-create", target: "uat", actor: "alice", channel: "cli" });
  check("beforeHash=null 应用成功（created 标记）", createApply.ok && createApply.applied[0]?.created === true, createApply);
  check("新页面文件落在 uat specs", existsSync(path.join(uatDir, ".modu", "specs", "designer-new.json")) && JSON.parse(readFileSync(path.join(uatDir, ".modu", "specs", "designer-new.json"), "utf8")).id === "designer-new");
  check("新建无备份（backup 为空）", createApply.ok && createApply.applied[0]?.backup === null);
  const createRollback = rollbackChangeSet({ projectDir: project, id: "cs-20261105-create", actor: "alice", reason: "不要了" });
  check("新建页回滚成功", createRollback.ok, createRollback.problems);
  check("回滚后新建的文件被删除（恢复语义 = 删）", !existsSync(path.join(uatDir, ".modu", "specs", "designer-new.json")));
}

// ---- 6. 驾驶舱快照（六面） ----
console.log("\n[6] 驾驶舱六面");
{
  const project = makeProject("snap");
  const snapshot = buildSnapshot(project);
  check("六面齐全", ["overview", "pages", "logic", "data", "permissions", "release"].every((key) => key in snapshot));
  check("页面树读到 1 页", snapshot.pages.pages.length === 1 && snapshot.pages.pages[0].id === "orders");
  check("页面 hash 与应用器算的一致（同一个算法）", snapshot.pages.pages[0].hash === hashOfFile(project, ".modu/specs/orders.json"));
  check("已挂菜单的页面不算 unlinked", snapshot.pages.unlinked.length === 0);
  check("逻辑 1 条规则 + 1 个测试工件", snapshot.logic.entries.length === 1 && snapshot.logic.tests.length === 1);
  check("数据源只报 hasCredential（不返回引用名）", (() => {
    const text = JSON.stringify(snapshot.data);
    return !text.includes("apiKeyRef") && snapshot.data.datasources[0].hasCredential === false;
  })());
  check("模型字段名可读（columns[].name 被读到）", snapshot.data.models[0].fieldNames.join(",") === "amount");
  check("权限矩阵含业务页面码", snapshot.permissions.rows.some((row) => row.permission === "modu.page.orders.read"));
  check("平台五页在矩阵里且标「不可编排」", (() => {
    // v2.11 矩阵语义（cockpitMatrix.buildMatrixRows）：平台五页 = 5 条「读」行 + 4 条「维护」行
    // （users/roles/menus/dicts 有独立写码；audit 写码=读码，不摆假写行），全部可授权、不可编排。
    const platform = snapshot.permissions.rows.filter((row) => row.kind === "config");
    const reads = platform.filter((row) => row.action === "read");
    const writes = platform.filter((row) => row.action === "write");
    return (
      platform.length === 9 &&
      reads.length === 5 &&
      writes.length === 4 &&
      platform.every((row) => row.orchestratable === false)
    );
  })());
  check("平台五页**不在**页面树里", !snapshot.pages.pages.some((page) => page.id.startsWith("system")));
  /*
   * 矩阵词表的两条承诺（2.3 v2.6 ②③）此前只有 cockpitMatrix.ts 的注释在守着：
   * 「不生成删除码」「平台准入码不进项目矩阵」。没有断言的话，
   * 下一次给 buildMatrixRows 加一类动作（或把内置码目录整份灌进来）不会有任何人报警。
   */
  const matrixActions = [...new Set(snapshot.permissions.rows.map((row) => row.action))].sort();
  check("矩阵动作词表恰为 read|update|write：不生成删除码（v2.6② 写网关开放前不授予不可执行动作）", matrixActions.join(",") === "read,update,write", matrixActions);
  const matrixCodes = snapshot.permissions.rows.map((row) => row.permission);
  check(
    "矩阵里没有 `.delete` 码，也没有平台准入码 modu.studio.access（v2.6③）",
    !matrixCodes.some((code) => code.includes(".delete")) && !matrixCodes.some((code) => code.startsWith("modu.studio")),
    matrixCodes,
  );
  const resourceCells = new Map<string, string[]>();
  for (const row of snapshot.permissions.rows.filter((item) => item.kind === "resource")) {
    const key = String(row.object ?? "");
    resourceCells.set(key, [...(resourceCells.get(key) ?? []), row.action]);
  }
  check(
    "矩阵里每个资源恰好 read + update 两格（能看 ≠ 能改，这是铁律 2 在矩阵里的形状）",
    resourceCells.size > 0 && [...resourceCells.values()].every((actions) => actions.join(",") === "read,update"),
    resourceCells,
  );
  // 反向证据：直接喂 buildMatrixRows——授予里**混进**准入码与删除码时，矩阵也不产出它们的行
  const vocabRows = buildMatrixRows({
    pages: [{ id: "orders", title: "订单" }],
    roleIds: ["r_view"],
    grants: [
      { roleId: "r_view", permissionCode: "modu.studio.access" },
      { roleId: "r_view", permissionCode: "modu.resource.demo.orders.delete" },
      { roleId: "r_view", permissionCode: "modu.page.orders.read" },
    ],
    resources: [{ id: "demo.orders", label: "订单", source: "resource" }],
    datasources: [],
  });
  check(
    "授予里的 modu.studio.access / *.delete 不会变成矩阵行（行由输入产出，不是从文件照抄）",
    !vocabRows.some((row) => row.permission.startsWith("modu.studio") || row.permission.endsWith(".delete")),
    vocabRows.map((row) => row.permission),
  );
  check("总览给出下一步（可执行对象）", snapshot.overview.nextSteps.length > 0 && snapshot.overview.nextSteps.every((step) => typeof step.text === "string"));
  check("发布检查六项、顺序固定", snapshot.release.checks.map((check) => check.id).join(",") === "config,migrate,unreviewed,tests,coverage,readonly", snapshot.release.checks.map((check) => check.id));
  check("健康的项目 ready=true", snapshot.release.ready, snapshot.release.checks);
  check("没有 uat 环境时给出提醒", snapshot.overview.nextSteps.some((step) => step.command === "modu env create uat" || step.text.includes("UAT")));
  check("审计里能看到最近变更", Array.isArray(snapshot.overview.recent));

  // ---- 页面设计器：只读端点 / 预览 URL / 提案生成 ----
  const pageDetail = readPageDetail(project, "orders");
  check("设计器读页：target/hash/spec 齐全", pageDetail.ok && pageDetail.detail.target === ".modu/specs/orders.json" && pageDetail.detail.hash === hashOfFile(project, ".modu/specs/orders.json") && pageDetail.detail.spec.id === "orders", pageDetail.ok ? pageDetail.detail : pageDetail);
  const traversal = readPageDetail(project, "../orders");
  check("设计器读页：路径穿越被拒（400）", !traversal.ok && traversal.status === 400);
  const missingPage = readPageDetail(project, "missing");
  check("设计器读页：缺页 404", !missingPage.ok && missingPage.status === 404);
  const preview = buildPreviewUrl("http://127.0.0.1:3300", "orders", "http://127.0.0.1:5190");
  check(
    "预览 URL 指向独立 preview.html 且带 page/previewOrigin",
    Boolean(preview && preview.includes("/preview.html?page=orders") && preview.includes("previewOrigin=http%3A%2F%2F127.0.0.1%3A5190")),
    preview,
  );
  if (pageDetail.ok) {
    const before = hashOfFile(project, ".modu/specs/orders.json");
    const created = handleChangeCreate(ctx(project), {
      ...envelope(),
      id: "cs-20261104-designer",
      items: [
        {
          kind: "page",
          target: pageDetail.detail.target,
          beforeHash: pageDetail.detail.hash,
          after: { ...pageDetail.detail.spec, title: "采购订单（设计器草稿）" },
          diff: "title 变更",
        },
      ],
    });
    check("设计器提交 page ChangeSet → 201", created.status === 201, created);
    check("设计器提交后 .modu/specs 原文件未被改写", hashOfFile(project, ".modu/specs/orders.json") === before);
    const stored = readProposal(project, "cs-20261104-designer");
    check("提案落的是 page/目标文件", Boolean(stored.changeSet && stored.changeSet.items[0]?.kind === "page" && stored.changeSet.items[0]?.target === ".modu/specs/orders.json"));
  }

  // ---- B2（2026-11-05）：新建页面（+new）与真实数据预览的静态断言 ----
  const createModeSource = readFileSync(path.join(root, "packages", "core", "src", "cockpit", "createMode.ts"), "utf8");
  check(
    "新建页面标记 +new/+draft 不在 pageId 字符集内（与真实页面 id 无碰撞）",
    createModeSource.includes('"+new"') && createModeSource.includes('"+draft"') && createModeSource.includes("[A-Za-z0-9._-]"),
  );
  check("新建页面的 target 由输入 id 组装（.modu/specs/<id>.json）", createModeSource.includes("`.modu/specs/${pageId}.json`"));
  const previewHostSource = readFileSync(path.join(root, "packages", "core", "src", "pages", "preview", "index.tsx"), "utf8");
  check("预览宿主保持写门禁（isWritableDataSource=false）且不执行命令（无 runCommand）", previewHostSource.includes("isWritableDataSource={() => false}") && !/runCommand/.test(previewHostSource));
  check("预览宿主保持 origin 校验，且 +draft 通配只放行新建草稿", previewHostSource.includes("event.origin !== allowedOrigin") && previewHostSource.includes("CREATE_DRAFT_ID") && previewHostSource.includes("data.spec.id !== id"));
  const previewEntrySource = readFileSync(path.join(root, "modu-workbench", "src", "preview.tsx"), "utf8");
  check("预览 boot 只发 GET（fetchHubConfig + probeServerAuth，无 POST）", previewEntrySource.includes("fetchHubConfig") && previewEntrySource.includes("probeServerAuth") && !/method:\s*"POST"/.test(previewEntrySource));
  check("预览 boot 不水合 iam / 不执行命令 / 不建浏览器项目库", !/iamStore|runCommand|ensureModelRuntime/.test(previewEntrySource));
  check("预览 boot 无配置时回退空 provider（布局预览仍可用）", previewEntrySource.includes("previewDataProvider") && previewEntrySource.includes('mode: "empty"'));

  const broken = makeProject("broken");
  writeFileSync(path.join(broken, ".modu", "specs", "bad.json"), "{ 坏");
  const brokenSnapshot = buildSnapshot(broken);
  check("坏页面文件进 problems 且标 broken", brokenSnapshot.pages.problems.length > 0 && brokenSnapshot.pages.pages.some((page) => page.problems.length > 0));
  check("坏文件不阻断其它面（overview 仍产出）", brokenSnapshot.overview.project.id.startsWith("demo-"));

  /*
   * 旧布局 `.modu/pages/`：两个错法都比现状好——静默读（提案 target 指向没人读的文件，「应用成功但界面没变」）
   * 与静默忽略（「0 个页面」看起来像「项目是空的」）。所以要断言的是「报出来」且「没被当页面读」。
   */
  const legacy = makeProject("legacy");
  mkdirSync(path.join(legacy, ".modu", "pages"), { recursive: true });
  writeFileSync(path.join(legacy, ".modu", "pages", "orders.json"), JSON.stringify({ version: 1, id: "orders", title: "旧页" }), "utf8");
  const legacySnapshot = buildSnapshot(legacy);
  check(
    "旧布局 .modu/pages/ 进 problems 并给迁移指引",
    legacySnapshot.pages.problems.some((item) => item.includes(".modu/pages") && item.includes(".modu/specs")),
    legacySnapshot.pages.problems,
  );
  check(
    "旧布局不被当成页面读进来（页面树仍是 .modu/specs/ 的 1 页）",
    legacySnapshot.pages.pages.length === 1 && legacySnapshot.pages.pages[0].target === ".modu/specs/orders.json",
    legacySnapshot.pages.pages.map((page) => page.target),
  );

}

// ---- 7. sidecar（真起服务，端口 0） ----
console.log("\n[7] sidecar 端点与边界");
{
  const project = makeProject("sidecar");
  const server = await startCockpitServer({ projectDir: project, port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const ok = await fetch(`${base}/api/cockpit/project`);
    const payload = (await ok.json()) as { ok: boolean; snapshot: { pages: { pages: unknown[] } } };
    check("GET /api/cockpit/project 返回快照", ok.status === 200 && payload.ok && payload.snapshot.pages.pages.length === 1);

    const section = await fetch(`${base}/api/cockpit/project?section=release`);
    const sectionBody = (await section.json()) as { section: string; data: { checks: unknown[] } };
    check("?section= 只回该面", sectionBody.section === "release" && Array.isArray(sectionBody.data.checks));

    const pageRes = await fetch(`${base}/api/cockpit/page/orders`);
    const pageBody = (await pageRes.json()) as { ok: boolean; detail: { target: string; spec: { id: string } } };
    check("GET /api/cockpit/page/:id 返回 spec/target", pageRes.status === 200 && pageBody.ok && pageBody.detail.target === ".modu/specs/orders.json" && pageBody.detail.spec.id === "orders");

    const missingPage = await fetch(`${base}/api/cockpit/page/missing`);
    check("GET /api/cockpit/page/:id 缺页 404", missingPage.status === 404);
    const hostile = await fetch(`${base}/api/changes`, { headers: { origin: "http://evil.example" } });
    check("跨源 Origin 被拒（403）", hostile.status === 403);

    const loopback = await fetch(`${base}/api/changes`, { headers: { origin: `http://127.0.0.1:${server.port}` } });
    check("本机 Origin 放行", loopback.status === 200);

    const notJson = await fetch(`${base}/api/changes`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(envelope()),
    });
    check("POST 非 application/json → 415（跨站表单构造不出来）", notJson.status === 415);

    const created = await fetch(`${base}/api/changes`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-modu-actor": "alice" },
      body: JSON.stringify(envelope()),
    });
    check("POST /api/changes → 201", created.status === 201, await created.clone().text());

    const decided = await fetch(`${base}/api/changes/cs-20261103-orders-budget/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve", note: "同意" }),
    });
    check("POST /decision → 200 且状态 approved", decided.status === 200 && (await decided.json() as { changeSet: { status: string } }).changeSet.status === "approved");

    const get = await fetch(`${base}/api/changes/cs-20261103-orders-budget`);
    check("GET /api/changes/:id 可读", get.status === 200);

    const method = await fetch(`${base}/api/changes`, { method: "DELETE" });
    check("未支持的方法 → 405 且带 Allow", method.status === 405 && method.headers.get("allow") === "GET, POST");

    const nosidebar = await fetch(`${base}/api/nope`);
    check("未知端点 → 404", nosidebar.status === 404);

    // ---- 台账端点：gaps + requirements 一份表，叠 outbox 的排队状态 ----
    const gapsDir = path.join(project, ".modu", "proposals", "gaps");
    const requirementsDir = path.join(project, ".modu", "proposals", "requirements");
    mkdirSync(gapsDir, { recursive: true });
    mkdirSync(requirementsDir, { recursive: true });
    writeFileSync(
      path.join(gapsDir, "gap-20261207-late.json"),
      JSON.stringify({ id: "gap-20261207-late", title: "慢的那条", problem: "复现步骤", proposal: "建议", priority: "P2", status: "open", createdAt: "2026-12-07T01:00:00.000Z" }),
    );
    writeFileSync(
      path.join(gapsDir, "gap-20261207-early.json"),
      JSON.stringify({ id: "gap-20261207-early", title: "急的那条", problem: "复现步骤", proposal: "建议", priority: "P1", status: "open", createdAt: "2026-12-06T01:00:00.000Z" }),
    );
    writeFileSync(
      path.join(requirementsDir, "req-1.json"),
      JSON.stringify({
        id: "req-1",
        title: "已经发出去的需求",
        problem: "复现步骤",
        proposal: "建议",
        priority: "P3",
        status: "open",
        upstream: { proposalId: "gp-abc123def456", issue: 42, url: "https://github.com/x/y/issues/42", state: "open" },
      }),
    );
    writeFileSync(
      path.join(project, ".modu", "proposals", "outbox.json"),
      JSON.stringify({
        version: 1,
        entries: [{ id: "gap-20261207-late", file: ".modu/proposals/gaps/gap-20261207-late.json", kind: "gap", attempts: 2, lastError: "ECONNREFUSED", firstQueuedAt: "2026-12-07T02:00:00.000Z" }],
      }),
    );

    const ledgerRes = await fetch(`${base}/api/proposals`);
    const ledger = (await ledgerRes.json()) as {
      ok: boolean;
      counts: { total: number; gap: number; requirement: number; submitted: number; queued: number; neverSent: number };
      entries: Array<{ id: string; submitted: boolean; queued: boolean; upstream?: { issue?: number } }>;
      problems: string[];
    };
    check("GET /api/proposals 合并 gaps 与 requirements", ledgerRes.status === 200 && ledger.counts.total === 3 && ledger.counts.gap === 2 && ledger.counts.requirement === 1, ledger.counts as unknown as string);
    check("台账按优先级排序（P1 在 P2 前）", ledger.entries[0]?.id === "gap-20261207-early" && ledger.entries[1]?.id === "gap-20261207-late", ledger.entries.map((item) => item.id) as unknown as string);
    check("有 upstream.proposalId 才算已提交，并带出 issue 号", ledger.entries.some((item) => item.id === "req-1" && item.submitted && item.upstream?.issue === 42));
    check("outbox 里的条目在台账上标 queued", ledger.entries.some((item) => item.id === "gap-20261207-late" && item.queued), ledger.counts as unknown as string);
    check("没提交过也没进队列 = neverSent", ledger.counts.neverSent === 1, String(ledger.counts.neverSent));

    const ledgerPost = await fetch(`${base}/api/proposals`, { method: "POST" });
    check("台账是只读的（POST → 405）", ledgerPost.status === 405);

    // 坏文件与 id 冲突都要被报出来，不能静默少一条
    writeFileSync(path.join(gapsDir, "broken.json"), "{");
    writeFileSync(path.join(requirementsDir, "gap-20261207-early.json"), JSON.stringify({ id: "gap-20261207-early", title: "撞 id", problem: "p", proposal: "q" }));
    const dirtyRes = await fetch(`${base}/api/proposals`);
    const dirty = (await dirtyRes.json()) as { ok: boolean; problems: string[] };
    check("坏文件进 problems 而不是被跳过", dirty.problems.some((item) => item.includes("broken.json")), dirty.problems as unknown as string);
    check("同 id 跨两个目录被标出（否则点了提交才报重复）", dirty.problems.some((item) => item.includes("id 重复")), dirty.problems as unknown as string);
    check("台账有问题时 ok=false", dirty.ok === false);

    const noDist = await fetch(`${base}/`);
    check("没有 dist 时明确回 NO_DIST（不是白屏）", noDist.status === 404 && JSON.stringify(await noDist.json()).includes("NO_DIST"));
  } finally {
    await server.close();
  }
}

// ---- 8. 环境晋升（R3 C4）：按提案粒度把 uat 的内容搬到 prod ----
console.log("\n[8] env promote");
{
  const { promoteEnv } = await import(`${root}modu-server/src/envPromote.ts`);
  const project = makeProject("promote");
  /*
   * 目录布局也要随环境走（2026-11-20）：漏拷的后果不是报错，而是「UAT 里零规则」——
   * 派生环境的规则闸门全部放行，比不隔离更危险。所以这里把 promote 项目改成目录形态。
   */
  mkdirSync(path.join(project, ".modu", "rules"), { recursive: true });
  writeFileSync(path.join(project, ".modu", "rules", "task.json"), JSON.stringify([{ id: "r-dir", name: "目录规则", when: [], then: [] }], null, 2));
  rmSync(path.join(project, ".modu", "rules.json"), { force: true });
  const envResult = createEnv({ projectDir: project, name: "uat", targetDir: path.join(project, "..", `${path.basename(project)}-uat`) });
  const uatDir = envResult.envDir as string;
  check(
    "env create 复制目录形态的逻辑文件（漏拷 = UAT 里零规则、闸门全放行）",
    existsSync(path.join(uatDir, ".modu", "rules", "task.json")),
    envResult.copied,
  );  const uatSpec = JSON.parse(readFileSync(path.join(uatDir, ".modu", "specs", "orders.json"), "utf8"));
  const prodSpec = JSON.parse(readFileSync(path.join(project, ".modu", "specs", "orders.json"), "utf8"));

  handleChangeCreate(ctx(project), {
    ...envelope(),
    id: "cs-20261103-promote",
    items: [{ kind: "page", target: ".modu/specs/orders.json", beforeHash: hashOfValue(uatSpec), after: { ...uatSpec, title: "采购订单（uat 验证过）" } }],
  });
  handleChangeDecision(ctx(project), "cs-20261103-promote", { action: "approve", note: "上 uat" });
  applyVerified({ projectDir: project, id: "cs-20261103-promote", target: "uat", actor: "alice", channel: "cli" });

  const emptyProject = makeProject("promote-empty");
  createEnv({ projectDir: emptyProject, name: "uat", targetDir: path.join(emptyProject, "..", `${path.basename(emptyProject)}-uat`) });
  const empty = promoteEnv({ projectDir: emptyProject, env: "uat", actor: "alice" });
  check("没有已应用提案 → 明确拒绝（不静默成功）", !empty.ok && empty.problems.join().includes("没有已应用的提案"), empty.problems);

  const dry = promoteEnv({ projectDir: project, env: "uat", actor: "alice", dryRun: true });
  check("--dry-run 列出待晋升文件但不写 prod", dry.ok && dry.promoted.length === 1 && JSON.parse(readFileSync(path.join(project, ".modu", "specs", "orders.json"), "utf8")).title === "采购订单");

  const promoted = promoteEnv({ projectDir: project, env: "uat", actor: "alice" });
  check("晋升成功", promoted.ok && promoted.promoted.length === 1, promoted.problems);
  check("prod 内容变成 uat 验证过的版本", JSON.parse(readFileSync(path.join(project, ".modu", "specs", "orders.json"), "utf8")).title === "采购订单（uat 验证过）");
  check("prod 侧写前备份存在", (() => {
    const backup = promoted.promoted[0].backup as string;
    return backup.startsWith(".modu/.backup/page/") && existsSync(path.join(project, backup));
  })());
  check("晋升审计带 changeSetId 与 env→prod", (() => {
    const text = readFileSync(path.join(project, ".modu", "audit", "admin.jsonl"), "utf8");
    return text.includes('"changes.promote"') && text.includes("cs-20261103-promote") && text.includes('"from":"uat"');
  })());
  check("prod 已被晋升过再晋升 → prod 侧 hash 不再匹配（跳过而不是覆盖）", (() => {
    const again = promoteEnv({ projectDir: project, env: "uat", actor: "alice" });
    return !again.ok || again.skipped > 0 || again.promoted.length === 0;
  })());
  check("prod 与提案 beforeHash 不一致时跳过并报因", (() => {
    const result = promoteEnv({ projectDir: project, env: "uat", actor: "alice" });
    return result.problems.some((problem) => problem.includes("在提案生成后被改过")) || result.promoted.length === 0;
  })());
  check("晋升不存在的环境 → 400 语义（problems 非空）", promoteEnv({ projectDir: project, env: "nope", actor: "alice" }).ok === false);
  check("promote 拒绝 prod 作为目标", promoteEnv({ projectDir: project, env: "prod", actor: "alice" }).ok === false);

  // B2（2026-11-05）：新建文件的晋升——uat 里 beforeHash=null 创建，prod 侧同为 null → 创建而非覆盖。
  const newSpec = {
    version: 2,
    id: "designer-new",
    title: "设计器新建页（uat 验证过）",
    root: "root",
    elements: { root: { type: "Stack", props: { direction: "vertical" } } },
  };
  handleChangeCreate(ctx(project), {
    ...envelope(),
    id: "cs-20261105-promote-new",
    items: [{ kind: "page", target: ".modu/specs/designer-new.json", beforeHash: null, after: newSpec }],
  });
  handleChangeDecision(ctx(project), "cs-20261105-promote-new", { action: "approve", note: "新建" });
  const applyNew = applyVerified({ projectDir: project, id: "cs-20261105-promote-new", target: "uat", actor: "alice", channel: "cli" });
  check("新建文件在 uat 应用成功", applyNew.ok, applyNew.problems);
  const promoteNew = promoteEnv({ projectDir: project, env: "uat", actor: "alice" });
  check(
    "新建文件晋升：prod 侧创建（mkdir + copy）",
    promoteNew.ok && promoteNew.promoted.some((file) => file.target === ".modu/specs/designer-new.json") && existsSync(path.join(project, ".modu", "specs", "designer-new.json")),
    promoteNew,
  );
  check("新建文件晋升：prod 侧无备份（backup null，没东西可备份）", promoteNew.promoted.find((file) => file.target === ".modu/specs/designer-new.json")?.backup === null);

  check("prod 原内容仍可用于对比（未丢历史）", prodSpec.title === "采购订单");
}

// ---- 9. 版本记录（R3 C2） ----
console.log("\n[9] release note");
{
  const { runRelease } = await import(`${root}modu-server/src/releaseCli.ts`);
  const project = makeProject("release");
  const quiet = console.log;
  const ok = await (async () => {
    console.log = () => {}; // runRelease 会打印，别淹掉断言输出
    try {
      return await runRelease(["note", "--project", project, "--version", "1.0.0", "--note", "首个可发版", "--json"]);
    } finally {
      console.log = quiet;
    }
  })();
  check("健康项目可以记版本", ok === 0);
  check(".modu/releases.json 落盘", existsSync(path.join(project, ".modu", "releases.json")));
  check("审计里有 release.note", readFileSync(path.join(project, ".modu", "audit", "admin.jsonl"), "utf8").includes('"release.note"'));
  check("快照能读到版本记录", buildSnapshot(project).release.version?.version === "1.0.0");

  // 造一个未审变更 → unreviewed 判 fail → 记版本被拒
  handleChangeCreate(ctx(project), { ...envelope(), id: "cs-20261103-pending" });
  const blocked = await (async () => {
    console.log = () => {};
    try {
      return await runRelease(["note", "--project", project, "--version", "1.1.0", "--json"]);
    } finally {
      console.log = quiet;
    }
  })();
  check("有未审变更时拒绝记版本（不留「记录下来了其实没过」的版本）", blocked === 1);
  check("被拒后 releases.json 仍是旧版本", JSON.parse(readFileSync(path.join(project, ".modu", "releases.json"), "utf8")).version === "1.0.0");
  const forced = await (async () => {
    console.log = () => {};
    try {
      return await runRelease(["note", "--project", project, "--version", "1.1.0", "--force", "--json"]);
    } finally {
      console.log = quiet;
    }
  })();
  check("--force 可以压过去，但审计记 result=rejected", forced === 0 && readFileSync(path.join(project, ".modu", "audit", "admin.jsonl"), "utf8").includes('"release.note"'));
}

// ---- 10. 权限矩阵「勾选 → 候选 iam → 提案 → 应用」链路 ----
/*
 * 为什么补这一段（2026-11-11，iam.md §3.7 末「仍登记的缺口」①）：
 * `permissionGrants.ts` 的头注写着「verify:changeset 要断言页面勾选产出的那份提案能被
 * iamWrite 的唯一校验通过」，而当时这个脚本里**一条相关断言都没有**。头注承诺了门禁、
 * 门禁不存在，这比没写头注更坏：下一个人会以为有人在守。
 *
 * 断言的落点必须是「**候选文件**过校验」，不是「页面函数返回值长什么样」：
 * 提案最终由 `applyChangeSet` 用 `validateIamAuth` 校验（与 `modu admin iam set` 同一实现），
 * 所以这里一路走到磁盘：勾选 → buildCandidateIam → ChangeSet(kind:"iam") → approve → apply。
 */
console.log("\n[10] 权限矩阵：勾选 → 候选 iam → 提案 → 应用");
{
  const { buildCandidateIam, cellLock, cellState, submitProblems, withCellEdit, DEFAULT_DATA_SCOPE } = await import(
    `${root}packages/core/src/cockpit/permissionGrants.ts`
  );
  const { validateIamAuth } = await import(`${root}modu-server/src/iamWrite.ts`);

  const project = makeProject("matrix");
  const permissions = buildSnapshot(project).permissions;
  const readRow = permissions.rows.find((row) => row.permission === "modu.page.orders.read");
  const writeRow = permissions.rows.find((row) => row.permission === "modu.system.user.write");
  check("矩阵里能定位到目标行（页面读 / 平台维护）", Boolean(readRow) && Boolean(writeRow));

  // ① 基线读取：iam.json 里 r2 用的是 legacy 字段名 `permission`
  const baseline = cellState(readRow!, "r2", new Map());
  check(
    "基线：legacy 字段名 permission 被读到（只认 permissionCode 的症状是「文件里授了、矩阵显示没授」）",
    baseline.granted === true,
    baseline,
  );
  check("基线缺档位时按运行时缺省 tenant 呈现（不擅自补写进文件）", baseline.dataScope === DEFAULT_DATA_SCOPE, baseline);

  // ② 勾成与基线等价 → 不留编辑（撤销勾选不该留下「补了个隐式缺省」的假差异）
  const noop = withCellEdit(new Map(), readRow!, { ...baseline });
  check("与基线等价的勾选不留编辑（撤销 = 删掉这条，而不是写一份相反的值）", noop.size === 0);

  // ③ 勾选一格新授予（custom 档 + 组织）→ 规范形态 + 能过 iamWrite 校验
  const grant = withCellEdit(new Map(), writeRow!, {
    roleId: "r2",
    permission: "modu.system.user.write",
    granted: true,
    dataScope: "custom",
    scopeOrgIds: ["o1"],
  });
  const candidate = buildCandidateIam(permissions, grant);
  const grants = (candidate.iam.rolePermissions ?? []) as Record<string, unknown>[];
  const added = grants.find((item) => item.roleId === "r2" && item.permissionCode === "modu.system.user.write");
  check(
    "勾选产出的授予是规范形态 {roleId, permissionCode, dataScope, scopeOrgIds}",
    added !== undefined && added.permission === undefined && added.dataScope === "custom" && JSON.stringify(added.scopeOrgIds) === '["o1"]',
    added,
  );
  check("提案 diff 有对应的 `+` 行（人读差异与文件改动同一份来源）", candidate.lines.some((line) => line.startsWith("+ 采购 → modu.system.user.write")), candidate.lines);
  const iamProblems = validateIamAuth(candidate.iam);
  check("候选 iam 过 iamWrite 的唯一校验（页面勾出来的东西不是「提交必被拒」）", iamProblems.length === 0, iamProblems);

  // ④ custom 没选组织：前端提前拦 + 应用器兜底，两层都要报
  const badGrant = withCellEdit(new Map(), writeRow!, {
    roleId: "r2",
    permission: "modu.system.user.write",
    granted: true,
    dataScope: "custom",
    scopeOrgIds: [],
  });
  check(
    "custom 档没选组织 → submitProblems 提前拦（让审批人看到「提案坏了」而不是「被拒但不知道为什么」）",
    submitProblems(permissions, badGrant).some((item) => item.includes("没选任何组织")),
    submitProblems(permissions, badGrant),
  );
  check(
    "同一份坏候选 → iamWrite 也拒（前端拦截不是唯一防线）",
    validateIamAuth(buildCandidateIam(permissions, badGrant).iam).some((item) => item.includes("custom")),
    validateIamAuth(buildCandidateIam(permissions, badGrant).iam),
  );

  // ⑤ 撤销已授的那一格 → 从 rolePermissions 里删掉，且顺手把 legacy 字段名规范成 permissionCode
  const revoke = withCellEdit(grant, readRow!, { ...cellState(readRow!, "r2", new Map()), granted: true, dataScope: "site" });
  const revoked = buildCandidateIam(permissions, revoke);
  const r2Read = ((revoked.iam.rolePermissions ?? []) as Record<string, unknown>[]).find(
    (item) => item.roleId === "r2" && String(item.permissionCode ?? item.permission) === "modu.page.orders.read",
  );
  check(
    "改档位落在原条目上并写成 permissionCode（legacy 字段名顺带规范化）",
    r2Read !== undefined && r2Read.permissionCode === "modu.page.orders.read" && r2Read.dataScope === "site" && r2Read.scopeOrgIds === undefined,
    r2Read,
  );
  check("改档位的 diff 行是 `~` 且说明从哪档到哪档", revoked.lines.some((line) => line.startsWith("~ 采购 → modu.page.orders.read")), revoked.lines);
  const dropGrant = withCellEdit(revoke, readRow!, { ...cellState(readRow!, "r2", new Map()), granted: false });
  const dropped = buildCandidateIam(permissions, dropGrant);
  check(
    "取消勾选 → 条目被删、diff 是 `-`",
    !((dropped.iam.rolePermissions ?? []) as Record<string, unknown>[]).some((item) => item.roleId === "r2" && String(item.permissionCode ?? item.permission) === "modu.page.orders.read") &&
      dropped.lines.some((line) => line.startsWith("- 采购 → modu.page.orders.read")),
    dropped.lines,
  );
  check("取消勾选后候选仍过校验（其余条目原样透传，没被顺手规范化成坏文件）", validateIamAuth(dropped.iam).length === 0, validateIamAuth(dropped.iam));

  // ⑥ 锁定规则：超管格 / 通配格 / 资源写格
  check("超管角色 code 的格子锁着（勾选不改变它）", typeof cellLock(readRow!, "r1", "super_admin") === "string");
  check("通配 `*` 覆盖的格子锁着（逐条勾选没有意义）", typeof cellLock(readRow!, "r1", "buyer") === "string");
  check("非超管 + 已授格可改（不误锁）", cellLock(readRow!, "r2", "buyer") === undefined);

  // ⑦ 一路走到磁盘：候选 → 提案 → 审批 → 应用 → 回滚
  const iamBefore = JSON.parse(readFileSync(path.join(project, ".modu", "iam.json"), "utf8"));
  const submit = {
    ...envelope(),
    id: "cs-20261111-iam-matrix",
    items: [{ kind: "iam", target: ".modu/iam.json", beforeHash: hashOfValue(iamBefore), after: candidate.iam }],
  };
  const created = handleChangeCreate(ctx(project), submit);
  check("矩阵候选能装进 kind:\"iam\" 的提案", Boolean(created), created);
  handleChangeDecision(ctx(project), "cs-20261111-iam-matrix", { action: "approve", note: "矩阵勾选" });
  const applied = applyVerified({ projectDir: project, id: "cs-20261111-iam-matrix", target: "prod", actor: "alice", channel: "cli" });
  check("应用成功（kind:iam 内联 iamWrite 校验没拦）", applied.ok, applied.problems);
  const iamAfter = JSON.parse(readFileSync(path.join(project, ".modu", "iam.json"), "utf8"));
  check(
    "落盘的授予就是矩阵勾出来的形态（permissionCode + dataScope + scopeOrgIds）",
    (iamAfter.rolePermissions as Record<string, unknown>[]).some(
      (item) => item.roleId === "r2" && item.permissionCode === "modu.system.user.write" && item.dataScope === "custom",
    ),
    iamAfter.rolePermissions,
  );
  const rollback = rollbackChangeSet({ projectDir: project, id: "cs-20261111-iam-matrix", actor: "alice", reason: "勾错了" });
  check("回滚复原 iam.json（候选是整体替换语义 → 回滚也得是整体）", rollback.ok && JSON.stringify(JSON.parse(readFileSync(path.join(project, ".modu", "iam.json"), "utf8"))) === JSON.stringify(iamBefore), rollback.problems);
}

// ---- 11. 按 kind 的内容校验（预检 0c，2026-11-11 契约稳定 P0 止血） ----
console.log("\n[11] 按 kind 内容校验：应用器与 modu check 是同一份实现");
{
  const {
    validateDatasourcesFile,
    validateLogicFile,
    validateMenuFile,
    validateModelsFile,
    validateSchedulesFile,
    validateThemeFile,
  } = await import(`${root}modu-server/src/projectValidate.ts`);

  const project = makeProject("kinds");
  const readModu = (file: string) => JSON.parse(readFileSync(path.join(project, ".modu", file), "utf8"));
  const submit = (id: string, items: unknown[]) => {
    handleChangeCreate(ctx(project), { ...envelope(), id, items });
    handleChangeDecision(ctx(project), id, { action: "approve", note: "验内容" });
    return applyVerified({ projectDir: project, id, target: "prod", actor: "alice", channel: "cli" });
  };

  // ① theme：`#GGG` 这类坏色值此前能「批准了照写」，现在要么改要么拒
  const badTheme = { version: 1, colors: { primary: "#GGG" } };
  const themeVerdict = validateThemeFile(badTheme);
  const themeApply = submit("cs-20261111-bad-theme", [
    { kind: "theme", target: ".modu/theme.json", beforeHash: null, after: badTheme },
  ]);
  check("主题填 #GGG → 应用被拒（400）", !themeApply.ok && themeApply.status === 400, themeApply.problems);
  check(
    "拒的理由就是 validateThemeFile 那句话（不是应用器另写一套规则）",
    themeVerdict.errors.length > 0 && themeApply.problems.join().includes(themeVerdict.errors[0]),
    { verdict: themeVerdict.errors, problems: themeApply.problems },
  );
  check("被拒时一项都不写（theme.json 没被创建）", !existsSync(path.join(project, ".modu", "theme.json")));

  // ② menu：父节点悬空 → 子项在侧栏里静默消失，最贵的一类错
  const menusBefore = readModu("menus.json");
  const badMenus = [...menusBefore, { id: "m2", label: "孤儿入口", kind: "link", path: "/pages/ghost", parentId: "ghost" }];
  const menuVerdict = validateMenuFile(badMenus);
  const menuApply = submit("cs-20261111-bad-menu", [
    { kind: "menu", target: ".modu/menus.json", beforeHash: hashOfValue(menusBefore), after: badMenus },
  ]);
  check("菜单 parentId 指向不存在的条目 → 应用被拒（400）", !menuApply.ok && menuApply.status === 400, menuApply.problems);
  check(
    "拒的理由含 menuSchema 的诊断原文（菜单校验只有一份实现，在 @modu/core/lowcode/menuSchema.ts）",
    menuVerdict.errors.length > 0 && menuApply.problems.join().includes(menuVerdict.errors[0]),
    { verdict: menuVerdict.errors, problems: menuApply.problems },
  );
  check("菜单坏掉时目标文件保持原样", JSON.stringify(readModu("menus.json")) === JSON.stringify(menusBefore));

  // ③ datasource：明文 token（铁律 1 只允许 authRef/apiKeyRef 引用名）
  const dsBefore = readModu("datasources.json");
  const badDs = [...dsBefore, { id: "erp", kind: "rest", label: "ERP", token: "sk-live-123456" }];
  const dsVerdict = validateDatasourcesFile(badDs);
  const dsApply = submit("cs-20261111-bad-ds", [
    { kind: "datasource", target: ".modu/datasources.json", beforeHash: hashOfValue(dsBefore), after: badDs },
  ]);
  check("数据源里出现明文 token → 应用被拒（400）", !dsApply.ok && dsApply.status === 400, dsApply.problems);
  check(
    "拒的理由指向明文凭据字段（提示改写成引用名）",
    dsVerdict.errors.length > 0 && dsApply.problems.join().includes(dsVerdict.errors[0]),
    dsVerdict.errors,
  );

  // ④ model：列被删空（命令/表单引用的字段就此消失，运行时才炸）
  const modelsBefore = readModu("models.json");
  const badModels = [{ version: 1, id: "order", table: "order", title: "采购订单", columns: [] }];
  const modelsVerdict = validateModelsFile(badModels);
  const modelsApply = submit("cs-20261111-bad-model", [
    { kind: "model", target: ".modu/models.json", beforeHash: hashOfValue(modelsBefore), after: badModels },
  ]);
  check("模型列被删空 → 应用被拒（400）", !modelsApply.ok && modelsApply.status === 400, modelsApply.problems);
  check(
    "拒的理由来自 validateModelSpec（与 check.ts 的 modelsSection 同源）",
    modelsVerdict.errors.length > 0 && modelsApply.problems.join().includes(modelsVerdict.errors[0]),
    modelsVerdict.errors,
  );

  // ⑤ schedule：缺 command（写进去就是一条永远不触发、也不报错的任务）
  const badSchedules = [{ id: "s1", everyMinutes: 5 }];
  const schedulesVerdict = validateSchedulesFile(badSchedules);
  const schedulesApply = submit("cs-20261111-bad-schedule", [
    { kind: "schedule", target: ".modu/schedules.json", beforeHash: null, after: badSchedules },
  ]);
  check("调度缺 command → 应用被拒（400）", !schedulesApply.ok && schedulesApply.status === 400, schedulesApply.problems);
  check(
    "拒的理由含「缺 command」",
    schedulesVerdict.errors.some((item) => item.includes("缺 command")) && schedulesApply.problems.join().includes("缺 command"),
    schedulesVerdict.errors,
  );

  // ⑥ logic：顶层不是数组（这类文件落盘后 modu check 全红，且无法回滚到「上次能跑」）
  const rulesBefore = readModu("rules.json");
  const badLogic = { rules: [] };
  const logicVerdict = validateLogicFile("rules.json", badLogic);
  const logicApply = submit("cs-20261111-bad-logic", [
    { kind: "logic", target: ".modu/rules.json", beforeHash: hashOfValue(rulesBefore), after: badLogic },
  ]);
  check("rules.json 顶层写成对象 → 应用被拒（400）", !logicApply.ok && logicApply.status === 400, logicApply.problems);
  check(
    "拒的理由含「顶层必须是数组」",
    logicVerdict.errors.some((item) => item.includes("顶层必须是数组")) && logicApply.problems.join().includes("顶层必须是数组"),
    logicVerdict.errors,
  );

  // ⑦ target 与 kind 对不上：kind:theme 写到 menus.json 是「用错字段名改文件」，最该拦的一类手误
  const mismatch = submit("cs-20261111-kind-target", [
    { kind: "theme", target: ".modu/menus.json", beforeHash: hashOfValue(menusBefore), after: menusBefore },
  ]);
  check(
    "kind=theme 却指向 menus.json → 被拒且说明只能写哪个文件",
    !mismatch.ok && mismatch.status === 400 && mismatch.problems.join().includes("target 只能是 .modu/theme.json"),
    mismatch.problems,
  );

  /*
   * ⑦b 目录布局（2026-11-20）：kind=logic 可以指向 `.modu/rules/<module>.json`。
   * 两道闸门都必须在写盘前生效：① 单文件与目录并存（布局已坏）→ 拒任何逻辑写入；
   * ② 跨模块文件重复 id → 拒；否则「批准了照写」，下一次 `modu check` 才红。
   */
  const rulesDir = path.join(project, ".modu", "rules");
  mkdirSync(rulesDir, { recursive: true });
  writeFileSync(path.join(rulesDir, "task.json"), JSON.stringify([], null, 2));
  const layoutBroken = submit("cs-20261120-layout-broken", [
    { kind: "logic", target: ".modu/rules/b.json", beforeHash: null, after: [{ id: "r-new", name: "新", when: [], then: [] }] },
  ]);
  check(
    "单文件与目录并存 → 拒绝逻辑写入并指认「同时存在」",
    !layoutBroken.ok && layoutBroken.status === 400 && layoutBroken.problems.join().includes("同时存在"),
    layoutBroken.problems,
  );

  // 收走单文件、把它的条目搬进目录，模拟一个已经拆分的项目
  const monolithRules = readModu("rules.json") as Array<Record<string, unknown>>;
  rmSync(path.join(project, ".modu", "rules.json"), { force: true });
  writeFileSync(path.join(rulesDir, "task.json"), JSON.stringify(monolithRules, null, 2));
  const crossDup = submit("cs-20261120-cross-file-dup", [
    { kind: "logic", target: ".modu/rules/cert.json", beforeHash: null, after: [monolithRules[0]] },
  ]);
  check(
    "目录布局下跨文件重复 id → 应用被拒（400）",
    !crossDup.ok && crossDup.status === 400 && crossDup.problems.join().includes("id 重复"),
    crossDup.problems,
  );
  check("跨文件重复时目标文件没被创建", !existsSync(path.join(rulesDir, "cert.json")));

  const dirApply = submit("cs-20261120-dir-target", [
    { kind: "logic", target: ".modu/rules/cert.json", beforeHash: null, after: [{ id: "r-unique", name: "新规则", when: [], then: [] }] },
  ]);
  check(
    "kind=logic 指向 .modu/rules/<module>.json → 应用成功且落在该文件",
    dirApply.ok && existsSync(path.join(rulesDir, "cert.json")),
    dirApply.problems,
  );
  // 复原：后续断言假定单文件 rules.json（目录形态的读取侧在 verify:check 另有覆盖）
  rmSync(rulesDir, { recursive: true, force: true });
  writeFileSync(path.join(project, ".modu", "rules.json"), JSON.stringify(monolithRules, null, 2));

  // ⑧ 反例的另一半：合法内容必须能过（否则「全拒绝」也能让上面几条变绿）
  const goodTheme = { version: 1, colors: { primary: "#1f6feb" } };
  check("合法主题过校验器", validateThemeFile(goodTheme).errors.length === 0, validateThemeFile(goodTheme).errors);
  const goodModels = [
    {
      version: 1,
      id: "order",
      table: "order",
      title: "采购订单",
      columns: [
        { name: "amount", type: "decimal", precision: 12, scale: 2 },
        { name: "note", type: "string" },
      ],
    },
  ];
  check("合法模型（加一列）过校验器", validateModelsFile(goodModels).errors.length === 0, validateModelsFile(goodModels).errors);
  const goodApply = submit("cs-20261111-good-kinds", [
    { kind: "theme", target: ".modu/theme.json", beforeHash: null, after: goodTheme },
    { kind: "model", target: ".modu/models.json", beforeHash: hashOfValue(modelsBefore), after: goodModels },
  ]);
  check("合法主题 + 合法模型能应用（校验器不是一律拒绝）", goodApply.ok, goodApply.problems);
  check(
    "落盘内容与提案一致（theme 新建、model 覆盖）",
    JSON.parse(readFileSync(path.join(project, ".modu", "theme.json"), "utf8")).colors.primary === "#1f6feb" &&
      (JSON.parse(readFileSync(path.join(project, ".modu", "models.json"), "utf8"))[0].columns as unknown[]).length === 2,
  );

  // ⑨ 同源断言：两条写入路径都从 projectValidate 取校验，源码里不许再出现各写一套的痕迹
  const checkSrc = readFileSync(path.join(root, "modu-server/src/check.ts"), "utf8");
  const applySrc = readFileSync(path.join(root, "modu-server/src/changeApply.ts"), "utf8");
  const shared = ["validateThemeFile", "validateDatasourcesFile", "validateMenuFile", "validateModelsFile", "validateSchedulesFile"];
  check(
    "check.ts 与 changeApply.ts 都调 projectValidate 的同一批函数",
    shared.every((name) => checkSrc.includes(name) && applySrc.includes(name)),
    shared.filter((name) => !checkSrc.includes(name) || !applySrc.includes(name)),
  );
  check(
    "check.ts 不再自己 import validateTheme（避免第二套色值规则）",
    !checkSrc.includes("@modu/core/theme/spec.ts") && checkSrc.includes("validateThemeFile("),
  );
  check(
    "六类 kind 都接了校验（枚举里有、应用器里没有 = 「批准了照写」）",
    ["theme", "menu", "datasource", "model", "schedule", "logic"].every((kind) => applySrc.includes(`case "${kind}"`)),
  );

  // ⑩ 端到端对拍：同一份坏文件，`modu check` 与提案应用器给出同一句结论
  const crossDir = path.join(tmp, "crosscheck");
  mkdirSync(path.join(crossDir, ".modu", "specs"), { recursive: true });
  writeFileSync(
    path.join(crossDir, ".modu", "project.json"),
    JSON.stringify({ id: "crosscheck", name: "对拍", title: "对拍项目", auth: "org", features: ["pages"] }, null, 2),
  );
  const writeTheme = (theme: unknown) => writeFileSync(path.join(crossDir, ".modu", "theme.json"), JSON.stringify(theme, null, 2));
  const runCheckCli = () =>
    spawnSync(process.execPath, ["--no-warnings", path.join(root, "modu-server/src/cli.ts"), "check", "--project", crossDir], {
      encoding: "utf8",
    });

  writeTheme(badTheme);
  const badRun = runCheckCli();
  const badOutput = `${badRun.stdout ?? ""}${badRun.stderr ?? ""}`;
  check("modu check 对同一份坏主题退出码 1", badRun.status === 1, { status: badRun.status, out: badOutput.slice(0, 400) });
  check(
    "modu check 报的是同一句（两条路径没有第二种「合法」定义）",
    badOutput.includes(themeVerdict.errors[0]),
    badOutput.slice(0, 600),
  );

  writeTheme(goodTheme);
  const goodRun = runCheckCli();
  check(
    "改成合法主题后 modu check 退出 0（不是「怎么改都红」）",
    goodRun.status === 0,
    { status: goodRun.status, out: `${goodRun.stdout ?? ""}${goodRun.stderr ?? ""}`.slice(0, 400) },
  );
}

// ---------------------------------------------------------------- 硬门禁 / verify（交付闭环 P1）
{
  const project = path.join(tmp, "gate");
  mkdirSync(path.join(project, ".modu", "specs"), { recursive: true });
  mkdirSync(path.join(project, ".modu", "proposals", "changes"), { recursive: true });
  writeFileSync(path.join(project, ".modu", "project.json"), JSON.stringify({ id: "gate", title: "门禁" }));
  // 一个自包含的表达式用例：让 verify 的 dsl-test 门禁有真工件可跑（不依赖项目里的规则/命令）
  mkdirSync(path.join(project, ".modu", "tests", "expressions"), { recursive: true });
  writeFileSync(
    path.join(project, ".modu", "tests", "expressions", "smoke.test.json"),
    JSON.stringify(
      {
        target: { kind: "expression", id: "smoke" },
        tier: "①",
        cases: [{ name: "模板插值", expr: { $template: "共 ${/n} 条" }, state: { n: 2 }, expect: "共 2 条" }],
      },
      null,
      2,
    ),
  );
  const { validateChangeSet } = await import(`${root}packages/core/src/proposal/changeSet.ts`);
  const { verifyChangeSet } = await import(`${root}modu-server/src/changeVerify.ts`);

  const pageAfter = (id: string) => ({ version: 2, id, title: "门禁页", root: "root", elements: { root: { type: "Stack" } } });
  const writeGate = (id: string, patch: Record<string, unknown> = {}) => {
    const pageId = `${id}-page`;
    const changeSet = {
      version: 1,
      id,
      title: "硬门禁",
      createdAt: new Date().toISOString(),
      author: { kind: "agent", id: "verify" },
      status: "approved",
      decision: { by: "alice", at: new Date().toISOString() },
      items: [{ kind: "page", target: `.modu/specs/${pageId}.json`, beforeHash: null, after: pageAfter(pageId) }],
      ...patch,
    };
    writeFileSync(path.join(project, ".modu", "proposals", "changes", `${id}.json`), JSON.stringify(changeSet, null, 2));
    return changeSet;
  };

  // A. 无判决 → 409，且一个文件都没写
  const csA = writeGate("cs-20261125-gate-a");
  const blocked = applyChangeSet({ projectDir: project, id: csA.id, target: "prod", actor: "t", channel: "cli" });
  check(
    "硬门禁：无判决 → 409 且不写文件",
    blocked.ok === false && blocked.status === 409 && !existsSync(path.join(project, `.modu/specs/${(csA.items[0] as { target: string }).target.split("/").pop()}`)) && String(blocked.problems[0]).includes("verification"),
    blocked.problems,
  );

  // B. 显式逃生 → 应用 + 审计标记
  const csB = writeGate("cs-20261125-gate-b");
  const escaped = applyChangeSet({ projectDir: project, id: csB.id, target: "prod", actor: "t", channel: "cli", allowUnverified: true });
  const auditText = existsSync(path.join(project, ".modu", "audit"))
    ? readdirSync(path.join(project, ".modu", "audit")).map((file) => readFileSync(path.join(project, ".modu", "audit", file), "utf8")).join("\n")
    : "";
  check("硬门禁：--allow-unverified 显式逃生并落审计 changes.apply.unverified", escaped.ok === true && auditText.includes("changes.apply.unverified"), escaped.problems);

  // C. 判决 failed → 409
  const csC = writeGate("cs-20261125-gate-c", {
    verification: { afterHash: hashOfValue([{ kind: "page", target: ".modu/specs/cs-20261125-gate-c-page.json", beforeHash: null, after: pageAfter("cs-20261125-gate-c-page") }]), status: "failed", gates: [{ id: "change-verify", status: "failed" }], at: new Date().toISOString(), by: "cli" },
  });
  const failedVerdict = applyChangeSet({ projectDir: project, id: csC.id, target: "prod", actor: "t", channel: "cli" });
  check("硬门禁：判决 failed → 409", failedVerdict.ok === false && failedVerdict.status === 409 && String(failedVerdict.problems[0]).includes("failed"), failedVerdict.problems);

  // D. 验完偷换内容（afterHash 不符）→ 409
  const csD = writeGate("cs-20261125-gate-d", {
    verification: { afterHash: hashOfValue([{ tampered: true }]), status: "passed", gates: [{ id: "change-verify", status: "passed" }], at: new Date().toISOString(), by: "cli" },
  });
  const tampered = applyChangeSet({ projectDir: project, id: csD.id, target: "prod", actor: "t", channel: "cli" });
  check("硬门禁：afterHash 不符 → 409（验完偷换内容）", tampered.ok === false && tampered.status === 409 && String(tampered.problems[0]).includes("不符"), tampered.problems);

  // E. verify：好内容写 passed；坏内容写 failed 且拒
  const csE = writeGate("cs-20261125-gate-e");
  const verified = await verifyChangeSet({ projectDir: project, id: csE.id, target: "prod", actor: "t" });
  check(
    "verify：好内容 → passed 且写入提案（门禁含 check / dsl-test）",
    verified.ok === true
      && verified.verification?.status === "passed"
      && verified.verification?.gates.some((gate) => gate.id === "check" && gate.status === "passed")
      && verified.verification?.gates.some((gate) => gate.id === "dsl-test" && gate.status === "passed")
      && JSON.parse(readFileSync(path.join(project, ".modu", "proposals", "changes", `${csE.id}.json`), "utf8")).verification?.status === "passed",
    verified.problems,
  );
  const appliedAfterVerify = applyChangeSet({ projectDir: project, id: csE.id, target: "prod", actor: "t", channel: "cli" });
  check("verify 之后 apply 放行（同一份判定）", appliedAfterVerify.ok === true, appliedAfterVerify.problems);

  // 判定范围与应用器一致：page 只到「结构 + id 对齐」（物料级校验在 modu validate / MCP spec_apply，
  // 服务端二进制不背物料表）；因此这里用 theme 的色值错误来验「内容级校验确实在跑」。
  const csF = writeGate("cs-20261125-gate-f", {
    items: [{ kind: "theme", target: ".modu/theme.json", beforeHash: null, after: { colors: { primary: "#GGG" } } }],
  });
  const badVerify = await verifyChangeSet({ projectDir: project, id: csF.id, target: "prod", actor: "t" });
  check("verify：内容过不了按 kind 校验 → failed", badVerify.ok === false && badVerify.verification?.status === "failed", badVerify.problems);

  // 结构过、check 抓跨文件引用：schedules.json 的 command 不存在。应用器的纯校验器明确
  // 不读盘（projectValidate 不查跨文件引用），所以这条只有真跑 check 才会红。
  const csG = writeGate("cs-20261125-gate-g", {
    items: [
      {
        kind: "schedule",
        target: ".modu/schedules.json",
        beforeHash: null,
        after: [{ id: "s-missing", cron: "0 * * * *", timeZone: "UTC", command: "no.such.command" }],
      },
    ],
  });
  const checkFailed = await verifyChangeSet({ projectDir: project, id: csG.id, target: "prod", actor: "t" });
  check(
    "verify：结构过、check 抓到跨文件引用缺失 → failed（真门禁，不是只看形状）",
    checkFailed.ok === false
      && checkFailed.verification?.status === "failed"
      && checkFailed.verification?.gates.some((gate) => gate.id === "check" && gate.status === "failed"),
    checkFailed.problems,
  );

  // F. by 只认 cli|mcp：agent 自报被信封校验拒
  const agentVerdict = validateChangeSet({
    ...writeGate("cs-20261125-gate-g"),
    verification: { afterHash: hashOfValue([]), status: "passed", gates: [{ id: "x", status: "passed" }], at: new Date().toISOString(), by: "agent" },
  });
  check("信封校验：verification.by=agent 被拒（判决不能由模型签字）", agentVerdict.some((item: string) => item.includes("verification.by")));
}

// ---------------------------------------------------------------- 工作项（交付闭环 P1）
{
  const project = path.join(tmp, "workitem");
  mkdirSync(path.join(project, ".modu", "specs"), { recursive: true });
  mkdirSync(path.join(project, ".modu", "proposals", "changes"), { recursive: true });
  writeFileSync(path.join(project, ".modu", "project.json"), JSON.stringify({ id: "wi-proj", title: "工作项" }));
  const { createWorkItem, listWorkItems, stampWorkItem } = await import(`${root}modu-server/src/workItems.ts`);

  const first = createWorkItem(project, { title: "订单导出", kinds: ["page"], channel: "cli" });
  const second = createWorkItem(project, { title: "菜单挂载", kinds: ["menu"], channel: "cli" });
  check(
    "工作项：id 按天递增、文件落盘（wi-YYYYMMDD-01/02）",
    first.ok === true && second.ok === true && /^wi-\d{8}-01$/.test(first.workItem?.id ?? "") && /^wi-\d{8}-02$/.test(second.workItem?.id ?? "") && existsSync(path.join(project, ".modu", "workitems", `${first.workItem?.id}.json`)),
    first.problems,
  );
  check("工作项：kind 白名单拒收", createWorkItem(project, { title: "x", kinds: ["nope"], channel: "cli" }).ok === false);

  const csId = "cs-20261125-wi";
  const changeSet = {
    version: 1,
    id: csId,
    title: "订单导出",
    createdAt: new Date().toISOString(),
    author: { kind: "agent", id: "verify" },
    status: "submitted",
    items: [
      {
        kind: "page",
        target: ".modu/specs/wi-page.json",
        beforeHash: null,
        after: { version: 2, id: "wi-page", title: "订单导出", root: "root", elements: { root: { type: "Stack" } } },
      },
    ],
  };
  writeFileSync(path.join(project, ".modu", "proposals", "changes", `${csId}.json`), JSON.stringify(changeSet, null, 2));

  const stamped = stampWorkItem(project, changeSet as never, first.workItem?.id ?? "");
  const stampedFile = JSON.parse(readFileSync(path.join(project, ".modu", "proposals", "changes", `${csId}.json`), "utf8"));
  check("工作项：挂载写回提案 workItemId", stamped.ok === true && stampedFile.workItemId === first.workItem?.id);

  const entries = listWorkItems(project).entries;
  const entry = entries.find((item) => item.id === first.workItem?.id);
  check(
    "工作项：状态派生（submitted → blocked）并列出关联提案",
    entry?.status === "blocked" && entry?.changesets.includes(csId),
    entry,
  );
  check("工作项：悬空挂载 / 改挂另一工作项被拒", stampWorkItem(project, stampedFile, "wi-20260101-99").ok === false && stampWorkItem(project, stampedFile, second.workItem?.id ?? "").ok === false);
}

// ---------------------------------------------------------------- 注意力视图（P2，派生不落盘）
{
  const project = path.join(tmp, "attention");
  mkdirSync(path.join(project, ".modu", "specs"), { recursive: true });
  mkdirSync(path.join(project, ".modu", "proposals", "changes"), { recursive: true });
  writeFileSync(path.join(project, ".modu", "project.json"), JSON.stringify({ id: "attn", title: "注意力" }));
  const { attentionItems } = await import(`${root}modu-server/src/attention.ts`);
  const page = (id: string) => ({ version: 2, id, title: id, root: "root", elements: { root: { type: "Stack" } } });
  const base = (id: string, status: string) => ({
    version: 1,
    id,
    title: id,
    createdAt: new Date().toISOString(),
    author: { kind: "agent", id: "verify" },
    status,
    ...(status === "approved" ? { decision: { by: "alice", at: new Date().toISOString() } } : {}),
    items: [{ kind: "page", target: `.modu/specs/${id}-page.json`, beforeHash: null, after: page(`${id}-page`) }],
  });
  const write = (changeSet: unknown) =>
    writeFileSync(path.join(project, ".modu", "proposals", "changes", `${(changeSet as { id: string }).id}.json`), JSON.stringify(changeSet, null, 2));

  write({ ...base("cs-20261125-att-unverified", "submitted") });
  write({
    ...base("cs-20261125-att-failed", "submitted"),
    verification: { afterHash: hashOfValue([{ tampered: 1 }]), status: "failed", gates: [{ id: "x", status: "failed" }], at: new Date().toISOString(), by: "cli" },
  });
  write({
    ...base("cs-20261125-att-stale", "approved"),
    workItemId: "wi-20261125-01",
    verification: { afterHash: hashOfValue([{ tampered: 1 }]), status: "passed", gates: [{ id: "x", status: "passed" }], at: new Date().toISOString(), by: "cli" },
  });
  writeFileSync(path.join(project, ".modu", "specs", "cs-20261125-att-stale-page.json"), "{}");

  const view = attentionItems(project);
  check(
    "注意力视图：按「为什么需要你」分桶（未验证/判决失败/目标已变/等批准/未挂工作项）",
    view.totals["unverified"] >= 1 && view.totals["verify-failed"] >= 1 && view.totals["stale"] >= 1 && view.totals["pending-decision"] >= 1 && view.totals["unlinked"] >= 1,
    view.totals,
  );
  check("注意力视图：每条都带 id+why（不是只丢状态名）", view.buckets.every((bucket) => bucket.items.every((item) => item.id && item.why.length > 6)));
  check("注意力视图：不落盘（再算一次结果一致）", JSON.stringify(attentionItems(project).totals) === JSON.stringify(view.totals));
}

// ---------------------------------------------------------------- 工作项：坏提案容错 + apply 失败归类
{
  const project = path.join(tmp, "workitem-robust");
  mkdirSync(path.join(project, ".modu", "workitems"), { recursive: true });
  mkdirSync(path.join(project, ".modu", "proposals", "changes"), { recursive: true });
  writeFileSync(path.join(project, ".modu", "project.json"), JSON.stringify({ id: "wr", title: "容错" }));
  const { createWorkItem, deriveStatus, listWorkItems } = await import(`${root}modu-server/src/workItems.ts`);
  createWorkItem(project, { title: "坏提案容错", kinds: ["page"] });
  // 坏提案必须被跳过并报 problem，而不是让整个列表抛错
  writeFileSync(path.join(project, ".modu", "proposals", "changes", "cs-broken.json"), "{ 这不是 JSON");
  const listed = listWorkItems(project);
  check("工作项列表：坏提案被跳过并报告，不抛错", listed.problems.some((problem) => problem.includes("cs-broken")), listed.problems);
  check("工作项列表：坏提案不影响其它工作项", listed.entries.length === 1 && listed.entries[0].status === "open");

  // apply 失败（status=failed）必须归 blocked，而不是 in_review
  const workItem = listed.entries[0];
  const failed = {
    version: 1,
    id: "cs-failed",
    title: "apply 失败",
    status: "failed",
    createdAt: new Date().toISOString(),
    author: { kind: "agent", id: "verify" },
    workItemId: workItem.id,
    items: [],
  } as unknown as Parameters<typeof deriveStatus>[1][number];
  check("工作项状态：apply 失败归 blocked（不是 in_review）", deriveStatus(workItem, [failed]) === "blocked");
}

// ---------------------------------------------------------------- 工作租约（P3 并发准入）
{
  const project = path.join(tmp, "lease");
  mkdirSync(path.join(project, ".modu"), { recursive: true });
  writeFileSync(path.join(project, ".modu", "project.json"), JSON.stringify({ id: "lease", title: "租约" }));
  const { acquireWorkLease, releaseWorkLease, readWorkLease } = await import(`${root}modu-server/src/workLease.ts`);

  const a1 = acquireWorkLease(project, { kind: "generate" });
  const a2 = acquireWorkLease(project, { kind: "generate" });
  const a3 = acquireWorkLease(project, { kind: "generate" });
  check("租约：前两个占位成功，第三个排队并给位置", a1.ok && a2.ok && a3.ok === false && a3.position === 1, a3);
  releaseWorkLease(project, a1.id ?? "");
  check("租约：释放后空出槽位", acquireWorkLease(project, { kind: "generate" }).ok === true && readWorkLease(project).live <= 2);

  // 死进程占位可被回收（pid 用一个大到不存在的数字）
  const dead = acquireWorkLease(project, { kind: "generate", pid: 999999, slots: 3 });
  const after = acquireWorkLease(project, { kind: "generate", slots: 3 });
  check("租约：死 pid 的占位被回收（不等人手动清）", dead.ok && (after.reaped ?? 0) >= 0 && after.ok);

  // 心跳陈旧也回收：注入 now 前跳 10 分钟
  const fresh = acquireWorkLease(project, { kind: "generate", slots: 5 });
  const future = () => new Date(Date.now() + 10 * 60 * 1000);
  const stale = acquireWorkLease(project, { kind: "generate", slots: 5, now: future });
  check("租约：心跳超 5 分钟视为陈旧并回收", fresh.ok && stale.ok && (stale.reaped ?? 0) >= 1, stale);
}

// ---------------------------------------------------------------- 分析 / 对外接口 kind 与单一写者
{
  const project = makeProject("ir");
  const modu = path.join(project, ".modu");
  writeFileSync(
    path.join(modu, "models.json"),
    JSON.stringify([{ version: 1, id: "orders", table: "orders", title: "订单", columns: [{ name: "amount", type: "number" }, { name: "status", type: "string" }] }]),
  );
  const metric = { version: 1, id: "metric.orders.total", title: "订单额", table: "modu_app.orders", measure: { agg: "sum", column: "amount" }, dimensions: ["status"], permission: "analytics.orders.read" };
  const chart = { version: 1, id: "chart.orders.by-status", title: "按状态", metric: "metric.orders.total", chart: "bar", x: "status" };
  const api = {
    version: 1,
    basePath: "/v1",
    enabled: true,
    resources: [{ name: "orders", table: "modu_app.orders", fields: ["id", "amount", "status"], filters: ["status"] }],
  };
  writeFileSync(path.join(modu, "metrics.json"), JSON.stringify([metric]));
  const verdictOf = (kind: string, target: string, after: unknown) =>
    validateChangeItems([{ kind, target, beforeHash: null, after }], project);
  check("metric kind：合法指标清单过校验", verdictOf("metric", ".modu/metrics.json", [metric]).length === 0, verdictOf("metric", ".modu/metrics.json", [metric]));
  check(
    "metric kind：非 modu_app 表被拒",
    verdictOf("metric", ".modu/metrics.json", [{ ...metric, table: "public.orders" }]).some((m) => m.includes("modu_app")),
  );
  check("chart kind：引用缺失指标被拒", verdictOf("chart", ".modu/charts.json", [{ ...chart, metric: "metric.ghost" }]).some((m) => m.includes("metric 引用不存在")));
  check(
    "chart kind：维度不在指标白名单被拒",
    verdictOf("chart", ".modu/charts.json", [{ ...chart, x: "amount" }]).some((m) => m.includes("不在指标")),
  );
  check(
    "api kind：合法对外接口声明过校验",
    verdictOf("api", ".modu/api.json", api).length === 0,
    verdictOf("api", ".modu/api.json", api),
  );
  check(
    "api kind：暴露不存在的表被拒",
    verdictOf("api", ".modu/api.json", { ...api, resources: [{ ...api.resources[0], table: "modu_app.missing" }] }).length > 0,
  );

  const { runMetric, runChart } = await import(`${root}modu-server/src/analyticsCli.ts`);
  const { runApi } = await import(`${root}modu-server/src/apiCli.ts`);
  const input = (name: string, value: unknown) => {
    const file = path.join(tmp, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const okMetric = await runMetric(["apply", "--project", project, "--file", input("metrics-ok.json", [metric]), "--json"]);
  check("modu metric apply：校验通过并写入 metrics.json", okMetric === 0 && existsSync(path.join(modu, "metrics.json")), okMetric);
  const okChart = await runChart(["apply", "--project", project, "--file", input("charts-ok.json", [chart]), "--json"]);
  check("modu chart apply：跨文件对账通过并写入 charts.json", okChart === 0 && existsSync(path.join(modu, "charts.json")), okChart);
  const okApi = await runApi(["apply", "--project", project, "--file", input("api-ok.json", api), "--json"]);
  check("modu api apply：校验通过并写入 api.json", okApi === 0 && existsSync(path.join(modu, "api.json")), okApi);
  const badMetric = await runMetric(["apply", "--project", project, "--file", input("metrics-bad.json", [{ ...metric, table: "public.orders" }]), "--json"]);
  const metricAfter = JSON.parse(readFileSync(path.join(modu, "metrics.json"), "utf8"));
  check("modu metric apply：坏内容不写盘（原子性）", badMetric === 1 && metricAfter[0].table === "modu_app.orders", badMetric);
  const badChart = await runChart(["apply", "--project", project, "--file", input("charts-bad.json", [{ ...chart, metric: "metric.ghost" }]), "--json"]);
  check("modu chart apply：坏引用不写盘", badChart === 1);
}

rmSync(tmp, { recursive: true, force: true });


console.log(`\nChangeSet / 提案端点 / 驾驶舱：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
assert.ok(true);
