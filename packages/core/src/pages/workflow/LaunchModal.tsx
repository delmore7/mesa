/** 发起流程：按定义的 formSpec 动态渲染表单，提交到原生工作流引擎。 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { Alert, Button, Form, Input, InputNumber, Modal, Select, Spin, message } from "antd";

import { wfApi, type WfDefinition, type WfDefinitionMeta, type WfFormField } from "./api.ts";

function fieldControl(field: WfFormField): ReactElement {
  const placeholder = field.placeholder ?? `请输入${field.label ?? field.name}`;
  if (field.type === "number") {
    return (
      <InputNumber
        style={{ width: "100%" }}
        placeholder={placeholder}
        min={field.min}
        max={field.max}
      />
    );
  }
  if (field.type === "textarea") {
    return <Input.TextArea rows={3} placeholder={placeholder} maxLength={field.maxLength} showCount={Boolean(field.maxLength)} />;
  }
  if (field.type === "select") {
    return (
      <Select
        placeholder={placeholder}
        options={(field.options ?? []).map((option) => ({ value: option.value, label: option.label ?? option.value }))}
      />
    );
  }
  return <Input placeholder={placeholder} maxLength={field.maxLength} />;
}

export function LaunchModal(props: {
  open: boolean;
  meta: WfDefinitionMeta | null;
  onCancel: () => void;
  onStarted: (instanceId: string) => void;
}): ReactElement {
  const [form] = Form.useForm<Record<string, unknown>>();
  const [definition, setDefinition] = useState<WfDefinition | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open || !props.meta) {
      setDefinition(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    form.resetFields();
    form.setFieldsValue({ businessKey: `WF-${Date.now().toString(36).toUpperCase()}` });
    wfApi<{ definition: WfDefinition }>(
      `/api/workflow/definitions/${encodeURIComponent(props.meta.key)}?version=${encodeURIComponent(props.meta.version)}`,
    )
      .then((body) => {
        if (cancelled) return;
        setDefinition(body.definition);
        // 带默认值的字段不必预填（formSpec 无 defaultValue 时留空）
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [props.open, props.meta, form]);

  const fields = useMemo(() => definition?.formSpec?.fields ?? [], [definition]);

  const submit = useCallback(async (): Promise<void> => {
    if (!props.meta || !definition) return;
    let values: Record<string, unknown>;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const businessKey = String(values.businessKey ?? "").trim();
    if (!businessKey) {
      message.error("请填写流程单号");
      return;
    }
    const data: Record<string, unknown> = {};
    for (const field of fields) {
      if (values[field.name] !== undefined) data[field.name] = values[field.name];
    }
    setSubmitting(true);
    try {
      const started = await wfApi<{ id: string }>("/api/workflow/instances", {
        method: "POST",
        body: JSON.stringify({ definitionKey: props.meta.key, version: props.meta.version, businessKey, data }),
      });
      message.success("已发起流程");
      props.onStarted(started.id);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }, [props, definition, form, fields]);

  return (
    <Modal
      open={props.open}
      title={props.meta ? `发起流程 · ${props.meta.name}` : "发起流程"}
      onCancel={props.onCancel}
      width={620}
      destroyOnHidden
      footer={
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button onClick={props.onCancel}>取消</Button>
          <Button type="primary" loading={submitting} disabled={!definition || loading} onClick={() => void submit()}>
            提交发起
          </Button>
        </div>
      }
    >
      {loading ? (
        <div style={{ padding: 32, textAlign: "center" }}><Spin /></div>
      ) : error ? (
        <Alert type="error" showIcon message="加载流程定义失败" description={error} />
      ) : (
        <Form form={form} layout="vertical" requiredMark>
          <Form.Item
            name="businessKey"
            label="流程单号"
            rules={[{ required: true, message: "请填写流程单号" }]}
            extra="用于标识本次申请，如 LEAVE-2026-001"
          >
            <Input placeholder="请输入流程单号" />
          </Form.Item>
          {fields.length === 0 ? (
            <Alert type="info" showIcon message="该流程未配置表单字段，可直接发起。" />
          ) : (
            fields.map((field) => (
              <Form.Item
                key={field.name}
                name={field.name}
                label={field.label ?? field.name}
                rules={[
                  ...(field.required ? [{ required: true, message: `请填写${field.label ?? field.name}` }] : []),
                  ...(field.type === "number" && field.min !== undefined ? [{ type: "number" as const, min: field.min }] : []),
                  ...(field.type === "number" && field.max !== undefined ? [{ type: "number" as const, max: field.max }] : []),
                ]}
              >
                {fieldControl(field)}
              </Form.Item>
            ))
          )}
        </Form>
      )}
    </Modal>
  );
}
