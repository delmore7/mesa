/**
 * 组织详情卡：层级路径、属性表、跳转通用详情页。
 */
import type { ReactElement } from "react";
import { Button, Card, Descriptions, Empty, Space, Tag, Typography } from "antd";
import { ClusterOutlined } from "@ant-design/icons";

import { applyHref } from "../../../router/hashRouter.tsx";
import { ORG_RESOURCE, parentOf, typeColor, type OrgNode, type OrgRow } from "./model.ts";

export function OrgDetailCard({
  selected,
  nodes,
  chain,
  onSelect,
}: {
  selected: OrgRow | undefined;
  nodes: Map<number, OrgNode>;
  chain: OrgRow[];
  onSelect: (id: number) => void;
}): ReactElement {
  return (
    <Card
      size="small"
      title={
        <Space wrap>
          <ClusterOutlined />
          <Typography.Text strong>{selected?.org_name ?? "请选择组织"}</Typography.Text>
          {selected?.org_type ? (
            <Tag color={typeColor(selected.org_type)}>{selected.org_type}</Tag>
          ) : null}
          {selected?.alias_name ? <Tag>别名 {selected.alias_name}</Tag> : null}
        </Space>
      }
      extra={
        selected ? (
          <Space size={4}>
            <Tag color={selected.status === "0" ? "green" : "red"}>
              状态 {selected.status ?? "—"}
            </Tag>
            <Button
              size="small"
              type="link"
              onClick={() => applyHref(`#/${ORG_RESOURCE}/show/${selected.org_id}`)}
            >
              通用详情页
            </Button>
          </Space>
        ) : null
      }
    >
      {!selected ? (
        <Empty description="在左侧选择组织" />
      ) : (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <Space wrap size={4}>
            <Typography.Text type="secondary">层级路径：</Typography.Text>
            {chain.map((item, index) => (
              <span key={item.org_id}>
                {index > 0 ? <Typography.Text type="secondary"> / </Typography.Text> : null}
                <a
                  href={`#/org?t=${item.org_id}`}
                  onClick={(event) => {
                    event.preventDefault();
                    onSelect(Number(item.org_id));
                  }}
                >
                  {item.org_name}
                </a>
              </span>
            ))}
          </Space>

          <Descriptions
            bordered
            size="small"
            column={{ xs: 1, sm: 2, md: 2, lg: 3 }}
            items={[
              {
                key: "org_id",
                label: "组织ID",
                children: <Typography.Text code>{selected.org_id}</Typography.Text>,
              },
              {
                key: "parent_id",
                label: "上级组织",
                children:
                  parentOf(selected) !== undefined && nodes.get(parentOf(selected)!) ? (
                    <a
                      href={`#/org?t=${parentOf(selected)}`}
                      onClick={(event) => {
                        event.preventDefault();
                        const parentId = parentOf(selected);
                        if (parentId !== undefined) onSelect(parentId);
                      }}
                    >
                      {nodes.get(parentOf(selected)!)!.org.org_name}
                      <Typography.Text type="secondary"> ({selected.parent_id})</Typography.Text>
                    </a>
                  ) : (
                    <Typography.Text type="secondary">无（根节点）</Typography.Text>
                  ),
              },
              {
                key: "org_type",
                label: "组织类型",
                children: <Tag color={typeColor(selected.org_type)}>{selected.org_type ?? "—"}</Tag>,
              },
              { key: "alias_name", label: "组织别名", children: selected.alias_name ?? "—" },
              { key: "outfall_count", label: "排口数", children: selected.outfall_count ?? "—" },
              { key: "order_num", label: "排序号", children: selected.order_num ?? "—" },
              {
                key: "status",
                label: "状态",
                children: selected.status === "0" ? "0（正常）" : (selected.status ?? "—"),
              },
              {
                key: "create_time",
                label: "创建时间",
                children: selected.create_time ? String(selected.create_time).replace("T", " ") : "—",
              },
              {
                key: "ancestors",
                label: "祖先链",
                span: { xs: 1, sm: 2, md: 2, lg: 3 },
                children: <Typography.Text code>{selected.ancestors ?? "—"}</Typography.Text>,
              },
            ]}
          />
        </Space>
      )}
    </Card>
  );
}
