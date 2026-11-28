/**
 * 「我的」（account，双端共享只读页）：我的角色 / 我的组织 / 我的权限码。
 *
 * 交互基准：Directus 用户自视角（docs/requirements/ui-borrowing.md §5-5）
 * —— workbench 侧只读消费（AGENTS.md 2.3 硬规则 2：授权、修改、删除只在 studio），
 * 数据全部来自项目 IAM（ConfigSource "iam" 键），零网络请求、零写入口。
 * 一功能一目录：角色卡片 / 组织链 / 权限码表各成文件。
 */
import type { ReactElement } from "react";
import { Card, Col, Empty, Row, Space, Typography } from "antd";

import { effectivePermissions } from "../../iam/model.ts";
import { iamStore, useIam } from "../../iam/store.ts";

import { OrgChainCard } from "./sections/OrgChainCard.tsx";
import { PermissionTable } from "./sections/PermissionTable.tsx";
import { RoleCards } from "./sections/RoleCards.tsx";

export function AccountPage(): ReactElement {
  const state = useIam();
  const user = iamStore.currentUser();

  if (!user) {
    return (
      <Card>
        <Empty description="未登录或会话已失效" />
      </Card>
    );
  }

  const roles = iamStore.rolesOfUser(user.id);
  const grants = [...effectivePermissions(state, user.id)].map(([code, eff]) => ({
    code,
    scope: eff.scope,
    orgIds: eff.orgIds,
  }));
  const defs = new Map(iamStore.permissionDefs().map((def) => [def.code, def]));
  const orgs = new Map(state.orgs.map((org) => [org.id, org]));
  const org = user.orgId ? orgs.get(user.orgId) : undefined;

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Card size="small">
        <Typography.Title level={5} style={{ marginBottom: 2 }}>
          {user.nickname}
        </Typography.Title>
        <Typography.Text type="secondary">
          {user.username}
          {user.email ? ` · ${user.email}` : ""}
        </Typography.Text>
      </Card>

      <Row gutter={16}>
        <Col xs={24} md={10}>
          <Space direction="vertical" size={16} style={{ width: "100%" }}>
            <RoleCards roles={roles} />
            <OrgChainCard org={org} orgs={orgs} />
          </Space>
        </Col>
        <Col xs={24} md={14}>
          <PermissionTable grants={grants} defs={defs} orgs={orgs} />
        </Col>
      </Row>
    </Space>
  );
}
