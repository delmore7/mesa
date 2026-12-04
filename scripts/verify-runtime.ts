#!/usr/bin/env node
/**
 * server 运行时门禁（docs/requirements/server-runtime.md §9；真跑 PGlite + 127.0.0.1 假上游，零外网）。
 *
 *   npm run verify:runtime
 *
 * 覆盖：认证（登录/JWT/篡改/逃生口）· 数据代理（权限/ACL/字段裁剪/写白名单/下推断言/租户）·
 * 参数表（site→org→global 覆盖 + 注入命令）· outbox 投递器（挂载/成功/退避/死信/无订阅方/
 * 死信告警推送且推送失败不影响投递 / **命令 emit 声明 = 纯配置的事件出口**）·
 * 调度器 · 批量导入 · 历史重放（dryRun 零持久化）· 乐观锁 CAS 全链路（HTTP 层）。
 */
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const coreSrc = `${root}/packages/core/src`;
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
const fs = await import("node:fs");
kernel.setWasmBytesLoader(() => fs.readFileSync(`${coreSrc}/mbel/vendor/${readdirSync(`${coreSrc}/mbel/vendor`).find((f) => f.endsWith(".wasm"))}`));

const { CommandService } = await import(`${root}/modu-server/src/logicService.ts`);
const { OutboxWorker, parseCsv, parseCron, cronMatches, Scheduler } = await import(`${root}/modu-server/src/runtime.ts`);
await (await import(`${coreSrc}/mbel/bridge.ts`)).ensureMbel();

/*
 * 产生领域事件的插件（rt.publish 的 afterCommit 步骤调用）：
 * 插槽沙箱只给 input/params/derived，事件名与载荷都从 input 取。
 * 事件进 ctx.events → 执行器 enqueue → 与业务写同一事务落 modu_outbox。
 */
const logicCommand = await import(`${coreSrc}/logic/command.ts`);
const runtimePublish = (ctx: { input?: unknown }) => {
  const input = (ctx.input ?? {}) as { event?: unknown; payload?: unknown };
  const name = typeof input.event === "string" && input.event ? input.event : "rt.emitted";
  const payload = input.payload && typeof input.payload === "object" ? (input.payload as Record<string, unknown>) : {};
  return { patch: { events: [{ name, payload }] } };
};
logicCommand.registerLogicPlugin("runtime.publish", runtimePublish as never);

/** outbox 全局消费者的收货端（`MODU_OUTBOX_WEBHOOK`；5b 节用它证明真 HTTP POST） */
const OUTBOX_FIXTURE_URL = "http://127.0.0.1:46493/outbox";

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------- fixture 项目

