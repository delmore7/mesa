/**
 * 数据范围 → 三数据源适配器（enterprise-hardening.md §1.2）。
 *
 * 语义源是 `iam/model.ts` 的 `scopeFilter()`（`ScopeFilter {orgIds, ownerOnly}`，铁律 7 唯一判定入口）。
 * 本文件把它规范成**条件中间表示** `ScopeCondition[]`，再适配到三条通道：
 *   - PG：`pgWhere()` → SQL 片段 + 参数（数据库执行）；
 *   - Mock：`applyScopeConditions()` → 行过滤（纯函数；同时也是服务端数据代理的参考实现）；
 *   - REST：`restScopeQuery()` → 可序列化 JSON（简单 REST 约定无行级下推，由服务端数据代理执行——
 *     浏览器直连 REST 时行级范围本就不可下推，这是铁律 7「唯一路线是服务端下推」的推论）。
 *
 * 验收：`npm run verify:scope`（PGlite 真跑）断言 PG 与 Mock 在行集上逐例等价。
 */
import { scopeFilter, type IamOrg, type ScopeContext, type ScopeFilter } from "./model.ts";

export type ScopeCondition =
  | { kind: "orgIn"; field: string; values: string[] }
  | { kind: "ownerEq"; field: string; value: string }
  | { kind: "tenantEq"; field: string; value: string }
  | { kind: "memberOf"; field: string; table: string; fromField: string; toField: string; value: string }
  | { kind: "constFalse" };

export interface ScopeFieldOptions {
  /** 行上的组织字段（默认 org_id） */
  orgField: string;
  /** 行上的属主字段（默认 owner_id） */
  ownerField: string;
  /** 当前用户 id（self 档必需；缺失 = 什么都看不到） */
  userId?: string;
  /** 多租户（P2#13）：设置即注入 tenantEq 条件（默认字段 tenant_id） */
  tenantId?: string;
  tenantField?: string;
}

/** ScopeFilter → 规范化条件。orgIds=[] 或 self 无 userId → constFalse（什么都看不到，绝不能退化成不限制）。 */
export function toScopeConditions(filter: ScopeFilter, opts: ScopeFieldOptions): ScopeCondition[] {
  const out: ScopeCondition[] = [];
  if (opts.tenantId) {
    out.push({ kind: "tenantEq", field: opts.tenantField ?? "tenant_id", value: opts.tenantId });
  }
  if (filter.orgIds !== null) {
    if (filter.orgIds.length === 0) return [{ kind: "constFalse" }];
    out.push({ kind: "orgIn", field: opts.orgField, values: [...filter.orgIds] });
  }
  if (filter.ownerOnly) {
    if (!opts.userId) return [{ kind: "constFalse" }];
    out.push({ kind: "ownerEq", field: opts.ownerField, value: opts.userId });
  }
  return out;
}

/** 便捷入口：五档 scope → 条件（内部走 scopeFilter，语义单一来源） */
export function scopeConditionsFor(
  grant: { scope: Parameters<typeof scopeFilter>[0]; scopeOrgIds?: string[] },
  context: ScopeContext,
  orgs: IamOrg[],
  opts: ScopeFieldOptions,
): ScopeCondition[] {
  return toScopeConditions(scopeFilter(grant.scope, context, orgs, grant.scopeOrgIds), opts);
}

// ---------------------------------------------------------------- PG 适配

function pgIdent(field: string): string {
  return `"${field.replace(/"/g, '""')}"`;
}

/** PG WHERE 片段（数据库执行）；空条件 = TRUE（不限制） */
export function pgWhere(conditions: ScopeCondition[]): { sql: string; params: unknown[] } {
  if (conditions.some((item) => item.kind === "constFalse")) return { sql: "FALSE", params: [] };
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const item of conditions) {
    if (item.kind === "orgIn") {
      params.push(item.values);
      parts.push(`${pgIdent(item.field)} = any($${params.length}::text[])`);
    } else if (item.kind === "ownerEq" || item.kind === "tenantEq") {
      params.push(item.value);
      parts.push(`${pgIdent(item.field)} = $${params.length}`);
    }
  }
  return { sql: parts.length > 0 ? parts.join(" AND ") : "TRUE", params };
}

// ---------------------------------------------------------------- Mock / 数据代理适配（参考实现）

/** 行过滤（JS 语义的参考实现；服务端数据代理对任何数据源执行同一判定表） */
export function applyScopeConditions<T extends Record<string, unknown>>(rows: T[], conditions: ScopeCondition[]): T[] {
  if (conditions.some((item) => item.kind === "constFalse")) return [];
  return rows.filter((row) =>
    conditions.every((item) => {
      if (item.kind === "orgIn") return item.values.includes(String(row[item.field]));
      if (item.kind === "ownerEq" || item.kind === "tenantEq") return String(row[item.field]) === String(item.value);
      if (item.kind === "memberOf") return false; // 纯函数无法访问关系表；由服务端解析成 orgIn/constFalse
      return true;
    }),
  );
}

// ---------------------------------------------------------------- REST 适配（可序列化中间表示）

export type RestScopeCondition =
  | { kind: "orgIn"; field: string; values: string[] }
  | { kind: "ownerEq"; field: string; value: string }
  | { kind: "constFalse" };

/** REST 通道：输出与 PG/Mock **同一份**条件的可序列化形态，由服务端数据代理执行 */
export function restScopeQuery(conditions: ScopeCondition[]): RestScopeCondition[] {
  return conditions.map((item) => (item.kind === "constFalse" ? { kind: "constFalse" } : item) as RestScopeCondition);
}
