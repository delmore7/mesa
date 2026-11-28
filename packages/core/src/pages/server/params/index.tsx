/**
 * 参数表维护页（workbench 系统管理骨架组；enterprise-hardening.md §5 / P0#6）。
 *
 * 按 scope 分组（global / org / site）展示参数；行内编辑 → PUT /api/params。
 * 权限码 `modu.param.write`（server 判定；无权限只读）。
 */
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { Button, Card, Input, InputNumber, message, Space, Table, Tag, Typography } from "antd";
import { PlusOutlined } from "@ant-design/icons";

import { serverFetch, getServerUrl } from "../../../server/config.ts";

interface ParamRow {
  id: string;
  scope: string;
  scope_key: string;
  key: string;
  value: unknown;
  version: number;
  updated_by?: string;
}

const SCOPE_COLOR: Record<string, string> = { global: "blue", org: "green", site: "orange" };

export function ParamsPage(): ReactElement {
  const [rows, setRows] = useState<ParamRow[]>([]);
  const [busy, setBusy] = useState(false);
  const serverUrl = getServerUrl();

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const response = await serverFetch("/api/params");
      const data = (await response.json()) as { values: Record<string, unknown>; sources: Record<string, string> };
      // 把解析后的键值 + 来源转为表格行（value 来自最宽档；服务端按 site→org→global 合并）
      const list: ParamRow[] = Object.entries(data.values ?? {}).map(([key, value]) => ({
        id: key,
        scope: data.sources?.[key]?.split(":")[0] ?? "global",
        scope_key: data.sources?.[key]?.split(":")[1] ?? "",
        key,
        value,
        version: 0,
      }));
      setRows(list);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (serverUrl) void load();
  }, [serverUrl, load]);

  const save = async (key: string, value: unknown): Promise<void> => {
    const row = rows.find((item) => item.key === key);
    const scope = row?.scope ?? "global";
    const scopeKey = row?.scope_key || undefined;
    const query = scopeKey ? `?scopeKey=${encodeURIComponent(scopeKey)}` : "";
    const response = await serverFetch(`/api/params/${scope}/${encodeURIComponent(key)}${query}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
    });
    if (response.ok) {
      void message.success(`参数 ${key} 已保存`);
      void load();
    } else {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      void message.error(body.error ?? "保存失败");
    }
  };

  if (!serverUrl) {
    return <Card><Typography.Text type="secondary">未连接 server（纯浏览器模式无参数表）</Typography.Text></Card>;
  }

  return (
    <Card
      title="参数表"
      extra={<Button size="small" icon={<PlusOutlined />} onClick={() => void load()}>刷新</Button>}
    >
      <Typography.Text type="secondary" style={{ display: "block", marginBottom: 12 }}>
        参数在命令插槽中通过 <code>params.&lt;key&gt;</code> 引用；site → org → global，后者兜底。改值即时生效（下次命令执行自动拿到新值），不发版。
      </Typography.Text>
      <Table
        size="small"
        rowKey="key"
        dataSource={rows}
        loading={busy}
        columns={[
          { title: "键", dataIndex: "key", width: 180, render: (key: string) => <Typography.Text code>{key}</Typography.Text> },
          { title: "档位", dataIndex: "scope", width: 80, render: (scope: string) => <Tag color={SCOPE_COLOR[scope] ?? "default"}>{scope}</Tag> },
          { title: "scope_key", dataIndex: "scope_key", width: 120, render: (v: string) => v || "—" },
          {
            title: "值", dataIndex: "value", render: (value: unknown, row: ParamRow) => (
              <EditableValue initialValue={value} onSave={(v: unknown) => void save(row.key, v)} />
            ),
          },
          { title: "来源", dataIndex: "scope_key", width: 120, render: (_: string, row: ParamRow) => {
            // sources 已合并；用 version > 0 判断是否有行
            return <Typography.Text type="secondary">{row.updated_by ?? "—"}</Typography.Text>;
          }},
        ]}
      />
    </Card>
  );
}

function EditableValue({ initialValue, onSave }: { initialValue: unknown; onSave: (v: unknown) => void }): ReactElement {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState<unknown>(initialValue);

  if (typeof initialValue === "number") {
    return editing ? (
      <Space>
        <InputNumber size="small" value={Number(value)} onChange={setValue} style={{ width: 100 }} />
        <Button size="small" type="link" onClick={() => { void onSave(Number(value)); setEditing(false); }}>存</Button>
        <Button size="small" type="text" onClick={() => { setValue(initialValue); setEditing(false); }}>取消</Button>
      </Space>
    ) : (
      <Space>
        <Typography.Text>{String(initialValue)}</Typography.Text>
        <Button size="small" type="text" onClick={() => setEditing(true)}>编辑</Button>
      </Space>
    );
  }
  return editing ? (
    <Space>
      <Input size="small" value={String(value ?? "")} onChange={(e) => setValue(e.target.value)} style={{ width: 160 }} />
      <Button size="small" type="link" onClick={() => { void onSave(value); setEditing(false); }}>存</Button>
      <Button size="small" type="text" onClick={() => { setValue(initialValue); setEditing(false); }}>取消</Button>
    </Space>
  ) : (
    <Space>
      <Typography.Text>{String(initialValue ?? "—")}</Typography.Text>
      <Button size="small" type="text" onClick={() => setEditing(true)}>编辑</Button>
    </Space>
  );
}
