/**
 * 系统骨架（菜单 / 字典）在**服务端**的业务规则与端点（N 卡 A3）。
 *
 * 为什么这一段必须搬：菜单与字典的不变式是**跨表的命令式逻辑**——
 * 删字典要级联删项、改字典值等于删旧插新（值本身参与唯一键）、内置项要拦、
 * 每次写都要追加一条审计。声明式的 PageSpec 表达不了这些，而放在浏览器里
 * 就等于「每个浏览器一套字典」。所以规则留在 core 的 `system/service.ts`（一份实现），
 * 执行者换成服务端连接，本文件只做三件事：
 *
 *   1. **载入 spec**（`.modu/system.json` → 合并 base → 校验），供菜单同步与内置判定；
 *   2. **补两条服务端专属不变式**：spec 声明过的字典是「内置」不可删；菜单只允许
 *      改展示属性（标题/图标/排序/可见性），路由与权限码归 spec。
 *   3. **纯函数 handler**：输入上下文 + 请求体 → 状态码 + 响应体，不绑 Fastify。
 *      理由与 `systemApi.ts` 相同：授权与负例必须能在不起真服务的环境里逐条断言。
 *
 * 归属（AGENTS 2.3 v2.7）：平台管理页是 spec 化的**有界例外**；这五个面留在骨架 React，
 * 数据源与写路径搬到服务端，不是改成 PageSpec。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { mergeSystemSpec, validateSystemSpec, type SystemSpec } from "@modu/core/system/spec.ts";
import { validatePassword } from "@modu/core/security/password.ts";
import { MenuRepository, repositories, type SystemDatabase } from "@modu/core/system/repository.ts";
import { systemMenuRows } from "@modu/core/system/menu.ts";
import { seedSystem, syncSystemMenus } from "@modu/core/system/seed.ts";
import {
  deleteDict,
  deleteDictItem,
  listDicts,
  saveDict,
  saveDictItem,
} from "@modu/core/system/service.ts";
import { isSuperAdmin, readIam } from "./iamWrite.ts";
import type { SystemDict, SystemResult } from "@modu/core/system/types.ts";

/** spec 载入结果（坏文件不抛：菜单页要能显示问题，而不是整页 500） */
export interface LoadedSpec {
  spec: SystemSpec;
  problems: string[];
  /** 文件存在与否（出厂不写 system.json 也是合法状态） */
  present: boolean;
}

export function loadSystemSpec(projectDir: string): LoadedSpec {
  const file = path.join(projectDir, ".modu", "system.json");
  let raw: unknown;
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      return {
        spec: mergeSystemSpec(undefined),
        problems: [`${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`],
        present: true,
      };
    }
  }
  const spec = mergeSystemSpec(raw);
  const verdict = validateSystemSpec(spec);
  return { spec, problems: verdict.errors, present: existsSync(file) };
}

export interface SkeletonList {
  menus: Array<{
    id: string;
    parentId: string | null;
    code: string;
    title: string;
    kind: "group" | "page" | "link";
    path?: string;
    icon?: string;
    permissionCode?: string;
    sort: number;
    visible: boolean;
  }>;
  dicts: SystemDict[];
  specProblems: string[];
  /** spec 声明过的字典 code（内置，不可删） */
  builtinDicts: string[];
}

/** 读菜单与字典（一次往返，页面刷新用） */
export async function listSkeleton(db: SystemDatabase, projectDir: string): Promise<SkeletonList> {
  const loaded = loadSystemSpec(projectDir);
  const [menus, dicts] = await Promise.all([new MenuRepository(db).list(), listDicts(db)]);
  return {
    menus: menus.map((row) => ({
      id: row.id,
      parentId: row.parentId,
      code: row.code,
      title: row.title,
      kind: row.kind,
      path: row.path,
      icon: row.icon,
      permissionCode: row.permissionCode,
      sort: row.sort,
      visible: row.visible,
    })),
    dicts,
    specProblems: loaded.problems,
    builtinDicts: loaded.spec.dictionaries.map((item) => item.code),
  };
}

