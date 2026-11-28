/**
 * 我的角色（account 子件，只读）：角色卡片列表。
 * 交互基准：Directus 角色卡片（docs/requirements/ui-borrowing.md §5-5）。
 */
import type { ReactElement } from "react";
import { Card, Empty, List, Space, Tag, Typography } from "antd";

import { SUPER_ADMIN_CODE, type IamRole } from "../../../iam/model.ts";

export function RoleCards({ roles }: { roles: IamRole[] }): ReactElement {
  return (
    <Card size="small" title={`我的角色（${roles.length}）`}>
      {roles.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未被授予任何角色" />
      ) : (
        <List
          size="small"
          dataSource={roles}
          renderItem={(role) => (
            <List.Item>
              <Space direction="vertical" size={0} style={{ width: "100%" }}>
                <Space size={6}>
                  <Typography.Text strong>{role.name}</Typography.Text>
                  {role.code === SUPER_ADMIN_CODE ? <Tag color="red">超管</Tag> : null}
                  {role.isBuiltin ? <Tag>内置</Tag> : null}
                </Space>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {role.code}
                  {role.description ? ` · ${role.description}` : ""}
                </Typography.Text>
              </Space>
            </List.Item>
          )}
        />
      )}
    </Card>
  );
}
