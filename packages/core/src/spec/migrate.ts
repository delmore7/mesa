/**
 * spec/物料的版本迁移与漂移检测（enterprise-hardening.md §4）。
 *
 * 平台升级（物料改名/props 变更/语义修正）面对的是**存量 spec**——规则层有失配检测
 * （OVERRIDE_TARGET_MISSING），页面层此前没有。本模块补齐：
 *   - **迁移**：代码里注册的、可 diff 的纯函数清单；`migrateSpec` 依序应用（幂等）；
 *     只做「机械可判定」的重写——涉及语义等价性的升级（如 $cond → $expr）不自动转换，
 *     留在漂移报告里人工处理（等价性不可判定，自动改写等于引入静默语义变更）。
 *   - **漂移检测**：`detectSpecDrift` 汇总 validateSpec 错误为结构化清单
 *     （未知物料/属性/算子 = 平台升级后存量 spec 的漂移信号）。
 */

import { validateSpec } from "./catalog.ts";
import type { PageSpecV2 } from "./types.ts";

export interface SpecMigration {
  id: string;
  title: string;
  /** 是否命中（幂等的关键：迁移后不再命中） */
  applies(spec: PageSpecV2): boolean;
  /** 返回迁移后的 spec（纯函数；不命中时不会被调用） */
  apply(spec: PageSpecV2): PageSpecV2;
}

const registry = new Map<string, SpecMigration>();

/** 注册迁移（重复 id 拒绝——与逻辑插件同一纪律：同一迁移只有一个权威实现） */
export function registerSpecMigration(migration: SpecMigration): void {
  if (registry.has(migration.id)) {
    throw new Error(`spec 迁移重复注册：${migration.id}`);
  }
  registry.set(migration.id, migration);
}

export function listSpecMigrations(): Array<{ id: string; title: string }> {
  return [...registry.values()].map(({ id, title }) => ({ id, title })).sort((a, b) => a.id.localeCompare(b.id));
}

export interface MigrateResult {
  spec: PageSpecV2;
  /** 应用过的迁移 id（按注册序） */
  applied: string[];
  /** 不需要迁移 = true（引用不换，调用方可据此跳过写回） */
  unchanged: boolean;
}

/** 依序应用全部命中迁移；幂等——迁移后的 spec 再次 migrate 必须不再命中任何迁移 */
export function migrateSpec(spec: PageSpecV2): MigrateResult {
  const applied: string[] = [];
  let current = spec;
  for (const migration of registry.values()) {
    if (migration.applies(current)) {
      current = migration.apply(current);
      applied.push(migration.id);
    }
  }
  return { spec: current, applied, unchanged: applied.length === 0 };
}

export interface DriftReport {
  issues: Array<{ at: string; message: string }>;
  /** validateSpec 零错误 = 无漂移 */
  clean: boolean;
}

/** 漂移检测：平台升级后存量 spec 的失配信号（未知物料/属性/动作/算子） */
export function detectSpecDrift(spec: PageSpecV2): DriftReport {
  const validation = validateSpec(spec) as { errors: string[] };
  return {
    issues: validation.errors.map((message) => ({ at: `spec:${spec.id}`, message })),
    clean: validation.errors.length === 0,
  };
}

// ---------------------------------------------------------------- 首个官方迁移

/** 判定一个值是否是 JSON-Pointer 风格的顶层键（/a 或 /a/b——初始 state 的历史写法） */
function isPointerKey(key: string): boolean {
  return key.startsWith("/") && key.length > 1;
}

/** 把 `"/a/b"` 形态的键写进嵌套对象（与 readPath 的解析语义一致：/a/b → a.b） */
function setNested(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split("/").filter(Boolean);
  let cursor = target;
  for (const segment of segments.slice(0, -1)) {
    if (cursor[segment] === undefined || typeof cursor[segment] !== "object" || cursor[segment] === null) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]!] = value;
}

/**
 * 迁移 001：state 指针风格键 → 嵌套键。
 *
 * 背景（SEMANTICS.md §1.2 陷阱 1）：历史 spec 的初始 state 常写成 `{ "/orgs": [] }`——
 * 而 readPath("/orgs") 解析的是嵌套键 `orgs`，指针键的初值**不可达**（值为 []/null 时恰好无害，
 * 放有意义的初值就是静默丢失）。本迁移把存量数据规范化为嵌套键，初值从此真正生效。
 */
export const statePointerKeysMigration: SpecMigration = {
  id: "state.pointer-keys",
  title: "state 指针风格键 → 嵌套键（初值不可达的历史写法）",
  applies(spec) {
    return Object.keys(spec.state ?? {}).some((key) => isPointerKey(key));
  },
  apply(spec) {
    const nested: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(spec.state ?? {})) {
      if (isPointerKey(key)) setNested(nested, key, value);
      else nested[key] = value;
    }
    return { ...spec, state: nested };
  },
};

registerSpecMigration(statePointerKeysMigration);