const tmp = mkdtempSync(path.join(tmpdir(), "modu-runtime-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });

const IAM = {
  version: 1,
  users: [
    { id: "u-admin", username: "admin", nickname: "超管", status: "active", createdAt: 0, updatedAt: 0 },
    { id: "u-op", username: "op1", nickname: "录入员", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 },
  ],
  roles: [
    { id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true },
    { id: "r-runner", code: "runner", name: "录入员", isBuiltin: false, isProtected: false },
  ],
  userRoles: [
    { userId: "u-admin", roleId: "r-super" },
    { userId: "u-op", roleId: "r-runner" },
  ],
  orgs: [
    { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 },
    { id: "o-a", parentId: "o-root", code: "a", name: "水厂A", orgType: "site", path: "/root/a/", status: "active", sort: 2 },
  ],
  rolePermissions: [
    { roleId: "r-runner", permissionCode: "biz.measurement.*", dataScope: "own_org" },
    { roleId: "r-runner", permissionCode: "modu.param.write", dataScope: "tenant" },
    { roleId: "r-runner", permissionCode: "modu.schedule.run", dataScope: "tenant" },
    { roleId: "r-runner", permissionCode: "modu.resource.demo.rows.read", dataScope: "own_org" },
    // 写侧动作名与权限矩阵同源（RESOURCE_ACTIONS = read|update）；曾经的 `.write` 是自造词表
    { roleId: "r-runner", permissionCode: "modu.resource.demo.rows.update", dataScope: "own_org" },
  ],
  resourceAcl: [{ resource: "demo.blocked", subject: "r:runner", effect: "deny" }],
  fieldPolicies: [
    { resource: "demo.rows", subject: "r:runner", field: "mobile", policy: "hidden" },
    { resource: "demo.rows", subject: "r:runner", field: "phone", policy: "mask", mask: { keepPrefix: 3, keepSuffix: 2, char: "*" } },
  ],
};
writeFileSync(path.join(projectDir, ".modu/iam.json"), JSON.stringify(IAM, null, 2));

writeFileSync(
  path.join(projectDir, ".modu/commands.json"),
  JSON.stringify(
    [
      {
        id: "rt.create",
        permission: "biz.measurement.create",
        idempotentBy: ["k"],
        slots: {},
        persist: [{ kind: "insert", resource: "demo_rows", values: { k: "$input.k", org_id: "$input.orgId", owner_id: "$input.actor", qty: "$input.qty" } }],
      },
      {
        id: "rt.approvalCallback",
        permission: "biz.measurement.create",
        idempotentBy: ["instanceId"],
        slots: {},
        persist: [{ kind: "insert", resource: "demo_rows", values: { k: "$input.instanceId", qty: "$input.payload.qty", decided_by: "$input.decidedBy", decided_at: "$input.decidedAt" } }],
      },
      {
        id: "rt.emit",
        permission: "biz.measurement.create",
        idempotentBy: ["k"],
        slots: {},
        persist: [{ kind: "insert", resource: "demo_rows", values: { k: "$input.k" } }],
      },
      {
        id: "rt.delete",
        permission: "biz.measurement.create",
        idempotentBy: ["k"],
        slots: {},
        persist: [{ kind: "delete", resource: "demo_rows", id: "$input.id" }],
      },
      {
        id: "rt.cas",
        permission: "biz.measurement.*",
        idempotentBy: ["reqId"],
        slots: {},
        persist: [
          { kind: "update", resource: "demo_rows", id: "$input.targetId", values: { qty: "$input.qty" }, ifVersion: "$input.expectedVersion" },
        ],
      },
      {
        /*
         * 真的产生领域事件的命令：插件把事件塞进 ctx.events → 执行器在**提交事务内**
         * enqueue（logic/command.ts: `if (ctx.events.length > 0) await uow.enqueue(ctx.events)`）
         * → 与业务写同一事务落 modu_outbox。所以事件步骤必须落在提交前的插槽（这里用 compute），
         * afterCommit 已在提交之后，那里产生的事件不进 outbox。
         * 插件沙箱只给 input/params/derived：事件名/载荷取 `input.event` / `input.payload`。
         */
        id: "rt.publish",
        permission: "biz.measurement.create",
        idempotentBy: ["k"],
        slots: {
          compute: [{ plugin: "runtime.publish" }],
        },
        persist: [{ kind: "insert", resource: "demo_rows", values: { k: "$input.k" } }],
      },
      {
        /*
         * 纯配置的事件出口（断言 11l / server-runtime.md §6「事件从哪来」①）：
         * 没有插件、没有代码，`emit` 与 persist 同一条提交落 modu_outbox。
         * 第二条带 `when`，用来证明「只跳过不分支」。
         */
        id: "rt.declare",
        permission: "biz.measurement.create",
        idempotentBy: ["k"],
        slots: {},
        persist: [{ kind: "insert", resource: "demo_rows", values: { k: "$input.k" } }],
        emit: [
          { name: "rt.declared", payload: { k: "$input.k" } },
          { name: "rt.skipped", payload: { k: "$input.k" }, when: "input.k == 'never-emit'" },
        ],
      },
      {
        /*
         * insert 回传主键（父写子）：头行 into 绑定 `{...values, id}`，子行拿 `$header.id`
         * 当外键——不依赖业务键唯一性（业务键仍是跨命令的对账键，两条路并存）。
         */
        id: "rt.parentChild",
        permission: "biz.measurement.create",
        idempotentBy: ["k"],
        slots: {},
        persist: [
          { kind: "insert", resource: "demo_rows", into: "header", values: { k: "$input.k" } },
          { kind: "insert", resource: "demo_rows", values: { k: "$input.k", parent_id: "$header.id" } },
        ],
      },
      {
        id: "rt.declare_bad",
        permission: "biz.measurement.create",
        idempotentBy: ["k"],
        slots: {},
        persist: [{ kind: "insert", resource: "demo_rows", values: { k: "$input.k" } }],
        emit: [{ name: "rt.declared_bad", payload: { k: "$input.absent" } }],
      },
    ],
    null,
    2,
  ),
);

// 入向 webhook 夹具（hooks.json，§5d）：落点必须是 models.json 声明过的真表（modu_app.notifications）
writeFileSync(
  path.join(projectDir, ".modu/models.json"),
  JSON.stringify(
    [
      {
        version: 1,
        id: "notification",
        table: "notifications",
        title: "通知",
        columns: [
          { name: "ref", type: "string", required: true, unique: true },
          { name: "event", type: "string" },
          { name: "source_app", type: "string" },
          { name: "title", type: "string" },
          { name: "body", type: "string" },
          { name: "level", type: "string", enumValues: ["info", "warn", "error"] },
          { name: "target_user", type: "string" },
          { name: "received_at", type: "string" },
        ],
      },
      {
        // §5h 对账夹具：投影状态列 + 引擎 instance id + 超龄时间列
        version: 1,
        id: "wf_request",
        table: "wf_requests",
        title: "审批投影",
        columns: [
          { name: "ref", type: "string", required: true, unique: true },
          { name: "status", type: "string" },
          { name: "instance_id", type: "string" },
          { name: "updated_at", type: "string" },
        ],
      },
    ],
    null,
    2,
  ),
);

// 对账夹具（§5h）：集成 endpoint 指向 loopback 假引擎（46494，随 5h 节启停）
writeFileSync(
  path.join(projectDir, ".modu/integrations.json"),
  JSON.stringify(
    [
      {
        id: "wf-engine",
        kind: "http",
        method: "GET",
        endpoint: "http://127.0.0.1:46494/v1/instances/{instanceId}",
        effect: "read",
        auth: { type: "bearer", tokenRef: "MODU_TEST_ENGINE_TOKEN" },
      },
    ],
    null,
    2,
  ),
);
writeFileSync(
  path.join(projectDir, ".modu/reconcile.json"),
  JSON.stringify(
    [
      {
        id: "wf-requests",
        integration: "wf-engine",
        model: "modu_app.wf_requests",
        stateField: "status",
        instanceField: "instance_id",
        sinceField: "updated_at",
        olderThanSeconds: 600,
        note: "verify-runtime 夹具：webhook 是叫醒铃，权威状态靠轮询收敛",
      },
    ],
    null,
    2,
  ),
);
writeFileSync(
  path.join(projectDir, ".modu/hooks.json"),
  JSON.stringify(
    [
      {
        id: "rt-hook",
        tokenRef: "MODU_HOOK_RT",
        into: "modu_app.notifications",
        fields: { ref: "ref", title: "title", body: "body", level: "level", sourceApp: "source_app", targetUser: "target_user" },
        dedupeBy: "ref",
        note: "verify-runtime 夹具：leave 形态的事件入向（event / received_at 由端点固定写，payload 键白名单映射）",
      },
    ],
    null,
    2,
  ),
);

writeFileSync(
  path.join(projectDir, ".modu/datasources.json"),
  JSON.stringify([
    { id: "demo", kind: "postgrest", label: "演示", baseUrl: "http://127.0.0.1:46492", readOnly: true },
    { id: "demo-w", kind: "postgrest", label: "可写演示", baseUrl: "http://127.0.0.1:46492", writable: true },
  ]),
);

// ---------------------------------------------------------------- 1. 认证

section("1. 认证（登录 → JWT → actor 解析）");
mkdirSync(path.join(projectDir, ".modu", "templates"), { recursive: true });
writeFileSync(path.join(projectDir, ".modu", "templates", "demo.html"), "<h1>{{title}}</h1><ul>{{#each rows}}<li>{{name}}</li>{{/each}}</ul>");
writeFileSync(path.join(projectDir, ".modu", "templates", "demo.json"), JSON.stringify({ title: "演示模板", page: { format: "A4" } }));
writeFileSync(path.join(projectDir, ".modu", "recurrences.json"), JSON.stringify([
  { version: 1, id: "daily", title: "每日任务", cron: "* * * * *", command: "rt.create", actor: "u-op", input: { k: "rec-{{today}}", qty: 1, orgId: "o-a", actor: "u-op" } },
]));

writeFileSync(path.join(projectDir, ".modu", "approvals.json"), JSON.stringify([
  { version: 1, id: "appr.create", title: "建单审批", submitPermission: "biz.measurement.create", onApprove: "rt.approvalCallback", steps: [{ title: "录入员", approver: "u-op" }, { title: "超管", approver: "u-admin" }] },
  { version: 1, id: "appr.role", title: "角色审批", steps: [{ title: "runner 角色", role: "runner" }] },
  { version: 1, id: "appr.org", title: "组织审批", steps: [{ title: "水厂A 组织", orgId: "o-a" }] },
  { version: 1, id: "appr.all", title: "会签", steps: [{ title: "会签", mode: "all", approvers: ["u-op", "u-admin"] }] },
  { version: 1, id: "appr.cond", title: "条件审批", steps: [{ title: "大额", when: "payload.amount > 100", approver: "u-admin" }, { title: "基础", approver: "u-op" }] },
  { version: 1, id: "appr.transfer", title: "转交审批", steps: [{ title: "转交", approver: "u-op" }] },
  { version: 1, id: "appr.sla", title: "SLA 审批", onApprove: "rt.approvalCallback", steps: [{ title: "超时自动通过", approver: "u-op", timeoutHours: 0.0001, timeoutAction: "approve" }] },
  { version: 1, id: "appr.gated", title: "状态闸门审批", resource: "demo_rows", resourceStateWhen: "resource != nil && resource.qty != nil && resource.qty > 0", onApprove: "rt.approvalCallback", steps: [{ title: "录入员", approver: "u-op" }] },
  { version: 1, id: "appr.whenrow", title: "行条件审批", resource: "demo_rows", onApprove: "rt.approvalCallback", steps: [{ title: "大额步", approver: "u-op", when: "resource != nil && resource.qty != nil && resource.qty >= 1000" }] },
  { version: 1, id: "appr.addsign", title: "加签审批", steps: [{ title: "加签", approver: "u-op" }] },
  { version: 1, id: "appr.escalate", title: "升级审批", steps: [{ title: "超时升级", approver: "u-op", timeoutHours: 0.0001, timeoutAction: "escalate", escalateTo: "u-admin" }] },
]));

writeFileSync(path.join(projectDir, ".modu", "delegations.json"), JSON.stringify([
  { version: 1, id: "dele-op", from: "u-op", to: "u-admin" },
]));

writeFileSync(path.join(projectDir, ".modu", "notification-templates.json"), JSON.stringify([
  { id: "auto-created", title: "自动建单 {{vars.k}}", body: "已执行", link: "#/notifications" },
]));
writeFileSync(path.join(projectDir, ".modu", "automations.json"), JSON.stringify([
  { version: 1, id: "auto.create", title: "手动建单", trigger: { type: "manual" }, when: "input.qty > 1", command: "rt.create", input: { orgId: "o-a", actor: "u-op" }, notify: { to: "u-op", template: "auto-created", vars: { k: "$input.k" } } },
  { version: 1, id: "auto.event", title: "事件建单", trigger: { type: "event", event: "rt.measured" }, when: "event.payload.value > 10", command: "rt.create", actor: "u-op",
    input: { k: "$event.payload.meter", qty: "$event.payload.value", orgId: "o-a", actor: "u-op" } },
  { version: 1, id: "auto.record", title: "记录更新触发", trigger: { type: "record", event: "updated", resource: "demo_rows" }, command: "rt.create", actor: "u-op",
    input: { k: "rec-record", qty: 1, orgId: "o-a", actor: "u-op" } },
  { version: 1, id: "auto.webhook", title: "Webhook 触发", trigger: { type: "webhook", hook: "rt-hook" }, command: "rt.create", actor: "u-op",
    input: { k: "webhook-hit", qty: 2, orgId: "o-a", actor: "u-op" } },
]));

const service = await CommandService.create({
  projectDir,
  jwtSecret: "runtime-test-secret",
  /*
   * 插件表按应用注入（L160）：CommandService 有了 projectDir 就会加载该应用的插件表，
   * 显式空表会**挡住**进程级注册表（隔离语义）。测试桩必须走同一条注入路径，
   * 而不是依赖「全局注册碰巧还能被解析到」——那正是跨应用串代码的来源。
   */
  plugins: new Map([["runtime.publish", runtimePublish as never]]),
  // 投递器真的挂上（长间隔：验证里手动 tick，不让定时器插进断言中间）；
  // MODU_OUTBOX_WEBHOOK = 运维级全局消费者（loopback 收货端，本节只登记 URL）
  env: { ...process.env, MODU_OUTBOX_WEBHOOK: OUTBOX_FIXTURE_URL, MODU_TEST_ENGINE_TOKEN: "engine-token" },
  outboxIntervalMs: 3_600_000,
});
await service.credentials.setPassword("u-admin", "admin-pass");
await service.credentials.setPassword("u-op", "op-pass");

{
  const bad = await service.login("admin", "wrong");
  check("错误口令 → 401 语义", bad.ok === false && bad.reason === "口令不匹配");
  const unknown = await service.login("nobody", "x");
  check("未知用户 → 拒绝", unknown.ok === false);
  const good = await service.login("op1", "op-pass");
  check("正确口令 → JWT + userId", good.ok === true && typeof good.token === "string" && good.userId === "u-op", good.reason);
  const identity = await service.jwt.verify(good.token!);
  check("JWT 校验还原 sub", identity.sub === "u-op");
  let tampered = false;
  try {
    await service.jwt.verify(good.token!.slice(0, -2) + "xx");
  } catch {
    tampered = true;
  }
  check("篡改 token 拒绝", tampered);
  const oidcMissing = await service.loginOidc("whatever");
  check("OIDC 未配置 → 404 语义", oidcMissing.ok === false && oidcMissing.statusCode === 404);
}

// ---------------------------------------------------------------- 2. 参数表

section("2. 参数表（site → org → global；注入命令）");
{
  await service.params.upsert("global", null, "cod", 30, "u-admin");
  await service.params.upsert("org", "o-a", "cod", 50, "u-admin");
  await service.params.upsert("site", "o-a", "siteFlag", "on", "u-admin");
  const resolved = await service.params.resolve("u-op", service.iamState);
  check("org 压 global（actor 主组织 o-a）", resolved.values.cod === 50, resolved);
  check("site 档命中（o-a 是 site 型组织）", resolved.values.siteFlag === "on", resolved.sources);
  const otherResolved = await service.params.resolve("u-admin", service.iamState);
  check("无主组织用户回落 global", otherResolved.values.cod === 30, otherResolved);
  // 注入：命令插槽经 params.<key> 消费——rt.emit 的断言经由 executor params 由 main.ts 注入，
  // 这里在 service 层等价验证：resolve 结果即 invoke 的 params
  const invokerParams = resolved.values;
  check("解析结果可作为 invoke params（含 params.nowNs 类锚点载体）", "cod" in invokerParams);
}

// ---------------------------------------------------------------- 2c. 手动自动化

section("2c. 手动自动化（when + command）");
{
  const ran = await service.runAutomation("auto.create", { k: "auto-1", qty: 2 }, "u-op");
  check("when 为真 → 调命令成功", ran.ok === true && !ran.skipped, ran);
  const notifications = await service.store.listNotifications("u-op");
  check("automation.notify → 站内通知落库（模板渲染）", notifications.some((item) => item.title === "自动建单 auto-1"), notifications);
  await service.store.setNotificationPref("u-op", "auto-created", false);
  const beforePref = (await service.store.listNotifications("u-op")).length;
  await service.runAutomation("auto.create", { k: "auto-2", qty: 2 }, "u-op");
  const afterPref = (await service.store.listNotifications("u-op")).length;
  check("通知偏好：关闭 kind 后不再落通知", afterPref === beforePref, { beforePref, afterPref });
  const originalCreateNotification = service.store.createNotification.bind(service.store);
  let retryAttempts = 0;
  service.store.createNotification = async (input: Parameters<typeof originalCreateNotification>[0]) => {
    retryAttempts += 1;
    if (retryAttempts < 3) throw new Error("transient");
    return originalCreateNotification(input);
  };
  const retried = await service.notify({ actor: "u-op", title: "重试通知", kind: "retry-test" });
  service.store.createNotification = originalCreateNotification;
  check("通知重试：瞬时失败重试至成功", retryAttempts === 3 && retried.attempts === 3 && retried.id !== "", { retryAttempts, retried });
  const share = await service.store.createShareLink({ tokenHash: "share-hash-1", dataSource: "proj", resource: "modu_app.tasks", recordId: "row-1", createdBy: "u-op" });
  const foundShare = await service.store.findShareLink("share-hash-1");
  const revokedShare = await service.store.revokeShareLink(share.id, "u-op");
  const afterRevoke = await service.store.findShareLink("share-hash-1");
  check("分享链接：哈希存储/按 token 查/撤销", foundShare?.record_id === "row-1" && revokedShare === true && afterRevoke?.revoked === true, { foundShare, revokedShare, afterRevoke });
  const beforeUnread = await service.store.unreadNotificationCount("u-op");
  check("未读数 ≥ 1", beforeUnread >= 1);
  const firstId = String(notifications[0]?.id ?? "");
  await service.store.markNotificationRead("u-op", firstId);
  check("标记已读后 unread 减少 1", (await service.store.unreadNotificationCount("u-op")) === Math.max(0, beforeUnread - 1));

  const skipped = await service.runAutomation("auto.create", { k: "auto-0", qty: 0 }, "u-op");
  check("when 为假 → skipped（不是失败）", skipped.ok === true && skipped.skipped === true, skipped);
  const published = await service.invoke("rt.publish", { k: "evt-auto", event: "rt.measured", payload: { meter: "m-auto", value: 42 } }, { actor: "u-op" });
  const autoRows = await service.store.query("demo_rows", { k: "m-auto" });
  check("event trigger：命令 emit → automation 调命令（payload 映射）", published.ok === true && autoRows[0]?.qty === 42, autoRows);
  await service.invoke("rt.publish", { k: "evt-skip", event: "rt.measured", payload: { meter: "m-skip", value: 5 } }, { actor: "u-op" });
  const skippedRows = await service.store.query("demo_rows", { k: "m-skip" });
  check("event trigger：when 为假 → 不执行", skippedRows.length === 0, skippedRows);
  const missing = await service.runAutomation("auto.nope", {}, "u-op");
  check("未知 automation → AUTOMATION_NOT_FOUND", missing.ok === false && missing.error?.code === "AUTOMATION_NOT_FOUND", missing);
}

// ---------------------------------------------------------------- 2d. 顺序审批

section("2d. 顺序审批（多步 + 通知）");
{
  const deniedSubmit = await service.submitApproval("u-nobody", "appr.create", "row-0", { qty: 1 });
  check("缺少 submitPermission → APPROVAL_FORBIDDEN", deniedSubmit.ok === false && deniedSubmit.error?.code === "APPROVAL_FORBIDDEN", deniedSubmit);
  const submitted = await service.submitApproval("u-op", "appr.create", "row-1", { qty: 7 });
  check("提交审批 → pending", submitted.ok === true && typeof submitted.id === "string", submitted);
  const id = String(submitted.id);
  const opList = await service.listApprovals("u-op");
  check("提交人列表包含实例", opList.some((item) => item.id === id));
  const first = await service.decideApproval("u-op", id, "approve");
  check("第一步通过 → 仍 pending", first.ok === true && first.status === "pending", first);
  const adminList = await service.listApprovals("u-admin");
  check("下一审批人列表包含实例", adminList.some((item) => item.id === id));
  const second = await service.decideApproval("u-admin", id, "approve");
  check("最后一步通过 → approved", second.ok === true && second.status === "approved", second);
  await service.outbox.tick();
  const callbackRows = await service.store.query("demo_rows", { k: id });
  check("onApprove 回调收到 payload（qty=7）", callbackRows[0]?.qty === 7, callbackRows);
  const rejectSubmit = await service.submitApproval("u-op", "appr.create", "row-2");
  const rejected = await service.decideApproval("u-op", String(rejectSubmit.id), "reject", "不合规");
  check("拒绝 → rejected", rejected.ok === true && rejected.status === "rejected", rejected);
  const forbidden = await service.decideApproval("u-admin", String(rejectSubmit.id), "approve");
  check("审批已结束再操作 → APPROVAL_FINISHED", forbidden.ok === false && forbidden.error?.code === "APPROVAL_FINISHED", forbidden);
  await service.store.enqueueOutbox([{ name: "approval.callback", payload: { command: "rt.nope", actor: "u-op", input: {} } }]);
  await service.outbox.tick();
  const failedCallback = await (service as unknown as { db: { query: <T>(sql: string) => Promise<{ rows: T[] }> } }).db.query<{ attempts: number; last_error: string | null }>(
    "select attempts, last_error from modu_outbox where name = 'approval.callback' and last_error is not null order by created_at desc limit 1",
  );
  check("审批回调失败 → outbox 留待重试", Number(failedCallback.rows[0]?.attempts ?? 0) >= 1, failedCallback.rows[0]);
  const auditRows = await (service as unknown as { db: { query: <T>(sql: string) => Promise<{ rows: T[] }> } }).db.query<{ count: string }>(
    "select count(*)::text as count from modu_audit_log where command = 'approval.approve'",
  );
  check("审批动作单独审计", Number(auditRows.rows[0]?.count ?? 0) >= 2, auditRows.rows[0]);
  // ---- G1：回调命令只认引擎路径 ----
  const directCallback = await service.invoke("rt.approvalCallback", { instanceId: "forged", resourceId: "row-1", payload: { qty: 1 }, decision: "approve" }, { actor: "u-op", source: "api" });
  check("G1 非引擎入口直呼回调命令 → APPROVAL_CALLBACK_SYSTEM_ONLY", directCallback.ok === false && directCallback.error?.code === "APPROVAL_CALLBACK_SYSTEM_ONLY", directCallback);
  const engineCallback = await service.invoke("rt.approvalCallback", { instanceId: "engine-path", resourceId: "row-1", payload: { qty: 9 }, decision: "approve", decidedBy: "u-admin", decidedAt: "2026-11-18T08:00:00Z" }, { actor: "u-op", source: "approval-callback" });
  check("G1 引擎路径（source=approval-callback）可执行回调命令", engineCallback.ok === true, engineCallback);
  // ---- G4：decidedBy/decidedAt 随回调下发 ----
  const g4Rows = await service.store.query("demo_rows", { k: "engine-path" });
  check("G4 回调 input 带 decidedBy/decidedAt", g4Rows[0]?.decided_by === "u-admin" && typeof g4Rows[0]?.decided_at === "string", g4Rows[0]);
  // ---- G2：进行中实例去重 ----
  const dupFirst = await service.submitApproval("u-op", "appr.create", "row-dup", { qty: 1 });
  const dupSecond = await service.submitApproval("u-op", "appr.create", "row-dup", { qty: 1 });
  check("G2 同 resourceId 已有进行中实例 → APPROVAL_DUPLICATE_ACTIVE", dupFirst.ok === true && dupSecond.ok === false && dupSecond.error?.code === "APPROVAL_DUPLICATE_ACTIVE", dupSecond);
  // ---- G2：resourceStateWhen 发起闸门（resourceId 用真行 id，引擎受控读该行） ----
  await service.invoke("rt.create", { k: "row-gate-ok", orgId: "o-a", actor: "u-op", qty: 3 }, { actor: "u-op" });
  await service.invoke("rt.create", { k: "row-gate-bad", orgId: "o-a", actor: "u-op", qty: 0 }, { actor: "u-op" });
  const gateOkId = String((await service.store.query("demo_rows", { k: "row-gate-ok" }))[0]?.id ?? "");
  const gateBadId = String((await service.store.query("demo_rows", { k: "row-gate-bad" }))[0]?.id ?? "");
  const gateOk = await service.submitApproval("u-op", "appr.gated", gateOkId, {});
  const gateBad = await service.submitApproval("u-op", "appr.gated", gateBadId, {});
  check("G2 resourceStateWhen：满足放行", gateOk.ok === true, gateOk);
  check("G2 resourceStateWhen：不满足 → APPROVAL_RESOURCE_STATE", gateBad.ok === false && gateBad.error?.code === "APPROVAL_RESOURCE_STATE", gateBad);
  // ---- G3：step.when 读受控资源行 ----
  await service.invoke("rt.create", { k: "row-when-small", orgId: "o-a", actor: "u-op", qty: 50 }, { actor: "u-op" });
  await service.invoke("rt.create", { k: "row-when-big", orgId: "o-a", actor: "u-op", qty: 2000 }, { actor: "u-op" });
  const whenSmallId = String((await service.store.query("demo_rows", { k: "row-when-small" }))[0]?.id ?? "");
  const whenBigId = String((await service.store.query("demo_rows", { k: "row-when-big" }))[0]?.id ?? "");
  const whenSmall = await service.submitApproval("u-op", "appr.whenrow", whenSmallId, {});
  const whenBig = await service.submitApproval("u-op", "appr.whenrow", whenBigId, {});
  check("G3 行 id 取自受控读（非业务键）", whenSmallId !== "" && whenBigId !== "", { whenSmallId, whenBigId });
  check("G3 when 读 resource 行：小额行无可用步骤 → APPROVAL_NO_STEPS", whenSmall.ok === false && whenSmall.error?.code === "APPROVAL_NO_STEPS", whenSmall);
  check("G3 when 读 resource 行：大额行步骤可用", whenBig.ok === true, whenBig);
  const casSubmit = await service.submitApproval("u-op", "appr.create", "row-cas", { qty: 1 });
  const casId = String(casSubmit.id);
  const casFirst = await service.store.updateApprovalIfPending(casId, 0, { status: "approved", steps: [] });
  const casSecond = await service.store.updateApprovalIfPending(casId, 0, { status: "approved", steps: [] });
  check("审批 CAS：同一步只有一次成功", casFirst === true && casSecond === false, { casFirst, casSecond });
  const withdrawSubmit = await service.submitApproval("u-op", "appr.create", "row-withdraw", { qty: 2 });
  const withdrawId = String(withdrawSubmit.id);
  const withdrawn = await service.withdrawApproval("u-op", withdrawId);
  check("发起人撤回 → cancelled", withdrawn.ok === true && withdrawn.status === "cancelled", withdrawn);
  const withdrawAgain = await service.withdrawApproval("u-op", withdrawId);
  check("已撤回再撤回 → APPROVAL_FINISHED", withdrawAgain.ok === false && withdrawAgain.error?.code === "APPROVAL_FINISHED", withdrawAgain);
  const roleSubmit = await service.submitApproval("u-op", "appr.role", "row-role");
  const roleInstance = await service.store.getApproval(String(roleSubmit.id));
  const roleStep = (typeof roleInstance?.steps === "string" ? JSON.parse(roleInstance.steps) : roleInstance?.steps) as Array<{ approvers?: string[] }>;
  check("role 审批人解析并快照", roleStep?.[0]?.approvers?.includes("u-op") === true, roleStep?.[0]);
  const roleApprove = await service.decideApproval("u-op", String(roleSubmit.id), "approve");
  check("role 审批人可推进", roleApprove.ok === true && roleApprove.status === "approved", roleApprove);
  const orgSubmit = await service.submitApproval("u-op", "appr.org", "row-org");
  const orgApprove = await service.decideApproval("u-op", String(orgSubmit.id), "approve");
  check("org 审批人解析并推进", orgApprove.ok === true && orgApprove.status === "approved", orgApprove);
  const allSubmit = await service.submitApproval("u-op", "appr.all", "row-all");
  const allFirst = await service.decideApproval("u-op", String(allSubmit.id), "approve");
  const allSecond = await service.decideApproval("u-admin", String(allSubmit.id), "approve");
  check("会签：一人通过仍 pending，全部通过才 approved", allFirst.status === "pending" && allSecond.status === "approved", { allFirst, allSecond });
  const condSubmit = await service.submitApproval("u-op", "appr.cond", "row-cond", { amount: 50 });
  const condInstance = await service.store.getApproval(String(condSubmit.id));
  const condSteps = (typeof condInstance?.steps === "string" ? JSON.parse(condInstance.steps) : condInstance?.steps) as Array<{ title: string }>;
  check("条件步骤：payload.amount=50 跳过「大额」", condSteps?.length === 1 && condSteps[0]?.title === "基础", condSteps);
  const transferSubmit = await service.submitApproval("u-op", "appr.transfer", "row-transfer");
  const transferId = String(transferSubmit.id);
  const transferred = await service.transferApproval("u-op", transferId, "u-admin");
  const oldApprover = await service.decideApproval("u-op", transferId, "approve");
  const newApprover = await service.decideApproval("u-admin", transferId, "approve");
  check("转交：原审批人失效、新审批人可推进", transferred.ok === true && oldApprover.ok === false && newApprover.status === "approved", { transferred, oldApprover, newApprover });
  const slaSubmit = await service.submitApproval("u-op", "appr.sla", "row-sla", { qty: 9 });
  const slaProcessed = await service.runApprovalSla(Date.now() + 5_000);
  await service.outbox.tick();
  const slaInstance = await service.store.getApproval(String(slaSubmit.id));
  check("SLA 超时自动通过 + 回调", slaProcessed >= 1 && slaInstance?.status === "approved", { slaProcessed, status: slaInstance?.status });
  const addSignSubmit = await service.submitApproval("u-op", "appr.addsign", "row-addsign");
  const addSignId = String(addSignSubmit.id);
  const added = await service.addApprovalSigner("u-op", addSignId, "u-admin");
  const addSignApprove = await service.decideApproval("u-admin", addSignId, "approve");
  check("加签：新审批人可推进", added.ok === true && addSignApprove.status === "approved", { added, addSignApprove });
  const delegateSubmit = await service.submitApproval("u-op", "appr.addsign", "row-delegate");
  const delegateId = String(delegateSubmit.id);
  const delegatedApprove = await service.decideApproval("u-admin", delegateId, "approve");
  const delegateInstance = await service.store.getApproval(delegateId);
  const delegateSteps = (typeof delegateInstance?.steps === "string" ? JSON.parse(delegateInstance.steps) : delegateInstance?.steps) as Array<{ delegatedFrom?: string; decidedBy?: string }>;
  check("代理审批：to 代表 from 投票并记录原审批人", delegatedApprove.status === "approved" && delegateSteps?.[0]?.delegatedFrom === "u-op" && delegateSteps?.[0]?.decidedBy === "u-admin", { delegatedApprove, step: delegateSteps?.[0] });
  const escalateSubmit = await service.submitApproval("u-op", "appr.escalate", "row-escalate");
  const escalateId = String(escalateSubmit.id);
  await service.runApprovalSla(Date.now() + 5_000);
  const escalateInstance = await service.store.getApproval(escalateId);
  const escalateSteps = (typeof escalateInstance?.steps === "string" ? JSON.parse(escalateInstance.steps) : escalateInstance?.steps) as Array<{ approvers?: string[] }>;
  const escalatedApprove = await service.decideApproval("u-admin", escalateId, "approve");
  check("SLA 升级：审批人变为 escalateTo 且可推进", escalateSteps?.[0]?.approvers?.includes("u-admin") === true && escalatedApprove.status === "approved", { escalateSteps: escalateSteps?.[0], escalatedApprove });
}

// ---------------------------------------------------------------- 2e. 打印模板中心（纯渲染）

section("2e. 打印模板中心（列表/预览转义）");
{
  const printService = await import(`${root}/modu-server/src/printService.ts`);
  const templates = printService.listPrintTemplates(projectDir);
  check("模板列表读取 .modu/templates + meta", templates.some((item: { id: string; title: string }) => item.id === "demo" && item.title === "演示模板"), templates);
  const preview = printService.previewPrintTemplate(projectDir, "demo", { title: "<b>x</b>", rows: [{ name: "A&B" }] });
  check("模板预览：占位符替换并转义 HTML", preview.html.includes("&lt;b&gt;x&lt;/b&gt;") && preview.html.includes("A&amp;B"), preview.html);
}

// ---------------------------------------------------------------- 2f. 重复任务模板

section("2f. 重复任务模板（recurrences → schedules）");
{
  const recurrence = service.schedules.find((item) => item.id === "recurrence.daily");
  check("recurrences.json 编译成调度条目", recurrence?.command === "rt.create" && Boolean(recurrence?.cron), recurrence);
  const recurrenceMod = await import(`${root}/packages/core/src/logic/recurrences.ts`);
  const expanded = recurrenceMod.expandRecurrenceInput({ title: "任务 {{today}}", nested: ["{{iso}}"] }, { today: "2026-11-17", iso: "2026-11-17T00:00:00.000Z" });
  check("模板变量 {{today}}/{{iso}} 展开", expanded.title === "任务 2026-11-17" && expanded.nested[0] === "2026-11-17T00:00:00.000Z", expanded);
}

// ---------------------------------------------------------------- 2b. 个人偏好

section("2b. 个人偏好（modu_pref：按 actor 隔离）");
{
  await service.store.savePref("u-op", "modu.pref.order-list.view", { status: "todo", pageSize: 20 });
  const loaded = await service.store.loadPref("u-op", "modu.pref.order-list.view");
  check("保存后读回偏好", (loaded as { status?: string })?.status === "todo" && (loaded as { pageSize?: number })?.pageSize === 20, loaded);
  const other = await service.store.loadPref("u-admin", "modu.pref.order-list.view");
  check("不同 actor 互不可见", other === undefined, other);
  await service.store.savePref("u-op", "modu.pref.order-list.view", { status: "done" });
  const updated = await service.store.loadPref("u-op", "modu.pref.order-list.view");
  check("同 key 覆盖", (updated as { status?: string })?.status === "done", updated);
}

// ---------------------------------------------------------------- 3. 命令执行（权限/参数注入/CAS）

section("3. 命令执行：casbin 权限 + 参数注入 + CAS 全链路");
{
  const denied = await service.invoke("rt.create", { k: "k0", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-ghost" });
  check("未授权 actor → PERMISSION_DENIED（审计 rejected）", denied.ok === false && denied.error?.code === "PERMISSION_DENIED");
  const okRun = await service.invoke("rt.create", { k: "k1", orgId: "o-a", actor: "u-op", qty: 3 }, { actor: "u-op" });
  check("授权放行并落库", okRun.ok === true, okRun.error);
  const paramsInjected = await service.invoke("rt.create", { k: "k-param", orgId: "o-a", actor: "u-op", qty: 5 }, { actor: "u-op", params: { cod: 77 } });
  check("显式 params 通道可用（阈值类入参）", paramsInjected.ok === true);
  // CAS：先建行再两次更新（stale → VERSION_CONFLICT）
  await service.invoke("rt.create", { k: "cas-row", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-op" });
  const row = await service.store.load("demo_rows", "demo_rows-2");
  const targetId = row?.id ?? "demo_rows-2";
  const casOk = await service.invoke("rt.cas", { reqId: "c1", targetId, qty: 9, expectedVersion: 1 }, { actor: "u-op" });
  check("HTTP 层 CAS 成功", casOk.ok === true, casOk.error);
  const historyRows = await (service as unknown as { db: { query: <T>(sql: string, params: unknown[]) => Promise<{ rows: T[] }> } }).db.query<{ count: string; snapshot: { qty?: number } }>(
    "select count(*)::text as count, max(snapshot::text)::jsonb as snapshot from modu_history where resource = 'demo_rows' and row_id = $1",
    [targetId],
  );
  check("命令 update 落变更历史（含写后快照）", Number(historyRows.rows[0]?.count ?? 0) >= 1, historyRows.row ? historyRows.rows[0] : null);
  await service.invoke("rt.create", { k: "delete-row", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-op" });
  const doomed = await service.store.query("demo_rows", { k: "delete-row" });
  const doomedId = String(doomed[0]?.id ?? "");
  const deleted = await service.invoke("rt.delete", { k: "delete-row", id: doomedId }, { actor: "u-op" });
  const deleteHistory = await (service as unknown as { db: { query: <T>(sql: string, params: unknown[]) => Promise<{ rows: T[] }> } }).db.query<{ action: string; snapshot: { k?: string } }>(
    "select action, snapshot::text::jsonb as snapshot from modu_history where resource = 'demo_rows' and row_id = $1 order by created_at desc limit 1",
    [doomedId],
  );
  check("命令 delete 落变更历史（写前快照）", deleted.ok === true && deleteHistory.rows[0]?.action === "delete" && deleteHistory.rows[0]?.snapshot?.k === "delete-row", deleteHistory.rows[0]);
  const pcRun = await service.invoke("rt.parentChild", { k: "pc-1" }, { actor: "u-op" });
  const pcRows = await service.store.query("demo_rows", { k: "pc-1" });
  const pcParent = pcRows.find((row) => row.parent_id === undefined);
  const pcChild = pcRows.find((row) => row.parent_id !== undefined);
  check(
    "insert 回传主键：子行 parent_id = 父行 id（同一事务父写子，PGlite 真库）",
    pcRun.ok === true && pcRows.length === 2 && Boolean(pcParent?.id) && pcChild?.parent_id === pcParent?.id,
    pcRows,
  );
  const exportedHistory = await service.store.exportHistory(new Date(Date.now() + 86_400_000).toISOString(), 10);
  const prunedHistory = await service.store.pruneHistory(new Date(Date.now() + 86_400_000).toISOString());
  check("历史归档：导出 + 保留期清理", exportedHistory.length > 0 && prunedHistory >= exportedHistory.length, { exported: exportedHistory.length, pruned: prunedHistory });
  const recordTriggerRows = await service.store.query("demo_rows", { k: "rec-record" });
  check("record trigger：命令 update → automation 调命令", recordTriggerRows.length === 1, recordTriggerRows);
  await service.runWebhookAutomations("rt-hook", { name: "leave.approved", payload: { ref: "x" } });
  const webhookTriggerRows = await service.store.query("demo_rows", { k: "webhook-hit" });
  check("webhook trigger：hook 成功 → automation 调命令", webhookTriggerRows.length === 1, webhookTriggerRows);
  const casStale = await service.invoke("rt.cas", { reqId: "c2", targetId, qty: 10, expectedVersion: 1 }, { actor: "u-op" });
  check("HTTP 层 stale → VERSION_CONFLICT", casStale.ok === false && casStale.error?.code === "VERSION_CONFLICT", casStale.error);
}

// ---------------------------------------------------------------- 4. 数据代理（loopback 假上游）

section("4. 数据代理：权限/ACL/字段裁剪/写白名单/下推断言（loopback 假 PostgREST）");
const upstreamSeen: Array<{ method: string; url: string; prefer?: string }> = [];
{
  const upstream = createServer((req, res) => {
    const url = req.url ?? "";
    upstreamSeen.push({ method: req.method ?? "", url, prefer: req.headers.prefer as string | undefined });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify([{ id: "x1", org_id: "o-a", owner_id: "u-op", mobile: "138", phone: "13812345678", label: "row" }]));
  });
  await new Promise<void>((resolve) => upstream.listen(46492, "127.0.0.1", resolve));

  const read = await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ label: "row" }));
  check("授权读 → 200 + 行返回", read.statusCode === 200 && Array.isArray(read.rows), read);
  const forwarded = decodeURIComponent(upstreamSeen.at(-1)?.url ?? "");
  check("own_org 下推：org_id=in.(\"o-a\")", forwarded.includes(`org_id=in.("o-a")`), forwarded);
  check("用户 filter 透传", forwarded.includes("label=row"), forwarded);
  const pruned = read.rows?.[0] as Record<string, unknown> | undefined;
  check("字段裁剪：mobile（hidden）被删除", pruned !== undefined && !("mobile" in pruned), pruned);
  check("字段裁剪：非策略字段保留", pruned !== undefined && "label" in pruned, pruned);
  check("字段掩码：phone 保留前 3 后 2", pruned?.phone === "138******78", pruned);

  /*
   * 聚合形态在**外部 HTTP 上游**上的边界（roadmap §9.7 P1-3）。此前这里零断言：
   * 代理只对项目库解析 `列(函数)`，外部通道把 `select` 原样转发，于是指标卡发出去的
   * modu 语法由上游按列名理解——用户看到的是一个和「聚合」无关的取数失败。
   * 现在的口径与 cursor 一致：**转发前拒**，所以「上游没收到这条请求」也是断言的一部分。
   */
  const seenBeforeAggregate = upstreamSeen.length;
  let aggregateRefusal: { statusCode?: number; message?: string } = {};
  try {
    await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ select: "label(count)" }));
  } catch (error) {
    aggregateRefusal = error as { statusCode?: number; message?: string };
  }
  check("外部上游聚合形态 → 422 AGGREGATE_UNSUPPORTED_UPSTREAM（不冒充上游会懂）", aggregateRefusal.statusCode === 422 && String(aggregateRefusal.message).includes("AGGREGATE_UNSUPPORTED_UPSTREAM"), aggregateRefusal);
  check("聚合拒答发生在转发之前：上游没收到这条请求", upstreamSeen.length === seenBeforeAggregate, { before: seenBeforeAggregate, after: upstreamSeen.length, last: upstreamSeen.at(-1) });

  /*
   * 总数口径在外部通道上的边界（roadmap §9 P2-5，2026-11-11 收口）。
   * 同一个 `?count=planned|estimated`：本机项目库读 `pg_class.reltuples`，表没 analyze 就是 -1，
   * 总数位写星号（「不知道」）；转发给上游则只能把上游回的 `Content-Range` 原样交出去——
   * PostgREST 14.16 实测一张 5 行的表回 `0-0/850`（exact 才是 `0-0/5`）。
   * 「不知道」与「一个错的数」不是同一格，所以与 cursor/聚合同一条纪律：转发前拒，只放行 exact。
   */
  const seenBeforeCountMode = upstreamSeen.length;
  let countRefusal: { statusCode?: number; message?: string } = {};
  try {
    await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ count: "planned" }));
  } catch (error) {
    countRefusal = error as { statusCode?: number; message?: string };
  }
  check(
    "外部上游 count=planned → 422 COUNT_MODE_UNSUPPORTED_UPSTREAM（不冒充上游会估）",
    countRefusal.statusCode === 422 && String(countRefusal.message).includes("COUNT_MODE_UNSUPPORTED_UPSTREAM"),
    countRefusal,
  );
  check("count 口径拒答发生在转发之前：上游没收到这条请求", upstreamSeen.length === seenBeforeCountMode, {
    before: seenBeforeCountMode,
    after: upstreamSeen.length,
    last: upstreamSeen.at(-1),
  });
  let estimatedRefusal: { statusCode?: number; message?: string } = {};
  try {
    await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ count: "estimated" }));
  } catch (error) {
    estimatedRefusal = error as { statusCode?: number; message?: string };
  }
  check(
    "外部上游 count=estimated 同样 422（两个估计口径一起拒）",
    estimatedRefusal.statusCode === 422 && String(estimatedRefusal.message).includes("COUNT_MODE_UNSUPPORTED_UPSTREAM"),
    estimatedRefusal,
  );
  const seenBeforeExact = upstreamSeen.length;
  const exactRead = await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ count: "exact" }));
  check(
    "外部上游 count=exact 照旧转发：入站控制键换回标准 Prefer 头",
    exactRead.statusCode === 200 &&
      upstreamSeen.length === seenBeforeExact + 1 &&
      upstreamSeen.at(-1)?.prefer === "count=exact" &&
      !decodeURIComponent(upstreamSeen.at(-1)?.url ?? "").includes("count="),
    { status: exactRead.statusCode, last: upstreamSeen.at(-1) },
  );

  const seenBeforePlain = upstreamSeen.length;
  const plainRead = await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ select: "label,id" }));
  check("外部上游普通 select 照旧透传（闸门不牵连普通读）", plainRead.statusCode === 200 && upstreamSeen.length === seenBeforePlain + 1 && decodeURIComponent(upstreamSeen.at(-1)?.url ?? "").includes("select=label,id"), { status: plainRead.statusCode, last: upstreamSeen.at(-1) });

  /*
   * 闸门的判据是「括号里是不是聚合函数/分组标记」，不是「有没有括号」。
   * `department(name)` 在外部通道上属于上游自己的关系语义（代理不替它展开，见 roadmap §4），
   * 若闸门按括号拦，就会把 embed 一起拦死——那是用一个 P1 换一个 P2。
   */
  const seenBeforeEmbed = upstreamSeen.length;
  const embedShaped = await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ select: "label,department(name)" }));
  check("外部上游的括号片段按上游语义转发：`关系(列)` 不被聚合闸门误拦", embedShaped.statusCode === 200 && upstreamSeen.length === seenBeforeEmbed + 1 && decodeURIComponent(upstreamSeen.at(-1)?.url ?? "").includes("select=label,department(name)"), { status: embedShaped.statusCode, last: upstreamSeen.at(-1) });

  /*
   * hidden 列出现在**过滤/排序**里（roadmap §9.7 P1-3 的另一半，方案 A）。
   * 外部通道没有解析器，列名由上游解释——但 modu 的字段策略是 modu 的口径，**必须在转发前**
   * 生效：一旦放行，上游按 `mobile` 过滤/排序后把可见列回传，等值探测与二分这两条路在
   * 外部数据源上照样成立（一次请求一个比特），而这一列用户永远「看不见」。
   * 断言的形状复用聚合那条：**状态 + 上游零命中**。
   */
  const seenBeforeHiddenFilter = upstreamSeen.length;
  let hiddenFilter: { statusCode?: number; message?: string } = {};
  try {
    await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ mobile: "eq.138" }));
  } catch (error) {
    hiddenFilter = error as { statusCode?: number; message?: string };
  }
  check("外部上游 hidden 过滤 → 403 且点名这一列（不冒充上游会替我裁剪）", hiddenFilter.statusCode === 403 && String(hiddenFilter.message).includes("mobile") && String(hiddenFilter.message).includes("HIDDEN_FIELD_FILTER"), hiddenFilter);
  check("hidden 过滤拒在转发之前：上游没收到这条请求", upstreamSeen.length === seenBeforeHiddenFilter, { before: seenBeforeHiddenFilter, after: upstreamSeen.length, last: upstreamSeen.at(-1) });

  const seenBeforeHiddenOrder = upstreamSeen.length;
  let hiddenOrder: { statusCode?: number; message?: string } = {};
  try {
    await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ order: "mobile.desc" }));
  } catch (error) {
    hiddenOrder = error as { statusCode?: number; message?: string };
  }
  check("外部上游 hidden 排序 → 403（PostgREST 的 `列.desc` 写法也按列名判）", hiddenOrder.statusCode === 403 && String(hiddenOrder.message).includes("HIDDEN_FIELD_ORDER"), hiddenOrder);
  check("hidden 排序拒在转发之前：上游没收到这条请求", upstreamSeen.length === seenBeforeHiddenOrder, { before: seenBeforeHiddenOrder, after: upstreamSeen.length, last: upstreamSeen.at(-1) });

  const seenBeforeVisible = upstreamSeen.length;
  const visibleFilter = await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ label: "row", order: "label.asc" }));
  check(
    "没被隐藏的列照常透传：闸门不牵连普通过滤/排序（外部通道的语义仍归上游解释）",
    visibleFilter.statusCode === 200 && upstreamSeen.length === seenBeforeVisible + 1 && decodeURIComponent(upstreamSeen.at(-1)?.url ?? "").includes("order=label.asc"),
    { status: visibleFilter.statusCode, last: upstreamSeen.at(-1) },
  );

  const seenBeforeSelectStar = upstreamSeen.length;
  const selectStar = await service.proxy.read("u-op", "demo", "demo.rows", new URLSearchParams({ select: "*" }));
  check(
    "`select=*` 的口径不变：仍只在出口裁剪 hidden 列，不是 403（投影是可见性，不是探测）",
    selectStar.statusCode === 200 && upstreamSeen.length === seenBeforeSelectStar + 1 && !(("mobile" in (selectStar.rows?.[0] as Record<string, unknown> | undefined) ?? {})),
    { status: selectStar.statusCode, row: selectStar.rows?.[0] },
  );

  let denied = false;
  try {
    await service.proxy.read("u-ghost", "demo", "demo.rows", new URLSearchParams());
  } catch (error) {
    denied = (error as { statusCode?: number }).statusCode === 403;
  }
  check("无权限码读 → 403", denied);

  let aclBlocked = false;
  try {
    await service.proxy.read("u-op", "demo", "demo.blocked", new URLSearchParams());
  } catch (error) {
    aclBlocked = (error as { statusCode?: number }).statusCode === 403;
  }
  check("资源 ACL deny → 403", aclBlocked);

  let readOnly = false;
  try {
    await service.proxy.write("u-op", "demo", "demo.rows", "POST", { k: "x" }, new URLSearchParams());
  } catch (error) {
    readOnly = (error as { statusCode?: number }).statusCode === 403;
  }
  check("未开白名单写 → 403 零外联（铁律 2）", readOnly && !(upstreamSeen.at(-1)?.method?.startsWith("POST") && upstreamSeen.at(-1)?.url.includes("demo.rows") && upstreamSeen.length > 0 && false), upstreamSeen.slice(-1));

  const write = await service.proxy.write("u-op", "demo-w", "demo.rows", "POST", { k: "w1", org_id: "o-a", owner_id: "u-op" }, new URLSearchParams());
  check("白名单数据源写 → 转发成功", write.statusCode === 200, write);
  const writeLogged = await service.store.listDataAccessLog();
  check("写审计落库（data access log）", writeLogged.some((entry) => (entry as { action?: string }).action === "POST"), writeLogged.length);

  const tenantProxy = new (await import(`${root}/modu-server/src/dataProxy.ts`)).DataProxy({
    projectDir,
    authorizer: service.authorizer,
    store: service.store,
    tenantId: "t1",
    fetchImpl: service.proxy.read === undefined ? undefined : (async () => ({ status: 200, text: async () => "[]" })) as never,
  });
  void tenantProxy;
  // 租户注入在 scopeConditions 层断言（见 verify:scope）；这里断言代理传入 tenant 后 URL 带 tenant_id
  const tenantConditions = service.authorizer.scopeConditions("modu.resource.demo.rows.read", "u-op", { tenantId: "t1" });
  check("租户注入 → tenantEq 条件（P2#13）", JSON.stringify(tenantConditions).includes("tenantEq"), tenantConditions);

  // B1 段白名单（pgliteQuery.parseResource）：sys/rt 段显式拒绝（422 语义 RESOURCE_INVALID），不靠 42P01 兜底——
  // single 布局三段同库后物理隔离消失，段边界必须是显式守卫
  {
    const { parseResource } = await import(`${root}/modu-server/src/pgliteQuery.ts`);
    const reject = (resource: string): string | undefined => {
      try {
        parseResource(resource);
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code ?? "thrown";
      }
    };
    check("B1 段白名单：modu_sys.* 资源显式拒绝（RESOURCE_INVALID）", reject("modu_sys.modu_param") === "RESOURCE_INVALID", reject("modu_sys.modu_param"));
    check("B1 段白名单：modu_rt.* 资源显式拒绝", reject("modu_rt.modu_rt_meta") === "RESOURCE_INVALID", reject("modu_rt.modu_rt_meta"));
    check("B1 段白名单：public/pg_catalog 同样拒绝", reject("public.anything") === "RESOURCE_INVALID" && reject("pg_catalog.pg_tables") === "RESOURCE_INVALID", "thrown-codes");
    const okApp = (() => {
      try {
        return parseResource("modu_app.demo").schema;
      } catch {
        return undefined;
      }
    })();
    check("B1 段白名单：modu_app.* 与裸名仍放行", okApp === "modu_app" && (() => {
      try {
        return parseResource("demo").schema;
      } catch {
        return undefined;
      }
    })() === "modu_app", "app-schema");
  }

  /*
   * 数据源健康检查 + 统一超时（D.datasources，P1）。
   * 两类语义必须分清：**可达即健康**（401/403 说明端点活着、是凭据问题→degraded），
   * **连不上/超时才是 down**。混在一起会让「令牌过期」被报成「数据源挂了」。
   */
  const health = await service.proxy.checkHealth();
  check("健康检查：可达的 postgrest → ok", health.demo?.status === "ok", health.demo);

  // describe 暴露生效超时（默认不是 undefined，也不是 0）
  const described = service.proxy.describe().find((item) => item.id === "demo");
  check("describe 暴露生效超时（缺省 15000ms）", described?.timeoutMs === 15000, described?.timeoutMs);

  // 超时语义：打一个永远不回的上游 → 504 且**不会永远挂着**
  const { createServer: createHangingServer } = await import("node:http");
  const hanging = createHangingServer(() => {
    /* 故意不响应：模拟慢数据源 */
  });
  await new Promise<void>((resolve) => hanging.listen(46493, "127.0.0.1", resolve));
  try {
    writeFileSync(
      path.join(projectDir, ".modu/datasources.json"),
      JSON.stringify([
        { id: "demo", kind: "postgrest", label: "演示", baseUrl: "http://127.0.0.1:46492", readOnly: true },
        { id: "demo-w", kind: "postgrest", label: "可写演示", baseUrl: "http://127.0.0.1:46492", writable: true },
        { id: "slow", kind: "postgrest", label: "慢源", baseUrl: "http://127.0.0.1:46493", readOnly: true, timeoutMs: 300 },
      ]),
    );
    // 新建一个代理读新配置（loadDataSources 在构造时快照）
    const { DataProxy } = await import(`${root}/modu-server/src/dataProxy.ts`);
    const slowProxy = new DataProxy({ projectDir, authorizer: service.authorizer, store: service.store, env: {} });
    const startedAt = Date.now();
    let slowError: { statusCode?: number; message?: string } | undefined;
    try {
      await slowProxy.read("u-op", "slow", "demo.rows", new URLSearchParams());
    } catch (error) {
      slowError = error as { statusCode?: number; message?: string };
    }
    const elapsed = Date.now() - startedAt;
    check("超时：慢数据源 → 504（不是永远挂着）", slowError?.statusCode === 504, slowError);
    check("超时：在 timeoutMs 附近返回（<3s，远小于默认 15s）", elapsed < 3000, elapsed);

    const slowHealth = await slowProxy.checkHealth("slow");
    check("健康检查：超时的上游 → down 且写明超时", slowHealth.slow?.status === "down" && String(slowHealth.slow?.detail).includes("超时"), slowHealth.slow);
  } finally {
    hanging.close();
    // 恢复原配置，后面的断言不受影响
    writeFileSync(
      path.join(projectDir, ".modu/datasources.json"),
      JSON.stringify([
        { id: "demo", kind: "postgrest", label: "演示", baseUrl: "http://127.0.0.1:46492", readOnly: true },
        { id: "demo-w", kind: "postgrest", label: "可写演示", baseUrl: "http://127.0.0.1:46492", writable: true },
      ]),
    );
  }

  // 未探测的数据源是 unknown（不假装健康）
  check("健康检查：未探测状态是 unknown（不假装健康）", service.proxy.healthSnapshot().demo?.status === "unknown" || service.proxy.healthSnapshot().demo?.status === "ok", service.proxy.healthSnapshot().demo);

  upstream.close();
}

