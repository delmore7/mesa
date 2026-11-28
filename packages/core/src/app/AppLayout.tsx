/**
 * 应用外壳（ant-design-pro 的 ProLayout 形态）：**只做编排**。
 *
 * 结构（与 ant-design-pro 对应）：
 *   ProLayout            ← 本文件
 *   ├── Sider            ← shell/ShellSider.tsx（Logo 区 + 菜单区 + 底部折叠）
 *   ├── Header           ← shell/ShellHeader.tsx（面包屑 + 右上用户菜单）
 *   └── Content          ← 页面内容（padding 24，ProLayout 默认）
 *
 * 菜单数据在 `shell/menu.tsx`（纯函数，可单测），面包屑在 `shell/breadcrumb.ts`。
 * 本文件因此从 506 行降到约 150 行：省下的空间让外壳只做「布局与状态」，
 * 不再混着菜单业务规则（那正是 AGENTS.md 6.1 反对的单文件多关注点）。
 *
 * 嵌入模式（?embed=1）不渲染侧栏与顶栏，只保留内容区（宿主已经提供了壳）。
 */
import { lazy, Suspense, useEffect, useMemo, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { Layout, Modal, Typography } from "antd";

import { useCatalog } from "../catalog/catalogStore.ts";
import { getApp } from "../apps/store.ts";
import { filterMenuTree, menuStore, useMenus } from "../lowcode/menuStore.ts";
import { useResources } from "../lowcode/resourceStore.ts";
import { rbacStore, useRbac } from "../permission/store.ts";
import { iamStore, useIam } from "../iam/store.ts";
import { systemStore, useSystem } from "../system/store.ts";
import { currentSurface } from "../surface/index.ts";
import { getConfigSource } from "../config/configSource.ts";
import { useTheme } from "../theme/store.ts";
import { specStore } from "../spec/store.ts";
import { applyHref, useHashLocation } from "../router/hashRouter.tsx";
import { useEmbedState } from "../micro/embed.ts";
import { useRequestLog } from "../components/useRequestLog.ts";
import { useServerAuth } from "../server/authState.ts";
import { isServerMode } from "../server/config.ts";

import { buildBreadcrumb } from "./shell/breadcrumb.ts";
import {
  buildMenuItems,
  collectGroupKeys,
  collectMobileTabs,
  isNavigable,
  type MenuItems,
} from "./shell/menu.ts";
import { ShellHeader } from "./shell/ShellHeader.tsx";
import { ShellSider } from "./shell/ShellSider.tsx";
import { TABBAR_HEIGHT, ShellTabbar } from "./shell/ShellTabbar.tsx";

/**
 * 窄屏（手机）判定：matchMedia 首帧就能给出确定值，不闪烁。
 * 只决定「用哪套外壳」，与页面内容无关。
 */
function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches,
  );
  useEffect(() => {
    const mql = window.matchMedia("(max-width: 767px)");
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    setNarrow(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

/** 调试抽屉（Table + Drawer）不进首屏：点开工位里的「请求日志」才取这块。 */
const RequestLogDrawer = lazy(() =>
  import("../components/RequestLogDrawer.tsx").then((m) => ({ default: m.RequestLogDrawer })),
) as ComponentType<{ open: boolean; onClose: () => void }>;

/** 内容区留白缺省值（布局 token 未提供时兜底） */
const DEFAULT_CONTENT_PADDING = 24;

export function AppLayout({ children }: { children: ReactNode }): ReactElement {
  const app = getApp();
  const theme = useTheme();
  const contentPadding = theme.tokens.layout.contentPadding ?? DEFAULT_CONTENT_PADDING;
  const location = useHashLocation();
  const configs = useResources();
  const menus = useMenus();
  const rbac = useRbac();
  const catalog = useCatalog();
  const requests = useRequestLog();
  const embed = useEmbedState();
  const iam = useIam();
  const system = useSystem();
  const serverAuth = useServerAuth();
  /*
   * 「需要登录 modu server」原来是常驻 Alert——登录后若首页还没发请求清掉未授权态，
   * 提示就一直挂在内容区顶部，看起来像「登录没生效」（2026-11-17 走查）。改成弹窗：
   * 未授权时弹一次，可关；请求成功（含登录后）自动清掉未授权态、弹窗随之关闭。
   */
  const [authDismissed, setAuthDismissed] = useState(false);
  useEffect(() => {
    if (!serverAuth.unauthorized) setAuthDismissed(false);
  }, [serverAuth.unauthorized]);
  const [logOpen, setLogOpen] = useState(false);
  // 只挂载过一次就留在树上：抽屉关闭动画需要它继续存在，而首屏不能预先取这块 chunk
  const [logMounted, setLogMounted] = useState(false);
  // 侧栏折叠态只服务 PC 外壳：窄视口走移动外壳（底部 Tab），侧栏根本不渲染，
  // 折叠与否无意义，初值恒为展开（2026-11-14 H5 外壳替代了先前的窄屏自动折叠）。
  const [collapsed, setCollapsed] = useState(false);
  /** 手写的展开态：折叠时 antd 会清空 openKeys，展开时要还原回去 */
  const [openKeys, setOpenKeys] = useState<string[]>([]);

  const currentUser = iam.session?.userId
    ? iam.users.find((item) => item.id === iam.session!.userId)
    : undefined;

  const surface = currentSurface();
  const selectedKey = `/${location.segments[0] ?? ""}`;

  /** 项目模式：配置来自 `.modu/`（不塞自动分组、不显示「页面编排」） */
  const projectMode = (() => {
    try {
      const kind = getConfigSource().kind;
      return kind === "workspace" || kind === "hub";
    } catch {
      return false;
    }
  })();

  const menuItems = useMemo<MenuItems>(
    () =>
      buildMenuItems({
        app,
        surface,
        projectMode,
        configs,
        menuTree: menuStore.tree(),
        specs: specStore.list(),
        can: (obj, act) => rbacStore.can(obj, act),
        isSuperAdmin: iamStore.currentIsSuperAdmin(),
        canCode: (code) => iamStore.can(code),
        system: {
          enabled: true,
          spec: system.spec,
          pages: systemStore.pages(),
          overrides: system.menus.map((row) => ({
            code: row.code,
            parentId: row.parentId,
            title: row.title,
            visible: row.visible,
          })),
        },
      }),
    // rbac / iam / system 的快照变化都要重算：权限改了菜单得跟着变。
    // **catalog 必须在内**：`isMockResource` 靠 catalog 判断「这张表属不属于 mock 示例源」，
    // 而 catalog 是异步加载的 —— 缺这个依赖时，首帧（catalog 空）会把 demo.* 判成普通资源
    // 并把 demo 分组缓存下来，之后即使 catalog 就绪也不会重算（实测：同一构建里
    // 有人看得到 demo 分组、有人看不到，差别只在 catalog 加载快慢）。
    [app, surface, projectMode, configs, menus, rbac, iam, system, catalog],
  );

  const groupKeys = useMemo(() => collectGroupKeys(menuItems), [menuItems]);

  // 首次拿到分组时展开（用户手动折叠后不再覆盖）
  useEffect(() => {
    if (openKeys.length > 0) return;
    if (groupKeys.length > 0) setOpenKeys(groupKeys);
  }, [groupKeys, openKeys.length]);

  const crumbs = useMemo(
    () =>
      buildBreadcrumb({
        appTitle: app.title,
        segments: location.segments,
        configs,
        menus,
        specs: specStore.list(),
        systemSpec: system.spec,
        homeRoute: app.defaultRoute,
      }),
    [app.title, app.defaultRoute, location.segments, configs, menus, system.spec],
  );

  const writeAttempts = requests.filter((entry) => entry.method !== "GET").length;

  /**
   * 移动外壳（H5）：窄视口 + menus.json 声明了 surface=mobile 的叶子时启用。
   *
   * 为什么不折叠侧栏而是换壳：手机上 224px（甚至折叠后的 64px）侧栏都在抢内容宽度，
   * 且「左侧多级菜单」本身不是移动端的导航形态。底部 Tab 只放 mobile 面
   * 的叶子链接（一体两面：同一份 menus.json，PC 侧栏不混排 mobile 组，反之亦然）。
   * 项目没声明 mobile 菜单时维持 PC 外壳（窄屏自动折叠侧栏兜底），行为向后兼容。
   */
  const isNarrow = useIsNarrow();
  const mobileTabs = useMemo(
    () => collectMobileTabs(filterMenuTree(menuStore.tree(), (obj) => iamStore.can(obj)), configs),
    // rbac 快照变化要重算（与 menuItems 同理）；menuStore 快照用 menus 订阅
    [configs, menus, rbac],
  );
  const mobileShell = isNarrow && mobileTabs.length > 0;
  const activeTabKey = `/${location.segments.join("/")}`;

  // 嵌入模式：裸内容区（宿主已提供壳与导航）
  if (embed.embed) {
    return <div style={{ padding: 16, background: "var(--modu-bg-layout)", minHeight: "100vh" }}>{children}</div>;
  }

  return (
    <Layout style={{ minHeight: "100vh" }}>
      {mobileShell ? null : (
        <ShellSider
          app={app}
        collapsed={collapsed}
        onToggle={() => setCollapsed((value) => !value)}
        items={menuItems}
          selectedKeys={[selectedKey]}
          openKeys={openKeys}
          onOpenChange={(keys) => setOpenKeys(keys)}
          onSelect={({ key }) => {
            const value = String(key);
            if (!isNavigable(value)) return; // 分组只是容器
            if (/^https?:\/\//i.test(value)) {
              window.open(value, "_blank");
              return;
            }
            applyHref(`#${value}`);
          }}
        />
      )}

      <Layout>
        <ShellHeader
          app={app}
          crumbs={crumbs}
          currentUser={
            currentUser
              ? { nickname: currentUser.nickname, username: currentUser.username }
              : undefined
          }
          schemaCount={catalog.schemas.length}
          catalogLoading={catalog.status === "loading"}
          requestCount={requests.length}
          writeAttempts={writeAttempts}
          onOpenLog={() => {
            setLogOpen(true);
            setLogMounted(true);
          }}
          onLogout={() => iamStore.logout()}
          onToggle={mobileShell ? undefined : () => setCollapsed((value) => !value)}
          collapsed={collapsed}
        />

        <Layout.Content
          style={{
            /* 宽表格（DataTable scrollX）在内容区内部横滚，不让内容把整页撑宽 */
            minWidth: 0,
            overflowX: "auto",
            padding: contentPadding,
            paddingBottom: mobileShell ? contentPadding + TABBAR_HEIGHT + 12 : contentPadding,
            background: "var(--modu-bg-layout)",
          }}
        >
          {children}
        </Layout.Content>
      </Layout>

      {mobileShell ? (
        <ShellTabbar
          items={mobileTabs}
          activeKey={activeTabKey}
          onSelect={(key) => applyHref(`#${key}`)}
        />
      ) : null}

      {logMounted ? (
        <Suspense fallback={null}>
          <RequestLogDrawer open={logOpen} onClose={() => setLogOpen(false)} />
        </Suspense>
      ) : null}

      <Modal
        open={isServerMode() && serverAuth.unauthorized && !authDismissed}
        title="需要登录 modu server"
        width={460}
        okText="去登录"
        cancelText="稍后"
        onOk={() => {
          setAuthDismissed(true);
          applyHref("#/login");
        }}
        onCancel={() => setAuthDismissed(true)}
      >
        <Typography.Paragraph style={{ marginBottom: 0 }}>{serverAuth.message}</Typography.Paragraph>
      </Modal>
    </Layout>
  );
}
