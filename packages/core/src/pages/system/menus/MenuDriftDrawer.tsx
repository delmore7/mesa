/**
 * 菜单「spec vs 运行时」差异（P2）。
 *
 * 只展示，不提供「一键回滚」按钮：回滚动作已经存在——「按 spec 重新同步」就是全量覆盖。
 * 再放一个按钮会让同一个动作有两条入口，且第二条没有审计文案。
 */
import type { ReactElement } from "react";
import { Drawer, Space, Table, Tag, Typography } from "antd";

import type { SystemMenuRow } from "../../../system/repository.ts";
import type { SystemMenuView } from "./MenuTable.tsx";

export function MenuDriftDrawer({
  open,
  onClose,
  specRows,
  runtimeRows,
}: {
  open: boolean;
  onClose: () => void;
  specRows: SystemMenuRow[];
  runtimeRows: SystemMenuView[];
}): ReactElement {
  const all = runtimeRows.map((row) => {
    const spec = specRows.find((item) => item.id === row.id);
    const diffs: string[] = [];
    if (!spec) diffs.push("spec 未声明");
    else {
      if (spec.title !== row.title) diffs.push("标题");
      if (spec.sort !== row.sort) diffs.push("排序");
      if (spec.visible !== row.visible) diffs.push("可见性");
      if ((spec.path ?? "") !== (row.path ?? "")) diffs.push("路由");
      if ((spec.permissionCode ?? "") !== (row.permissionCode ?? "")) diffs.push("权限码");
    }
    return { key: row.id, code: row.code, title: row.title, spec, runtime: row, diffs };
  });
  // spec 有但运行时没有的（例如刚改 spec、还没同步）
  for (const spec of specRows) {
    if (!runtimeRows.some((row) => row.id === spec.id)) {
      all.push({ key: spec.id, code: spec.code, title: spec.title, spec, runtime: undefined as never, diffs: ["运行时缺失"] });
    }
  }

  return (
    <Drawer open={open} width={760} onClose={onClose} title="菜单差异：.modu/system.json vs 运行时">
      <Space direction="vertical" size={10} style={{ width: "100%" }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          运行时覆盖存在数据库；点「按 spec 重新同步」会用声明全量覆盖回去。这里只读。
        </Typography.Text>
        <Table
          size="small"
          rowKey="key"
          dataSource={all}
          pagination={false}
          columns={[
            { title: "节点", dataIndex: "code", width: 100, render: (code: string) => <Typography.Text code style={{ fontSize: 12 }}>{code}</Typography.Text> },
            { title: "名称", dataIndex: "title", width: 140 },
            {
              title: "spec",
              key: "spec",
              render: (_v, row) =>
                row.spec ? (
                  <Typography.Text style={{ fontSize: 12 }}>
                    {row.spec.title} · 排序 {row.spec.sort} · {row.spec.visible ? "显示" : "隐藏"}
                  </Typography.Text>
                ) : (
                  <Tag color="orange">未声明</Tag>
                ),
            },
            {
              title: "运行时",
              key: "runtime",
              render: (_v, row) =>
                row.runtime ? (
                  <Typography.Text style={{ fontSize: 12 }}>
                    {row.runtime.title} · 排序 {row.runtime.sort} · {row.runtime.visible ? "显示" : "隐藏"}
                  </Typography.Text>
                ) : (
                  <Tag color="red">缺失</Tag>
                ),
            },
            {
              title: "差异",
              key: "diff",
              width: 180,
              render: (_v, row) =>
                row.diffs.length === 0 ? <Tag color="green">一致</Tag> : <Space size={4} wrap>{row.diffs.map((diff) => <Tag key={diff} color="orange">{diff}</Tag>)}</Space>,
            },
          ]}
        />
      </Space>
    </Drawer>
  );
}