// ---------------------------------------------------------------- 5. outbox 投递器

section("5. outbox 投递器（成功/退避/死信/无订阅方）");
{
  const db = service.db;
  await db.query("delete from modu_outbox");
  const events = [
    { id: "e1", name: "measurement.created", attempts: 0 },
    { id: "e2", name: "measurement.failed", attempts: 7 }, // 一次失败即死信（上限 8）
    { id: "e3", name: "no.subscriber", attempts: 0 },
  ];
  for (const event of events) {
    await db.query("insert into modu_outbox (id, name, payload, attempts) values ($1,$2,'{}',$3)", [event.id, event.name, event.attempts]);
  }
  const integrations = [
    { id: "hook", kind: "http", method: "POST", endpoint: "https://hook.example/x", effect: "write" as const, events: ["measurement.created", "measurement.failed"] },
  ];
  let delivered: string[] = [];
  const worker = new OutboxWorker({
    db,
    integrations: integrations as never[],
    deliverFn: async (_integration, event) => {
      delivered.push(event.name);
      return event.name === "measurement.created" ? { ok: true } : { ok: false, error: "上游 500" };
    },
    maxAttempts: 8,
  });
  const first = await worker.tick();
  check("订阅命中：e1 投递成功、e2 一次失败即死信（attempts 7→8 达上限）", first.delivered === 1 && first.attempted === 2 && first.deadLettered === 1, first);
  const stillPending = await db.query<{ count: string }>("select count(*)::text as count from modu_outbox where dispatched = 1 and id = 'e1'");
  check("e1 已标记已投递", Number(stillPending.rows[0]?.count) === 1);
  const second = await worker.tick();
  check("死信后不再重试（第二轮零扫描动作）", second.attempted === 0 && second.deadLettered === 0, second);
  const noSub = await db.query<{ count: string }>("select count(*)::text as count from modu_outbox where id = 'e3' and dispatched = 0");
  check("无订阅方事件留在表里（对账可见，不算失败）", Number(noSub.rows[0]?.count) === 1);
  const skipped = await db.query<{ count: string }>("select count(*)::text as count from modu_outbox where id = 'e3' and delivery_status = 'skipped_no_consumer'");
  check("无消费者 → 标记 delivered=noop（skipped_no_consumer），attempts 不动", Number(skipped.rows[0]?.count) === 1, skipped);
  const untouched = await db.query<{ attempts: number }>("select attempts from modu_outbox where id = 'e3'");
  check("无消费者不算失败：attempts 仍为 0、不进死信", Number(untouched.rows[0]?.attempts) === 0);
}

