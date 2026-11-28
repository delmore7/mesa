/**
 * workflow-server（新契约实现）的 conformance adapter。
 *
 * 与 oracle adapter 同一观察词汇（run/timeline/views/errors），把语义场景翻译为
 * `/api/v1` 调用：
 * - 人员 fixtures 通过 admin directory API 落库（角色缺省补 member，保证可发起/可审批）；
 * - 套件定义（conformance/definitions/*.json）通过 authoring API 草稿 + 发布；
 * - oracle 的派生字段（leave.days、procurement.totalCost）由适配器在 start 前计算
 *   写入表单数据（契约 v1 无服务端计算字段）；
 * - oracle 的「相同申请去重」语义通过 businessKey（按 start 数据稳定哈希）表达；
 * - 动作统一先解析当前审批任务（taskId），再调用对应 action 端点。
 */
import { normalizeError, normalizeRun, stableStringify } from "./normalize.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFINITIONS_DIR = fileURLToPath(new URL("../definitions/", import.meta.url));
const ACTION_TIMELINE = new Map([
  ["started", "started"],
  ["approved", "approved"],
  ["rejected", "rejected"],
  ["completed", "completed"],
  ["withdrawn", "withdrawn"],
  ["cancelled", "cancelled"],
  ["transferred", "transferred"],
  ["cc", "cc"],
  ["withdraw-approval", "withdraw-approval"],
  ["add-signatory", "add-signatory"],
  ["remove-signatory", "remove-signatory"],
  ["suspended", "suspended"],
  ["resumed", "resumed"],
  ["migrated", "migrated"],
  ["message-wait", "message-wait"],
  ["message-received", "message-received"],
  ["task-claimed", "task-claimed"],
  ["task-unclaimed", "task-unclaimed"],
  ["subprocess-started", "subprocess-started"],
  ["subprocess-completed", "subprocess-completed"],
  ["subprocess-terminated", "subprocess-terminated"],
]);

// 不走 /actions 的实例级端点（capability/message 套件）。
const DIRECT_ENDPOINT_ACTIONS = new Set(["suspend", "resume", "migrate", "terminate", "message", "message-route"]);
// 作用于子实例的跨实例动作（subprocess 套件）：经父时间线定位子实例后调用其动作端点。
const CHILD_INSTANCE_ACTIONS = new Set(["approve-subprocess", "reject-subprocess"]);

