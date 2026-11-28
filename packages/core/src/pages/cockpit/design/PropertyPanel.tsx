/** 属性面板：字段来自物料 catalog 的 props JSON Schema，不硬编码。 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { Button, Card, Collapse, Empty, Input, InputNumber, Select, Space, Switch, Tag, Tooltip, Typography } from "antd";
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined } from "@ant-design/icons";

import type { CockpitCatalog } from "../../../cockpit/types.ts";
import type { PageSpecV2 } from "../../../spec/types.ts";

interface JsonSchema {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  default?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}

function JsonField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: unknown;
  onChange: (next: unknown) => void;
}): ReactElement {
  const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(JSON.stringify(value ?? null, null, 2));
    setError(null);
  }, [value]);
  return (
    <Space direction="vertical" size={4} style={{ width: "100%" }}>
      <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
      <Input.TextArea
        rows={3}
        value={text}
        style={{ fontFamily: "var(--modu-font-mono)", fontSize: 11 }}
        onChange={(event) => setText(event.target.value)}
      />
      <Space size={6}>
        <Button
          size="small"
          onClick={() => {
            try {
              onChange(JSON.parse(text));
              setError(null);
            } catch (parseError) {
              setError(parseError instanceof Error ? parseError.message : String(parseError));
            }
          }}
        >
          应用
        </Button>
        {error ? <Typography.Text type="danger" style={{ fontSize: 11 }}>{error}</Typography.Text> : null}
      </Space>
    </Space>
  );
}

function FieldControl({
  name,
  schema,
  value,
  onChange,
}: {
  name: string;
  schema: JsonSchema;
  value: unknown;
  onChange: (next: unknown) => void;
}): ReactElement {
  const label = schema.title ?? name;
  if (schema.enum) {
    return (
      <div>
        <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
        <Select
          size="small"
          style={{ width: "100%", marginTop: 4 }}
          value={value as string | undefined}
          allowClear
          options={schema.enum.map((item) => ({ value: String(item), label: String(item) }))}
          onChange={(next) => onChange(next)}
        />
      </div>
    );
  }
  if (schema.type === "boolean") {
    return (
      <Space size={8}>
        <Switch size="small" checked={Boolean(value)} onChange={(next) => onChange(next)} />
        <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
      </Space>
    );
  }
  if (schema.type === "number" || schema.type === "integer") {
    return (
      <div>
        <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
        <InputNumber
          size="small"
          style={{ width: "100%", marginTop: 4 }}
          value={typeof value === "number" ? value : undefined}
          onChange={(next) => onChange(next ?? undefined)}
        />
      </div>
    );
  }
  if (schema.type === "array" && schema.items?.type === "string") {
    return (
      <div>
        <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
        <Select
          size="small"
          mode="tags"
          style={{ width: "100%", marginTop: 4 }}
          value={Array.isArray(value) ? value.map(String) : []}
          onChange={(next) => onChange(next)}
          placeholder="输入后回车"
        />
      </div>
    );
  }
  // 表达式字段在 JSON Schema 里常是 anyOf（string | object）；值是字符串时就按文本编辑，
  // 不要让人面对 ""欢迎使用本项目"" 这种带引号的 JSON。
  if (
    (schema.type === "string" || typeof value === "string" || schema.anyOf?.some((item) => item.type === "string")) &&
    (value === undefined || typeof value === "string")
  ) {
    return (
      <div>
        <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
        <Input
          size="small"
          style={{ marginTop: 4 }}
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
    );
  }
  if (typeof value === "number") {
    return (
      <div>
        <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
        <InputNumber
          size="small"
          style={{ width: "100%", marginTop: 4 }}
          value={value}
          onChange={(next) => onChange(next ?? undefined)}
        />
      </div>
    );
  }
  if (typeof value === "boolean") {
    return (
      <Space size={8}>
        <Switch size="small" checked={value} onChange={(next) => onChange(next)} />
        <Typography.Text style={{ fontSize: 12 }}>{label}</Typography.Text>
      </Space>
    );
  }
  return <JsonField label={`${label}（JSON / 表达式）`} value={value} onChange={onChange} />;
}

export function PropertyPanel({
  spec,
  catalog,
  selectedId,
  onSelect,
  onTop,
  onProp,
  onMove,
  onDelete,
}: {
  spec: PageSpecV2;
  catalog: CockpitCatalog | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onTop: (key: "title" | "description" | "group", value: unknown) => void;
  onProp: (key: string, value: unknown) => void;
  onMove: (delta: -1 | 1) => void;
  onDelete: () => void;
}): ReactElement {
  const element = selectedId ? spec.elements[selectedId] : undefined;
  const material = useMemo(
    () => catalog?.materials.find((item) => item.name === element?.type),
    [catalog, element?.type],
  );
  const schema = (material?.props ?? {}) as JsonSchema;
  const props = (element?.props ?? {}) as Record<string, unknown>;
  const required = new Set(schema.required ?? []);
  const isRoot = Boolean(selectedId && selectedId === spec.root);

  return (
    <Space direction="vertical" size={10} style={{ width: "100%" }}>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>页面</Typography.Text>
        <Input size="small" value={spec.title} onChange={(event) => onTop("title", event.target.value)} />
        <Input
          size="small"
          style={{ marginTop: 6 }}
          value={spec.description ?? ""}
          placeholder="页面说明（可空）"
          onChange={(event) => onTop("description", event.target.value)}
        />
        <Input
          size="small"
          style={{ marginTop: 6 }}
          value={spec.group ?? ""}
          placeholder="分组（可空）"
          onChange={(event) => onTop("group", event.target.value)}
        />
      </div>

      <Card
        size="small"
        title={
          element ? (
            <Space size={6} wrap>
              <Tag>{element.type}</Tag>
              <Typography.Text code style={{ fontSize: 11 }}>{selectedId}</Typography.Text>
              {material ? null : <Tag color="red">未知物料</Tag>}
            </Space>
          ) : (
            "未选中元素"
          )
        }
        extra={
          element ? (
            <Space size={2}>
              <Tooltip title="上移">
                <Button size="small" type="text" icon={<ArrowUpOutlined />} disabled={isRoot} onClick={() => onMove(-1)} />
              </Tooltip>
              <Tooltip title="下移">
                <Button size="small" type="text" icon={<ArrowDownOutlined />} disabled={isRoot} onClick={() => onMove(1)} />
              </Tooltip>
              <Tooltip title={isRoot ? "根元素不可删除" : "删除元素"}>
                <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={isRoot} onClick={onDelete} />
              </Tooltip>
            </Space>
          ) : null
        }
      >
        {!element ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="在结构树里选一个元素" />
        ) : !material ? (
          <Typography.Text type="danger">物料 {element.type} 不在 catalog 里，无法生成属性面板。</Typography.Text>
        ) : Object.keys(schema.properties ?? {}).length === 0 ? (
          <Typography.Text type="secondary">该物料没有可编辑属性。</Typography.Text>
        ) : (
          <Space direction="vertical" size={10} style={{ width: "100%" }}>
            {Object.entries(schema.properties ?? {}).map(([name, field]) => (
              <FieldControl
                key={name}
                name={name}
                schema={field}
                value={props[name]}
                onChange={(next) => onProp(name, next)}
              />
            ))}
            {schema.properties && Object.keys(schema.properties).length > 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                字段来自物料契约；必填：{[...required].join("、") || "无（当前物料没有必填属性）"}
              </Typography.Text>
            ) : null}
          </Space>
        )}
      </Card>

      {element ? (
        <Card size="small" title="元素操作">
          <Space direction="vertical" size={6} style={{ width: "100%" }}>
            <Button size="small" onClick={() => onSelect(spec.root)}>
              选中根元素
            </Button>
            {element.children && element.children.length > 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                子元素：{element.children.join("、")}
              </Typography.Text>
            ) : null}
            {element.slots && Object.keys(element.slots).length > 0 ? (
              <Typography.Text type="warning" style={{ fontSize: 11 }}>
                该元素使用具名插槽（{Object.keys(element.slots).join("、")}）；第一版只读，请在技术视图里改。
              </Typography.Text>
            ) : null}
          </Space>
        </Card>
      ) : null}

      {element ? (
        <Collapse
          size="small"
          items={[
            {
              key: "json",
              label: "技术视图（元素 JSON）",
              children: (
                <pre style={{ maxHeight: 240, overflow: "auto", fontSize: 11, background: "var(--modu-code-bg)", padding: 8, borderRadius: 6 }}>
                  {JSON.stringify(element, null, 2)}
                </pre>
              ),
            },
          ]}
        />
      ) : null}
    </Space>
  );
}
