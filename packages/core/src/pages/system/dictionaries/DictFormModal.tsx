/**
 * 字典（类型级）新增/编辑表单。
 *
 * 标识创建后不可改：字典项以 `dict_code` 外键引用它，改标识会让所有引用悬空。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Form, Input, Modal, Select } from "antd";

import {
  SYSTEM_STATUS,
  SYSTEM_STATUS_LABEL,
  type SystemDict,
} from "../../../system/types.ts";

export interface DictFormValues {
  code: string;
  name: string;
  description?: string;
  status: SystemDict["status"];
}

export function DictFormModal({
  open,
  dict,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  dict?: SystemDict;
  onCancel: () => void;
  onSubmit: (values: DictFormValues) => Promise<boolean>;
}): ReactElement {
  const [form] = Form.useForm<DictFormValues>();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (dict) {
      form.setFieldsValue({
        code: dict.code,
        name: dict.name,
        description: dict.description,
        status: dict.status,
      });
    } else {
      form.resetFields();
      form.setFieldsValue({ status: "active" });
    }
  }, [open, dict, form]);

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
      title={dict ? `编辑字典 · ${dict.name}` : "新建字典"}
      width={520}
      okText="保存"
      cancelText="取消"
      confirmLoading={submitting}
      onOk={() => void submit()}
      onCancel={onCancel}
      destroyOnClose
    >
      <Form<DictFormValues> form={form} layout="vertical">
        <Form.Item
          name="code"
          label="字典标识"
          rules={[
            { required: true, message: "请输入字典标识" },
            {
              pattern: /^[a-z][a-z0-9_]{2,47}$/,
              message: "3–48 位，小写字母开头，可含数字与下划线",
            },
          ]}
          extra="创建后不可修改；业务页按它取枚举"
        >
          <Input placeholder="order_status" disabled={!!dict} autoFocus={!dict} />
        </Form.Item>

        <Form.Item name="name" label="字典名称" rules={[{ required: true, message: "请输入名称" }]}>
          <Input placeholder="订单状态" />
        </Form.Item>

        <Form.Item name="status" label="状态">
          <Select
            options={SYSTEM_STATUS.map((status) => ({
              label: SYSTEM_STATUS_LABEL[status],
              value: status,
            }))}
          />
        </Form.Item>

        <Form.Item name="description" label="描述">
          <Input.TextArea rows={2} placeholder="这个字典用来做什么（可空）" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
