/**
 * modu-workbench 路由表（业务台）。
 *
 * 只 import 本端页面 —— 配置台页面（数据源、编排、权限、IAM）不在这里出现，
 * 因此 workbench 产物天然不含配置代码（不依赖条件编译）。
 */
import { lazy, Suspense, useEffect, type ReactElement, type ReactNode } from "react";
import { Button, Result, Space, Spin, Typography } from "antd";

import { getApp, isFeatureEnabled, isResourceInScope } from "@modu/core/apps/store.ts";
import { isExternalPath, useMenus } from "@modu/core/lowcode/menuStore.ts";
import { normalizeRoute, useResources } from "@modu/core/lowcode/resourceStore.ts";
import { rbacStore, useRbac } from "@modu/core/permission/store.ts";
import { applyHref, useHashLocation } from "@modu/core/router/hashRouter.tsx";
import { BUILD_EDITION, isSurfaceAllowed, surfaceOf } from "@modu/core/surface/index.ts";
import { Forbidden, NotInThisApp, NotInThisSurface } from "@modu/core/app/routeGuards.tsx";
import { isWritableDataSource } from "@modu/core/datasources/writeGate.ts";
import { createServerCommandRunner, createServerNotificationSender, createServerShareSender } from "@modu/core/server/command.ts";
import { getToken, isServerAuthDisabled, isServerMode } from "@modu/core/server/config.ts";

/**
 * 页面按路由切分（首屏只下发外壳）。
 *
 * 为什么：全部页面静态 import 时首屏 chunk 2.5 MB（gzip 778 KB），业务用户打开工作台要先下载
 * 组织架构、系统管理、低码运行时等**这一屏用不到**的代码。守卫/落地页/提示保持同步（很小，
 * 且是「404 / 无权 / 不在本端」的第一响应），只有真正承载业务的页面目录走 `lazy()`。
 *
 * 动态 import 仍是本端源码，不改变端归属——配置台页面依旧不出现在这张表里；
 * `verify:surfaces` 因此改为扫描**全部** chunk，避免切分后「不含某特征串」变成假绿。
 */
const LoginPage = lazy(() => import("@modu/core/pages/server/login/index.tsx").then((m) => ({ default: m.LoginPage })));
const ParamsPage = lazy(() =>
  import("@modu/core/pages/server/params/index.tsx").then((m) => ({ default: m.ParamsPage })),
);
const AccountPage = lazy(() => import("@modu/core/pages/account/index.tsx").then((m) => ({ default: m.AccountPage })));
const ProjectRouteHost = lazy(() =>
  import("@modu/core/pages/project-route/index.tsx").then((m) => ({ default: m.ProjectRouteHost })),
);
const Dashboard = lazy(() =>
  import("@modu/core/pages/business/dashboard/index.tsx").then((m) => ({ default: m.Dashboard })),
);
const ExternalFrame = lazy(() =>
  import("@modu/core/pages/business/external-frame/index.tsx").then((m) => ({ default: m.ExternalFrame })),
);
const GenericForm = lazy(() =>
  import("@modu/core/pages/business/generic-form/index.tsx").then((m) => ({ default: m.GenericForm })),
);
const GenericList = lazy(() =>
  import("@modu/core/pages/business/generic-list/index.tsx").then((m) => ({ default: m.GenericList })),
);
const GenericShow = lazy(() =>
  import("@modu/core/pages/business/generic-show/index.tsx").then((m) => ({ default: m.GenericShow })),
);
// 企业页路由（editions.md §3.1）：org / system 是企业 feature——三元式死分支在社区构建里
// 折叠、动态 import 被 Rollup 丢弃，两个 chunk 物理不在社区产物（BUILD_SURFACE 同款纪律：
// 消费处必须写「BUILD_EDITION === "enterprise"」字面量比较，不能包一层布尔常量）。
const OrgManagement =
  BUILD_EDITION === "enterprise"
    ? lazy(() => import("@modu/core/pages/business/org/index.tsx").then((m) => ({ default: m.OrgManagement })))
    : null;
const SystemManagement =
  BUILD_EDITION === "enterprise"
    ? lazy(() => import("@modu/core/pages/system/index.tsx").then((m) => ({ default: m.SystemManagement })))
    : null;
