/**
 * 业务路由 handlers（**可注入 deps 的 factory**，main.ts 的装配层只负责把 seam 传进来）。
 *
 * 为什么单独一个 module（C1 残项，2026-11-23）：这批 handler 此前以 closure 形式住在
 * main() 里——interface 是「无」，route 级 401/403 语义只能靠 spawn 真进程的门禁验证。
 * systemRoutes.ts（L145）已示范过正确形状：**handlers 是注入 deps 的纯 factory**，
 * 负例能在不起 Fastify/serve 的环境里逐条断言。本文件沿用同一模式：
 *   - deps 只装「main 持有的 seam」（actor 解析、handles 反查、服务对端、计数器、管理面守卫）；
 *   - handler 本体逐字搬入（不改一行逻辑——搬迁不是重写，门禁对拍行为不变）；
 *   - APP_ROUTES 的 make 全部改为 `H.<name>`，注册机制（每请求解析 service）不变。
 */
import path from "node:path";
import { writeFileSync } from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { CommandAuditEntry } from "@modu/core/logic/types.ts";
import { resourcePermission } from "@modu/core/iam/model.ts";
import { validateDelegationSpec } from "@modu/core/logic/delegations.ts";
import { listPrintTemplates, previewPrintTemplate, createPrintRunner } from "./printService.ts";
import { handleHookInbound, loadHooks, projectHookRowOps, type HookOutcome } from "./hooks.ts";
import { asSqlDatabase } from "./projectDb.ts";
import { buildTableIndex } from "./businessTables.ts";
import { readProjectAuthTier } from "./projectConfig.ts";
import { AnalyticsError, loadProjectModels, type CommandService } from "./logicService.ts";
import { createApprovalsStorePort } from "./approvalsPort.ts";
import { currentRuntimeHost } from "./runtimeHost.ts";

/**
 * F2-5 withdraw/transfer/add-sign 委托的公共路径（宿主存在时返回结果，否则 undefined 走旧引擎）。
 * 错误码映射回 base 的 APPROVAL_* 家族，响应仍是 {ok,status}。
 */
async function delegateApprovalAction(
  service: CommandService,
  actor: string,
  action: "withdraw" | "transfer" | "addSign",
  input: { id: string; to?: string },
) {
  const host = currentRuntimeHost();
  if (!host?.approvals) return undefined;
  const projectDir = service.projectDir ?? process.cwd();
  const appId = path.basename(projectDir);
  const port = createApprovalsStorePort(service, appId);
  const context = { projectDir, appId, actor, allow: (permission: string) => service.authorizer.allow(permission, actor), logger: console };
  const delegated =
    action === "withdraw"
      ? await host.approvals.withdraw(port, context, { id: input.id })
      : action === "transfer"
        ? await host.approvals.transfer(port, context, { id: input.id, to: input.to ?? "" })
        : await host.approvals.addSign(port, context, { id: input.id, to: input.to ?? "" });
  if (!delegatedActionsLogged) {
    delegatedActionsLogged = true;
    console.log("[modu-server] 审批操作已委托 Pro 引擎（withdraw/transfer/add-sign）");
  }
  if (delegated.ok) return { ok: true, status: delegated.instance.status };
  const codes: Record<string, string> = {
    NOT_APPROVER: "APPROVAL_FORBIDDEN",
    NOT_REQUESTER: "APPROVAL_FORBIDDEN",
    INSTANCE_NOT_FOUND: "APPROVAL_INSTANCE_NOT_FOUND",
    INSTANCE_TERMINAL: "APPROVAL_FINISHED",
    CONFLICT: "APPROVAL_CONFLICT",
    TARGET_SELF: "APPROVAL_TRANSFER_INVALID",
    TARGET_REQUIRED: action === "addSign" ? "APPROVAL_ADDSIGN_INVALID" : "APPROVAL_TRANSFER_INVALID",
  };
  return { ok: false, error: { code: codes[delegated.error] ?? `APPROVAL_${delegated.error}`, message: delegated.error } };
}

/** F2-5：只读委托的启动日志只打一次（排障用，不刷屏）。 */
let delegatedListLogged = false;
let delegatedSubmitLogged = false;
let delegatedDecideLogged = false;
let delegatedActionsLogged = false;
import { WfNativeError } from "./wfNative.ts";
import type { AppHandle } from "./apps.ts";

export interface BusinessHandlerDeps {
  /** actor 解析（JWT/AUTH_DISABLED 语义归 main 装配层） */
  resolveActor: (request: { headers: Record<string, unknown>; body?: unknown }, service: CommandService) => Promise<string | undefined>;
  /** service → 项目目录（handles 反查） */
  projectDirOf: (service: CommandService) => string | undefined;
  /** 服务对端匹配（应用间命令通道） */
  matchServicePeer: (request: { headers: Record<string, unknown> }, service: CommandService) => { peer: string; allowCommands: string[] } | undefined;
  /** MODU_AUTH_DISABLED 逃生口（读函数：热加载不改闭包） */
  authDisabled: () => boolean;
  /** 运行期计数（/metrics 的 commands 维度） */
  counters: { commands: number; commandsFailed: number };
  /** 管理面守卫与首应用（history export/prune 用） */
  firstApp: () => AppHandle | undefined;
  requireAdmin: (request: { headers: Record<string, unknown>; body?: unknown }, handle: AppHandle) => Promise<{ status: number; body?: unknown }>;
}

