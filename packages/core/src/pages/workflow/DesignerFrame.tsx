/** 内嵌 MESA 原生流程/表单设计器（零依赖静态页；API 走当前会话 JWT）。
 *  只保留一条紧凑操作条，iframe 占满剩余视口高度，让画布成为主体。 */
import type { ReactElement } from "react";
import { Button, Space, Typography } from "antd";

import { applyHref, buildHref } from "../../router/hashRouter.tsx";
import { getServerBinding } from "../../server/config.ts";

export function WorkflowDesignerFrame(props: {
  kind: "process" | "form";
  def?: string;
  version?: string;
  readonly?: boolean;
}): ReactElement {
  const binding = getServerBinding();
  const params = new URLSearchParams();
  if (props.def) params.set("def", props.def);
  if (props.version) params.set("version", props.version);
  if (props.readonly) params.set("readonly", "1");
  if (binding.appId) params.set("app", binding.appId);
  const query = params.toString();
  // 设计器静态页与 API 同源（与 workbench 同一 server），相对 URL 让 iframe 共享 sessionStorage 里的会话 token。
  const apiBase = binding.appId ? `/api/app/${encodeURIComponent(binding.appId)}` : "/api";
  const src = `${apiBase}/workflow/designers/${props.kind}${query ? `?${query}` : ""}`;
  const title = props.kind === "process" ? "流程设计器" : "流程表单设计器";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 28 }}>
        <Typography.Text strong>{title}</Typography.Text>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {props.def ? `定义 ${props.def}` : "未指定定义（可在设计器内打开/新建）"}
        </Typography.Text>
        <span style={{ flex: 1 }} />
        <Space size={6}>
          <Button size="small" onClick={() => applyHref("/workflow")}>返回流程中心</Button>
          {props.kind === "process" ? (
            <Button size="small" type="primary" onClick={() => applyHref(buildHref("/workflow/form", props.def ? { def: props.def } : undefined))}>
              表单设计
            </Button>
          ) : (
            <Button size="small" type="primary" onClick={() => applyHref(buildHref("/workflow/design", props.def ? { def: props.def } : undefined))}>
              流程设计
            </Button>
          )}
        </Space>
      </div>
      <iframe
        key={src}
        src={src}
        title={title}
        style={{
          width: "100%",
          height: "calc(100vh - 134px)",
          minHeight: 520,
          border: "1px solid #e5e6eb",
          borderRadius: 8,
          background: "#fff",
          display: "block",
        }}
      />
    </div>
  );
}
