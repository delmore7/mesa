import { normalizeError } from "./normalize.mjs";

const ACTIONS_WITHOUT_NODE = new Set(["withdraw", "cancel"]);

export function createOracleAdapter({ baseUrl }) {
  const root = baseUrl.replace(/\/+$/, "");

  async function request(method, path, body) {
    const headers = { accept: "application/json" };
    let payload;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(`${root}${path}`, {
        method,
        headers,
        body: payload,
      });
    } catch (error) {
      throw new Error(
        `cannot reach oracle at ${root} (${error.message}). Start it with: ` +
          `cd oct-edge-functions && PORT=18082 DENO_ENV=development deno run --allow-all dev-host/main.ts`,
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

  return {
    name: "oracle",

    async reset() {
      const res = await request("POST", "/wf/_demo/reset");
      if (res.status >= 400) {
        throw new Error(
          `oracle reset failed (${res.status}): ${JSON.stringify(res.body)}`,
        );
      }
    },

    async ensureFixtures(people) {
      const listed = await request("GET", "/wf/people");
      if (listed.status >= 400) {
        throw new Error(
          `oracle people listing failed (${listed.status}): ${
            JSON.stringify(listed.body)
          }`,
        );
      }
      const existing = new Map(
        (listed.body?.people ?? []).map((person) => [person.id, person]),
      );
      for (const person of people) {
        const current = existing.get(person.id);
        if (!current) {
          const res = await request("POST", "/wf/people", person);
          if (res.status >= 400) {
            throw new Error(
              `oracle fixture ${person.id} create failed (${res.status})`,
            );
          }
          continue;
        }
        const sameRoles =
          JSON.stringify([...(current.roles ?? [])].sort()) ===
            JSON.stringify([...(person.roles ?? [])].sort());
        if (!sameRoles || current.name !== person.name) {
          const res = await request(
            "PUT",
            `/wf/people/${encodeURIComponent(person.id)}`,
            person,
          );
          if (res.status >= 400) {
            throw new Error(
              `oracle fixture ${person.id} update failed (${res.status})`,
            );
          }
        }
      }
    },

    async start(definition, data) {
      // 2026-11 新套件（capability/assignee）使用了 oracle 旧引擎没有的语义
      // （管理端点、表达式受派人）：显式抛 harness error 而不是让 oracle 产出噪声偏差。
      if (
        definition.startsWith("capability-") ||
        definition.startsWith("assignee-") ||
        definition.startsWith("message-") ||
        definition.startsWith("subprocess-") ||
        definition.startsWith("claimpool-") ||
        definition.startsWith("inclusive-") ||
        definition.startsWith("delegation-")
      ) {
        throw new Error(`oracle adapter does not implement suite '${definition.replace(/-.*/, "")}' (contract-only)`);
      }
      const res = await request("POST", "/wf/instances", {
        kind: "approval-flow",
        name: definition,
        data,
      });
      return {
        httpStatus: res.status,
        body: res.body,
        run: res.body?.run ?? null,
        instanceId: res.body?.run?.id ?? null,
        error: normalizeError(res.status, res.body),
      };
    },

    async act(instanceId, step, currentRun) {
      // 2026-11 capability 套件（suspend/resume/migrate/terminate）仅 contract 适配器可执行：
      // oracle 旧引擎没有对应语义，显式抛 harness error，避免被误读成行为偏差。
      if (
        ["suspend", "resume", "migrate", "terminate", "message", "message-route", "approve-subprocess", "reject-subprocess", "claim", "unclaim"].includes(step.action)
      ) {
        throw new Error(`oracle adapter does not implement '${step.action}' (capability suite is contract-only)`);
      }
      const node = step.node ?? currentRun?.state?.currentNodeId ?? null;
      const body = actionBody(step, node);
      const res = await request(
        "POST",
        `/wf/instances/${encodeURIComponent(instanceId)}/${step.action}`,
        body,
      );
      return {
        httpStatus: res.status,
        body: res.body,
        run: res.body?.run ?? null,
        error: normalizeError(res.status, res.body),
        node,
      };
    },

    async view(actor, view, instanceId) {
      const query = new URLSearchParams({ actor, view });
      const res = await request("GET", `/wf/instances?${query}`);
      if (res.status >= 400) {
        return {
          included: null,
          httpStatus: res.status,
          error: normalizeError(res.status, res.body),
        };
      }
      const runs = res.body?.runs ?? [];
      return {
        included: runs.some((run) => run.id === instanceId),
        httpStatus: res.status,
        error: null,
      };
    },

    async observe(instanceId) {
      const res = await request(
        "GET",
        `/wf/instances/${encodeURIComponent(instanceId)}`,
      );
      return {
        httpStatus: res.status,
        run: res.body?.run ?? null,
        error: normalizeError(res.status, res.body),
      };
    },
  };
}

function actionBody(step, node) {
  const body = {};
  if (!ACTIONS_WITHOUT_NODE.has(step.action) && node) body.node = node;
  switch (step.action) {
    case "approve":
      body.approver = step.actor;
      if (step.opinion !== undefined) body.opinion = step.opinion;
      if (step.data !== undefined) body.data = step.data;
      break;
    case "reject":
      body.approver = step.actor;
      if (step.opinion !== undefined) body.opinion = step.opinion;
      if (step.target !== undefined) body.target = step.target;
      if (step.data !== undefined) body.data = step.data;
      break;
    case "withdraw":
      body.actor = step.actor;
      break;
    case "cancel":
      body.reason = step.reason ?? "conformance";
      break;
    case "withdraw-approval":
      body.approver = step.actor;
      break;
    case "transfer":
      body.approver = step.actor;
      body.to = step.to;
      break;
    case "add-signatory":
      body.approver = step.actor;
      body.add = step.add;
      break;
    case "remove-signatory":
      body.approver = step.actor;
      body.remove = step.remove;
      break;
  }
  return body;
}
