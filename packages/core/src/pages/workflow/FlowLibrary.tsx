/** 流程库（飞书式流程中心首页）：按分类展示已发布流程卡片 + 定义管理表 + 模板快速创建。 */
import { useMemo, useState, type ReactElement } from "react";
import { Button, Card, Col, Empty, Input, Row, Space, Table, Tag, Typography } from "antd";

import { applyHref, buildHref } from "../../router/hashRouter.tsx";
import { wfStatusColor, wfStatusLabel, type WfDefinitionMeta, type WfTemplate } from "./api.ts";

interface CategoryGroup {
  category: string;
  items: WfDefinitionMeta[];
}

export function FlowLibrary(props: {
  definitions: WfDefinitionMeta[];
  templates: WfTemplate[];
  loading: boolean;
  onLaunch: (meta: WfDefinitionMeta) => void;
  onPublish: (meta: WfDefinitionMeta) => void;
  onInstantiate: (template: WfTemplate) => void;
}): ReactElement {
  const [keyword, setKeyword] = useState("");

  const published = useMemo(
    () => props.definitions.filter((item) => item.status === "published"),
    [props.definitions],
  );
  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return published;
    return published.filter((item) =>
      `${item.name} ${item.key} ${item.category ?? ""} ${item.description ?? ""}`.toLowerCase().includes(q),
    );
  }, [published, keyword]);
  const groups = useMemo<CategoryGroup[]>(() => {
    const map = new Map<string, WfDefinitionMeta[]>();
    for (const item of filtered) {
      const category = item.category?.trim() || "未分类";
      if (!map.has(category)) map.set(category, []);
      map.get(category)!.push(item);
    }
    return [...map.entries()].map(([category, items]) => ({ category, items }));
  }, [filtered]);

  const templates = useMemo(() => props.templates.filter((item) => item.definition && !item.error), [props.templates]);

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Input.Search
          allowClear
          placeholder="搜索流程名称 / 分类"
          style={{ maxWidth: 320 }}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <span style={{ flex: 1 }} />
        <Space wrap>
          <Button onClick={() => applyHref("/workflow/design")}>新建 / 设计流程</Button>
          <Button onClick={() => applyHref("/workflow/form")}>流程表单设计器</Button>
        </Space>
      </div>

      {templates.length > 0 ? (
        <Card size="small" title="从模板快速创建" extra={<Typography.Text type="secondary">写入流程定义库并直接发布</Typography.Text>}>
          <Row gutter={[12, 12]}>
            {templates.map((template) => {
              const def = template.definition!;
              return (
                <Col key={template.file} xs={24} sm={12} md={8}>
                  <Card size="small" hoverable>
                    <Space direction="vertical" size={4} style={{ width: "100%" }}>
                      <Space>
                        <span style={{ fontSize: 18 }}>{def.icon ?? "📄"}</span>
                        <Typography.Text strong>{def.name ?? template.key}</Typography.Text>
                      </Space>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {def.description ?? `${def.key} · ${def.version}`}
                      </Typography.Text>
                      <div>
                        <Button size="small" type="primary" onClick={() => props.onInstantiate(template)}>
                          从模板创建
                        </Button>
                      </div>
                    </Space>
                  </Card>
                </Col>
              );
            })}
          </Row>
        </Card>
      ) : null}

      {groups.length === 0 ? (
        <Card>
          <Empty
            description={
              props.loading
                ? "加载中…"
                : props.definitions.length === 0
                  ? "还没有流程定义。可以从上方模板创建，或打开流程设计器新建并发布。"
                  : "没有匹配的已发布流程"
            }
          >
            <Button type="primary" onClick={() => applyHref("/workflow/design")}>
              打开流程设计器
            </Button>
          </Empty>
        </Card>
      ) : (
        groups.map((group) => (
          <Card key={group.category} size="small" title={`${group.category}（${group.items.length}）`}>
            <Row gutter={[12, 12]}>
              {group.items.map((item) => (
                <Col key={`${item.key}@${item.version}`} xs={24} sm={12} md={8} lg={6}>
                  <Card
                    size="small"
                    hoverable
                    onClick={() => props.onLaunch(item)}
                    styles={{ body: { padding: 14 } }}
                  >
                    <Space direction="vertical" size={6} style={{ width: "100%" }}>
                      <Space align="center">
                        <span style={{ fontSize: 22 }}>{item.icon ?? "📄"}</span>
                        <div>
                          <Typography.Text strong>{item.name}</Typography.Text>
                          <div>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              v{item.version} · {item.key}
                            </Typography.Text>
                          </div>
                        </div>
                      </Space>
                      <Typography.Paragraph
                        type="secondary"
                        ellipsis={{ rows: 2 }}
                        style={{ marginBottom: 0, fontSize: 12, minHeight: 36 }}
                      >
                        {item.description ?? "点击发起流程"}
                      </Typography.Paragraph>
                      <Button
                        type="primary"
                        size="small"
                        block
                        onClick={(event) => {
                          event.stopPropagation();
                          props.onLaunch(item);
                        }}
                      >
                        发起流程
                      </Button>
                    </Space>
                  </Card>
                </Col>
              ))}
            </Row>
          </Card>
        ))
      )}

      <Card
        size="small"
        title={`全部流程定义（${props.definitions.length}）`}
        extra={<Typography.Text type="secondary">草稿/已发布/停用版本均可进入设计器查看；发布后可在流程库发起</Typography.Text>}
      >
        <Table<WfDefinitionMeta>
          rowKey={(row) => `${row.key}@${row.version}`}
          size="small"
          loading={props.loading}
          dataSource={props.definitions}
          pagination={{ pageSize: 8, hideOnSinglePage: true }}
          columns={[
            {
              title: "流程",
              dataIndex: "name",
              render: (_value, row) => (
                <Space>
                  <span>{row.icon ?? "📄"}</span>
                  <div>
                    <div>{row.name}</div>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {row.key}
                    </Typography.Text>
                  </div>
                </Space>
              ),
            },
            { title: "版本", dataIndex: "version", width: 90, render: (value) => `v${String(value)}` },
            {
              title: "状态",
              dataIndex: "status",
              width: 100,
              render: (value) => <Tag color={wfStatusColor(String(value))}>{wfStatusLabel(String(value))}</Tag>,
            },
            { title: "分类", dataIndex: "category", width: 120, render: (value) => String(value || "未分类") },
            {
              title: "操作",
              key: "actions",
              width: 300,
              render: (_value, row) => (
                <Space wrap size={4}>
                  <Button size="small" onClick={() => applyHref(buildHref("/workflow/design", { def: row.key, version: row.version }))}>
                    流程设计
                  </Button>
                  <Button size="small" onClick={() => applyHref(buildHref("/workflow/form", { def: row.key, version: row.version }))}>
                    表单设计
                  </Button>
                  {row.status === "draft" ? (
                    <Button size="small" type="primary" onClick={() => props.onPublish(row)}>
                      发布
                    </Button>
                  ) : null}
                </Space>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
