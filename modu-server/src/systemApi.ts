/**
 * 系统管理的 HTTP 面（N 卡 R2-A）。
 *
 * 设计取舍：handler 是**纯函数**（输入上下文 + 请求体，输出状态码 + 响应体），
 * Fastify 注册只做搬运。理由：
 *   - 授权判定是这段代码里最容易错的部分（谁能改授权、改到什么程度算越界），
 *     而它一旦和框架绑定，就只能起真服务才能测；本仓库的验证体系不接受这个代价
 *     （服务端要 Node 24+ 的 wasm，CI 环境不保证）。
 *   - 纯函数让「同一组负例在 CLI 与端点结论一致」这条验收变得可执行
 *     （见 `scripts/verify-iam-api.ts`：对同一份候选文件，两条入口逐一比对）。
 *
 * 谁能改授权：**当前授权里的 super_admin**。
 * 不新造权限码，也不看 `modu.studio.access`——那一个管的是「能不能进驾驶舱」，
 * 改授权是比它更硬的事，混用会让「给某人开了驾驶舱」意外等于「他能提权」。
 *
 * 两个形态（docs/requirements/iam-dual-source.md §3）：
 *   - `handleIamGet/Put`：file 模式（同步），既有调用点/门禁原样可用；
 *   - `handleIamGetAsync/PutAsync`：经 `IamStorage` 端口，file/db 都走同一份前置判定；
 *     serve 路由在 db 模式用它（读库是异步的，判定/拒绝语义与 file 模式逐条一致）。
 */
import type { IamStorage } from "./iamStorage.ts";
import { applyIamSet, isSuperAdmin, readIam, summarizeIam, type IamReadResult, type IamSetResult } from "./iamWrite.ts";

export interface SystemIamContext {
  /** 该应用的项目目录（`<dir>/.modu/iam.json` 所在处） */
  projectDir: string;
  /** 已解析的操作者（JWT sub 或开发态头）；undefined = 未认证 */
  actor?: string;
  /** 存储端口（db 模式的异步 handler 用它；file 模式的同步 handler 不用） */
  storage?: IamStorage;
}

export interface HandlerReply {
  status: number;
  body: unknown;
}

/** 未认证的返回体：只说明「缺什么」，不回显任何身份信息 */
function unauthenticated(): HandlerReply {
  return { status: 401, body: { error: "UNAUTHENTICATED", message: "需要登录身份（缺少或无法验证 Authorization）" } };
}

/** 读授权的响应装配（file/db 共用；`read` 是两种数据源的同一形状） */
function iamGetReply(actor: string, read: IamReadResult): HandlerReply {
  if (read.status !== 200) return { status: read.status, body: { error: "IAM_UNREADABLE", problems: read.problems } };
  if (!read.iam) {
    // 没有授权不是错误状态：新项目就是没有。给 200 + null，页面好画「尚未初始化」
    return { status: 200, body: { iam: null, summary: null, problems: [] } };
  }
  return {
    status: 200,
    body: {
      iam: read.iam,
      summary: read.summary ?? summarizeIam(undefined, read.iam),
      // 校验问题照样返回：授权坏了要让人看见，而不是让页面白屏去猜
      problems: read.problems,
      canWrite: read.problems.length === 0 && isSuperAdmin(read.iam, actor),
    },
  };
}

/**
 * 写授权的前置判定（file/db 共用，逐条对齐既有语义）：
 * 1. 未认证 → 401；
 * 2. 现有授权读不出来 → 透传（不能盲目覆盖一份读不懂的授权）；
 * 3. 未引导 → 409 + CLI 引导（首次引导不开放给端点，防「谁先到谁占坑」）；
 * 4. 现有授权校验不过 → 409（先用 CLI 修好再改）；
 * 5. 操作者不是当前 super_admin → 403。
 * 返回 undefined = 通过。
 */
function iamPutPrecheck(actor: string, current: IamReadResult): HandlerReply | undefined {
  if (current.status !== 200) {
    return { status: current.status, body: { error: "IAM_UNREADABLE", problems: current.problems } };
  }
  if (!current.iam) {
    return {
      status: 409,
      body: {
        error: "IAM_NOT_BOOTSTRAPPED",
        message: "项目还没有 IAM 授权：首次授权必须用 `modu admin iam set --project <目录> --file <json>` 引导",
      },
    };
  }
  if (current.problems.length > 0) {
    return {
      status: 409,
      body: { error: "IAM_FILE_INVALID", message: "现有 IAM 授权校验不通过，先用 CLI 修好再改", problems: current.problems },
    };
  }
  if (!isSuperAdmin(current.iam, actor)) {
    return {
      status: 403,
      body: { error: "NOT_SUPER_ADMIN", message: `操作者 ${actor} 不是当前授权里的 super_admin，不能改授权` },
    };
  }
  return undefined;
}

/** 写授权的响应装配（file/db 共用；备份路径只给文件名） */
function iamPutReply(result: IamSetResult): HandlerReply {
  if (!result.ok) {
    return {
      status: result.status,
      body: { error: result.conflict ? "IAM_CONFLICT" : "IAM_REJECTED", problems: result.problems },
    };
  }
  return {
    status: 200,
    body: {
      ok: true,
      summary: result.summary,
      unchanged: result.unchanged === true,
      // 备份路径只给文件名：绝对路径暴露部署结构，对调用方也没用
      backup: result.backup ? result.backup.split("/").pop() : null,
      storage: result.storage,
      ...(result.rev !== undefined ? { rev: result.rev } : {}),
    },
  };
}

/** 读授权：给管理页与矩阵页用（只读，不含任何凭据）——file 模式的同步入口 */
export function handleIamGet(ctx: SystemIamContext): HandlerReply {
  if (!ctx.actor) return unauthenticated();
  return iamGetReply(ctx.actor, readIam(ctx.projectDir));
}

/** 读授权（异步）：经 IamStorage 端口，file / db 同一份响应语义 */
export async function handleIamGetAsync(ctx: SystemIamContext): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!ctx.storage) return handleIamGet(ctx);
  return iamGetReply(ctx.actor, await ctx.storage.read());
}

/**
 * 写授权：整份替换（不是 PATCH）。
 *
 * 为什么整份替换：IAM 是**引用完整性**约束下的五个数组（users/roles/userRoles/orgs/
 * rolePermissions）。增量补丁没法表达「删掉一个角色」这类操作，而半份状态又过不了
 * `rolePermissions 指向不存在的角色` 这条校验。整份替换让「校验 → 备份 → 原子写」成为一次原子动作。
 */
export function handleIamPut(ctx: SystemIamContext, candidate: unknown): HandlerReply {
  if (!ctx.actor) return unauthenticated();
  const precheck = iamPutPrecheck(ctx.actor, readIam(ctx.projectDir));
  if (precheck) return precheck;
  return iamPutReply(applyIamSet({ projectDir: ctx.projectDir, candidate, actor: ctx.actor }));
}

/** 写授权（异步，db 模式）：前置判定与 sync 版本逐条一致，落点由 storage 决定 */
export async function handleIamPutAsync(ctx: SystemIamContext, candidate: unknown): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!ctx.storage) return handleIamPut(ctx, candidate);
  const precheck = iamPutPrecheck(ctx.actor, await ctx.storage.read());
  if (precheck) return precheck;
  return iamPutReply(await ctx.storage.apply(candidate, ctx.actor));
}
