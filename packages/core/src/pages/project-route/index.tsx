/**
 * 项目自定义页面宿主（可编程边界「路由」）：渲染注册制组件。
 *
 * 两级来源：
 *  1. feature 层 registerProjectRoute（studio 开发态 / 已打包进产物的项目）
 *  2. hub / 发布模式：从只读脚本端点动态加载 `.modu/scripts/<name>.js`（default 导出组件，
 *     开发者手写、随项目工程分发——不是 spec 携带代码，加载通道见窄例外 4 的只读端点）
 * 都没有 → 可理解的提示，不白屏。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Result, Space, Spin, Typography } from "antd";

import { getProjectRoute, listProjectRoutes, type ProjectRouteComponent } from "../../programmability/registry.ts";
import { hubEndpoint, releaseConfig } from "../../config/hubSource.ts";

/** 项目脚本的加载基址：发布模式=同源；hub 模式=配置端点去掉 /__modu/config；都不在=undefined */
function scriptBase(): string | undefined {
  if (releaseConfig()) return "";
  const endpoint = hubEndpoint();
  return endpoint ? endpoint.replace(/\/__modu\/config$/, "") : undefined;
}

function isLoadableName(name: string): boolean {
  return /^[a-z0-9_-]+$/.test(name);
}

export function ProjectRouteHost({ name }: { name: string }): ReactElement {
  const registered = getProjectRoute(name);
  // undefined=未加载；"failed"=加载失败；否则为动态加载到的组件
  const [dynamic, setDynamic] = useState<ProjectRouteComponent | "failed" | undefined>();

  useEffect(() => {
    if (registered || dynamic) return;
    const base = scriptBase();
    if (!base || !isLoadableName(name)) {
      setDynamic("failed");
      return;
    }
    let cancelled = false;
    import(/* @vite-ignore */ `${base}/__modu/scripts/${name}.js`)
      .then((mod: { default?: unknown }) => {
        if (cancelled) return;
        setDynamic(typeof mod.default === "function" ? (mod.default as ProjectRouteComponent) : "failed");
      })
      .catch(() => {
        if (!cancelled) setDynamic("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [name, registered, dynamic]);

  const Component = registered ?? (typeof dynamic === "function" ? dynamic : undefined);

  if (Component) return <Component params={{}} />;

  if (dynamic === undefined && scriptBase() !== undefined) {
    return (
      <div style={{ display: "flex", justifyContent: "center", padding: 48 }}>
        <Spin tip={`正在加载项目页面 ${name}…`} />
      </div>
    );
  }

  return (
    <Result
      status="info"
      title={`项目页面 "${name}" 不可用`}
      subTitle={
        <Space direction="vertical" size={4}>
          <Typography.Text>
            该路由指向项目自定义页面，但当前运行环境没有注册、也没有从项目脚本端点加载到它。
          </Typography.Text>
          <Typography.Text type="secondary">
            {listProjectRoutes().length > 0
              ? `已注册：${listProjectRoutes().join("、")}`
              : "当前项目没有注册任何自定义页面（registerProjectRoute 或 .modu/scripts/<name>.js）。"}
          </Typography.Text>
        </Space>
      }
    />
  );
}
