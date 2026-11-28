/**
 * 权限矩阵的行装配（AGENTS.md 2.3 v2.6①：三类对象分开表达，不混成「页面 × 动作」一张表）。
 *
 * 单独一个文件而不是继续长在 `cockpitData.ts` 里：矩阵这件事的**判据**比读取更重
 * （可写性、数据范围、通配授予），混在一起会让「矩阵为什么这一格不能勾」无处可解释。
 *
 * 三条纪律：
 *   1. **矩阵是视图，不是第二套存储**（窄例外 5③）：每格的授予与 `dataScope` 都从
 *      `.modu/iam.json` 的 `rolePermissions` 读出来，这里不新增任何授权语义。
 *   2. **权限码只由 core 的构造器生成**：`pagePermission()` / `resourcePermission()`
 *      （`packages/core/src/iam/model.ts`），不在这里拼字符串——拼出来的码和应用侧
 *      判定的码差一个字就会「勾了却没生效」。
 *   3. **可写性判据复用现有实现**：`WRITABLE_DATA_SOURCE_KINDS`
 *      （`packages/core/src/datasources/operations.ts`，**只读引用**）+ `writable` /
 *      `readOnly` / `writableResources`，与 `dataProxy.write()` 的写网关同一套；
 *      这里不另立一个「什么算可写数据源」的标准。
 */
import { pagePermission, resourcePermission } from "@modu/core/iam/model.ts";
import { WRITABLE_DATA_SOURCE_KINDS } from "@modu/core/datasources/operations.ts";
import { MODEL_APP_SCHEMA } from "@modu/core/models/types.ts";
import {
  SYSTEM_PERMISSIONS,
  SYSTEM_SECTION_LABEL,
  SYSTEM_SECTIONS,
  SYSTEM_WRITE_PERMISSIONS,
} from "@modu/core/system/types.ts";
import type { CockpitDataScope, CockpitMatrixCell, CockpitMatrixRow } from "@modu/core/cockpit/types.ts";

type Json = Record<string, unknown>;

/** 与 core `DATA_SCOPES` 同集合（verify:changeset 逐字比对，不一致就红） */
const VALID_SCOPES: string[] = ["self", "own_org", "own_org_subtree", "tenant", "custom"];

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asArray(value: unknown): Json[] {
  return Array.isArray(value) ? (value.filter((item) => item && typeof item === "object") as Json[]) : [];
}

/**
 * 授予里的权限码字段名归一。
 *
 * 仓库里有两种写法：core 的 IAM 模型/种子/文档 §4.2 用 `permissionCode`，
 * 而 sidecar 与 `iamWrite` 的历史校验读 `permission`。矩阵若只认其中一个，
 * 症状是「文件里明明授了权、矩阵显示全没授」——所以读的时候两个都认，
 * **写的时候只写规范名 `permissionCode`**（见 pages/cockpit/permissions.tsx 的候选装配）。
 */
export function grantCode(grant: Json): string {
  return str(grant.permissionCode) || str(grant.permission);
}

/** 授予里的数据范围：非法值不当成档位（宁可显示「未设档」也不替用户编一个） */
export function grantScope(grant: Json): CockpitDataScope | undefined {
  const scope = str(grant.dataScope);
  return VALID_SCOPES.includes(scope) ? (scope as CockpitDataScope) : undefined;
}

export function grantScopeOrgIds(grant: Json): string[] {
  const raw = grant.scopeOrgIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item !== "");
}

/** 一个角色对某个权限码的格子：逐条授予优先，其次看通配 `*`（超管） */
export function cellOf(grants: Json[], roleId: string, permission: string): CockpitMatrixCell {
  const hit = grants.find((grant) => str(grant.roleId) === roleId && grantCode(grant) === permission);
  if (hit) {
    const scope = grantScope(hit);
    const orgIds = grantScopeOrgIds(hit);
    return {
      granted: true,
      ...(scope ? { dataScope: scope } : {}),
      ...(scope === "custom" || orgIds.length > 0 ? { scopeOrgIds: orgIds } : {}),
    };
  }
  const wildcard = grants.some((grant) => str(grant.roleId) === roleId && grantCode(grant) === "*");
  return { granted: wildcard, wildcard };
}

// ------------------------------------------------------------------ 资源候选

/** 矩阵里的一个可授权资源（`<schema>.<table>` 形态，与 runtime 的 `modu.resource.*` 同 id） */
export interface MatrixResource {
  /** 资源 id：`<schema>.<table>` */
  id: string;
  label: string;
  /** 来源标记（`resources.json` / `models.json`），进 tooltip 用 */
  source: "resource" | "model";
  /** 项目模型声明的表（models.json）：宿主是服务端项目库，页面写走的也是它 */
  fromModels?: boolean;
}

