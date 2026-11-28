/**
 * 角色管理（系统管理骨架）：只做编排。
 *
 * 数据范围（data_scope）挂在**角色**上，与平台 IAM 的「角色 × 权限码」不同：
 * 项目骨架的角色是业务岗位（管理员/操作员/审计员），范围粒度到角色足够；
 * 逐权限码配范围的需求属于平台 IAM 的权限矩阵（studio）。
 */
import { useState, type ReactElement } from "react";
import { Button, Card, Space, Typography } from "antd";
import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";

import { systemStore, useSystem } from "../../../system/store.ts";
import { useIam } from "../../../iam/store.ts";
import { SYSTEM_WRITE_PERMISSIONS, type SystemRole } from "../../../system/types.ts";

import { SectionEmpty, useWriteFeedback } from "../../../components/system-kit/feedback.tsx";
import { SystemSectionGate } from "../../../components/system-kit/gate.tsx";
import { canWrite } from "../../../components/system-kit/permissions.ts";
import { RoleFormModal, type RoleFormValues } from "./RoleFormModal.tsx";
import { RoleNotice } from "./RoleNotice.tsx";
import { RoleTable } from "./RoleTable.tsx";

function RolesBody(): ReactElement {
  const state = useSystem();
  const iam = useIam();
  const [editing, setEditing] = useState<SystemRole | "new" | undefined>();
  const { notifyAsync } = useWriteFeedback();
  const writable = canWrite(SYSTEM_WRITE_PERMISSIONS.roles);

  const submit = async (values: RoleFormValues, id?: string): Promise<boolean> => {
    const ok = await notifyAsync(
      systemStore.saveRole(
        {
          code: values.code,
          name: values.name,
          description: values.description,
          sort: values.sort,
          status: values.status,
        },
        id,
      ),
      id ? "角色已保存" : "角色已创建",
    );
    if (ok) setEditing(undefined);
    return ok;
  };

  const memberCount = (role: SystemRole): number =>
    state.users.filter((user) => user.roleCodes.includes(role.code)).length;

  const permissionCount = (role: SystemRole): number =>
    iam.rolePermissions.filter((grant) => grant.roleId === role.id).length;

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Card
        size="small"
        title={
          <Space>
            角色
            <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
              共 {state.roles.length} 个
            </Typography.Text>
          </Space>
        }
        extra={
          <Space>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void systemStore.refresh()}>
              刷新
            </Button>
            {writable ? (
              <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setEditing("new")}>
                新建角色
              </Button>
            ) : null}
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <RoleNotice />

          {state.roles.length === 0 ? (
            <SectionEmpty description="还没有角色" />
          ) : (
            <RoleTable
              roles={state.roles}
              memberCount={memberCount}
              permissionCount={permissionCount}
              canWrite={writable}
              onEdit={setEditing}
              onDelete={(role) =>
                void notifyAsync(systemStore.deleteRole(role.id), `已删除角色 ${role.name}`)
              }
            />
          )}
        </Space>
      </Card>

      <RoleFormModal
        open={editing !== undefined}
        role={editing === "new" ? undefined : editing}
        members={editing && editing !== "new" ? memberCount(editing) : 0}
        onCancel={() => setEditing(undefined)}
        onSubmit={submit}
      />
    </Space>
  );
}

export function RolesSection(): ReactElement {
  return (
    <SystemSectionGate section="roles">
      <RolesBody />
    </SystemSectionGate>
  );
}
