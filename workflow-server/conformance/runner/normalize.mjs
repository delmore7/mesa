const STATUS = new Map([
  ["waiting", "running"],
  ["active", "running"],
  ["running", "running"],
  ["pending", "running"],
  ["completed", "completed"],
  ["rejected", "rejected"],
  ["withdrawn", "withdrawn"],
  ["terminated", "cancelled"],
  ["cancelled", "cancelled"],
  ["failed", "failed"],
]);

const ACTION = new Map([
  ["submit", "started"],
  ["start", "started"],
  ["approve", "approved"],
  ["reject", "rejected"],
  ["complete", "completed"],
  ["cancel", "cancelled"],
  ["withdraw", "withdrawn"],
  ["modify", "modified"],
  ["transfer", "transferred"],
]);

export function normalizeStatus(status) {
  return STATUS.get(status) ?? status;
}

export function normalizeAction(action) {
  return ACTION.get(action) ?? action;
}

export function normalizeRun(run) {
  if (!run) return null;
  const timeline = (run.timeline ?? []).map((entry) => ({
    action: normalizeAction(entry.action),
    actor: entry.actor ?? null,
    nodeId: entry.nodeId ?? null,
    opinion: entry.opinion ?? null,
  }));
  return {
    status: normalizeStatus(run.status),
    currentNodeId: run.state?.currentNodeId ?? null,
    data: run.state?.data ?? {},
    timeline,
    timelineActions: timeline.map((entry) => entry.action),
  };
}

/**
 * 结构化错误码 → 规范词汇的别名。两套实现都返回结构化 code 时，
 * 场景只用规范词汇断言，这里负责收口。
 */
const CODE_ALIASES = new Map([
  ["FORM_VALIDATION_FAILED", "VALIDATION_ERROR"],
  ["TASK_NOT_PENDING", "NOT_PENDING_APPROVER"],
]);

export function normalizeError(httpStatus, body) {
  if (!body || httpStatus < 400) return null;
  if (typeof body.code === "string" && body.code.length > 0) {
    const code = CODE_ALIASES.get(body.code) ?? body.code;
    return {
      code,
      httpStatus,
      message: body.message ?? body.error ?? body.title ?? "request failed",
      issues: body.issues ?? body.errors ?? null,
    };
  }
  const message = typeof body.error === "string"
    ? body.error
    : typeof body.title === "string"
    ? body.title
    : `HTTP ${httpStatus}`;
  return {
    code: canonicalErrorCode(message, httpStatus),
    httpStatus,
    message,
    issues: body.issues ?? body.errors ?? null,
  };
}

/**
 * Canonical conformance error codes. The oracle reports free-form messages;
 * this table is the shared vocabulary used by scenarios and both adapters.
 */
export function canonicalErrorCode(message, httpStatus) {
  const rules = [
    [/requires an opinion/, "OPINION_REQUIRED"],
    [/only the initiator/, "FORBIDDEN"],
    [/form validation failed/, "VALIDATION_ERROR"],
    [
      /not the current approver|not the waiting node|has not approved|has already acted|already in the approval chain|is not in the approval chain|may only withdraw/,
      "NOT_PENDING_APPROVER",
    ],
    [
      /only valid for a waiting|require(?:s)? a waiting run|only a completed instance|cannot withdraw|cannot modify|window of|has already been modified|is disabled for this workflow/,
      "INSTANCE_STATE_CONFLICT",
    ],
    [
      /chain operations only apply|not supported|unsupported/,
      "UNSUPPORTED_OPERATION",
    ],
    [/not found/i, "NOT_FOUND"],
    [
      /field ".*" is required|request body must|unknown workflow kind|unknown inbox view|query parameter/,
      "VALIDATION_ERROR",
    ],
  ];
  for (const [pattern, code] of rules) {
    if (pattern.test(message)) return code;
  }
  if (httpStatus === 403) return "FORBIDDEN";
  if (httpStatus === 404) return "NOT_FOUND";
  if (httpStatus === 409) return "CONFLICT";
  if (httpStatus === 400) return "VALIDATION_ERROR";
  return `HTTP_${httpStatus}`;
}

export function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function deepEqual(left, right) {
  return stableStringify(left) === stableStringify(right);
}
