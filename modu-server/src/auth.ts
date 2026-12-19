/**
 * 服务端授权器（铁律 7 / server-runtime.md §1–§2；enterprise-hardening.md §1）。
 *
 * 三层判定，全部以 `.modu/iam.json` 为唯一策略数据源（前端 casbin 消费同一份数据）：
 *   1. 功能权限：casbin enforce（RBAC + keyMatch2 + `*`；策略由 IAM state 生成——
 *      `g` = userRoles、`p` = rolePermissions + super_admin 通配）；
 *   2. 资源 ACL（可选 `resourceAcl`）：deny 优先于 allow 的资源级例外；
 *   3. 数据范围：`effectivePermissions` → `scopeFilter` → `ScopeCondition[]`
 *      （enterprise-hardening §1.2 中间表示；行级执行点在数据代理）。
 *
 * 字段权限（可选 `fieldPolicies`）：hidden 字段被数据代理裁剪；write 语义由写网关校验。
 * 多租户（P2#13）：`MODU_TENANT_ID` 设置时条件注入 tenantEq（server-runtime.md §2）。
 *
 * 认证（JWT）落地后仅 actor 的**解析**变化（token.sub），本文件判定函数不变。
 * 过渡语义（诚实声明）：项目目录未提供 IAM 文件时，沿用 P6 占位（actor !== "anonymous"），
 * 并在 describe() 里如实标注 `strict: false`；提供 IAM 文件即切换为严格模式。
 *
 * ## v2.11 ②：授权热生效（AGENTS.md「授权与配置热生效」）
 *
 * iam.json 的读取只有 `iamFile.ts` 这一个实现（授权判定、登录身份、超管判定三处共用），
 * 本授权器不再在装配时读一次定终身：每次判定都向加载器取**当前快照**（加载器按
 * `(mtimeMs,size)` 指纹缓存，没变化时只是一次 statSync，热路径不会变成 IO 风暴）。
 *
 * 为什么同步路径不经 enforcer：`Authorizer` 里只有 `allow()` 是异步的，
 * `resourceAllowed/fieldPolicyFor/scopeConditions/scopeOf/describe` 都是同步判定——它们
 * 只是对快照里的 ACL/字段策略/角色-权限数据做**纯内存过滤**，casbin enforcer 只是
 * 「权限码 enforce」的加速结构，与这些路径无关。所以同步路径**直接读最新快照**，
 * 改完 iam.json 立刻生效；异步 `allow()` 在快照指纹与在用策略不一致时把重建挂上并
 * await，于是「摘掉一个权限码 → 下一个请求即 403」在同一个进程内成立（verify:iam-api）。
 * 重建失败时保留上一份 enforcer（判定不中断）并出声报错，同一个坏指纹不反复重建。
 * 删除 iam.json → 快照 state=null → 回落过渡语义（与启动时就没有该文件一致）。
 */
import path from "node:path";

// casbin 的 lib/esm 入口在 Node 下有 AwaitLock 互操作缺陷——Node 经 createRequire 走 CJS 主入口
// （产物态由 build.mjs 把 casbin/async-lock 的 CJS lib vendor 进 dist/node_modules）。
// bun 二进制（modu serve）：$bunfs 里没有 node_modules → 走静态 import("casbin")，
// bun compile 会把它内嵌进单文件（bun 的 CJS 互操作没有 Node 的该缺陷）。
import { createRequire } from "node:module";
type CasbinModule = typeof import("casbin");
let casbinModule: CasbinModule | undefined;
async function loadCasbin(): Promise<CasbinModule> {
  if (casbinModule) return casbinModule;
  if (typeof process.versions?.bun === "string") {
    // esbuild alias 已把 "casbin" 指到 CJS 主入口（构建期内联）——bun 拿到的是互操作完成的副本
    casbinModule = (await import("casbin")) as unknown as CasbinModule;
  } else {
    // CJS 主入口的类型视界与 ESM types 有差——两条分支都经 cast 归一（运行时形状一致）
    casbinModule = createRequire(import.meta.url)("casbin") as unknown as CasbinModule;
  }
  return casbinModule;
}

