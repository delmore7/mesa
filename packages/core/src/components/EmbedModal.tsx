/**
 * 嵌入 / 导出 URL 弹窗：生成页面与手写业务页面（组织架构等）共用。
 *
 * 产物：`?embed=1#/path` 裸布局地址 + iframe 片段。微前端框架（wujie / micro-app /
 * qiankun / iframe 容器）都把该地址当作子应用入口；宿主可通过 postMessage 控制子应用。
 */
import { useState, type ReactElement } from "react";
import { Alert, Button, Input, Space, Typography, message } from "antd";

import { buildEmbedUrl, buildIframeSnippet } from "../micro/embed.ts";

export interface EmbedTarget {
  label: string;
  /** 页面路径（hash 内），如 /ia_csc.region_org 或 /org */
  path: string;
  /** 追加到 hash 的查询（如 t=3 选中组织），不带 ? */
  hashQuery?: string;
}

export function EmbedModal({ target }: { target: EmbedTarget | undefined }): ReactElement {
  const [height, setHeight] = useState(720);

  const copyText = (text: string): void => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => message.success("已复制"))
      .catch(() => message.warning("当前环境不支持剪贴板"));
  };

  const url = target ? buildEmbedUrl(target.path, { hashQuery: target.hashQuery }) : "";
  const snippet = target ? buildIframeSnippet(url, height) : "";

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <div>
        <Typography.Text strong>页面 URL（embed=1 为裸布局，无侧边栏/顶栏）</Typography.Text>
        <Input.TextArea readOnly value={url} autoSize style={{ marginTop: 4 }} />
        <Button size="small" style={{ marginTop: 4 }} onClick={() => copyText(url)}>
          复制 URL
        </Button>
      </div>
      <div>
        <Space align="center" style={{ marginBottom: 4 }}>
          <Typography.Text strong>iframe 片段</Typography.Text>
          <InputNumberHeight height={height} onChange={setHeight} />
        </Space>
        <Input.TextArea
          readOnly
          value={snippet}
          autoSize={{ minRows: 4, maxRows: 8 }}
          style={{ marginTop: 4 }}
        />
        <Button size="small" style={{ marginTop: 4 }} onClick={() => copyText(snippet)}>
          复制 iframe
        </Button>
      </div>
      <Alert
        type="info"
        showIcon
        message="微前端接入"
        description={
          <Space direction="vertical" size={2}>
            <span>
              wujie / micro-app / qiankun 均以「URL 作为子应用地址」加载，直接把上面的地址填进去即可；
              纯 iframe 容器或菜单外链同样适用。
            </span>
            <span>
              宿主可通过 postMessage 控制子应用：<Typography.Text code>oct-modu:navigate</Typography.Text>
              （切页面）、<Typography.Text code>oct-modu:readonly</Typography.Text>（强制只读）、
              <Typography.Text code>oct-modu:theme</Typography.Text>；子应用会回发
              <Typography.Text code>oct-modu:ready</Typography.Text> / <Typography.Text code>oct-modu:route-change</Typography.Text>。
            </span>
          </Space>
        }
      />
    </Space>
  );
}

function InputNumberHeight({
  height,
  onChange,
}: {
  height: number;
  onChange: (value: number) => void;
}): ReactElement {
  return (
    <Space size={4}>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        高度
      </Typography.Text>
      <Input
        size="small"
        type="number"
        value={height}
        style={{ width: 80 }}
        onChange={(event) => {
          const next = Number(event.target.value);
          if (Number.isFinite(next) && next > 0) onChange(next);
        }}
      />
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        px
      </Typography.Text>
    </Space>
  );
}
