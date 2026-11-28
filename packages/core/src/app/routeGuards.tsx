/**
 * 路由守卫组件（两端共享）。
 *
 * 从原 AppRoutes.tsx 抽出：403 提示、跨应用提示、跨端提示。
 * 这些都是「提示与判定」，不含任何端的具体页面实现 —— 因此属于内核（core）。
 *
 * 原有两张表 `BUILTIN_PATHS`（平台页路径）与 `ROUTE_FEATURE`（路由前缀 → feature）
 * 已删除（2026-11-11）：AppRoutes 退役后它们**没有任何消费方**，而内容全是配置台页面
 * （`/builder`、`/explorer`、`/menu`、`/permissions`、`/playground`）。留着的代价是
 * 读代码的人会据此认为 `#/explorer` 应该有页面 —— 一张没人读也读不到真话的表，
 * 比没有表更坏。端归属的唯一事实源是 `surface/index.ts` 的 `ROUTE_SURFACE`。
 */
import type { ReactElement } from "react";
import { Button, Result, Space, Typography } from "antd";

import { getApp, listApps, switchApp } from "../apps/store.ts";
import { applyHref } from "../router/hashRouter.tsx";
import { currentSurface, SURFACE_LABEL } from "../surface/index.ts";

export function Forbidden({
  subject,
  obj,
}: {
  subject: string;
  obj: string;
}): ReactElement {
  return (
    <Result
      status="403"
      title="无权访问"
      subTitle={`当前身份「${subject}」没有访问 ${obj} 的权限（read）。`}
      extra={
        <Space>
          {/*
            这里曾有一个「权限管理」按钮，由调用方传 showPermissionLink 打开，跳的是权限策略页。
            那个页面属于配置台，2026-11-01 随 studio 删除；参数此后没有任何调用方传 true，
            按钮点开却是「这个页面已随配置台删除」——把死链留在共享守卫里，
            等于每个 403 都递一次假入口。
          */}
          <Button type="primary" onClick={() => applyHref("#/")}>
            回到总览
          </Button>
        </Space>
      }
    />
  );
}

/**
 * 该能力属于「另一个应用」。
 * 多应用同源承载时，用清晰的边界提示代替 404 —— 这也是"应用互相独立"的可见证据。
 */
export function NotInThisApp({ feature }: { feature: string }): ReactElement {
  const app = getApp();
  const others = listApps().filter((item) => item.id !== app.id);
  return (
    <Result
      status="info"
      title="当前应用未启用该能力"
      subTitle={
        <Space direction="vertical" size={4}>
          <Typography.Text>
            你正在使用「{app.title}」（<Typography.Text code>?app={app.id}</Typography.Text>），
            该业务场景未开放 <Typography.Text code>{feature}</Typography.Text>。
          </Typography.Text>
          <Typography.Text type="secondary">
            同一个 modu 种子可长出多个独立应用：各自的数据面、菜单、权限与品牌互不影响。
          </Typography.Text>
        </Space>
      }
      extra={
        <Space wrap>
          {others.map((item) => (
            <Button key={item.id} onClick={() => switchApp(item.id)}>
              {item.logo} 切换到「{item.title}」
            </Button>
          ))}
          <Button type="primary" onClick={() => applyHref(`#${app.defaultRoute}`)}>
            回到本应用首页
          </Button>
        </Space>
      }
    />
  );
}

/**
 * 该能力属于「另一端」。
 *
 * 与 NotInThisApp（另一个**应用**）区分：这里是同一个应用、但属于 studio/workbench 的另一个端。
 * 两端共享一份源码但独立构建，产物里理论上不该出现另一端的入口；
 * 这个提示用于「直接敲 URL」的情况，给出可理解的解释而不是 404。
 *
 * studio 分支的文案 2026-11-11 改过一次：配置台已于 2026-11-01 删除，原话
 * 「配置台需要单独部署与访问（仅超级管理员可进入）」在删除后成了**指引用户去找一个不存在的端**。
 * 现在直说它没了、替代物是什么 —— 直达 `#/explorer` / `#/iam` 的人该得到这个答案。
 */
export function NotInThisSurface({ surface }: { surface: "studio" | "workbench" }): ReactElement {
  const here = currentSurface();
  return (
    <Result
      status="info"
      title={surface === "studio" ? "这个页面已随配置台删除" : `该功能属于${SURFACE_LABEL[surface]}`}
      subTitle={
        <Space direction="vertical" size={4}>
          <Typography.Text>
            你正在使用<Typography.Text strong>{SURFACE_LABEL[here]}</Typography.Text>
            ，而这个地址
            {surface === "studio" ? "曾经属于配置台（studio）" : `属于${SURFACE_LABEL[surface]}`}。
          </Typography.Text>
          <Typography.Text type="secondary">
            {surface === "studio"
              ? "配置台已于 2026-11-01 删除（docs/requirements/headless-studio.md 最后一刀）。审阅与提交提案走驾驶舱；改配置走项目里的 .modu/*.json + npm run modu -- check --project <项目目录>。"
              : "业务台用于日常业务操作，不含平台配置能力。"}
          </Typography.Text>
        </Space>
      }
      extra={
        <Button type="primary" onClick={() => applyHref("#/")}>
          回到首页
        </Button>
      }
    />
  );
}


