/**
 * 字典页的说明条（单独成文件，避免挤占编排层的行数）。
 */
import type { ReactElement } from "react";
import { Alert, Typography } from "antd";

export function DictNotice(): ReactElement {
  return (
    <Alert
      type="info"
      showIcon
      message="数据字典：业务枚举的唯一来源"
      description={
        <Typography.Text type="secondary">
          内置字典（用户状态 / 是否 / 数据范围 / 优先级）随骨架提供。
          同一字典内的值唯一；删除字典会级联删除其所有项；
          已存了旧值的业务数据不会因为改「值」而自动更新（改「标签」才不影响引用）。
        </Typography.Text>
      }
    />
  );
}
