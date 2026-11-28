/**
 * 用户管理主体（P2：搜索 / 组织 / 状态筛选 + 主组织名 + 更新时间）。
 *
 * 从 `index.tsx` 拆出来是为了守住 page-layout.md 的「index 只做编排」：
 * 筛选状态与列表派生逻辑放在这里，index 只剩 <SystemSectionGate>。
 */
import { useMemo, useState, type ReactElement } from "react";
import { Alert, Button, Card, Input, Select, Space, Typography } from "antd";
import { PlusOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";

import { useIam } from "../../../iam/store.ts";
import { systemStore, useSystem } from "../../../system/store.ts";
import { SYSTEM_WRITE_PERMISSIONS, type SystemUser } from "../../../system/types.ts";

import { SectionEmpty } from "../../../components/system-kit/feedback.tsx";
import { canWrite } from "../../../components/system-kit/permissions.ts";
import { UserFormModal } from "./UserFormModal.tsx";
import { UserTable } from "./UserTable.tsx";
import { useUserActions } from "./useUserActions.ts";

export function UsersBody(): ReactElement {
  const state = useSystem();
  const iam = useIam();
  const [editing, setEditing] = useState<SystemUser | "new" | undefined>();
  const [query, setQuery] = useState("");
  const [org, setOrg] = useState<string>("all");
  const [status, setStatus] = useState<"all" | "active" | "disabled">("all");
  const writable = canWrite(SYSTEM_WRITE_PERMISSIONS.users);
  const actions = useUserActions(() => setEditing(undefined));

  const orgName = useMemo(() => {
    const map = new Map(iam.orgs.map((item) => [item.code, item.name]));
    return (code?: string): string => (code ? (map.get(code) ?? code) : "—");
  }, [iam.orgs]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return state.users.filter((user) => {
      if (org !== "all" && (user.orgCode ?? "") !== org) return false;
      if (status !== "all" && user.status !== status) return false;
      if (!needle) return true;
      return [user.username, user.nickname, user.email ?? "", user.mobile ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [state.users, query, org, status]);

  const orgOptions = [
    { value: "all", label: "全部组织" },
    ...iam.orgs.map((item) => ({ value: item.code, label: item.name })),
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Alert
        type="info"
        showIcon
        message="这是本项目的业务账号，存在项目授权文件 .modu/iam.json 里（可 git、可评审）"
        description={
          <Typography.Text type="secondary">
            账号与角色由服务端授权文件决定，口令摘要在服务端凭据表（不进项目目录）。
            旧骨架账号表（<Typography.Text code>modu_sys_user</Typography.Text>）已降为迁移输入，只读保留。
            {writable ? null : "　当前身份只读。"}
          </Typography.Text>
        }
      />

      <Card
        size="small"
        title={
          <Space>
            用户
            <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
              共 {state.users.length} 个
            </Typography.Text>
          </Space>
        }
        extra={
          <Space>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void systemStore.refresh()}>
              刷新
            </Button>
            {writable ? (
              <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setEditing("new")}>
                新建用户
              </Button>
            ) : null}
          </Space>
        }
      >
        <Space size={8} wrap style={{ marginBottom: 12 }}>
          <Input
            size="small"
            allowClear
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            prefix={<SearchOutlined />}
            placeholder="搜索姓名 / 账号 / 邮箱 / 手机"
            style={{ width: 260 }}
          />
          <Select size="small" value={org} onChange={setOrg} options={orgOptions} style={{ width: 160 }} />
          <Select
            size="small"
            value={status}
            onChange={(value) => setStatus(value)}
            style={{ width: 120 }}
            options={[
              { value: "all", label: "全部状态" },
              { value: "active", label: "启用" },
              { value: "disabled", label: "停用" },
            ]}
          />
          <Button
            size="small"
            type="link"
            onClick={() => {
              setQuery("");
              setOrg("all");
              setStatus("all");
            }}
          >
            重置
          </Button>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {filtered.length} / {state.users.length} 人
          </Typography.Text>
        </Space>

        {filtered.length === 0 ? (
          <SectionEmpty
            description={state.users.length === 0 ? "还没有用户" : "没有匹配的用户"}
            action={
              state.users.length === 0 && writable ? (
                <Button type="primary" onClick={() => setEditing("new")}>
                  新建第一个用户
                </Button>
              ) : undefined
            }
          />
        ) : (
          <UserTable
            users={filtered}
            roles={state.roles}
            orgName={orgName}
            canWrite={writable}
            onEdit={setEditing}
            onToggleStatus={(user) => void actions.toggleStatus(user)}
            onDelete={(user) => void actions.remove(user)}
          />
        )}
      </Card>

      <UserFormModal
        open={editing !== undefined}
        user={editing === "new" ? undefined : editing}
        roles={state.roles}
        onCancel={() => setEditing(undefined)}
        onSubmit={actions.submit}
        onDelete={(user) => {
          setEditing(undefined);
          void actions.remove(user);
        }}
      />
    </Space>
  );
}
