/**
 * workbench 登录页（server 模式）：POST /api/auth/login → JWT → 注入 proxy provider。
 * 仅 server 模式（`MODU_SERVER_URL` 已配置）时可达——纯浏览器模式不出现此路由。
 *
 * 两段式：登录成功后若服务端回 `mustChangePassword`（管理员刚重置过口令），
 * 直接换成「设新口令」这一段再放行。不弹窗、不跳到别的页面——改口令是登录流程的一部分，
 * 挡住它的每一层都会让人去找「跳过」按钮。旧口令不用再输一遍：就是刚登录用的那一个。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Button, Card, Divider, Form, Input, Tag, Typography } from "antd";
import { UserOutlined, LockOutlined } from "@ant-design/icons";

import { changePassword, fetchDemoAccounts, login, type DemoLoginAccount, type DemoLoginHints } from "../../../server/config.ts";
import { clearServerUnauthorized } from "../../../server/authState.ts";

export function LoginPage({ onSuccess }: { onSuccess: () => void }): ReactElement {
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm();
  const [demo, setDemo] = useState<DemoLoginHints | undefined>(undefined);
  /** 登录已通过但被要求改口令：保留刚用过的口令供改密验旧 */
  const [pending, setPending] = useState<{ username: string; password: string } | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    void fetchDemoAccounts().then((hints) => {
      if (cancelled || !hints.enabled) return;
      setDemo(hints);
      const account = hints.accounts.find((item) => item.username === hints.defaultUsername) ?? hints.accounts[0];
      form.setFieldsValue({ username: account?.username ?? hints.defaultUsername, password: hints.password });
    });
    return () => {
      cancelled = true;
    };
  }, [form]);

  const fillDemo = (account: DemoLoginAccount): void => {
    form.setFieldsValue({ username: account.username, password: demo?.password ?? "" });
    setError(undefined);
  };

  const onFinish = async (values: { username?: string; password?: string }): Promise<void> => {
    if (!values.username || !values.password) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await login(values.username, values.password);
      if (!result.ok) {
        setError(result.error ?? "登录失败");
        return;
      }
      if (result.mustChangePassword) {
        setPending({ username: values.username, password: values.password });
        return;
      }
      // 登录成功 = 未授权态结束：清掉全局标记，避免「需要登录」提示粘在外壳上
      clearServerUnauthorized();
      onSuccess();
    } catch {
      setError("server 不可达，请确认已启动");
    } finally {
      setBusy(false);
    }
  };

  const onChangePassword = async (values: { next?: string; confirm?: string }): Promise<void> => {
    if (!pending || !values.next) return;
    if (values.next !== values.confirm) {
      setError("两次输入的新口令不一致");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await changePassword(pending.password, values.next);
      if (!result.ok) {
        setError(result.error ?? "改口令失败");
        return;
      }
      onSuccess();
    } catch {
      setError("server 不可达，请确认已启动");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: "100vh", padding: "24px 12px", background: "#f0f2f5", boxSizing: "border-box" }}>
      <Card style={{ width: 460, maxWidth: "100%" }}>
        <Typography.Title level={4} style={{ textAlign: "center", marginBottom: 24 }}>
          {pending ? "请设置新口令" : "登录"}
        </Typography.Title>
        {pending ? (
          <>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 16 }}>
              「{pending.username}」的口令由管理员设置，需要先改成你自己的口令才能继续。
            </Typography.Paragraph>
            <Form onFinish={onChangePassword as never} layout="vertical">
              <Form.Item name="next" label="新口令" rules={[{ required: true, message: "请输入新口令" }]}>
                <Input.Password prefix={<LockOutlined />} placeholder="至少 6 位" autoFocus />
              </Form.Item>
              <Form.Item name="confirm" label="再输一次" rules={[{ required: true, message: "请再输一次新口令" }]}>
                <Input.Password prefix={<LockOutlined />} placeholder="再输一次" />
              </Form.Item>
              {error ? (
                <Typography.Text type="danger" style={{ display: "block", marginBottom: 12 }}>
                  {error}
                </Typography.Text>
              ) : null}
              <Button type="primary" htmlType="submit" block loading={busy}>
                保存并进入
              </Button>
            </Form>
          </>
        ) : (
          <>
            <Form form={form} onFinish={onFinish as never} layout="vertical">
              <Form.Item name="username" rules={[{ required: true, message: "请输入用户名" }]}>
                <Input prefix={<UserOutlined />} placeholder="用户名" />
              </Form.Item>
              <Form.Item name="password" rules={[{ required: true, message: "请输入口令" }]}>
                <Input.Password prefix={<LockOutlined />} placeholder="口令" />
              </Form.Item>
              {error ? (
                <Typography.Text type="danger" style={{ display: "block", marginBottom: 12 }}>
                  {error}
                </Typography.Text>
              ) : null}
              <Button type="primary" htmlType="submit" block loading={busy}>
                登录
              </Button>
            </Form>
            {demo?.enabled ? (
              <>
                <Divider style={{ margin: "18px 0 12px" }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    演示账号（点击可填入）
                  </Typography.Text>
                </Divider>
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8, lineHeight: 1.6 }}>
                  默认账号 <Typography.Text code>{demo.defaultUsername}</Typography.Text>，统一口令{" "}
                  <Typography.Text code>{demo.password || "（见项目说明）"}</Typography.Text>。
                  不同账号对应不同角色和数据范围，可切换账号验证权限：
                </Typography.Paragraph>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 300, overflowY: "auto", paddingRight: 2 }}>
                  {demo.accounts.map((account) => (
                    <div
                      key={account.username}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "7px 9px",
                        border: "1px solid #f0f0f0",
                        borderRadius: 6,
                        background: account.username === demo.defaultUsername ? "#f6ffed" : "#fafafa",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
                          <Typography.Text code>{account.username}</Typography.Text>
                          <Tag color={account.username === demo.defaultUsername ? "green" : "blue"} style={{ marginInlineEnd: 0 }}>
                            {account.role || "演示账号"}
                          </Tag>
                          {account.username === demo.defaultUsername ? (
                            <Tag color="green" style={{ marginInlineEnd: 0 }}>
                              默认
                            </Tag>
                          ) : null}
                          {account.nickname ? (
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                              {account.nickname}
                            </Typography.Text>
                          ) : null}
                        </div>
                        {account.note ? (
                          <div style={{ fontSize: 11, color: "#8c8c8c", lineHeight: 1.55, marginTop: 2 }}>{account.note}</div>
                        ) : null}
                      </div>
                      <Button size="small" onClick={() => fillDemo(account)} style={{ flex: "none" }}>
                        填入
                      </Button>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </>
        )}
      </Card>
    </div>
  );
}