/**
 * 按 spec 同步骨架导航。
 *
 * 「同步」= 用 spec 的声明覆盖菜单表的展示属性。这是一次**有意的覆盖**：
 * 菜单页允许改标题/排序/可见性（存数据库），但那只是运行时投影；spec 才是配置源
 * （可 git、可评审）。清掉 spec 之外的陈旧条目同理——某分区从 spec 删掉了，
 * 侧栏就不该还挂着它。
 */
export async function syncMenusFromSpec(
  db: SystemDatabase,
  spec: SystemSpec,
  actor: string,
): Promise<number> {
  const rows = systemMenuRows(spec);
  const keep = new Set(rows.map((row) => row.id));
  const menus = new MenuRepository(db);
  const current = await menus.list();
  for (const row of current) {
    if (!keep.has(row.id)) await menus.delete(row.id);
  }
  for (const row of rows) await menus.upsert(row);
  await repositories(db).audit.append({
    actor,
    action: "system.menu.sync",
    entity: "system",
    detail: { menus: rows.length, removed: current.filter((row) => !keep.has(row.id)).length },
  });
  return rows.length;
}

/**
 * 菜单微调：只允许改**展示属性**。
 *
 * 为什么不让改 path / permissionCode / code：这三样是路由与权限的引用键。
 * 允许在界面上改它们，等于允许静默改变「谁能看到哪个页面」——要改就改 spec。
 */
export async function patchMenu(
  db: SystemDatabase,
  id: string,
  changes: { title?: string; sort?: number; visible?: boolean; icon?: string },
  actor: string,
): Promise<SystemResult> {
  const menus = new MenuRepository(db);
  const current = (await menus.list()).find((row) => row.id === id);
  if (!current) return { ok: false, error: "NOT_FOUND", message: `菜单不存在：${id}` };

  const clean: { title?: string; sort?: number; visible?: boolean; icon?: string } = {};
  if (typeof changes.title === "string" && changes.title.trim()) clean.title = changes.title.trim();
  if (typeof changes.sort === "number" && Number.isFinite(changes.sort)) clean.sort = Math.trunc(changes.sort);
  if (typeof changes.visible === "boolean") clean.visible = changes.visible;
  if (typeof changes.icon === "string") clean.icon = changes.icon.trim() || undefined;
  if (Object.keys(clean).length === 0) {
    return { ok: false, error: "INVALID_INPUT", message: "没有可改的字段（只允许 title / sort / visible / icon）" };
  }

  await menus.update(id, clean);
  await repositories(db).audit.append({
    actor,
    action: "menu.update",
    entity: "menu",
    entityId: id,
    detail: clean,
  });
  return { ok: true };
}

/** spec 声明过的字典 = 内置：不可删（可改名/改项），否则下次播种又会长回来 */
export function isBuiltinDict(spec: SystemSpec, code: string): boolean {
  return spec.dictionaries.some((item) => item.code === code);
}

/**
 * 启动期铺底：按 spec 补字典与骨架菜单（幂等，不覆盖用户改过的值）。
 *
 * 账号与角色**不在这里**：它们的事实源是 `.modu/iam.json`（见 `iamMigrate.ts`）。
 * 这里只做「配置投影」——出厂字典、骨架导航。
 */
export async function ensureSkeletonSeeded(
  db: SystemDatabase,
  projectDir: string,
  actor = "system",
): Promise<{ dicts: number; items: number; menus: number; specProblems: string[] }> {
  const loaded = loadSystemSpec(projectDir);
  const seeded = await seedSystem(db, loaded.spec, { actor });
  await syncSystemMenus(db, loaded.spec, { actor, audit: false });
  return { ...seeded, specProblems: loaded.problems };
}

// ---------------------------------------------------------------- 端点面

