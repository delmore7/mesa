/**
 * 页面树（驾驶舱第三面，**只读**；P1 加详情抽屉）。
 *
 * 只读是刻意的：页面编排是本轮明确挂起的项（任务卡 §7-1）。这里只回答
 * 「有哪些页面、有多重、挂了什么物料、挂没挂菜单、文件能不能作为提案的 target」。
 * 详情抽屉同样只读——不提供属性编辑，也不渲染业务页面。
 *
 * 平台管理五页不在这里（它们没有 spec 文件）。这一点在标题下面显式说明——
 * 否则实施会在页面树里找「用户管理」而找不到，然后开始怀疑工具坏了。
 */
import { useState, type ReactElement } from "react";
import { Alert, Button, Card, Descriptions, Drawer, Space, Table, Tag, Tooltip, Typography } from "antd";

import type { CockpitPageEntry, CockpitSnapshot } from "../../cockpit/types.ts";
import { CREATE_PAGE_ID } from "./design/createMode.ts";

export function PagesFace({
  snapshot,
  onDesign,
}: {
  snapshot: CockpitSnapshot;
  onDesign?: (id: string) => void;
}): ReactElement {
  const { pages } = snapshot;
  const [detail, setDetail] = useState<CockpitPageEntry | null>(null);

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Alert
        type="info"
        showIcon
        message="平台管理五页（用户/角色/菜单/字典/审计）不在页面树里"
        description="它们是 spec 化的有界例外：由骨架 React 实现，可在权限矩阵里授权，但不可编排。"
      />
      {pages.problems.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          message={`${pages.problems.length} 处页面问题`}
          description={
            <Space direction="vertical" size={0}>
              {pages.problems.slice(0, 8).map((problem) => (
                <Typography.Text key={problem} style={{ fontSize: 12 }}>{problem}</Typography.Text>
              ))}
            </Space>
          }
        />
      ) : null}
      <Card
        size="small"
        title={`页面 ${pages.pages.length} 个`}
        extra={
          onDesign ? (
            <Button size="small" type="primary" ghost onClick={() => onDesign(CREATE_PAGE_ID)}>
              新建页面
            </Button>
          ) : null
        }
      >
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={pages.pages}
          onRow={(row) => ({ onClick: () => setDetail(row), style: { cursor: "pointer" } })}
          columns={[
            { title: "id", dataIndex: "id", width: 170, render: (id: string) => <Typography.Text code>{id}</Typography.Text> },
            {
              title: "标题",
              dataIndex: "title",
              render: (title: string, row) => (
                <Space size={6}>
                  <Typography.Text>{title}</Typography.Text>
                  {row.description ? (
                    <Tooltip title={row.description}>
                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>说明</Typography.Text>
                    </Tooltip>
                  ) : null}
                </Space>
              ),
            },
            { title: "分组", dataIndex: "group", width: 110, render: (group?: string) => group ?? <Typography.Text type="secondary">-</Typography.Text> },
            {
              title: "元素",
              dataIndex: "elements",
              width: 120,
              render: (count: number, row) => (
                <Space size={4} wrap>
                  <Typography.Text>{count}</Typography.Text>
                  {(row.elementTypes ?? []).slice(0, 2).map((item) => (
                    <Tag key={item.type} style={{ fontSize: 10 }}>{item.type} {item.count}</Tag>
                  ))}
                </Space>
              ),
            },
            {
              title: "菜单入口",
              dataIndex: "menuAttached",
              width: 100,
              render: (attached: boolean) =>
                attached ? <Tag color="green">已挂</Tag> : <Tooltip title="没挂菜单 = 工作台上点不到（仍可用 #/pages/<id> 直达）"><Tag color="orange">未挂</Tag></Tooltip>,
            },
            {
              title: "校验",
              dataIndex: "problems",
              width: 90,
              render: (problems: string[]) =>
                problems.length === 0 ? <Tag color="green">ok</Tag> : <Tooltip title={problems.join("；")}><Tag color="red">{problems.length} 处</Tag></Tooltip>,
            },
            {
              title: "文件（提案 target）",
              dataIndex: "target",
              width: 220,
              render: (target: string, row: CockpitPageEntry) => (
                <Space direction="vertical" size={0}>
                  <Typography.Text code style={{ fontSize: 12 }}>{target}</Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>{row.hash ? `${row.hash.slice(0, 20)}…` : "（无摘要）"}</Typography.Text>
                </Space>
              ),
            },
            {
              title: "操作",
              key: "actions",
              width: 80,
              render: (_value: unknown, row: CockpitPageEntry) =>
                onDesign ? (
                  <Button
                    size="small"
                    type="link"
                    onClick={(event) => {
                      event.stopPropagation();
                      onDesign(row.id);
                    }}
                  >
                    设计
                  </Button>
                ) : null,
            },
          ]}
        />
      </Card>

      <Drawer open={Boolean(detail)} width={640} onClose={() => setDetail(null)} title={detail ? `页面 · ${detail.title}` : ""}>
        {detail ? (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Descriptions
              size="small"
              column={2}
              items={[
                { key: "id", label: "id", children: <Typography.Text code>{detail.id}</Typography.Text> },
                { key: "group", label: "分组", children: detail.group ?? "-" },
                { key: "route", label: "路由", children: <Typography.Text code>{detail.route}</Typography.Text> },
                { key: "menu", label: "菜单入口", children: detail.menuAttached ? <Tag color="green">已挂</Tag> : <Tag color="orange">未挂</Tag> },
                { key: "target", label: "文件", children: <Typography.Text code>{detail.target}</Typography.Text>, span: 2 },
                { key: "hash", label: "当前摘要", children: <Typography.Text code style={{ fontSize: 11 }}>{detail.hash ?? "（无）"}</Typography.Text>, span: 2 },
                ...(detail.description ? [{ key: "desc", label: "说明", children: detail.description, span: 2 }] : []),
              ]}
            />
            <Card size="small" title="物料构成（只读）">
              {(detail.elementTypes ?? []).length === 0 ? (
                <Typography.Text type="secondary">没有元素统计</Typography.Text>
              ) : (
                <Space size={6} wrap>
                  {(detail.elementTypes ?? []).map((item) => (
                    <Tag key={item.type}>{item.type} × {item.count}</Tag>
                  ))}
                </Space>
              )}
            </Card>
            {detail.problems.length > 0 ? (
              <Alert
                type="error"
                showIcon
                message={`${detail.problems.length} 处校验问题`}
                description={
                  <Space direction="vertical" size={0}>
                    {detail.problems.map((problem) => (
                      <Typography.Text key={problem} style={{ fontSize: 12 }}>{problem}</Typography.Text>
                    ))}
                  </Space>
                }
              />
            ) : (
              <Alert type="success" showIcon message="结构校验通过" />
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              这一页只读。要改页面：走 MCP `submit_spec` / Agent 提案，在「变更评审」批准后由 CLI 应用。
            </Typography.Text>
          </Space>
        ) : null}
      </Drawer>
    </Space>
  );
}
