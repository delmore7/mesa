/**
 * 登录页。
 *
 * MVP：用户名 + 密码，错误提示不区分「用户不存在」与「密码错误」（避免枚举）。
 * 演示账号直接列在页面上，便于首次使用；生产环境应通过构建变量关闭。
 *
 * 项目模式（workspace / hub 配置源，studio-scope.md §1b 凭据模型）：
 * 账号清单来自项目 iam.json 的授权数据。本机已有该用户口令记录的 → 密码登录；
 * 没有的（项目目录刚拷到本机）→ 测试直登。正式认证等服务端阶段。
 */
import { useState, type ReactElement } from "react";
import { Alert, Button, Card, Divider, Form, Input, Space, Table, Tag, Typography } from "antd";
import { LockOutlined, UserOutlined } from "@ant-design/icons";

import { DEMO_ACCOUNTS, SEED_PASSWORD, iamStore, useIam } from "../../iam/store.ts";
import { getConfigSource } from "../../config/configSource.ts";
import { getServerUrl, isServerAuthDisabled, isServerMode, setToken } from "../../server/config.ts";
import { getApp } from "../../apps/store.ts";
import type { IamUser } from "../../iam/model.ts";
import { currentBrand } from "../../theme/brand.ts";
import { useTheme } from "../../theme/store.ts";
import { ModuLogo } from "../../theme/Logo.tsx";

interface LoginValues {
  username: string;
  password: string;
}

