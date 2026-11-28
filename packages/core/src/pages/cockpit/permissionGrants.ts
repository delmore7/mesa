/**
 * 权限矩阵「勾选 → 候选 iam.json」的纯逻辑（R3 C1；AGENTS.md 2.3 v2.6①/v2.7）。
 *
 * 为什么把这段从 `permissions.tsx` 里拆出来，而且刻意不碰 React：
 * `verify:changeset` 要断言「页面勾选产出的那份提案能被 `iamWrite` 的唯一校验通过」——
 * 这条断言只能在 Node 脚本里跑这份逻辑（人肉点一遍等于没测）。留在 .tsx 里就只能
 * 在脚本里再抄一遍装配规则，而**抄的那一遍就是第二套事实**：加一档 dataScope 时
 * 页面会写、断言会红，或者反过来。
 *
 * 四条纪律：
 *   1. **矩阵是视图**（窄例外 5③）：基线只有 `iam.json` 一份，这里只存「与基线不同的格子」，
 *      撤销 = 删掉这条编辑，而不是「再写一份相反的值」。
 *   2. **写出的一律是规范形态** `{roleId, permissionCode, dataScope, scopeOrgIds?}`：
 *      仓库里历史上有 `{roleId, permission}`（`permission` 这个字段名运行时不读，见下），
 *      勾选产出的新授予必须走 `permissionCode`，否则提案落盘后「勾了却没生效」。
 *   3. **没被碰过的条目逐字透传**，包括 legacy 字段名：矩阵编辑的是「这一格」，
 *      顺手把整份文件的字段名规范化会连带改变那些格子的**运行时语义**
 *      （运行时读 `permissionCode`，legacy 的 `permission` 条目本来是不生效的）——
 *      那不是用户勾的东西，不该由这里替他们改。
 *   4. **不生成 delete 类权限码、不写平台准入码**：行的形状由服务端装配（`cockpitMatrix.ts`），
 *      这里只负责把格子状态拼回文件形态。
 */
import type { CockpitDataScope, CockpitMatrixRow, CockpitPermissions } from "../../cockpit/types.ts";
import { DATA_SCOPES, SCOPE_LABEL, SUPER_ADMIN_CODE } from "../../iam/model.ts";

/**
 * 勾选新授予时的缺省档位 = **运行时缺省**（`modu-server/src/auth.ts` 里 dataScope 缺省按
 * `tenant` 处理）。显式写它不改变可见行，只是把「隐式缺省」变成「看得见的配置」——
 * 这正是 v2.7 要的：提案里的每条授予都带 dataScope，审批人不用猜运行时怎么补。
 */
export const DEFAULT_DATA_SCOPE: CockpitDataScope = "tenant";

/** 一个格子（角色 × 权限码）的目标状态 */
export interface MatrixGrantEdit {
  roleId: string;
  permission: string;
  granted: boolean;
  dataScope: CockpitDataScope;
  scopeOrgIds: string[];
}

export type MatrixEdits = Map<string, MatrixGrantEdit>;

export function editKey(roleId: string, permission: string): string {
  return `${roleId}|${permission}`;
}

/** 这一格此刻的状态：有编辑用编辑，没编辑用快照基线（基线只有 iam.json 一份） */
export function cellState(row: CockpitMatrixRow, roleId: string, edits: MatrixEdits): MatrixGrantEdit {
  const stored = edits.get(editKey(roleId, row.permission));
  if (stored) return stored;
  const cell = row.roles[roleId];
  return {
    roleId,
    permission: row.permission,
    granted: Boolean(cell?.granted),
    dataScope: cell?.dataScope ?? DEFAULT_DATA_SCOPE,
    scopeOrgIds: cell?.scopeOrgIds ?? [],
  };
}

/** 与基线等价的编辑不算改动（撤销一次勾选不该留下一条「补了个隐式缺省」的假差异） */
function isNoop(row: CockpitMatrixRow, edit: MatrixGrantEdit): boolean {
  const cell = row.roles[edit.roleId];
  if (Boolean(cell?.granted) !== edit.granted) return false;
  if ((cell?.dataScope ?? DEFAULT_DATA_SCOPE) !== edit.dataScope) return false;
  const baseline = cell?.scopeOrgIds ?? [];
  return baseline.length === edit.scopeOrgIds.length && baseline.every((id, index) => id === edit.scopeOrgIds[index]);
}

/** 写一格（new 值与基线等价时删除这条编辑 = 自动撤销） */
export function withCellEdit(edits: MatrixEdits, row: CockpitMatrixRow, next: MatrixGrantEdit): MatrixEdits {
  const out = new Map(edits);
  const key = editKey(next.roleId, next.permission);
  if (isNoop(row, next)) out.delete(key);
  else out.set(key, next);
  return out;
}

/**
 * 这一格能不能被改；返回人读理由，`undefined` = 可以改。
 *
 * 三种锁定各有出处：超管按 code 判定（勾不勾都在）、通配 `*` 覆盖的格子没有逐条语义、
 * 资源 update 格在项目没开写通道时**不可执行**（v2.6②「不展示不可执行的动作」）。
 */