import {
  effectivePermissionFor,
  isSuperAdmin,
  type DataScope,
  type IamOrg,
  type IamState,
} from "@modu/core/iam/model.ts";
import type { ScopeCondition, ScopeFieldOptions } from "@modu/core/iam/scopeConditions.ts";
// 数据范围判定内核：能加载原生镜像就用它，否则回退 core 的 TS 语义源（跨平台产物没有可用绑定，
// 见 nativeKernel.ts 头注）。TS 与 Rust 逐例相等由 verify:native 守护，此处只换实现不换语义。
import { scopeFilter as kernelScopeFilter, toScopeConditions as kernelToScopeConditions } from "./nativeKernel.ts";

// iam.json 的唯一读取实现（v2.11 ②）：IamAuthFileExtended 定义在那里，本文件转出保持 API 兼容
import { createIamFileLoader, type IamAuthFileExtended, type IamFileLoader } from "./iamFile.ts";

export type { IamAuthFileExtended, IamFileLoader };

export type FieldPolicy = "read" | "write" | "hidden" | "mask";
export type FieldMask = { keepPrefix?: number; keepSuffix?: number; char?: string; preset?: "phone" | "amount" | "email" };

export interface Authorizer {
  /** 功能权限：casbin enforce（先于任何读写，§3.4.9）；策略有变化时先重建再判定 */
  allow(permission: string | undefined, actor: string | undefined): Promise<boolean>;
  /** 资源 ACL：deny 优先于 allow（资源级例外，叠加在权限码之后） */
  resourceAllowed(resource: string, actor: string): boolean;
  /** 记录级 ACL（recordId 命中的 deny 优先；无记录级规则 = 允许，资源级 ACL 另判） */
  recordAllowed?(resource: string, recordId: string, actor: string): boolean;
  /** 批量入口：每请求一次快照，返回 deny 行 id 集合（避免逐行 stat） */
  deniedRecordIds?(resource: string, actor: string): Set<string>;
  /** 字段权限：hidden > write > read；无策略 = read（可见；写侧默认允许） */
  fieldPolicyFor(resource: string, actor: string, field: string): FieldPolicy;
  /**
   * 隐藏列集合（批量裁剪的判定入口）：一次解析出该主体在该资源上所有 hidden 字段。
   * 为什么要有它：`fieldPolicyFor` 每调一次就要取一次当前快照（= 一次 stat），
   * 而数据代理对**每一行每一列**调它 → 读代价 O(行×列) 次系统调用。出口改为按本集合裁剪，
   * 每请求一次解析，判定次数与行数无关（verify:scope 有对应断言）。
   */
  hiddenFieldsOf(resource: string, actor: string): Set<string>;
  /** 字段部分掩码（mask 策略）；每请求解析一次，和 hidden 同一份快照 */
  maskFieldsOf?(resource: string, actor: string): Map<string, FieldMask>;
  /** 数据范围：权限码 → 规范化条件（含租户注入，如有） */
  scopeConditions(permission: string | undefined, actor: string, opts?: Partial<ScopeFieldOptions>): ScopeCondition[];
  /** 数据范围档位（诊断/端点用） */
  scopeOf(permission: string | undefined, actor: string): { scope: DataScope; scopeOrgIds?: string[] } | undefined;
  /** 字段裁剪：按 hidden 策略删除字段（数据代理序列化前调用） */
  pruneFields(resource: string, actor: string, row: Record<string, unknown>): Record<string, unknown>;
  describe(): {
    strict: boolean;
    source?: string;
    users: number;
    roles: number;
    orgs: number;
    grants: number;
    casbinPolicies: number;
    aclEntries: number;
    fieldPolicies: number;
    /** true = 当前 iam.json 读不出来，在用最后一次成功的数据（last-good） */
    stale?: boolean;
    /** 最近一次解析失败说明（stale 时在场） */
    problem?: string;
  };
  /** iam.json 统一加载器（登录身份/超管判定共用同一个实例，不许各读各的） */
  readonly iam: IamFileLoader;
}

const CASBIN_MODEL = `
[request_definition]
r = sub, obj
[policy_definition]
p = sub, obj
[role_definition]
g = _, _
[policy_effect]
e = some(where (p.eft == allow))
[matchers]
m = g(r.sub, p.sub) && (p.obj == "*" || keyMatch2(r.obj, p.obj))
`;

