/**
 * modu-workbench 入口。
 *
 * 与另一端的唯一差异是注入的路由表；内核（@modu/core）完全相同。
 */
// 必须是第一个 import：casbin → csv-parse 在模块顶层就调用 Buffer.from
import "@modu/core/polyfills/buffer.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "@modu/core/app/App.tsx";
import { bootstrapConfig } from "@modu/core/config/bootstrap.ts";
import { installPostMessageBridge } from "@modu/core/micro/embed.ts";
// M4/L19：Embed 物料的宿主侧凭据来源——把当前会话 token 交给受控桥（allowDomains 之外不投）
import { registerEmbedTokenProvider } from "@modu/core/micro/embedHost.ts";
import { getToken } from "@modu/core/server/config.ts";
import "@modu/core/styles.css";

import { WorkbenchRoutes } from "./routes.tsx";

// 嵌入模式与宿主通信（postMessage），在应用挂载前就绪
installPostMessageBridge();
// Embed 物料（auth:"modu-session"）投递凭据的来源：当前会话 token（未登录时为 undefined → 不投）
registerEmbedTokenProvider(() => getToken());

const container = document.getElementById("root");
if (!container) throw new Error("#root 未找到");

// 启动诊断（2026-11-14）：非安全上下文 / 浏览器过旧等环境问题过去只表现为「白屏」——
// 把首个错误钉进 DOM：window.__moduBootError 常驻，#root 2 秒后仍空则把已捕获错误显示出来。
// 这是兜底显示不是降级：不掩盖错误，只让「白屏」说出原因。
const bootErrors: string[] = [];
const recordBootError = (label: string, error: unknown): void => {
  const message = `${label}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
  bootErrors.push(message);
  (window as unknown as { __moduBootError?: string }).__moduBootError = bootErrors.join("\n\n");
  const shown = document.getElementById("boot-error");
  if (shown) shown.textContent = bootErrors.join("\n\n");
};
window.addEventListener("error", (event) => recordBootError("error", (event as ErrorEvent).error ?? (event as ErrorEvent).message));
window.addEventListener("unhandledrejection", (event) => recordBootError("unhandledrejection", (event as PromiseRejectionEvent).reason));

(window as unknown as { __moduMainRan?: boolean }).__moduMainRan = true;
(window as unknown as { __moduBootStage?: string }).__moduBootStage = "booting";
void bootstrapConfig()
  .catch((error: unknown) => {
    console.error("[modu] 配置初始化失败，降级为内存态运行：", error);
  })
  .finally(() => {
    (window as unknown as { __moduBootStage?: string }).__moduBootStage = "boot-done";
    try {
      createRoot(container).render(
        <StrictMode>
          <App routes={WorkbenchRoutes} />
        </StrictMode>,
      );
    } catch (error) {
      recordBootError("render", error);
    }
  });
// 兜底屏：#root 仍空时把捕获到的错误展示出来（没有捕获到也明说）。
window.setTimeout(() => {
  const root = document.getElementById("root");
  if (!root || root.children.length > 0 || document.getElementById("boot-error")) return;
  const pre = document.createElement("pre");
  pre.id = "boot-error";
  pre.style.cssText = "margin:24px;white-space:pre-wrap;font:12px/1.6 ui-monospace,SFMono-Regular,monospace;color:#b00";
  pre.textContent =
    (window as unknown as { __moduBootError?: string }).__moduBootError ??
    "应用未渲染且未捕获到错误——把浏览器控制台的输出发出来。";
  root.appendChild(pre);
}, 2000);