export function cellLock(row: CockpitMatrixRow, roleId: string, roleCode: string): string | undefined {
  if (roleCode === SUPER_ADMIN_CODE) return "超管按角色 code 判定，恒有全部权限：勾选不改变它";
  if (row.roles[roleId]?.wildcard) return "这一格来自通配 `*`（超管兜底），逐条勾选对它没有意义";
  if (row.kind === "resource" && row.action === "update" && row.writable === false) {
    return row.writeHint ?? "写通道未开：这个资源的「编辑」格不可勾";
  }
  return undefined;
}

/** 提案里的授予只带这一档需要的字段（非 custom 带 scopeOrgIds 是噪声，校验也不看） */
function canonicalGrant(edit: MatrixGrantEdit): Record<string, unknown> {
  return {
    roleId: edit.roleId,
    permissionCode: edit.permission,
    dataScope: edit.dataScope,
    ...(edit.dataScope === "custom" ? { scopeOrgIds: edit.scopeOrgIds } : {}),
  };
}

export interface CandidateIam {
  /** 候选 iam.json（完整文件：整体替换语义，没动的内容原样带回去） */
  iam: Record<string, unknown>;
  /** 人读差异行（提案的 diff 字段与确认框共用同一份，两处各写一套必然给出不同结论） */
  lines: string[];
}

/**
 * 把格子编辑拼回一份候选 `iam.json`。
 *
 * 权限码字段名在读取时两个都认（`permissionCode` 优先、legacy `permission` 兜底），
 * 与 `grantCode()`（服务端）同一判法——只认一个的症状是「文件里明明授了权、矩阵显示全没授」。
 * 写入只写 `permissionCode`。
 */
export function buildCandidateIam(permissions: CockpitPermissions, edits: MatrixEdits): CandidateIam {
  const base = permissions.iam ?? {};
  const original = Array.isArray(base.rolePermissions) ? ([...base.rolePermissions] as Record<string, unknown>[]) : [];
  const roleName = (roleId: string) => permissions.roles.find((role) => role.id === roleId)?.name ?? roleId;
  const lines: string[] = [];

  for (const edit of edits.values()) {
    const index = original.findIndex(
      (grant) =>
        String(grant?.roleId ?? "") === edit.roleId &&
        String(grant?.permissionCode ?? grant?.permission ?? "") === edit.permission,
    );
    const baselineCell = permissions.rows.find((row) => row.permission === edit.permission)?.roles[edit.roleId];
    const legacy = index >= 0 && original[index]?.permissionCode === undefined && original[index]?.permission !== undefined;

    if (!edit.granted) {
      if (index >= 0) {
        original.splice(index, 1);
        lines.push(`- ${roleName(edit.roleId)} → ${edit.permission}`);
      }
      continue;
    }
    const scopeText = SCOPE_LABEL[edit.dataScope] ?? edit.dataScope;
    if (index < 0) {
      original.push(canonicalGrant(edit));
      lines.push(`+ ${roleName(edit.roleId)} → ${edit.permission}（范围：${scopeText}）`);
      continue;
    }
    original[index] = canonicalGrant(edit);
    const from = baselineCell?.dataScope ? (SCOPE_LABEL[baselineCell.dataScope] ?? baselineCell.dataScope) : "（未设档，运行时按全部）";
    const note = legacy ? "；顺带把 legacy 字段名 permission 写成 permissionCode" : "";
    lines.push(`~ ${roleName(edit.roleId)} → ${edit.permission}（范围：${from} → ${scopeText}）${note}`);
  }

  return { iam: { ...base, rolePermissions: original }, lines };
}

/**
 * 提交前能在浏览器里发现的那几项（真正的校验在应用器里跑，这里不装）。
 *
 * `custom` 没带组织是**必被 `iamWrite` 拒**的一条，所以提前拦：让审批人看到
 * 「提案坏了」而不是看到「提交被拒但不知道为什么」。
 */
export function submitProblems(permissions: CockpitPermissions, edits: MatrixEdits): string[] {
  const problems: string[] = [];
  if (!permissions.iam) problems.push("读不到 iam.json：权限矩阵只能看，不能改");
  if (edits.size === 0) problems.push("没有改动");
  if (permissions.iamHash === null) problems.push("拿不到 iam.json 的内容摘要（提案要做 beforeHash 校验）");
  const superUsers = permissions.users.filter((user) => user.roles.includes(SUPER_ADMIN_CODE));
  if (edits.size > 0 && superUsers.length === 0) problems.push("没有 super_admin 用户：改完也没人能管理权限");

  const orgIds = new Set(permissions.orgs.map((org) => org.id));
  for (const edit of edits.values()) {
    if (!DATA_SCOPES.includes(edit.dataScope)) problems.push(`${edit.permission}：数据范围档位 ${edit.dataScope} 不在五档里`);
    if (edit.dataScope === "custom" && edit.scopeOrgIds.length === 0) {
      problems.push(`${edit.permission}：选了「自定义组织」但没选任何组织——这份提案会被校验拒绝`);
    }
    for (const id of edit.dataScope === "custom" ? edit.scopeOrgIds : []) {
      if (!orgIds.has(id)) problems.push(`${edit.permission}：组织 ${id} 不在 iam.json 的 orgs 里`);
    }
  }
  return problems;
}