export function createBusinessHandlers(deps: BusinessHandlerDeps) {
  const { resolveActor, projectDirOf, matchServicePeer, authDisabled, counters, firstApp, requireAdmin } = deps;

  // ---- 审批（P3 v1）----
  /**
   * actor 解析的唯一 seam（含 auth:none 匿名主体回退）：
   * resolveActor 出身份就用；未认证且项目档位是 none → "anonymous"
   * （AGENTS v2.5② 的匿名主体方案——回退收敛在这里，不许每个 handler 家族各抄一份。
   * 此前 approval/notification/pref 三个逐字节相同的 helper + automationRun 的一处内联
   * 共四份手抄；cmdPost 有意不同（拒绝而不是替身，见其注释），不并入）。
   */
  const resolveActorOrAnonymous = async (request: { headers: Record<string, unknown>; body?: unknown }, service: CommandService): Promise<string | undefined> => {
    const actor = await resolveActor(request, service);
    if (actor) return actor;
    const dir = projectDirOf(service);
    return dir && readProjectAuthTier(path.join(dir, ".modu")) === "none" ? "anonymous" : undefined;
  };
  const approvalActor = resolveActorOrAnonymous;
  const dataRead = (service: CommandService): any => (async (
    request: { params: { ds: string; resource: string }; query: Record<string, string>; headers: Record<string, unknown>; body?: unknown },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown; header: (name: string, value: string) => void },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ error: "未认证" });
    try {
      const result = await service.proxy.read(actor, request.params.ds, request.params.resource, new URLSearchParams(request.query));
      /*
       * 总数经 `Content-Range` 出去（F2）：`proxy.read` 已经按 `?count=` 数过了，
       * 只回 rows 就等于「问了、数了、然后把答案扔掉」——前端只能拿当前页行数冒充总数。
       * 没问（无 count）时 `contentRange` 是 undefined，这里也**不**补一个头：
       * 补了就等于替调用方宣布它没要过的口径。
       */
      if (result.contentRange) reply.header("content-range", result.contentRange);
      /*
       * 键集分页的下一页游标（深翻页不付 offset 的钱）。三种状态要能分开：
       *  **没有这个头** = 这条通道不发游标（HTTP 上游）；
       *  **空值** = 服务端发了游标机制、但这一批到底了（界面该把「下一页」置灰）；
       *  **有值** = 下一页的游标。
       * 把「到底」写成没有头，界面就分不清「到底」和「这页是 range 翻的」。
       */
      if (result.nextCursor !== undefined) reply.header("x-modu-next-cursor", result.nextCursor ?? "");
      return reply.code(result.statusCode ?? 200).send(result.rows ?? {});
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
      return reply.code(statusCode).send({ error: error instanceof Error ? error.message : String(error) });
    }
});

  const dataWrite = (service: CommandService, method: "POST" | "PATCH" | "DELETE"): any => (async (
    request: { params: { ds: string; resource: string }; query: Record<string, string>; headers: Record<string, unknown>; body?: unknown },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ error: "未认证" });
    try {
      const result = await service.proxy.write(
        actor,
        request.params.ds,
        request.params.resource,
        method,
        method === "DELETE" ? undefined : (request.body as Record<string, unknown>),
        new URLSearchParams(request.query),
      );
      return reply.code(200).send(result.rows ?? { ok: true });
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
      return reply.code(statusCode).send({ error: error instanceof Error ? error.message : String(error) });
    }
});

  // ---- 参数表 ----
  const paramsGet = (service: CommandService): any => (async (
    request: { query: { actor?: string }; headers: Record<string, unknown>; body?: unknown },
  ) => {
    const actor = (await resolveActor(request, service)) ?? request.query.actor ?? "";
    return service.resolveParams(actor);
});

  const paramsPut = (service: CommandService): any => (async (
    request: { params: { scope: string; key: string }; query: { scopeKey?: string }; headers: Record<string, unknown>; body?: { value?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ error: "未认证" });
    if (!(await service.authorizer.allow("modu.param.write", actor))) {
      return reply.code(403).send({ error: "缺少权限码：modu.param.write" });
    }
    try {
      await service.params.upsert(request.params.scope, request.query.scopeKey ?? null, request.params.key, request.body?.value, actor);
      return reply.send({ ok: true });
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : String(error) });
    }
});

  const approvalDefinitions = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "审批定义需要认证" } });
    return reply.send({
      ok: true,
      definitions: service.approvals.map((item) => ({ id: item.id, title: item.title, resource: item.resource, submitPermission: item.submitPermission, steps: item.steps })),
    });
  });

  const approvalsGet = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "审批列表需要认证" } });
    /*
     * F2-5 委托（v1 只读）：MODU_RUNTIME_HOST=pro 且宿主提供 approvals 时，**可见性判定**
     * 由 Pro 引擎做；行数据仍从 base 现有表取（双跑共用同一份数据，响应形状不变）。
     * 写委托（submit/decide）等真事务端口接好再开——读委托不改变任何状态。
     */
    const host = currentRuntimeHost();
    if (host?.approvals) {
      const projectDir = service.projectDir ?? process.cwd();
      const appId = path.basename(projectDir);
      const port = createApprovalsStorePort(service, appId);
      const visible = await host.approvals.list(port, {
        projectDir,
        appId,
        actor,
        allow: (permission) => service.authorizer.allow(permission, actor),
        logger: console,
      });
      const ids = new Set(visible.map((item) => item.id));
      const rows = (await service.store.listApprovals(200)).filter((row) => ids.has(String(row.id)));
      if (!delegatedListLogged) {
        delegatedListLogged = true;
        console.log("[modu-server] 审批列表已委托 Pro 引擎（F2-5 v1 只读委托）");
      }
      return reply.send({ ok: true, approvals: rows });
    }
    return reply.send({ ok: true, approvals: await service.listApprovals(actor) });
  });
  const approvalSubmit = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { resourceId?: string; payload?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "提交审批需要认证" } });
    let result;
    const host = currentRuntimeHost();
    if (host?.approvals) {
      // F2-5 写委托（submit）：Pro 引擎做状态机构建与落库（真事务端口），通知/审计走 base 端口。
      const projectDir = service.projectDir ?? process.cwd();
      const appId = path.basename(projectDir);
      const port = createApprovalsStorePort(service, appId);
      const delegated = await host.approvals.submit(
        port,
        { projectDir, appId, actor, allow: (permission) => service.authorizer.allow(permission, actor), logger: console },
        {
          definitionId: request.params.id,
          resourceId: String(request.body?.resourceId ?? "") || undefined,
          payload: request.body?.payload,
        },
      );
      result = delegated.ok
        ? { ok: true, id: delegated.instance.id }
        : {
            ok: false,
            error: {
              code:
                delegated.error === "DEFINITION_NOT_FOUND"
                  ? "APPROVAL_NOT_FOUND"
                  : delegated.error === "PERMISSION_DENIED"
                    ? "APPROVAL_FORBIDDEN"
                    : `APPROVAL_${delegated.error}`,
              message: delegated.error,
            },
          };
      if (!delegatedSubmitLogged) {
        delegatedSubmitLogged = true;
        console.log("[modu-server] 审批提交已委托 Pro 引擎（F2-5 写委托：submit）");
      }
    } else {
      result = await service.submitApproval(actor, request.params.id, String(request.body?.resourceId ?? ""), request.body?.payload);
    }
    // 状态码按错误族分：未找到 404 / 权限 403 / 业务闸门（状态不满足、去重、条件求值失败）422——
    // 折叠成一个 404 会让客户端分不清「定义不存在」和「我的单不满足条件」（approval G2 走查发现）
    const submitStatus = result.ok
      ? 200
      : result.error?.code === "APPROVAL_NOT_FOUND"
        ? 404
        : result.error?.code === "APPROVAL_FORBIDDEN"
          ? 403
          : 422;
    return reply.code(submitStatus).send(result);
  });
  const approvalDecide = (service: CommandService, decision: "approve" | "reject"): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { comment?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "审批需要认证" } });
    let result;
    const host = currentRuntimeHost();
    if (host?.approvals) {
      // F2-5 写委托（decide）：Pro 引擎做 CAS + 通知 + onApprove/onReject 回调（base 端口）。
      const projectDir = service.projectDir ?? process.cwd();
      const appId = path.basename(projectDir);
      const port = createApprovalsStorePort(service, appId);
      const delegated = await host.approvals.decide(
        port,
        { projectDir, appId, actor, allow: (permission) => service.authorizer.allow(permission, actor), logger: console },
        { id: request.params.id, decision, comment: request.body?.comment },
      );
      result = delegated.ok
        ? { ok: true, status: delegated.instance.status }
        : {
            ok: false,
            error: {
              code: delegated.error === "NOT_APPROVER" ? "APPROVAL_FORBIDDEN" : `APPROVAL_${delegated.error}`,
              message: delegated.error,
            },
          };
      if (!delegatedDecideLogged) {
        delegatedDecideLogged = true;
        console.log("[modu-server] 审批决定已委托 Pro 引擎（F2-5 写委托：decide）");
      }
    } else {
      result = await service.decideApproval(actor, request.params.id, decision, request.body?.comment);
    }
    return reply.code(result.ok ? 200 : result.error?.code === "APPROVAL_FORBIDDEN" ? 403 : 400).send(result);
  });

  const approvalDelegationsGet = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "代理列表需要认证" } });
    return reply.send({ ok: true, delegations: service.delegations.filter((item) => item.from === actor || item.to === actor) });
  });
  const approvalDelegationsPost = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { to?: unknown; startsAt?: unknown; endsAt?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "设置代理需要认证" } });
    const to = typeof request.body?.to === "string" ? request.body.to.trim() : "";
    const startsAt = typeof request.body?.startsAt === "string" && request.body.startsAt !== "" ? request.body.startsAt : undefined;
    const endsAt = typeof request.body?.endsAt === "string" && request.body.endsAt !== "" ? request.body.endsAt : undefined;
    const spec = { version: 1 as const, id: `del-${actor}-${Date.now().toString(36)}`, from: actor, to, ...(startsAt ? { startsAt } : {}), ...(endsAt ? { endsAt } : {}) };
    const errors = validateDelegationSpec(spec);
    if (errors.length > 0) return reply.code(422).send({ ok: false, error: { code: "DELEGATION_INVALID", message: errors.join("；") } });
    const dir = projectDirOf(service);
    if (!dir) return reply.code(400).send({ ok: false, error: { code: "PROJECT_REQUIRED", message: "代理需要项目目录" } });
    const next = [...service.delegations, spec];
    writeFileSync(path.join(dir, ".modu", "delegations.json"), `${JSON.stringify(next, null, 2)}\n`);
    service.delegations = next;
    await service.store.writeAudit({ runId: `delegation-${spec.id}`, command: "approval.delegation.create", actor, source: "api", at: new Date().toISOString(), status: "ok", inputSummary: `to=${to}`, slotTimings: {}, calls: [] } as CommandAuditEntry);
    return reply.send({ ok: true, delegation: spec });
  });
  const approvalDelegationsDelete = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "删除代理需要认证" } });
    const target = service.delegations.find((item) => item.id === request.params.id);
    if (!target) return reply.code(404).send({ ok: false, error: { code: "DELEGATION_NOT_FOUND", message: "代理不存在" } });
    if (target.from !== actor) return reply.code(403).send({ ok: false, error: { code: "APPROVAL_FORBIDDEN", message: "只能删除自己的代理" } });
    const dir = projectDirOf(service);
    if (!dir) return reply.code(400).send({ ok: false, error: { code: "PROJECT_REQUIRED", message: "代理需要项目目录" } });
    const next = service.delegations.filter((item) => item.id !== request.params.id);
    writeFileSync(path.join(dir, ".modu", "delegations.json"), `${JSON.stringify(next, null, 2)}\n`);
    service.delegations = next;
    return reply.send({ ok: true });
  });

  const approvalAddSign = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { to?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "加签需要认证" } });
    const result =
      (await delegateApprovalAction(service, actor, "addSign", { id: request.params.id, to: String(request.body?.to ?? "") }))
      ?? (await service.addApprovalSigner(actor, request.params.id, String(request.body?.to ?? "")));
    return reply.code(result.ok ? 200 : result.error?.code === "APPROVAL_FORBIDDEN" ? 403 : 400).send(result);
  });

  const approvalTransfer = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { to?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "转交审批需要认证" } });
    const result =
      (await delegateApprovalAction(service, actor, "transfer", { id: request.params.id, to: String(request.body?.to ?? "") }))
      ?? (await service.transferApproval(actor, request.params.id, String(request.body?.to ?? "")));
    return reply.code(result.ok ? 200 : result.error?.code === "APPROVAL_FORBIDDEN" ? 403 : 400).send(result);
  });

  const approvalWithdraw = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await approvalActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "撤回审批需要认证" } });
    const result =
      (await delegateApprovalAction(service, actor, "withdraw", { id: request.params.id }))
      ?? (await service.withdrawApproval(actor, request.params.id));
    return reply.code(result.ok ? 200 : result.error?.code === "APPROVAL_FORBIDDEN" ? 403 : 400).send(result);
  });

  // ---- 打印模板中心（P3 v1）----
  const printTemplatesGet = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "打印模板需要认证" } });
    const dir = projectDirOf(service);
    if (!dir) return reply.code(400).send({ ok: false, error: { code: "PROJECT_REQUIRED", message: "打印模板需要项目目录" } });
    return reply.send({ ok: true, templates: listPrintTemplates(dir) });
  });
  const printPreview = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { data?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "打印预览需要认证" } });
    const dir = projectDirOf(service);
    if (!dir) return reply.code(400).send({ ok: false, error: { code: "PROJECT_REQUIRED", message: "打印模板需要项目目录" } });
    try {
      return reply.send({ ok: true, ...previewPrintTemplate(dir, request.params.id, request.body?.data ?? {}) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(message.startsWith("TEMPLATE_NOT_FOUND") ? 404 : 422).send({ ok: false, error: { code: "PRINT_PREVIEW_FAILED", message } });
    }
  });
  const printRender = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { data?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "打印需要认证" } });
    const dir = projectDirOf(service);
    if (!dir) return reply.code(400).send({ ok: false, error: { code: "PROJECT_REQUIRED", message: "打印模板需要项目目录" } });
    try {
      const result = await createPrintRunner({ projectDir: dir, db: service.db as never, actor })({
        template: request.params.id,
        data: request.body?.data ?? {},
        command: "print.center",
        at: "afterCommit",
        actor,
      });
      return reply.send({ ok: true, printed: result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.startsWith("TEMPLATE_NOT_FOUND") ? 404 : message.startsWith("PRINT_UNAVAILABLE") ? 503 : 502;
      return reply.code(code).send({ ok: false, error: { code: "PRINT_FAILED", message } });
    }
  });

  // ---- 变更历史（P3 v1）----
  const historyGet = (service: CommandService): any => (async (
    request: { query: { resource?: string; rowId?: string; limit?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "变更历史需要认证" } });
    const resource = String(request.query.resource ?? "");
    const rowId = String(request.query.rowId ?? "");
    if (!resource || !rowId) return reply.code(400).send({ ok: false, error: { code: "HISTORY_TARGET_REQUIRED", message: "需要 resource 与 rowId" } });
    if (!(await service.authorizer.allow(resourcePermission(resource, "read"), actor))) {
      return reply.code(403).send({ ok: false, error: { code: "FORBIDDEN", message: "缺少该资源读取权限" } });
    }
    const limit = Number.parseInt(request.query.limit ?? "100", 10);
    const entries = await service.store.listHistory(resource, rowId, Number.isFinite(limit) ? limit : 100);
    const diff = (before: Record<string, unknown> | null, after: Record<string, unknown> | null): Array<{ field: string; before: unknown; after: unknown }> => {
      if (before === null && after === null) return [];
      const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
      return [...keys]
        .filter((key) => JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key]))
        .map((key) => ({ field: key, before: before?.[key] ?? null, after: after?.[key] ?? null }));
    };
    const redact = (snapshot: Record<string, unknown> | null): Record<string, unknown> | null => {
      if (!snapshot) return null;
      const out = { ...snapshot };
      for (const field of Object.keys(out)) {
        if (service.authorizer.fieldPolicyFor(resource, actor, field) === "hidden") delete out[field];
      }
      return out;
    };
    let previous: Record<string, unknown> | null = null;
    const result = entries.map((entry) => {
      const raw = entry.snapshot;
      const snapshot = redact(raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null);
      const changes = diff(previous, snapshot);
      previous = snapshot;
      return { ...entry, changes };
    });
    return reply.send({ ok: true, resource, rowId, entries: result });
  });

  const historyExport = (service: CommandService): any => (async (
    request: { query: { before?: string; limit?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; header: (name: string, value: string) => void; send: (body: unknown) => unknown },
  ) => {
    const handle = firstApp() ?? ({ service } as never);
    if (!handle?.service) return reply.code(400).send({ error: "没有应用" });
    const guard = await requireAdmin(request, handle);
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const before = typeof request.query.before === "string" && request.query.before !== "" ? request.query.before : new Date().toISOString();
    if (!Number.isFinite(Date.parse(before))) return reply.code(422).send({ ok: false, error: { code: "HISTORY_BEFORE_INVALID", message: "before 必须是可解析时间" } });
    const limit = Number.parseInt(request.query.limit ?? "10000", 10);
    const rows = await handle.service.store.exportHistory(before, Number.isFinite(limit) ? limit : 10_000);
    reply.header("content-type", "application/x-ndjson; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="history-${before.slice(0, 10)}.jsonl"`);
    reply.header("x-modu-count", String(rows.length));
    return reply.send(rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : ""));
  });

  const historyPrune = (service: CommandService): any => (async (
    request: { body?: { before?: unknown }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const handle = firstApp() ?? ({ service } as never);
    if (!handle?.service) return reply.code(400).send({ ok: false, error: { code: "PROJECT_REQUIRED", message: "没有应用" } });
    const guard = await requireAdmin(request, handle);
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const before = typeof request.body?.before === "string" && request.body.before !== "" ? request.body.before : "";
    if (!before || !Number.isFinite(Date.parse(before))) return reply.code(422).send({ ok: false, error: { code: "HISTORY_BEFORE_INVALID", message: "before 必须是可解析时间" } });
    const deleted = await handle.service.store.pruneHistory(before);
    await handle.service.store.writeAudit({ runId: `history-prune-${Date.now()}`, command: "history.prune", actor: "admin", source: "api", at: new Date().toISOString(), status: "ok", inputSummary: `before=${before} deleted=${deleted}`, slotTimings: {}, calls: [] } as CommandAuditEntry);
    return reply.send({ ok: true, deleted, before });
  });

  // ---- 站内通知（P3 v1）----
  const notificationActor = resolveActorOrAnonymous;
  const notificationsGet = (service: CommandService): any => (async (
    request: { query: { unread?: string; limit?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "读取通知需要认证" } });
    const limit = Number.parseInt(request.query.limit ?? "50", 10);
    const [notifications, unread] = await Promise.all([
      service.store.listNotifications(actor, { unreadOnly: request.query.unread === "1" || request.query.unread === "true", limit: Number.isFinite(limit) ? limit : 50 }),
      service.store.unreadNotificationCount(actor),
    ]);
    return reply.send({ ok: true, notifications, unread });
  });
  /** 站内信发送（页面 notify(to) 的服务端入口）：需 modu.notification.send，目标 actor 必须显式 */
  const notificationSend = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { to?: unknown; title?: unknown; kind?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "发送站内信需要认证" } });
    if (!(await service.authorizer.allow("modu.notification.send", actor))) {
      return reply.code(403).send({ ok: false, error: { code: "PERMISSION_DENIED", message: "缺少权限码：modu.notification.send" } });
    }
    const to = typeof request.body?.to === "string" ? request.body.to.trim() : "";
    const title = typeof request.body?.title === "string" ? request.body.title.trim() : "";
    if (!to || !title) return reply.code(422).send({ ok: false, error: { code: "NOTIFY_INVALID", message: "to/title 不能为空" } });
    const kind = typeof request.body?.kind === "string" && request.body.kind.trim() !== "" ? request.body.kind.trim() : "page";
    const created = await service.notify({ actor: to, title, kind });
    return reply.send({ ok: true, id: created.id, skipped: created.skipped === true });
  });

  const notificationRead = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "标记已读需要认证" } });
    await service.store.markNotificationRead(actor, request.params.id);
    return reply.send({ ok: true, unread: await service.store.unreadNotificationCount(actor) });
  });
  const notificationReadAll = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "标记已读需要认证" } });
    await service.store.markAllNotificationsRead(actor);
    return reply.send({ ok: true, unread: 0 });
  });

  const notificationPrefsGet = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "读取通知偏好需要认证" } });
    return reply.send({ ok: true, prefs: await service.store.notificationPrefs(actor) });
  });
  const notificationPrefsPut = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { kind?: unknown; enabled?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await notificationActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "写入通知偏好需要认证" } });
    const kind = typeof request.body?.kind === "string" ? request.body.kind.trim() : "";
    if (!kind) return reply.code(422).send({ ok: false, error: { code: "PREF_KIND_REQUIRED", message: "kind 不能为空" } });
    if (typeof request.body?.enabled !== "boolean") return reply.code(422).send({ ok: false, error: { code: "PREF_ENABLED_REQUIRED", message: "enabled 必须是布尔值" } });
    await service.store.setNotificationPref(actor, kind, request.body.enabled);
    return reply.send({ ok: true, prefs: await service.store.notificationPrefs(actor) });
  });

  // ---- 手动自动化（P3 v1）----
  const automationRun = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { input?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    // auth:none 匿名回退走唯一 seam（此前这里内联一份，连 helper 都没建）
    const effective = await resolveActorOrAnonymous(request, service);
    if (!effective) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "执行自动化需要认证" } });
    const result = await service.runAutomation(request.params.id, request.body?.input ?? {}, effective);
    if (!result.ok) return reply.code(result.error?.code === "AUTOMATION_NOT_FOUND" ? 404 : 403).send(result);
    return reply.send(result);
  });

  // ---- 个人界面偏好（保存视图 v1）----
  const prefActor = resolveActorOrAnonymous;
  const prefKeyOf = (raw: string | undefined): string | undefined => {
    const key = String(raw ?? "");
    return /^[a-zA-Z0-9_.:-]{1,200}$/.test(key) ? key : undefined;
  };
  const prefGet = (service: CommandService): any => (async (
    request: { params: { key?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await prefActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "读取偏好需要认证" } });
    const key = prefKeyOf(request.params.key);
    if (!key) return reply.code(400).send({ ok: false, error: { code: "PREF_KEY", message: "偏好 key 只允许字母/数字/_.:-，长度 1..200" } });
    const value = await service.store.loadPref(actor, key);
    return reply.send({ ok: true, value: value ?? null });
  });
  const prefPut = (service: CommandService): any => (async (
    request: { params: { key?: string }; headers: Record<string, unknown>; body?: { value?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await prefActor(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "保存偏好需要认证" } });
    const key = prefKeyOf(request.params.key);
    if (!key) return reply.code(400).send({ ok: false, error: { code: "PREF_KEY", message: "偏好 key 只允许字母/数字/_.:-，长度 1..200" } });
    const value = request.body?.value;
    if (JSON.stringify(value ?? null).length > 32 * 1024) {
      return reply.code(413).send({ ok: false, error: { code: "PREF_TOO_LARGE", message: "偏好内容超过 32KB" } });
    }
    await service.store.savePref(actor, key, value ?? null);
    return reply.send({ ok: true });
  });

  // ---- 命令执行（四来源唯一控制器）----
  const cmdPost = (service: CommandService): any => (async (
    request: { params: { command: string }; headers: Record<string, unknown>; body?: { input?: Record<string, unknown>; actor?: string; source?: string; params?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    // 服务身份（应用间命令调用）：令牌命中 .modu/apps.json 的 inbound 声明才算数，且命令必须在 allowCommands 里。
    const peer = matchServicePeer(request, service);
    if (peer) {
      const command = request.params.command;
      if (!peer.allowCommands.includes("*") && !peer.allowCommands.includes(command)) {
        return reply.code(403).send({ ok: false, error: { code: "SERVICE_FORBIDDEN", message: `服务身份 ${peer.peer} 未授权命令 ${command}` } });
      }
      const trace = typeof request.headers["x-modu-trace"] === "string" ? request.headers["x-modu-trace"] : "";
      console.info(`[modu-server] service call peer=${peer.peer} command=${command} trace=${trace || "-"}`);
      const replyHeader = (reply as unknown as { header?: (key: string, value: string) => void }).header;
      if (trace && replyHeader) replyHeader.call(reply, "x-modu-trace", trace);
    }
    const actor = peer ? `service:${peer.peer}` : await resolveActor(request, service);
    if (!peer && actor === undefined && !authDisabled()) {
      /*
       * 命令通道认证门（AGENTS.md 铁律 2 v2.11 ④）：password/org 档位未认证先 401——
       * 命令是「唯一写控制器」，匿名请求在进入执行器之前就该被挡下。
       * auth:none 档位放行（匿名主体方案：workbench 本来就全放行）。
       */
      const dir = projectDirOf(service);
      if (!dir || readProjectAuthTier(path.join(dir, ".modu")) !== "none") {
        return reply.code(401).send({
          ok: false,
          error: { code: "UNAUTHENTICATED", message: "命令通道需要认证：登录后携带 token 重试" },
        });
      }
    }
    const body = request.body ?? {};
    const source = (["ui", "import", "api", "timer"] as const).includes(body.source as never)
      ? (body.source as "ui" | "import" | "api" | "timer")
      : "api";
    /*
     * 规则 params 表值优先（AGENTS 铁律 2 v2.12①，approval G9）：参数表（site→org→global）
     * 解析值**覆盖**请求体同名 params——不再允许 `body.params ?? resolve` 的整体替换
     * （实证：自报阈值 999999 可让闸门失效）。body.params 只允许填表里没有的键。
     */
    const params = {
      ...((body.params ?? {}) as Record<string, unknown>),
      ...(await service.resolveParams(actor ?? "")).values,
    };
    // traceId：调用方给了就沿用（跨应用调用链），没给则由执行器生成——审计必须能按它串联
    const traceId = typeof request.headers["x-modu-trace"] === "string" ? request.headers["x-modu-trace"] : undefined;
    counters.commands += 1;
    const result = await service.invoke(request.params.command, body.input ?? {}, { actor, source, params, traceId });
    if (!result.ok) counters.commandsFailed += 1;
    /*
     * 授权类拒绝走 403（AGENTS.md 铁律 2 v2.11 ④：403 COMMAND_PERMISSION_REQUIRED），
     * 其余业务拒绝保持 422（校验不通过、CAS 冲突、插槽报错都是「请求内容有问题」而不是「你不许」）。
     * 折叠成一个状态码等于让客户端只能靠读错误文本判断该找管理员还是该改表单。
     */
    const code = (result as { error?: { code?: string } }).error?.code;
    const status = result.ok ? 200 : code === "PERMISSION_DENIED" || code === "COMMAND_PERMISSION_REQUIRED" ? 403 : 422;
    return reply.code(status).send(result);
});

  const replayPost = (service: CommandService): any => (async (
    request: { params: { command: string }; body?: { input?: Record<string, unknown>; params?: Record<string, unknown> }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ error: "未认证" });
    const body = request.body ?? {};
    const result = await service.invoke(request.params.command, body.input ?? {}, {
      actor,
      source: "api",
      // 与 cmdPost 同口径：表值优先（铁律 2 v2.12①），dry-run 也不吃请求体阈值
      params: {
        ...((body.params ?? {}) as Record<string, unknown>),
        ...(await service.resolveParams(actor)).values,
      },
      dryRun: true,
    });
    return reply.code(result.ok ? 200 : 422).send(result);
});

  const importPost = (service: CommandService): any => (async (
    request: { params: { command: string }; body?: unknown; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ error: "未认证" });
    const contentType = String(request.headers["content-type"] ?? "");
    try {
      const summary = await service.importRows(request.params.command, actor, contentType, request.body);
      return reply.send(summary);
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : String(error) });
    }
});

  const scheduleRun = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: unknown },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ error: "未认证" });
    if (!(await service.authorizer.allow("modu.schedule.run", actor))) {
      return reply.code(403).send({ error: "缺少权限码：modu.schedule.run" });
    }
    const ok = await service.runSchedule(request.params.id);
    return ok ? reply.send({ ok: true }) : reply.code(404).send({ error: `调度不存在：${request.params.id}` });
});

  /**
   * 删除参数（`DELETE /api/params/:scope/:key`）。
   *
   * 为什么需要：参数一旦写错/写测试值，没有删除入口就只能停服改库；而「改回默认值」
   * 与「删掉这一行、让它回到框架缺省」是两种不同语义（前者仍算显式配置）。
   * 权限与 PUT 相同（`modu.param.write`），并落审计。
   */
  const paramsDelete = (service: CommandService): any => (async (
    request: { params: { scope: string; key: string }; query: { scopeKey?: string }; headers: Record<string, unknown>; body?: unknown },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActor(request, service);
    if (!actor) return reply.code(401).send({ error: "未认证" });
    if (!(await service.authorizer.allow("modu.param.write", actor))) {
      return reply.code(403).send({ error: "缺少权限码：modu.param.write" });
    }
    try {
      const removed = await service.params.remove(request.params.scope, request.query.scopeKey ?? null, request.params.key);
      return reply.code(removed ? 200 : 404).send({ ok: removed, removed });
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  const hookPost = (service: CommandService): any => (async (
    request: { params: { hook: string }; headers: Record<string, unknown>; body?: { name?: unknown; payload?: unknown; createdAt?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const dir = projectDirOf(service);
    const { hooks } = loadHooks(dir);
    const hook = hooks.find((item) => item.id === request.params.hook);
    const models = loadProjectModels(dir);
    const tableIndex = models.length > 0 ? buildTableIndex(models) : new Map<string, { schema: string; table: string; columns: Set<string> }>();
    const authz = typeof request.headers.authorization === "string" ? request.headers.authorization : "";
    const bearer = authz.startsWith("Bearer ") ? authz.slice(7).trim() : undefined;
    const trace = typeof request.headers["x-modu-trace"] === "string" ? (request.headers["x-modu-trace"] as string) : "";
    // HMAC 验签（M2①/L17）需要**原始请求体**（JSON parser 已 stash 到 request.rawBody）与请求头
    const rawBodyRaw: unknown = (request as { rawBody?: unknown }).rawBody;
    const rawBody = typeof rawBodyRaw === "string" ? rawBodyRaw : undefined;
    let outcome: HookOutcome;
    if (!hook) {
      // 未知 hook：认证之前就 404（不暴露存在性之外的信息）
      outcome = await handleHookInbound(undefined, bearer, request.body, { envResolver: (ref) => process.env[ref], headers: request.headers, rawBody });
    } else if ("command" in hook) {
      // integration → slot：payload 进命令 input，插槽负责校验/决策/写库（与 automation 同一执行器）
      outcome = await handleHookInbound(hook, bearer, request.body, {
        envResolver: (ref) => process.env[ref],
        headers: request.headers,
        rawBody,
        invokeCommand: async (command, input, actor) =>
          service.invoke(command, input, { actor, source: "api", ...(trace ? { traceId: trace } : {}) }),
      });
    } else if (!service.projectDb || !tableIndex.get(hook.into)) {
      // 没有项目库 / 落点不是已声明真表 → HOOK_TARGET_MISSING（fail closed，绝不写任意表）
      outcome = await handleHookInbound(hook, bearer, request.body, {
        declaredTables: new Set(tableIndex.keys()),
        envResolver: (ref) => process.env[ref],
        headers: request.headers,
        rawBody,
      });
    } else {
      const projectSql = asSqlDatabase(service.projectDb as never);
      const meta = tableIndex.get(hook.into)!;
      try {
        // 行操作（insert/find/update 的参数化 SQL + 列白名单）收进 hooks.projectHookRowOps——
        // 装配层不再内联 modu_app 表的 SQL（此前那三段是「hook 落库」实现漏进 HTTP 适配层）
        outcome = await handleHookInbound(hook, bearer, request.body, {
          declaredTables: new Set(tableIndex.keys()),
          envResolver: (ref) => process.env[ref],
          headers: request.headers,
          rawBody,
          ...projectHookRowOps(projectSql, meta),
        });
      } catch (error) {
        outcome = {
          status: 500,
          body: { ok: false, error: { code: "HOOK_WRITE_FAILED", message: error instanceof Error ? error.message : String(error) } },
          auditStatus: "failed",
        };
      }
    }
    if (outcome.status === 200 && hook) {
      const duplicate = Boolean((outcome.body as { duplicate?: unknown } | undefined)?.duplicate);
      if (!duplicate) {
        await service.runWebhookAutomations(hook.id, request.body ?? {}).catch((error: unknown) => {
          console.warn(`[modu-server] webhook automation 执行失败（hook 已落库）：${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    // 审计：每次调用（含 401/404/写失败）都落——「谁在什么时候推过什么、被拒了几次」是联邦对账证据。
    // 引擎信封的 x-workflow-delivery（投递 id）一并入审计：对账键（workflow-binding.md §10.1-B）。
    const delivery = typeof request.headers["x-workflow-delivery"] === "string" ? (request.headers["x-workflow-delivery"] as string) : "";
    const bodyKeys = request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? Object.keys((request.body.payload ?? {}) as Record<string, unknown>)
      : [];
    await service.store.writeAudit({
      runId: `hook-${globalThis.crypto.randomUUID()}`,
      traceId: trace || undefined,
      command: `hook.${request.params.hook}`,
      actor: `hook:${request.params.hook}`,
      source: "api",
      at: new Date().toISOString(),
      status: outcome.auditStatus ?? "failed",
      inputSummary: `event=${String(request.body?.name ?? "-")} target=${hook && "command" in hook ? `command:${hook.command}` : "table"} delivery=${delivery || "-"} runId=${outcome.body.runId ?? "-"} payloadKeys=[${bodyKeys.join(",")}]`,
      slotTimings: {},
      calls: [],
    } as CommandAuditEntry);
    return reply.code(outcome.status).send(outcome.body);
  });

  /*
   * 分析执行器（B3 / analytics.md §4）：只读指标面。
   * - GET  metrics：只列当前 actor 有权限的指标 + 对应图表引用（未授权不可见，不泄露存在性）；
   * - POST query：权限/数据范围/聚合下推全在 service.runMetricQuery（单一判定源），
   *   错误码按 AnalyticsError 映射：FORBIDDEN→403，其余→422（显式降级，绝不静默）。
   */
  /*
   * 原生工作流（N2 / workflow-native.md）：定义导入、发起、实例/待办、审批/驳回。
   * 授权：`modu.workflow.*`（define/read/start/decide）走平台同一 authorizer；数据落 rt 段。
   */
  const wfGuard = async (request: { headers: Record<string, unknown>; body?: unknown }, service: CommandService, permission: string): Promise<{ actor?: string; deny?: any }> => {
    const actor = await resolveActorOrAnonymous(request, service);
    if (!actor) return { deny: { status: 401, body: { ok: false, error: { code: "UNAUTHENTICATED", message: "工作流需要认证" } } } };
    if (!(await service.authorizer.allow(permission, actor))) {
      return { deny: { status: 403, body: { ok: false, error: { code: "FORBIDDEN", message: `缺少权限码：${permission}` } } } };
    }
    return { actor };
  };
  /** 设计器静态页（零依赖原生设计器；随 MODU_WORKFLOW_NATIVE 按需挂出）
   *  资源目录：MODU_DESIGNER_DIR（打包/桌面运行时指定）→ 仓库内 designer/。 */
  const DESIGNER_DIR = process.env.MODU_DESIGNER_DIR?.trim()
    ? path.resolve(process.env.MODU_DESIGNER_DIR.trim())
    : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "designer");
  const wfDesignerPage = (service: CommandService, name: "process-designer" | "form-designer"): any => (async (
    request: { headers: Record<string, unknown>; query?: Record<string, string> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; type: (value: string) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown; header: (name: string, value: string) => unknown },
  ) => {
    // 设计器外壳是纯静态 HTML（不含任何数据；所有数据接口仍各自 wfGuard 鉴权），允许匿名加载以便 iframe 嵌入。
    void service;
    void request;
    const file = path.join(DESIGNER_DIR, `${name}.html`);
    if (!existsSync(file)) return reply.code(404).send({ ok: false, error: { code: "WF_DESIGNER_MISSING", message: `设计器资源缺失：${name}（目录 ${DESIGNER_DIR}）` } });
    reply.header("content-type", "text/html; charset=utf-8");
    reply.header("cache-control", "no-cache");
    return reply.type("text/html").send(readFileSync(file, "utf8"));
  });

  const wfDesignerAsset = (service: CommandService): any => (async (
    request: { params: { asset: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; type: (value: string) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown; header: (name: string, value: string) => unknown },
  ) => {
    void service;
    const allowlist = new Set(["graph-ops.js", "condition-builder.js", "decision-table-ops.js"]);
    if (!allowlist.has(request.params.asset)) {
      return reply.code(404).send({ ok: false, error: { code: "WF_DESIGNER_ASSET_MISSING", message: `未知设计器资源：${request.params.asset}` } });
    }
    const file = path.join(DESIGNER_DIR, request.params.asset);
    if (!existsSync(file)) return reply.code(404).send({ ok: false, error: { code: "WF_DESIGNER_ASSET_MISSING", message: request.params.asset } });
    reply.header("cache-control", "public, max-age=60");
    return reply.type("application/javascript").send(readFileSync(file, "utf8"));
  });

  const wfDefinitionImport = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { definition?: unknown; status?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      const saved = await service.wfImportDefinition(request.body?.definition, request.body?.status as never);
      return reply.send({ ok: true, ...saved });
    } catch (error) {
      if (error instanceof WfNativeError) {
        return reply.code(422).send({
          ok: false,
          error: { code: error.code, message: error.message },
          ...(error.problems ? { problems: error.problems } : {}),
        });
      }
      throw error;
    }
  });
  const wfDefinitionGet = (service: CommandService): any => (async (
    request: { params: { key: string }; headers: Record<string, unknown>; query?: Record<string, string> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.read");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const definition = await service.wfGetDefinition(request.params.key, request.query?.version);
    if (!definition) return reply.code(404).send({ ok: false, error: { code: "WF_DEFINITION_MISSING", message: `定义不存在：${request.params.key}` } });
    return reply.send({ ok: true, definition });
  });
  const wfTemplatesList = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.read");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    return reply.send({ ok: true, templates: await service.wfListTemplates() });
  });
  const wfTemplateDelete = (service: CommandService): any => (async (
    request: { params: { key: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      return reply.send({ ok: true, ...(await service.wfDeleteTemplate(request.params.key)) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfTemplateSave = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { definition?: unknown; overwrite?: boolean } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    if (!request.body || request.body.definition === undefined) {
      return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "definition 必填" } });
    }
    try {
      return reply.send({ ok: true, ...(await service.wfSaveTemplate(request.body.definition, { overwrite: request.body.overwrite === true })) });
    } catch (error) {
      if (error instanceof WfNativeError) {
        return reply.code(422).send({
          ok: false,
          error: { code: error.code, message: error.message },
          ...(error.problems ? { problems: error.problems } : {}),
        });
      }
      throw error;
    }
  });
  const wfEngineImport = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { definition?: unknown; form?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    if (!request.body || request.body.definition === undefined) {
      return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "definition 必填" } });
    }
    const result = await service.wfImportEngineDefinition(request.body.definition, request.body.form);
    if (result.problems.length > 0) {
      return reply.code(422).send({ ok: false, ...result });
    }
    return reply.send({ ok: true, ...result });
  });
  const wfDefinitionValidate = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { definition?: unknown } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    if (!request.body || request.body.definition === undefined) {
      return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "definition 必填" } });
    }
    const result = await service.wfValidateDefinition(request.body.definition);
    return reply.code(result.ok ? 200 : 422).send({ ok: result.ok, problems: result.problems });
  });
  const wfDefinitionsList = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; query?: Record<string, string> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.read");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const query = request.query ?? {};
    const limit = query.limit ? Number(query.limit) : undefined;
    const offset = query.offset ? Number(query.offset) : undefined;
    return reply.send({
      ok: true,
      definitions: await service.wfListDefinitions({
        ...(query.key ? { key: query.key } : {}),
        ...(query.q ? { q: query.q } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(limit && Number.isFinite(limit) ? { limit } : {}),
        ...(offset && Number.isFinite(offset) ? { offset } : {}),
      }),
    });
  });
  const wfDefinitionLifecycle = (service: CommandService): any => (async (
    request: { params: { key: string; version: string; action: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const map: Record<string, "published" | "deprecated" | "archived"> = { publish: "published", deprecate: "deprecated", archive: "archived" };
    const next = map[request.params.action];
    if (!next) return reply.code(422).send({ ok: false, error: { code: "WF_STATUS_INVALID", message: `未知动作：${request.params.action}（publish/deprecate/archive）` } });
    try {
      const result = await service.wfSetDefinitionStatus(request.params.key, request.params.version, next);
      return reply.send({ ok: true, key: request.params.key, version: request.params.version, ...result });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfMigrate = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { version?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    if (!request.body?.version) return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "version 必填" } });
    try {
      return reply.send({ ok: true, ...(await service.wfMigrate(request.params.id, request.body.version)) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfSignatory = (service: CommandService, action: "add" | "remove"): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { userId?: string; taskId?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.decide");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      if (action === "add") {
        if (!request.body?.userId) return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "userId 必填" } });
        return reply.send({ ok: true, ...(await service.wfAddSignatory(guard.actor!, { instanceId: request.params.id, userId: request.body.userId })) });
      }
      if (!request.body?.taskId) return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "taskId 必填" } });
      return reply.send({ ok: true, ...(await service.wfRemoveSignatory(guard.actor!, { instanceId: request.params.id, taskId: request.body.taskId })) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfTimersRun = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const result = await service.wfRunTimers("system:timer");
    return reply.send({ ok: true, ...result });
  });
  const wfComment = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { text?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.decide");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const text = request.body?.text;
    if (typeof text !== "string" || text.trim() === "") return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "text 必填" } });
    try {
      return reply.send({ ok: true, ...(await service.wfComment(guard.actor!, { instanceId: request.params.id, text })) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfTerminate = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { reason?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      return reply.send({ ok: true, ...(await service.wfTerminate(guard.actor!, { instanceId: request.params.id, reason: request.body?.reason })) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfTasksList = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; query?: Record<string, string> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.read");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const query = request.query ?? {};
    const limit = query.limit ? Number(query.limit) : undefined;
    const offset = query.offset ? Number(query.offset) : undefined;
    return reply.send({
      ok: true,
      tasks: await service.wfTasks({
        assignee: query.assignee ?? guard.actor!,
        ...(query.status ? { status: query.status } : {}),
        ...(query.definitionKey ? { definitionKey: query.definitionKey } : {}),
        ...(limit && Number.isFinite(limit) ? { limit } : {}),
        ...(offset && Number.isFinite(offset) ? { offset } : {}),
      }),
    });
  });
  const wfList = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; query?: Record<string, string> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.read");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const query = request.query ?? {};
    const limit = query.limit ? Number(query.limit) : undefined;
    return reply.send({
      ok: true,
      instances: await service.wfList({ businessKey: query.businessKey, status: query.status, definitionKey: query.definitionKey, ...(limit && Number.isFinite(limit) ? { limit } : {}) }),
    });
  });
  const wfUrge = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.decide");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      return reply.send({ ok: true, ...(await service.wfUrge(guard.actor!, request.params.id)) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfTerminateBulk = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { ids?: string[]; reason?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      const results = await service.wfTerminateBulk(guard.actor!, request.body?.ids as string[], request.body?.reason);
      return reply.send({ ok: true, results });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfRequeueDeadLetter = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      return reply.send({ ok: true, ...(await service.wfRequeueDeadLetter(guard.actor!, request.params.id)) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfTrigger = (service: CommandService): any => (async (
    request: { params: { key: string }; headers: Record<string, unknown>; body?: { triggerId?: string; businessKey?: string; data?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.start");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    if (!request.body?.businessKey) return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "businessKey 必填" } });
    try {
      return reply.send({ ok: true, ...(await service.wfTriggerWebhook(guard.actor!, {
        definitionKey: request.params.key,
        ...(request.body.triggerId ? { triggerId: request.body.triggerId } : {}),
        businessKey: request.body.businessKey,
        data: request.body.data ?? {},
      })) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfScheduleRun = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    return reply.send({ ok: true, ...(await service.wfRunScheduleTriggers()) });
  });
  const wfDraft = (service: CommandService, action: "create" | "submit" | "delete"): any => (async (
    request: { params: { id?: string }; headers: Record<string, unknown>; body?: { definitionKey?: string; version?: string; businessKey?: string; data?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.start");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      if (action === "create") {
        if (!request.body?.definitionKey || !request.body?.businessKey) {
          return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "definitionKey/businessKey 必填" } });
        }
        return reply.send({ ok: true, ...(await service.wfCreateDraft(guard.actor!, {
          definitionKey: request.body.definitionKey,
          ...(request.body.version ? { version: request.body.version } : {}),
          businessKey: request.body.businessKey,
          data: request.body.data ?? {},
        })) });
      }
      const id = request.params.id!;
      return reply.send({ ok: true, ...(action === "submit" ? await service.wfSubmitDraft(guard.actor!, id) : await service.wfDeleteDraft(guard.actor!, id)) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfClaim = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { taskId?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.decide");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    if (!request.body?.taskId) return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "taskId 必填" } });
    try {
      return reply.send({ ok: true, ...(await service.wfClaim(guard.actor!, { instanceId: request.params.id, taskId: request.body.taskId })) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfLifecycle = (service: CommandService, action: "suspend" | "resume" | "withdraw"): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { reason?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.decide");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      const input = { instanceId: request.params.id, reason: request.body?.reason };
      const result = action === "suspend"
        ? await service.wfSuspend(guard.actor!, input)
        : action === "resume"
          ? await service.wfResume(guard.actor!, { instanceId: input.instanceId })
          : await service.wfWithdraw(guard.actor!, input);
      return reply.send({ ok: true, ...result });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfArchive = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { before?: string; limit?: number } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.define");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      return reply.send({ ok: true, ...(await service.wfArchive({ before: request.body?.before, limit: request.body?.limit })) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfMessage = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { message?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.decide");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      return reply.send({ ok: true, ...(await service.wfMessage(guard.actor!, { instanceId: request.params.id, message: request.body?.message })) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfStart = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown>; body?: { definitionKey?: string; version?: string; businessKey?: string; data?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.start");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const body = request.body ?? {};
    if (!body.definitionKey || !body.businessKey) {
      return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "definitionKey 与 businessKey 必填" } });
    }
    try {
      const started = await service.wfStart(guard.actor!, { definitionKey: body.definitionKey, version: body.version, businessKey: body.businessKey, data: body.data });
      return reply.send({ ok: true, ...started });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfInstanceGet = (service: CommandService): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.read");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    try {
      return reply.send({ ok: true, ...(await service.wfInstance(request.params.id, guard.actor)) });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(404).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const wfDecide = (service: CommandService, action: "approve" | "reject"): any => (async (
    request: { params: { id: string }; headers: Record<string, unknown>; body?: { taskId?: string; comment?: string; target?: string; dataPatch?: Record<string, unknown> } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const guard = await wfGuard(request, service, "modu.workflow.decide");
    if (guard.deny) return reply.code(guard.deny.status).send(guard.deny.body);
    const taskId = request.body?.taskId;
    if (!taskId) return reply.code(422).send({ ok: false, error: { code: "WF_INPUT_INVALID", message: "taskId 必填" } });
    try {
      const result = await service.wfDecide(guard.actor!, action, {
        instanceId: request.params.id,
        taskId,
        comment: request.body?.comment,
        ...(request.body?.target ? { target: request.body.target } : {}),
        ...(request.body?.dataPatch && typeof request.body.dataPatch === "object" ? { dataPatch: request.body.dataPatch } : {}),
      });
      return reply.send({ ok: true, ...result });
    } catch (error) {
      if (error instanceof WfNativeError) return reply.code(422).send({ ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  });

  const analyticsMetrics = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActorOrAnonymous(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "指标清单需要认证" } });
    const visible: Array<Record<string, unknown>> = [];
    for (const metric of service.metrics) {
      if (await service.authorizer.allow(metric.permission, actor)) {
        visible.push({
          id: metric.id,
          title: metric.title,
          dimensions: metric.dimensions ?? [],
          table: metric.table,
          measure: metric.measure,
          ...(metric.hierarchies ? { hierarchies: metric.hierarchies } : {}),
          filter: metric.filter ?? {},
          filterable: metric.filterable ?? [],
          ...(metric.timeField ? { timeField: metric.timeField } : {}),
          permission: metric.permission,
          charts: service.charts.filter((chart) => chart.metric === metric.id).map((chart) => chart.id),
        });
      }
    }
    return reply.send({ ok: true, metrics: visible, charts: service.charts.filter((chart) => visible.some((metric) => metric.id === chart.metric)) });
  });
  /**
   * 当前 actor 可读的资源清单（只回模型元数据，不含行数据）。
   * 给 RAG/工具面做权限过滤用：schema 摘要命中后按这里的 resource 白名单裁剪。
   */
  const dataResources = (service: CommandService): any => (async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActorOrAnonymous(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "资源清单需要认证" } });
    const resources: Array<Record<string, unknown>> = [];
    for (const model of loadProjectModels(service.projectDir)) {
      const resource = `modu_app.${model.table}`;
      const permission = resourcePermission(resource, "read");
      if (!(await service.authorizer.allow(permission, actor))) continue;
      if (!service.authorizer.resourceAllowed(resource, actor)) continue;
      resources.push({ resource, table: model.table, title: model.title });
    }
    return reply.send({ ok: true, resources });
  });
  const analyticsQuery = (service: CommandService): any => (async (
    request: {
      headers: Record<string, unknown>;
      body?: { metric?: unknown; dimensions?: unknown; filter?: unknown; granularity?: unknown; order?: unknown; limit?: unknown };
    },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const actor = await resolveActorOrAnonymous(request, service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "指标查询需要认证" } });
    const body = request.body ?? {};
    try {
      const result = await service.runMetricQuery(actor, {
        metric: typeof body.metric === "string" ? body.metric : "",
        ...(Array.isArray(body.dimensions) ? { dimensions: body.dimensions.filter((item): item is string => typeof item === "string") } : {}),
        ...(body.filter && typeof body.filter === "object" && !Array.isArray(body.filter)
          ? { filter: Object.fromEntries(Object.entries(body.filter as Record<string, unknown>).filter(([, value]) => typeof value === "string").map(([key, value]) => [key, value as string])) }
          : {}),
        ...(typeof body.granularity === "string" ? { granularity: body.granularity } : {}),
        ...(typeof body.order === "string" ? { order: body.order } : {}),
        ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      });
      return reply.send({ ok: true, ...result });
    } catch (error) {
      if (error instanceof AnalyticsError) {
        return reply.code(error.code === "ANALYTICS_FORBIDDEN" ? 403 : 422).send({ ok: false, error: { code: error.code, message: error.message } });
      }
      throw error;
    }
  });

  return {
    dataRead, dataWrite, paramsGet, paramsPut, paramsDelete,
    approvalDefinitions, approvalsGet, approvalSubmit, approvalDecide,
    approvalDelegationsGet, approvalDelegationsPost, approvalDelegationsDelete,
    approvalAddSign, approvalTransfer, approvalWithdraw,
    printTemplatesGet, printPreview, printRender,
    historyGet, historyExport, historyPrune,
    notificationsGet, notificationSend, notificationRead, notificationReadAll,
    notificationPrefsGet, notificationPrefsPut,
    analyticsMetrics, analyticsQuery, dataResources,
    wfDefinitionLifecycle, wfMigrate,
    wfTasksList, wfMessage, wfTimersRun, wfComment, wfTerminate, wfList, wfUrge, wfTerminateBulk, wfArchive,
    wfClaim,
    wfTrigger, wfScheduleRun, wfRequeueDeadLetter,
    wfDraftCreate: (s: CommandService) => wfDraft(s, "create"),
    wfDraftSubmit: (s: CommandService) => wfDraft(s, "submit"),
    wfDraftDelete: (s: CommandService) => wfDraft(s, "delete"),
    wfSuspend: (s: CommandService) => wfLifecycle(s, "suspend"),
    wfResume: (s: CommandService) => wfLifecycle(s, "resume"),
    wfWithdraw: (s: CommandService) => wfLifecycle(s, "withdraw"),
    wfAddSignatory: (s: CommandService) => wfSignatory(s, "add"),
    wfRemoveSignatory: (s: CommandService) => wfSignatory(s, "remove"),
    wfDesignerAsset, wfDefinitionsList, wfDefinitionValidate, wfEngineImport, wfTemplatesList, wfTemplateSave, wfTemplateDelete,
    wfDesignerProcess: (s: CommandService) => wfDesignerPage(s, "process-designer"),
    wfDesignerForm: (s: CommandService) => wfDesignerPage(s, "form-designer"),
    wfDefinitionImport, wfDefinitionGet, wfStart, wfInstanceGet,
    wfApprove: (s: CommandService) => wfDecide(s, "approve"),
    wfReject: (s: CommandService) => wfDecide(s, "reject"),
    automationRun, prefGet, prefPut, cmdPost, hookPost, replayPost, importPost, scheduleRun,
  };
}