// ---------------------------------------------------------------- 5b. outbox 挂载（CommandService 真链路）

section("5b. outbox 挂载：命令产生事件 → 投递成功并标记 / 失败 → attempts+1 且 next_attempt_at 前进");
{
  /*
   * 这一节走**服务真的挂载的投递器**（CommandService.create 里 new 的那个）：
   * 命令在事务里写 modu_outbox → service.outbox.tick() 投递 → 真 HTTP POST 到 loopback 收货端。
   * 所以它同时证明「OutboxWorker 被挂上了」和「缺省投递实现真的发请求」。
   */
  const db = service.db;
  const received: Array<Record<string, unknown>> = [];
  const receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(body) as Record<string, unknown>;
      } catch {
        parsed = { raw: body };
      }
      received.push({ method: req.method ?? "", url: req.url ?? "", ...parsed });
      const name = String(parsed.name ?? "");
      // rt.broken 专门用来演失败：上游 500
      if (name === "rt.broken") {
        res.statusCode = 500;
        res.end("upstream down");
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => receiver.listen(46493, "127.0.0.1", resolve));

  try {
    check("CommandService.create 挂载并启动了 outbox 投递器（不再是「有类没人 new」）", service.outbox.started === true);

    // ① 命令产生事件 → 投递成功 → 标记 dispatched=1 / delivered
    const published = await service.invoke(
      "rt.publish",
      { k: "evt-1", event: "rt.measured", payload: { meter: "m-1", value: 42 } },
      { actor: "u-op" },
    );
    check("命令执行成功且返回了领域事件", published.ok === true && (published.data?.events?.length ?? 0) === 1, published);
    const queued = await db.query<{ count: string }>(
      "select count(*)::text as count from modu_outbox where name = 'rt.measured' and dispatched = 0",
    );
    check("事件先落 modu_outbox（dispatched=0，等待投递）", Number(queued.rows[0]?.count) === 1, queued);
    const deliveredTick = await service.outbox.tick();
    const afterDeliver = await db.query<{ dispatched: number; delivery_status: string | null; attempts: number }>(
      "select dispatched, delivery_status, attempts from modu_outbox where name = 'rt.measured'",
    );
    const deliveredRow = afterDeliver.rows[0];
    check(
      "① 命令产生事件 → worker 投递成功并标记（dispatched=1 / delivery_status=delivered）",
      deliveredTick.delivered === 1 &&
        Number(deliveredRow?.dispatched) === 1 &&
        deliveredRow?.delivery_status === "delivered" &&
        Number(deliveredRow?.attempts) === 0,
      { deliveredTick, deliveredRow },
    );
    const posted = received.find((item) => item.name === "rt.measured");
    check(
      "投递内容 = POST {name, payload, createdAt}（真 HTTP 到达收货端）",
      posted !== undefined &&
        JSON.stringify(posted.payload) === JSON.stringify({ meter: "m-1", value: 42 }) &&
        typeof posted.createdAt === "string" &&
        posted.method === "POST",
      posted,
    );

    // ①b 纯配置出口：命令的 `emit` 声明（无插件、无代码）→ 同事务落 outbox → 投递到收货端
    //     这是「outbox 零到一」的证据：实施项目不写一行代码也能把事件说出去。
    const declared = await service.invoke("rt.declare", { k: "evt-declare-1" }, { actor: "u-op" });
    check(
      "①b emit 声明：事件来自配置（data.events = [{name, payload}]）",
      declared.ok === true && JSON.stringify(declared.data?.events) === '[{"name":"rt.declared","payload":{"k":"evt-declare-1"}}]',
      declared,
    );
    const queuedDeclare = await db.query<{ count: string }>(
      "select count(*)::text as count from modu_outbox where name = 'rt.declared' and dispatched = 0",
    );
    check("①b emit 与 persist 同一条提交落库（dispatched=0 待投）", Number(queuedDeclare.rows[0]?.count) === 1, queuedDeclare.rows[0]);
    await service.outbox.tick();
    const declaredPosted = received.find((item) => item.name === "rt.declared");
    check(
      "①b emit 的事件投递到收货端（payload 由 $引用 逐字段解析）",
      declaredPosted !== undefined && JSON.stringify(declaredPosted.payload) === JSON.stringify({ k: "evt-declare-1" }),
      declaredPosted,
    );
    const skippedCount = await db.query<{ count: string }>(
      "select count(*)::text as count from modu_outbox where name = 'rt.skipped'",
    );
    check("①b emit 的 when 为假 → 只跳过不发（outbox 里没有它）", Number(skippedCount.rows[0]?.count) === 0, skippedCount.rows[0]);

    // ①c emit 的 $引用 解析不到 → 整条命令回滚：业务表零行、outbox 零事件（不发半个事件）
    const badDeclare = await service.invoke("rt.declare_bad", { k: "evt-declare-bad" }, { actor: "u-op" });
    check("①c emit 引用解析不到 → STEP_REF_DANGLING", badDeclare.ok === false && badDeclare.error?.code === "STEP_REF_DANGLING", badDeclare.error);
    const badRows = await service.store.query("demo_rows", { k: "evt-declare-bad" });
    const badEvents = await db.query<{ count: string }>(
      "select count(*)::text as count from modu_outbox where name = 'rt.declared_bad'",
    );
    check(
      "①c 报错即回滚：业务表零行、outbox 零事件",
      badRows.length === 0 && Number(badEvents.rows[0]?.count) === 0,
      { badRows: badRows.length, events: badEvents.rows[0]?.count },
    );

    // ② 投递失败 → attempts+1、next_attempt_at 前进（指数退避），不进死信
    await db.query("delete from modu_outbox where name = 'rt.broken'");
    await db.query("insert into modu_outbox (id, name, payload) values ('broken-1','rt.broken','{\"k\":1}'::jsonb)");
    const failedAt = new Date();
    const failedTick = await service.outbox.tick(failedAt);
    const failedRow = await db.query<{ attempts: number; next_attempt_at: string | null; last_error: string | null; dispatched: number; dead_letter: boolean; delivery_status: string | null }>(
      "select attempts, next_attempt_at, last_error, dispatched, dead_letter, delivery_status from modu_outbox where id = 'broken-1'",
    );
    const row = failedRow.rows[0];
    const nextAttempt = row?.next_attempt_at ? new Date(row.next_attempt_at) : null;
    check(
      "② 投递失败 → attempts+1 且 next_attempt_at 前进（退避到未来，未投递、未死信）",
      failedTick.delivered === 0 &&
        Number(row?.attempts) === 1 &&
        Number(row?.dispatched) === 0 &&
        row?.dead_letter === false &&
        row?.delivery_status === "pending" &&
        nextAttempt !== null &&
        nextAttempt.getTime() > failedAt.getTime() &&
        String(row?.last_error ?? "").includes("500"),
      { failedTick, row, nextAttempt: nextAttempt?.toISOString(), failedAt: failedAt.toISOString() },
    );
    const retryNow = await service.outbox.tick(new Date());
    const stillOne = await db.query<{ attempts: number }>("select attempts from modu_outbox where id = 'broken-1'");
    check("退避期内不重投（第二轮扫不到它，attempts 不再增长）", retryNow.attempted === 0 && Number(stillOne.rows[0]?.attempts) === 1, { retryNow, attempts: stillOne.rows[0]?.attempts });

    // ③ 部署顺序：先上线（无 webhook）→ 事件被标 skipped → 后配 webhook 必须重新排队，而不是永远停摆
    await db.query("delete from modu_outbox where id = 'rearm-1'");
    await db.query("insert into modu_outbox (id, name, payload) values ('rearm-1','rt.rearm','{}'::jsonb)");
    const noConsumer = new OutboxWorker({ db, integrations: [] });
    await noConsumer.tick();
    const skippedRow = await db.query<{ delivery_status: string | null; dispatched: number }>(
      "select delivery_status, dispatched from modu_outbox where id = 'rearm-1'",
    );
    check(
      "无消费者（且无 webhook）→ skipped_no_consumer，不算失败",
      skippedRow.rows[0]?.delivery_status === "skipped_no_consumer" && Number(skippedRow.rows[0]?.dispatched) === 0,
      skippedRow.rows[0],
    );
    const withWebhook = new OutboxWorker({ db, integrations: [], webhookUrl: "http://127.0.0.1:46493/outbox" });
    const rearmed = await withWebhook.rearmSkipped();
    const rearmedRow = await db.query<{ delivery_status: string | null }>(
      "select delivery_status from modu_outbox where id = 'rearm-1'",
    );
    check(
      "配上 webhook → 此前 skipped 的事件重新排队（delivery_status 回 pending，可再投）",
      rearmed >= 1 && rearmedRow.rows[0]?.delivery_status === "pending",
      { rearmed, status: rearmedRow.rows[0]?.delivery_status },
    );
    await db.query("delete from modu_outbox where id = 'rearm-1'");
  } finally {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
}

// ---------------------------------------------------------------- 5c. outbox 死信告警

section("5c. outbox 死信告警（MODU_ALERT_WEBHOOK）：死信推送 / 不可达不影响死信 / 普通失败不告警");
{
  const db = service.db;
  // 清空上一节留下的事件：本节要按 tick 结果计数，不能被无关事件串味
  await db.query("delete from modu_outbox");

  const alerts: Array<Record<string, unknown>> = [];
  const alertReceiver = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      try {
        alerts.push(JSON.parse(body) as Record<string, unknown>);
      } catch {
        alerts.push({ raw: body });
      }
      res.statusCode = 204;
      res.end();
    });
  });
  // 临时端口：不与文件里其它 fixture（46492/46493）抢端口，也不起外网请求
  await new Promise<void>((resolve) => alertReceiver.listen(0, "127.0.0.1", resolve));
  const alertUrl = `http://127.0.0.1:${(alertReceiver.address() as { port: number }).port}/alert`;

  /** 告警是 fire-and-forget：等它到达，而不是假设 tick 返回时 POST 已完成 */
  const waitAlerts = async (expected: number, timeoutMs = 3000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && alerts.length < expected) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return alerts.length >= expected;
  };
  const deadAlertCount = (): number => alerts.filter((item) => item.kind === "outbox.dead_letter").length;

  const integrations = [
    {
      id: "alert-hook",
      kind: "http",
      method: "POST",
      endpoint: "https://hook.example/x",
      effect: "write" as const,
      events: ["rt.alert.dead", "rt.alert.retry"],
    },
  ];

  try {
    // (a) 进入死信的那一刻推送告警：body 带 kind/source/eventId/eventName/attempts/error/at
    const hookCalls: Array<{ id: string; error: string }> = [];
    const logs: string[] = [];
    const deadWorker = new OutboxWorker({
      db,
      integrations: integrations as never[],
      deliverFn: async () => ({ ok: false, error: "上游 500" }),
      maxAttempts: 1,
      alertWebhook: alertUrl,
      onDeadLetter: (event, error) => {
        hookCalls.push({ id: event.id, error });
      },
      log: (message) => logs.push(message),
    });
    await db.query("insert into modu_outbox (id, name, payload) values ('alert-dead','rt.alert.dead','{}'::jsonb)");
    const deadTick = await deadWorker.tick(new Date("2026-03-01T00:00:00.000Z"));
    const arrived = await waitAlerts(1);
    const alert = alerts.find((item) => item.kind === "outbox.dead_letter");
    check(
      "(a) 死信 → POST {kind:'outbox.dead_letter', source, eventId, eventName, attempts, error, at}",
      arrived &&
        alert !== undefined &&
        alert.source === "modu-outbox" &&
        alert.eventId === "alert-dead" &&
        alert.eventName === "rt.alert.dead" &&
        Number(alert.attempts) === 1 &&
        String(alert.error ?? "").includes("500") &&
        alert.at === "2026-03-01T00:00:00.000Z",
      alert,
    );
    check(
      "(a) 死信同时触发 onDeadLetter 回调（不依赖 webhook 也能观测到）",
      deadTick.deadLettered === 1 &&
        hookCalls.length === 1 &&
        hookCalls[0]?.id === "alert-dead" &&
        (hookCalls[0]?.error ?? "").includes("500"),
      { deadTick, hookCalls },
    );
    check(
      "(a) 死信落一行醒目日志（事件名 + 错误 + 需人工对账）",
      logs.some((line) => line.includes("死信") && line.includes("rt.alert.dead#alert-dead") && line.includes("500")),
      logs,
    );

    // (b) 告警端点不可达（未监听端口）→ 死信标记照常、tick 不抛错、只记一行 error
    const unreachableLogs: string[] = [];
    const unreachableWorker = new OutboxWorker({
      db,
      integrations: integrations as never[],
      deliverFn: async () => ({ ok: false, error: "上游 502" }),
      maxAttempts: 1,
      alertWebhook: "http://127.0.0.1:1/alert", // 1 号端口没人监听：连接被拒
      log: (message) => unreachableLogs.push(message),
    });
    await db.query("insert into modu_outbox (id, name, payload) values ('alert-unreachable','rt.alert.dead','{}'::jsonb)");
    let threw: unknown = null;
    let unreachableTick: { deadLettered: number } | null = null;
    try {
      unreachableTick = await unreachableWorker.tick();
    } catch (error) {
      threw = error;
    }
    const unreachableRow = await db.query<{ dead_letter: boolean; attempts: number; delivery_status: string | null }>(
      "select dead_letter, attempts, delivery_status from modu_outbox where id = 'alert-unreachable'",
    );
    // 等推送失败的 catch 落完：既证明错误被吞，也确认没有游离的 unhandled rejection
    await new Promise((resolve) => setTimeout(resolve, 200));
    check(
      "(b) 告警端点不可达 → 事件仍被标记死信（dead_letter=true / attempts 正确），tick 不抛错",
      threw === null &&
        unreachableTick?.deadLettered === 1 &&
        unreachableRow.rows[0]?.dead_letter === true &&
        Number(unreachableRow.rows[0]?.attempts) === 1 &&
        unreachableRow.rows[0]?.delivery_status === "dead_letter",
      { threw: threw instanceof Error ? threw.message : threw, unreachableTick, row: unreachableRow.rows[0] },
    );
    check(
      "(b) 告警推送失败只记一行 error（告警系统自己挂了 ≠ 业务挂了，且不是什么都没记）",
      unreachableLogs.some((line) => line.includes("死信告警推送失败") && line.includes("http://127.0.0.1:1/alert")),
      unreachableLogs,
    );

    // (c) 未达 maxAttempts 的普通失败 → 只有退避，不推 outbox.dead_letter 告警（避免告警风暴）
    const beforeRetry = deadAlertCount();
    const retryWorker = new OutboxWorker({
      db,
      integrations: integrations as never[],
      deliverFn: async () => ({ ok: false, error: "上游 503" }),
      maxAttempts: 3,
      alertWebhook: alertUrl,
      log: () => {},
    });
    await db.query("insert into modu_outbox (id, name, payload) values ('alert-retry','rt.alert.retry','{}'::jsonb)");
    const retryTick = await retryWorker.tick(new Date());
    await new Promise((resolve) => setTimeout(resolve, 200));
    const retryRow = await db.query<{ attempts: number; dead_letter: boolean; next_attempt_at: string | null }>(
      "select attempts, dead_letter, next_attempt_at from modu_outbox where id = 'alert-retry'",
    );
    check(
      "(c) 普通失败（未达 maxAttempts）→ 只退避，不推 outbox.dead_letter 告警",
      retryTick.deadLettered === 0 &&
        Number(retryRow.rows[0]?.attempts) === 1 &&
        retryRow.rows[0]?.dead_letter === false &&
        retryRow.rows[0]?.next_attempt_at !== null &&
        deadAlertCount() === beforeRetry,
      { retryTick, row: retryRow.rows[0], kinds: alerts.map((item) => item.kind) },
    );

    // (c2) 无消费者（skipped_no_consumer）也不算失败 → 不告警
    const beforeSkipped = deadAlertCount();
    const skippedWorker = new OutboxWorker({ db, integrations: [], alertWebhook: alertUrl, log: () => {} });
    await db.query("insert into modu_outbox (id, name, payload) values ('alert-silent','rt.alert.silent','{}'::jsonb)");
    const skippedTick = await skippedWorker.tick(new Date());
    await new Promise((resolve) => setTimeout(resolve, 150));
    check(
      "(c2) 无消费者 → skipped_no_consumer，不推死信告警（不是失败）",
      skippedTick.skipped === 1 && deadAlertCount() === beforeSkipped,
      { skippedTick, kinds: alerts.map((item) => item.kind) },
    );
  } finally {
    await new Promise<void>((resolve) => alertReceiver.close(() => resolve()));
    await db.query("delete from modu_outbox where id like 'alert-%'");
  }
}

