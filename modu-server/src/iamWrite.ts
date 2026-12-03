/**
 * IAM 写入的**唯一实现**（N 卡 R2-A / 决策 2：端点内复用 iam set 语义）。
 *
 * 为什么必须只有一个实现：改授权有两个入口——CLI（`modu admin iam set`）和
 * 管理页端点（`PUT /api/system/iam`）。两套实现一定会分叉，而分叉的症状是
 * 「页面能保存、CLI 拒绝」或反过来，最后没人知道哪条是可信的。
 * 所以校验顺序、备份时机、审计字段全部收在这里，两个入口只做参数搬运和打印。
 *
 * 四条纪律（与 `deployment.md` 的 IAM 章节同源）：
 *   ① **校验先于写入**：引用完整性 + 超管兜底，任一条不过就一个字节都不写；
 *   ② **写前备份**：覆盖前把旧文件复制到 `.modu/.backup/iam-<时间戳>.json`；
 *   ③ **原子替换**：临时文件 + rename，避免半个 JSON 文件被服务读到；
 *   ④ **写后审计**：`.modu/audit/admin.jsonl` 追加一行，含 actor 与摘要。
 *
 * 第五条例外（HTTP 路径才有）：**无变化不写**。页面「保存」按钮很容易在没改任何字段时
 * 被点，每次都备份会让 `.backup/` 里堆满内容相同的文件，真正要回溯时反而找不到。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { DATA_SCOPES, type DataScope } from "@modu/core/iam/model.ts";

import { appendAdminAudit, appendAdminAuditSync } from "./adminAudit.ts";
import { ensureIamStateTable, readIamStateRow, writeIamStateRow } from "./iamState.ts";
import type { SqlDatabase } from "./store.ts";

export { appendAdminAudit, appendAdminAuditSync };

type Json = Record<string, unknown>;

/** 文件上限：IAM 是配置不是数据，2 MB 已经远超正常规模 */
const MAX_BYTES = 2 * 1024 * 1024;

export interface IamFile {
  version: 1;
  users: Json[];
  roles: Json[];
  userRoles: Json[];
  orgs: Json[];
  rolePermissions: Json[];
}

/**
 * 严格校验 IAM 授权文件。
 *
 * 比浏览器侧的 sanitize 更严：sanitize 是「把不规范的东西修好」，校验是「拒绝」。
 * 改授权走的是拒绝路线——自动修好一个改错的 org 树，等于悄悄改了数据可见范围。
 */
