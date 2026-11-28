/**
 * 组织架构管理（workbench，业务成品页）：只做编排。
 *
 * 一功能一目录（docs/requirements/page-layout.md）：
 *   model.ts         树模型与纯函数（buildTree / pathOf / filterTree …）
 *   useOrgQueries.ts 组织表 / 关联用户表取数（两个 hook，避免循环依赖）
 *   useOrgState.tsx  选中 / 展开 / 搜索 / 树数据 / 统计
 *   OrgHeader        页头
 *   OrgStatsRow      统计行
 *   OrgBody          左树 + 右（详情 / 下级 / 成员）
 *
 * 数据链路与其他页面一致（@refinedev/supabase → postgrest-js → PostgREST，只读），
 * 但针对组织表的层级语义（parent_id + ancestors 物化路径）做了专用呈现。
 * 注意：这是**示例业务数据源**上的成品页，不是平台 IAM（平台组织在 packages/core/src/iam）。
 */
import { useState, type ReactElement } from "react";
import { Button, Modal, Result, Space } from "antd";

import { catalogStore } from "../../../catalog/catalogStore.ts";
import { applyHref } from "../../../router/hashRouter.tsx";
import { EmbedModal } from "../../../components/EmbedModal.tsx";
import { errorMessage } from "../../../components/format.ts";

import { OrgBody } from "./OrgBody.tsx";
import { OrgHeader } from "./OrgHeader.tsx";
import { OrgStatsRow } from "./OrgStatsRow.tsx";
import { MEMBER_RESOURCE, ORG_RESOURCE } from "./model.ts";
import { useMembersQuery, useOrgsQuery } from "./useOrgQueries.ts";
import { useOrgState } from "./useOrgState.tsx";

export function OrgManagement(): ReactElement {
  const [embedOpen, setEmbedOpen] = useState(false);
  const orgsQuery = useOrgsQuery();
  const state = useOrgState(orgsQuery.data ?? []);
  const membersQuery = useMembersQuery(state.effectiveSelectedId);

  if (orgsQuery.isError) {
    return (
      <Result
        status="error"
        title="组织数据加载失败"
        subTitle={errorMessage(orgsQuery.error)}
        extra={
          <Space>
            <Button type="primary" onClick={() => void orgsQuery.refetch()}>
              重试
            </Button>
            <Button onClick={() => applyHref("#/")}>回到总览</Button>
          </Space>
        }
      />
    );
  }

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <OrgHeader
        refreshing={orgsQuery.isFetching}
        onRefresh={() => void orgsQuery.refetch()}
        onEmbed={() => setEmbedOpen(true)}
      />

      <OrgStatsRow stats={state.stats} />

      <OrgBody
        state={state}
        orgMeta={catalogStore.getTable(ORG_RESOURCE)}
        memberMeta={catalogStore.getTable(MEMBER_RESOURCE)}
        members={membersQuery.data ?? []}
        membersLoading={membersQuery.isLoading}
        membersError={membersQuery.error}
        treeLoading={orgsQuery.isLoading}
      />

      <Modal
        open={embedOpen}
        title="嵌入 / 导出 URL：组织架构管理"
        footer={null}
        width={760}
        onCancel={() => setEmbedOpen(false)}
      >
        <EmbedModal target={{ label: "组织架构管理", path: "/org" }} />
      </Modal>
    </Space>
  );
}