const SpecPageHost = lazy(() =>
  import("@modu/core/pages/spec-host/index.tsx").then((m) => ({ default: m.SpecPageHost })),
);
const NotificationsPage = lazy(() =>
  import("@modu/core/pages/notifications/index.tsx").then((m) => ({ default: m.NotificationsPage })),
);
const AttachmentsPage = lazy(() =>
  import("@modu/core/pages/attachments/index.tsx").then((m) => ({ default: m.AttachmentsPage })),
);
const SharePage = lazy(() =>
  import("@modu/core/pages/share/index.tsx").then((m) => ({ default: m.SharePage })),
);
const ApprovalsPage = lazy(() =>
  import("@modu/core/pages/approvals/index.tsx").then((m) => ({ default: m.ApprovalsPage })),
);
const WorkflowCenterPage = lazy(() =>
  import("@modu/core/pages/workflow/index.tsx").then((m) => ({ default: m.WorkflowCenterPage })),
);
const WorkflowDesignerFrame = lazy(() =>
  import("@modu/core/pages/workflow/DesignerFrame.tsx").then((m) => ({ default: m.WorkflowDesignerFrame })),
);
const HistoryPage = lazy(() =>
  import("@modu/core/pages/history/index.tsx").then((m) => ({ default: m.HistoryPage })),
);
const PrintTemplatesPage = lazy(() =>
  import("@modu/core/pages/print-templates/index.tsx").then((m) => ({ default: m.PrintTemplatesPage })),
);

/** 页面块加载中：占位而不闪空白（外壳已在，只等这一块） */
function PageLoading({ children }: { children: ReactNode }): ReactElement {
  return (
    <Suspense
      fallback={
        <div style={{ display: "grid", placeItems: "center", minHeight: "40vh" }}>
          <Spin />
        </div>
      }
    >
      {children}
    </Suspense>
  );
}

/**
 * 页面 `command.invoke` 的执行器：转发到 `POST /api/cmd/<name>`（business-logic.md §3.4）。
 * 之前 workbench 不注入 → 运行期一律「零副作用失败」，按钮点了没反应。
 * 未配置 server 时返回 SERVER_NOT_CONFIGURED（页面能看到明确原因），仍不产生任何本地副作用。
 */
const runServerCommand = createServerCommandRunner();
const deliverServerNotification = createServerNotificationSender();
const shareServerRecord = createServerShareSender();