const SUPER_ADMIN_CODE = "super_admin";

/**
 * 把权限码里的 glob 通配（`*`）转成 casbin keyMatch2 可消费的正则片段：
 * `modu.page.*` / `modu.page.person-*` 与前端 matchPermissionCode 同语义。
 * 单独 `*` 是 casbin 的超管通配，原样保留。
 */
function policyPattern(code: string): string {
  if (!code.includes("*") || code === "*") return code;
  return code
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
}

type CasbinEnforcer = Awaited<ReturnType<CasbinModule["newSyncedEnforcer"]>>;

/** casbin 策略行：g = 用户→角色；p = 角色→权限码 + super_admin 通配 */
function policyLines(state: IamState | null): string[] {
  const lines: string[] = [];
  if (!state) return lines;
  for (const role of state.roles) {
    if (role.code === SUPER_ADMIN_CODE) lines.push(`p, ${role.id}, *`);
  }
  for (const grant of state.rolePermissions) {
    lines.push(`p, ${grant.roleId}, ${policyPattern(grant.permissionCode)}`);
  }
  for (const link of state.userRoles) {
    lines.push(`g, ${link.userId}, ${link.roleId}`);
  }
  return lines;
}

/**
 * 由 IAM state 重建 enforcer。StringAdapter 拒收空文档——过渡语义（无 IAM 文件）下
 * 给一条永不匹配的哑规则占位。casbin 的 `newSyncedEnforcer` 实际返回 Promise（v5 两入口皆然）。
 */
async function buildEnforcer(casbin: CasbinModule, state: IamState | null): Promise<CasbinEnforcer> {
  const lines = policyLines(state);
  const policyText = lines.length > 0 ? lines.join("\n") : "p, __no_subject__, __no_permission__";
  const enforcer = await casbin.newSyncedEnforcer(
    casbin.newModelFromString(CASBIN_MODEL),
    new casbin.StringAdapter(policyText),
  );
  if (typeof enforcer.enforce !== "function") {
    throw new Error("casbin enforcer 初始化失败（enforce 不可用）——拒收而非静默放行");
  }
  return enforcer;
}

/** 用户的角色 id 集（ACL/字段策略归属判定用） */
function rolesOf(state: IamState | null, actor: string): string[] {
  return (state?.userRoles ?? []).filter((link) => link.userId === actor).map((link) => link.roleId);
}

/** subject 匹配：userId 直配、r:<roleId>、r:<roleCode>、或通配 * */
function subjectMatches(state: IamState | null, subject: string, actor: string): boolean {
  if (subject === "*" || subject === actor) return true;
  if (subject.startsWith("r:")) {
    const key = subject.slice(2);
    return rolesOf(state, actor).some((roleId) => roleId === key || state?.roles.find((item) => item.id === roleId)?.code === key);
  }
  return false;
}

/**
 * 装配授权器。`loader` 可注入——同一项目的登录身份/超管判定必须共用一个加载器实例
 * （见 logicService.ts），不许出现两份 iam 读取实现。缺省按 projectDir 新建。
 * **启动首读坏文件会抛出**（坏文件必须让人看见，绝不静默降级）。
 */