/**
 * 可授权资源 = `.modu/resources.json`（显式生成的资源页）∪ `.modu/models.json`（项目模型表）。
 *
 * 为什么两个都要：`resources.json` 是低码资源页的配置（`id = schema.table`），
 * 而模型 DSL 的表同样经代理通道读写（资源 id 为 `modu_app.<table>`，见
 * `packages/core/src/models/types.ts`）。只读其一的矩阵会漏掉一半的可授权对象，
 * 表现是「模型表能查却不能授权」。同 id 出现两次时保留资源页那条（label 更贴人话）。
 */
export function resourceCandidates(input: { resources: unknown; models: unknown }): MatrixResource[] {
  const out: MatrixResource[] = [];
  const seen = new Set<string>();

  for (const entry of asArray(input.resources)) {
    const schema = str(entry.schema);
    const table = str(entry.table);
    const id = str(entry.id) || (schema && table ? `${schema}.${table}` : table);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: str(entry.label) || id, source: "resource" });
  }

  for (const entry of asArray(input.models)) {
    const table = str(entry.table) || str(entry.id);
    if (!table) continue;
    const id = table.includes(".") ? table : `${MODEL_APP_SCHEMA}.${table}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: str(entry.title) || str(entry.id) || id, source: "model", fromModels: true });
  }

  return out.sort((left, right) => left.id.localeCompare(right.id));
}

/** 项目里的数据源描述符（只取判据用得上的字段） */
export interface MatrixDatasource {
  id: string;
  kind: string;
  readOnly: boolean;
  enabled: boolean;
  writable: boolean;
  writableResources?: string[];
  resources: string[];
  schemas: string[];
  baseUrl: string;
}

export function datasourceDescriptors(raw: unknown): MatrixDatasource[] {
  return asArray(raw).map((entry) => {
    const writableResources = Array.isArray(entry.writableResources)
      ? entry.writableResources.filter((item): item is string => typeof item === "string")
      : undefined;
    return {
      id: str(entry.id, "?"),
      kind: str(entry.kind, "?"),
      readOnly: entry.readOnly === true,
      enabled: entry.enabled !== false,
      writable: entry.writable === true,
      ...(writableResources ? { writableResources } : {}),
      resources: Array.isArray(entry.resources)
        ? entry.resources.filter((item): item is string => typeof item === "string")
        : [],
      schemas: Array.isArray(entry.schemas)
        ? entry.schemas.filter((item): item is string => typeof item === "string")
        : [],
      baseUrl: str(entry.baseUrl),
    };
  });
}

/** 服务端项目库宿主（与 `dataProxy.isProjectDbSource` 同判法）：pglite，或无 baseUrl 的 proxy */
function isProjectDbSource(source: MatrixDatasource): boolean {
  return source.kind === "pglite" || (source.kind === "proxy" && source.baseUrl === "");
}

/** 这个数据源能不能承载该资源 */
function servesResource(source: MatrixDatasource, resource: MatrixResource): boolean {
  if (!source.enabled) return false;
  if (source.resources.includes(resource.id)) return true;
  if (resource.fromModels) return isProjectDbSource(source);
  const schema = resource.id.includes(".") ? resource.id.split(".")[0]! : "";
  return schema !== "" && source.schemas.includes(schema);
}

export interface ResourceWriteVerdict {
  writable: boolean;
  reason: string;
}

/**
 * 该资源当前能不能被授权「写」。
 *
 * 判定顺序与 `dataProxy.write()` 一致（宿主 → kind 白名单 → readOnly → writable → 写白名单）：
 * 矩阵里能勾的格必须等于运行时真能写的资源，否则「授了 update 却被 403」是矩阵在骗人。
 */
export function resourceWriteVerdict(resource: MatrixResource, sources: MatrixDatasource[]): ResourceWriteVerdict {
  const owners = sources.filter((source) => servesResource(source, resource));
  if (owners.length === 0) {
    return {
      writable: false,
      reason:
        resource.fromModels
          ? "没有承载项目库（kind=pglite）的数据源声明：这张表目前没有服务端写通道"
          : `没有数据源声明承载 ${resource.id}（描述符的 resources/schemas 里都没有它）`,
    };
  }
  for (const owner of owners) {
    if (!(WRITABLE_DATA_SOURCE_KINDS as ReadonlySet<string>).has(owner.kind)) {
      continue; // 接入类 kind 一律只读（铁律 2 v2.5），换个宿主源再看
    }
    if (owner.readOnly) return { writable: false, reason: `数据源 ${owner.id} 标了 readOnly（只读拦截）` };
    if (!owner.writable) {
      return { writable: false, reason: `数据源 ${owner.id} 未显式开启写白名单（writable: true，铁律 2 服务端形态）` };
    }
    if (owner.writableResources && !owner.writableResources.includes(resource.id)) {
      return { writable: false, reason: `资源 ${resource.id} 不在数据源 ${owner.id} 的 writableResources 白名单` };
    }
    return { writable: true, reason: `数据源 ${owner.id}（${owner.kind}）已开写白名单` };
  }
  const kinds = [...new Set(owners.map((owner) => owner.kind))].join("/");
  return { writable: false, reason: `宿主数据源 kind=${kinds} 不在可写 kind 白名单（mock/pglite/proxy）` };
}

// ------------------------------------------------------------------ 行装配

export interface MatrixInput {
  pages: Array<{ id: string; title: string }>;
  roleIds: string[];
  /** `.modu/iam.json` 的 `rolePermissions` 原文 */
  grants: Json[];
  resources: MatrixResource[];
  /** 数据源描述符（可写性判据的输入） */
  datasources: MatrixDatasource[];
}

function rowOf(
  input: MatrixInput,
  permission: string,
  label: string,
  kind: CockpitMatrixRow["kind"],
  action: CockpitMatrixRow["action"],
  extra: { object?: string; orchestratable: boolean; writable?: boolean; writeHint?: string },
): CockpitMatrixRow {
  return {
    permission,
    label,
    kind,
    action,
    orchestratable: extra.orchestratable,
    ...(extra.object ? { object: extra.object } : {}),
    ...(extra.writable === undefined ? {} : { writable: extra.writable }),
    ...(extra.writeHint ? { writeHint: extra.writeHint } : {}),
    roles: Object.fromEntries(input.roleIds.map((roleId) => [roleId, cellOf(input.grants, roleId, permission)])),
  };
}

/**
 * 三类对象的行：页面可见性 → 数据源资源动作（read/update 分开成格）→ 系统页动作。
 *
 * 不生成 delete 类（v2.6②：写网关开放前不授予不可执行的动作）；
 * 不含 `modu.studio.access`（v2.6③：平台准入码不进项目矩阵）。
 */
export function buildMatrixRows(input: MatrixInput): CockpitMatrixRow[] {
  const rows: CockpitMatrixRow[] = [];

  for (const page of input.pages) {
    const permission = pagePermission(page.id, "read");
    rows.push(rowOf(input, permission, page.title, "page", "read", { object: page.id, orchestratable: true }));
  }

  for (const resource of input.resources) {
    const verdict = resourceWriteVerdict(resource, input.datasources);
    rows.push(
      rowOf(input, resourcePermission(resource.id, "read"), `${resource.label} · 查看`, "resource", "read", {
        object: resource.id,
        orchestratable: false,
      }),
    );
    // update 与 read 分开成两行（格）：能看 ≠ 能改，这是铁律 2 在矩阵里的形状
    rows.push(
      rowOf(input, resourcePermission(resource.id, "update"), `${resource.label} · 编辑`, "resource", "update", {
        object: resource.id,
        orchestratable: false,
        writable: verdict.writable,
        ...(verdict.writable ? {} : { writeHint: verdict.reason }),
      }),
    );
  }

  /*
   * 平台管理五页：**可授权、不可编排**（spec 化的有界例外，任务卡 §2.1 影响 4）。
   * 审计只有读码（`SYSTEM_WRITE_PERMISSIONS.audit` 与读码同值 = 这一面没有写动作），
   * 所以不重复摆一行假写码。
   */
  for (const section of SYSTEM_SECTIONS) {
    rows.push(
      rowOf(input, SYSTEM_PERMISSIONS[section], `平台管理 · ${SYSTEM_SECTION_LABEL[section]}（读）`, "config", "read", {
        orchestratable: false,
      }),
    );
    const write = SYSTEM_WRITE_PERMISSIONS[section];
    if (write !== SYSTEM_PERMISSIONS[section]) {
      rows.push(
        rowOf(input, write, `平台管理 · ${SYSTEM_SECTION_LABEL[section]}（维护）`, "config", "write", {
          orchestratable: false,
        }),
      );
    }
  }

  return rows;
}