export function Login(): ReactElement {
  const [form] = Form.useForm<LoginValues>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const iam = useIam();
  // 配置源在 bootstrap（渲染前）就已切好，这里读一次即可
  const projectMode = getConfigSource().kind === "workspace" || getConfigSource().kind === "hub";
  // 品牌位（theming.md §5.2）：登录页不再写死 "Oct Modu"
  const { tokens } = useTheme();
  const brandName = tokens.brand.name ?? currentBrand(projectMode ? getApp().title : undefined);

  /*
   * 服务端模式：口令必须由 serve 校验（`POST /api/auth/login` → JWT），**不能**回落到浏览器本地库。
   * 为什么必须分开：本地库的账号与口令是「这台浏览器」的事，服务端的 `modu_auth_credential` 才是
   * 部署事实。混用会出现两种事故：刚设好的服务端口令登不进去；或者本地随便一个账号能进服务端页面。
   * `isServerAuthDisabled()` 为真时（开发态逃生口）不设登录门，与 routes 的判定保持一致。
   */
  const serverMode = isServerMode() && !isServerAuthDisabled();

  const onFinish = async (values: LoginValues): Promise<void> => {
    setSubmitting(true);
    setError(undefined);
    try {
      if (serverMode) {
        const response = await fetch(`${getServerUrl()}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: values.username, password: values.password }),
        });
        if (!response.ok) {
          // 服务端只回「口令不匹配」这类统一文案，不回显账号是否存在
          const payload = (await response.json().catch(() => undefined)) as { reason?: string; error?: string } | undefined;
          setError(payload?.reason ?? payload?.error ?? `登录失败（HTTP ${response.status}）`);
          return;
        }
        const payload = (await response.json()) as { token?: string; mustChangePassword?: boolean };
        if (!payload.token) {
          setError("服务端没有返回令牌");
          return;
        }
        setToken(payload.token);
        /*
         * 拿到令牌后**重载一次**：登出态下路由已经停在 `#/`，再 applyHref("#/") 是 no-op，
         * 而 IAM 门只在渲染期判令牌——不重载就会停在登录页（表单都填着、也没有报错，最难查）。
         * 重载后 bootstrap 带着 token 重启，路由直接进应用。改密引导由路由层处理。
         */
        window.location.reload();
        return;
      }
      const result = iamStore.login(values.username, values.password);
      if (!result.ok) setError(result.message ?? "登录失败");
    } finally {
      setSubmitting(false);
    }
  };

  const directLogin = (user: IamUser): void => {
    setError(undefined);
    const result = iamStore.loginWithoutPassword(user.id);
    if (!result.ok) setError(result.message ?? "登录失败");
  };

  const passwordLogin = (user: IamUser): void => {
    setError(undefined);
    form.setFieldsValue({ username: user.username, password: "" });
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--modu-login-bg)",
        padding: 24,
      }}
    >
      <Space direction="vertical" size={16} style={{ width: 420, maxWidth: "100%" }}>
        <Card>
          <Space direction="vertical" size={4} style={{ width: "100%", marginBottom: 16 }}>
            <Space size={10} align="center">
              <ModuLogo tokens={tokens} size={26} />
              <Typography.Title level={3} style={{ margin: 0 }}>
                {brandName}
              </Typography.Title>
            </Space>
            <Typography.Text type="secondary">低代码业务平台</Typography.Text>
          </Space>

          {error ? (
            <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />
          ) : null}

          <Form<LoginValues> form={form} layout="vertical" onFinish={onFinish} autoComplete="off">
            <Form.Item
              name="username"
              label="用户名"
              rules={[{ required: true, message: "请输入用户名" }]}
            >
              <Input prefix={<UserOutlined />} placeholder="admin" autoFocus />
            </Form.Item>
            <Form.Item
              name="password"
              label="密码"
              rules={[{ required: true, message: "请输入密码" }]}
            >
              <Input.Password prefix={<LockOutlined />} placeholder="至少 6 位" />
            </Form.Item>
            <Button type="primary" htmlType="submit" block loading={submitting}>
              登录
            </Button>
          </Form>
        </Card>

        {serverMode ? (
          <Card size="small" title="服务端登录">
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
              口令由服务端（<Typography.Text code>{getServerUrl()}</Typography.Text>）校验，登录后拿到 JWT。
              账号在 <Typography.Text code>.modu/iam.json</Typography.Text>，口令摘要只存服务端凭据表。
              首次部署用 <Typography.Text code>modu admin credential set</Typography.Text> 设初始口令。
            </Typography.Paragraph>
          </Card>
        ) : projectMode ? (
          <Card size="small" title="项目账号" styles={{ body: { paddingTop: 8 } }}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
              本地项目模式：账号与权限来自项目目录（.modu/iam.json）。本机已有口令记录的账号请用密码登录；
              没有记录的（项目刚拷到本机）可测试直登，登录后由管理员重置口令。
              种子账号初始口令 <Typography.Text code>{SEED_PASSWORD}</Typography.Text>。
              正式认证等服务端阶段。
            </Typography.Paragraph>
            <Table
              size="small"
              pagination={false}
              rowKey="id"
              dataSource={iam.users.filter((item) => item.status === "active")}
              columns={[
                {
                  title: "账号",
                  dataIndex: "username",
                  render: (value: string, record: IamUser) => (
                    <Space size={4}>
                      <Typography.Text code>{value}</Typography.Text>
                      <Typography.Text type="secondary">{record.nickname}</Typography.Text>
                    </Space>
                  ),
                },
                {
                  title: "角色",
                  render: (_: unknown, record: IamUser) =>
                    iamStore
                      .rolesOfUser(record.id)
                      .map((role) => role.name)
                      .join("、") || "—",
                },
                {
                  title: "操作",
                  width: 96,
                  render: (_: unknown, record: IamUser) =>
                    record.passwordHash ? (
                      <Button size="small" onClick={() => passwordLogin(record)}>
                        密码登录
                      </Button>
                    ) : (
                      <Button size="small" type="primary" ghost onClick={() => directLogin(record)}>
                        直登
                      </Button>
                    ),
                },
              ]}
            />
          </Card>
        ) : (
          <Card size="small" title="演示账号" styles={{ body: { paddingTop: 8 } }}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
              初始密码统一为 <Typography.Text code>{SEED_PASSWORD}</Typography.Text>。
              三个账号的可见数据范围不同，可用于验证数据权限。
            </Typography.Paragraph>
            <Table
              size="small"
              pagination={false}
              rowKey="username"
              dataSource={DEMO_ACCOUNTS.map((item) => ({ ...item }))}
              columns={[
                {
                  title: "用户名",
                  dataIndex: "username",
                  render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
                },
                {
                  title: "角色",
                  dataIndex: "role",
                  render: (value: string) => (
                    <Tag color={value === "超级管理员" ? "magenta" : "blue"}>{value}</Tag>
                  ),
                },
                { title: "说明", dataIndex: "note" },
              ]}
            />
          </Card>
        )}

        <Divider style={{ margin: 0 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {projectMode
              ? "授权数据在项目 .modu/iam.json（不含口令）；口令只存本机自有库"
              : "账号与权限存储在本机自有库（IndexedDB）"}
          </Typography.Text>
        </Divider>
      </Space>
    </div>
  );
}
