/**
 * 用户新增/编辑表单（弹窗）。
 *
 * 编辑时口令留空 = 不改（避免管理员为了改个名字被迫重置口令）。
 * 表单自己不渲染提交按钮：由 Modal 的 onOk 统一驱动（与 studio IAM 同约定）。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Alert, Form, Input, Modal, Select, Typography } from "antd";

import {
  MIN_PASSWORD_LENGTH,
  SYSTEM_STATUS,
  SYSTEM_STATUS_LABEL,
  validatePassword,
  type SystemRole,
  type SystemUser,
} from "../../../system/types.ts";

export interface UserFormValues {
  username: string;
  nickname: string;
  email?: string;
  mobile?: string;
  orgCode?: string;
  remark?: string;
  status: SystemUser["status"];
  roleCodes: string[];
  password?: string;
}

export function UserFormModal({
  open,
  user,
  roles,
  onCancel,
  onSubmit,
  onDelete,
}: {
  open: boolean;
  user?: SystemUser;
  roles: SystemRole[];
  onCancel: () => void;
  onSubmit: (values: UserFormValues, id?: string) => Promise<boolean>;
  onDelete: (user: SystemUser) => void;
}): ReactElement {
  const [form] = Form.useForm<UserFormValues>();
  const [submitting, setSubmitting] = useState(false);
  const isEdit = !!user;

  useEffect(() => {
    if (!open) return;
    if (user) {
      form.setFieldsValue({
        username: user.username,
        nickname: user.nickname,
        email: user.email,
        mobile: user.mobile,
        orgCode: user.orgCode,
        remark: user.remark,
        status: user.status,
        roleCodes: user.roleCodes,
        password: undefined,
      });
    } else {
      form.resetFields();
      form.setFieldsValue({ status: "active", roleCodes: [] });
    }
  }, [open, user, form]);

  const submit = async (): Promise<void> => {
    const values = await form.validateFields();
    setSubmitting(true);
    try {
      await onSubmit(values, user?.id);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={isEdit ? `编辑用户 · ${user?.username}` : "新建用户"}
      width={640}
      okText="保存"
      cancelText="取消"
      confirmLoading={submitting}
      onOk={() => void submit()}
      onCancel={onCancel}
      destroyOnClose
      footer={(originNode) => (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            {isEdit ? (
              <Typography.Link type="danger" onClick={() => user && onDelete(user)}>
                删除该用户
              </Typography.Link>
            ) : null}
          </div>
          <div>{originNode}</div>
        </div>
      )}
    >
      <Form<UserFormValues> form={form} layout="vertical" autoComplete="off">
        <Form.Item
          name="username"
          label="用户名"
          rules={[
            { required: true, message: "请输入用户名" },
            {
              pattern: /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/,
              message: "3–32 位，字母或数字开头，可含 . _ -（保存时统一转小写）",
            },
          ]}
          extra={isEdit ? "用户名创建后一般不改（改后旧账号立即失效）" : undefined}
        >
          <Input placeholder="zhangsan" autoFocus />
        </Form.Item>

        <Form.Item
          name="nickname"
          label="姓名"
          rules={[{ required: true, message: "请输入姓名" }]}
        >
          <Input placeholder="张三" />
        </Form.Item>

        <Form.Item
          name="password"
          label={isEdit ? "重置口令（留空表示不改）" : "初始口令"}
          rules={
            isEdit
              ? [
                  {
                    validator: (_rule, value: string | undefined) =>
                      !value || validatePassword(value)
                        ? Promise.resolve()
                        : Promise.reject(new Error(`口令至少 ${MIN_PASSWORD_LENGTH} 位`)),
                  },
                ]
              : [
                  { required: true, message: "请输入初始口令" },
                  {
                    validator: (_rule, value: string | undefined) =>
                      value && validatePassword(value)
                        ? Promise.reject(new Error(`口令至少 ${MIN_PASSWORD_LENGTH} 位`))
                        : Promise.resolve(),
                  },
                ]
          }
        >
          <Input.Password placeholder={`至少 ${MIN_PASSWORD_LENGTH} 位`} autoComplete="new-password" />
        </Form.Item>

        <Form.Item name="roleCodes" label="角色">
          <Select
            mode="multiple"
            placeholder="可多选；不选则没有任何角色"
            options={roles.map((role) => ({
              label: `${role.name}（${role.code}）`,
              value: role.code,
            }))}
          />
        </Form.Item>

        <Form.Item name="status" label="状态">
          <Select
            options={SYSTEM_STATUS.map((value) => ({
              label: SYSTEM_STATUS_LABEL[value],
              value,
            }))}
          />
        </Form.Item>

        <Form.Item name="orgCode" label="组织编码" extra="组织树属于平台 IAM；这里只留一个业务侧引用">
          <Input placeholder="SHA（可空）" />
        </Form.Item>

        <Form.Item name="email" label="邮箱" rules={[{ type: "email", message: "邮箱格式不正确" }]}>
          <Input placeholder="zhangsan@example.com（可空）" />
        </Form.Item>

        <Form.Item name="mobile" label="手机号">
          <Input placeholder="13800000000（可空）" />
        </Form.Item>

        <Form.Item name="remark" label="备注">
          <Input.TextArea rows={2} placeholder="可空" />
        </Form.Item>

        {!isEdit ? (
          <Alert
            type="info"
            showIcon
            message="创建后请把初始口令告知使用人，并要求其首次登录后修改。"
          />
        ) : null}

        {/* 防事故提示：不提交，仅展示约束，避免用户点了保存才发现 */}
        <Form.Item shouldUpdate noStyle>
          {() => {
            const codes = (form.getFieldValue("roleCodes") as string[] | undefined) ?? [];
            const status = form.getFieldValue("status");
            const dropsAdmin =
              isEdit &&
              user?.roleCodes.some((code) => roles.find((role) => role.code === code)?.isProtected) &&
              !codes.some((code) => roles.find((role) => role.code === code)?.isProtected);
            if (!dropsAdmin && status !== "disabled") return null;
            return (
              <Alert
                type="warning"
                showIcon
                style={{ marginTop: 8 }}
                message="可能触发防事故校验"
                description="停用账号或摘掉受保护角色时，如果它是最后一个可用的系统管理员，保存会被拒绝。"
              />
            );
          }}
        </Form.Item>
      </Form>
    </Modal>
  );
}
