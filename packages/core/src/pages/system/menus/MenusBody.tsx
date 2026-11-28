/**
 * 菜单管理主体（P2：拆分 + 漂移计数 + spec 差异抽屉）。
 *
 * 管理的是**骨架自身的导航**（系统管理分组下的页面），不是业务菜单。
 * 业务菜单来自 `menus.json`，两者不混：骨架随壳走、业务随项目走。
 *
 * 可调项：显示名、排序、是否可见（改名不改路由，路由由 spec 声明）。
 */
import { useMemo, useState, type ReactElement } from "react";
import { Alert, Badge, Button, Card, Space, Typography } from "antd";
import { DiffOutlined, ReloadOutlined } from "@ant-design/icons";

import { systemStore, useSystem } from "../../../system/store.ts";
import { systemMenuRows } from "../../../system/menu.ts";
import { SYSTEM_WRITE_PERMISSIONS } from "../../../system/types.ts";

import { SectionEmpty, useWriteFeedback } from "../../../components/system-kit/feedback.tsx";
import { canWrite } from "../../../components/system-kit/permissions.ts";
import { MenuDriftDrawer } from "./MenuDriftDrawer.tsx";
import { MenuEditModal } from "./MenuEditModal.tsx";
import { MenuTable, type SystemMenuView } from "./MenuTable.tsx";
import { toMenuRows } from "./rows.ts";

export function MenusBody(): ReactElement {
  const state = useSystem();
  const { notifyAsync } = useWriteFeedback();
  const writable = canWrite(SYSTEM_WRITE_PERMISSIONS.menus);
  const [editing, setEditing] = useState<SystemMenuView | undefined>();
  const [driftOpen, setDriftOpen] = useState(false);

  const rows = useMemo<SystemMenuView[]>(() => toMenuRows(state.menus), [state.menus]);
  const specRows = useMemo(() => systemMenuRows(state.spec), [state.spec]);
  const drifts = useMemo(
    () =>
      rows.filter((row) => {
        const spec = specRows.find((item) => item.id === row.id);
        if (!spec) return true;
        return (
          spec.title !== row.title ||
          spec.sort !== row.sort ||
          spec.visible !== row.visible ||
          (spec.path ?? "") !== (row.path ?? "") ||
          (spec.permissionCode ?? "") !== (row.permissionCode ?? "")
        );
      }),
    [rows, specRows],
  );

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Card
        size="small"
        title={
          <Space>
            骨架导航
            <Typography.Text type="secondary" style={{ fontWeight: 400 }}>共 {rows.length} 个节点</Typography.Text>
            {drifts.length > 0 ? <Badge count={drifts.length} color="orange" title="运行时覆盖项" /> : null}
          </Space>
        }
        extra={
          <Space>
            <Button size="small" icon={<DiffOutlined />} onClick={() => setDriftOpen(true)}>
              查看 spec 差异
            </Button>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void systemStore.refresh()}>
              刷新
            </Button>
            <Button
              size="small"
              disabled={!writable}
              onClick={() =>
                void notifyAsync(
                  systemStore
                    .resyncMenus()
                    .then((result) =>
                      result.ok ? { ok: true, value: result.value } : { ok: false, error: result.error, message: result.message },
                    ),
                  "已按 spec 重新同步骨架导航",
                )
              }
              title="按 .modu/system.json 的页面声明覆盖标题/图标/排序"
            >
              按 spec 重新同步
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <Alert
            type="info"
            showIcon
            message="这里管理的是「系统管理」自身的导航，不是业务菜单"
            description={
              <Typography.Text type="secondary">
                页面标题、图标与排序来自项目声明（<Typography.Text code>.modu/system.json</Typography.Text>）。
                在本页改的是**运行时覆盖**（存数据库）；点「按 spec 重新同步」会用声明重新覆盖回去。
                想永久修改请改项目文件（可 git、可评审）。
              </Typography.Text>
            }
          />
          {drifts.length > 0 ? (
            <Alert
              type="warning"
              showIcon
              message={`${drifts.length} 个节点有运行时覆盖（与 spec 不一致）`}
              description="刷新或重新同步会回到 spec 声明；差异见「查看 spec 差异」。"
            />
          ) : null}

          {rows.length === 0 ? (
            <SectionEmpty description="没有骨架导航节点（请检查 spec.pages）" />
          ) : (
            <MenuTable rows={rows} canWrite={writable} onEdit={setEditing} />
          )}
        </Space>
      </Card>

      <MenuEditModal
        open={editing !== undefined}
        menu={editing}
        onCancel={() => setEditing(undefined)}
        onSubmit={async (values) => {
          if (!editing) return false;
          const ok = await notifyAsync(systemStore.patchMenu(editing.id, values), "菜单已更新（仅影响运行时展示）");
          if (ok) setEditing(undefined);
          return ok;
        }}
      />

      <MenuDriftDrawer open={driftOpen} onClose={() => setDriftOpen(false)} specRows={specRows} runtimeRows={rows} />
    </Space>
  );
}