export function validateIamAuth(raw: unknown): string[] {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["内容不是对象"];
  const file = raw as Json;
  if (file.version !== 1) problems.push("version 必须是 1");
  for (const key of ["users", "roles", "userRoles", "orgs", "rolePermissions"]) {
    if (!Array.isArray(file[key])) problems.push(`缺少 ${key} 数组`);
  }
  if (problems.length > 0) return problems;
  if ("session" in file || "passwordHash" in file) problems.push("文件里不得出现 session/passwordHash（凭据只存服务端）");
  for (const user of file.users as Json[]) {
    if ("passwordHash" in user || "session" in user) problems.push(`用户 ${String(user.id)} 混入凭据字段`);
  }

  const collect = (key: string, idKey: string): Set<string> => {
    const seen = new Set<string>();
    for (const item of file[key] as Json[]) {
      const id = item[idKey];
      if (typeof id !== "string" || !id) {
        problems.push(`${key} 里有缺少 ${idKey} 的项`);
        continue;
      }
      if (seen.has(id)) problems.push(`${key} 的 ${idKey} 重复：${id}`);
      seen.add(id);
    }
    return seen;
  };
  const userIds = collect("users", "id");
  collect("users", "username");
  // 角色：引用用的是 role.id；code 只要求唯一（super_admin 的判定靠 code）
  const roleIds = collect("roles", "id");
  collect("roles", "code");
  const orgIds = collect("orgs", "id");

  for (const user of file.users as Json[]) {
    if (typeof user.username !== "string" || !user.username) problems.push(`用户 ${String(user.id)} 缺 username`);
    if (user.passwordHash !== undefined) problems.push(`用户 ${String(user.id)} 带 passwordHash（凭据不得进项目文件）`);
  }
  for (const link of file.userRoles as Json[]) {
    if (!userIds.has(String(link.userId))) problems.push(`userRoles 指向不存在的用户：${String(link.userId)}`);
    if (!roleIds.has(String(link.roleId))) problems.push(`userRoles 指向不存在的角色：${String(link.roleId)}`);
  }
  for (const grant of file.rolePermissions as Json[]) {
    if (!roleIds.has(String(grant.roleId))) problems.push(`rolePermissions 指向不存在的角色：${String(grant.roleId)}`);
    /*
     * 权限码的**规范字段名是 `permissionCode`**（`packages/core/src/iam/model.ts` 的
     * `IamRolePermission`、`seed.ts`、docs/requirements/studio-cockpit.md §4.2、
     * 以及运行时判定 `modu-server/src/auth.ts` 的 casbin 策略行都读它）。
     * 历史上 sidecar 与这份校验读的是 `permission`——于是「矩阵里勾了、运行时不认」，
     * 而那份文件照样通过校验。这里两个键都认（存量文件不能突然变成坏的），
     * 但**两个都在且不一致**要拒：那等于同一角色对同一个码有两份声明。
     */
    const code = grant.permissionCode ?? grant.permission;
    if (typeof code !== "string" || !code) {
      problems.push(`角色 ${String(grant.roleId)} 有一条空权限码（permissionCode 与 permission 都没有）`);
    }
    if (grant.permissionCode !== undefined && grant.permission !== undefined && grant.permissionCode !== grant.permission) {
      problems.push(`角色 ${String(grant.roleId)} 同时写了 permissionCode 与 permission 且不一致：只保留 permissionCode`);
    }
    /*
     * 数据范围（铁律 7：挂在「角色 × 权限码」上）。
     * 缺省**合法**——运行时 `auth.ts` 按 `tenant` 处理缺省档，这里不替存量文件补一个值；
     * 但写了就必须是五档之一、`custom` 必须带组织且组织 id 存在，
     * 否则症状是「以为收窄了范围，其实全放行」。
     */
    if (grant.dataScope !== undefined) {
      if (typeof grant.dataScope !== "string" || !DATA_SCOPES.includes(grant.dataScope as DataScope)) {
        problems.push(`角色 ${String(grant.roleId)} 的 dataScope 不在五档内：${JSON.stringify(grant.dataScope)}`);
      }
    }
    const scopeOrgIds = grant.scopeOrgIds;
    if (scopeOrgIds !== undefined) {
      if (!Array.isArray(scopeOrgIds) || scopeOrgIds.some((id) => typeof id !== "string" || !id)) {
        problems.push(`角色 ${String(grant.roleId)} 的 scopeOrgIds 必须是组织 id 的字符串数组`);
      } else {
        for (const id of scopeOrgIds as string[]) {
          if (!orgIds.has(id)) problems.push(`scopeOrgIds 指向不存在的组织：${id}`);
        }
      }
    }
    if (grant.scopeRelation !== undefined) {
      const relation = grant.scopeRelation as Record<string, unknown> | null;
      if (!relation || typeof relation !== "object" || Array.isArray(relation)) {
        problems.push(`角色 ${String(grant.roleId)} 的 scopeRelation 必须是对象`);
      } else {
        for (const key of ["table", "fromField", "toField"] as const) {
          if (typeof relation[key] !== "string" || !/^[a-z_][a-z0-9_]*$/.test(relation[key] as string)) {
            problems.push(`角色 ${String(grant.roleId)} 的 scopeRelation.${key} 必须是表/列名`);
          }
        }
        if (relation.idField !== undefined && (typeof relation.idField !== "string" || !/^[a-z_][a-z0-9_]*$/.test(relation.idField))) {
          problems.push(`角色 ${String(grant.roleId)} 的 scopeRelation.idField 必须是列名`);
        }
        if (grant.dataScope !== "self") problems.push(`角色 ${String(grant.roleId)} 的 scopeRelation 只对 dataScope=self 生效`);
      }
    }
    if (grant.scopeField !== undefined) {
      if (typeof grant.scopeField !== "string" || !/^[a-z_][a-z0-9_]*$/.test(grant.scopeField)) {
        problems.push(`角色 ${String(grant.roleId)} 的 scopeField 必须是列名`);
      } else if (grant.dataScope !== "self") {
        problems.push(`角色 ${String(grant.roleId)} 的 scopeField 只对 dataScope=self 生效`);
      }
    }
    if (grant.dataScope === "custom" && (!Array.isArray(scopeOrgIds) || scopeOrgIds.length === 0)) {
      problems.push(`角色 ${String(grant.roleId)} 选了 custom 档却没给 scopeOrgIds（等于什么组织都看不到）`);
    }
  }
  for (const org of file.orgs as Json[]) {
    const parent = org.parentId;
    if (parent != null && !orgIds.has(String(parent))) problems.push(`组织 ${org.id} 的 parentId 指向不存在的节点：${String(parent)}`);
  }
  return problems;
}

