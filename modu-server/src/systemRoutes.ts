/**
 * 系统管理面路由（R2-A）：IAM 读写端点 + skeleton/menus/dicts/credential/audit 端点。
 *
 * 版次 seam（docs/requirements/editions.md §3.2）：本文件是**企业实现**——社区版构建经
 * `enterpriseSurface.stub` 整体替换（build.mjs 的 edition-seam resolve plugin），
 * 物理不进社区产物；社区版的管理走 CLI（`modu admin iam`）+ 手改 `.modu/` 文件。
 *
 * 注意：IAM 的 **CLI 写通道**（iamWrite.ts / admin.ts）不在这个 seam 里——拍板 ② 保留社区版
 * （否则社区版只能无校验手改 iam.json）。本文件只是**管理面 HTTP 端点**（拍板 ① 全切）。
 *
 * 代码从 main.ts 原样搬入（2026-11-18，L145）：装配责任不变——找应用（iamTarget）、
 * 解身份（resolveActor）、授权判定（handler 内），三个装配依赖经 SystemRouteDeps 注入。
 */
import type { AppHandle } from "./apps.ts";
import type { CommandService } from "./logicService.ts";
import { handleIamGetAsync, handleIamPutAsync } from "./systemApi.ts";
import {
  handleCredentialPut,
  handleDictDelete,
  handleDictItemDelete,
  handleDictItemSave,
  handleDictSave,
  handleMenuPatch,
  handleMenuSync,
  handleSkeletonGet,
  type SkeletonContext,
} from "./systemSkeleton.ts";
import { handleAuditGet, type SkeletonAuditRow } from "./systemAudit.ts";
import type { SystemDatabase } from "@modu/core/system/database.ts";

/** main.ts 里 fastify 实例的窄接口：seam 不引 fastify 类型（注册处已用 `as never` 对拍过） */
interface SystemRouteApp {
  get(path: string, handler: unknown): unknown;
  put(path: string, handler: unknown): unknown;
  post(path: string, handler: unknown): unknown;
  patch(path: string, handler: unknown): unknown;
  delete(path: string, handler: unknown): unknown;
}

export interface SystemRouteDeps {
  app: SystemRouteApp;
  /** main.ts 的应用定位（多应用显式 appId / 单应用现取 soleHandle——热重载纪律在原处） */
  iamTarget: (appId?: string) => { handle?: AppHandle; error?: { status: number; body: unknown } };
  resolveActor: (
    request: { headers: Record<string, unknown>; body?: unknown },
    service: CommandService,
  ) => Promise<string | undefined>;
}

