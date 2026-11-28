/**
 * 角色页的说明条（单独成文件，避免挤占编排层的行数）。
 */
import type { ReactElement } from "react";
import { Alert, Space, Typography } from "antd";

import { cockpitPermissionsUrl } from "../../../components/system-kit/cockpitLink.ts";

export function RoleNotice(): ReactElement {
  const matrixUrl = cockpitPermissionsUrl();
  return (
    <Alert
      type="info"
      showIcon
      message="内置与受保护角色不可删除"
      description={
        <Typography.Text type="secondary">
          <Typography.Text code>sys_admin</Typography.Text> 受保护：删除/停用/摘角色都会被拒绝，
          避免把自己锁在外面。内置角色可停用；自定义角色有成员时需先解绑。
          <br />
          <Space size={6} wrap>
            <Typography.Text type="secondary">
              权限码与五档数据范围在「驾驶舱 · 权限矩阵」按「角色 × 权限码」调整（本页只显示计数，不提供第二个授权入口）。
            </Typography.Text>
            {matrixUrl ? (
              <a href={matrixUrl} target="_blank" rel="noreferrer">
                打开权限矩阵 →
              </a>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                （配置 VITE_COCKPIT_URL 或宿主注入 __MODU_COCKPIT_URL__ 可直接打开）
              </Typography.Text>
            )}
          </Space>
        </Typography.Text>
      }
    />
  );
}