/** 超管兜底：文件里至少要有一个带 super_admin 角色的用户 */
export function countSuperAdmins(file: IamFile): number {
  const superRoles = new Set(
    file.roles.filter((role) => role.code === "super_admin").map((role) => String(role.id)),
  );
  if (superRoles.size === 0) return 0;
  const users = new Set(
    file.userRoles.filter((link) => superRoles.has(String(link.roleId))).map((link) => String(link.userId)),
  );
  return users.size;
}

/** 某个 actor 是不是当前 IAM 里的超管（端点用它判「谁能改授权」） */
export function isSuperAdmin(file: IamFile | undefined, actor: string | undefined): boolean {
  if (!file || !actor) return false;
  const superRoles = new Set(file.roles.filter((role) => role.code === "super_admin").map((role) => String(role.id)));
  if (superRoles.size === 0) return false;
  const userIds = new Set(
    file.users.filter((user) => user.username === actor || user.id === actor).map((user) => String(user.id)),
  );
  if (userIds.size === 0) return false;
  return file.userRoles.some((link) => superRoles.has(String(link.roleId)) && userIds.has(String(link.userId)));
}

/** 变更摘要（人读的一行；进审计与 CLI 输出） */
export function summarizeIam(before: IamFile | undefined, after: IamFile): string {
  const delta = (key: Exclude<keyof IamFile, "version">, idKey = "id"): string => {
    const prev = new Set((before?.[key] ?? []).map((item: Json) => String(item[idKey])));
    const next = new Set(after[key].map((item: Json) => String(item[idKey])));
    const added = [...next].filter((id) => !prev.has(id));
    const removed = [...prev].filter((id) => !next.has(id));
    return `${key} ${prev.size}→${next.size}${added.length ? ` +${added.join(",")}` : ""}${removed.length ? ` -${removed.join(",")}` : ""}`;
  };
  return [
    delta("users"),
    delta("roles", "code"),
    delta("orgs"),
    delta("userRoles"),
    delta("rolePermissions"),
    `super_admin 用户 ${before ? countSuperAdmins(before) : "-"}→${countSuperAdmins(after)}`,
  ].join("；");
}

/** 时间戳：文件名与审计都用它（不用 `Date.now()`，要能排序） */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function iamPath(projectDir: string): string {
  return path.join(projectDir, ".modu", "iam.json");
}

