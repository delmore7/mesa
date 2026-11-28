/**
 * casbin RBAC 模型。
 *
 * 语义：
 *  - 主体（sub）：用户/角色标识；用户通过 `g, <user>, <role>` 继承角色。
 *  - 客体（obj）：受控对象路径，如资源 `ia_csc.region_org` 或平台路径 `/explorer`；`*` 表全部。
 *  - 动作（act）：read | create | update | delete；`*` 表全部。
 *
 * `keyMatch2` 支持 `/foo/:id` 这类路径通配。
 */
export const RBAC_MODEL = `[request_definition]
r = sub, obj, act

[policy_definition]
p = sub, obj, act

[role_definition]
g = _, _

[policy_effect]
e = some(where (p.eft == allow))

[matchers]
m = g(r.sub, p.sub) && (p.obj == "*" || keyMatch2(r.obj, p.obj)) && (p.act == "*" || r.act == p.act)
`;

export type PermissionAction = "read" | "create" | "update" | "delete";

export const PERMISSION_ACTIONS: PermissionAction[] = ["read", "create", "update", "delete"];

export const DEFAULT_POLICY = `# p, <角色>, <对象路径|*>, <动作|*>
p, admin, *, *
p, operator, *, read
p, operator, *, update

# g, <用户>, <角色>
g, alice, admin
g, bob, operator`;