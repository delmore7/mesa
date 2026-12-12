/**
 * 应用入口：把 PostgREST data provider、低码资源配置与自定义路由挂到 refine core 上。
 */
import { useEffect, useMemo, useRef, type ComponentType, type ReactElement } from "react";
import { Refine, type IResourceItem, type NotificationProvider } from "@refinedev/core";
import { Alert, App as AntApp, Button, ConfigProvider, notification } from "antd";
import zhCN from "antd/locale/zh_CN";
import enUS from "antd/locale/en_US";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import "dayjs/locale/en";

import { catalogStore, useCatalog } from "../catalog/catalogStore.ts";
import { registerAllProviderFactories } from "../datasources/factories.ts";
import { waitForEnv } from "../micro/embed.ts";
import { resourceIdOf, toRefineProviders } from "../datasources/registry.ts";
import { useDataSources } from "../datasources/store.ts";
import { createDefaultConfig, resourceStore, useResources } from "../lowcode/resourceStore.ts";
import { MOCK_DATA_SOURCE_ID } from "../datasources/mock/tables.ts";
import { getApp, isResourceInScope, useApp } from "../apps/store.ts";
import { hashRouterProvider } from "../router/hashRouter.tsx";
import { hubConfigFailure } from "../config/hubSource.ts";
import { useAuthenticated } from "../iam/store.ts";
import { Login } from "../pages/iam/Login.tsx";
import { buildAntdTheme, useThemeEffects } from "../theme/apply.tsx";
import { useTheme } from "../theme/store.ts";
import { AppLayout } from "./AppLayout.tsx";

dayjs.locale("zh-cn");

// 启动时把各 kind 的 provider 工厂注入内核注册表（内核不 import adapter，遵守边界规则 R1）
registerAllProviderFactories();

const notificationProvider: NotificationProvider = {
  open: ({ key, message, description, type }) => {
    notification.open({
      key,
      message,
      description,
      type: type === "error" ? "error" : "success",
      placement: "topRight",
    });
  },
  close: (key) => {
    notification.destroy(key);
  },
};

function CatalogBootstrap(): null {
  const dataSources = useDataSources();
  const catalog = useCatalog();
  // 数据源配置变了（新增/删除/改 schema）→ 重新 introspection
  const signature = dataSources
    .map((item) => `${item.id}:${item.enabled ? 1 : 0}:${item.kind}:${item.baseUrl}:${item.schemas.join("|")}`)
    .join(",");
  const firstLoad = useRef(true);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // 嵌入场景：宿主通过 postMessage/同源注入 token 可能晚于首屏，等它（或超时兜底）
      await waitForEnv();
      if (cancelled) return;
      void catalogStore.load(!firstLoad.current);
      firstLoad.current = false;
    })();
    return () => {
      cancelled = true;
    };
  }, [signature]);

  // 该应用首次接入（配置为空）时，按场景范围自动播种，保证菜单立刻可用。
  // 注意：必须等**目录就绪**再播种 —— 否则新浏览器里 allTables() 还是空的，一个页面都不会生成。
  const seededRef = useRef(false);
  useEffect(() => {
    if (seededRef.current) return;
    const tables = catalogStore.allTables();
    if (tables.length === 0) return;
    seededRef.current = true;
    // **不播种 mock 示例表**：`demo.orders/customers/tickets` 是离线样例数据，不是客户的业务表。
    // 播成资源页会让新工程一打开就凭空多出三个 demo 菜单（基础工程应为「总览 + 系统管理」）。
    //
    // 为什么这里写**内联判定**而不是调 `isSystemExampleTable()`：实测在 dev 下那个跨模块调用
    // 会拿到另一个模块实例（旧函数体），逐表判定打印 `true`、但 `filter` 结果仍是 3 条 —— 
    // 一个「导入的函数不生效」的诡异现象。播种是**一次性、不可回滚**的动作，
    // 这里不接受任何跨模块不确定性：判定条件就地写死，只依赖 table 自身字段。
    // 需要演示时仍可显式访问 `#/demo:demo.orders`，或用数据源页的「加示例 Mock」。
    const seedableTables = tables.filter(
      (table) => !(table.schema === "demo" || table.dataSource === MOCK_DATA_SOURCE_ID),
    );
    const created = resourceStore.ensureScopeDefaults(
      seedableTables,
      (resourceId) => isResourceInScope(getApp(), resourceId),
      (table, index) => createDefaultConfig(table, index),
    );
    if (created > 0) {
      console.info(`[modu] 应用「${getApp().id}」首次接入，已播种 ${created} 个页面配置`);
    }
  }, [catalog.status]);

  return null;
}

/**
 * 登录门禁：未登录只渲染登录页。
 *
 * 默认**开启**（iam 骨架是平台地基，不是可选特性）。两条既有旁路（auth-tiers.md）：
 * - 项目声明 `auth: "none"`（仅 workbench 端生效）：免登录档，`useAuthenticated` 内部放行；
 * - 嵌入模式（?embed=1）：宿主已认证，子应用只做展示。
 * 这与"页面不知道自己在哪"一致——门禁在 shell 层，不污染业务页。
 */