export interface SkeletonContext {
  db: SystemDatabase;
  projectDir: string;
  /** 已解析的操作者；undefined = 未认证 */
  actor?: string;
  /** 权限判定（casbin）。缺省时只有超管能写——宁严不宽。 */
  allow?: (permission: string, actor: string) => Promise<boolean>;
  /** super_admin 判定（由当前 iam.json 决定；用于「没有权限码也能管」的引导期） */
  isSuperAdmin?: (actor: string) => boolean;
  /**
   * 当前授权快照（file / db 同一来源；由宿主从统一加载器取）。
   * `undefined` = 宿主没提供（回落读 iam.json，仅供旧调用点/门禁）；`null` = 当前没有授权。
   * 口令端点用它判「用户存在」，避免 db 模式下拿一份运行期没用的 iam.json 做判断。
   */
  iam?: { users: Array<{ id?: unknown }> } | null;
  /**
   * 设置口令（服务端 scrypt 凭据表）；缺省表示当前宿主没提供凭据能力。
   * `forceChange` 由调用方给：管理员重置 = true（对方下次登录必须改），
   * 用户自助改密 = false（改完就清标记）。
   */
  setPassword?: (userId: string, password: string, options?: { forceChange?: boolean }) => Promise<void>;
}

export interface HandlerReply {
  status: number;
  body: unknown;
}

const unauthenticated = (): HandlerReply => ({
  status: 401,
  body: { error: "UNAUTHENTICATED", message: "需要登录身份（缺少或无法验证 Authorization）" },
});

const forbidden = (permission: string): HandlerReply => ({
  status: 403,
  body: { error: "FORBIDDEN", message: `当前身份没有 ${permission}（平台管理页的授权走 IAM，不走页面开关）` },
});

function fromResult(result: SystemResult<unknown>): HandlerReply {
  if (result.ok) return { status: 200, body: { ok: true, value: result.value } };
  const status =
    result.error === "NOT_FOUND" ? 404 : result.error === "PROTECTED" || result.error === "IN_USE" ? 409 : 400;
  return { status, body: { ok: false, error: result.error, message: result.message } };
}

/**
 * 授权判定：**超管或持有对应权限码**。
 *
 * 为什么允许超管兜底：刚引导的项目里 `iam.json` 往往还没有 `modu.system.*` 这些码，
 * 纯按码判定会让管理页第一次打开就全 403——而超管本来就是「能改授权的人」，
 * 让他能用是最小惊讶。反过来只按超管判定又会把已授过码的实施人员挡在外面，
 * 所以是「或」而不是「等于」。
 */
async function authorized(ctx: SkeletonContext, permission: string): Promise<boolean> {
  if (!ctx.actor) return false;
  if (ctx.isSuperAdmin?.(ctx.actor)) return true;
  if (!ctx.allow) return false;
  try {
    return await ctx.allow(permission, ctx.actor);
  } catch {
    return false;
  }
}

export async function handleSkeletonGet(ctx: SkeletonContext): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.dict.read"))) return forbidden("modu.system.dict.read");
  const loaded = loadSystemSpec(ctx.projectDir);
  const list = await listSkeleton(ctx.db, ctx.projectDir);
  return {
    status: 200,
    body: {
      ok: true,
      ...list,
      // spec 坏了照样返回数据：菜单/字典是运行时事实，坏的是声明，页面要能同时看到两者
      specProblems: loaded.problems,
    },
  };
}

export async function handleMenuPatch(
  ctx: SkeletonContext,
  id: string,
  changes: { title?: string; sort?: number; visible?: boolean; icon?: string },
): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.menu.write"))) return forbidden("modu.system.menu.write");
  return fromResult(await patchMenu(ctx.db, id, changes, ctx.actor));
}

export async function handleMenuSync(ctx: SkeletonContext): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.menu.write"))) return forbidden("modu.system.menu.write");
  const loaded = loadSystemSpec(ctx.projectDir);
  if (loaded.problems.length > 0) {
    return { status: 400, body: { ok: false, error: "INVALID_INPUT", message: "spec 校验不通过，先修 .modu/system.json", problems: loaded.problems } };
  }
  const count = await syncMenusFromSpec(ctx.db, loaded.spec, ctx.actor);
  return { status: 200, body: { ok: true, value: count } };
}

