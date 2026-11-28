/**
 * 字典项新增/编辑表单。
 *
 * 编辑时允许改「值」：service 会把它实现成「删旧 + 插新」（值本身参与唯一键），
 * 这样能纠正录错的值，但会失去旧值的引用一致性 —— 表单里明确提示这一点。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Alert, Form, Input, InputNumber, Modal, Select, Typography } from "antd";

import {
  SYSTEM_STATUS,
  SYSTEM_STATUS_LABEL,
  type SystemDictItem,
} from "../../../system/types.ts";

export interface DictItemValues {
  value: string;
  label: string;
  color?: string;
  sort?: number;
  status: SystemDictItem["status"];
}

const COLOR_OPTIONS = [
  "default",
  "green",
  "red",
  "blue",
  "orange",
  "gold",
  "cyan",
  "purple",
  "magenta",
  "volcano",
  "geekblue",
  "lime",
];

export function DictItemModal({
  open,
  dictName,
  item,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  dictName: string;
  item?: SystemDictItem;
  onCancel: () => void;
  onSubmit: (values: DictItemValues) => Promise<boolean>;
}): ReactElement {
  const [form] = Form.useForm<DictItemValues>();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (item) {
      form.setFieldsValue({
        value: item.value,
        label: item.label,
        color: item.color,
        sort: item.sort,
        status: item.status,
      });
    } else {
      form.resetFields();
      form.setFieldsValue({ status: "active" });
    }
  }, [open, item, form]);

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
      title={item ? `编辑字典项 · ${item.label}` : `新增字典项 · ${dictName}`}
      width={520}
      okText="保存"
      cancelText="取消"
      confirmLoading={submitting}
      onOk={() => void submit()}
      onCancel={onCancel}
      destroyOnClose
    >
      <Form<DictItemValues> form={form} layout="vertical">
        <Form.Item
          name="value"
          label="值"
          rules={[{ required: true, message: "请输入值" }]}
          extra="业务数据里存的就是它（如 active / pending）"
        >
          <Input placeholder="pending" autoFocus={!item} />
        </Form.Item>

        <Form.Item name="label" label="显示标签" rules={[{ required: true, message: "请输入标签" }]}>
          <Input placeholder="待处理" />
        </Form.Item>

        <Form.Item name="color" label="标签颜色">
          <Select
            allowClear
            placeholder="默认（不染色）"
            options={COLOR_OPTIONS.map((color) => ({ label: color, value: color }))}
          />
        </Form.Item>

        <Form.Item name="sort" label="排序">
          <InputNumber min={0} max={9999} style={{ width: "100%" }} placeholder="数字越小越靠前" />
        </Form.Item>

        <Form.Item name="status" label="状态">
          <Select
            options={SYSTEM_STATUS.map((status) => ({
              label: SYSTEM_STATUS_LABEL[status],
              value: status,
            }))}
          />
        </Form.Item>

        {item ? (
          <Alert
            type="warning"
            showIcon
            message="改「值」等于删旧值再建新值"
            description={
              <Typography.Text type="secondary">
                已经存了旧值（<Typography.Text code>{item.value}</Typography.Text>）的业务数据
                不会自动跟着改。只想改显示文字请改「标签」。
              </Typography.Text>
            }
          />
        ) : null}
      </Form>
    </Modal>
  );
}
