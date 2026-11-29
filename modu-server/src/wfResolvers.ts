/**
 * 原生工作流受派人解析（N2）：定义里的受派人声明 → 具体用户 id。
 *
 * 与 vendored 引擎 source 对齐（N2：user / role / orgUnit / formField / initiator / expression；
 * N8：orgUnitLeader / initiatorLeader）：
 *  - user       直接用户 id
 *  - role       角色 code（或 id）→ 拥有该角色的用户
 *  - orgUnit    组织 id → 该组织及其下级（subtreeIds）的用户
 *  - formField  表单字段值（string 或 string[]）
 *  - initiator  发起人
 *  - expression MBEL（env {form, initiator}）→ string | string[]
 *
 * 数据源与平台授权同源（`IamFileLoader` 快照）——不引入第二套目录，
 * 与引擎「身份由 modu 签发、目录由平台提供」的边界一致。N3 起补 department leader 链与代理委托。
 */
import { subtreeIds } from "@modu/core/iam/model.ts";
import { evalMbelSync } from "@modu/core/mbel/bridge.ts";

import type { IamFileLoader } from "./iamFile.ts";
import type { AssigneeResolver, WfAssignee } from "./wfNative.ts";

export class WfAssigneeError extends Error {
  readonly code = "WF_ASSIGNEE_INVALID";
}

/** 基于项目 IAM 快照的解析器（N2：user/role/orgUnit/formField/initiator/expression） */
export function createIamAssigneeResolver(iam: IamFileLoader | undefined): AssigneeResolver {
  return async (assignee: WfAssignee, ctx: { form: Record<string, unknown>; initiator: string }): Promise<string[]> => {
    if (!iam) throw new WfAssigneeError("项目未配置 IAM（iam.json/db），无法解析审批人");
    const state = iam.current().state;
    if (!state) throw new WfAssigneeError("IAM 快照不可用（文件缺失或损坏），无法解析审批人");
    switch (assignee.source) {
      case "user":
        return [assignee.value];
      case "initiator":
        return [ctx.initiator];
      case "formField": {
        const value = ctx.form?.[assignee.field];
        if (value === undefined || value === null) return [];
        return Array.isArray(value) ? value.map(String) : [String(value)];
      }
      case "role": {
        const role = state.roles.find((item) => item.id === assignee.value || item.code === assignee.value);
        if (!role) throw new WfAssigneeError(`角色不存在：${assignee.value}`);
        return state.userRoles.filter((link) => link.roleId === role.id).map((link) => link.userId);
      }
      case "orgUnit": {
        const orgIds = subtreeIds(state.orgs, assignee.value);
        if (orgIds.length === 0) throw new WfAssigneeError(`组织不存在：${assignee.value}`);
        return state.users.filter((user) => user.orgId && orgIds.includes(user.orgId)).map((user) => user.id);
      }
      case "orgUnitLeader": {
        const org = state.orgs.find((item) => item.id === assignee.value || item.code === assignee.value);
        if (!org) throw new WfAssigneeError(`组织不存在：${assignee.value}`);
        return org.leader ? [org.leader] : [];
      }
      case "initiatorLeader": {
        const user = state.users.find((item) => item.id === ctx.initiator);
        let org = user?.orgId ? state.orgs.find((item) => item.id === user.orgId) : undefined;
        const seen = new Set<string>();
        while (org && !seen.has(org.id)) {
          if (org.leader) return [org.leader];
          seen.add(org.id);
          org = org.parentId ? state.orgs.find((item) => item.id === org!.parentId) : undefined;
        }
        throw new WfAssigneeError(`发起人 ${ctx.initiator} 找不到上级负责人`);
      }
      case "expression": {
        const value = evalMbelSync(assignee.expression.source, { form: ctx.form, initiator: ctx.initiator });
        if (typeof value === "string") return value === "" ? [] : [value];
        if (Array.isArray(value)) return value.map(String);
        return [];
      }
      default:
        throw new WfAssigneeError(`受派人类型未实现（N2）：${(assignee as { source?: string }).source ?? "?"}`);
    }
  };
}