function readJsonFile(file: string): { ok: true; value: unknown } | { ok: false; problem: string } {
  if (!existsSync(file)) return { ok: false, problem: `读不到文件：${file}` };
  const raw = readFileSync(file);
  if (raw.byteLength > MAX_BYTES) return { ok: false, problem: `文件过大（>${MAX_BYTES} 字节）：${file}` };
  try {
    return { ok: true, value: JSON.parse(raw.toString("utf8")) };
  } catch (error) {
    return { ok: false, problem: `${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
}

export interface IamReadResult {
  ok: boolean;
  status: number;
  problems: string[];
  /** 没有 iam.json 时为 undefined（不是空对象——空对象会被误当成「一份授权」） */
  iam?: IamFile;
  summary?: string;
}

/** 读当前授权（不返回任何凭据字段——文件里本来就没有） */
export function readIam(projectDir: string): IamReadResult {
  if (!existsSync(path.join(projectDir, ".modu"))) {
    return { ok: false, status: 404, problems: [`不是项目目录（缺 ${path.join(projectDir, ".modu")}）`] };
  }
  const file = iamPath(projectDir);
  if (!existsSync(file)) return { ok: true, status: 200, problems: [], iam: undefined };
  const parsed = readJsonFile(file);
  if (!parsed.ok) return { ok: false, status: 500, problems: [parsed.problem] };
  const problems = validateIamAuth(parsed.value);
  // 读的时候校验失败仍然把内容返回：管理页要能显示「文件坏了」而不是白屏
  return {
    ok: true,
    status: 200,
    problems,
    iam: parsed.value as IamFile,
    summary: problems.length === 0 ? summarizeIam(undefined, parsed.value as IamFile) : undefined,
  };
}

export interface IamSetOptions {
  projectDir: string;
  candidate: unknown;
  /** 操作者（写进审计与文件名，不参与授权判定——判定在调用方） */
  actor: string;
  dryRun?: boolean;
}

export interface IamSetResult {
  ok: boolean;
  /** 建议的 HTTP 状态码（CLI 用 ok 判退出码） */
  status: number;
  problems: string[];
  summary?: string;
  backup?: string;
  /** 内容与当前文件等价，没有写盘 */
  unchanged?: boolean;
  /** 审计条目（已落盘时也返回值，便于调用方回显） */
  audit?: { ts: string; action: string; actor: string; project: string; summary: string; bytes: number; storage?: string; rev?: number };
  /** 落点（file = 项目文件；db = 授权库） */
  storage?: "file" | "db";
  /** db 模式写入后的新版本号 */
  rev?: number;
  /** 乐观并发冲突（db 模式；调用方映射成 409 IAM_CONFLICT） */
  conflict?: boolean;
}

/** 审计追加（已收口到 `adminAudit.ts`；此处 re-export 兼容 iamStorage / memoryCli 的旧 import） */

/**
 * 候选的共用校验（两模式同一把尺）：内容校验 + 超管兜底 + 2MB 规模上限。
 * 返回 problems 为空即通过。
 */
function candidateProblems(candidate: unknown): string[] {
  const serialized = Buffer.byteLength(JSON.stringify(candidate) ?? "");
  if (serialized > MAX_BYTES) return [`内容过大（>${MAX_BYTES} 字节）：IAM 是配置不是数据（db 模式同口径）`];
  const problems = validateIamAuth(candidate);
  if (problems.length > 0) return problems;
  if (countSuperAdmins(candidate as IamFile) === 0) {
    return ["新文件里没有任何 super_admin 用户（超管兜底：会导致无人可管理权限）"];
  }
  return [];
}

/**
 * 应用一份新的 IAM 授权。
 *
 * 状态码约定（HTTP 层直接透传，避免两处各写一套判断）：
 *   400 —— 候选内容本身不合法（结构/引用完整性/超管兜底）
 *   404 —— 不是项目目录
 *   500 —— 现有文件读不出来（不能盲目覆盖一份读不懂的授权）
 *   200 —— 成功（含 dryRun 与「无变化」）
 */
export function applyIamSet(options: IamSetOptions): IamSetResult {
  const projectDir = path.resolve(options.projectDir);
  const moduDir = path.join(projectDir, ".modu");
  if (!existsSync(moduDir)) {
    return { ok: false, status: 404, problems: [`不是项目目录（缺 ${moduDir}）`] };
  }
  const target = iamPath(projectDir);

  // 现有文件必须在**写之前**能读懂：读不懂还继续，等于用一份新文件盖掉未知内容
  let current: IamFile | undefined;
  if (existsSync(target)) {
    const parsed = readJsonFile(target);
    if (!parsed.ok) return { ok: false, status: 500, problems: [parsed.problem] };
    current = parsed.value as IamFile;
  }

  const problems = candidateProblems(options.candidate);
  if (problems.length > 0) return { ok: false, status: 400, problems };
  const candidate = options.candidate as IamFile;

  const summary = summarizeIam(current, candidate);

  // 无变化：不备份、不写盘、不记审计（避免「保存」按钮把 .backup 堆满）
  if (current && JSON.stringify(current) === JSON.stringify(candidate)) {
    return { ok: true, status: 200, problems: [], summary: `${summary}（内容无变化，未写盘）`, unchanged: true, storage: "file" };
  }

  if (options.dryRun) return { ok: true, status: 200, problems: [], summary, storage: "file" };

  mkdirSync(path.join(moduDir, ".backup"), { recursive: true });
  let backup: string | undefined;
  if (current) {
    backup = path.join(moduDir, ".backup", `iam-${stamp()}.json`);
    copyFileSync(target, backup);
  }
  const temp = `${target}.tmp-${stamp()}`;
  writeFileSync(temp, `${JSON.stringify(candidate, null, 2)}\n`, "utf8");
  renameSync(temp, target);

  const audit = {
    ts: new Date().toISOString(),
    action: current ? "iam.set" : "iam.bootstrap",
    actor: options.actor || "unknown",
    project: projectDir,
    summary,
    bytes: Buffer.byteLength(JSON.stringify(candidate)),
    storage: "file",
  };
  // file 模式没有 db 句柄：审计只落 JSONL（db 模式的审计由 applyIamSetDb 传 options.db）。
  // 用同步写法：写盘失败必须让本次 IAM 写失败，不能被浮动 Promise 吞掉。
  appendAdminAuditSync(projectDir, audit);

  return { ok: true, status: 200, problems: [], summary, backup, audit, storage: "file" };
}

// ---------------------------------------------------------------- db 落点（docs/requirements/iam-dual-source.md §3.4）

export interface IamDbSetOptions {
  projectDir: string;
  candidate: unknown;
  actor: string;
  dryRun?: boolean;
  /** 授权库连接（本地骨架库或 dsnRef 指向的库） */
  db: SqlDatabase;
  /** 同进程加载器的写透失效：写完立刻让下一次判定按新授权 */
  invalidate?: () => Promise<void>;
}

/**
 * 应用一份新的 IAM 授权到**库**（file 模式走上面的 applyIamSet，两者共用校验/摘要/审计形态）。
 *
 * 与文件模式的差异只有落点与并发模型：
 *   ④ 备份：读上一版 json → 写 `.modu/.backup/iam-<时间戳>.json`（格式与 file 模式逐字节同构）；
 *   ⑤ 写入：事务内 `UPDATE ... WHERE rev=<读到的 rev>`，0 行命中 = 并发冲突（409 IAM_CONFLICT）；
 *   ⑥ 审计：同一份 admin.jsonl，新增 `storage:"db"` 与 `rev`。
 * 校验顺序、超管兜底、无变化检测、dryRun 语义全部与 file 模式一致。
 */
export async function applyIamSetDb(options: IamDbSetOptions): Promise<IamSetResult> {
  const projectDir = path.resolve(options.projectDir);
  const moduDir = path.join(projectDir, ".modu");
  if (!existsSync(moduDir)) {
    return { ok: false, status: 404, problems: [`不是项目目录（缺 ${moduDir}）`], storage: "db" };
  }
  await ensureIamStateTable(options.db);

  // 现有授权必须在写之前能读懂：读不懂还继续 = 用新授权盖掉未知内容
  let current: IamFile | undefined;
  let currentRev: number | null = null;
  let row: Awaited<ReturnType<typeof readIamStateRow>>;
  try {
    row = await readIamStateRow(options.db);
  } catch (error) {
    return { ok: false, status: 500, problems: [`IAM 授权库读取失败：${error instanceof Error ? error.message : String(error)}`], storage: "db" };
  }
  if (row) {
    if (!row.json || typeof row.json !== "object" || Array.isArray(row.json)) {
      return { ok: false, status: 500, problems: ["IAM 授权库当前行不是对象（读不懂的授权不允许被覆盖）"], storage: "db" };
    }
    const readProblems = validateIamAuth(row.json);
    if (readProblems.length > 0) {
      return {
        ok: false,
        status: 500,
        problems: [`现有授权校验不通过（先用 CLI 修好再改）：${readProblems.slice(0, 5).join("；")}`],
        storage: "db",
      };
    }
    current = row.json as IamFile;
    currentRev = row.rev;
  }

  const problems = candidateProblems(options.candidate);
  if (problems.length > 0) return { ok: false, status: 400, problems, storage: "db" };
  const candidate = options.candidate as IamFile;
  const summary = summarizeIam(current, candidate);

  if (current && JSON.stringify(current) === JSON.stringify(candidate)) {
    return { ok: true, status: 200, problems: [], summary: `${summary}（内容无变化，未写库）`, unchanged: true, storage: "db", rev: currentRev ?? undefined };
  }
  if (options.dryRun) return { ok: true, status: 200, problems: [], summary, storage: "db", rev: currentRev ?? undefined };

  // ④ 备份上一版：格式与 file 模式完全一致（人可 diff、可人工恢复，不分模式）
  mkdirSync(path.join(moduDir, ".backup"), { recursive: true });
  let backup: string | undefined;
  if (current) {
    backup = path.join(moduDir, ".backup", `iam-${stamp()}.json`);
    writeFileSync(backup, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  }

  // ⑤ 写入：乐观并发
  let outcome: Awaited<ReturnType<typeof writeIamStateRow>>;
  try {
    outcome = await writeIamStateRow(options.db, candidate, currentRev);
  } catch (error) {
    return { ok: false, status: 500, problems: [`写入 IAM 授权库失败：${error instanceof Error ? error.message : String(error)}`], storage: "db" };
  }
  if (!outcome.ok) {
    return {
      ok: false,
      status: 409,
      problems: ["IAM_CONFLICT：授权已被另一个写者更新，请重读后再提交"],
      storage: "db",
      conflict: true,
    };
  }

  // ⑥ 审计 + 写透失效
  const audit = {
    ts: new Date().toISOString(),
    action: current ? "iam.set" : "iam.bootstrap",
    actor: options.actor || "unknown",
    project: projectDir,
    summary,
    bytes: Buffer.byteLength(JSON.stringify(candidate)),
    storage: "db",
    rev: outcome.rev,
  };
  /*
   * 审计与 IAM 写不做同一事务：审计要求「先文件、后库」，文件无法随 SQL 回滚；
   * 放在同一事务里一旦库写失败，会留下「文件有、库没有且 IAM 已回滚」的幽灵记录。
   * 因此最终一致窗口 = 一次 SQL 往返（IAM 写已提交 → 审计库写）；库写失败照常抛出。
   */
  await appendAdminAudit(projectDir, audit, { db: options.db });
  if (options.invalidate) await options.invalidate();

  return { ok: true, status: 200, problems: [], summary, backup, audit, storage: "db", rev: outcome.rev };
}

/**
 * 从库里读当前授权（管理页/CLI/驾驶舱共用）。
 *
 * 与 `readIam` 同形状：没有行（未引导）→ `iam: undefined`（不是空对象——空对象会被
 * 误当成「一份授权」）；校验问题照样随内容返回（页面要能显示「库里的授权坏了」）。
 */
export async function readIamFromDb(db: SqlDatabase): Promise<IamReadResult> {
  let row: Awaited<ReturnType<typeof readIamStateRow>>;
  try {
    row = await readIamStateRow(db);
  } catch (error) {
    return { ok: false, status: 500, problems: [`IAM 授权库读取失败：${error instanceof Error ? error.message : String(error)}`] };
  }
  if (!row) return { ok: true, status: 200, problems: [], iam: undefined };
  if (!row.json || typeof row.json !== "object" || Array.isArray(row.json)) {
    return { ok: false, status: 500, problems: ["IAM 授权库当前行不是对象"], iam: undefined };
  }
  const problems = validateIamAuth(row.json);
  return {
    ok: true,
    status: 200,
    problems,
    iam: row.json as IamFile,
    summary: problems.length === 0 ? summarizeIam(undefined, row.json as IamFile) : undefined,
  };
}