function AuthGate({ children }: { children: ReactElement }): ReactElement {
  const authenticated = useAuthenticated();
  const embed = typeof window !== "undefined" && window.location.search.includes("embed=1");
  if (authenticated || embed) return children;
  return <Login />;
}

export interface AppProps {
  /**
   * 各端自己的路由表。
   *
   * 由 modu-studio / modu-workbench 在入口注入 —— 内核（core）不 import 任何端的页面，
   * 这是「两端产物互不含对方代码」的结构性保证（不再依赖 BUILD_SURFACE 的条件编译）。
   */
  routes: ComponentType;
}

export function App({ routes: Routes }: AppProps): ReactElement {
  const app = useApp();
  /*
   * 配置拉取失败 = 业务台的 pages/menus 没到（2026-12-11 intake #3：登录后空壳、无报错）。
   * 必须在首屏说出来：只有一行 console.warn 时，用户只会看到「登录成功但什么都没有」。
   * 重试用整页重载，不做运行期重灌 —— 配置水合牵扯全部 store，代价与收益不成比例。
   */
  const configFailure = hubConfigFailure();
  /*
   * 壳语言的其余两处副作用：dayjs 的星期/月份与 <html lang>。
   * antd 内置文案由上面的 ConfigProvider locale 管，三者必须同一个来源（project.json#locale），
   * 否则会出现「日期控件英文、星期中文」这种半吊子状态。
   */
  useEffect(() => {
    const shellLocale = app.locale === "en-US" ? "en-US" : "zh-CN";
    dayjs.locale(shellLocale === "en-US" ? "en" : "zh-cn");
    if (typeof document !== "undefined") document.documentElement.lang = shellLocale;
  }, [app.locale]);
  const catalog = useCatalog();
  const configs = useResources();
  const dataSources = useDataSources();
  // 外观（theming.md）：token 从这里下发到 antd（通道 ①）与 CSS 变量（通道 ②）
  const theme = useTheme();
  // 标题 / favicon / CSS 变量同步（标题后缀走品牌位，不再写死 "Oct Modu"）
  useThemeEffects(app.title);

  // 每个数据源一个 refine provider（key = 数据源 id；默认数据源同时占用 "default"）
  const dataProviders = useMemo(() => toRefineProviders(), [dataSources]);

  // 目录里的表都注册成 refine resource；但只注册**本应用范围内**的
  // —— 应用之间互相不认识对方的数据（多应用隔离）
  const resources = useMemo<IResourceItem[]>(() => {
    return catalog.schemas.flatMap((schema) =>
      schema.tables.flatMap((table): IResourceItem[] => {
        const dataSourceId = table.dataSource ?? "default";
        // 资源 id：默认数据源不带前缀（向后兼容），其它数据源带 `ds:` 前缀；REST 用手工 resourceId
        const id = resourceIdOf({ ...table, schema: table.schema ?? schema.name });
        if (!isResourceInScope(app, id)) return [];
        const config = configs.find((item) => item.id === id);
        return [
          {
            name: id,
            list: `/${id}`,
            create: `/${id}/create`,
            edit: `/${id}/edit/:id`,
            show: `/${id}/show/:id`,
            meta: {
              label: config?.label ?? table.description ?? table.name,
              group: config?.group,
              icon: config?.icon,
              // refine 依据它路由到对应数据源的 provider
              dataProviderName: dataSourceId,
            },
          },
        ];
      }),
    );
  }, [app, catalog.schemas, configs]);

  return (
    <ConfigProvider
      // 壳语言（project.json#locale）：只管 antd 内置文案与日期格式，不翻译页面内容
      locale={app.locale === "en-US" ? enUS : zhCN}
      // 密度（theming.md D7）：compact → antd 紧凑；default → 现状（middle）
      componentSize={theme.tokens.density === "compact" ? "small" : "middle"}
      theme={buildAntdTheme(theme.tokens)}
    >
      <AntApp>
        {configFailure ? (
          <Alert
            type="error"
            banner
            message={`配置加载失败：${configFailure.endpoint}（${configFailure.reason}）`}
            description="业务台现在用的是浏览器本地空配置，菜单与项目页面不会出现。确认 serve / hub 已就绪且来源允许后重新加载。"
            action={
              <Button size="small" onClick={() => window.location.reload()}>
                重新加载
              </Button>
            }
          />
        ) : null}
        <AuthGate>
        <Refine
          dataProvider={dataProviders}
          routerProvider={hashRouterProvider}
          resources={resources}
          notificationProvider={notificationProvider}
          options={{
            syncWithLocation: false,
            disableTelemetry: true,
            projectId: "oct-modu",
            warnWhenUnsavedChanges: false,
            reactQuery: {
              clientConfig: {
                defaultOptions: {
                  queries: { retry: 0, refetchOnWindowFocus: false, staleTime: 5_000 },
                },
              },
            },
          }}
        >
          <CatalogBootstrap />
          <AppLayout>
            <Routes />
          </AppLayout>
        </Refine>
        </AuthGate>
      </AntApp>
    </ConfigProvider>
  );
}