/** 路由 → 页面（守卫与提示同步求值，只有页面本体可能是懒加载块） */
function resolveWorkbenchRoute(): ReactElement {
  const location = useHashLocation();
  const configs = useResources();
  const menus = useMenus();
  const rbac = useRbac();
  const [first, second, third] = location.segments;
  const app = getApp();

  /*
   * server 模式 + 免登录档（auth:none）：IAM 门放行，但 serve 仍然要 JWT。
   * 没有 token 时直接进登录页，避免用户面对一张「空表 + 401」的页面。
   * 非 none 档由 IAM 门禁（core AuthGate）处理，这里不掺和。
   */
  useEffect(() => {
    if (!isServerMode() || getToken()) return;
    // 服务端自己声明「认证已关闭」（本地开发/端到端）：不需要 token，别把登录页糊上去
    if (isServerAuthDisabled()) return;
    if ((app.auth ?? "org") !== "none") return;
    if (first === "login") return;
    applyHref("#/login");
  }, [app.auth, first]);

  // 端门禁：配置台的能力在业务台给明确提示（而不是 404）
  if (first && !isSurfaceAllowed("workbench", location.pathname)) {
    return <NotInThisSurface surface={surfaceOf(location.pathname) as "studio" | "workbench"} />;
  }

  // 落地页
  if (!first) {
    if (isFeatureEnabled(app, "dashboard")) return <Dashboard />;
    return (
      <Result
        status="info"
        title={app.title}
        subTitle={app.description ?? "该应用未配置总览页"}
        extra={
          <Button type="primary" onClick={() => applyHref(`#${app.defaultRoute}`)}>
            进入 {app.defaultRoute}
          </Button>
        }
      />
    );
  }

  // 页面编排的产物：workbench 只渲染，页面列表属于编排面（studio 已删，现在是 .modu/specs + menus.json）
  if (first === "pages") {
    if (!second) {
      return (
        <Result
          status="info"
          title="业务台只渲染已发布的页面"
          subTitle="页面是项目里的 .modu/specs/<id>.json，菜单挂载在 .modu/menus.json；本端不提供编排界面。"
        />
      );
    }
    // 写门禁（铁律 2 v2.11）：与 core writeGate 同一实现 —— kind ∈ WRITABLE_DATA_SOURCE_KINDS
    // （mock / pglite / proxy）放行。pglite 是项目自有库（不出网）；proxy 经服务端代理。
    // 接入数据源（postgrest/rest）仍被第 0 层门禁快速拒绝，零网络。
    return (
      <SpecPageHost
        key={second}
        id={second}
        isWritableDataSource={isWritableDataSource}
        runCommand={runServerCommand}
        deliverNotification={deliverServerNotification}
        shareRecord={shareServerRecord}
      />
    );
  }

  // server 模式路由（认证 + 参数表）
  if (first === "login") return <LoginPage onSuccess={() => applyHref("/")} />;
  if (first === "notifications") return <PageLoading><NotificationsPage /></PageLoading>;
  if (first === "attachments") return <PageLoading><AttachmentsPage /></PageLoading>;
  if (first === "share" && second) return <PageLoading><SharePage token={second} /></PageLoading>;
  if (first === "approvals") return <PageLoading><ApprovalsPage /></PageLoading>;
  // 流程中心 + 原生流程/表单设计器外壳（MESA 原生工作流；数据接口由服务端 modu.workflow.* 鉴权）
  if (first === "workflow") {
    if (second === "design" || second === "form") {
      return (
        <PageLoading>
          <WorkflowDesignerFrame
            kind={second === "design" ? "process" : "form"}
            def={location.query.get("def") ?? undefined}
            version={location.query.get("version") ?? undefined}
            readonly={location.query.get("readonly") === "1"}
          />
        </PageLoading>
      );
    }
    return <PageLoading><WorkflowCenterPage /></PageLoading>;
  }
  if (first === "history") return <PageLoading><HistoryPage /></PageLoading>;
  if (first === "print-templates") return <PageLoading><PrintTemplatesPage /></PageLoading>;
  if (first === "params") return <ParamsPage />;

  // 「我的」（双端共享只读页）：我的角色 / 我的组织 / 我的权限码。
  // 登录即可见（看自己的信息），无需权限码；修改入口在编排面（.modu/iam.json + `modu admin iam set`）。
  if (first === "account") return <AccountPage />;

  // 项目自定义页面（可编程边界「路由」）：#/script/<name> → 注册制组件。
  if (first === "script" && second) return <ProjectRouteHost name={second} />;

  // 应用级 feature gating
  const routeFeature: Record<string, string> = { org: "org", pages: "pages", system: "system" };
  const feature = routeFeature[first];
  if (feature && !isFeatureEnabled(app, feature as never)) {
    return <NotInThisApp feature={feature} />;
  }

  // 组织架构（业务台的只读视图）——企业 feature（editions.md §3.1），社区构建无此页
  if (first === "org") {
    if (!OrgManagement) return <NotInThisApp feature="org" />;
    if (!rbacStore.can("/org", "read")) {
      return <Forbidden subject={rbac.subject} obj="/org" />;
    }
    return <OrgManagement />;
  }

  // 系统管理骨架（项目自带：用户 / 角色 / 菜单 / 数据字典）——企业 feature，社区走 CLI + 手改文件
  if (first === "system") {
    if (!SystemManagement) return <NotInThisApp feature="system" />;
    return <SystemManagement />;
  }

  // 资源路由：schema.table 或自定义路由别名
  const looksLikeResource = first.includes(".") || first.includes(":");
  const resourceId = looksLikeResource
    ? first
    : configs.find((config) => config.route && normalizeRoute(config.route) === normalizeRoute(first))
        ?.id;
  if (resourceId) {
    if (!isResourceInScope(app, resourceId)) return <NotInThisApp feature={resourceId} />;
    if (!rbacStore.can(resourceId, "read")) {
      return <Forbidden subject={rbac.subject} obj={resourceId} />;
    }
    if (!second) return <GenericList key={resourceId} resource={resourceId} />;
    if (second === "create") {
      return <GenericForm key={`${resourceId}:create`} resource={resourceId} mode="create" />;
    }
    if (second === "show" && third) {
      return <GenericShow key={`${resourceId}:${third}`} resource={resourceId} id={third} />;
    }
    if ((second === "edit" || second === "clone") && third) {
      return <GenericForm key={`${resourceId}:edit:${third}`} resource={resourceId} mode="edit" id={third} />;
    }
    return <GenericList key={resourceId} resource={resourceId} />;
  }

  // 自定义菜单路由（外链 / 内部别名）
  const linkNode = menus.find(
    (item) =>
      item.enabled &&
      item.kind === "link" &&
      item.path &&
      normalizeRoute(item.path) === normalizeRoute(first),
  );
  if (linkNode?.path) {
    if (!rbacStore.can(`/${normalizeRoute(linkNode.path)}`, "read")) {
      return <Forbidden subject={rbac.subject} obj={linkNode.path} />;
    }
    if (isExternalPath(linkNode.path)) {
      return <ExternalFrame url={linkNode.path} title={linkNode.label} />;
    }
    const aliased = configs.find(
      (config) => config.route && normalizeRoute(config.route) === normalizeRoute(linkNode.path!),
    );
    if (aliased) return <GenericList key={aliased.id} resource={aliased.id} />;
    return (
      <Result
        status="info"
        title={linkNode.label}
        subTitle={
          <Space direction="vertical" size={2}>
            <Typography.Text>
              自定义路由 <Typography.Text code>{linkNode.path}</Typography.Text> 没有对应的内置页面。
            </Typography.Text>
            <Typography.Text type="secondary">
              可在配置台把该路由绑定到已生成页面，或改为外链地址。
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

  return (
    <Result
      status="404"
      title="页面不存在"
      subTitle={`无法识别的路由：#${location.raw}`}
      extra={
        <Button type="primary" onClick={() => applyHref("#/")}>
          回到首页
        </Button>
      }
    />
  );
}

export function WorkbenchRoutes(): ReactElement {
  return <PageLoading>{resolveWorkbenchRoute()}</PageLoading>;
}
