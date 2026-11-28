/**
 * `system.json` 的「陈旧全量拷贝」检测与剥离（N 卡 R0 / M 卡 P1）。
 *
 * 背景：`scaffold` 曾经把 `defaultSystemSpec()` 整个写进新项目。后果不是「文件大」，
 * 而是**把当前版本的 base 冻结进项目**——`mergeSystemSpec` 按 id 合并、项目值优先，
 * 于是平台后来修了某个页面的图标/标题/内置字典，历史项目永远拿不到。
 *
 * 本模块只做一件事：把「与 base 逐字段全等」的条目识别出来，告诉调用方
 * 「这几条其实是拷贝，不是定制」，并给出剥离后的纯差异。
 *
 * 为什么不用 JSON.stringify 直接比：字段顺序不同就会误判为「有定制」，
 * 而这里最怕的就是**漏判**（漏判 = 该剥的没剥，漂移继续存在）。
 */
import { defaultSystemSpec, type SystemSpec } from "./spec.ts";

/** 递归排序键后再序列化：同一份配置的不同书写顺序必须得到同一字符串 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value ?? null));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = sortValue(record[key]);
    return sorted;
  }
  return value;
}

/** 深比较（与字段书写顺序无关） */
export function stableEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

export interface StripResult {
  /** 剥离后的纯差异（可直接写回 `.modu/system.json`） */
  spec: Partial<SystemSpec>;
  /** 被人话描述的全等条目（空数组 = 文件本来就是纯差异） */
  stripped: string[];
}

/**
 * 剥掉与 base 全等的条目。
 *
 * - 缺省（`raw` 为空）→ 返回 `{ version: 1 }`
 * - 项目自有、base 里没有的条目 → 保留（那是真定制，比如新增字典）
 * - 只比「能被合并的键」：title / pages / dictionaries / seed.roles / seed.users
 */
export function stripBaseEntries(raw: unknown): StripResult {
  const base = defaultSystemSpec();
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<SystemSpec>;
  const stripped: string[] = [];
  const spec: Partial<SystemSpec> = { version: 1 };

  // 其余顶层键（现在/将来的扩展字段）：用户数据，原样保留，绝不触碰——
  // 剥离只针对「能被合并的键」，未知键不在合并语义里，动了就是丢用户数据
  for (const [key, value] of Object.entries(input)) {
    if (key !== "version" && key !== "title" && key !== "pages" && key !== "dictionaries" && key !== "seed") {
      (spec as Record<string, unknown>)[key] = value;
    }
  }

  if (typeof input.title === "string" && input.title.trim() !== "") {
    if (input.title === base.title) stripped.push(`title（= 平台默认「${base.title}」）`);
    else spec.title = input.title;
  }

  if (Array.isArray(input.pages)) {
    const baseById = new Map(base.pages.map((page) => [page.id, page]));
    const kept = input.pages.filter((page) => {
      const reference = baseById.get(page?.id);
      if (reference && stableEqual(reference, page)) {
        stripped.push(`pages.${page.id}（与平台默认全等）`);
        return false;
      }
      return true;
    });
    if (kept.length > 0) spec.pages = kept;
  }

  if (Array.isArray(input.dictionaries)) {
    const baseByCode = new Map(base.dictionaries.map((dict) => [dict.code, dict]));
    const kept = input.dictionaries.filter((dict) => {
      const reference = baseByCode.get(dict?.code);
      if (reference && stableEqual(reference, dict)) {
        stripped.push(`dictionaries.${dict.code}（与平台默认全等）`);
        return false;
      }
      return true;
    });
    if (kept.length > 0) spec.dictionaries = kept;
  }

  const seed = input.seed;
  if (seed && typeof seed === "object") {
    const keptSeed: SystemSpec["seed"] = { roles: [], users: [] };
    if (Array.isArray(seed.roles)) {
      const baseByCode = new Map(base.seed.roles.map((role) => [role.code, role]));
      keptSeed.roles = seed.roles.filter((role) => {
        const reference = baseByCode.get(role?.code);
        if (reference && stableEqual(reference, role)) {
          stripped.push(`seed.roles.${role.code}（与平台默认全等）`);
          return false;
        }
        return true;
      });
    }
    if (Array.isArray(seed.users)) {
      const baseByName = new Map(base.seed.users.map((user) => [user.username, user]));
      keptSeed.users = seed.users.filter((user) => {
        const reference = baseByName.get(user?.username);
        if (reference && stableEqual(reference, user)) {
          stripped.push(`seed.users.${user.username}（与平台默认全等）`);
          return false;
        }
        return true;
      });
    }
    // 只落**非空**数组：剥空的一侧整个键省略（落 `"roles": []` 会被读成「显式清空」，
    // 与「这是与 base 全等的拷贝、剥掉不改变生效配置」的剥离语义矛盾）
    const nextSeed: Record<string, unknown> = {};
    if (keptSeed.roles.length > 0) nextSeed.roles = keptSeed.roles;
    if (keptSeed.users.length > 0) nextSeed.users = keptSeed.users;
    if (Object.keys(nextSeed).length > 0) spec.seed = nextSeed as SystemSpec["seed"];
  }

  return { spec, stripped };
}