export async function handleDictSave(
  ctx: SkeletonContext,
  input: { code: string; name: string; description?: string; status?: "active" | "disabled" },
  originalCode?: string,
): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.dict.write"))) return forbidden("modu.system.dict.write");
  const loaded = loadSystemSpec(ctx.projectDir);
  // 内置字典可以改名，但不能改 code（改 code 等于把一个内置字典改名成业务字典，播种会重建原 code）
  if (originalCode && originalCode !== input.code && isBuiltinDict(loaded.spec, originalCode)) {
    return { status: 409, body: { ok: false, error: "PROTECTED", message: `字典 ${originalCode} 是内置字典，标识不可修改` } };
  }
  return fromResult(await saveDict(ctx.db, input, { actor: ctx.actor, originalCode }));
}

export async function handleDictDelete(ctx: SkeletonContext, code: string): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.dict.write"))) return forbidden("modu.system.dict.write");
  const loaded = loadSystemSpec(ctx.projectDir);
  if (isBuiltinDict(loaded.spec, code)) {
    return { status: 409, body: { ok: false, error: "PROTECTED", message: `字典 ${code} 由 spec 声明为内置字典，不可删除` } };
  }
  return fromResult(await deleteDict(ctx.db, code, { actor: ctx.actor }));
}

export async function handleDictItemSave(
  ctx: SkeletonContext,
  dictCode: string,
  input: { value: string; label: string; color?: string; sort?: number; status?: "active" | "disabled" },
  originalValue?: string,
): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.dict.write"))) return forbidden("modu.system.dict.write");
  return fromResult(await saveDictItem(ctx.db, dictCode, input, { actor: ctx.actor, originalValue }));
}

export async function handleDictItemDelete(
  ctx: SkeletonContext,
  dictCode: string,
  value: string,
): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.dict.write"))) return forbidden("modu.system.dict.write");
  return fromResult(await deleteDictItem(ctx.db, dictCode, value, { actor: ctx.actor }));
}

/**
 * 设置口令（`PUT /api/system/users/:id/credential`）。
 *
 * 为什么单独一个端点：`iam.json` 永不含 `passwordHash`（studio-scope §1b），
 * 摘要进服务端 `modu_auth_credential`（scrypt）。把口令混进「保存用户」的整份
 * IAM 替换里，会让口令经过一整份授权文件的 JSON 往返，还会在无变化时被静默丢掉。
 *
 * **管理员重置 = 强制对方下次登录改口令**（2026-11-11 P2 接线）：这条口令是管理员
 * 定的、管理员知道，用户必须换掉。标记写在 `modu_auth_credential.must_change_password`，
 * 登录时带回前端，用户自助改密（`PUT /api/auth/password`）在同一次写里清掉。
 */
export async function handleCredentialPut(
  ctx: SkeletonContext,
  userId: string,
  input: { password?: string },
): Promise<HandlerReply> {
  if (!ctx.actor) return unauthenticated();
  if (!(await authorized(ctx, "modu.system.user.write"))) return forbidden("modu.system.user.write");
  if (!ctx.setPassword) {
    return { status: 501, body: { ok: false, error: "UNSUPPORTED", message: "当前宿主没有凭据存储（需要 serve 运行）" } };
  }
  const iam = ctx.iam !== undefined ? ctx.iam : (readIam(ctx.projectDir).iam ?? null);
  if (!iam) {
    return { status: 409, body: { ok: false, error: "IAM_NOT_BOOTSTRAPPED", message: "项目还没有 IAM 授权（优先走 modu admin iam set 引导）" } };
  }
  if (!iam.users.some((user) => String(user.id) === userId)) {
    return { status: 404, body: { ok: false, error: "NOT_FOUND", message: `IAM 里没有用户 ${userId}（先保存用户，再设口令）` } };
  }
  const password = String(input.password ?? "");
  // 强度用 core 的同一把尺（原来这里写死 `length < 6`，与 validatePassword 是两份真相）
  const invalid = validatePassword(password);
  if (invalid) {
    return { status: 400, body: { ok: false, error: "INVALID_INPUT", message: invalid } };
  }
  await ctx.setPassword(userId, password, { forceChange: true });
  return { status: 200, body: { ok: true, mustChangePassword: true } };
}

/** 由 main.ts 组装上下文时用：从项目目录判超管 */
export function superAdminProbe(projectDir: string): (actor: string) => boolean {
  return (actor: string) => {
    const read = readIam(projectDir);
    return read.iam ? isSuperAdmin(read.iam, actor) : false;
  };
}