export function createContractAdapter({ baseUrl }) {
  const root = baseUrl.replace(/\/+$/, "");
  const tokens = new Map();
  const userIds = new Map();
  const ensured = { fixtures: false, definitions: new Set() };
  // 每轮 runner 一个 nonce：businessKey 在同一轮内保持去重语义，
  // 跨轮互不冲突（契约的查重只约束在途实例）。
  const runNonce = Date.now().toString(36);

  async function login(username) {
    const cached = tokens.get(username);
    if (cached) return cached;
    const res = await request("POST", "/v1/dev/login", {
      username,
      password: process.env.DEV_LOGIN_PASSWORD ?? "workflow",
    });
    if (res.status >= 400 || !res.body?.token) {
      throw new Error(`dev login failed for ${username} (${res.status}): ${JSON.stringify(res.body)}`);
    }
    const session = { token: res.body.token, userId: res.body.user?.id ?? null };
    tokens.set(username, session);
    if (session.userId) userIds.set(username, session.userId);
    return session;
  }

  async function request(method, path, body, token) {
    const headers = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(`${root}${path}`, { method, headers, body: payload });
    } catch (error) {
      throw new Error(
        `cannot reach workflow-server at ${root} (${error.message}). Start it with: npm run api:dev`,
      );
    }
    const text = await response.text();
    let parsed = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
      }
    }
    return { status: response.status, body: parsed };
  }

  async function asAdmin(username = "u1") {
    const session = await login(username);
    return session.token;
  }

  function stableHash(value) {
    const text = stableStringify(value);
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) {
      hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
    }
    return hash.toString(36);
  }

  function definitionKey(name) {
    return `conf-${name}`;
  }

  /** 把定义里的 source=user 引用（写的是 fixture 用户名）解析成真实 UUID。
   *  source=expression 的表达式支持 {username} 占位，同样替换为真实 UUID。 */
  function resolveUserRefs(nodes) {
    for (const node of nodes) {
      if (node.type !== "cc") continue;
      for (const recipient of node.config?.recipients ?? []) {
        if (recipient.source === "user" && userIds.has(recipient.value)) {
          recipient.value = userIds.get(recipient.value);
        }
      }
    }
    for (const node of nodes) {
      if (node.type !== "approval") continue;
      const assignee = node.config?.assignee;
      if (assignee?.source === "expression" && typeof assignee.expression?.source === "string") {
        assignee.expression.source = assignee.expression.source.replace(
          /\{([a-zA-Z][a-zA-Z0-9_-]*)\}/g,
          (match, username) => userIds.get(username) ?? match,
        );
      }
    }
  }

  function derivedData(definition, data) {
    const derived = { ...data };
    if (definition.startsWith("leave-")) {
      if (derived.start && derived.end && derived.days === undefined) {
        // oracle 语义：起止日按自然日含头含尾（08-19 → 08-20 为两天）。
        const days = Math.round(
          (Date.parse(`${derived.end}T00:00:00Z`) - Date.parse(`${derived.start}T00:00:00Z`)) /
            86_400_000,
        ) + 1;
        derived.days = Number.isFinite(days) ? days : 1;
      }
    }
    if (definition.startsWith("procurement-")) {
      if (derived.totalCost === undefined) {
        derived.totalCost = Number(derived.qty ?? 0) * Number(derived.unitPrice ?? 0);
      }
    }
    return derived;
  }

  async function observeRun(token, instanceId) {
    const [detailRes, timelineRes, formRes] = await Promise.all([
      request("GET", `/v1/instances/${encodeURIComponent(instanceId)}`, undefined, token),
      request("GET", `/v1/instances/${encodeURIComponent(instanceId)}/timeline?limit=100`, undefined, token),
      request("GET", `/v1/instances/${encodeURIComponent(instanceId)}/form`, undefined, token),
    ]);
    if (detailRes.status >= 400) {
      return { httpStatus: detailRes.status, run: null, error: normalizeError(detailRes.status, detailRes.body) };
    }
    const detail = detailRes.body;
    const timeline = (timelineRes.body?.items ?? [])
      .filter((entry) => ACTION_TIMELINE.has(entry.type))
      .map((entry) => ({
        action: ACTION_TIMELINE.get(entry.type) ?? entry.type,
        actor: entry.actor?.id ?? null,
        nodeId: entry.nodeId ?? null,
        opinion: entry.opinion ?? null,
      }));
    const run = {
      id: detail.id,
      status: detail.status,
      state: {
        currentNodeId: detail.currentNodeId ?? null,
        data: formRes.body?.data ?? {},
      },
      data: formRes.body?.data ?? {},
      timeline,
      detail,
    };
    return { httpStatus: 200, run, error: null };
  }

  async function listTasks(token, instanceId) {
    const res = await request(
      "GET",
      `/v1/instances/${encodeURIComponent(instanceId)}/tasks?limit=100`,
      undefined,
      token,
    );
    return res.body?.items ?? res.body?.tasks ?? [];
  }

  /**
   * 任务解析策略（复刻 oracle 的动作语义）：
   * 1) 本人 pending 任务 —— 正常审批；
   * 2) 实例上任意 pending 任务 —— 服务端将以 NOT_PENDING_APPROVER 拒绝（越权场景）；
   * 3) 指定节点上本人/任一历史任务 —— 终态实例动作触发 INSTANCE_STATE_CONFLICT，
   *    或 withdraw-approval 撤回本人已同意的任务。
   */
  async function resolveTask(token, instanceId, actorUsername, node) {
    const session = await login(actorUsername);
    // 用管理员视角列任务：越权/终态场景里动作发起人可能根本看不到实例，
    // 但服务端仍要靠真实 taskId 返回 NOT_PENDING_APPROVER 等规范错误。
    const admin = await asAdmin();
    const items = await listTasks(admin, instanceId);
    const mine = (task) => task.assignee?.id === session.userId;
    const pending = items.filter((task) => task.status === "pending");
    return (
      pending.find(mine) ??
      (node ? items.find((task) => task.nodeId === node && mine(task)) : undefined) ??
      pending[0] ??
      (node ? items.find((task) => task.nodeId === node) : undefined) ??
      items.find(mine) ??
      null
    );
  }

  return {
    name: "contract",

    // 每个场景都在全新实例上执行，定义与人员保持常驻即可。
    async reset() {},

    async ensureFixtures(people) {
      if (ensured.fixtures) return;
      const admin = await asAdmin();
      const existingRoles = new Set(
        (await request("GET", "/v1/admin/directory/roles?limit=100", undefined, admin)).body?.items?.map(
          (role) => role.code,
        ) ?? [],
      );
      for (const person of people) {
        for (const role of person.roles ?? []) {
          if (existingRoles.has(role)) continue;
          await request(
            "POST",
            "/v1/admin/directory/roles",
            { code: role, name: role },
            admin,
          );
          existingRoles.add(role);
        }
      }
      for (const person of people) {
        const roleCodes = ["member", ...(person.roles ?? [])];
        // 先按用户名精确查找（种子租户里 u1..u5 已存在，目录允许同名用户重复，
        // 重复建人会让 dev-login 与定义里的 user 引用指向不同行）。
        const listed = await request(
          "GET",
          `/v1/directory/users?q=${encodeURIComponent(person.id)}&limit=100`,
          undefined,
          admin,
        );
        const existing = (listed.body?.items ?? []).find(
          (entry) => entry.username === person.id,
        );
        if (existing) {
          userIds.set(person.id, existing.id);
          // 合并而不是替换：保留种子用户已有的 tenant_admin 等角色。
          const existingCodes = new Set(
            (existing.roles ?? []).map((role) => role.code ?? role).filter(Boolean),
          );
          const merged = [...new Set([...existingCodes, ...roleCodes])];
          await request(
            "PUT",
            `/v1/admin/directory/users/${encodeURIComponent(existing.id)}/roles`,
            { roleCodes: merged },
            admin,
          );
          continue;
        }
        const created = await request(
          "POST",
          "/v1/admin/directory/users",
          {
            username: person.id,
            name: person.name,
            status: "active",
            roleCodes,
          },
          admin,
        );
        if (created.status >= 400 || !created.body?.id) {
          throw new Error(
            `fixture ${person.id} unavailable (${created.status}): ${JSON.stringify(created.body)}`,
          );
        }
        userIds.set(person.id, created.body.id);
      }
      ensured.fixtures = true;
    },

    async ensureDefinition(key) {
      if (ensured.definitions.has(key)) return;
      const suite = key.startsWith("conf-expense-")
        ? "expense"
        : key.startsWith("conf-leave-")
        ? "leave"
        : key.startsWith("conf-procurement-")
        ? "procurement"
        : key.startsWith("conf-capability-")
        ? "capability"
        : key.startsWith("conf-message-")
        ? "message"
        : key.startsWith("conf-assignee-")
        ? "assignee"
        : key.startsWith("conf-subprocess-")
        ? "subprocess"
        : key.startsWith("conf-claimpool-")
        ? "claimpool"
        : key.startsWith("conf-inclusive-")
        ? "inclusive"
        : key.startsWith("conf-delegation-")
        ? "delegation"
        : null;
      if (!suite) throw new Error(`no conformance definition mapped for '${key}'`);
      const admin = await asAdmin();
      const doc = JSON.parse(readFileSync(`${DEFINITIONS_DIR}${suite}.json`, "utf8"));
      // 场景里的定义名与 demo 种子定义同名；conformance 用 conf- 前缀独立成套。
      doc.form.key = `conf-${doc.form.key}`;
      // 套件文件三种形态：definition（单版本）/ versions（同 key 多版本）/ definitions（多定义）。
      const firstFormKey =
        doc.definition?.form?.key ??
        doc.versions?.[0]?.form?.key ??
        doc.definitions?.[0]?.form?.key;
      const formRef = `conf-${String(firstFormKey).replace(/^conf-/, "")}`;
      // capability 套件携带 versions 数组（同 key 多版本，用于版本迁移）；
      // subprocess 套件携带 definitions 数组（同租户多定义：父/子流程）；
      // 其余套件是单版本。全部走 草稿 → 发布。
      let definitions;
      if (Array.isArray(doc.versions)) {
        definitions = doc.versions.map((definition) => ({
          ...definition,
          key,
          form: { key: formRef, version: definition.form.version },
        }));
      } else if (Array.isArray(doc.definitions)) {
        // 多定义套件：文件内自带最终 key（conf- 前缀），表单沿用 doc.form。
        definitions = doc.definitions.map((definition) => ({
          ...definition,
          form: { key: formRef, version: definition.form.version },
        }));
      } else {
        definitions = [doc.definition];
        for (const definition of definitions) {
          definition.key = key;
          definition.form = { key: formRef, version: definition.form.version };
        }
      }
      for (const definition of definitions) {
        resolveUserRefs(definition.nodes ?? []);
      }
      const formCreated = await request("POST", "/v1/forms", { form: doc.form }, admin);
      if (formCreated.status >= 400 && formCreated.body?.code !== "FORM_EXISTS") {
        throw new Error(`form ${doc.form.key} create failed: ${JSON.stringify(formCreated.body)}`);
      }
      const formPublished = await request(
        "POST",
        `/v1/forms/${encodeURIComponent(doc.form.key)}/versions/${encodeURIComponent(doc.form.version)}/publish`,
        {},
        admin,
      );
      if (formPublished.status >= 400 && formPublished.body?.code !== "VERSION_NOT_DRAFT") {
        throw new Error(`form ${doc.form.key} publish failed: ${JSON.stringify(formPublished.body)}`);
      }
      // delegation 套件：发布后由 u5 建一条限定本定义的委托规则（自助端点），
      // 规则带 definition_key 作用域，不外溢到其他套件的任务。
      if (suite === "delegation") {
        const u5 = await login("u5");
        const now = new Date();
        await request(
          "POST",
          "/v1/me/delegations",
          {
            agentId: userIds.get("u4"),
            definitionKey: key,
            startAt: new Date(now.getTime() - 60_000).toISOString(),
            endAt: new Date(now.getTime() + 3_600_000).toISOString(),
          },
          u5.token,
        );
      }
      // 每个定义主体各建一次（重复 key 视为已存在）；随后每个版本走「派生版本」端点
      // （POST /v1/definitions/{key}/versions），已有草稿返回 VERSION_EXISTS 可容忍。
      for (const definition of definitions) {
        const defCreated = await request(
          "POST",
          "/v1/definitions",
          { definition },
          admin,
        );
        if (defCreated.status >= 400 && defCreated.body?.code !== "DEFINITION_EXISTS") {
          throw new Error(
            `definition ${definition.key} create failed: ${JSON.stringify(defCreated.body)}`,
          );
        }
        const versionCreated = await request(
          "POST",
          `/v1/definitions/${encodeURIComponent(definition.key)}/versions`,
          { definition },
          admin,
        );
        if (versionCreated.status >= 400 && versionCreated.body?.code !== "VERSION_EXISTS") {
          throw new Error(
            `definition ${definition.key}@${definition.version} create failed: ${JSON.stringify(versionCreated.body)}`,
          );
        }
        const defPublished = await request(
          "POST",
          `/v1/definitions/${encodeURIComponent(definition.key)}/versions/${encodeURIComponent(definition.version)}/publish`,
          {},
          admin,
        );
        if (defPublished.status >= 400 && defPublished.body?.code !== "VERSION_NOT_DRAFT") {
          throw new Error(
            `definition ${definition.key}@${definition.version} publish failed: ${JSON.stringify(defPublished.body)}`,
          );
        }
      }
      ensured.definitions.add(key);
    },

    async start(definition, data) {
      const key = definitionKey(definition);
      await this.ensureDefinition(key);
      const actor = await login(data.applicant ?? "u1");
      const formData = derivedData(definition, data);
      const businessKey = `conf-${definition}-${runNonce}-${stableHash(data)}`;
      this.lastStartedBusinessKey = businessKey;
      const res = await request(
        "POST",
        "/v1/instances",
        {
          definitionKey: key,
          formData,
          businessKey,
        },
        actor.token,
      );
      if (res.status >= 400) {
        return {
          httpStatus: res.status,
          body: res.body,
          run: null,
          instanceId: null,
          error: normalizeError(res.status, res.body),
        };
      }
      const instanceId = res.body?.id ?? null;
      const observed = await observeRun(actor.token, instanceId);
      return {
        httpStatus: res.status,
        body: res.body,
        run: observed.run,
        instanceId,
        error: null,
      };
    },

    async act(instanceId, step, currentRun) {
      const actor = await login(step.actor);
      if (DIRECT_ENDPOINT_ACTIONS.has(step.action)) {
        return await this.directAction(actor, instanceId, step, currentRun);
      }
      if (CHILD_INSTANCE_ACTIONS.has(step.action)) {
        return await this.childInstanceAction(actor, instanceId, step, currentRun);
      }
      const taskId = (await resolveTask(actor.token, instanceId, step.actor, step.node))?.id ?? null;
      if (step.action === "claim" || step.action === "unclaim") {
        if (!taskId) {
          return {
            httpStatus: 500,
            body: { code: "HARNESS_ERROR" },
            run: null,
            error: { code: "HARNESS_ERROR", message: "no task resolved for claim step" },
            node: step.node ?? currentRun?.currentNodeId ?? null,
          };
        }
        const res = await request(
          "POST",
          `/v1/tasks/${encodeURIComponent(taskId)}/${step.action}`,
          {},
          actor.token,
        );
        if (res.status >= 400) {
          return {
            httpStatus: res.status,
            body: res.body,
            run: null,
            error: normalizeError(res.status, res.body),
            node: step.node ?? currentRun?.currentNodeId ?? null,
          };
        }
        const observed = await observeRun(actor.token, instanceId);
        return {
          httpStatus: res.status,
          body: res.body,
          run: observed.run,
          error: null,
          node: step.node ?? currentRun?.currentNodeId ?? null,
        };
      }
      const path = `/v1/instances/${encodeURIComponent(instanceId)}/actions`;
      let body = {};
      let action = step.action;
      switch (step.action) {
        case "approve":
          body = { taskId, ...(step.opinion !== undefined ? { opinion: step.opinion } : {}) };
          if (step.data !== undefined) body.formData = step.data;
          break;
        case "reject":
          body = {
            taskId,
            opinion: step.opinion ?? "rejected",
            ...(step.target !== undefined ? { targetNodeId: step.target } : {}),
          };
          if (step.data !== undefined) body.formData = step.data;
          break;
        case "transfer": {
          const toUser = userIds.get(step.to) ?? step.to;
          body = { taskId, toUserId: toUser, ...(step.opinion !== undefined ? { opinion: step.opinion } : {}) };
          break;
        }
        case "withdraw":
          action = "withdraw";
          body = { reason: step.reason ?? "conformance withdraw" };
          break;
        case "cancel":
          body = { reason: step.reason ?? "conformance cancel" };
          break;
        case "withdraw-approval":
          body = { taskId, ...(step.opinion !== undefined ? { opinion: step.opinion } : {}) };
          break;
        default:
          break;
      }
      const res = await request("POST", `${path}/${action}`, body, actor.token);
      if (res.status >= 400) {
        return {
          httpStatus: res.status,
          body: res.body,
          run: null,
          error: normalizeError(res.status, res.body),
          node: step.node ?? currentRun?.currentNodeId ?? null,
        };
      }
      const observed = await observeRun(actor.token, instanceId);
      return {
        httpStatus: res.status,
        body: res.body,
        run: observed.run,
        error: null,
        node: step.node ?? currentRun?.currentNodeId ?? null,
      };
    },

    /**
     * 跨实例动作：从父实例时间线的 subprocess-started 事件定位子实例，
     * 解析其 pending 任务后调用子实例的动作端点（approve/reject）。
     */
    async childInstanceAction(actor, instanceId, step, currentRun) {
      const admin = await asAdmin();
      const timeline = await request(
        "GET",
        `/v1/instances/${encodeURIComponent(instanceId)}/timeline?limit=100`,
        undefined,
        admin,
      );
      const startedEvent = (timeline.body?.items ?? []).find(
        (entry) => entry.type === "subprocess-started",
      );
      const childId = startedEvent?.detail?.childInstanceId ?? null;
      if (!childId) {
        return {
          httpStatus: 500,
          body: { code: "HARNESS_ERROR" },
          run: null,
          error: { code: "HARNESS_ERROR", message: "no subprocess-started event on parent timeline" },
          node: step.node ?? currentRun?.currentNodeId ?? null,
        };
      }
      const tasks = await request(
        "GET",
        `/v1/instances/${encodeURIComponent(childId)}/tasks?limit=100`,
        undefined,
        admin,
      );
      // 与 resolveTask 同款解析：优先行动作人的本人任务（any 模式下池内多人各有一条）。
      const allTasks = tasks.body?.items ?? tasks.body?.tasks ?? [];
      const pending =
        allTasks.find((task) => task.status === "pending" && task.assignee?.id === actor.userId) ??
        allTasks.find((task) => task.status === "pending");
      if (!pending) {
        return {
          httpStatus: 500,
          body: { code: "HARNESS_ERROR" },
          run: null,
          error: { code: "HARNESS_ERROR", message: `child ${childId} has no pending task` },
          node: step.node ?? currentRun?.currentNodeId ?? null,
        };
      }
      const action = step.action === "approve-subprocess" ? "approve" : "reject";
      const body =
        action === "approve"
          ? { taskId: pending.id, ...(step.opinion !== undefined ? { opinion: step.opinion } : {}) }
          : { taskId: pending.id, opinion: step.opinion ?? "rejected" };
      const res = await request(
        "POST",
        `/v1/instances/${encodeURIComponent(childId)}/actions/${action}`,
        body,
        actor.token,
      );
      if (res.status >= 400) {
        return {
          httpStatus: res.status,
          body: res.body,
          run: null,
          error: normalizeError(res.status, res.body),
          node: step.node ?? currentRun?.currentNodeId ?? null,
        };
      }
      const observed = await observeRun(actor.token, instanceId);
      return {
        httpStatus: res.status,
        body: res.body,
        run: observed.run,
        error: null,
        node: step.node ?? currentRun?.currentNodeId ?? null,
      };
    },

    /** suspend/resume/migrate/terminate 走各自的实例级端点（不在 /actions 下）。 */
    async directAction(actor, instanceId, step, currentRun) {
      const id = encodeURIComponent(instanceId);
      const endpoints = {
        suspend: { path: `/v1/instances/${id}/suspend`, body: { reason: step.reason ?? "conformance suspend" } },
        resume: { path: `/v1/instances/${id}/resume`, body: {} },
        migrate: { path: `/v1/instances/${id}/migrate`, body: { targetVersion: step.version } },
        terminate: { path: `/v1/instances/${id}/terminate`, body: { reason: step.reason ?? "conformance terminate" } },
        message: {
          path: `/v1/instances/${id}/messages`,
          body: { message: step.message, ...(step.data !== undefined ? { data: step.data } : {}) },
        },
        "message-route": {
          path: `/v1/messages/${encodeURIComponent(step.message)}`,
          body: {
            // 场景实例的 businessKey 由 start() 生成；conformance 语义里单实例
            // 场景即目标实例，直接复用（覆盖 step.businessKey 显式值）。
            businessKey: step.businessKey ?? currentRun?.detail?.businessKey ?? this.lastStartedBusinessKey,
            ...(step.data !== undefined ? { data: step.data } : {}),
          },
        },
      };
      const endpoint = endpoints[step.action];
      const res = await request("POST", endpoint.path, endpoint.body, actor.token);
      if (res.status >= 400) {
        return {
          httpStatus: res.status,
          body: res.body,
          run: null,
          error: normalizeError(res.status, res.body),
          node: step.node ?? currentRun?.currentNodeId ?? null,
        };
      }
      const observed = await observeRun(actor.token, instanceId);
      return {
        httpStatus: res.status,
        body: res.body,
        run: observed.run,
        error: null,
        node: step.node ?? currentRun?.currentNodeId ?? null,
      };
    },

    async view(actor, view, instanceId) {
      const session = await login(actor);
      const bucket = view === "mine" ? "initiated" : view;
      const res = await request(
        "GET",
        `/v1/instances?bucket=${encodeURIComponent(bucket)}&limit=100`,
        undefined,
        session.token,
      );
      if (res.status >= 400) {
        return {
          included: null,
          httpStatus: res.status,
          error: normalizeError(res.status, res.body),
        };
      }
      const items = res.body?.items ?? [];
      return {
        included: items.some((item) => item.id === instanceId),
        httpStatus: res.status,
        error: null,
      };
    },

    async observe(instanceId) {
      const admin = await asAdmin();
      const observed = await observeRun(admin, instanceId);
      return { httpStatus: observed.httpStatus, run: observed.run, error: observed.error };
    },
  };
}
