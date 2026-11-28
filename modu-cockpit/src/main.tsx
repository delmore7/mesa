/**
 * modu-cockpit 入口（N 卡 R2-B B1）。
 *
 * 这里**没有** workbench 那套 `bootstrapConfig()` / `App` 壳：
 * 驾驶舱读的是 sidecar 的只读快照，不是运行时配置，也不需要菜单、路由门禁、IAM 门。
 * 少装这些不是「偷懒」，而是「驾驶舱产物不含业务页面」这条要求的实现方式。
 *
 * antd 的 `<App>` 包一层是为了 `App.useApp()` 拿到带主题上下文的 message/modal
 * （静态方法在 v5 里会脱离 ConfigProvider，弹窗样式与语言都不一致）。
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";

import { CockpitFrame } from "@modu/core/pages/cockpit/frame.tsx";
import { COCKPIT_THEME } from "@modu/core/cockpit/theme.ts";
import { buildAntdTheme } from "@modu/core/theme/channels.ts";
import { resolveThemeTokens } from "@modu/core/theme/tokens.ts";
import { applyTokensToDocument } from "@modu/core/theme/apply.tsx";
import "@modu/core/styles.css";

const container = document.getElementById("root");
if (!container) throw new Error("#root 未找到");

// 驾驶舱也走同一套双通道：CSS 变量供 .modu-display / 正文消费，antd token 供组件树。
applyTokensToDocument(resolveThemeTokens(COCKPIT_THEME), "modu 驾驶舱");

createRoot(container).render(
  <StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={buildAntdTheme(resolveThemeTokens(COCKPIT_THEME))}
    >
      <AntdApp>
        <CockpitFrame />
      </AntdApp>
    </ConfigProvider>
  </StrictMode>,
);
