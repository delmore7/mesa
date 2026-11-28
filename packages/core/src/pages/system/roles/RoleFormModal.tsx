/**
 * 角色新增/编辑表单。
 *
 * 标识（code）创建后不可改：授权关系、审计、用户绑定都按 code 引用，
 * 允许改 code 等于允许静默改变"谁有什么权限"。要改就新建一个再迁移。
 *
 * **没有「数据范围」字段**（N 卡 A1）：数据范围挂在 IAM 的「角色 × 权限码」上，
 * 不挂在角色上。一个角色可以对 A 资源看全部、对 B 只看本组织，用单个下拉表达不了。
 * 范围在权限矩阵里按权限码设置（cockpit R3），这里只显示派生结果。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Alert, Form, Input, InputNumber, Modal, Select, Typography } from "antd";

import {
  SYSTEM_SCOPE_LABEL,
  SYSTEM_STATUS,
  SYSTEM_STATUS_LABEL,
  type SystemRole,
} from "../../../system/types.ts";

export interface RoleFormValues {
  code: string;
  name: string;
  description?: string;
  sort?: number;
  status: SystemRole["status"];
}

export function RoleFormModal({
  open,
  role,
  members,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  role?: SystemRole;
  /** 该角色的成员数（用于提示"删除前要解绑"） */
  members: number;
  onCancel: () => void;
  onSubmit: (values: RoleFormValues, id?: string) => Promise<boolean>;
}): ReactElement {
  const [form] = Form.useForm<RoleFormValues>();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (role) {
      form.setFieldsValue({
        code: role.code,
        name: role.name,
        description: role.description,
        sort: role.sort,
        status: role.status,
      });
    } else {
      form.resetFields();
      form.setFieldsValue({ status: "active" });
    }
  }, [open, role, form]);

  const submit = async (): Promise<void> => {
    const values = await form.validateFields();
    setSubmitting(true);
    try {
      await onSubmit(values, role?.id);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={role ? `编辑角色 · ${role.name}` : "新建角色"}
      width={560}
      okText="保存"
      cancelText="取消"
      confirmLoading={submitting}
      onOk={() => void submit()}
      onCancel={onCancel}
      destroyOnClose
    >
      <Form<RoleFormValues> form={form} layout="vertical" autoComplete="off">
        <Form.Item
          name="code"
          label="角色标识"
          rules={[
            { required: true, message: "请输入角色标识" },
            {
              pattern: /^[a-z][a-z0-9_]{2,31}$/,
              message: "3–32 位，小写字母开头，可含数字与下划线",
            },
          ]}
          extra="创建后不可修改（权限与用户绑定按它引用）"
        >
          <Input placeholder="biz_operator" disabled={!!role} autoFocus={!role} />
        </Form.Item>

        <Form.Item name="name" label="角色名称" rules={[{ required: true, message: "请输入角色名称" }]}>
          <Input placeholder="业务操作员" />
        </Form.Item>

        <Form.Item label="数据范围">
          <Typography.Text type="secondary">
            {role?.dataScope
              ? `当前最宽一档：${SYSTEM_SCOPE_LABEL[role.dataScope]}（派生值，改不在这里改）`
              : "尚未授权任何权限码"}
            。数据范围按「角色 × 权限码」设置，入口在权限矩阵（cockpit）。
          </Typography.Text>
        </Form.Item>

        <Form.Item name="status" label="状态">
          <Select
            disabled={role?.isProtected}
            options={SYSTEM_STATUS.map((status) => ({
              label: SYSTEM_STATUS_LABEL[status],
              value: status,
            }))}
          />
        </Form.Item>

        <Form.Item name="sort" label="排序">
          <InputNumber min={0} max={9999} style={{ width: "100%" }} placeholder="数字越小越靠前" />
        </Form.Item>

        <Form.Item name="description" label="描述">
          <Input.TextArea rows={2} placeholder="这个角色能做什么（可空）" />
        </Form.Item>

        {role?.isBuiltin || role?.isProtected ? (
          <Alert
            type="warning"
            showIcon
            message={role?.isProtected ? "受保护角色" : "内置角色"}
            description={
              role?.isProtected
                ? "受保护角色不能删除、不能停用、数据范围锁定；它是防事故规则的判定基准。"
                : "内置角色不能删除（可停用）；如需不同的权限语义，请新建自定义角色。"
            }
          />
        ) : null}

        {role && !role.isBuiltin && members > 0 ? (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 8 }}
            message={`该角色还有 ${members} 个成员`}
            description="删除前需先在用户管理里解除绑定（避免出现没有角色的账号）。"
          />
        ) : null}
      </Form>
    </Modal>
  );
}
