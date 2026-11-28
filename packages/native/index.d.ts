/**
 * @modu/native 类型表面（与 @modu/core 的 TS 语义源逐一同名同参；parity 由 verify:native 守护）。
 * 条件中间表示与 TS 的 ScopeCondition/RestScopeCondition 联合类型同形（kind 判别字段）。
 */
export interface ScopeFilter {
  /** null = 不限制；[] = 什么都看不到 */
  orgIds: string[] | null;
  ownerOnly: boolean;
}

export interface ScopeContext {
  userId: string;
  orgId?: string;
  orgPath?: string;
}

/** 只需 id/path 两个字段（完整 IamOrg 对象可直接传入，多余字段被忽略） */
export interface IamOrgView {
  id: string;
  path: string;
}

export interface ScopeFieldOptions {
  orgField?: string;
  ownerField?: string;
  userId?: string;
  tenantId?: string;
  tenantField?: string;
}

export type ScopeCondition = Record<string, unknown>;
export type PgWhere = { sql: string; params: unknown[] };

export function scopeFilter(
  scope: string,
  context: ScopeContext,
  orgs: IamOrgView[],
  scopeOrgIds?: string[] | null,
): ScopeFilter;
export function toScopeConditions(filter: ScopeFilter, opts: ScopeFieldOptions): ScopeCondition[];
export function scopeConditionsFor(
  scope: string,
  context: ScopeContext,
  orgs: IamOrgView[],
  scopeOrgIds: string[] | null | undefined,
  opts: ScopeFieldOptions,
): ScopeCondition[];
export function pgWhere(conditions: ScopeCondition[]): PgWhere;
export function applyScopeConditions(rows: Record<string, unknown>[], conditions: ScopeCondition[]): Record<string, unknown>[];
export function restScopeQuery(conditions: ScopeCondition[]): ScopeCondition[];

// ---- 生成内核（grow.rs；TS 语义源 packages/core/src/grow/）----
export function growApp(schemas: unknown[], options?: Record<string, unknown>): Record<string, unknown>;
export function growPage(table: unknown, options?: Record<string, unknown>): Record<string, unknown>;
export function fingerprintSchemas(schemas: unknown[], dataSource: string): string;
export function fingerprintPage(page: Record<string, unknown>): string;
export function hashText(input: string): string;

// ---- license 基线（license.rs；Ed25519）----
export function licenseKeypairGenerate(): { publicKey: string; privateKey: string };
export function licenseSign(payload: string, privateKey: string): string;
export function licenseVerify(
  license: string,
  publicKey: string,
  nowIso: string,
): { ok: boolean; reason?: string; payload?: string };
