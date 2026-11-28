/**
 * 骨架导航编辑（只改展示属性）。
 *
 * 刻意**不允许**改 path / permissionCode / kind：
 *  - path 由 spec 声明并驱动路由，改了会让菜单指向不存在的页面（点了 404）
 *  - permissionCode 是权限边界，能在这里改等于能给自己减一道门
 *  - kind 决定渲染方式，不是"展示属性"
 * 要改这些请改项目文件（可 git、可评审）。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Alert, Form, Input, InputNumber, Modal, Switch, Typography } from "antd";

import type { SystemMenuView } from "./MenuTable.tsx";

export interface MenuEditValues {
  title: string;
  sort: number;
  visible: boolean;
}

export function MenuEditModal({
  open,
  menu,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  menu?: SystemMenuView;
  onCancel: () => void;
  onSubmit: (values: MenuEditValues) => Promise<boolean>;
}): ReactElement {
  const [form] = Form.useForm<MenuEditValues>();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open || !menu) return;
    form.setFieldsValue({ title: menu.title, sort: menu.sort, visible: menu.visible });
  }, [open, menu, form]);

  const submit = async (): Promise<void> => {
    const values = await form.validateFields();
    setSubmitting(true);
    try {
      await onSubmit(values);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={`编辑导航 · ${menu?.title ?? ""}`}
      width={520}
      okText="保存"
      cancelText="取消"
      confirmLoading={submitting}
      onOk={() => void submit()}
      onCancel={onCancel}
      destroyOnClose
    >
      <Form<MenuEditValues> form={form} layout="vertical">
        <Form.Item name="title" label="显示名称" rules={[{ required: true, message: "请输入名称" }]}>
          <Input placeholder="用户管理" autoFocus />
        </Form.Item>

        <Form.Item name="sort" label="排序" extra="数字越小越靠前（同级之间比较）">
          <InputNumber min={0} max={9999} style={{ width: "100%" }} />
        </Form.Item>

        <Form.Item name="visible" label="在侧栏显示" valuePropName="checked">
          <Switch />
        </Form.Item>

        {menu ? (
          <Alert
            type="info"
            showIcon
            message="路由与权限码不可在此修改"
            description={
              <Typography.Text type="secondary">
                当前路由 <Typography.Text code>{menu.path ?? "—"}</Typography.Text>，
                权限码 <Typography.Text code>{menu.permissionCode ?? "—"}</Typography.Text>。
                这两项由项目声明（<Typography.Text code>.modu/system.json</Typography.Text>）决定，
                改它需要改项目文件。
              </Typography.Text>
            }
          />
        ) : null}
      </Form>
    </Modal>
  );
}