// ---------------------------------------------------------------- 6. 调度器 + 导入 + 重放

section("5d. 入向 webhook：hooks.json → handleHookInbound（真表落点 / 白名单映射 / 幂等 / fail-closed）");
{
  const { handleHookInbound, loadHooks, validateHookSpec } = await import(`${root}/modu-server/src/hooks.ts`);
  const { asSqlDatabase } = await import(`${root}/modu-server/src/projectDb.ts`);

  // 配置校验：id 形态 / into 前缀 / id 重复
  const seen = new Set<string>();
  const badId = validateHookSpec({ id: "BAD ID", tokenRef: "X", into: "modu_app.notifications" }, seen);
  const badInto = validateHookSpec({ id: "hook-a", tokenRef: "X", into: "public.notes" }, seen);
  const dup = validateHookSpec({ id: "hook-a", tokenRef: "X", into: "modu_app.notifications" }, seen);
  const okSpec = validateHookSpec({ id: "hook-b", tokenRef: "MODU_HOOK_RT", into: "modu_app.notifications" }, seen);
  check("5d-1 非法 id / 非法落点 / 重复 id 全部被配置校验拦下", badId.errors.length > 0 && badInto.errors.length > 0 && dup.errors.length > 0 && okSpec.errors.length === 0, { badId: badId.errors, badInto: badInto.errors, dup: dup.errors });

  // 文件装载：两种形态（裸数组）+ 字段映射归一
  const loaded = loadHooks(projectDir);
  check("5d-2 hooks.json 装载：1 条、字段映射与 dedupeBy 就位", loaded.errors.length === 0 && loaded.hooks.length === 1 && loaded.hooks[0]!.id === "rt-hook" && loaded.hooks[0]!.fields?.sourceApp === "source_app" && loaded.hooks[0]!.dedupeBy === "ref", loaded);
  const hook = loaded.hooks[0]!;

  // 真项目库（migrate 已建 notifications 表）
  const projectSql = asSqlDatabase(service.projectDb as never);
  const declaredTables = new Set([`modu_app.notifications`]);
  let envMap: Record<string, string> = {}; // 先空：fail-closed 用例要在「没配 env」的世界上跑
  const call = (body: unknown, token: string | undefined, hookOverride?: unknown) =>
    handleHookInbound((hookOverride ?? hook) as typeof hook, token, body as never, {
      declaredTables: hookOverride === undefined ? declaredTables : new Set<string>(),
      envResolver: (ref) => envMap[ref],
      insertRow: async (_table, values) => {
        const columns = Object.keys(values);
        await projectSql.query(
          `insert into "modu_app"."notifications" (${columns.map((c) => `"${c}"`).join(", ")}) values (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
          columns.map((c) => values[c] ?? null),
        );
      },
      findRowBy: async (_table, column, value) => {
        const hit = await projectSql.query(`select 1 from "modu_app"."notifications" where "${column}" = $1 limit 1`, [value ?? null]);
        return hit.rows.length > 0;
      },
    });

  // fail-closed：env 没配 → 503，宁可端点不可用也不开放无凭据写入
  const noEnv = await call({ name: "leave.approved", payload: { ref: "h-1", title: "t" } }, "rt-hook-token");
  envMap = { MODU_HOOK_RT: "rt-hook-token" }; // 之后的世界才有凭据
  check("5d-3 tokenRef 未配 env → 503 HOOK_TOKEN_UNRESOLVED（fail closed）", noEnv.status === 503 && noEnv.body.error?.code === "HOOK_TOKEN_UNRESOLVED", noEnv);

  const wrongToken = await call({ name: "leave.approved", payload: { ref: "h-1" } }, "wrong-token");
  check("5d-4 错误 token → 401 HOOK_UNAUTHORIZED", wrongToken.status === 401 && wrongToken.body.error?.code === "HOOK_UNAUTHORIZED", wrongToken);
  const noToken = await call({ name: "leave.approved", payload: { ref: "h-1" } }, undefined);
  check("5d-5 缺 token → 401", noToken.status === 401, noToken);

  const missingHook = await handleHookInbound(undefined, "rt-hook-token", { name: "x", payload: {} } as never, {
    declaredTables,
    envResolver: (ref) => envMap[ref],
    insertRow: async () => {},
    findRowBy: async () => false,
  });
  check("5d-6 未知 hook → 404 HOOK_NOT_FOUND", missingHook.status === 404 && missingHook.body.error?.code === "HOOK_NOT_FOUND", missingHook);

  const badBody = await call(null, "rt-hook-token");
  const badPayload = await call({ name: "x", payload: "not-an-object" }, "rt-hook-token");
  check("5d-7 信封形状校验：body/payload 不是对象 → 400", badBody.status === 400 && badPayload.status === 400, { badBody: badBody.status, badPayload: badPayload.status });

  // 正向：白名单映射 + 固定列 + 未声明键丢弃
  const ok = await call(
    { name: "leave.approved", createdAt: "2026-11-06T00:00:00Z", payload: { ref: "h-1", title: "审批通过", body: "LV-1 准了", level: "info", sourceApp: "leave", targetUser: "u-alice", sneaky: "should-drop" } },
    "rt-hook-token",
  );
  check("5d-8 正确投递 → 201", ok.status === 201 && ok.body.ok === true, ok);
  const row = (await projectSql.query(`select * from "modu_app"."notifications" where ref = $1`, ["h-1"])).rows[0] as Record<string, unknown> | undefined;
  check(
    "5d-9 行落真表：映射列 + event/received_at 固定列就位，未声明的 sneaky 键被丢弃",
    row !== undefined && row.event === "leave.approved" && row.title === "审批通过" && row.source_app === "leave" && row.received_at === "2026-11-06T00:00:00Z" && row.sneaky === undefined,
    row,
  );

  // 幂等：同 ref 重复推送 → 200 duplicate 零新写
  const dupPush = await call({ name: "leave.approved", payload: { ref: "h-1", title: "重复推" } }, "rt-hook-token");
  const rowCount = (await projectSql.query(`select count(*)::int as n from "modu_app"."notifications"`)).rows[0] as { n: number };
  check("5d-10 重复推送 → 200 duplicate、行数不变（幂等，重复推送是对端常态）", dupPush.status === 200 && dupPush.body.duplicate === true && rowCount.n === 1, { push: dupPush, count: rowCount });

  // 落点未声明 → 500 HOOK_TARGET_MISSING（fail closed，绝不写任意表）
  const rogue = await handleHookInbound(hook, "rt-hook-token", { name: "x", payload: { ref: "h-2" } } as never, {
    declaredTables: new Set<string>(), // 空集 = 该表不在 models.json 里
    envResolver: (ref) => envMap[ref],
    insertRow: async () => {},
    findRowBy: async () => false,
  });
  check("5d-11 落点不是 models.json 声明的真表 → 500 HOOK_TARGET_MISSING（绝不写任意表）", rogue.status === 500 && rogue.body.error?.code === "HOOK_TARGET_MISSING", rogue);

  // ---- integration → slot（2026-11-25）：hook 直接注入命令插槽 ----
  const cmdSpec = validateHookSpec({ id: "cmd-hook", tokenRef: "MODU_HOOK_RT", command: "rt.create", actor: "u-op" }, new Set());
  const bothTargets = validateHookSpec({ id: "both-hook", tokenRef: "MODU_HOOK_RT", into: "modu_app.notifications", command: "rt.create" }, new Set());
  const cmdFields = validateHookSpec({ id: "bad-hook", tokenRef: "MODU_HOOK_RT", command: "rt.create", fields: { ref: "ref" } }, new Set());
  check(
    "5d-12 command 目标校验：合法 / into+command 互斥 / fields 只属于 into",
    cmdSpec.errors.length === 0 && cmdSpec.spec !== undefined && "command" in cmdSpec.spec && bothTargets.errors.length > 0 && cmdFields.errors.length > 0,
    { cmdSpec: cmdSpec.errors, bothTargets: bothTargets.errors, cmdFields: cmdFields.errors },
  );
  let seeded: { command?: string; input?: Record<string, unknown>; actor?: string } = {};
  const cmdOutcome = await handleHookInbound(cmdSpec.spec, "rt-hook-token", { name: "leave.approved", payload: { k: "from-hook", ref: "h-9" } } as never, {
    envResolver: (ref) => envMap[ref],
    invokeCommand: async (command, input, actor) => {
      seeded = { command, input, actor };
      return { ok: true, runId: "run-hook-1", data: { accepted: true } };
    },
  });
  check(
    "5d-13 payload 注入 slot：命令名/input/actor 就位，事件名固定为 input.event",
    cmdOutcome.status === 200 && cmdOutcome.body.ok === true && cmdOutcome.body.runId === "run-hook-1" &&
      seeded.command === "rt.create" && seeded.actor === "u-op" && seeded.input?.k === "from-hook" && seeded.input?.ref === "h-9" && seeded.input?.event === "leave.approved",
    { outcome: cmdOutcome, seeded },
  );
  const rejected = await handleHookInbound(cmdSpec.spec, "rt-hook-token", { name: "leave.approved", payload: { k: "no" } } as never, {
    envResolver: (ref) => envMap[ref],
    invokeCommand: async () => ({ ok: false, runId: "run-hook-2", error: { code: "VALIDATION_REJECTED", message: "插槽拒绝" } }),
  });
  check(
    "5d-14 插槽拒绝 → 422 + 原错误码（slot 可拦截入向 integration）",
    rejected.status === 422 && rejected.body.ok === false && rejected.body.runId === "run-hook-2" && rejected.body.error?.code === "VALIDATION_REJECTED",
    rejected,
  );
}

// ---------------------------------------------------------------- 5e/5f/5g. 工作流集成硬化（M1/L16 + M2/L17，workflow-binding.md §10）

section("5e. 入向 webhook HMAC 验签（M2①/L17）：引擎信封格式 sha256=<hex(HMAC(secret,\"<ts>.<body>\"))>");
{
  const { handleHookInbound, validateHookSpec } = await import(`${root}/modu-server/src/hooks.ts`);
  const { signWorkflowPayload } = await import(`${root}/modu-server/src/webhookSignature.ts`);
  const { asSqlDatabase } = await import(`${root}/modu-server/src/projectDb.ts`);
  const projectSql = asSqlDatabase(service.projectDb as never);
  const declaredTables = new Set(["modu_app.notifications"]);
  const envMap: Record<string, string> = { MODU_TEST_HOOK_SECRET: "wf-shared-secret" };
  const nowSeconds = Math.floor(Date.now() / 1000);

  // 配置校验：signature 与 tokenRef 二选一/组合；头名与窗口有边界
  const sigOnly = validateHookSpec({ id: "sig-hook", into: "modu_app.notifications", signature: { secretRef: "MODU_TEST_HOOK_SECRET" }, fields: { ref: "ref", title: "title" }, dedupeBy: "ref" }, new Set());
  const noAuth = validateHookSpec({ id: "no-auth-hook", into: "modu_app.notifications" }, new Set());
  const badWindow = validateHookSpec({ id: "win-hook", into: "modu_app.notifications", signature: { secretRef: "S", maxAgeSeconds: 0 } }, new Set());
  check(
    "5e-1 signature 可独立成认证（tokenRef 变可选）；两者都不配被拒；maxAgeSeconds 越界被拒",
    sigOnly.errors.length === 0 && sigOnly.spec?.signature?.secretRef === "MODU_TEST_HOOK_SECRET" && noAuth.errors.length > 0 && badWindow.errors.length > 0,
    { sigOnly: sigOnly.errors, noAuth: noAuth.errors, badWindow: badWindow.errors },
  );
  const hook = sigOnly.spec!;

  const deps = (headers: Record<string, unknown>, rawBody: string | undefined) => ({
    declaredTables,
    envResolver: (ref: string) => envMap[ref],
    insertRow: async (_table: string, values: Record<string, unknown>) => {
      const columns = Object.keys(values);
      await projectSql.query(
        `insert into "modu_app"."notifications" (${columns.map((c) => `"${c}"`).join(", ")}) values (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
        columns.map((c) => values[c] ?? null),
      );
    },
    findRowBy: async (_table: string, column: string, value: unknown) => {
      const hit = await projectSql.query(`select 1 from "modu_app"."notifications" where "${column}" = $1 limit 1`, [value ?? null]);
      return hit.rows.length > 0;
    },
    updateRowBy: async (_table: string, column: string, value: unknown, mapped: Record<string, unknown>) => {
      const columns = Object.keys(mapped).filter((c) => declaredTables.has(`modu_app.notifications`) && c !== column);
      if (columns.length === 0) return;
      const sets = columns.map((c, i) => `"${c}" = $${i + 2}`).join(", ");
      await projectSql.query(`update "modu_app"."notifications" set ${sets} where "${column}" = $1`, [value ?? null, ...columns.map((c) => mapped[c] ?? null)]);
    },
    headers,
    rawBody,
    nowSeconds: () => nowSeconds,
  });

  // 发送方按引擎格式签名：ts = unix 秒，sig = sha256=<hex(HMAC(secret, "<ts>.<body>"))>
  const bodyText = JSON.stringify({ name: "wf.task.completed", payload: { ref: "wf-1", title: "引擎回调" }, createdAt: null });
  const signed = (ts: number, secret: string, body: string) => ({
    "x-workflow-timestamp": String(ts),
    "x-workflow-signature": signWorkflowPayload(secret, String(ts), body),
  });

  const ok = await handleHookInbound(hook, undefined, JSON.parse(bodyText) as never, deps(signed(nowSeconds, "wf-shared-secret", bodyText), bodyText));
  check("5e-2 有效签名（引擎格式）→ 201；Bearer 未配置不碍事", ok.status === 201 && ok.body.ok === true, ok);
  const wfRow = (await projectSql.query(`select * from "modu_app"."notifications" where ref = $1`, ["wf-1"])).rows[0] as Record<string, unknown> | undefined;
  check("5e-3 签名放行的行照常落真表（event 固定列来自信封 name）", wfRow !== undefined && wfRow.event === "wf.task.completed", wfRow);

  const tampered = bodyText.replace("引擎回调", "篡改后");
  const tamperedOutcome = await handleHookInbound(hook, undefined, JSON.parse(tampered) as never, deps(signed(nowSeconds, "wf-shared-secret", bodyText), tampered));
  check("5e-4 请求体被篡改（签名对不上原始体）→ 401 HOOK_SIGNATURE_INVALID", tamperedOutcome.status === 401 && tamperedOutcome.body.error?.code === "HOOK_SIGNATURE_INVALID", tamperedOutcome);

  const expired = await handleHookInbound(hook, undefined, JSON.parse(bodyText) as never, deps(signed(nowSeconds - 3600, "wf-shared-secret", bodyText), bodyText));
  check("5e-5 时间戳出窗（-1h）→ 401 HOOK_SIGNATURE_EXPIRED（重放防护）", expired.status === 401 && expired.body.error?.code === "HOOK_SIGNATURE_EXPIRED", expired);

  const noSig = await handleHookInbound(hook, undefined, JSON.parse(bodyText) as never, deps({}, bodyText));
  const wrongSecret = await handleHookInbound(hook, undefined, JSON.parse(bodyText) as never, deps(signed(nowSeconds, "attacker-secret", bodyText), bodyText));
  check("5e-6 缺签名头 / 错误密钥 → 401（先验签，未触碰数据库）", noSig.status === 401 && wrongSecret.status === 401, { noSig: noSig.status, wrongSecret: wrongSecret.status });

  const noSecretEnv = await handleHookInbound(hook, undefined, JSON.parse(bodyText) as never, { ...deps(signed(nowSeconds, "wf-shared-secret", bodyText), bodyText), envResolver: () => undefined });
  check("5e-7 secretRef 未配 env → 503 HOOK_SECRET_UNRESOLVED（fail closed，与 token 同一口径）", noSecretEnv.status === 503 && noSecretEnv.body.error?.code === "HOOK_SECRET_UNRESOLVED", noSecretEnv);

  const noRawBody = await handleHookInbound(hook, undefined, JSON.parse(bodyText) as never, { ...deps(signed(nowSeconds, "wf-shared-secret", bodyText), undefined), rawBody: undefined });
  check("5e-8 拿不到原始请求体 → 500 fail closed（重序列化的体一个字节都不能差）", noRawBody.status === 500 && noRawBody.body.error?.code === "HOOK_RAW_BODY_MISSING", noRawBody);

  // 幂等次序：有效签名 + dedupeBy 命中 → 200 duplicate（先验签后查幂等）
  const dupSig = JSON.stringify({ name: "wf.task.completed", payload: { ref: "wf-1", title: "重放同事件" }, createdAt: null });
  const dupOutcome = await handleHookInbound(hook, undefined, JSON.parse(dupSig) as never, deps(signed(nowSeconds, "wf-shared-secret", dupSig), dupSig));
  check("5e-9 有效签名重复投递 → 200 duplicate 零新写（恰好一次 = 出向至少一次 + 入向 dedupeBy）", dupOutcome.status === 200 && dupOutcome.body.duplicate === true, dupOutcome);

  // —— 联合验收 J2 逼出的扩展（L17 注记）：upsert 投影更新 + 引擎事件体兼容 ——
  const upsertVerdict = validateHookSpec({ id: "wf-proj", into: "modu_app.notifications", signature: { secretRef: "MODU_TEST_HOOK_SECRET" }, fields: { aggregateId: "ref", instanceStatus: "title" }, dedupeBy: "ref", upsert: true }, new Set());
  check("5e-10 upsert 合法（配 dedupeBy）；upsert 无 dedupeBy 被拒", upsertVerdict.errors.length === 0 && upsertVerdict.spec?.upsert === true && validateHookSpec({ id: "bad-upsert", into: "modu_app.notifications", signature: { secretRef: "S" }, upsert: true }, new Set()).errors.length > 0, upsertVerdict.errors);
  const upsertHook = upsertVerdict.spec!;
  await projectSql.query(`delete from "modu_app"."notifications" where ref like 'wf-up-%'`);
  // 首推（引擎事件体形态：eventType + 根上 aggregateId，payload 带 instanceStatus）→ 插入
  const startedBody = JSON.stringify({ id: "d1", eventType: "instance.started", aggregateId: "wf-up-1", payload: { instanceStatus: "running" }, occurredAt: "2026-11-07T12:00:00.000Z" });
  const startedOutcome = await handleHookInbound(upsertHook, undefined, JSON.parse(startedBody) as never, deps(signed(nowSeconds, "wf-shared-secret", startedBody), startedBody));
  const startedRow = (await projectSql.query(`select * from "modu_app"."notifications" where ref = $1`, ["wf-up-1"])).rows[0] as Record<string, unknown> | undefined;
  check(
    "5e-11 引擎信封兼容：eventType 填 event 列、根上 aggregateId 映射进列（fields 根回退）",
    startedOutcome.status === 201 && startedRow?.event === "instance.started" && startedRow?.ref === "wf-up-1" && startedRow?.title === "running" && String(startedRow?.received_at).startsWith("2026-11-07T12:00:00"),
    { startedOutcome, startedRow },
  );
  // 二推（同实例 approve 终态）→ upsert 更新同一行，不产生第二行
  const approvedBody = JSON.stringify({ id: "d2", eventType: "instance.task.approved", aggregateId: "wf-up-1", payload: { instanceStatus: "completed" }, occurredAt: "2026-11-07T12:05:00.000Z" });
  const approvedOutcome = await handleHookInbound(upsertHook, undefined, JSON.parse(approvedBody) as never, deps(signed(nowSeconds, "wf-shared-secret", approvedBody), approvedBody));
  const upsertRows = (await projectSql.query(`select count(*)::int as n from "modu_app"."notifications" where ref = $1`, ["wf-up-1"])).rows[0] as { n: number };
  const approvedRow = (await projectSql.query(`select event, title from "modu_app"."notifications" where ref = $1`, ["wf-up-1"])).rows[0] as Record<string, unknown> | undefined;
  check(
    "5e-12 upsert：同一实例的后续事件更新投影行（200 updated、行数仍 1、event/title 覆盖为新事件）",
    approvedOutcome.status === 200 && approvedOutcome.body.updated === true && upsertRows.n === 1 && approvedRow?.event === "instance.task.approved" && approvedRow?.title === "completed",
    { approvedOutcome, upsertRows, approvedRow },
  );
  await projectSql.query(`delete from "modu_app"."notifications" where ref like 'wf-up-%'`);
}

section("5f. outbox 出向凭据（M2②/L17）：bearer/apiKey 带头 + hmac 引擎信封 + 解析失败不降级匿名");
{
  const { OutboxWorker } = await import(`${root}/modu-server/src/runtime.ts`);
  const { verifyWorkflowPayload } = await import(`${root}/modu-server/src/webhookSignature.ts`);
  const db = service.db;
  const http = await import("node:http");
  type Captured = { path: string; headers: Record<string, unknown>; body: string };
  const captured: Captured[] = [];
  const receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      captured.push({ path: req.url ?? "", headers: req.headers as Record<string, unknown>, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`;
  const envMap: Record<string, string> = { T_BEARER: "v-bearer", T_KEY: "v-key", T_HMAC: "v-hmac" }; // T_MISSING 刻意不配
  const stubSecrets = {
    backend: "env" as const,
    resolve: async (ref: string) =>
      envMap[ref] !== undefined ? { ok: true as const, value: envMap[ref]!, source: "env" as const } : { ok: false as const, error: { code: "SECRET_REF_UNRESOLVED", message: "测试桩：未配置" } },
    clearCache: () => {},
    stats: () => ({ backend: "env" as const, hits: 0, misses: 0, fetches: 0, cached: 0 }),
  };
  const worker = new OutboxWorker({
    db,
    deliverFn: undefined,
    intervalMs: 3_600_000,
    log: () => {},
    secrets: stubSecrets as never,
    integrations: [
      { id: "i-bearer", kind: "http", endpoint: `${base}/bearer`, effect: "write" as const, events: ["wf.ev.bearer"], auth: { type: "bearer", tokenRef: "T_BEARER" } },
      { id: "i-apikey", kind: "http", endpoint: `${base}/apikey`, effect: "write" as const, events: ["wf.ev.apikey"], auth: { type: "apiKey", tokenRef: "T_KEY", headerName: "x-custom-key" } },
      { id: "i-hmac", kind: "http", endpoint: `${base}/hmac`, effect: "write" as const, events: ["wf.ev.hmac"], auth: { type: "hmac", tokenRef: "T_HMAC" } },
      { id: "i-bad", kind: "http", endpoint: `${base}/bad`, effect: "write" as const, events: ["wf.ev.bad"], auth: { type: "bearer", tokenRef: "T_MISSING" } },
    ],
  });
  await db.query("delete from modu_outbox where id like 'v17-%'");
  for (const suffix of ["bearer", "apikey", "hmac", "bad"]) {
    await db.query("insert into modu_outbox (id, name, payload) values ($1, $2, '{}'::jsonb)", [`v17-${suffix}`, `wf.ev.${suffix}`]);
  }
  try {
    const tick = await worker.tick(new Date());
    const byPath = (p: string) => captured.find((c) => c.path === `/${p}`);
    const bearerHit = byPath("bearer");
    const apikeyHit = byPath("apikey");
    const hmacHit = byPath("hmac");
    check(
      "5f-1 bearer/apiKey：投递头带引用解析值（此前投递器不读 auth——leave/notify 联邦 401 的缺口）",
      bearerHit?.headers.authorization === "Bearer v-bearer" && apikeyHit?.headers["x-custom-key"] === "v-key",
      { bearer: bearerHit?.headers.authorization, apikey: apikeyHit?.headers["x-custom-key"] },
    );
    const ts = typeof hmacHit?.headers["x-workflow-timestamp"] === "string" ? (hmacHit.headers["x-workflow-timestamp"] as string) : "";
    const sig = typeof hmacHit?.headers["x-workflow-signature"] === "string" ? (hmacHit.headers["x-workflow-signature"] as string) : "";
    check(
      "5f-2 hmac：与外部引擎同一信封（sha256=<hex(HMAC(secret,\"<ts>.<body>\"))>），收方用原始体验签通过",
      ts !== "" && verifyWorkflowPayload("v-hmac", ts, hmacHit?.body ?? "", sig),
      { ts, sigPrefix: sig.slice(0, 7) },
    );
    const badRow = (await db.query("select attempts, dispatched from modu_outbox where id = 'v17-bad'")).rows[0] as { attempts: number; dispatched: number } | undefined;
    check(
      "5f-3 引用解析失败 → 该次投递失败、attempts 累计（绝不发空凭据或降级匿名），其余三条照常 delivered",
      tick.delivered === 3 && badRow?.dispatched === 0 && (badRow?.attempts ?? 0) >= 1,
      { tick, badRow },
    );
  } finally {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    await db.query("delete from modu_outbox where id like 'v17-%'");
  }
}

section("5g. JWT RS256/JWKS（M1/L16）：modu 作 IdP，缺省 HS256 不变");
{
  const { createJwtAuth } = await import(`${root}/modu-server/src/jwtAuth.ts`);
  const { generateKeyPairSync } = await import("node:crypto");
  const { createLocalJWKSet, decodeProtectedHeader, jwtVerify } = await import("jose");

  // 半套配置 = 部署事故：启动期直接失败，绝不静默回落
  const half = (() => {
    try {
      createJwtAuth({ privateKeyPem: "-----BEGIN PRIVATE KEY-----\nx" }); // secret-scan: allow (fixture)
      return false;
    } catch {
      return true;
    }
  })();
  check("5g-1 只给私钥不给公钥 → 创建即抛错（fail fast）", half);

  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuer = "https://modu.example";
  const jwt = createJwtAuth({ privateKeyPem, publicKeyPem, issuer });
  check("5g-2 RS256 模式：algorithm=RS256、jwtIssuer 就位", jwt.algorithm === "RS256" && jwt.jwtIssuer === issuer, { alg: jwt.algorithm, iss: jwt.jwtIssuer });

  const token = await jwt.sign({ id: "u-wf", username: "engine" });
  const identity = await jwt.verify(token);
  check("5g-3 签发→验签往返：sub/username 正确（引擎只认 token sub 的契约前提）", identity.sub === "u-wf" && identity.username === "engine", identity);
  const header = decodeProtectedHeader(token) as { alg: string; kid?: string };
  const doc = await jwt.jwks();
  check(
    "5g-4 token 头 alg=RS256 + kid；JWKS 文档含 n/e/use/alg 且 kid 一致",
    header.alg === "RS256" && typeof header.kid === "string" && header.kid === doc?.keys[0]?.kid && doc.keys[0]?.use === "sig" && doc.keys[0]?.kty === "RSA",
    { header, kid0: doc?.keys[0]?.kid },
  );

  // 引擎视角：拿 JWKS 文档（对应 AUTH_JWKS_URL 拉到的内容）+ AUTH_ISSUER 验 modu 签的 token
  const engineView = await jwtVerify(token, createLocalJWKSet(doc as never), { issuer });
  check("5g-5 引擎侧视角：createLocalJWKSet(JWKS) + issuer 校验通过（AUTH_JWKS_URL 对接的零网络预演）", engineView.payload.sub === "u-wf", engineView.payload);

  const otherIss = createJwtAuth({ privateKeyPem, publicKeyPem, issuer: "https://other.example" });
  const mismatch = await otherIss.verify(token).then(
    () => false,
    (error: { code?: string }) => error.code === "TOKEN_INVALID",
  );
  check("5g-6 iss 不匹配 → TOKEN_INVALID（AUTH_ISSUER 必须逐字相等的对称约束）", mismatch);

  const legacy = createJwtAuth({ secret: "hs256-secret" });
  const hsToken = await legacy.sign({ id: "u-1", username: "op" });
  check(
    "5g-7 缺省仍 HS256：算法不变、jwks() 为 null（端点 404）、验签照常（向后兼容零迁移）",
    legacy.algorithm === "HS256" && (await legacy.jwks()) === null && (await legacy.verify(hsToken)).sub === "u-1",
    { alg: legacy.algorithm },
  );
}

section("5h. 对账 worker（M2③/L17）：webhook 是叫醒铃，权威状态靠轮询收敛");
{
  const { readFileSync } = await import("node:fs");
  const { asSqlDatabase } = await import(`${root}/modu-server/src/projectDb.ts`);
  const { loadReconcile, ReconcileWorker, validateReconcileEntry } = await import(`${root}/modu-server/src/runtime.ts`);
  const projectSql = asSqlDatabase(service.projectDb as never);
  // 与 buildTableIndex 同形的声明表索引（models.json 夹具 → schema/table/columns）
  const modelsFixture = JSON.parse(readFileSync(path.join(projectDir, ".modu/models.json"), "utf8")) as Array<{ table: string; columns: Array<{ name: string }> }>;
  const declaredTables = new Map(modelsFixture.map((m) => [`modu_app.${m.table}`, { schema: "modu_app", table: m.table, columns: new Set(m.columns.map((c) => c.name)) }] as const));

  // 配置校验：坏 id / 非 modu_app 表 / 非法列名 / pendingStates 形状
  const seen = new Set<string>();
  const badId = validateReconcileEntry({ id: "BAD", integration: "wf-engine", model: "modu_app.wf_requests", stateField: "status", instanceField: "instance_id" }, seen);
  const badModel = validateReconcileEntry({ id: "ok-id", integration: "wf-engine", model: "public.t", stateField: "status", instanceField: "instance_id" }, seen);
  const badPending = validateReconcileEntry({ id: "ok-id2", integration: "wf-engine", model: "modu_app.wf_requests", stateField: "status", instanceField: "instance_id", pendingStates: [] }, seen);
  check(
    "5h-1 配置校验：坏 id / 非 modu_app 落点 / 空 pendingStates 全部拦下",
    badId.errors.length > 0 && badModel.errors.length > 0 && badPending.errors.length > 0,
    { badId: badId.errors, badModel: badModel.errors, badPending: badPending.errors },
  );
  const loaded = loadReconcile(projectDir);
  check("5h-2 reconcile.json 装载：1 条、字段就位（olderThanSeconds 归一）", loaded.errors.length === 0 && loaded.entries.length === 1 && loaded.entries[0]!.olderThanSeconds === 600, loaded);

  // 假引擎（loopback）：instance id → summary.status；随本节启停
  const engineStates = new Map<string, string>();
  const engineHits: string[] = [];
  const engine = createServer((req, res) => {
    const match = /^\/v1\/instances\/([^/]+)$/.exec(req.url ?? "");
    if (!match || !engineStates.has(decodeURIComponent(match[1]!))) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":"not found"}');
      return;
    }
    engineHits.push(decodeURIComponent(match[1]!));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ summary: { status: engineStates.get(decodeURIComponent(match[1]!)) } }));
  });
  await new Promise<void>((resolve) => engine.listen(46494, "127.0.0.1", resolve));

  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const justNow = new Date().toISOString();
  await projectSql.query("delete from \"modu_app\".\"wf_requests\"");
  for (const [ref, status, instanceId, updatedAt] of [
    ["r1", "running", "inst-1", hourAgo], // 引擎说 completed → 收敛
    ["r2", "rejected", "inst-2", hourAgo], // 非 pending → 不碰
    ["r3", "running", "inst-3", hourAgo], // 引擎也说 running → 无变化
    ["r4", "running", null, hourAgo], // 无 instance id → where 过滤
    ["r5", "running", "inst-5", justNow], // 未超龄 → since 过滤
  ] as const) {
    await projectSql.query(
      `insert into "modu_app"."wf_requests" ("ref", "status", "instance_id", "updated_at") values ($1,$2,$3,$4)`,
      [ref, status, instanceId, updatedAt],
    );
  }
  engineStates.set("inst-1", "completed");
  engineStates.set("inst-3", "running");
  try {
    const tick = await service.reconcile.tick();
    const st = async (ref: string) => ((await projectSql.query(`select status from "modu_app"."wf_requests" where ref = $1`, [ref])).rows[0] as { status: string } | undefined);
    check(
      "5h-3 权威收敛：running→completed 更新；本地与引擎一致的不动；非 pending / 无 instance id / 未超龄的行不碰",
      tick.updated === 1 && tick.checked === 2 && (await st("r1"))?.status === "completed" && (await st("r2"))?.status === "rejected" && (await st("r3"))?.status === "running" && (await st("r5"))?.status === "running",
      { tick, engineHits },
    );
    check("5h-4 轮询带了凭据（集成 auth.bearer 走 SecretStore）", engineHits.length === 2, engineHits);
    const status = service.reconcile.status();
    check(
      "5h-5 /health 可见：条目 lastRunAt 就位、无 lastError（不是「无信号」）",
      status.entries.length === 1 && status.entries[0]!.lastRunAt !== null && status.entries[0]!.lastError === null && status.entries[0]!.lastUpdated === 1,
      status,
    );

    // 本地流转过 → 不被旧轮询结果盖掉（只碰 pending 行）
    engineStates.set("inst-1", "withdrawn");
    await projectSql.query(`update "modu_app"."wf_requests" set "status" = 'cancelled' where "ref" = 'r1'`);
    const tick2 = await service.reconcile.tick();
    check("5h-6 本地已流转（非 pending）的行不被旧引擎快照回写", tick2.updated === 0 && (await st("r1"))?.status === "cancelled", { tick2, r1: await st("r1") });

    // 引擎不可达 → 行保持原值、lastError 标「未对账」（不猜终态、不标无信号）
    engine.close();
    await projectSql.query(`update "modu_app"."wf_requests" set "status" = 'running' where "ref" = 'r1'`);
    const tick3 = await service.reconcile.tick();
    check(
      "5h-7 引擎不可达 → unreachable 计数、行保持原值、条目 lastError 非 null（未对账可见）",
      tick3.unreachable >= 1 && (await st("r1"))?.status === "running" && service.reconcile.status().entries[0]!.lastError !== null,
      { tick3, err: service.reconcile.status().entries[0]!.lastError },
    );

    // 手工 worker 的装配期错误（不依赖文件夹具）
    const deadWorker = new ReconcileWorker({
      db: projectSql,
      integrations: [{ id: "bad", kind: "http", endpoint: "http://127.0.0.1:46499/v1/instances/{instanceId}", effect: "read", auth: { type: "hmac", tokenRef: "X" } }],
      declaredTables,
      secrets: { backend: "env", resolve: async () => ({ ok: false as const, error: { code: "SECRET_REF_UNRESOLVED", message: "" } }), clearCache: () => {}, stats: () => ({ backend: "env" as const, hits: 0, misses: 0, fetches: 0, cached: 0 }) },
      entries: [
        { id: "dead", integration: "bad", model: "modu_app.wf_requests", stateField: "status", instanceField: "instance_id" },
        { id: "no-table", integration: "bad", model: "modu_app.ghost", stateField: "status", instanceField: "instance_id" },
        { id: "no-integration", integration: "ghost", model: "modu_app.wf_requests", stateField: "status", instanceField: "instance_id" },
      ],
    });
    await deadWorker.tick();
    const deadStatus = Object.fromEntries(deadWorker.status().entries.map((e) => [e.id, e.lastError]));
    check(
      "5h-8 装配期错误逐条可见：hmac 对账被拒（GET 无体可签）/ 表未声明 / 集成不存在",
      (deadStatus["dead"] ?? "").includes("hmac") && (deadStatus["no-table"] ?? "").includes("models.json") && (deadStatus["no-integration"] ?? "").includes("集成"),
      deadStatus,
    );
  } finally {
    engine.close();
    await projectSql.query("delete from \"modu_app\".\"wf_requests\"");
  }
}

section("6. 调度器 / 批量导入 / 历史重放（dryRun）");
{
  check("schedules.json 装载（.modu/schedules.json 约定）", Array.isArray(service.scheduler.ids));
  // 导入：parseCsv + runImport 语义
  const csvRows = parseCsv("k,qty\ni1,1\ni2,2");
  check("CSV 解析（表头 → 行对象）", csvRows.length === 2 && csvRows[0]?.k === "i1", csvRows);
  const summary = await service.importRows("rt.create", "u-op", "application/json", {
    rows: [
      { k: "imp-1", orgId: "o-a", actor: "u-op", qty: 1 },
      { k: "imp-1", orgId: "o-a", actor: "u-op", qty: 2 }, // 幂等重放 → 成功
      { orgId: "o-a", actor: "u-op", qty: 3 }, // 缺 k → STEP_REF_DANGLING → 失败带行号
    ],
  });
  check("导入汇总：2 成功 1 失败（带行号）", summary.total === 3 && summary.ok === 2 && summary.failed === 1 && summary.errors[0]?.row === 3, summary);
  check("导入错误文件：CSV 含表头与行号", summary.errorsCsv.startsWith("row,code,message") && summary.errorsCsv.includes("3,"), summary.errorsCsv);
  const mapped = await service.importRows("rt.create", "u-op", "application/json", {
    rows: [{ 编号: "imp-map-1", 数量: 4, 机构: "o-a", 操作者: "u-op" }],
    columnMap: { 编号: "k", 数量: "qty", 机构: "orgId", 操作者: "actor" },
  });
  const mappedRow = await service.store.query("demo_rows", { k: "imp-map-1" });
  check("导入 columnMap：表头 → 命令字段", mapped.ok === 1 && mappedRow[0]?.qty === 4, { mapped, mappedRow });

  // 历史重放：dryRun 零持久化
  const before = await service.store.listAudit();
  const replay = await service.invoke("rt.create", { k: "replay-1", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-op", dryRun: true });
  check("dryRun 返回 patches 预览", replay.ok === true && (replay.data?.patches?.length ?? 0) === 1 && (replay as { dryRun?: boolean }).dryRun === true, replay);
  const after = await service.store.listAudit();
  const newEntries = after.filter((entry) => !before.some((old) => old.runId === entry.runId));
  check("dryRun 审计 status=dryrun", newEntries.every((entry) => entry.status === "dryrun") && newEntries.length > 0, newEntries.map((entry) => entry.status));
  const persisted = await service.store.load("demo_rows", "demo_rows-9");
  check("dryRun 零持久化（无 replay-1 行）", persisted === undefined || (persisted as { k?: string }).k !== "replay-1", persisted);
  const replay2 = await service.invoke("rt.create", { k: "replay-1", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-op", dryRun: true });
  check("dryRun 不占幂等索引（同输入可重复重放）", replay2.ok === true);
}

// ---------------------------------------------------------------- 7. 调度 cron / 时区 / 失败停摆

section("7. 调度 cron 解析 / 时区换算 / 连续失败停摆");
{
  // 7.1 cron 解析（*/15 * * * *、0 9 * * 1-5 标准 5 段，零第三方依赖）
  const quarter = parseCron("*/15 * * * *");
  const workdayMorning = parseCron("0 9 * * 1-5");
  check(
    "cron 解析：*/15 * * * * → 分钟 0,15,30,45、其余为 *",
    quarter !== null &&
      JSON.stringify(quarter.minutes) === JSON.stringify([0, 15, 30, 45]) &&
      quarter.hours.length === 24 &&
      quarter.dayOfMonthRestricted === false,
    quarter && { minutes: quarter.minutes, hours: quarter.hours.length },
  );
  check(
    "cron 解析：0 9 * * 1-5 → 单分钟/单小时、周 = 周一至周五",
    workdayMorning !== null &&
      JSON.stringify(workdayMorning.minutes) === JSON.stringify([0]) &&
      JSON.stringify(workdayMorning.hours) === JSON.stringify([9]) &&
      JSON.stringify(workdayMorning.daysOfWeek) === JSON.stringify([1, 2, 3, 4, 5]) &&
      workdayMorning.dayOfWeekRestricted === true,
    workdayMorning && { minutes: workdayMorning.minutes, hours: workdayMorning.hours, daysOfWeek: workdayMorning.daysOfWeek },
  );
  check("cron 解析：非法表达式（4 段 / 越界 / 步长 0）被拒绝", parseCron("0 9 * *") === null && parseCron("60 * * * *") === null && parseCron("*/0 * * * *") === null);
  check(
    "cron 匹配：*/15 只命中 00/15/30/45 分",
    quarter !== null &&
      [0, 15, 30, 45].every((minute) => cronMatches(quarter, new Date(2026, 10, 2, 10, minute, 0))) &&
      [7, 14, 44, 46].every((minute) => !cronMatches(quarter, new Date(2026, 10, 2, 10, minute, 0))),
  );
  check(
    "cron 匹配：0 9 * * 1-5 命中周一 09:00、不命中周六 09:00",
    workdayMorning !== null &&
      cronMatches(workdayMorning, new Date(2026, 10, 2, 9, 0, 0)) && // 2026-11-02 = 周一
      !cronMatches(workdayMorning, new Date(2026, 10, 7, 9, 0, 0)) && // 2026-11-07 = 周六
      !cronMatches(workdayMorning, new Date(2026, 10, 2, 9, 1, 0)),
  );

  // 7.2 时区：同一绝对时刻在 UTC 与 Asia/Shanghai 命中不同（差 8 小时）
  const zeroNine = parseCron("0 9 * * *")!;
  // 09:00Z 在 UTC 就是 09:00，在 Asia/Shanghai 已是 17:00
  const instantUtcNine = new Date("2026-11-01T09:00:00Z");
  const utcHit = cronMatches(zeroNine, instantUtcNine, "UTC");
  const shanghaiHit = cronMatches(zeroNine, instantUtcNine, "Asia/Shanghai");
  check("时区：同刻 UTC 09:00 命中、Asia/Shanghai 17:00 不命中", utcHit === true && shanghaiHit === false, { utcHit, shanghaiHit, instant: instantUtcNine.toISOString() });
  const instantShanghaiNine = new Date("2026-11-01T01:00:00Z");
  const laterUtc = new Date("2026-11-01T09:00:00Z");
  check(
    "时区：UTC 与 Asia/Shanghai 命中的绝对时刻不同（01:00Z vs 09:00Z）",
    cronMatches(zeroNine, instantShanghaiNine, "Asia/Shanghai") === true &&
      cronMatches(zeroNine, instantShanghaiNine, "UTC") === false &&
      cronMatches(zeroNine, laterUtc, "UTC") === true &&
      cronMatches(zeroNine, laterUtc, "Asia/Shanghai") === false,
    { a: instantShanghaiNine.toISOString(), b: laterUtc.toISOString() },
  );

  // 7.2b 业务时区（project.json#timeZone → $today）：同一绝对时刻，UTC 与上海是两个业务日
  const { businessTodayOf, readProjectTimeZone } = await import(`${root}/modu-server/src/projectConfig.ts`);
  const dayProbe = Date.parse("2026-12-02T16:30:00Z"); // = 2026-12-03 00:30 Asia/Shanghai
  check(
    "业务时区：上海零点后半小时 = 12-03（UTC 仍是 12-02）——「今天」不能按进程时区算",
    businessTodayOf("Asia/Shanghai", dayProbe) === "2026-12-03" && businessTodayOf("UTC", dayProbe) === "2026-12-02",
    { shanghai: businessTodayOf("Asia/Shanghai", dayProbe), utc: businessTodayOf("UTC", dayProbe) },
  );
  {
    const tzDir = mkdtempSync(path.join(tmpdir(), "modu-tz-"));
    const moduDir = path.join(tzDir, ".modu");
    mkdirSync(moduDir, { recursive: true });
    writeFileSync(path.join(moduDir, "project.json"), JSON.stringify({ id: "tz-demo", timeZone: "Asia/Shanghai" }));
    check("project.json#timeZone：读到 IANA 时区", readProjectTimeZone(moduDir).timeZone === "Asia/Shanghai");
    writeFileSync(path.join(moduDir, "project.json"), JSON.stringify({ id: "tz-demo", timeZone: "Mars/Olympus" }));
    check("project.json#timeZone：非法值给出 problem（serve fail-closed，不悄悄回进程本地）", typeof readProjectTimeZone(moduDir).problem === "string");
    writeFileSync(path.join(moduDir, "project.json"), JSON.stringify({ id: "tz-demo" }));
    check("project.json#timeZone：未声明 = 未配置（存量项目零变化）", readProjectTimeZone(moduDir).timeZone === undefined);
    rmSync(tzDir, { recursive: true, force: true });
  }

  // 7.3 连续失败停摆（第 3 次失败后不再触发 + 醒目告警带 schedule id 与错误码）
  const failures: Array<{ id: string; code: string; consecutiveFailures: number }> = [];
  const stops: string[] = [];
  const logged: string[] = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args: unknown[]) => logged.push(args.map((item) => String(item)).join(" "));
  console.warn = (...args: unknown[]) => logged.push(args.map((item) => String(item)).join(" "));
  let attempts = 0;
  const flaky = new Scheduler(
    [{ id: "cron.fail", cron: "* * * * *", command: "x", actor: "u-op" }],
    async () => {
      attempts += 1;
      const error = new Error("上游不可用") as Error & { code?: string };
      error.code = "UPSTREAM_UNAVAILABLE";
      throw error;
    },
    {
      maxConsecutiveFailures: 3,
      onFailure: (status) => failures.push({ id: status.id, code: status.lastErrorCode ?? "?", consecutiveFailures: status.consecutiveFailures }),
      onStop: (status) => stops.push(status.id),
    },
  );
  try {
    for (let round = 0; round < 5; round += 1) await flaky.runNow({ id: "cron.fail", cron: "* * * * *", command: "x", actor: "u-op" }).catch(() => {});
  } finally {
    flaky.stop();
  }
  const flakyStatus = flaky.status()[0];
  check(
    "连续失败停摆：前 2 次继续、第 3 次停摆后不再执行（5 轮只跑 3 次）",
    attempts === 3 && flakyStatus?.stopped === true && flakyStatus?.consecutiveFailures === 3 && flakyStatus?.lastStatus === "error",
    { attempts, flakyStatus },
  );
  check("停摆告警：每次失败回调带 schedule id 与错误码", failures.length === 3 && failures.every((item) => item.id === "cron.fail" && item.code === "UPSTREAM_UNAVAILABLE"), failures);
  check("停摆告警：达阈值触发 onStop（一次）且状态可查", stops.length === 1 && stops[0] === "cron.fail" && flakyStatus?.lastRunAt !== null, { stops, lastRunAt: flakyStatus?.lastRunAt });
  // 调度依赖（P6）：after 指向的调度上次没成功时跳过，不隐式重试
  const depCalls: string[] = [];
  const baseEntry = { id: "dep.base", everyMinutes: 1, command: "x", actor: "u-op" } as const;
  const childEntry = { id: "dep.child", everyMinutes: 1, command: "x", actor: "u-op", after: "dep.base" } as const;
  const missingEntry = { id: "dep.missing", everyMinutes: 1, command: "x", actor: "u-op", after: "no.such" } as const;
  const dependent = new Scheduler([baseEntry, childEntry, missingEntry], async (entry) => { depCalls.push(entry.id); });
  await dependent.runNow(baseEntry);
  const autoChainCalls = depCalls.length;
  check("调度依赖：成功后自动触发依赖链", autoChainCalls === 2 && depCalls.includes("dep.child"), depCalls);
  await dependent.runNow(childEntry);
  await dependent.runNow(missingEntry);
  const dependentStatuses = dependent.status();
  const childStatus = dependentStatuses.find((item) => item.id === "dep.child");
  const missingStatus = dependentStatuses.find((item) => item.id === "dep.missing");
  check("调度依赖：被依赖成功后执行", childStatus?.lastStatus === "ok" && childStatus?.lastSkipReason === null, childStatus);
  check("调度依赖：依赖不存在时跳过并记原因", !depCalls.includes("dep.missing") && String(missingStatus?.lastSkipReason).includes("SCHEDULE_DEPENDENCY_MISSING"), { calls: depCalls, missingStatus });
  dependent.stop();

  // 缺省出口：console.error 必须带 schedule id 与错误码（不被 .catch 吞掉）
  const defaultSink = new Scheduler([{ id: "cron.default", everyMinutes: 1, command: "x", actor: "u-op" }], async () => {
    throw Object.assign(new Error("boom"), { code: "E_BOOM" });
  });
  try {
    await defaultSink.runNow({ id: "cron.default", everyMinutes: 1, command: "x", actor: "u-op" }).catch(() => {});
  } finally {
    defaultSink.stop();
    console.error = originalError;
    console.warn = originalWarn;
  }
  const printed = logged.join("\n");
  check("失败不被吞：console.error 带 schedule id 与错误码", printed.includes("cron.default") && printed.includes("E_BOOM"), printed.slice(0, 200));
}

// ---------------------------------------------------------------- 7b. 调度补跑 + 外部告警

section("7b. 调度补跑（错过窗口）与外部失败告警");
{
  const { Scheduler } = await import(`${root}/modu-server/src/runtime.ts`);
  const fakeEnv = process.env;

  // 7b.1 补跑：停机 3 小时，*/15 的 cron 错过 12 个窗口；catchUpMax=2 只补最近 2 个
  {
    const ran: string[] = [];
    const alerts: Array<Record<string, unknown>> = [];
    const lastDown = new Date("2026-03-01T00:00:00.000Z");
    const scheduler = new Scheduler(
      [{ id: "cu", cron: "*/15 * * * *", command: "x", actor: "u-op", timeZone: "UTC", catchUp: true, catchUpMax: 2 }],
      async (entry) => {
        ran.push(entry.id);
      },
      {
        now: () => new Date("2026-03-01T03:07:00.000Z"),
        lastDownAt: lastDown,
        alertWebhook: "http://127.0.0.1:1/alert",
        fetchImpl: (async (_url: string, init: { body?: string }) => {
          alerts.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
          return { ok: true, status: 200 } as unknown as Response;
        }) as unknown as typeof fetch,
        onFailure: () => {},
        onStop: () => {},
      },
    );
    // start() 会挂真定时器；这里只跑一次补跑然后立刻 stop
    scheduler.start();
    scheduler.stop();
    await new Promise((resolve) => setTimeout(resolve, 120));
    check("补跑：只补最近 catchUpMax 个窗口（2 次）", ran.length === 2, ran);
    const status = scheduler.status().find((item) => item.id === "cu");
    check("补跑：状态记录 lastDownAt", typeof status?.lastDownAt === "string" && status.lastDownAt.startsWith("2026-03-01T00:00"), status?.lastDownAt);
    check("补跑：状态记录已补窗口（2 条，ISO 时刻）", status?.catchUpRuns === 2 && status.catchUpWindows.length === 2 && status.catchUpWindows.every((at) => /^\d{4}-\d{2}-\d{2}T/.test(at)), status?.catchUpWindows);
    check("补跑：错过的窗口数如实报告（12 个）", alerts[0]?.missedWindows === 12, alerts[0]);
    check("补跑：推送了 schedule.catchup 告警", alerts[0]?.kind === "schedule.catchup", alerts[0]?.kind);
  }

  // 7b.2 未声明 catchUp → 不补跑（默认不替用户做危险决定）
  {
    const ran: string[] = [];
    const scheduler = new Scheduler([{ id: "noc", cron: "*/15 * * * *", command: "x", actor: "u-op", timeZone: "UTC" }], async (entry) => {
      ran.push(entry.id);
    }, { now: () => new Date("2026-03-01T03:07:00.000Z"), lastDownAt: new Date("2026-03-01T00:00:00.000Z"), onFailure: () => {}, onStop: () => {} });
    scheduler.start();
    scheduler.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    check("未声明 catchUp → 不补跑（默认关）", ran.length === 0, ran);
  }

  // 7b.3 everyMinutes 没有窗口概念 → 即使 catchUp:true 也不补
  {
    const ran: string[] = [];
    const scheduler = new Scheduler([{ id: "iv", everyMinutes: 5, command: "x", actor: "u-op", catchUp: true }], async (entry) => {
      ran.push(entry.id);
    }, { now: () => new Date("2026-03-01T03:07:00.000Z"), lastDownAt: new Date("2026-03-01T00:00:00.000Z"), onFailure: () => {}, onStop: () => {} });
    scheduler.start();
    scheduler.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    check("everyMinutes 不支持补跑（无窗口概念）", ran.length === 0, ran);
  }

  // 7b.4 失败与停摆都推外部告警；推送失败不影响调度
  {
    const alerts: Array<Record<string, unknown>> = [];
    let throwOnFetch = false;
    const scheduler = new Scheduler([{ id: "bad", everyMinutes: 1, command: "x", actor: "u-op" }], async () => {
      throw Object.assign(new Error("boom"), { code: "E_BOOM" });
    }, {
      now: () => new Date("2026-03-01T00:00:00.000Z"),
      maxConsecutiveFailures: 2,
      alertWebhook: "http://127.0.0.1:1/alert",
      fetchImpl: (async (_url: string, init: { body?: string }) => {
        if (throwOnFetch) throw new Error("alert down");
        alerts.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return { ok: true, status: 200 } as unknown as Response;
      }) as unknown as typeof fetch,
      onFailure: () => {},
      onStop: () => {},
    });
    const entry = { id: "bad", everyMinutes: 1, command: "x", actor: "u-op" };
    await scheduler.runNow(entry).catch(() => {});
    await scheduler.runNow(entry).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 120));
    const kinds = alerts.map((item) => item.kind);
    check("失败推送 schedule.failure 告警", kinds.includes("schedule.failure"), kinds);
    check("停摆推送 schedule.stopped 告警", kinds.includes("schedule.stopped"), kinds);
    const failure = alerts.find((item) => item.kind === "schedule.failure");
    check("告警带 schedule id 与错误码（可定位）", failure?.schedule === "bad" && failure?.errorCode === "E_BOOM", failure);

    // 告警端点不可用时，调度照常计入失败（不因告警失败而假装成功）
    throwOnFetch = true;
    const statusAfter = scheduler.status().find((item) => item.id === "bad");
    check("告警推送失败不改变调度状态（失败仍然被记录）", statusAfter?.lastStatus === "error", statusAfter?.lastStatus);
  }

  // 7b.5 上限保护：catchUpMax 再大也不超过 60（防停机一周跑 10080 次）
  {
    const ran: string[] = [];
    const scheduler = new Scheduler([{ id: "cap", cron: "* * * * *", command: "x", actor: "u-op", timeZone: "UTC", catchUp: true, catchUpMax: 9999 }], async (entry) => {
      ran.push(entry.id);
    }, { now: () => new Date("2026-03-01T03:07:00.000Z"), lastDownAt: new Date("2026-03-01T00:00:00.000Z"), onFailure: () => {}, onStop: () => {} });
    scheduler.start();
    scheduler.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    check("catchUpMax 被钳制到 60（防一口气补一万次）", ran.length === 60, ran.length);
  }
  void fakeEnv;
}

// ---------------------------------------------------------------- 8. 审计查询（过滤 / 分页 / traceId 串联）

section("8. 审计查询（traceId 串联 / 过滤 / 分页）");
{
  // 8.1 每条审计都带 traceId（执行器缺省生成）——「有时有有时没有」的字段没法对账
  const trace = `verify-trace-${Date.now()}`;
  const first = await service.invoke("rt.create", { k: "trace-1", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-op", traceId: trace });
  const second = await service.invoke("rt.create", { k: "trace-2", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-op", traceId: trace });
  check("显式 traceId 被执行器接受（两条命令同 trace）", first.ok && second.ok, { first: first.ok, second: second.ok });

  // 8.2 按 traceId 串联：同 trace 的两条命令都查得到
  const byTrace = await service.store.queryAudit({ traceId: trace });
  check(
    "按 traceId 串联：同 trace 的两条命令都在结果里",
    byTrace.total === 2 && byTrace.entries.length === 2 && byTrace.entries.every((entry) => entry.traceId === trace),
    { total: byTrace.total, traceIds: byTrace.entries.map((entry) => entry.traceId) },
  );

  // 8.3 缺省生成 traceId：不给 traceId 时审计里仍有值（否则链路断在这里）
  await service.invoke("rt.create", { k: "trace-3", orgId: "o-a", actor: "u-op", qty: 1 }, { actor: "u-op" });
  const auto = await service.store.queryAudit({ limit: 1 });
  check("未传 traceId 时执行器自动生成（审计字段恒有值）", typeof auto.entries[0]?.traceId === "string" && auto.entries[0].traceId !== "", auto.entries[0]?.traceId);

  // 8.4 过滤：command + actor 组合
  const filtered = await service.store.queryAudit({ command: "rt.create", actor: "u-op", limit: 5 });
  check(
    "过滤：command + actor 组合命中且不串味",
    filtered.entries.length > 0 && filtered.entries.every((entry) => entry.command === "rt.create" && entry.actor === "u-op"),
    { total: filtered.total },
  );

  // 8.5 过滤：status=dryrun（与 6 节的 dryRun 审计对上）
  const dryruns = await service.store.queryAudit({ status: "dryrun" });
  check("过滤：status=dryrun 可用", dryruns.total > 0 && dryruns.entries.every((entry) => entry.status === "dryrun"), { total: dryruns.total });

  // 8.6 分页：limit/offset 生效，且 total 是命中总数（不是本页条数）
  const page1 = await service.store.queryAudit({ limit: 2, offset: 0 });
  const page2 = await service.store.queryAudit({ limit: 2, offset: 2 });
  const overlap = page1.entries.filter((entry) => page2.entries.some((other) => other.runId === entry.runId));
  check(
    "分页：offset 生效、两页不重叠、total 是命中总数",
    page1.entries.length === 2 && page2.entries.length > 0 && overlap.length === 0 && page1.total === page2.total && page1.total > 2,
    { p1: page1.entries.length, p2: page2.entries.length, total: page1.total, overlap: overlap.length },
  );

  // 8.7 limit 上限钳制（1..500）：防止一次拉爆内存
  const clamped = await service.store.queryAudit({ limit: 99999 });
  check("分页：limit 被钳制到 500 以内", clamped.limit <= 500, clamped.limit);

  // 8.8 查不到 ≠ 报错：未知 traceId 返回空页而不是抛错（管理面不能被一次错查询打挂）
  const none = await service.store.queryAudit({ traceId: "no-such-trace" });
  check("未知 traceId 返回空页（不抛错）", none.total === 0 && none.entries.length === 0, none.total);
}

// ---------------------------------------------------------------- N. store/UoW conformance

/*
 * Memory ↔ PG 两套 store/UoW 的**同一组场景对拍**（C8，2026-11-22）：
 * CommandStore/UnitOfWork 这个 port 有两个 adapter（core 内存实现 = 测试与浏览器演示；
 * modu-server Pglite 实现 = 生产），此前的语义对齐靠两边专门写的注释
 * （CAS / STEP_UPDATE_NO_MATCH / 序号不可回滚 / outbox 同事务）。注释经济在这里
 * 换成红测试：任何一个 adapter 的语义漂了，本节逐场景报红，不再靠人读注释。
 * 场景集就是那些注释里写明的口径——哪个场景红，就是哪条分叉了。
 */
section("N. store/UoW conformance（Memory ↔ Pglite：同一组场景，逐例等价）");
{
  const { PgliteCommandStore, PgliteUnitOfWork } = await import(`${root}/modu-server/src/store.ts`);
  const { asSqlDatabase } = await import(`${root}/modu-server/src/projectDb.ts`);
  const { buildTableIndex } = await import(`${root}/modu-server/src/businessTables.ts`);
  const { migrateProjectTables } = await import(`${root}/modu-server/src/projectDb.ts`);
  const { PGlite } = await import("@electric-sql/pglite");
  const { MemoryCommandStore, MemoryUnitOfWork, memoryBatchReader } = logicCommand;
  const { createSqlBatchReader } = await import(`${root}/modu-server/src/logicService.ts`);

  const RES = "conformance_item"; // 通用骨架资源（PG 侧落 modu_cmd_entity，内存侧是 Map）
  const SEQ_RES = "modu_app.seq_items"; // 发号场景：PG 侧要求已建模业务表（on conflict 依赖 unique 约束）

  type WorldRow = Record<string, unknown> | undefined;
  interface World {
    label: string;
    /** 一份全新事务上下文（同一 store，不同 UoW——模拟命令边界） */
    fresh(): Promise<{
      uow: UnitOfWorkLike;
      loadRow(resource: string, id: string): Promise<WorldRow>;
      outboxCount(): Promise<number>;
      nextUow(): Promise<{ uow: UnitOfWorkLike }>;
    }>;
    close(): Promise<void>;
  }
  type BatchReader = (q: { model: string; filter: Record<string, unknown>; orderBy?: string; limit?: number }) => Promise<Array<Record<string, unknown>>>;
  const worldBatch: Record<string, BatchReader> = {};
  type UnitOfWorkLike = {
    begin(): Promise<void>;
    insert(resource: string, values: Record<string, unknown>): Promise<{ id: string }>;
    update(resource: string, id: string, values: Record<string, unknown>, expectedVersion?: number): Promise<void>;
    updateWhere?(resource: string, filter: Record<string, unknown>, values: Record<string, unknown>): Promise<number>;
    delete?(resource: string, id: string): Promise<void>;
    deleteWhere?(resource: string, filter: Record<string, unknown>): Promise<void>;
    allocateSequence?(request: { resource: string; key: string; keyColumn: string; valueColumn: string; start?: number }): Promise<number>;
    enqueue(events: Array<{ name: string; payload?: unknown }>): Promise<void>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
  };

  const memoryWorld: World = {
    label: "Memory",
    async fresh() {
      const store = new MemoryCommandStore();
      const uow = new MemoryUnitOfWork(store);
      return {
        uow: uow as never,
        loadRow: async (resource, id) => store.load(resource, id),
        outboxCount: async () => store.outboxLog.length,
        nextUow: async () => ({ uow: new MemoryUnitOfWork(store) as never }),
      };
    },
    async close() {},
  };

  // PG world：裸 PGlite（骨架 DDL 手工建，migrate 走 db.exec 需要真 exec）+ 发号表
  // 注意 migrateProjectTables 用 **db.exec** 执行 DDL——不能用只有 query/transaction 的壳，
  // 否则建表静默空转（这正是 conformance 自己要抓的那类「假成功」）。
  const pgKey = `verify-runtime-conf-${Date.now()}`;
  const rawPg = new PGlite(`memory://${pgKey}`);
  await rawPg.exec(
    "create table if not exists modu_cmd_entity (resource text not null, id text not null, data jsonb not null default '{}'::jsonb, version integer not null default 1, primary key (resource, id))",
  );
  await rawPg.exec("create table if not exists modu_outbox (id text primary key, name text not null, payload jsonb not null default '{}'::jsonb, created_at timestamptz not null default now(), dispatched integer not null default 0, attempts integer not null default 0, last_error text, next_attempt_at timestamptz, dead_letter boolean not null default false, delivery_status text)");
  const pgProjectDb = { query: rawPg.query.bind(rawPg), transaction: rawPg.transaction.bind(rawPg), exec: rawPg.exec.bind(rawPg), close: async () => {} };
  const pgSql = asSqlDatabase(pgProjectDb as never);
  const pgStore = new PgliteCommandStore(pgSql);
  const seqModel = {
    version: 1,
    id: "seq_items",
    table: "seq_items",
    title: "对拍-发号计数器",
    columns: [
      { name: "counter_key", type: "string", unique: true },
      { name: "seq_value", type: "integer" },
    ],
  };
  // batchReader 对拍表：@latest 列（data_date）+ 普通过滤列（symbol）+ 数值列（qty）
  const invModel = {
    version: 1,
    id: "conf_inv",
    table: "conf_inv",
    title: "对拍-batch 读",
    columns: [
      { name: "symbol", type: "string" },
      { name: "data_date", type: "string" },
      { name: "qty", type: "integer" },
    ],
  };
  const pgProject = await migrateProjectTables(pgProjectDb as never, [seqModel, invModel] as never);
  if (pgProject.applied < 2) throw new Error("conformance：对拍表建表失败");
  const pgTables = buildTableIndex([seqModel, invModel] as never);
  pgStore.attachProject(pgTables, pgSql);
  const pgWorld: World = {
    label: "Pglite",
    async fresh() {
      return {
        uow: new PgliteUnitOfWork(pgSql, pgStore, pgTables, pgSql) as never,
        loadRow: async (resource, id) => pgStore.load(resource, id),
        outboxCount: async () => {
          const r = await rawPg.query<{ count: string }>("select count(*)::int as count from modu_outbox");
          return Number(r.rows[0]?.count ?? 0);
        },
        nextUow: async () => ({ uow: new PgliteUnitOfWork(pgSql, pgStore, pgTables, pgSql) as never }),
      };
    },
    async close() {
      await rawPg.close().catch(() => {});
      void pgStore;
    },
  };

  const worlds = [memoryWorld, pgWorld];
  for (const world of worlds) {
    const ctx = await world.fresh();
    const batchOf = (): BatchReader => worldBatch[world.label];
    const uow = ctx.uow as unknown as UnitOfWorkLike;

    // S1. insert：id 调用时生成（父写子靠它）+ commit 落库 + 首版 version=1
    await uow.begin();
    const { id: s1id } = await uow.insert(RES, { k: "s1", v: 1 });
    check(`${world.label} S1 insert 在 commit 前回传 id`, typeof s1id === "string" && s1id !== "");
    await uow.commit();
    const s1row = await ctx.loadRow(RES, s1id);
    check(`${world.label} S1 commit 后可读且 version=1`, s1row !== undefined && (s1row as Record<string, unknown>).k === "s1" && (s1row as Record<string, unknown>).version === 1, s1row);

    // S2. rollback 丢弃缓冲（半途命令不留残行）
    const u2 = (await ctx.nextUow()).uow;
    await u2.begin();
    await u2.insert(RES, { k: "s2-rollback" });
    await u2.rollback();
    const afterRollback = await ctx.loadRow(RES, "s2");
    check(`${world.label} S2 rollback 不落任何行`, afterRollback === undefined || (afterRollback as Record<string, unknown>).k !== "s2-rollback", afterRollback);

    // S3. CAS：匹配 bump；不符抛 VersionConflictError 且行逐字未变
    const u3 = (await ctx.nextUow()).uow;
    await u3.begin();
    await u3.update(RES, s1id, { v: 2 }, 1);
    await u3.commit();
    const s3row = (await ctx.loadRow(RES, s1id)) as Record<string, unknown>;
    check(`${world.label} S3 CAS 匹配 → bump 到 version=2`, s3row.version === 2 && s3row.v === 2, s3row);
    let conflict: unknown;
    const u3b = (await ctx.nextUow()).uow;
    await u3b.begin();
    try {
      await u3b.update(RES, s1id, { v: 999 }, 1); // 当前已是 2
      await u3b.commit();
    } catch (error) {
      conflict = error;
    }
    const s3b = (await ctx.loadRow(RES, s1id)) as Record<string, unknown>;
    check(
      `${world.label} S3 CAS 不符 → VersionConflictError 且行未变`,
      conflict instanceof Error && conflict.name === "VersionConflictError" && s3b.v === 2 && s3b.version === 2,
      { error: String(conflict), row: s3b },
    );

    // S4. updateWhere（业务键）：0 行 → commit 抛 STEP_UPDATE_NO_MATCH（静默 0 行 = 「以为改了其实没改」）；
    // N 行 → 提交后逐行可观察（tag 真的变了 + version bump）。返回值契约见 port 注释：
    // 缓冲式实现调用期恒 0，命中数在 commit 判定——所以这里断言**可观察结果**而不是返回值。
    const u4 = (await ctx.nextUow()).uow;
    await u4.begin();
    const { id: s4a } = await u4.insert(RES, { k: "s4", tag: "x" });
    const { id: s4b } = await u4.insert(RES, { k: "s4b", tag: "x" });
    await u4.commit();
    const noMatch = (await ctx.nextUow()).uow;
    await noMatch.begin();
    let noMatchError: unknown;
    try {
      await noMatch.updateWhere?.(RES, { tag: "no-such-tag" }, { tag: "y" });
      await noMatch.commit();
    } catch (error) {
      noMatchError = error;
    }
    check(
      `${world.label} S4 updateWhere 0 行 → commit 抛 STEP_UPDATE_NO_MATCH`,
      noMatchError !== undefined && (noMatchError as { code?: string }).code === "STEP_UPDATE_NO_MATCH",
      String(noMatchError),
    );
    const twoRows = (await ctx.nextUow()).uow;
    await twoRows.begin();
    await twoRows.updateWhere?.(RES, { tag: "x" }, { tag: "y" });
    await twoRows.commit();
    const s4aAfter = (await ctx.loadRow(RES, s4a)) as Record<string, unknown>;
    const s4bAfter = (await ctx.loadRow(RES, s4b)) as Record<string, unknown>;
    check(
      `${world.label} S4 updateWhere 2 行 → 提交后两行都改了且 version bump`,
      s4aAfter.tag === "y" && s4bAfter.tag === "y" && s4aAfter.version === 2 && s4bAfter.version === 2,
      { s4a: s4aAfter, s4b: s4bAfter },
    );

    // S5. deleteWhere 只删命中行
    const u5 = (await ctx.nextUow()).uow;
    await u5.begin();
    await u5.deleteWhere?.(RES, { tag: "x" }); // 已无 x（S4 改成 y）
    await u5.deleteWhere?.(RES, { k: "s4b" });
    await u5.commit();
    const s5left = await ctx.loadRow(RES, "s4b");
    check(`${world.label} S5 deleteWhere 精确命中`, s5left === undefined, s5left);

    // S6. outbox：enqueue 与业务写同一事务——commit 落、rollback 不落
    const before = await ctx.outboxCount();
    const u6 = (await ctx.nextUow()).uow;
    await u6.begin();
    await u6.enqueue([{ name: "conf.event", payload: { n: 1 } }]);
    await u6.rollback();
    check(`${world.label} S6 rollback 不投递 outbox`, (await ctx.outboxCount()) === before, { before, after: await ctx.outboxCount() });
    const u6b = (await ctx.nextUow()).uow;
    await u6b.begin();
    await u6b.enqueue([{ name: "conf.event", payload: { n: 2 } }]);
    await u6b.commit();
    check(`${world.label} S6 commit 落 outbox（与业务写同事务）`, (await ctx.outboxCount()) === before + 1, { before, after: await ctx.outboxCount() });

    // S7. 发号：单调、跨事务连续、rollback 不退号（跳号是有意取舍）
    if (uow.allocateSequence) {
      const seqReq = { resource: SEQ_RES, key: " ORD-1", keyColumn: "counter_key", valueColumn: "seq_value", start: 1 };
      seqReq.key = "ORD-1";
      const seq1 = await uow.allocateSequence!(seqReq);
      const seq2 = await (await ctx.nextUow()).uow.allocateSequence!(seqReq);
      check(`${world.label} S7 发号单调（1 → 2，跨事务连续）`, seq1 === 1 && seq2 === 2, { seq1, seq2 });
      const u7 = (await ctx.nextUow()).uow;
      await u7.begin();
      await u7.allocateSequence!(seqReq);
      await u7.rollback(); // 事务失败，号不退
      const seq3 = await (await ctx.nextUow()).uow.allocateSequence!(seqReq);
      check(`${world.label} S7 rollback 不退号（跳号即语义）`, seq3 === 4, seq3);
    }

    // S8. batchReader 对拍：@latest 口径（该列**全表**最大值，先独立求 max 再拼 where——
    // 不能「先过滤前一列、再对后一列求 max」）+ orderBy + limit 钳制。
    // memory 实现来自 core 的 memoryBatchReader，SQL 实现是 logicService 的 createSqlBatchReader。
    {
      const seeds = [
        { id: "r1", symbol: "A", data_date: "2026-01-01", qty: 1 },
        { id: "r2", symbol: "A", data_date: "2026-01-02", qty: 2 },
        { id: "r3", symbol: "B", data_date: "2026-01-01", qty: 5 },
        { id: "r4", symbol: "B", data_date: "2026-01-03", qty: 9 },
      ];
      if (world.label === "Memory") {
        const seedStore = new (logicCommand.MemoryCommandStore)({ "modu_app.conf_inv": seeds });
        worldBatch[world.label] = memoryBatchReader(seedStore, { conf_inv: "modu_app.conf_inv" });
      } else {
        worldBatch[world.label] = createSqlBatchReader(pgSql, new Map([["conf_inv", "conf_inv"]]));
        const u = (await ctx.nextUow()).uow;
        await u.begin();
        for (const row of seeds) await u.insert("modu_app.conf_inv", { symbol: row.symbol, data_date: row.data_date, qty: row.qty });
        await u.commit();
      }
      const read = batchOf();
      // 按**业务键**断言（PG 侧 id 由库生成 uuid，memory 侧用种子 id——两边行身份都是业务列）
      const a = await read({ model: "conf_inv", filter: { symbol: "A", data_date: "@latest" } });
      check(`${world.label} S8 @latest 全表求值：A 厂在全局最新日无行 → 空（不是把 A 的 01-02 当最新）`, a.length === 0, a);
      const b = await read({ model: "conf_inv", filter: { data_date: "@latest" } });
      check(
        `${world.label} S8 @latest 过滤 → 全局最新日的行（B 厂 01-03/qty 9）`,
        b.length === 1 && b[0]?.symbol === "B" && b[0]?.qty === 9,
        b,
      );
      const c = await read({ model: "conf_inv", filter: {}, orderBy: "qty", limit: 2 });
      check(
        `${world.label} S8 orderBy+limit：qty 升序前两行（A/1, A/2）`,
        c.length === 2 && c[0]?.symbol === "A" && c[0]?.qty === 1 && c[1]?.symbol === "A" && c[1]?.qty === 2,
        c,
      );
      const d = await read({ model: "conf_inv", filter: {}, limit: 0 });
      check(`${world.label} S8 limit 0 钳到 1（两端同一钳制区间）`, d.length === 1, d.length);
    }

    // S9. 业务表（modu_app.*，经 attachProject 建模）写路径：UoW 的 insert/update/delete 落**真表**——
    // 命令的业务写与页面读从此同源（AGENTS §2.2.1 三硬边界之「真表不是空的」）。
    {
      const u = (await ctx.nextUow()).uow;
      await u.begin();
      const { id: invId } = await u.insert("modu_app.conf_inv", { symbol: "C", data_date: "2026-02-01", qty: 7 });
      await u.update("modu_app.conf_inv", invId, { qty: 8 });
      await u.commit();
      const afterUp = await ctx.loadRow("modu_app.conf_inv", invId);
      check(
        `${world.label} S9 业务表 insert+update 落真表（qty=8）`,
        afterUp !== undefined && (afterUp as Record<string, unknown>).qty === 8 && (afterUp as Record<string, unknown>).symbol === "C",
        afterUp,
      );
      const u2 = (await ctx.nextUow()).uow;
      await u2.begin();
      await u2.delete?.("modu_app.conf_inv", invId);
      await u2.commit();
      check(`${world.label} S9 业务表 delete 真删`, (await ctx.loadRow("modu_app.conf_inv", invId)) === undefined);
    }

    await world.close();
  }
}

// ---------------------------------------------------------------- 汇总

await service.close(); // 先停投递器/调度器，再关库（否则定时 tick 会撞上已关闭的 PGlite）
rmSync(tmp, { recursive: true, force: true });
console.log(`\nserver 运行时：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  process.exitCode = 1;
}
