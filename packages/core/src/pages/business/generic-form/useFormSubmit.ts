/**
 * 表单提交逻辑（hook）：新建 / 编辑的 mutate 与成功后的跳转。
 */
import { App as AntApp } from "antd";
import { useCreate, useUpdate } from "@refinedev/core";

import { toPostgrestPayload } from "../../../components/AutoFormFields.tsx";
import { readableErrorMessage } from "../../../errors/messages.ts";
import { applyHref } from "../../../router/hashRouter.tsx";
import type { TableMeta } from "../../../postgrest/types.ts";

import { recordKeyOf } from "./formValues.ts";

export function useFormSubmit({
  resource,
  mode,
  id,
  basePath,
  table,
  columns,
}: {
  resource: string;
  mode: "create" | "edit";
  id?: string;
  basePath: string;
  table: TableMeta;
  columns: string[];
}): {
  onSubmit: (values: Record<string, unknown>) => void;
  pending: boolean;
} {
  const { message } = AntApp.useApp();
  const createMutation = useCreate();
  const updateMutation = useUpdate();

  const onSubmit = (values: Record<string, unknown>): void => {
    const payload = toPostgrestPayload(table, columns, values);

    if (mode === "create") {
      createMutation.mutate(
        { resource, values: payload },
        {
          onSuccess: (data) => {
            void message.success("创建成功");
            const created = data.data as Record<string, unknown>;
            const key = recordKeyOf(table, created);
            applyHref(`#${basePath}${key ? `/show/${encodeURIComponent(key)}` : ""}`);
          },
          onError: (error: unknown) => void message.error(readableErrorMessage(error)),
        },
      );
      return;
    }

    updateMutation.mutate(
      { resource, id: id ?? "", values: payload },
      {
        onSuccess: () => {
          void message.success("保存成功");
          applyHref(`#${basePath}/show/${encodeURIComponent(id ?? "")}`);
        },
        onError: (error: unknown) => void message.error(readableErrorMessage(error)),
      },
    );
  };

  return { onSubmit, pending: createMutation.mutation.isPending || updateMutation.mutation.isPending };
}
