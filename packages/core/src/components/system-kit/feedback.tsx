/**
 * 系统管理骨架 · 写操作提示与空态（小型共享件）。
 */
import type { ReactElement } from "react";
import { App, Empty } from "antd";

import type { SystemResult } from "../../system/types.ts";

/**
 * 把 `SystemResult` 转成 antd message。
 *
 * 返回 Promise<boolean>（是否成功）：调用方据此决定「关弹窗」还是「留在原地说错误」。
 */
export function useWriteFeedback(): {
  notify: <T>(result: SystemResult<T>, successText: string) => boolean;
  notifyAsync: <T>(run: Promise<SystemResult<T>>, successText: string) => Promise<boolean>;
} {
  const { message } = App.useApp();

  const notify = <T,>(result: SystemResult<T>, successText: string): boolean => {
    if (result.ok) {
      void message.success(successText);
      return true;
    }
    void message.error(result.message ?? "操作失败");
    return false;
  };

  const notifyAsync = async <T,>(
    run: Promise<SystemResult<T>>,
    successText: string,
  ): Promise<boolean> => notify(await run, successText);

  return { notify, notifyAsync };
}

/** 空态（表格为空时用；四个页面统一长相） */
export function SectionEmpty({
  description,
  action,
}: {
  description: string;
  action?: ReactElement;
}): ReactElement {
  return (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={description}
      style={{ padding: "24px 0" }}
    >
      {action}
    </Empty>
  );
}