export async function createAuthorizer(projectDir?: string, loader?: IamFileLoader): Promise<Authorizer> {
  const iam = loader ?? createIamFileLoader(projectDir);
  const boot = iam.current();

  const casbin = await loadCasbin();
  let enforcer: CasbinEnforcer = await buildEnforcer(casbin, boot.state);
  /** 在用 enforcer 对应的快照指纹；与当前快照指纹不一致即「脏」，allow() 先重建再判定 */
  let enforcerFor: string | null = boot.fingerprint;
  let rebuilding: Promise<void> | null = null;

  /** 指纹没变直接返回；变了就重建（并发合流：同一时间只跑一次重建） */
  async function ensureEnforcer(): Promise<void> {
    if (iam.current().fingerprint === enforcerFor) return;
    if (!rebuilding) {
      rebuilding = (async () => {
        const snap = iam.current();
        try {
          enforcer = await buildEnforcer(casbin, snap.state);
        } catch (error) {
          // 重建失败 = 判定不中断（继续用上一份策略），但必须出声，绝不静默
          console.error(
            `[modu-server] IAM 策略重建失败（继续用上一份策略判定）：${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          // 无论成败都记下这次尝试的指纹：同一个坏指纹不反复重建，文件再次变化才重试
          enforcerFor = snap.fingerprint;
        }
      })().finally(() => {
        rebuilding = null;
      });
    }
    await rebuilding;
  }

  /**
   * 字段策略记忆表：键 = `资源\0主体`，值 = 该主体在该资源上的「列名 → 策略」解析结果。
   * 失效判据是快照指纹：指纹变了就是另一份授权，整表丢弃（热生效语义不变）。
   * 上限是防御性的——一代指纹里的键数 = 资源数 × 活跃主体数，正常应用远达不到；
   * 真达到（多租户大授权面）时清空重来，宁可多读一次也不无界涨内存。
   */
  const policyMemo = new Map<string, Map<string, FieldPolicy>>();
  let memoFingerprint: string | null = null;

  function policiesOf(resource: string, actor: string): Map<string, FieldPolicy> {
    const snap = iam.current();
    const fingerprint = snap.fingerprint ?? "absent";
    if (fingerprint !== memoFingerprint) {
      policyMemo.clear();
      memoFingerprint = fingerprint;
    }
    const key = `${resource}\u0000${actor}`;
    const hit = policyMemo.get(key);
    if (hit) return hit;
    const resolved = new Map<string, FieldPolicy>();
    // hidden > write > read：与逐列判定同一套优先级，只是把「按列过滤」换成「一次遍历全部列」
    const rank: Record<FieldPolicy, number> = { read: 0, write: 1, mask: 2, hidden: 3 };
    for (const item of snap.extended?.fieldPolicies ?? []) {
      if (item.resource !== resource || !subjectMatches(snap.state, item.subject, actor)) continue;
      const previous = resolved.get(item.field);
      if (previous === undefined || rank[item.policy] > rank[previous]) resolved.set(item.field, item.policy);
    }
    if (policyMemo.size > 4096) policyMemo.clear();
    policyMemo.set(key, resolved);
    return resolved;
  }

  const authorizer: Authorizer = {
    iam,
    async allow(permission, actor) {
      if (!permission) return true; // 未声明权限码的命令：无判定对象（骨架仍提供事务/审计/幂等）
      if (!actor || actor === "anonymous") return false;
      let snap = iam.current();
      if (snap.fingerprint !== enforcerFor) {
        await ensureEnforcer();
        // 重建期间可能又变了一次：追平一轮，保证「刚改完的授权」对本次判定生效
        snap = iam.current();
        if (snap.fingerprint !== enforcerFor) {
          await ensureEnforcer();
          snap = iam.current();
        }
      }
      if (!snap.state) return true; // 过渡语义（无 IAM 文件或文件已删除；describe().strict = false）
      // casbin 5.51 的 enforce 已是 async（返回 Promise<boolean>）
      return (await enforcer.enforce(actor, permission)) || isSuperAdmin(snap.state, actor);
    },

    resourceAllowed(resource, actor) {
      const snap = iam.current();
      const entries = (snap.extended?.resourceAcl ?? []).filter(
        (item) => item.resource === resource && item.recordId === undefined && subjectMatches(snap.state, item.subject, actor),
      );
      if (entries.length === 0) return true;
      return !entries.some((item) => item.effect === "deny"); // deny 优先
    },

    recordAllowed(resource, recordId, actor) {
      const snap = iam.current();
      return !(snap.extended?.resourceAcl ?? []).some(
        (item) => item.resource === resource && item.recordId === recordId && item.effect === "deny" && subjectMatches(snap.state, item.subject, actor),
      );
    },

    deniedRecordIds(resource, actor) {
      const snap = iam.current();
      const denied = new Set<string>();
      for (const item of snap.extended?.resourceAcl ?? []) {
        if (item.resource !== resource || item.effect !== "deny" || item.recordId === undefined) continue;
        if (subjectMatches(snap.state, item.subject, actor)) denied.add(item.recordId);
      }
      return denied;
    },

    fieldPolicyFor(resource, actor, field) {
      // 无策略 = 可见；写侧对 "read"/"write" 都放行（hidden 才禁写）
      return policiesOf(resource, actor).get(field) ?? "read";
    },

    hiddenFieldsOf(resource, actor) {
      const hidden = new Set<string>();
      for (const [field, policy] of policiesOf(resource, actor)) {
        if (policy === "hidden") hidden.add(field);
      }
      return hidden;
    },

    maskFieldsOf(resource, actor) {
      const snap = iam.current();
      const masks = new Map<string, FieldMask>();
      for (const item of snap.extended?.fieldPolicies ?? []) {
        if (item.resource !== resource || item.policy !== "mask" || !subjectMatches(snap.state, item.subject, actor)) continue;
        if (!masks.has(item.field)) masks.set(item.field, item.mask ?? {});
      }
      return masks;
    },

    scopeConditions(permission, actor, opts) {
      const state = iam.current().state;
      const grant = state && permission ? effectivePermissionFor(state, actor, permission) : undefined;
      const options: ScopeFieldOptions = { orgField: "org_id", ownerField: grant?.scopeField ?? "owner_id", userId: actor, ...opts };
      // effectivePermissions 已把「角色 × 权限码」归并为最宽档：{ scope, orgIds }
      const scope = (grant?.scope ?? "tenant") as DataScope;
      const context = { userId: actor, orgId: orgOf(state, actor)?.id, orgPath: orgOf(state, actor)?.path };
      const orgs: IamOrg[] = state?.orgs ?? [];
      const conditions = kernelToScopeConditions(kernelScopeFilter(scope, context, orgs, grant?.orgIds), options);
      if (grant?.scopeRelation && grant.scopeRelation.table && grant.scopeRelation.fromField && grant.scopeRelation.toField) {
        conditions.push({
          kind: "memberOf",
          field: grant.scopeRelation.idField ?? "id",
          table: grant.scopeRelation.table,
          fromField: grant.scopeRelation.fromField,
          toField: grant.scopeRelation.toField,
          value: actor,
        });
      }
      return conditions;
    },

    scopeOf(permission, actor) {
      const state = iam.current().state;
      if (!state || !permission) return undefined;
      const grant = effectivePermissionFor(state, actor, permission);
      return grant ? { scope: grant.scope as DataScope, scopeOrgIds: grant.orgIds } : undefined;
    },

    pruneFields(resource, actor, row) {
      // 一次解析隐藏列集合，再按集合裁剪：逐列判定会把快照读取放大到列数次
      const hidden = authorizer.hiddenFieldsOf(resource, actor);
      const out: Record<string, unknown> = { ...row };
      for (const field of Object.keys(out)) {
        if (hidden.has(field)) delete out[field];
      }
      return out;
    },

    describe() {
      const snap = iam.current();
      const state = snap.state;
      return {
        // 每次现读快照：授权改了就是改了，诊断口径与判定口径同源（热生效的可观测面）
        strict: state !== null,
        // db 模式由加载器给出 `db:<dataDir|dsnRef>`（§8.3：运维要能看见 source 到底是什么）；
        // file 模式保持既有口径（相对项目目录的 iam.json 路径）
        source: iam.source ?? (snap.exists ? (projectDir && iam.file ? path.relative(projectDir, iam.file) : iam.file) : undefined),
        users: state?.users.length ?? 0,
        roles: state?.roles.length ?? 0,
        orgs: state?.orgs.length ?? 0,
        grants: state?.rolePermissions.length ?? 0,
        casbinPolicies: policyLines(state).length,
        aclEntries: snap.extended?.resourceAcl?.length ?? 0,
        fieldPolicies: snap.extended?.fieldPolicies?.length ?? 0,
        stale: snap.stale,
        problem: snap.problem,
      };
    },
  };
  return authorizer;
}

function orgOf(state: IamState | null, userId: string): IamOrg | undefined {
  if (!state) return undefined;
  const user = state.users.find((item) => item.id === userId);
  if (!user) return undefined;
  return state.orgs.find((org) => org.id === user.orgId);
}
