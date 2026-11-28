/**
 * 系统管理骨架 · 分区守卫（数据库状态 + 权限）。
 *
 * 只在**页面入口**用一次（`system/index.tsx` 与各分区 index），
 * 不放进每个表格：表格只管渲染，不该知道"库开没开"。
 */
import { useEffect, type ReactElement } from "react";
import { Alert, Button, Result, Space, Spin, Typography } from "antd";

import { getApp } from "../../apps/store.ts";
import { useIam } from "../../iam/store.ts";
import { applyHref } from "../../router/hashRouter.tsx";
import { systemStore, useSystem } from "../../system/store.ts";
import { SYSTEM_PERMISSIONS, type SystemSection } from "../../system/types.ts";

import { canRead } from "./permissions.ts";

/** 当前应用 id（= appId = PGlite 库名后缀，故每个项目一套独立库） */
export function currentAppId(): string {
  return getApp().id || "default";
}

/** 启动骨架数据库（幂等；路由切换与 StrictMode 双挂载都安全） */
export function useSystemBoot(): void {
  useEffect(() => {
    void systemStore.hydrate({ appId: currentAppId() });
  }, []);
}

/** 把平台登录者同步成审计 actor（找不到同名骨架用户时保持 system） */
export function useAuditActor(): void {
  const iam = useIam();
  useEffect(() => {
    const current = iam.session?.userId
      ? iam.users.find((user) => user.id === iam.session!.userId)
      : undefined;
    if (current) systemStore.setActor(current.username);
  }, [iam.session?.userId, iam.users]);
}

/**
 * 分区守卫：库就绪 + 读权限。
 *
 * 顺序讲究：先启动库（异步），再判状态，最后判权限 ——
 * 反过来会让「库还没开」被误报成 403。
 */
export function SystemSectionGate({
  section,
  children,
}: {
  section: SystemSection;
  children: ReactElement;
}): ReactElement {
  const state = useSystem();
  const code = SYSTEM_PERMISSIONS[section];

  useSystemBoot();
  useAuditActor();

  if (state.status === "disabled") {
    return (
      <Result
        status="info"
        title="系统管理未启用"
        subTitle="当前项目未在 features 里声明 system。"
        extra={
          <Button type="primary" onClick={() => applyHref("#/")}>
            回到总览
          </Button>
        }
      />
    );
  }

  if (state.status === "error") {
    return (
      <Alert
        type="error"
        showIcon
        message="系统管理数据库未能打开"
        description={
          <Space direction="vertical" size={4}>
            <Typography.Text code>{state.error}</Typography.Text>
            <Typography.Text type="secondary">
              常见原因：浏览器禁用 IndexedDB / 无痕模式 / wasm 被拦截。
              用户、角色、菜单、字典存在浏览器内的 PostgreSQL（PGlite），不会上传到任何服务器。
            </Typography.Text>
            <Space>
              <Button onClick={() => void systemStore.hydrate({ appId: currentAppId() })}>重试</Button>
              <Button onClick={() => applyHref("#/")}>回到总览</Button>
            </Space>
          </Space>
        }
      />
    );
  }

  if (state.status === "idle" || state.status === "loading") {
    return (
      <div style={{ padding: 48, textAlign: "center" }}>
        <Spin tip="正在准备系统管理数据…" />
      </div>
    );
  }

  if (!canRead(code)) {
    return (
      <Result
        status="403"
        title="无权访问"
        subTitle={`当前身份没有 ${code} 权限码。`}
        extra={
          <Button type="primary" onClick={() => applyHref("#/")}>
            回到总览
          </Button>
        }
      />
    );
  }

  return children;
}
