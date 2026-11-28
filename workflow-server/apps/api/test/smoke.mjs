import { SignJWT } from "jose";

const baseUrl = (process.env.API_BASE_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const secret = new TextEncoder().encode(
  process.env.AUTH_DEV_SECRET ?? "dev-only-secret-change-me",
);
const tenantId =
  process.env.DEMO_TENANT_ID ?? "11111111-1111-7111-8111-111111111111";
const users = {
  u1: "10000000-0000-7000-8000-000000000001",
  u2: "10000000-0000-7000-8000-000000000002",
  u3: "10000000-0000-7000-8000-000000000003",
  u4: "10000000-0000-7000-8000-000000000004",
  u5: "10000000-0000-7000-8000-000000000005",
};

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`PASS ${name}`);
    return;
  }
  failures += 1;
  console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}

async function token(alias) {
  return new SignJWT({ tid: tenantId })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(users[alias])
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secret);
}

async function call(alias, method, path, body, headers = {}) {
  if (process.env.SMOKE_TRACE) console.error(`CALL ${alias} ${method} ${path}`);
  const startedAt = Date.now();
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${await token(alias)}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (process.env.SMOKE_TRACE) console.error(`DONE ${method} ${path} ${response.status} ${Date.now() - startedAt}ms`);
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

async function publicCall(path) {
  if (process.env.SMOKE_TRACE) console.error(`CALL public GET ${path}`);
  const response = await fetch(`${baseUrl}${path}`);
  if (process.env.SMOKE_TRACE) console.error(`DONE public GET ${path} ${response.status}`);
  const body = await response.json();
  return { status: response.status, body };
}

const health = await publicCall("/healthz");
check("healthz", health.status === 200 && health.body.status === "ok", JSON.stringify(health));

const ready = await publicCall("/readyz");
check("readyz", ready.status === 200 && ready.body.status === "ready", JSON.stringify(ready));

const me = await call("u1", "GET", "/v1/me");
check("me", me.status === 200 && me.body.name === "李尔", JSON.stringify(me.body));

const permissions = await call("u1", "GET", "/v1/me/permissions");
check(
  "permissions",
  permissions.status === 200 && permissions.body.permissions.includes("workflow.instance.start"),
  JSON.stringify(permissions.body),
);

const definitions = await call("u1", "GET", "/v1/definitions/expense-approval");
check(
  "definitions",
  definitions.status === 200 && definitions.body?.key === "expense-approval",
  JSON.stringify(definitions.body),
);

const listed = await call("u1", "GET", "/v1/definitions?limit=100");
check(
  "definition list page",
  listed.status === 200 &&
    Array.isArray(listed.body.items) &&
    listed.body.items.some(
      (item) => item.key === "expense-approval" && item.latestPublishedVersion === "1.0.0",
    ),
  JSON.stringify(listed.body.items?.[0]),
);

// Categories are slash paths: a parent filter must return its whole subtree.
const byCategory = await call(
  "u1",
  "GET",
  `/v1/definitions?category=${encodeURIComponent("财务类")}`,
);
check(
  "definition category filter",
  byCategory.status === 200 &&
    byCategory.body.items.length > 0 &&
    byCategory.body.items.every((item) => item.category?.startsWith("财务类")),
  JSON.stringify(byCategory.body.items?.map((item) => item.category)),
);

const byLeaf = await call(
  "u1",
  "GET",
  `/v1/definitions?category=${encodeURIComponent("财务类/报销管理")}`,
);
check(
  "definition category leaf filter",
  byLeaf.status === 200 &&
    byLeaf.body.items.every((item) => item.category === "财务类/报销管理"),
  JSON.stringify(byLeaf.body.items?.map((item) => item.key)),
);

// LIKE wildcards in a category must stay literal.
const wildcard = await call("u1", "GET", `/v1/definitions?category=${encodeURIComponent("%")}`);
check(
  "definition category wildcard is literal",
  wildcard.status === 200 && wildcard.body.items.length === 0,
  JSON.stringify(wildcard.body.items?.length),
);

const version = await call("u1", "GET", "/v1/definitions/expense-approval/versions/1.0.0");
check(
  "definition version",
  version.status === 200 && version.body.definition?.key === "expense-approval",
  JSON.stringify(version.body),
);

const idempotencyKey = `smoke-${Date.now()}`;
const startBody = {
  definitionKey: "expense-approval",
  formData: {
    type: "travel",
    reason: "P0 smoke test",
    amount: 860,
    occurredAt: "2026-10-01",
    backup: "10000000-0000-7000-8000-000000000005",
  },
};
const started = await call("u1", "POST", "/v1/instances", startBody, {
  "idempotency-key": idempotencyKey,
});
check("start instance", started.status === 201, JSON.stringify(started.body));
const instanceId = started.body?.id;

const replay = await call("u1", "POST", "/v1/instances", startBody, {
  "idempotency-key": idempotencyKey,
});
check(
  "idempotent start",
  replay.status === 201 && replay.body?.id === instanceId,
  JSON.stringify(replay.body),
);

if (instanceId) {
  const detail = await call("u1", "GET", `/v1/instances/${instanceId}`);
  check(
    "instance detail",
    detail.status === 200 && detail.body.currentNodeId === "approve-mgr",
    JSON.stringify(detail.body),
  );
  const task = detail.body?.tasks?.find((item) => item.status === "pending");
  check("pending task", Boolean(task), JSON.stringify(detail.body?.tasks));

  const attachmentUpload = await fetch(
    `${baseUrl}/v1/attachments?name=smoke.txt&mime=text%2Fplain&instanceId=${instanceId}&fieldId=attachment`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${await token("u1")}`,
        "content-type": "application/octet-stream",
      },
      body: Buffer.from("smoke attachment"),
    },
  );
  const attachment = await attachmentUpload.json();
  check(
    "attachment upload",
    attachmentUpload.status === 201 && attachment.name === "smoke.txt",
    JSON.stringify(attachment),
  );
  if (attachment.id) {
    const downloaded = await fetch(`${baseUrl}/v1/attachments/${attachment.id}`, {
      headers: { authorization: `Bearer ${await token("u1")}` },
    });
    check(
      "attachment download",
      downloaded.status === 200 && (await downloaded.text()) === "smoke attachment",
      `${downloaded.status}`,
    );
    const hidden = await fetch(`${baseUrl}/v1/attachments/${attachment.id}/meta`, {
      headers: { authorization: `Bearer ${await token("u2")}` },
    });
    check("attachment visibility", hidden.status === 404, `${hidden.status}`);

    const listed = await call("u1", "GET", `/v1/attachments?instanceId=${instanceId}`);
    check(
      "attachment list",
      listed.status === 200 &&
        listed.body.items.some((item) => item.id === attachment.id) &&
        listed.body.items[0].uploader?.id === users.u1,
      JSON.stringify(listed.body),
    );
    const hiddenList = await call("u2", "GET", `/v1/attachments?instanceId=${instanceId}`);
    check("attachment list visibility", hiddenList.status === 404, `${hiddenList.status}`);

    const uploadedMessage = await fetch(
      `${baseUrl}/v1/attachments?name=note.txt&instanceId=${instanceId}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await token("u3")}`,
          "content-type": "application/octet-stream",
        },
        body: Buffer.from("non participant"),
      },
    );
    check("attachment upload requires visibility", uploadedMessage.status === 404, `${uploadedMessage.status}`);

    const removed = await call("u1", "DELETE", `/v1/attachments/${attachment.id}`);
    check("attachment delete", removed.status === 204, `${removed.status}`);
    const gone = await call("u1", "GET", `/v1/attachments/${attachment.id}/meta`);
    check("attachment deleted", gone.status === 404, `${gone.status}`);
  }

  const todo = await call("u5", "GET", "/v1/instances?bucket=todo");
  check(
    "manager todo",
    todo.status === 200 && todo.body.items.some((item) => item.id === instanceId),
    JSON.stringify(todo.body),
  );

  if (task) {
    const approved = await call("u5", "POST", `/v1/instances/${instanceId}/actions/approve`, {
      taskId: task.id,
      opinion: "同意",
    });
    check(
      "manager approves",
      approved.status === 200 &&
        approved.body.instanceStatus === "running" &&
        approved.body.nextTasks?.length === 1,
      JSON.stringify(approved.body),
    );

    const financeTask = approved.body?.nextTasks?.[0];
    if (financeTask) {
      const completed = await call(
        "u4",
        "POST",
        `/v1/instances/${instanceId}/actions/approve`,
        { taskId: financeTask.id, opinion: "财务通过" },
      );
      check(
        "finance approves",
        completed.status === 200 && completed.body.instanceStatus === "completed",
        JSON.stringify(completed.body),
      );
    }
  }

  const final = await call("u1", "GET", `/v1/instances/${instanceId}`);
  check(
    "instance completed",
    final.status === 200 && final.body.status === "completed",
    JSON.stringify(final.body),
  );

  const timeline = await call("u1", "GET", `/v1/instances/${instanceId}/timeline`);
  const actions = timeline.body?.items?.map((item) => item.type) ?? [];
  check(
    "timeline",
    actions.includes("started") &&
      actions.includes("approved") &&
      actions.includes("completed"),
    JSON.stringify(actions),
  );

  const summary = await call("u1", "GET", "/v1/workbench/summary");
  check(
    "workbench summary",
    summary.status === 200 && typeof summary.body.todo === "number",
    JSON.stringify(summary.body),
  );

  const cancelStarted = await call("u3", "POST", "/v1/instances", startBody, {
    "idempotency-key": `smoke-cancel-${Date.now()}`,
  });
  check("cancel fixture started", cancelStarted.status === 201, JSON.stringify(cancelStarted.body));
  const cancelInstanceId = cancelStarted.body?.id;

  if (cancelInstanceId) {
    const initiatorView = await call("u3", "GET", `/v1/instances/${cancelInstanceId}`);
    check(
      "initiator can cancel",
      initiatorView.status === 200 && initiatorView.body?.allowedActions?.includes("cancel") === true,
      JSON.stringify(initiatorView.body?.allowedActions),
    );

    const adminView = await call("u1", "GET", `/v1/instances/${cancelInstanceId}`);
    check(
      "admin sees cancel on another user's instance",
      adminView.status === 200 && adminView.body?.allowedActions?.includes("cancel") === true,
      JSON.stringify(adminView.body?.allowedActions),
    );

    const memberDenied = await call(
      "u2",
      "POST",
      `/v1/instances/${cancelInstanceId}/actions/cancel`,
      { reason: "plain member attempt" },
    );
    check(
      "plain member cannot cancel",
      memberDenied.status === 403 && memberDenied.body?.code === "FORBIDDEN",
      JSON.stringify(memberDenied.body),
    );

    const cancelled = await call("u1", "POST", `/v1/instances/${cancelInstanceId}/actions/cancel`, {
      reason: "admin cancel smoke",
    });
    check(
      "admin cancels another user's instance",
      cancelled.status === 200 && cancelled.body?.instanceStatus === "cancelled",
      JSON.stringify(cancelled.body),
    );

    const cancelledDetail = await call("u1", "GET", `/v1/instances/${cancelInstanceId}`);
    check(
      "cancelled instance is terminal",
      cancelledDetail.body?.status === "cancelled" &&
        cancelledDetail.body?.allowedActions?.length === 0,
      JSON.stringify(cancelledDetail.body),
    );

    const cancelledTimeline = await call(
      "u1",
      "GET",
      `/v1/instances/${cancelInstanceId}/timeline`,
    );
    check(
      "cancel writes timeline",
      cancelledTimeline.body?.items?.some((item) => item.type === "cancelled") === true,
      JSON.stringify(cancelledTimeline.body?.items),
    );

    const cancelAgain = await call(
      "u1",
      "POST",
      `/v1/instances/${cancelInstanceId}/actions/cancel`,
      { reason: "repeat" },
    );
    check(
      "cannot cancel a finished instance",
      cancelAgain.status === 409,
      JSON.stringify(cancelAgain.body),
    );
  }

  const parallelKey = `smoke-parallel-${Date.now()}`;
  const parallelDefinition = {
    schemaVersion: "1.0",
    key: parallelKey,
    name: "Smoke 并行",
    version: "1.0.0",
    form: { key: "expense-form", version: "1.0.0" },
    settings: { initiatorRoles: ["employee"], allowAnyone: false },
    nodes: [
      { id: "start", type: "start", name: "开始" },
      { id: "fork", type: "parallel", name: "并行" },
      {
        id: "mgr",
        type: "approval",
        name: "主管审批",
        config: {
          assignee: { source: "role", value: "manager" },
          mode: "any",
          samePersonPolicy: "allow",
          noAssigneePolicy: "block",
          operations: { approve: true, reject: true },
          rejectTargets: ["start"],
        },
      },
      {
        id: "fin",
        type: "approval",
        name: "财务审批",
        config: {
          assignee: { source: "role", value: "finance" },
          mode: "any",
          samePersonPolicy: "allow",
          noAssigneePolicy: "block",
          operations: { approve: true, reject: true },
          rejectTargets: ["start"],
        },
      },
      { id: "join", type: "join", name: "汇合", config: { mode: "all" } },
      { id: "end", type: "end", name: "结束" },
    ],
    edges: [
      { id: "e1", source: "start", target: "fork" },
      { id: "e2", source: "fork", target: "mgr" },
      { id: "e3", source: "fork", target: "fin" },
      { id: "e4", source: "mgr", target: "join" },
      { id: "e5", source: "fin", target: "join" },
      { id: "e6", source: "join", target: "end" },
    ],
  };
  const createdParallel = await call("u1", "POST", "/v1/definitions", {
    definition: parallelDefinition,
  });
  const publishedParallel = await call(
    "u1",
    "POST",
    `/v1/definitions/${parallelKey}/versions/1.0.0/publish`,
    {},
  );
  check(
    "parallel definition",
    createdParallel.status === 201 && publishedParallel.status === 200,
    JSON.stringify({ created: createdParallel.body, published: publishedParallel.body }),
  );
  const startedParallel = await call(
    "u3",
    "POST",
    "/v1/instances",
    { definitionKey: parallelKey, formData: { type: "travel", reason: "parallel", amount: 1, occurredAt: "2026-10-02", backup: users.u5 } },
    { "idempotency-key": `smoke-parallel-${Date.now()}` },
  );
  const parallelTasks = startedParallel.body?.tasks ?? [];
  const managerTask = parallelTasks.find((task) => task.assignee.id === users.u1);
  const financeTask = parallelTasks.find((task) => task.assignee.id === users.u4);
  check(
    "parallel forks tasks",
    startedParallel.status === 201 && managerTask && financeTask,
    JSON.stringify(startedParallel.body),
  );
  if (managerTask && financeTask) {
    await call("u1", "POST", `/v1/instances/${startedParallel.body.id}/actions/approve`, {
      taskId: managerTask.id,
      opinion: "parallel manager",
    });
    const midParallel = await call("u1", "GET", `/v1/instances/${startedParallel.body.id}`);
    check(
      "parallel join waits",
      midParallel.body.status === "running" &&
        midParallel.body.tasks.some((task) => task.id === financeTask.id && task.status === "pending"),
      JSON.stringify(midParallel.body),
    );
    await call("u4", "POST", `/v1/instances/${startedParallel.body.id}/actions/approve`, {
      taskId: financeTask.id,
      opinion: "parallel finance",
    });
    const finalParallel = await call("u1", "GET", `/v1/instances/${startedParallel.body.id}`);
    const parallelTimeline = await call(
      "u1",
      "GET",
      `/v1/instances/${startedParallel.body.id}/timeline`,
    );
    const types = parallelTimeline.body?.items?.map((item) => item.type) ?? [];
    check(
      "parallel join completes",
      finalParallel.body.status === "completed" &&
        types.includes("parallel-forked") &&
        types.includes("join-completed"),
      JSON.stringify({ status: finalParallel.body.status, types }),
    );
  }

  const notifications = await call("u1", "GET", "/v1/notifications");
  check(
    "notifications",
    notifications.status === 200 &&
      Array.isArray(notifications.body.items) &&
      typeof notifications.body.unreadCount === "number",
    JSON.stringify(notifications.body),
  );

  const orgTree = await call("u1", "GET", "/v1/directory/org-units/tree");
  check(
    "org unit tree",
    orgTree.status === 200 &&
      Array.isArray(orgTree.body.items) &&
      Array.isArray(orgTree.body.items[0]?.children),
    JSON.stringify(orgTree.body),
  );

  const metrics = await call("u1", "GET", "/v1/admin/metrics");
  check(
    "admin metrics",
    metrics.status === 200 &&
      typeof metrics.body.instances?.total === "number" &&
      Array.isArray(metrics.body.series),
    JSON.stringify(metrics.body),
  );

  const audit = await call("u1", "GET", "/v1/admin/audit-events?limit=5");
  check(
    "audit events",
    audit.status === 200 && Array.isArray(audit.body.items),
    JSON.stringify(audit.body),
  );

  const channels = await call("u1", "GET", "/v1/admin/notification-channels");
  check(
    "notification channels",
    channels.status === 200 && Array.isArray(channels.body),
    JSON.stringify(channels.body),
  );

  const providers = await call("u1", "GET", "/v1/admin/providers");
  check(
    "provider configs",
    providers.status === 200 &&
      Array.isArray(providers.body) &&
      providers.body.length === 4 &&
      providers.body.every((item) => typeof item.kind === "string"),
    JSON.stringify(providers.body),
  );

  const outbox = await call("u1", "GET", "/v1/admin/outbox");
  check(
    "outbox stats",
    outbox.status === 200 && typeof outbox.body === "object",
    JSON.stringify(outbox.body),
  );

  const timers = await call("u1", "GET", "/v1/admin/timers");
  check(
    "timer stats",
    timers.status === 200 && typeof timers.body === "object",
    JSON.stringify(timers.body),
  );

  const adminUsers = await call("u1", "GET", "/v1/admin/directory/users");
  check(
    "admin list users",
    adminUsers.status === 200 &&
      Array.isArray(adminUsers.body) &&
      adminUsers.body.some((u) => u.id === users.u1),
    JSON.stringify(adminUsers.body),
  );

  const adminRoles = await call("u1", "GET", "/v1/admin/directory/roles");
  check(
    "admin list roles",
    adminRoles.status === 200 &&
      Array.isArray(adminRoles.body) &&
      adminRoles.body.some((r) => r.code === "tenant_admin"),
    JSON.stringify(adminRoles.body),
  );

  const createdRole = await call("u1", "POST", "/v1/admin/directory/roles", {
    code: `smoke_${Date.now()}`,
    name: "Smoke Role",
    description: "created by smoke test",
  });
  check(
    "admin create role",
    createdRole.status === 201 && typeof createdRole.body.id === "string",
    JSON.stringify(createdRole.body),
  );

  if (createdRole.status === 201) {
    const updatedRole = await call(
      "u1",
      "PUT",
      `/v1/admin/directory/roles/${createdRole.body.id}`,
      { name: "Smoke Role Renamed" },
    );
    check(
      "admin update role",
      updatedRole.status === 200,
      JSON.stringify(updatedRole.body),
    );
    const removedRole = await call(
      "u1",
      "DELETE",
      `/v1/admin/directory/roles/${createdRole.body.id}`,
    );
    check(
      "admin delete role",
      removedRole.status === 204,
      JSON.stringify(removedRole.body),
    );
  }

  const createdUser = await call("u1", "POST", "/v1/admin/directory/users", {
    name: "Smoke User",
    username: `smoke_${Date.now()}`,
    email: "smoke@demo.local",
    status: "active",
    roleCodes: ["member"],
  });
  check(
    "admin create user",
    createdUser.status === 201 && typeof createdUser.body.id === "string",
    JSON.stringify(createdUser.body),
  );

  if (createdUser.status === 201) {
    const assigned = await call(
      "u1",
      "PUT",
      `/v1/admin/directory/users/${createdUser.body.id}/roles`,
      { roleCodes: ["member", "employee"] },
    );
    check(
      "admin assign user roles",
      assigned.status === 200 &&
        Array.isArray(assigned.body.roleCodes) &&
        assigned.body.roleCodes.includes("employee"),
      JSON.stringify(assigned.body),
    );
    const removedUser = await call(
      "u1",
      "DELETE",
      `/v1/admin/directory/users/${createdUser.body.id}`,
    );
    check(
      "admin delete user",
      removedUser.status === 204,
      JSON.stringify(removedUser.body),
    );
  }

  const nonAdminUsers = await call("u2", "GET", "/v1/admin/directory/users");
  check(
    "non-admin cannot list admin users",
    nonAdminUsers.status === 403,
    JSON.stringify(nonAdminUsers.body),
  );
}


// ---------------------------------------------------------------------------
// Trunk chains（审批主干回归：businessKey / withdraw / transfer / 加签减签 /
// suspend-resume / migrate / batch-terminate / webhook 信封）
// ---------------------------------------------------------------------------

const u1id = users.u1;
const u3id = users.u3;
const u4id = users.u4;
const u5id = users.u5;

// --- A. businessKey：撤回释放单号，重发不撞 409 ---
const bk = `smoke-bk-${Date.now()}`;
const bkStart = { ...startBody, businessKey: bk };
const bkFirst = await call("u1", "POST", "/v1/instances", bkStart);
check("trunk/businessKey: first start 201", bkFirst.status === 201, JSON.stringify(bkFirst.body));
const bkDup = await call("u1", "POST", "/v1/instances", bkStart);
check(
  "trunk/businessKey: duplicate running start 409",
  bkDup.status === 409 && bkDup.body?.code === "DUPLICATE_INSTANCE",
  JSON.stringify(bkDup.body),
);
const bkWithdraw = await call("u1", "POST", `/v1/instances/${bkFirst.body?.id}/actions/withdraw`, {
  reason: "smoke trunk withdraw",
});
check("trunk/withdraw: initiator withdraw 200", bkWithdraw.status === 200, JSON.stringify(bkWithdraw.body));
const bkAgain = await call("u1", "POST", "/v1/instances", { ...bkStart, formData: { ...startBody.formData, reason: "resend after withdraw" } });
check(
  "trunk/businessKey: resend after withdraw 201",
  bkAgain.status === 201,
  JSON.stringify(bkAgain.body),
);
const bkForeign = await call("u5", "POST", `/v1/instances/${bkAgain.body?.id}/actions/withdraw`, {
  reason: "not initiator",
});
check("trunk/withdraw: non-initiator 403", bkForeign.status === 403, JSON.stringify(bkForeign.body));

// --- C. suspend / resume：冻结定时器、阻断审批动作 ---
const suspended = await call("u1", "POST", `/v1/instances/${bkAgain.body?.id}/suspend`, { reason: "smoke" }, {
  "idempotency-key": `smoke-suspend-${Date.now()}`,
});
check(
  "trunk/suspend: 200 suspended",
  suspended.status === 200 && suspended.body?.status === "suspended",
  JSON.stringify(suspended.body),
);
const suspendedAgain = await call("u1", "POST", `/v1/instances/${bkAgain.body?.id}/suspend`, { reason: "again" });
check("trunk/suspend: repeat 409", suspendedAgain.status === 409, JSON.stringify(suspendedAgain.body));
const suspendDetail = await call("u5", "GET", `/v1/instances/${bkAgain.body?.id}`);
const suspendTask = (suspendDetail.body?.tasks ?? []).find(
  (task) => task.status === "pending" && task.assignee?.id === u5id,
);
const approveWhileSuspended = suspendTask
  ? await call("u5", "POST", `/v1/instances/${bkAgain.body?.id}/actions/approve`, { taskId: suspendTask.id, opinion: "x" })
  : { status: 0, body: { error: "no pending task for u5" } };
check(
  "trunk/suspend: approve blocked 409",
  approveWhileSuspended.status === 409,
  JSON.stringify(approveWhileSuspended.body),
);
const resumed = await call("u1", "POST", `/v1/instances/${bkAgain.body?.id}/resume`, {});
check(
  "trunk/resume: 200 running",
  resumed.status === 200 && resumed.body?.status === "running",
  JSON.stringify(resumed.body),
);

// --- D. migrate：运行中实例迁移到新发布版本 ---
const defClone = (await call("u1", "GET", "/v1/definitions/expense-approval/versions/1.0.0")).body?.definition;
check("trunk/migrate: source definition loaded", Boolean(defClone), "1.0.0 not found");
let migrateTarget = "9.9.9";
if (defClone) {
  const clone = { ...defClone, version: migrateTarget };
  const created = await call("u1", "POST", "/v1/definitions/expense-approval/versions", { definition: clone });
  check(
    "trunk/migrate: version 9.9.9 draft created",
    created.status === 201 || created.body?.code === "VERSION_EXISTS",
    JSON.stringify(created.body),
  );
  const published = await call("u1", "POST", "/v1/definitions/expense-approval/versions/9.9.9/publish", {});
  check(
    "trunk/migrate: version 9.9.9 published",
    published.status === 200 || published.body?.code === "VERSION_NOT_DRAFT",
    JSON.stringify(published.body),
  );
}
const currentVersion = (await call("u1", "GET", `/v1/instances/${bkAgain.body?.id}`)).body?.definitionVersion;
migrateTarget = currentVersion === "9.9.9" ? "1.0.0" : "9.9.9";
const migrated = await call("u1", "POST", `/v1/instances/${bkAgain.body?.id}/migrate`, { targetVersion: migrateTarget }, {
  "idempotency-key": `smoke-migrate-${Date.now()}`,
});
check(
  "trunk/migrate: 200 to target version",
  migrated.status === 200 && migrated.body?.definitionVersion === migrateTarget,
  JSON.stringify(migrated.body),
);
const migratedAgain = await call("u1", "POST", `/v1/instances/${bkAgain.body?.id}/migrate`, { targetVersion: migrateTarget });
check("trunk/migrate: same version 409", migratedAgain.status === 409, JSON.stringify(migratedAgain.body));

// --- 批量终止（含一个不存在的 id，断言逐条结果） ---
const batch = await call("u1", "POST", "/v1/instances/batch-terminate", {
  ids: [bkAgain.body?.id, "00000000-0000-0000-0000-000000000000"],
  reason: "smoke trunk cleanup",
});
check(
  "trunk/batch-terminate: 1 ok / 1 failed",
  batch.status === 200 && batch.body?.terminated === 1 && batch.body?.failed === 1,
  JSON.stringify(batch.body),
);

// --- E. 转办 / 加签 / 减签：mode=all + 全动作开启的自定义定义 ---
const trunkKey = `smoke-trunk-${Date.now().toString(36)}`;
const trunkForm = {
  schemaVersion: "1.0",
  key: `${trunkKey}-form`,
  name: "smoke trunk form",
  version: "1.0.0",
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    required: ["reason"],
    properties: { reason: { type: "string", minLength: 1, maxLength: 200 } },
  },
  uiSchema: { layout: [{ type: "section", title: "信息", fields: ["reason"] }] },
};
const trunkDef = {
  schemaVersion: "1.0",
  key: trunkKey,
  name: "smoke trunk",
  version: "1.0.0",
  settings: { initiatorRoles: ["member"], allowWithdraw: true, withdrawPolicy: "always" },
  nodes: [
    { id: "start", type: "start", name: "开始" },
    {
      id: "sign",
      type: "approval",
      name: "会签",
      config: {
        assignee: { source: "role", value: "manager" },
        mode: "all",
        noAssigneePolicy: "block",
        opinionRequired: false,
        operations: { approve: true, reject: true, transfer: true, addSignatory: true, removeSignatory: true },
      },
    },
    { id: "end", type: "end", name: "结束" },
  ],
  edges: [
    { id: "e1", source: "start", target: "sign" },
    { id: "e2", source: "sign", target: "end" },
  ],
  form: { key: `${trunkKey}-form`, version: "1.0.0" },
};
const formCreated = await call("u1", "POST", "/v1/forms", { form: trunkForm });
check(
  "trunk/authoring: form created",
  formCreated.status === 201 || formCreated.body?.code === "FORM_EXISTS",
  JSON.stringify(formCreated.body),
);
const formPublished = await call(
  "u1",
  "POST",
  `/v1/forms/${encodeURIComponent(trunkForm.key)}/versions/1.0.0/publish`,
  {},
);
check("trunk/authoring: form published", formPublished.status === 200, JSON.stringify(formPublished.body));
const defCreated = await call("u1", "POST", "/v1/definitions", { definition: trunkDef });
check(
  "trunk/authoring: definition created",
  defCreated.status === 201 || defCreated.body?.code === "DEFINITION_EXISTS",
  JSON.stringify(defCreated.body),
);
const defPublished = await call(
  "u1",
  "POST",
  `/v1/definitions/${encodeURIComponent(trunkKey)}/versions/1.0.0/publish`,
  {},
);
check("trunk/authoring: definition published", defPublished.status === 200, JSON.stringify(defPublished.body));

const trunkStarted = await call("u5", "POST", "/v1/instances", {
  definitionKey: trunkKey,
  formData: { reason: "trunk chain" },
});
check("trunk/sign: instance started", trunkStarted.status === 201, JSON.stringify(trunkStarted.body));
const trunkId = trunkStarted.body?.id;
const pendingOf = async (alias) => {
  const detail = await call(alias, "GET", `/v1/instances/${trunkId}`);
  return (detail.body?.tasks ?? []).filter((task) => task.status === "pending");
};
const u1Tasks = await pendingOf("u1");
const u1Task = u1Tasks.find((task) => task.assignee?.id === u1id);
check(
  "trunk/sign: mode=all assigns both managers",
  u1Tasks.length >= 1 && Boolean(u1Task) && (u1Task?.total ?? 0) === 2,
  JSON.stringify(u1Tasks),
);

const transferred = await call("u1", "POST", `/v1/instances/${trunkId}/actions/transfer`, {
  taskId: u1Task?.id,
  toUserId: u4id,
  opinion: "smoke transfer",
});
check("trunk/transfer: 200 receipt", transferred.status === 200, JSON.stringify(transferred.body));
const afterTransfer = await pendingOf("u1");
check(
  "trunk/transfer: u1 task cancelled, u4 pending",
  afterTransfer.every((task) => task.assignee?.id !== u1id) &&
    afterTransfer.some((task) => task.assignee?.id === u4id),
  JSON.stringify(afterTransfer),
);

// allowedActions 是按调用者投影的：必须以任务归属者（u4）视角取。
const u4View = await call("u4", "GET", `/v1/instances/${trunkId}`);
const u4Task = (u4View.body?.tasks ?? []).find(
  (task) => task.status === "pending" && task.assignee?.id === u4id,
);
check(
  "trunk/sign: allowedActions include add-signatory",
  Boolean(u4Task?.allowedActions?.includes("add-signatory")),
  JSON.stringify(u4Task?.allowedActions),
);
const signatoryAdded = await call("u4", "POST", `/v1/instances/${trunkId}/actions/add-signatory`, {
  taskId: u4Task?.id,
  userIds: [u3id],
});
check("trunk/add-signatory: 200", signatoryAdded.status === 200, JSON.stringify(signatoryAdded.body));
const afterAdd = await pendingOf("u1");
check(
  "trunk/add-signatory: u3 now pending",
  afterAdd.some((task) => task.assignee?.id === u3id),
  JSON.stringify(afterAdd),
);

const signatoryRemoved = await call("u4", "POST", `/v1/instances/${trunkId}/actions/remove-signatory`, {
  taskId: u4Task?.id,
  userId: u3id,
});
check("trunk/remove-signatory: 200", signatoryRemoved.status === 200, JSON.stringify(signatoryRemoved.body));
const afterRemove = await pendingOf("u1");
check(
  "trunk/remove-signatory: u3 task cancelled",
  afterRemove.every((task) => task.assignee?.id !== u3id),
  JSON.stringify(afterRemove),
);

// 会签完成：剩余 pending（u4 + u5）全部同意 → completed
let trunkCompleted = false;
for (const alias of ["u4", "u5"]) {
  const tasks = await pendingOf(alias);
  const mine = tasks.find((task) => task.assignee?.id === users[alias] && task.nodeId === "sign");
  if (!mine) continue;
  const approved = await call(alias, "POST", `/v1/instances/${trunkId}/actions/approve`, {
    taskId: mine.id,
    opinion: "ok",
  });
  if (approved.status === 200 && approved.body?.instanceStatus === "completed") trunkCompleted = true;
}
check("trunk/sign: mode=all completes after all approve", trunkCompleted, "");

// --- businessKey 反查 + 全局消息路由 + 消息节点定时投递（2026-11-15 复评上调项） ---
const bkKey = `smoke-msg-${Date.now()}`;
const bkForm = {
  schemaVersion: "1.0",
  key: `${bkKey}-form`,
  name: "Smoke 消息",
  version: "1.0.0",
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    required: ["reason"],
    properties: { reason: { type: "string", "x-wf": { widget: "textarea", label: "事由" } } },
  },
  uiSchema: { layout: [{ type: "section", title: "信息", fields: ["reason"] }] },
  rules: [],
};
await call("u1", "POST", "/v1/forms", { form: bkForm });
await call("u1", "POST", `/v1/forms/${encodeURIComponent(bkForm.key)}/versions/1.0.0/publish`, {});
const bkDef = {
  schemaVersion: "1.0",
  key: bkKey,
  name: "Smoke 消息",
  version: "1.0.0",
  form: { key: `${bkKey}-form`, version: "1.0.0" },
  settings: { initiatorRoles: ["employee"] },
  nodes: [
    { id: "start", type: "start", name: "开始" },
    {
      id: "sign",
      type: "approval",
      name: "主管审批",
      config: {
        assignee: { source: "role", value: "manager" },
        mode: "any",
        operations: { approve: true, reject: true },
      },
    },
    {
      id: "wait",
      type: "message",
      name: "等待回执",
      config: { message: "smoke-msg-done", timeoutAfter: "PT6S" },
    },
    { id: "end", type: "end", name: "结束" },
  ],
  edges: [
    { id: "e1", source: "start", target: "sign" },
    { id: "e2", source: "sign", target: "wait" },
    { id: "e3", source: "wait", target: "end" },
  ],
};
const bkDefCreated = await call("u1", "POST", "/v1/definitions", { definition: bkDef });
check(
  "trunk/businessKey: definition created",
  bkDefCreated.status === 201 || bkDefCreated.body?.code === "DEFINITION_EXISTS",
  JSON.stringify(bkDefCreated.body),
);
await call("u1", "POST", `/v1/definitions/${encodeURIComponent(bkKey)}/versions/1.0.0/publish`, {});
const bkBusinessKey = `smoke-bk-${Date.now()}`;
const bkStarted = await call("u5", "POST", "/v1/instances", {
  definitionKey: bkKey,
  formData: { reason: "message chain" },
  businessKey: bkBusinessKey,
});
check("trunk/businessKey: instance started", bkStarted.status === 201, JSON.stringify(bkStarted.body));
const bkTask = (bkStarted.body?.tasks ?? []).find((task) => task.status === "pending");
await call("u5", "POST", `/v1/instances/${bkStarted.body?.id}/actions/approve`, {
  taskId: bkTask?.id,
  opinion: "主管通过",
});
const bkLookup = await call("u1", "GET", `/v1/instances?bucket=all&businessKey=${encodeURIComponent(bkBusinessKey)}`);
check(
  "trunk/businessKey: exact lookup returns the instance",
  bkLookup.status === 200 &&
    (bkLookup.body?.items ?? []).some((item) => item.id === bkStarted.body?.id),
  JSON.stringify(bkLookup.body)?.slice(0, 200),
);
const routed = await call("u1", "POST", `/v1/messages/smoke-msg-done`, {
  businessKey: bkBusinessKey,
  data: { receipt: "R-1" },
});
check(
  "trunk/businessKey: global message route completes the instance",
  routed.status === 200 && routed.body?.status === "completed",
  JSON.stringify(routed.body)?.slice(0, 200),
);

// 消息节点定时投递：超时后自动续跑（worker 在运行）
const timerKey = `smoke-msgtimer-${Date.now()}`;
const timerDef = JSON.parse(JSON.stringify(bkDef));
timerDef.key = timerKey;
timerDef.form.key = `${timerKey}-form`;
timerDef.nodes[2].config.timeoutAfter = "PT3S";
const timerFormDef = JSON.parse(JSON.stringify(bkForm));
timerFormDef.key = `${timerKey}-form`;
await call("u1", "POST", "/v1/forms", { form: timerFormDef });
await call("u1", "POST", `/v1/forms/${encodeURIComponent(timerFormDef.key)}/versions/1.0.0/publish`, {});
await call("u1", "POST", "/v1/definitions", { definition: timerDef });
await call("u1", "POST", `/v1/definitions/${encodeURIComponent(timerKey)}/versions/1.0.0/publish`, {});
const timerStarted = await call("u5", "POST", "/v1/instances", {
  definitionKey: timerKey,
  formData: { reason: "timer chain" },
});
check("trunk/messageTimer: instance started", timerStarted.status === 201, JSON.stringify(timerStarted.body));
const timerTask = (timerStarted.body?.tasks ?? []).find((task) => task.status === "pending");
await call("u5", "POST", `/v1/instances/${timerStarted.body?.id}/actions/approve`, {
  taskId: timerTask?.id,
  opinion: "主管通过",
});
let timerCompleted = false;
for (let attempt = 0; attempt < 30 && !timerCompleted; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  const detail = await call("u1", "GET", `/v1/instances/${timerStarted.body?.id}`);
  timerCompleted = detail.body?.status === "completed";
}
check("trunk/messageTimer: auto-delivered after timeout within 15s", timerCompleted, "");

// --- F. webhook 信封（需要服务端配置 OUTBOX_WEBHOOK_URL/SECRET + SMOKE_WEBHOOK_SECRET） ---
const webhookSecret = process.env.SMOKE_WEBHOOK_SECRET;
if (webhookSecret) {
  const http = await import("node:http");
  const crypto = await import("node:crypto");
  const captured = [];
  const receiver = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      captured.push({ headers: request.headers, rawBody: body });
      response.writeHead(200).end();
    });
  });
  await new Promise((resolve) => receiver.listen(18099, "127.0.0.1", resolve));
  try {
    const hookBk = `smoke-hook-${Date.now()}`;
    const hookStart = await call("u1", "POST", "/v1/instances", { ...startBody, businessKey: hookBk });
    check("trunk/webhook: instance started for delivery", hookStart.status === 201, JSON.stringify(hookStart.body));
    await call("u1", "POST", `/v1/instances/${hookStart.body?.id}/actions/withdraw`, { reason: "trigger webhook" });
    let delivery = null;
    for (let attempt = 0; attempt < 30 && !delivery; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      delivery = captured.find((item) => item.headers["x-workflow-event"] === "instance.withdrawn") ?? null;
    }
    check("trunk/webhook: delivery received within 15s", Boolean(delivery), `${captured.length} deliveries`);
    if (delivery) {
      const ts = String(delivery.headers["x-workflow-timestamp"] ?? "");
      const signature = String(delivery.headers["x-workflow-signature"] ?? "");
      const expected =
        "sha256=" +
        crypto.createHmac("sha256", webhookSecret).update(`${ts}.${delivery.rawBody}`).digest("hex");
      const ageSeconds = Math.abs(Date.now() / 1000 - Number(ts));
      check(
        "trunk/webhook: HMAC signature verifies",
        signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature)),
        `sig=${signature.slice(0, 20)}…`,
      );
      check(
        "trunk/webhook: timestamp within 300s clock window",
        Number.isFinite(ageSeconds) && ageSeconds <= 300,
        `age=${ageSeconds.toFixed(0)}s`,
      );
      check(
        "trunk/webhook: envelope version 1",
        delivery.headers["x-workflow-envelope-version"] === "1",
        String(delivery.headers["x-workflow-envelope-version"]),
      );
      check(
        "trunk/webhook: delivery id present",
        Boolean(delivery.headers["x-workflow-delivery"]),
        "",
      );
      let parsed = null;
      try {
        parsed = JSON.parse(delivery.rawBody);
      } catch {
        parsed = null;
      }
      check(
        "trunk/webhook: body has eventType + instanceId",
        Boolean(parsed?.eventType) && Boolean(parsed?.aggregateId),
        delivery.rawBody.slice(0, 120),
      );
    }
  } finally {
    receiver.close();
  }
} else {
  console.log("SKIP trunk/webhook — SMOKE_WEBHOOK_SECRET not set (CI sets it)");
}

// --- 排障端点可达性 ---
const outboxStats = await call("u1", "GET", "/v1/admin/outbox");
check("trunk/ops: outbox stats 200", outboxStats.status === 200, JSON.stringify(outboxStats.body));

if (failures > 0) {
  console.error(`${failures} smoke check(s) failed`);
  process.exit(1);
}
console.log("smoke: ok");
