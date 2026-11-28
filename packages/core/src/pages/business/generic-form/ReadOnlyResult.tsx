/**
 * 只读模式下的写入拦截说明（铁律 2/3 的界面呈现）。
 */
import type { ReactElement } from "react";
import { Button, Result, Space, Typography } from "antd";
import { ArrowLeftOutlined } from "@ant-design/icons";

import { applyHref } from "../../../router/hashRouter.tsx";

export function ReadOnlyResult({
  basePath,
  id,
}: {
  basePath: string;
  id?: string;
}): ReactElement {
  return (
    <Result
      status="info"
      title="只读模式：已禁用写入"
      subTitle={
        <Space direction="vertical" size={4}>
          <Typography.Text>
            当前平台运行在只读模式（<Typography.Text code>VITE_PG_ALLOW_WRITE=false</Typography.Text>
            ），新建/编辑/删除操作在 data provider 层被直接拦截，不会向远端数据库发送任何写请求。
          </Typography.Text>
          <Typography.Text type="secondary">
            这是当前的硬性要求。确需写入时，请先按 AGENTS.md 铁律 3 修改文档，再改开关并重启前端，同时在 PostgREST 侧配置相应权限。
          </Typography.Text>
        </Space>
      }
      extra={
        <Space>
          <Button icon={<ArrowLeftOutlined />} onClick={() => applyHref(`#${basePath}`)}>
            返回列表
          </Button>
          {id ? (
            <Button
              type="primary"
              onClick={() => applyHref(`#${basePath}/show/${encodeURIComponent(id)}`)}
            >
              查看详情
            </Button>
          ) : null}
        </Space>
      }
    />
  );
}
