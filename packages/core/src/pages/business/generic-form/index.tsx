/**
 * 通用新建/编辑页（workbench）：字段由元数据推导；只读模式下直接呈现"禁止写入"的说明。
 *
 * 一功能一目录（docs/requirements/page-layout.md）：
 *   formValues.ts    值水合 / 主键拼接（纯函数）
 *   useFormSubmit.ts 提交与跳转
 *   FormHeader       页头 + 可写警告
 *   ReadOnlyResult   只读拦截说明
 *   FormBody         表单主体
 */
import { useEffect, useMemo, type ReactElement } from "react";
import { Button, Form, Result } from "antd";
import { useOne } from "@refinedev/core";

import { catalogStore } from "../../../catalog/catalogStore.ts";
import { appConfig } from "../../../config.ts";
import { autoFormColumns, useResourceConfig } from "../../../lowcode/resourceStore.ts";
import { applyHref, useResourceBasePath } from "../../../router/hashRouter.tsx";
import { useEmbedState } from "../../../micro/embed.ts";
import { useCan } from "../../../permission/usePermission.ts";

import { FormBody } from "./FormBody.tsx";
import { ReadOnlyResult } from "./ReadOnlyResult.tsx";
import { hydrateFormValues } from "./formValues.ts";

export function GenericForm({
  resource,
  mode,
  id,
}: {
  resource: string;
  mode: "create" | "edit";
  id?: string;
}): ReactElement {
  const table = catalogStore.getTable(resource);
  const config = useResourceConfig(resource);
  const basePath = useResourceBasePath(resource);
  const embed = useEmbedState();
  const permissionObj = config?.id ?? resource;
  const canCreate = useCan(permissionObj, "create");
  const canUpdate = useCan(permissionObj, "update");
  const readOnly = appConfig.readOnly || embed.forceReadOnly || (config?.readOnly ?? true);
  const [form] = Form.useForm();

  const columns = useMemo(() => {
    if (!table) return [];
    const base = config?.formColumns?.length ? config.formColumns : autoFormColumns(table);
    const hidden = new Set(config?.hiddenColumns ?? []);
    return base.filter((name) => !hidden.has(name) && table.columns.some((c) => c.name === name));
  }, [table, config]);

  const one = useOne<Record<string, unknown>>({
    resource,
    id: id ?? "",
    queryOptions: { enabled: mode === "edit" && Boolean(id) && Boolean(table) },
  });

  useEffect(() => {
    if (mode === "edit" && one.result && table) {
      form.setFieldsValue(hydrateFormValues(table, columns, one.result));
    }
  }, [mode, one.result, table, columns, form]);

  if (!table) return <Result status="404" title="未知资源" subTitle={resource} />;

  const allowed = mode === "create" ? canCreate : canUpdate;
  if (!allowed) {
    return (
      <Result
        status="403"
        title="无权操作"
        subTitle={`当前身份没有对 ${permissionObj} 执行 ${mode === "create" ? "新建" : "编辑"} 的权限。`}
        extra={
          /*
            原来这里有两枚按钮：「权限管理」（跳 `#/permissions`）与「返回列表」。
            权限管理页随配置台在 2026-11-01 删除，那枚按钮点开只会落到「该功能属于配置台」,
            而配置台已经不存在 —— 403 提示里递一个死入口，比不给入口更让人绕路。
            现在只留「返回列表」，并说明授权该找谁：授权面是 `.modu/iam.json` + `modu admin iam`。
          */
          <Button type="primary" onClick={() => applyHref(`#${basePath}`)}>
            返回列表
          </Button>
        }
      />
    );
  }

  if (readOnly) return <ReadOnlyResult basePath={basePath} id={id} />;

  return (
    <FormBody
      resource={resource}
      mode={mode}
      id={id}
      basePath={basePath}
      table={table}
      columns={columns}
      labels={config?.columnLabels}
      title={`${config?.label ?? table.name} · ${mode === "create" ? "新建" : "编辑"}`}
      form={form}
      editLoading={mode === "edit" && one.query.isLoading}
    />
  );
}
