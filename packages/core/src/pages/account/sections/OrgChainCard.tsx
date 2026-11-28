/**
 * 我的组织（account 子件，只读）：从根到所在组织的层级链。
 * 物化路径模型（parent_id + path）支撑的展示视图；不提供任何修改入口（硬规则 2）。
 */
import type { ReactElement } from "react";
import { Card, Descriptions, Empty, Space, Typography } from "antd";

import { ORG_TYPE_LABEL, type IamOrg } from "../../../iam/model.ts";

export function OrgChainCard({
  org,
  orgs,
}: {
  org: IamOrg | undefined;
  orgs: Map<string, IamOrg>;
}): ReactElement {
  const chain: IamOrg[] = [];
  let cursor = org;
  while (cursor) {
    chain.unshift(cursor);
    cursor = cursor.parentId ? orgs.get(cursor.parentId) : undefined;
  }

  return (
    <Card size="small" title="我的组织">
      {!org ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未归属任何组织" />
      ) : (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
          <Space size={4} wrap>
            {chain.map((item, index) => (
              <Space key={item.id} size={4}>
                {index > 0 ? <Typography.Text type="secondary">/</Typography.Text> : null}
                <Typography.Text strong={index === chain.length - 1}>{item.name}</Typography.Text>
              </Space>
            ))}
          </Space>
          <Descriptions
            size="small"
            column={2}
            items={[
              { key: "type", label: "组织类型", children: ORG_TYPE_LABEL[org.orgType] },
              { key: "status", label: "状态", children: String(org.status) },
              { key: "leader", label: "负责人", children: org.leader ?? "—" },
              { key: "code", label: "编码", children: org.code },
            ]}
          />
        </Space>
      )}
    </Card>
  );
}
