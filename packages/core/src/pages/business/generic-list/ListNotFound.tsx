/**
 * 未知资源提示：元数据里找不到该 resource 时给出可理解的出口。
 */
import type { ReactElement } from "react";
import { Button, Result } from "antd";

import { applyHref } from "../../../router/hashRouter.tsx";

export function ListNotFound({ resource }: { resource: string }): ReactElement {
  return (
    <Result
      status="404"
      title="未知资源"
      subTitle={`元数据里找不到 ${resource}（可能不在已加载的 schema 中）`}
      extra={<Button onClick={() => applyHref("#/")}>回到首页</Button>}
    />
  );
}
