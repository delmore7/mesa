/**
 * 页面设计器的**独立预览入口**（`preview.html`）。
 *
 * 为什么不复用主入口：主入口有 AuthGate/菜单/服务端绑定，预览 iframe 在生产项目上会撞登录页。
 * 这里只挂 Refine（渲染器需要 dataProvider/queryClient 上下文）+ 预览宿主，不鉴权、不落盘；
 * 草稿只能来自驾驶舱的 postMessage，来源在 PreviewHost 里校验。
 *
 * B2（2026-11-05）：预览升级为「只读项目配置 + 只读数据通道」——启动期一次性
 * `GET /__modu/config` 拉项目配置，水合 datasources/models/resources/specs/theme，
 * 用真实 provider（proxy 通道，只发 GET）渲染；**仍不鉴权、不发命令、不写任何东西**。
 * 配置拉取失败/无数据源时回退空 provider（仅布局预览），PreviewHost 的 chip 明示数据模式。
 */
import "@modu/core/polyfills/buffer.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { Refine } from "@refinedev/core";

import { PreviewHost, type PreviewDataMode } from "@modu/core/pages/preview/index.tsx";
import { hashRouterProvider } from "@modu/core/router/hashRouter.tsx";
import { configEndpointForServer, fetchHubConfig, HubConfigSource, resolveConfigEndpoint } from "@modu/core/config/hubSource.ts";
import { getConfigSource, initConfig, setConfigSource } from "@modu/core/config/configSource.ts";
import { getServerBinding, initServerConnection, probeServerAuth } from "@modu/core/server/config.ts";
import { setAppForProject } from "@modu/core/apps/store.ts";
import { registerEditionFeatures } from "@modu/core/features/ensureEditionFeatures.ts";
import { resourceStore } from "@modu/core/lowcode/resourceStore.ts";
import { catalogStore } from "@modu/core/catalog/catalogStore.ts";
import { specStore } from "@modu/core/spec/store.ts";
import { dataSourceStore } from "@modu/core/datasources/store.ts";
import { modelStore } from "@modu/core/models/store.ts";
import { themeStore } from "@modu/core/theme/store.ts";
import { builtinMockDescriptor, toRefineProviders } from "@modu/core/datasources/registry.ts";
import { registerAllProviderFactories } from "@modu/core/datasources/factories.ts";
import { MOCK_DATA_SOURCE_ID } from "@modu/core/datasources/mock/tables.ts";
import type { AppManifest } from "@modu/core/apps/types.ts";
import "@modu/core/styles.css";

const pageId = new URLSearchParams(window.location.search).get("page") ?? "";

/**
 * 预览的兜底 provider：没有数据通道时让 SpecRenderer 的 data 动作落到空集，
 * 而不是因缺上下文崩掉。
 */
const previewDataProvider = {
  getList: async () => ({ data: [], total: 0 }),
  getOne: async () => ({ data: {} }),
  create: async () => ({ data: {} }),
  update: async () => ({ data: {} }),
  deleteOne: async () => ({ data: {} }),
  getApiUrl: () => "",
  custom: async () => ({ data: {} }),
};

/**
 * 预览启动（B2）：只读拉取项目配置并水合子集，返回 refine providers 与数据模式。
 * 任何一步失败都降级为空 provider——预览永远能渲染布局，不因数据通道挂掉。
 *
 * 刻意不做的事：不启浏览器模型运行时（无项目库 opener，N 卡 R2-A 后真实数据
 * 统一走服务端 proxy 通道；pglite kind 的查询在预览里会得到可读错误，属预期降级）、
 * 不水合 iam/menus（预览不登录、无菜单壳）、不接命令通道（命令可能写库）。
 */
