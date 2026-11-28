/**
 * 只读 / 可写状态横幅。
 *
 * 铁律 2/3：读写开关默认关闭；此横幅让"当前是否只读"在首页一眼可见。
 */
import type { ReactElement } from "react";
import { Alert, Space, Typography } from "antd";
import { SafetyCertificateOutlined } from "@ant-design/icons";

import { appConfig } from "../../../config.ts";

export function ReadOnlyBanner(): ReactElement {
  if (!appConfig.readOnly) {
    return (
      <Alert type="error" showIcon message="可写模式已开启：写请求会真实落到远端数据库，请谨慎操作。" />
    );
  }

  return (
    <Alert
      type="success"
      showIcon
      icon={<SafetyCertificateOutlined />}
      message="只读模式已启用（推荐）"
      description={
        <Space direction="vertical" size={2}>
          <span>
            data provider 拦截全部 POST / PATCH / DELETE，HTTP 客户端再加一道 guard，请求日志里可核对：只有 GET。
          </span>
          <span>
            开启写入需要显式设置 <Typography.Text code>VITE_PG_ALLOW_WRITE=true</Typography.Text>。
          </span>
        </Space>
      }
    />
  );
}
