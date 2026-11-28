/**
 * 系统管理骨架（workbench）：只做编排。
 *
 * 一功能一目录（docs/requirements/page-layout.md）：
 *   users/         用户管理（IAM 授权文件）
 *   roles/         角色管理（IAM 授权文件）
 *   menus/         骨架导航（modu_sys_menu）
 *   dictionaries/  数据字典（modu_sys_dict）
 *   audit/         配置审计（三源合并，只读）
 *
 * 归属：项目自带骨架（AGENTS.md 2.3 硬规则 2 的 v2.4 细化），
 * 数据在**服务端**（N 卡 R2-A：账号归 `.modu/iam.json`，菜单字典归 `modu_sys_*`，
 * 浏览器不再持有任何数据库）。与平台 IAM 的边界见 `studio-cockpit.md` §0。
 * 需求：docs/requirements/system-skeleton.md
 *
 * 页面清单与顺序来自**项目声明**（`.modu/system.json` → 配置键 `system`），
 * 因此项目可以改名/换图标/调顺序/隐藏分区而不必改代码。
 */
import { useMemo, type ReactElement } from "react";
import { Tabs, Typography } from "antd";

import { applyHref, useHashLocation } from "../../router/hashRouter.tsx";
import { systemStore, useSystem } from "../../system/store.ts";
import { SYSTEM_PERMISSIONS, type SystemSection } from "../../system/types.ts";

import { canRead } from "../../components/system-kit/permissions.ts";
import { BrandingCard, SystemOverview } from "../../components/system-kit/overview.tsx";
import { AuditSection } from "./audit/index.tsx";
import { DictsSection } from "./dictionaries/index.tsx";
import { MenusSection } from "./menus/index.tsx";
import { RolesSection } from "./roles/index.tsx";
import { UsersSection } from "./users/index.tsx";

const SECTION_COMPONENT: Record<SystemSection, () => ReactElement> = {
  users: UsersSection,
  roles: RolesSection,
  menus: MenusSection,
  dicts: DictsSection,
  audit: AuditSection,
};

export function SystemManagement(): ReactElement {
  const state = useSystem();
  const location = useHashLocation();

  // 当前分区：优先按 URL 段，其次按 spec 排序的第一个可见分区
  const active = useMemo<SystemSection>(() => {
    const wanted = location.segments[1];
    const visible = state.spec.pages
      .filter((page) => page.visible !== false && canRead(page.permission ?? SYSTEM_PERMISSIONS[page.id]))
      .sort((a, b) => a.sort - b.sort);
    if (wanted && visible.some((page) => page.id === wanted)) return wanted as SystemSection;
    return (visible[0]?.id ?? "users") as SystemSection;
  }, [location.segments, state.spec.pages]);

  const Current = SECTION_COMPONENT[active] ?? UsersSection;

  return (
    <>
      <div style={{ marginBottom: 12 }}>
        <div className="modu-display" style={{ fontSize: 24, fontWeight: 650, lineHeight: 1.25 }}>
          系统管理
        </div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          用户、角色、菜单、字典随项目走；账号与授权在 .modu/iam.json，审计只增不改。
        </Typography.Text>
      </div>
      <SystemOverview onNavigate={(section) => applyHref(`/system/${section === "users" ? "" : section}`.replace(/\/$/, ""))} />
      <BrandingCard />
      <Tabs
        activeKey={active}
        onChange={(key) => applyHref(`/system/${key === "users" ? "" : key}`.replace(/\/$/, ""))}
        items={state.spec.pages
          .filter((page) => page.visible !== false && canRead(page.permission ?? SYSTEM_PERMISSIONS[page.id]))
          .sort((a, b) => a.sort - b.sort)
          .map((page) => ({
            key: page.id,
            label: page.title,
            children: page.id === active ? <Current /> : null,
          }))}
        tabBarExtraContent={
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            数据在服务端（账号走 .modu/iam.json，菜单字典走 modu_sys_*）· 浏览器不再持有数据库
          </Typography.Text>
        }
      />
    </>
  );
}

export { systemStore };
