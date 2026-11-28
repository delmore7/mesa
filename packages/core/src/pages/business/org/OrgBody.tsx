/**
 * 组织页主体：左树 + 右（详情 / 下级 / 成员）。
 *
 * 抽出来的目的：index.tsx 只保留编排（取数 + 守卫 + 布局），
 * 树的状态接线（展开/收起/搜索/选中）集中在这里。
 */
import type { ReactElement } from "react";
import { Col, Row, Space } from "antd";

import { useResourceConfig } from "../../../lowcode/resourceStore.ts";
import type { TableMeta } from "../../../postgrest/types.ts";

import { OrgChildrenCard } from "./OrgChildrenCard.tsx";
import { OrgDetailCard } from "./OrgDetailCard.tsx";
import { OrgMembersCard, countRoles } from "./OrgMembersCard.tsx";
import { OrgTreeCard } from "./OrgTreeCard.tsx";
import { collectKeys, typeColor } from "./model.ts";
import type { OrgState } from "./useOrgState.tsx";

export function OrgBody({
  state,
  orgMeta,
  memberMeta,
  members,
  membersLoading,
  membersError,
  treeLoading,
}: {
  state: OrgState;
  orgMeta: TableMeta | undefined;
  memberMeta: TableMeta | undefined;
  members: Array<Record<string, unknown>>;
  membersLoading: boolean;
  membersError: unknown;
  treeLoading: boolean;
}): ReactElement {
  const orgConfig = useResourceConfig(orgMeta?.name ?? "");
  const memberConfig = useResourceConfig(memberMeta?.name ?? "");

  return (
    <Row gutter={16}>
      <Col xs={24} lg={9} xl={8}>
        <OrgTreeCard
          tree={state.searched.tree}
          loading={treeLoading}
          keyword={state.keyword}
          onKeywordChange={(value) => {
            state.setKeyword(value);
            state.setAutoExpand(true);
            state.setExpandedKeys([]);
          }}
          byType={state.stats.byType}
          typeColorOf={typeColor}
          expandedKeys={state.effectiveExpanded}
          autoExpand={state.autoExpand}
          selectedId={state.effectiveSelectedId}
          onExpandChange={(keys) => {
            state.setExpandedKeys(keys);
            state.setAutoExpand(false);
          }}
          onSelect={state.setSelectedId}
          onExpandAll={() => {
            state.setExpandedKeys(
              state.keyword.trim() ? state.searched.keys : collectKeys(state.roots),
            );
            state.setAutoExpand(false);
          }}
          onCollapseAll={() => {
            state.setExpandedKeys([]);
            state.setAutoExpand(false);
          }}
        />
      </Col>

      <Col xs={24} lg={15} xl={16}>
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
          <OrgDetailCard
            selected={state.selected}
            nodes={state.nodes}
            chain={state.chain}
            onSelect={state.setSelectedId}
          />
          <OrgChildrenCard
            orgMeta={orgMeta}
            orgConfig={orgConfig}
            children={state.children}
            onSelect={state.setSelectedId}
          />
          <OrgMembersCard
            memberMeta={memberMeta}
            memberConfig={memberConfig}
            members={members}
            roleCounts={countRoles(members)}
            loading={membersLoading}
            error={membersError}
          />
        </Space>
      </Col>
    </Row>
  );
}