export function registerSystemRoutes(deps: SystemRouteDeps): void {
  const { app, iamTarget, resolveActor } = deps;

  /*
   * ---- 系统管理（R2-A）：IAM 读写 ----
   *
   * 授权判定与写入全在 `systemApi.ts`（纯函数），这里只做三件事：找应用、解身份、搬状态码。
   * 为什么值得拆开：这套判定的负例（非超管改授权、文件坏了还硬写、首次引导抢占）
   * 必须能在不起真服务的环境里逐条断言，绑定到 Fastify 就做不到了。
   *
   * 多应用时不提供 `/api/system/iam` 短路径：IAM 是**每个应用一份**，
   * 省略 appId 等于让调用方赌「改的是哪一个」，那正是最不该赌的地方。
   */
  const iamGetRoute = async (
    request: { headers: Record<string, unknown>; body?: unknown; params?: { appId?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    // 存储端口由应用决定（file / db）；异步入口在 file 模式与同步实现逐条同语义
    const out = await handleIamGetAsync({
      projectDir: target.handle.entry.dir,
      actor,
      storage: target.handle.service.iamStorage(),
    });
    return reply.code(out.status).send(out.body);
  };

  const iamPutRoute = async (
    request: { headers: Record<string, unknown>; body?: unknown; params?: { appId?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    const out = await handleIamPutAsync(
      { projectDir: target.handle.entry.dir, actor, storage: target.handle.service.iamStorage() },
      request.body,
    );
    return reply.code(out.status).send(out.body);
  };

  app.get("/api/system/iam", iamGetRoute as never);
  app.put("/api/system/iam", iamPutRoute as never);
  app.get("/api/app/:appId/system/iam", iamGetRoute as never);
  app.put("/api/app/:appId/system/iam", iamPutRoute as never);

  /*
   * ---- 系统管理（R2-A A3/A4）：菜单 / 字典 / 口令 / 审计 ----
   *
   * 与 IAM 端点同一套装配：找应用 → 解身份 → 交给纯函数 handler。
   * 授权判定在 handler 里（超管 或 `modu.system.*` 权限码），因为那段逻辑的负例
   * 必须能在不起真服务的环境里断言。
   *
   * 骨架库（`modu_sys_*`）在**服务端库**上：`service.db` 就是那个连接。
   * 以前它在浏览器 IndexedDB 里，两个标签页就是两个写者。
   */
  const skeletonContext = (handle: AppHandle, actor?: string): SkeletonContext => ({
    db: handle.service.db as unknown as SystemDatabase,
    projectDir: handle.entry.dir,
    actor,
    allow: (permission, who) => handle.service.authorizer.allow(permission, who),
    isSuperAdmin: (actor) => handle.service.isSuperAdmin(actor),
    setPassword: (userId, password, options) => handle.service.credentials.setPassword(userId, password, options),
    // 授权快照来自统一加载器（db 模式即库里的当前版本，不读运行期没用的 iam.json）
    iam: handle.service.iam.current().extended ?? null,
  });

  interface SkeletonRequest {
    headers: Record<string, unknown>;
    body?: unknown;
    params?: Record<string, string>;
    query?: Record<string, string>;
  }

  /** reply 的窄结构（与 main.ts 装配处对拍过的最小面）；路由回调显式标注用 */
  type SkeletonReply = { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown };

  const withSkeletonApp = async (
    request: SkeletonRequest,
    reply: SkeletonReply,
    run: (ctx: SkeletonContext, request: SkeletonRequest, handle: AppHandle) => Promise<{ status: number; body: unknown }>,
  ): Promise<unknown> => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    const out = await run(skeletonContext(target.handle, actor), request, target.handle);
    return reply.code(out.status).send(out.body);
  };

  /**
   * 审计合并视图的装配：把「读三处记录」交给 `handleAuditGet`，授权判定留在这里。
   *
   * 授权为什么在这里：`modu.system.audit.read` 的判定要问 casbin，而 casbin 的
   * 策略来自 iam.json——两样都是本文件的装配责任。handler 只接一个布尔值，
   * 于是「403 的时候不该去读那三张表」这件事在 handler 里就是一行 if。
   */
  const auditReply = async (
    ctx: SkeletonContext,
    req: { query?: Record<string, string> },
    handle: AppHandle,
  ) => {
    const allowed =
      ctx.isSuperAdmin?.(ctx.actor ?? "") === true ||
      (await handle.service.authorizer.allow("modu.system.audit.read", ctx.actor).catch(() => false));
    return handleAuditGet(
      {
        projectDir: ctx.projectDir,
        actor: ctx.actor,
        allowed,
        loadSkeleton: async (limit) =>
          (
            await (handle.service.db as unknown as {
              query: (sql: string, params?: unknown[]) => Promise<{ rows: SkeletonAuditRow[] }>;
            }).query("select * from modu_sys_audit order by created_at desc limit $1", [limit])
          ).rows,
        loadCommand: async (limit) => (await handle.service.store.queryAudit({ limit })).entries,
      },
      (req.query ?? {}) as Record<string, string | undefined>,
    );
  };

  app.get("/api/system/skeleton", (request: SkeletonRequest, reply: SkeletonReply) =>
    withSkeletonApp(request as never, reply as never, (ctx) => handleSkeletonGet(ctx)) as never,
  );
  app.get("/api/app/:appId/system/skeleton", (request: SkeletonRequest, reply: SkeletonReply) =>
    withSkeletonApp(request as never, reply as never, (ctx) => handleSkeletonGet(ctx)) as never,
  );

  app.patch("/api/system/menus/:id", (request: SkeletonRequest, reply: SkeletonReply) =>
    withSkeletonApp(request as never, reply as never, (ctx, req) =>
      handleMenuPatch(ctx, String((req.params as Record<string, string>).id), (req.body ?? {}) as never),
    ) as never,
  );
  app.patch("/api/app/:appId/system/menus/:id", (request: SkeletonRequest, reply: SkeletonReply) =>
    withSkeletonApp(request as never, reply as never, (ctx, req) =>
      handleMenuPatch(ctx, String((req.params as Record<string, string>).id), (req.body ?? {}) as never),
    ) as never,
  );

  const menuSyncRoute = (request: never, reply: never) =>
    withSkeletonApp(request, reply as never, (ctx) => handleMenuSync(ctx));
  app.post("/api/system/menus/sync", menuSyncRoute as never);
  app.post("/api/app/:appId/system/menus/sync", menuSyncRoute as never);

  const dictCreateRoute = (request: never, reply: never) =>
    withSkeletonApp(request, reply as never, (ctx, req) => handleDictSave(ctx, (req.body ?? {}) as never));
  const dictUpdateRoute = (request: never, reply: never) =>
    withSkeletonApp(request, reply as never, (ctx, req) =>
      handleDictSave(ctx, (req.body ?? {}) as never, String((req.params as Record<string, string>).code)),
    );
  const dictDeleteRoute = (request: never, reply: never) =>
    withSkeletonApp(request, reply as never, (ctx, req) =>
      handleDictDelete(ctx, String((req.params as Record<string, string>).code)),
    );
  for (const prefix of ["/api/system", "/api/app/:appId/system"]) {
    app.post(`${prefix}/dicts`, dictCreateRoute as never);
    app.put(`${prefix}/dicts/:code`, dictUpdateRoute as never);
    app.delete(`${prefix}/dicts/:code`, dictDeleteRoute as never);
    app.post(`${prefix}/dicts/:code/items`, ((request: never, reply: never) =>
      withSkeletonApp(request, reply as never, (ctx, req) =>
        handleDictItemSave(ctx, String((req.params as Record<string, string>).code), (req.body ?? {}) as never),
      )) as never);
    app.put(`${prefix}/dicts/:code/items/:value`, ((request: never, reply: never) =>
      withSkeletonApp(request, reply as never, (ctx, req) => {
        const params = req.params as Record<string, string>;
        return handleDictItemSave(ctx, String(params.code), (req.body ?? {}) as never, String(params.value));
      })) as never);
    app.delete(`${prefix}/dicts/:code/items/:value`, ((request: never, reply: never) =>
      withSkeletonApp(request, reply as never, (ctx, req) => {
        const params = req.params as Record<string, string>;
        return handleDictItemDelete(ctx, String(params.code), String(params.value));
      })) as never);
    app.put(`${prefix}/users/:id/credential`, ((request: never, reply: never) =>
      withSkeletonApp(request, reply as never, (ctx, req) =>
        handleCredentialPut(ctx, String((req.params as Record<string, string>).id), (req.body ?? {}) as never),
      )) as never);
  }

  app.get("/api/system/audit", (request: SkeletonRequest, reply: SkeletonReply) =>
    withSkeletonApp(request as never, reply as never, (ctx, req, handle) => auditReply(ctx, req, handle)) as never,
  );
  app.get("/api/app/:appId/system/audit", (request: SkeletonRequest, reply: SkeletonReply) =>
    withSkeletonApp(request as never, reply as never, (ctx, req, handle) => auditReply(ctx, req, handle)) as never,
  );
}