async function bootPreview(): Promise<{ mode: PreviewDataMode; providers: unknown }> {
  // hub 会对 preview.html 注入 `__MODU_SERVER_URL__`（+ 多应用的 `__MODU_APP_ID__`）。
  // 主入口不消费 appId 是已知缝隙；预览消费它——折算成 ?app=，让 initServerConnection /
  // resolveConfigEndpoint 走同一套 `?app=` 优先序，多应用预览不缺应用前缀。
  const injectedAppId = (window as unknown as Record<string, unknown>).__MODU_APP_ID__;
  const params = new URLSearchParams(window.location.search);
  if (!params.get("app") && typeof injectedAppId === "string" && injectedAppId) {
    const url = new URL(window.location.href);
    url.searchParams.set("app", injectedAppId);
    window.history.replaceState(null, "", url);
  }

  const serverConnected = initServerConnection();
  const authDisabled = serverConnected ? await probeServerAuth() : false;

  await initConfig();
  const binding = getServerBinding();
  // 配置端点：显式参数（?hub=/?server=/?project=）> hub 注入的 serve 绑定 > 同源（预览由 hub
  // 直接 serve 且未配 --server 时，hub 自己就有只读 /__modu/config；其它场景 404 → 降级空 provider）。
  const endpoint =
    resolveConfigEndpoint({ search: window.location.search, origin: window.location.origin }) ??
    (binding.url ? configEndpointForServer(binding.url, binding.appId) : "/__modu/config");
  const config = await fetchHubConfig(endpoint).catch(() => undefined);
  if (!config) return { mode: "empty", providers: previewDataProvider };

  // 与 bootstrap 的 hub 分支同一语义：配置源切到只读 hub 快照，再水合预览需要的子集。
  // iam 不水合（预览无身份）；menus 不水合（预览无菜单壳）。
  // 版次 feature 声明（editions.md §3.1）：setAppForProject 会走 validateManifest，
  // 企业 11 条声明必须先注册，否则企业项目在预览里误报 FEATURE_NOT_BUILT。
  await registerEditionFeatures();
  const appId = typeof config.project?.id === "string" ? config.project.id : "hub";
  if (config.project) setAppForProject({ ...config.project, id: appId } as AppManifest);
  setConfigSource(new HubConfigSource(appId, config, getConfigSource()));
  resourceStore.hydrate();
  catalogStore.hydrateExtras();
  specStore.hydrate();
  dataSourceStore.hydrate();
  modelStore.hydrate();
  themeStore.hydrate();
  // 内置 mock 兜底（同 bootstrap）：保证 refine 一定有 default provider。
  // 注意 HubConfigSource 的 datasources 快照为空数组时读出 undefined，交给这里兜底。
  if (!dataSourceStore.get(MOCK_DATA_SOURCE_ID)) {
    dataSourceStore.upsert(builtinMockDescriptor());
  }
  registerAllProviderFactories();
  const providers = toRefineProviders();

  const hasRealSource = dataSourceStore.enabled().some((item) => item.kind !== "mock");
  const mode: PreviewDataMode =
    hasRealSource && serverConnected && authDisabled ? "live" : hasRealSource ? "blocked" : "empty";
  return { mode, providers };
}

const container = document.getElementById("root");
if (!container) throw new Error("#root 未找到");

void bootPreview()
  .catch((error) => {
    console.warn("[modu] 预览数据上下文初始化失败，回退空 provider：", error);
    return { mode: "empty" as PreviewDataMode, providers: previewDataProvider as unknown };
  })
  .then(({ mode, providers }) => {
    createRoot(container).render(
      <StrictMode>
        <ConfigProvider locale={zhCN} theme={{ token: { colorPrimary: "#1677ff", borderRadius: 8 } }}>
          <AntdApp>
            <Refine
              dataProvider={providers as never}
              routerProvider={hashRouterProvider}
              options={{ syncWithLocation: false, disableTelemetry: true, warnWhenUnsavedChanges: false }}
            >
              <PreviewHost id={pageId} dataMode={mode} />
            </Refine>
          </AntdApp>
        </ConfigProvider>
      </StrictMode>,
    );
  });
